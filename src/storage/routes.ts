import { parseFormUpload } from './multipart.js';

/**
 * Supabase's storage client builds full URLs by prefixing /storage/v1 itself, so it gets paths
 * relative to it (design 10); BautaBase's clients get the full path, as documented.
 */
const forClient = (req: { headers: Record<string, unknown> }, path: string) =>
  /^supabase-/.test(String(req.headers['x-client-info'] ?? '')) ? path.replace(/^\/storage\/v1/, '') : path;
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { parseTransform } from '../images/service.js';
import type { Claims, Database } from '../db/index.js';
import {
  assertScanned,
  normalizeMime,
  storageError,
  validateCacheControl,
  type BucketRow,
  type ObjectRow,
  type StorageEngine,
} from './engine.js';
import { bucketTag, objectTag } from './workers.js';
import type { DownloadVia } from './downloads.js';

/** Thrown to roll back a permission probe transaction. */
class ProbeDone extends Error {}

/** Types a browser may render inline. Everything else is forced to download (stored-XSS defence). */
const INLINE_SAFE =
  /^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm)|audio\/(mpeg|ogg|wav|webm)|application\/pdf|text\/plain)$/;

export function objectName(raw: unknown): string {
  const name = String(raw ?? '');
  if (!name || name.length > 1024) throw new ApiError(400, 'Invalid object name');
  if (/[\x00-\x1f\x7f\\]/.test(name) || name.startsWith('/') || name.endsWith('/'))
    throw new ApiError(400, 'Invalid object name');
  if (name.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'))
    throw new ApiError(400, 'Invalid object name');
  return name;
}

export function bucketId(raw: unknown): string {
  const id = String(raw ?? '');
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(id))
    throw new ApiError(400, 'Invalid bucket id (lowercase letters, digits, - and _)');
  return id;
}

/** Bucket settings from a create/update body: column → value, validated. */
export function bucketSettings(b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const has = (k: string) => b[k] !== undefined;
  const posInt = (k: string) => {
    if (b[k] === null) return null;
    const n = Number(b[k]);
    if (!Number.isSafeInteger(n) || n <= 0) throw new ApiError(400, `${k} must be a positive integer or null`);
    return n;
  };
  const strings = (k: string) => {
    const v = b[k];
    if (v === null) return null;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
      throw new ApiError(400, `${k} must be a list of strings`);
    return v as string[];
  };
  if (has('public')) out.public = b.public === true;
  if (has('file_size_limit')) out.file_size_limit = posInt('file_size_limit');
  if (has('allowed_mime_types')) out.allowed_mime_types = strings('allowed_mime_types');
  if (has('versioning')) out.versioning = b.versioning === true;
  if (has('max_versions')) {
    const n = posInt('max_versions');
    if (n !== null && n > 10000) throw new ApiError(400, 'max_versions must be at most 10000');
    out.max_versions = n;
  }
  if (has('quota_bytes')) out.quota_bytes = posInt('quota_bytes');
  if (has('quota_objects')) out.quota_objects = posInt('quota_objects');
  if (has('user_quota_bytes')) out.user_quota_bytes = posInt('user_quota_bytes');
  if (has('transform_presets_only')) out.transform_presets_only = b.transform_presets_only === true;
  if (has('replicate')) out.replicate = b.replicate === true;
  if (has('encrypted')) out.encrypted = b.encrypted === true;
  if (has('download_log')) out.download_log = b.download_log === true;
  if (has('cache_control')) out.cache_control = validateCacheControl(b.cache_control);
  if (has('cors_origins')) {
    const o = strings('cors_origins');
    for (const x of o ?? [])
      if (x !== '*' && !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(x))
        throw new ApiError(400, `cors_origins: "${x}" is not an origin (https://app.example.com or *)`);
    out.cors_origins = o;
  }
  if (has('retention_mode') || has('retention_days')) {
    const mode = b.retention_mode ?? null;
    const days = b.retention_days ?? null;
    if ((mode === null) !== (days === null)) throw new ApiError(400, 'Set retention_mode and retention_days together');
    if (mode !== null && mode !== 'governance' && mode !== 'compliance')
      throw new ApiError(400, 'retention_mode must be governance or compliance');
    out.retention_mode = mode;
    out.retention_days = days === null ? null : posInt('retention_days');
  }
  return out;
}

