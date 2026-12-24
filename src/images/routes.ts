import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { assertScanned, type BucketRow, type ObjectRow, type StorageEngine } from '../storage/engine.js';
import { bucketTag, objectTag } from '../storage/workers.js';
import { negotiateFormat, parseTransform, type ImageService, type TransformParams } from './service.js';
import type { MediaTools } from './video.js';

const BUCKET_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const PRESET_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const TRANSFORM_KEYS = ['width', 'height', 'resize', 'quality', 'format', 'time'];

function names(req: FastifyRequest) {
  const p = req.params as { bucket: string; '*': string };
  const name = p['*'] ?? '';
  if (!BUCKET_RE.test(p.bucket ?? '')) throw new ApiError(400, 'Invalid bucket id');
  if (!name || name.length > 1024 || name.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new ApiError(400, 'Invalid object name');
  }
  return { bucket: p.bucket, name };
}

/** Named transformations, cached for a few seconds (each server reloads them). */
export class Presets {
  private cache?: { at: number; map: Map<string, Record<string, unknown>> };
  constructor(private db: Database) {}
  async get(name: string): Promise<Record<string, unknown> | undefined> {
    if (!this.cache || Date.now() - this.cache.at > 10_000) {
      const rows = (
        await this.db.query<{ name: string; params: Record<string, unknown> }>(
          `SELECT name, params FROM storage.image_presets`,
        )
      ).rows;
      this.cache = { at: Date.now(), map: new Map(rows.map((r) => [r.name, r.params])) };
    }
    return this.cache.map.get(name);
  }
  invalidate() {
    this.cache = undefined;
  }
}

/**
 * Image transformations (Supabase-compatible URLs):
 *   /storage/v1/render/image/public/:bucket/*        public buckets
 *   /storage/v1/render/image/authenticated/:bucket/* subject to RLS
 *   /storage/v1/render/image/sign/:bucket/*?token=    signed; parameters fixed by the signature
 * Query: width, height (1–2500), resize=cover|contain|fill, quality (20–100),
 *        format=origin|auto|webp|avif|jpeg|png, preset=<name>, time=<seconds> (videos).
 * Videos (video/*) render a frame as an image, with the same parameters.
 */
