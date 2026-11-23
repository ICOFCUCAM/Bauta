import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';

interface ObjectRow {
  id: string;
  bucket_id: string;
  name: string;
  owner: string | null;
  size: string;
  mime_type: string;
  sha256: string;
  created_at: Date;
  updated_at: Date;
}

/** Types a browser may render inline. Everything else is forced to download (stored-XSS defence). */
const INLINE_SAFE =
  /^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm)|audio\/(mpeg|ogg|wav|webm)|application\/pdf|text\/plain)$/;

function objectName(raw: unknown): string {
  const name = String(raw ?? '');
  if (!name || name.length > 1024) throw new ApiError(400, 'Invalid object name');
  if (/[\x00-\x1f\x7f\\]/.test(name) || name.startsWith('/') || name.endsWith('/'))
    throw new ApiError(400, 'Invalid object name');
  if (name.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'))
    throw new ApiError(400, 'Invalid object name');
  return name;
}

function bucketId(raw: unknown): string {
  const id = String(raw ?? '');
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(id))
    throw new ApiError(400, 'Invalid bucket id (lowercase letters, digits, - and _)');
  return id;
}

export function storageRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg, jwt } = ctx;
  const root = path.resolve(cfg.storageDir);
  // Files are stored under their UUID — user-supplied names never touch the filesystem.
  const filePath = (bucket: string, id: string) => path.join(root, bucket, id);

  // Buckets ----------------------------------------------------------------

  app.post('/storage/v1/bucket', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const id = bucketId(b.id ?? b.name);
    const mimes = b.allowed_mime_types;
    if (mimes !== undefined && mimes !== null && (!Array.isArray(mimes) || mimes.some((m) => typeof m !== 'string'))) {
      throw new ApiError(400, 'allowed_mime_types must be an array of strings');
    }
    await db
      .query(`INSERT INTO storage.buckets (id, public, file_size_limit, allowed_mime_types) VALUES ($1, $2, $3, $4)`, [
        id,
        b.public === true,
        b.file_size_limit ?? null,
        mimes ?? null,
      ])
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(409, 'Bucket already exists', 'duplicate');
        throw e;
      });
    await mkdir(path.join(root, id), { recursive: true });
    await audit(ctx, req, admin, 'bucket.create', id, { public: b.public === true });
    return { name: id };
  });

  app.get('/storage/v1/bucket', async (req) => {
    const claims = await claimsFor(ctx, req);
    return db.asUser(claims, async (c) => (await c.query(`SELECT * FROM storage.buckets ORDER BY id`)).rows);
  });

  app.delete('/storage/v1/bucket/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = bucketId((req.params as { id: string }).id);
    const r = await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = $1`, [id]);
    if (r.rows[0].n > 0) throw new ApiError(409, 'Bucket is not empty', 'bucket_not_empty');
    const d = await db.query(`DELETE FROM storage.buckets WHERE id = $1`, [id]);
    if (!d.rowCount) throw new ApiError(404, 'Bucket not found');
    await rm(path.join(root, id), { recursive: true, force: true });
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

    const upload = async (req: FastifyRequest, reply: FastifyReply, mode: 'create' | 'update') => {
      const claims = await claimsFor(ctx, req);
      const params = req.params as { bucket: string; '*': string };
      const bucket = bucketId(params.bucket);
      const name = objectName(params['*']);
      const data = req.body as Buffer;
      if (!Buffer.isBuffer(data) || data.length === 0) throw new ApiError(400, 'Empty upload');
      const mime = String(req.headers['content-type'] ?? 'application/octet-stream')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)) throw new ApiError(400, 'Invalid content-type');

      const b = (await db.query(`SELECT * FROM storage.buckets WHERE id = $1`, [bucket])).rows[0];
      if (!b) throw new ApiError(404, 'Bucket not found');
      if (b.file_size_limit && data.length > Number(b.file_size_limit))
        throw new ApiError(413, 'File exceeds the bucket size limit');
      if (
        b.allowed_mime_types &&
        !b.allowed_mime_types.some((m: string) => m === mime || (m.endsWith('/*') && mime.startsWith(m.slice(0, -1))))
      ) {
        throw new ApiError(415, `Content type ${mime} is not allowed in this bucket`);
      }
      const sha = createHash('sha256').update(data).digest('hex');
      const upsert = mode === 'update' || req.headers['x-upsert'] === 'true';

      const row = await db.asUser(claims, async (c) => {
        const sql = upsert
          ? `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (bucket_id, name) DO UPDATE SET size = EXCLUDED.size, mime_type = EXCLUDED.mime_type,
               sha256 = EXCLUDED.sha256, updated_at = now() RETURNING *`
          : `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256) VALUES ($1, $2, $3, $4, $5) RETURNING *`;
        let r;
        try {
          r = await c.query<ObjectRow>(sql, [bucket, name, data.length, mime, sha]);
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === '23505')
            throw new ApiError(409, 'Object already exists (send x-upsert: true to overwrite)', 'duplicate');
          if (code === '42501') throw new ApiError(403, 'Not allowed to write to this bucket', 'forbidden');
          throw e;
        }
        const obj = r.rows[0];
        // Write before commit: if the disk write fails, the row is rolled back.
        await mkdir(path.join(root, bucket), { recursive: true });
        const tmp = filePath(bucket, `.${obj.id}.${randomUUID()}.tmp`);
        await writeFile(tmp, data, { mode: 0o600 });
        await rename(tmp, filePath(bucket, obj.id));
        return obj;
      });
      return reply.code(200).send({ Key: `${bucket}/${name}`, Id: row.id, size: Number(row.size), sha256: row.sha256 });
    };

    scope.post('/storage/v1/object/:bucket/*', (req, reply) => upload(req, reply, 'create'));
    scope.put('/storage/v1/object/:bucket/*', (req, reply) => upload(req, reply, 'update'));
  });

  async function serve(reply: FastifyReply, obj: ObjectRow, cacheable = false) {
    reply.header('Cache-Control', cacheable ? 'public, max-age=3600' : 'private, no-store');
    const inline = INLINE_SAFE.test(obj.mime_type);
    const filename = path.basename(obj.name).replace(/[^\w.\- ]/g, '_');
    reply
      .header('Content-Type', obj.mime_type)
      .header('Content-Length', obj.size)
      .header('ETag', `"${obj.sha256}"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
    return reply.send(createReadStream(filePath(obj.bucket_id, obj.id)));
  }

  app.get('/storage/v1/object/public/:bucket/*', async (req, reply) => {
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    const { rows } = await db.query<ObjectRow>(
      `SELECT o.* FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id
        WHERE b.public AND o.bucket_id = $1 AND o.name = $2`,
      [bucket, name],
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return serve(reply, rows[0], true);
  });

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
    const token = await jwt.signStorageUrl(bucket, name, expiresIn);
    return {
      signedURL: `/storage/v1/object/sign/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}?token=${token}`,
    };
  });

  app.get('/storage/v1/object/sign/:bucket/*', async (req, reply) => {
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    await jwt.verifyStorageUrl(String((req.query as Record<string, string>).token ?? ''), bucket, name);
    const { rows } = await db.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [
      bucket,
      name,
    ]);
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return serve(reply, rows[0]);
  });

  app.get('/storage/v1/object/:bucket/*', async (req, reply) => {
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
    return serve(reply, rows[0]);
  });

  app.delete('/storage/v1/object/:bucket/*', async (req, reply) => {
    const claims = await claimsFor(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const bucket = bucketId(p.bucket);
    const name = objectName(p['*']);
    const rows = await db.asUser(
      claims,
      async (c) =>
        (
          await c.query<ObjectRow>(`DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2 RETURNING *`, [
            bucket,
            name,
          ])
        ).rows,
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    await rm(filePath(bucket, rows[0].id), { force: true });
    return reply.code(204).send();
  });

  app.post('/storage/v1/object/list/:bucket', async (req) => {
    const claims = await claimsFor(ctx, req);
    const bucket = bucketId((req.params as { bucket: string }).bucket);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const prefix = typeof b.prefix === 'string' ? b.prefix : '';
    const limit = Math.min(Math.max(Number(b.limit) || 100, 1), 1000);
    const offset = Math.max(Number(b.offset) || 0, 0);
    return db.asUser(
      claims,
      async (c) =>
        (
          await c.query(
            `SELECT id, name, size, mime_type, sha256, owner, created_at, updated_at FROM storage.objects
          WHERE bucket_id = $1 AND starts_with(name, $2) ORDER BY name LIMIT $3 OFFSET $4`,
            [bucket, prefix, limit, offset],
          )
        ).rows,
    );
  });
}