/** HTTP Range header → inclusive byte range, or 'unsatisfiable'. Only single ranges. */
export function parseRange(header: unknown, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (typeof header !== 'string') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(size - n, 0);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

const SORTABLE = new Set(['name', 'size', 'created_at', 'updated_at', 'mime_type']);

export function storageRoutes(app: FastifyInstance, ctx: Ctx, engine: StorageEngine) {
  const { db, cfg, jwt } = ctx;
  const store = engine.store;
  const governanceBypass = (req: FastifyRequest, claims: Claims) =>
    claims.role === 'service_role' && req.headers['x-bypass-governance-retention'] === 'true';

  // Buckets ----------------------------------------------------------------

  app.post('/storage/v1/bucket', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const id = bucketId(b.id ?? b.name);
    const settings = bucketSettings(b);
    // Analytics buckets (gap batch 8) hold Iceberg tables: always private.
    if (b.type !== undefined && b.type !== 'STANDARD' && b.type !== 'ANALYTICS')
      throw new ApiError(400, 'type must be STANDARD or ANALYTICS');
    if (b.type === 'ANALYTICS') {
      if (settings.public === true) throw new ApiError(400, 'Analytics buckets are always private');
      settings.type = 'ANALYTICS';
    }
    const cols = ['id', ...Object.keys(settings)];
    const vals = [id, ...Object.values(settings)];
    await db
      .query(
        `INSERT INTO storage.buckets (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        vals,
      )
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(409, 'Bucket already exists', 'duplicate');
        if (e.code === '23514') throw new ApiError(400, 'Invalid bucket settings', 'invalid');
        throw e;
      });
    await audit(ctx, req, admin, 'bucket.create', id, settings);
    return { name: id };
  });

  app.get('/storage/v1/bucket', async (req) => {
    const claims = await claimsFor(ctx, req);
    return db.asUser(
      claims,
      async (c) => (await c.query(`SELECT *, id AS name FROM storage.buckets ORDER BY id`)).rows,
    );
  });

  app.get('/storage/v1/bucket/:id', async (req) => {
    const claims = await claimsFor(ctx, req);
    const id = bucketId((req.params as { id: string }).id);
    const row = await db.asUser(
      claims,
      async (c) => (await c.query(`SELECT *, id AS name FROM storage.buckets WHERE id = $1`, [id])).rows[0],
    );
    if (!row) throw new ApiError(404, 'Bucket not found', 'not_found');
    return row;
  });

  app.put('/storage/v1/bucket/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const id = bucketId((req.params as { id: string }).id);
    const settings = bucketSettings((req.body ?? {}) as Record<string, unknown>);
    const keys = Object.keys(settings);
    if (!keys.length) throw new ApiError(400, 'Nothing to update');
    const before = await engine.bucket(id);
    // Retention can't be weakened while it protects objects: compliance is permanent for its period.
    if (before.retention_mode === 'compliance' && keys.some((k) => k.startsWith('retention_'))) {
      const weaker =
        settings.retention_mode !== 'compliance' || Number(settings.retention_days) < Number(before.retention_days);
      if (weaker) throw new ApiError(423, 'Compliance retention can only be extended', 'object_locked');
    }
    const r = await db
      .query(
        `UPDATE storage.buckets SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
        [id, ...Object.values(settings)],
      )
      .catch((e) => {
        if (e.code === '23514') throw new ApiError(400, 'Invalid bucket settings', 'invalid');
        throw e;
      });
    engine.downloads?.forget(id);
    await audit(ctx, req, admin, 'bucket.update', id, settings);
    return r.rows[0];
  });

  app.post('/storage/v1/bucket/:id/empty', async (req) => {
    const admin = await requireService(ctx, req);
    const id = bucketId((req.params as { id: string }).id);
    let removed = 0;
    for (;;) {
      const names = (
        await db.query<{ name: string }>(`SELECT name FROM storage.objects WHERE bucket_id = $1 LIMIT 500`, [id])
      ).rows.map((r) => r.name);
      if (!names.length) break;
      removed += (await engine.remove(admin, id, names, { bypassGovernance: governanceBypass(req, admin) })).length;
    }
    await audit(ctx, req, admin, 'bucket.empty', id, { removed });
    return { message: 'Successfully emptied', removed };
  });

  app.delete('/storage/v1/bucket/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = bucketId((req.params as { id: string }).id);
    const r = await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = $1`, [id]);
    if (r.rows[0].n > 0) throw new ApiError(409, 'Bucket is not empty', 'bucket_not_empty');
    const d = await db.query(`DELETE FROM storage.buckets WHERE id = $1`, [id]);
    if (!d.rowCount) throw new ApiError(404, 'Bucket not found');
    await store.deleteBucket(id); // previous versions included
    const { rm } = await import('node:fs/promises');
    await rm(path.join(path.resolve(cfg.storageDir), '.transforms', id), { recursive: true, force: true });
    await audit(ctx, req, admin, 'bucket.delete', id);
    return reply.code(204).send();
  });

  // Objects ----------------------------------------------------------------

  // Uploads take the raw request body; register in a scope where any content type is a buffer.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: cfg.maxUploadBytes }, (_req, body, done) =>
      done(null, body),
    );

    const send = (reply: FastifyReply, row: ObjectRow) =>
      reply
        .code(200)
        .send({ Key: `${row.bucket_id}/${row.name}`, Id: row.id, size: Number(row.size), sha256: row.sha256 });

    const body = (req: FastifyRequest) => {
      const data = req.body as Buffer;
      if (!Buffer.isBuffer(data) || data.length === 0) throw new ApiError(400, 'Empty upload', 'empty');
      return data;
    };

    /** The upload: the raw body, or the file of a multipart form (Supabase's client sends one). */
    const content = (req: FastifyRequest) => {
      const type = String(req.headers['content-type'] ?? '');
      if (/^multipart\/form-data/i.test(type)) {
        const form = parseFormUpload(body(req), type);
        if (!form) throw new ApiError(400, 'The form has no file', 'empty');
        if (!form.data.length) throw new ApiError(400, 'Empty upload', 'empty');
        return {
          data: form.data,
          mime: normalizeMime(form.mime),
          cacheControl: validateCacheControl(form.cacheControl ?? req.headers['cache-control']),
        };
      }
      return {
        data: body(req),
        mime: normalizeMime(req.headers['content-type']),
        cacheControl: validateCacheControl(req.headers['cache-control']),
      };
    };

    const upload = async (req: FastifyRequest, reply: FastifyReply, mode: 'create' | 'update') => {
      const claims = await claimsFor(ctx, req);
      const params = req.params as { bucket: string; '*': string };
      const c = content(req);
      const row = await engine.write({
        claims,
        bucket: bucketId(params.bucket),
        name: objectName(params['*']),
        body: c.data,
        mime: c.mime,
        cacheControl: c.cacheControl,
        upsert: mode === 'update' || req.headers['x-upsert'] === 'true',
        inspect: { ip: req.ip },
      });
      return send(reply, row);
    };

    // Upload through a signed URL: no credentials needed, the token says who is uploading.
    scope.put('/storage/v1/object/upload/sign/:bucket/*', async (req, reply) => {
      const params = req.params as { bucket: string; '*': string };
      const bucket = bucketId(params.bucket);
      const name = objectName(params['*']);
      const grant = await jwt.verifyUploadToken(
        String((req.query as Record<string, string>).token ?? ''),
        bucket,
        name,
      );
      const c = content(req);
      const row = await engine.write({
        claims: { role: 'service_role' },
        bucket,
        name,
        body: c.data,
        mime: c.mime,
        cacheControl: c.cacheControl,
        upsert: grant.upsert,
        owner: grant.owner,
        replaces: grant.replaces,
        inspect: { ip: req.ip },
      });
      return send(reply, row);
    });

    scope.post('/storage/v1/object/:bucket/*', (req, reply) => upload(req, reply, 'create'));
    scope.put('/storage/v1/object/:bucket/*', (req, reply) => upload(req, reply, 'update'));
  });

  /**
   * Send an object: ranges (206), conditional requests (304), and caching headers. Public objects
   * are cacheable by browsers and CDNs, and tagged for targeted purges (Cache-Tag, Surrogate-Key).
   */
  async function serve(
    req: FastifyRequest,
    reply: FastifyReply,
    obj: ObjectRow,
    opts: { cacheable?: boolean; bucket?: BucketRow; via?: DownloadVia; claims?: Claims } = {},
  ) {
    // Not virus-scanned yet: its owner's only (public and signed links included); infected: nobody's.
    assertScanned(obj, opts.claims);
    const etag = `"${obj.sha256}"`;
    const size = Number(obj.size);
    const modified = new Date(obj.updated_at);
    if (opts.cacheable) {
      const cc = obj.cache_control ?? opts.bucket?.cache_control ?? 'max-age=3600';
      reply.header('Cache-Control', /\bpublic\b/.test(cc) ? cc : `public, ${cc}`);
      const tags = [bucketTag(obj.bucket_id), objectTag(obj.bucket_id, obj.name)];
      reply.header('Cache-Tag', tags.join(',')).header('Surrogate-Key', tags.join(' '));
    } else {
      reply.header('Cache-Control', 'private, no-store');
    }
    // ?download forces a download; ?download=name.ext also renames it.
    const download = (req.query as Record<string, string>).download;
    const inline = INLINE_SAFE.test(obj.mime_type) && download === undefined;
    const filename = (download || path.basename(obj.name)).replace(/[^\w.\- ]/g, '_').slice(0, 200);
    reply
      .header('Content-Type', obj.mime_type)
      .header('ETag', etag)
      .header('Last-Modified', modified.toUTCString())
      .header('Accept-Ranges', 'bytes')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);

    const inm = req.headers['if-none-match'];
    const ims = req.headers['if-modified-since'];
    if (
      (typeof inm === 'string' && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) ||
      (inm === undefined && typeof ims === 'string' && Date.parse(ims) >= Math.floor(modified.getTime() / 1000) * 1000)
    )
      return reply.code(304).send();

    // If-Range: only honour the range when the client's copy is current.
    const ifRange = req.headers['if-range'];
    const range = ifRange === undefined || ifRange === etag ? parseRange(req.headers.range, size) : null;
    if (range === 'unsatisfiable') return reply.code(416).header('Content-Range', `bytes */${size}`).send();
    // HEAD: answered by the GET handler; Fastify sends the headers and drops the body.
    const body = await engine.open(obj, range ?? undefined);
    if (!body) throw new ApiError(404, 'The object’s contents are missing from storage', 'not_found');
    if (opts.via && req.method === 'GET')
      engine.downloads?.observe({
        bucket: obj.bucket_id,
        name: obj.name,
        objectId: obj.id,
        claims: opts.claims,
        ip: req.ip,
        via: opts.via,
        bytes: range ? range.end - range.start + 1 : size,
      });
    if (range) {
      return reply
        .code(206)
        .header('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
        .header('Content-Length', range.end - range.start + 1)
        .send(body);
    }
    return reply.header('Content-Length', size).send(body);
  }

  const publicObject = async (req: FastifyRequest, reply: FastifyReply) => {
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    const { rows } = await db.query<ObjectRow & { b: BucketRow }>(
      `SELECT o.*, to_jsonb(b) AS b FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id
        WHERE b.public AND o.bucket_id = $1 AND o.name = $2`,
      [bucket, name],
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return serve(req, reply, rows[0], { cacheable: true, bucket: rows[0].b, via: 'public' });
  };
  app.get('/storage/v1/object/public/:bucket/*', publicObject);

  app.post('/storage/v1/object/sign/:bucket/*', async (req) => {
    const claims = await claimsFor(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    const expiresIn = Number(((req.body ?? {}) as Record<string, unknown>).expiresIn ?? 3600);
    if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 7 * 24 * 3600)
      throw new ApiError(400, 'expiresIn must be 1..604800 seconds');
    // Only callers who can read the object may sign it.
    const found = await db.asUser(
      claims,
      async (c) =>
        (await c.query(`SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name])).rowCount,
    );
    if (!found) throw new ApiError(404, 'Object not found', 'not_found');
    // With `transform`, the URL renders a resized image; the parameters are part of the signature.
    const rawTransform = ((req.body ?? {}) as Record<string, unknown>).transform;
    const transform =
      rawTransform && typeof rawTransform === 'object'
        ? parseTransform(rawTransform as Record<string, unknown>)
        : undefined;
    const token = await jwt.signStorageUrl(bucket, name, expiresIn, transform as Record<string, unknown> | undefined);
    const kind = transform ? 'render/image/sign' : 'object/sign';
    return {
      signedURL: forClient(
        req,
        `/storage/v1/${kind}/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}?token=${token}`,
      ),
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    };
  });

  /** Several signed URLs at once (Supabase's createSignedUrls). */
  app.post('/storage/v1/object/sign/:bucket', async (req) => {
    const claims = await claimsFor(ctx, req);
    const bucket = bucketId((req.params as { bucket: string }).bucket);
    const b = (req.body ?? {}) as { expiresIn?: unknown; paths?: unknown };
    const expiresIn = Number(b.expiresIn ?? 3600);
    if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 7 * 24 * 3600)
      throw new ApiError(400, 'expiresIn must be 1..604800 seconds');
    if (!Array.isArray(b.paths) || b.paths.length === 0 || b.paths.length > 1000)
      throw new ApiError(400, 'paths must be a list of 1 to 1000 object names');
    const names = b.paths.map(objectName);
    const visible = new Set(
      await db.asUser(claims, async (c) =>
        (
          await c.query<{ name: string }>(`SELECT name FROM storage.objects WHERE bucket_id = $1 AND name = ANY($2)`, [
            bucket,
            names,
          ])
        ).rows.map((r) => r.name),
      ),
    );
    return Promise.all(
      names.map(async (name) =>
        visible.has(name)
          ? {
              path: name,
              error: null,
              signedURL: forClient(
                req,
                `/storage/v1/object/sign/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}?token=${await jwt.signStorageUrl(bucket, name, expiresIn)}`,
              ),
            }
          : { path: name, error: 'Object not found', signedURL: null },
      ),
    );
  });

  const signedObject = async (req: FastifyRequest, reply: FastifyReply) => {
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    await jwt.verifyStorageUrl(String((req.query as Record<string, string>).token ?? ''), bucket, name);
    const { rows } = await db.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [
      bucket,
      name,
    ]);
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return serve(req, reply, rows[0], { via: 'signed' });
  };
  app.get('/storage/v1/object/sign/:bucket/*', signedObject);

  const ownObject = async (req: FastifyRequest, reply: FastifyReply) => {
    const claims = await claimsFor(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    const rows = await db.asUser(
      claims,
      async (c) =>
        (await c.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name]))
          .rows,
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return serve(req, reply, rows[0], { via: 'api', claims });
  };
  app.get('/storage/v1/object/authenticated/:bucket/*', ownObject);
  app.get('/storage/v1/object/:bucket/*', ownObject);

  app.delete('/storage/v1/object/:bucket/*', async (req, reply) => {
    const claims = await claimsFor(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const rows = await engine.remove(claims, bucketId(p.bucket), [objectName(p['*'])], {
      bypassGovernance: governanceBypass(req, claims),
    });
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return reply.code(204).send();
  });

  /** Delete several objects (Supabase's remove([...])): returns those deleted. */
  app.delete('/storage/v1/object/:bucket', async (req) => {
    const claims = await claimsFor(ctx, req);
    const bucket = bucketId((req.params as { bucket: string }).bucket);
    const prefixes = ((req.body ?? {}) as { prefixes?: unknown }).prefixes;
    if (!Array.isArray(prefixes) || !prefixes.length || prefixes.length > 1000)
      throw new ApiError(400, 'prefixes must be a list of 1 to 1000 object names');
    const rows = await engine.remove(claims, bucket, prefixes.map(objectName), {
      bypassGovernance: governanceBypass(req, claims),
    });
    return rows.map(objectInfo);
  });

  app.get('/storage/v1/object/info/:bucket/*', async (req) => {
    const claims = await claimsFor(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const rows = await db.asUser(
      claims,
      async (c) =>
        (
          await c.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [
            bucketId(p.bucket),
            objectName(p['*']),
          ])
        ).rows,
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return objectInfo(rows[0]);
  });

  /**
   * Move (rename) an object, optionally into another bucket. Runs as the caller:
   * they need UPDATE on the source row under RLS, and the new row must pass the policies.
   */
  app.post('/storage/v1/object/move', async (req) => {
    const claims = await claimsFor(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const from = bucketId(b.bucketId);
    const to = bucketId(b.destinationBucket ?? b.bucketId);
    const moved = await engine.move(claims, from, objectName(b.sourceKey), to, objectName(b.destinationKey));
    return { message: 'Successfully moved', Key: `${moved.bucket_id}/${moved.name}` };
  });

  app.post('/storage/v1/object/copy', async (req) => {
    const claims = await claimsFor(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const from = bucketId(b.bucketId);
    const to = bucketId(b.destinationBucket ?? b.bucketId);
    const copied = await engine.copy(
      claims,
      from,
      objectName(b.sourceKey),
      to,
      objectName(b.destinationKey),
      req.headers['x-upsert'] === 'true',
    );
    return { Key: `${copied.bucket_id}/${copied.name}`, Id: copied.id };
  });

  /**
   * Create a signed upload URL (valid 2 hours). The caller must be allowed to
   * create the object now (checked against RLS in a rolled-back transaction);
   * whoever holds the URL may then upload once, as the caller.
   */
  app.post('/storage/v1/object/upload/sign/:bucket/*', async (req) => {
    const claims = await claimsFor(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    const upsert = req.headers['x-upsert'] === 'true';
    await probeInsert(db, claims, bucket, name, upsert);
    // With upsert, the caller must also be allowed to update the object that is there now.
    const replaces = upsert ? await probeUpdate(db, claims, bucket, name) : null;
    const token = await jwt.signUploadToken(bucket, name, claims.sub ?? null, upsert && replaces !== null, replaces);
    const url = forClient(
      req,
      `/storage/v1/object/upload/sign/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}?token=${token}`,
    );
    return { url, signedUrl: url, token, path: name };
  });

  /**
   * List objects. Compatible defaults (every object under `prefix`, full names, by name); options:
   *  - sortBy: { column: name|size|created_at|updated_at|mime_type, order: asc|desc }
   *  - search: case-insensitive part of the name
   *  - delimiter: "/" lists one level, with sub-folders as { name, id: null } entries (names relative to prefix)
   *  - type: MIME type or prefix (image/, application/pdf); created_after / created_before (ISO dates)
   */
  app.post('/storage/v1/object/list/:bucket', async (req) => {
    const claims = await claimsFor(ctx, req);
    const bucket = bucketId((req.params as { bucket: string }).bucket);
    const b = (req.body ?? {}) as Record<string, unknown>;
    // Supabase's client expects one folder level, names relative to the folder, and a metadata
    // object per file (design 10); it says who it is in X-Client-Info.
    const supabase = /^supabase-/.test(String(req.headers['x-client-info'] ?? '')) && b.delimiter === undefined;
    let prefix = typeof b.prefix === 'string' ? b.prefix : '';
    if (supabase) {
      prefix = prefix.replace(/^\/+/, '');
      if (prefix && !prefix.endsWith('/')) prefix += '/';
      b.delimiter = '/';
    }
    const limit = Math.min(Math.max(Number(b.limit) || 100, 1), 1000);
    const offset = Math.max(Number(b.offset) || 0, 0);
    const sort = (b.sortBy ?? {}) as { column?: unknown; order?: unknown };
    const column = SORTABLE.has(String(sort.column)) ? String(sort.column) : 'name';
    const order = String(sort.order).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const where = ['bucket_id = $1', 'starts_with(name, $2)'];
    const vals: unknown[] = [bucket, prefix];
    if (typeof b.search === 'string' && b.search) {
      vals.push(`%${b.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      where.push(`name ILIKE $${vals.length}`);
    }
    if (typeof b.type === 'string' && b.type) {
      vals.push(b.type.endsWith('/') ? `${b.type}%` : b.type);
      where.push(`mime_type ${b.type.endsWith('/') ? 'LIKE' : '='} $${vals.length}`);
    }
    for (const [k, op] of [
      ['created_after', '>='],
      ['created_before', '<'],
    ] as const) {
      if (typeof b[k] === 'string') {
        if (!Number.isFinite(Date.parse(b[k] as string))) throw new ApiError(400, `${k} must be a date`);
        vals.push(b[k]);
        where.push(`created_at ${op} $${vals.length}`);
      }
    }
    if (b.delimiter === '/') {
      // One level: files directly under the prefix, and the folders below it.
      vals.push(prefix.length);
      const rel = `substr(name, $${vals.length} + 1)`;
      const sql = `
        WITH level AS (
          SELECT ${rel} AS rel, * FROM storage.objects WHERE ${where.join(' AND ')}
        ), entries AS (
          SELECT split_part(rel, '/', 1) AS name, NULL::uuid AS id, NULL::bigint AS size, NULL::text AS mime_type,
                 NULL::text AS sha256, NULL::uuid AS owner, NULL::int AS version, min(created_at) AS created_at, max(updated_at) AS updated_at,
                 true AS folder
            FROM level WHERE position('/' in rel) > 0 GROUP BY 1
          UNION ALL
          SELECT rel, id, size, mime_type, sha256, owner, version, created_at, updated_at, false
            FROM level WHERE position('/' in rel) = 0
        )
        SELECT * FROM entries ORDER BY folder DESC, ${column === 'name' ? 'name' : `${column} ${order} NULLS LAST, name`} ${column === 'name' ? order : ''}
        LIMIT ${limit} OFFSET ${offset}`;
      const rows = await db.asUser(claims, async (c) => (await c.query(sql, vals)).rows);
      if (supabase)
        return rows.map((r) => ({
          name: r.name,
          id: r.id,
          created_at: r.created_at,
          updated_at: r.updated_at,
          last_accessed_at: r.updated_at,
          metadata: r.folder
            ? null
            : {
                size: Number(r.size),
                mimetype: r.mime_type,
                eTag: `"${r.sha256}"`,
                lastModified: r.updated_at,
                contentLength: Number(r.size),
                httpStatusCode: 200,
              },
        }));
      return rows.map((r) => ({ ...r, size: r.size === null ? null : Number(r.size) }));
    }
    return db.asUser(claims, async (c) =>
      (
        await c.query(
          `SELECT id, name, size, mime_type, sha256, owner, version, created_at, updated_at FROM storage.objects
              WHERE ${where.join(' AND ')} ORDER BY ${column} ${order}, name LIMIT ${limit} OFFSET ${offset}`,
          vals,
        )
      ).rows.map((r) => ({ ...r, size: Number(r.size) })),
    );
  });

  // Versions and retention (service role, or an access token with storage permissions) -------

  app.get('/storage/v1/object/versions/:bucket/*', async (req) => {
    await requireService(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    const current = (
      await db.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name])
    ).rows[0];
    const old = (
      await db.query(
        `SELECT id, version, size, mime_type, sha256, created_at, replaced_at, reason, retain_until, legal_hold
           FROM storage.object_versions
          WHERE bucket_id = $1 AND name = $2 ORDER BY version DESC, replaced_at DESC LIMIT 1000`,
        [bucket, name],
      )
    ).rows;
    return {
      current: current ? objectInfo(current) : null,
      versions: old.map((v) => ({ ...v, size: Number(v.size) })),
    };
  });

  const versionRow = async (id: string) => {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(400, 'Invalid version id');
    const v = (await db.query(`SELECT * FROM storage.object_versions WHERE id = $1`, [id])).rows[0];
    if (!v) throw new ApiError(404, 'Version not found', 'not_found');
    return v as ObjectRow;
  };

  app.get('/storage/v1/object/version/:id', async (req, reply) => {
    await requireService(ctx, req);
    const v = await versionRow((req.params as { id: string }).id);
    return serve(req, reply, { ...v, updated_at: v.created_at });
  });

  /** Make a previous version current again (the current one becomes a version in turn). */
  app.post('/storage/v1/object/version/:id/restore', async (req) => {
    const admin = await requireService(ctx, req);
    const v = await versionRow((req.params as { id: string }).id);
    const body = await engine.open(v);
    if (!body) throw new ApiError(404, 'The version’s contents are missing from storage', 'not_found');
    const row = await engine.write({
      claims: admin,
      bucket: v.bucket_id,
      name: v.name,
      body,
      size: Number(v.size),
      mime: v.mime_type,
      cacheControl: v.cache_control,
      upsert: true,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    await audit(ctx, req, admin, 'object.restore_version', `${v.bucket_id}/${v.name}`, { version: v.version });
    return objectInfo(row);
  });

  app.delete('/storage/v1/object/version/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const v = await versionRow((req.params as { id: string }).id);
    const bypass = governanceBypass(req, admin);
    await engine.deleteVersion(v.id, { bypassGovernance: bypass });
    await audit(ctx, req, admin, 'object.delete_version', `${v.bucket_id}/${v.name}`, {
      version: v.version,
      ...(bypass ? { bypassed_governance: true } : {}),
    });
    return reply.code(204).send();
  });

  /** A previous version's retention and legal hold: locks follow versions (M6.9). */
  app.put('/storage/v1/object/version/:id/retention', async (req) => {
    const admin = await requireService(ctx, req);
    const v = await versionRow((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { retain_until?: unknown; legal_hold?: unknown };
    const sets: string[] = [];
    const vals: unknown[] = [v.id];
    if (b.retain_until !== undefined) {
      if (b.retain_until !== null && !Number.isFinite(Date.parse(String(b.retain_until))))
        throw new ApiError(400, 'retain_until must be a date or null');
      vals.push(b.retain_until);
      sets.push(`retain_until = $${vals.length}`);
    }
    if (b.legal_hold !== undefined) {
      vals.push(b.legal_hold === true);
      sets.push(`legal_hold = $${vals.length}`);
    }
    if (!sets.length) throw new ApiError(400, 'Nothing to update: send retain_until and/or legal_hold');
    const bypass = governanceBypass(req, admin);
    const c = await db.pool.connect();
    let row: Record<string, unknown> | undefined;
    try {
      await c.query('BEGIN');
      if (bypass) await c.query(`SELECT set_config('storage.bypass_governance', 'on', true)`);
      row = (
        await c.query(
          `UPDATE storage.object_versions SET ${sets.join(', ')} WHERE id = $1
           RETURNING id, version, retain_until, legal_hold`,
          vals,
        )
      ).rows[0];
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      storageError(e);
    } finally {
      c.release();
    }
    await audit(ctx, req, admin, 'object.version_retention', `${v.bucket_id}/${v.name}`, {
      version: v.version,
      retain_until: row?.retain_until ?? null,
      legal_hold: row?.legal_hold ?? false,
      ...(bypass ? { bypassed_governance: true } : {}),
    });
    return row;
  });

  /** Set an object's retention date and legal hold (compliance: only later dates). */
  app.put('/storage/v1/object/retention/:bucket/*', async (req) => {
    const admin = await requireService(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    const b = (req.body ?? {}) as { retain_until?: unknown; legal_hold?: unknown };
    const sets: string[] = [];
    const vals: unknown[] = [bucket, name];
    if (b.retain_until !== undefined) {
      if (b.retain_until !== null && !Number.isFinite(Date.parse(String(b.retain_until))))
        throw new ApiError(400, 'retain_until must be a date or null');
      vals.push(b.retain_until);
      sets.push(`retain_until = $${vals.length}`);
    }
    if (b.legal_hold !== undefined) {
      vals.push(b.legal_hold === true);
      sets.push(`legal_hold = $${vals.length}`);
    }
    if (!sets.length) throw new ApiError(400, 'Nothing to update: send retain_until and/or legal_hold');
    let row: ObjectRow | undefined;
    try {
      row = await db.asUser(admin, async (c) => {
        if (governanceBypass(req, admin)) await c.query(`SELECT set_config('storage.bypass_governance', 'on', true)`);
        return (
          await c.query<ObjectRow>(
            `UPDATE storage.objects SET ${sets.join(', ')} WHERE bucket_id = $1 AND name = $2 RETURNING *`,
            vals,
          )
        ).rows[0];
      });
    } catch (e) {
      storageError(e);
    }
    if (!row) throw new ApiError(404, 'Object not found', 'not_found');
    await audit(ctx, req, admin, 'object.retention', `${bucket}/${name}`, b);
    return objectInfo(row);
  });
}

/**
 * Can `claims` create (or, with upsert, replace) this object? Checked against RLS in a
 * rolled-back transaction; throws an API error if not.
 */
export async function probeInsert(db: Database, claims: Claims, bucket: string, name: string, upsert: boolean) {
  try {
    await db.asUser(claims, async (c) => {
      await c.query(
        `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256) VALUES ($1, $2, 0, 'application/octet-stream', '')`,
        [bucket, name],
      );
      throw new ProbeDone();
    });
  } catch (e) {
    if (e instanceof ProbeDone) return;
    const code = (e as { code?: string }).code;
    if (code === '23505' && !upsert) throw new ApiError(409, 'Object already exists', 'duplicate');
    if (code === '42501') throw new ApiError(403, 'Not allowed to upload here', 'forbidden');
    if (code === '23503') throw new ApiError(404, 'Bucket not found');
    if (code !== '23505') throw e;
  }
}

/**
 * Which object may `claims` overwrite at this name? Returns its id, or null when there is no object.
 * Checked as the caller (UPDATE under RLS, rolled back); throws 403 if the object exists but the
 * caller may not update it.
 */
export async function probeUpdate(db: Database, claims: Claims, bucket: string, name: string) {
  let id: string | null = null;
  try {
    await db.asUser(claims, async (c) => {
      const r = await c.query<{ id: string }>(
        `UPDATE storage.objects SET updated_at = updated_at WHERE bucket_id = $1 AND name = $2 RETURNING id`,
        [bucket, name],
      );
      id = r.rows[0]?.id ?? null;
      throw new ProbeDone();
    });
  } catch (e) {
    if (!(e instanceof ProbeDone)) {
      if ((e as { code?: string }).code === '42501')
        throw new ApiError(403, 'Not allowed to overwrite this object', 'forbidden');
      throw e;
    }
  }
  if (id) return id;
  const exists = await db.pool.query(`SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [
    bucket,
    name,
  ]);
  if (exists.rowCount) throw new ApiError(403, 'Not allowed to overwrite this object', 'forbidden');
  return null;
}

export function objectInfo(r: ObjectRow) {
  return {
    id: r.id,
    bucket_id: r.bucket_id,
    name: r.name,
    owner: r.owner,
    size: Number(r.size),
    mime_type: r.mime_type,
    sha256: r.sha256,
    cache_control: r.cache_control,
    version: r.version,
    encrypted: r.encryption !== null && r.encryption !== undefined,
    retain_until: r.retain_until,
    legal_hold: r.legal_hold,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}
