import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { claimsFor, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { ObjectBackend } from '../storage/backends.js';
import { parseTransform, type ImageService, type TransformParams } from './service.js';

interface ObjectRow {
  id: string;
  bucket_id: string;
  name: string;
  size: string;
  mime_type: string;
  sha256: string;
}

const BUCKET_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;

function names(req: FastifyRequest) {
  const p = req.params as { bucket: string; '*': string };
  const name = p['*'] ?? '';
  if (!BUCKET_RE.test(p.bucket ?? '')) throw new ApiError(400, 'Invalid bucket id');
  if (!name || name.length > 1024 || name.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new ApiError(400, 'Invalid object name');
  }
  return { bucket: p.bucket, name };
}

/**
 * Image transformations (Supabase-compatible URLs):
 *   /storage/v1/render/image/public/:bucket/*        public buckets
 *   /storage/v1/render/image/authenticated/:bucket/* subject to RLS
 *   /storage/v1/render/image/sign/:bucket/*?token=    signed; parameters fixed by the signature
 * Query: width, height (1–2500), resize=cover|contain|fill, quality (20–100), format=origin|webp|avif|jpeg|png
 */
export function imageRoutes(app: FastifyInstance, ctx: Ctx, images: ImageService, store: ObjectBackend) {
  const { db, jwt } = ctx;

  async function send(
    req: FastifyRequest,
    reply: FastifyReply,
    obj: ObjectRow,
    params: TransformParams,
    cacheable: boolean,
  ) {
    const r = await images.render(obj, () => store.read(obj.bucket_id, obj.id), params);
    const etag = `"${r.etag}"`;
    reply
      .header('ETag', etag)
      .header('Cache-Control', cacheable ? 'public, max-age=86400' : 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('X-Transform-Cache', r.cached ? 'hit' : 'miss')
      .header('Content-Disposition', 'inline');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.type(r.mime).send(r.body);
  }

  app.get('/storage/v1/render/image/public/:bucket/*', async (req, reply) => {
    const { bucket, name } = names(req);
    const { rows } = await db.query<ObjectRow>(
      `SELECT o.* FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id
        WHERE b.public AND o.bucket_id = $1 AND o.name = $2`,
      [bucket, name],
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return send(req, reply, rows[0], parseTransform(req.query as Record<string, unknown>), true);
  });

  app.get('/storage/v1/render/image/authenticated/:bucket/*', async (req, reply) => {
    const claims = await claimsFor(ctx, req);
    const { bucket, name } = names(req);
    const rows = await db.asUser(
      claims,
      async (c) =>
        (await c.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name]))
          .rows,
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return send(req, reply, rows[0], parseTransform(req.query as Record<string, unknown>), false);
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
    // Only the signed parameters count; query-string changes are ignored.
    return send(req, reply, rows[0], parseTransform(signed), false);
  });
}