export function imageRoutes(
  app: FastifyInstance,
  ctx: Ctx,
  images: ImageService,
  engine: StorageEngine,
  media: MediaTools,
  presets: Presets,
) {
  const { db, jwt } = ctx;

  /** The transformation a request asks for: a preset, explicit parameters, or both (explicit wins). */
  async function requested(q: Record<string, unknown>, bucket: BucketRow) {
    const explicit = TRANSFORM_KEYS.filter((k) => q[k] !== undefined && q[k] !== '');
    let base: Record<string, unknown> = {};
    if (q.preset !== undefined) {
      const name = String(q.preset);
      if (!PRESET_RE.test(name)) throw new ApiError(400, 'Invalid preset name', 'invalid_transform');
      const p = await presets.get(name);
      if (!p) throw new ApiError(400, `Unknown preset ${name}`, 'invalid_transform');
      base = p;
    }
    if (bucket.transform_presets_only && (q.preset === undefined || explicit.some((k) => k !== 'format')))
      throw new ApiError(400, 'This bucket only serves its transformation presets (?preset=…)', 'presets_only');
    const merged: Record<string, unknown> = { ...base };
    for (const k of explicit) merged[k] = q[k];
    return parseTransform(merged);
  }

  async function send(
    req: FastifyRequest,
    reply: FastifyReply,
    obj: ObjectRow,
    raw: ReturnType<typeof parseTransform>,
    cacheable: boolean,
  ) {
    const params: TransformParams = { ...raw, format: negotiateFormat(raw.format, req.headers.accept) };
    const video = obj.mime_type.startsWith('video/');
    if (!video) delete params.time;
    const r = await images.render(
      obj,
      video ? () => media.frame(() => engine.open(obj), Number(obj.size), params.time ?? 1) : () => engine.readAll(obj),
      params,
      { skipSizeCheck: video },
    );
    const etag = `"${r.etag}"`;
    reply
      .header('ETag', etag)
      .header('Cache-Control', cacheable ? 'public, max-age=86400' : 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('X-Transform-Cache', r.cached ? 'hit' : 'miss')
      .header('Content-Disposition', 'inline');
    if (raw.format === 'auto') reply.header('Vary', 'Accept');
    if (cacheable) {
      const tags = [bucketTag(obj.bucket_id), objectTag(obj.bucket_id, obj.name)];
      reply.header('Cache-Tag', tags.join(',')).header('Surrogate-Key', tags.join(' '));
    }
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.type(r.mime).send(r.body);
  }

  const publicRow = async (bucket: string, name: string) =>
    (
      await db.query<ObjectRow & { b: BucketRow }>(
        `SELECT o.*, to_jsonb(b) AS b FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id
          WHERE b.public AND o.bucket_id = $1 AND o.name = $2`,
        [bucket, name],
      )
    ).rows[0];

  app.get('/storage/v1/render/image/public/:bucket/*', async (req, reply) => {
    const { bucket, name } = names(req);
    const row = await publicRow(bucket, name);
    if (!row) throw new ApiError(404, 'Object not found', 'not_found');
    assertScanned(row, undefined);
    return send(req, reply, row, await requested(req.query as Record<string, unknown>, row.b), true);
  });

  const ownRow = async (req: FastifyRequest) => {
    const claims = await claimsFor(ctx, req);
    const { bucket, name } = names(req);
    const rows = await db.asUser(
      claims,
      async (c) =>
        (await c.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name]))
          .rows,
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    assertScanned(rows[0], claims);
    return rows[0];
  };

  app.get('/storage/v1/render/image/authenticated/:bucket/*', async (req, reply) => {
    const row = await ownRow(req);
    return send(
      req,
      reply,
      row,
      await requested(req.query as Record<string, unknown>, await engine.bucket(row.bucket_id)),
      false,
    );
  });

  app.get('/storage/v1/render/image/sign/:bucket/*', async (req, reply) => {
    const { bucket, name } = names(req);
    const signed = await jwt.verifyStorageUrl(String((req.query as Record<string, string>).token ?? ''), bucket, name);
    if (!signed) throw new ApiError(403, 'This signed URL was not created for image rendering', 'invalid_signature');
    const { rows } = await db.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [
      bucket,
      name,
    ]);
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    assertScanned(rows[0], undefined);
    // Only the signed parameters count; query-string changes are ignored.
    return send(req, reply, rows[0], parseTransform(signed), false);
  });

  /** Duration, dimensions and codecs of a video or audio file (as the caller can read it). */
  app.get('/storage/v1/object/metadata/:bucket/*', async (req) => {
    const row = await ownRow(req);
    if (!/^(video|audio)\//.test(row.mime_type))
      throw new ApiError(415, 'Media metadata is available for video and audio files', 'not_media');
    return {
      name: row.name,
      mime_type: row.mime_type,
      size: Number(row.size),
      ...(await media.probe(() => engine.open(row), Number(row.size))),
    };
  });

  // Presets (admin) -------------------------------------------------------------------------

  app.get('/storage/v1/presets', async (req) => {
    await requireService(ctx, req);
    return (await db.query(`SELECT name, params, description, created_at FROM storage.image_presets ORDER BY name`))
      .rows;
  });

  app.put('/storage/v1/presets/:name', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    if (!PRESET_RE.test(name)) throw new ApiError(400, 'Preset names are lowercase letters, digits, - and _');
    const b = (req.body ?? {}) as { params?: unknown; description?: unknown };
    if (!b.params || typeof b.params !== 'object') throw new ApiError(400, 'params is required, e.g. {"width": 200}');
    const p = b.params as Record<string, unknown>;
    const unknown = Object.keys(p).filter((k) => !TRANSFORM_KEYS.includes(k));
    if (unknown.length) throw new ApiError(400, `Unknown transform parameters: ${unknown.join(', ')}`);
    parseTransform(p); // validate
    const row = (
      await db.query(
        `INSERT INTO storage.image_presets (name, params, description) VALUES ($1, $2, $3)
         ON CONFLICT (name) DO UPDATE SET params = EXCLUDED.params, description = EXCLUDED.description RETURNING *`,
        [name, p, typeof b.description === 'string' ? b.description.slice(0, 200) : ''],
      )
    ).rows[0];
    presets.invalidate();
    await audit(ctx, req, admin, 'storage.preset.save', name, p);
    return row;
  });

  app.delete('/storage/v1/presets/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const r = await db.query(`DELETE FROM storage.image_presets WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, 'Preset not found', 'not_found');
    presets.invalidate();
    await audit(ctx, req, admin, 'storage.preset.delete', name);
    return reply.code(204).send();
  });
}
