import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { parseTransform } from '../images/service.js';
import type { Claims } from '../db/index.js';

/** Thrown to roll back a permission probe transaction. */
class ProbeDone extends Error {}

interface ObjectRow {
  id: string;
  bucket_id: string;
  name: string;
  owner: string | null;
  size: string;
  mime_type: string;
  sha256: string;
  cache_control: string | null;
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
      const row = await storeObject(req, claims, bucketId(params.bucket), objectName(params['*']), {
        upsert: mode === 'update' || req.headers['x-upsert'] === 'true',
      });
      return reply
        .code(200)
        .send({ Key: `${row.bucket_id}/${row.name}`, Id: row.id, size: Number(row.size), sha256: row.sha256 });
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
      const row = await storeObject(req, { role: 'service_role' }, bucket, name, {
        upsert: grant.upsert,
        owner: grant.owner,
      });
      return reply
        .code(200)
        .send({ Key: `${row.bucket_id}/${row.name}`, Id: row.id, size: Number(row.size), sha256: row.sha256 });
    });

    scope.post('/storage/v1/object/:bucket/*', (req, reply) => upload(req, reply, 'create'));
    scope.put('/storage/v1/object/:bucket/*', (req, reply) => upload(req, reply, 'update'));
  });

  /**
   * Validate and store an upload. The row is written as `claims` (so RLS
   * decides), and the file is written before commit so a failed disk write
   * leaves no row behind.
   */
  async function storeObject(
    req: FastifyRequest,
    claims: Claims,
    bucket: string,
    name: string,
    opts: { upsert: boolean; owner?: string | null },
  ): Promise<ObjectRow> {
    const data = req.body as Buffer;
    if (!Buffer.isBuffer(data) || data.length === 0) throw new ApiError(400, 'Empty upload');
    const mime = String(req.headers['content-type'] ?? 'application/octet-stream')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)) throw new ApiError(400, 'Invalid content-type');
    const cacheControl = req.headers['cache-control'] === undefined ? null : String(req.headers['cache-control']);
    if (cacheControl !== null && !/^[\w\-=, ]{1,100}$/.test(cacheControl))
      throw new ApiError(400, 'Invalid cache-control');

    const b = (await db.query(`SELECT * FROM storage.buckets WHERE id = $1`, [bucket])).rows[0];
    if (!b) throw new ApiError(404, 'Bucket not found');
    if (b.file_size_limit && data.length > Number(b.file_size_limit)) {
      throw new ApiError(413, 'File exceeds the bucket size limit');
    }
    if (
      b.allowed_mime_types &&
      !b.allowed_mime_types.some((m: string) => m === mime || (m.endsWith('/*') && mime.startsWith(m.slice(0, -1))))
    ) {
      throw new ApiError(415, `Content type ${mime} is not allowed in this bucket`);
    }
    const sha = createHash('sha256').update(data).digest('hex');
    const ownerCol = opts.owner !== undefined ? ', owner' : '';
    const ownerVal = opts.owner !== undefined ? ', $7' : '';
    const values: unknown[] = [bucket, name, data.length, mime, sha, cacheControl];
    if (opts.owner !== undefined) values.push(opts.owner);

    return db.asUser(claims, async (c) => {
      const insert = `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256, cache_control${ownerCol})
                      VALUES ($1, $2, $3, $4, $5, $6${ownerVal})`;
      const sql = opts.upsert
        ? `${insert} ON CONFLICT (bucket_id, name) DO UPDATE SET size = EXCLUDED.size, mime_type = EXCLUDED.mime_type,
             sha256 = EXCLUDED.sha256, cache_control = EXCLUDED.cache_control, updated_at = now() RETURNING *`
        : `${insert} RETURNING *`;
      let r;
      try {
        r = await c.query<ObjectRow>(sql, values);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '23505') {
          throw new ApiError(409, 'Object already exists (send x-upsert: true to overwrite)', 'duplicate');
        }
        if (code === '42501') throw new ApiError(403, 'Not allowed to write to this bucket', 'forbidden');
        throw e;
      }
      const obj = r.rows[0];
      await writeBlob(bucket, obj.id, data);
      return obj;
    });
  }

  async function writeBlob(bucket: string, id: string, data: Buffer) {
    await mkdir(path.join(root, bucket), { recursive: true });
    const tmp = filePath(bucket, `.${id}.${randomUUID()}.tmp`);
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, filePath(bucket, id));
  }

  async function serve(req: FastifyRequest, reply: FastifyReply, obj: ObjectRow, cacheable = false) {
    reply.header(
      'Cache-Control',
      cacheable ? (obj.cache_control ?? 'max-age=3600').replace(/^(?!public)/, 'public, ') : 'private, no-store',
    );
    // ?download forces a download; ?download=name.ext also renames it.
    const download = (req.query as Record<string, string>).download;
    const inline = INLINE_SAFE.test(obj.mime_type) && download === undefined;
    const filename = (download || path.basename(obj.name)).replace(/[^\w.\- ]/g, '_').slice(0, 200);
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
    return serve(req, reply, rows[0], true);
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
    // With `transform`, the URL renders a resized image; the parameters are part of the signature.
    const rawTransform = ((req.body ?? {}) as Record<string, unknown>).transform;
    const transform =
      rawTransform && typeof rawTransform === 'object'
        ? parseTransform(rawTransform as Record<string, unknown>)
        : undefined;
    const token = await jwt.signStorageUrl(bucket, name, expiresIn, transform as Record<string, unknown> | undefined);
    const kind = transform ? 'render/image/sign' : 'object/sign';
    return {
      signedURL: `/storage/v1/${kind}/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}?token=${token}`,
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
    return serve(req, reply, rows[0]);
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
    return serve(req, reply, rows[0]);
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
    // Resized variants of a deleted image must not outlive it.
    await rm(path.join(root, '.transforms', bucket, rows[0].id), { recursive: true, force: true });
    return reply.code(204).send();
  });

  app.put('/storage/v1/bucket/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const id = bucketId((req.params as { id: string }).id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const sets: string[] = [];
    const vals: unknown[] = [id];
    if (b.public !== undefined) {
      vals.push(b.public === true);
      sets.push(`public = $${vals.length}`);
    }
    if (b.file_size_limit !== undefined) {
      vals.push(b.file_size_limit === null ? null : Number(b.file_size_limit));
      sets.push(`file_size_limit = $${vals.length}`);
    }
    if (b.allowed_mime_types !== undefined) {
      const m = b.allowed_mime_types;
      if (m !== null && (!Array.isArray(m) || m.some((x) => typeof x !== 'string'))) {
        throw new ApiError(400, 'allowed_mime_types must be an array of strings');
      }
      vals.push(m);
      sets.push(`allowed_mime_types = $${vals.length}`);
    }
    if (!sets.length) throw new ApiError(400, 'Nothing to update');
    const r = await db.query(`UPDATE storage.buckets SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, vals);
    if (!r.rowCount) throw new ApiError(404, 'Bucket not found');
    await audit(ctx, req, admin, 'bucket.update', id, b);
    return r.rows[0];
  });

  app.get('/storage/v1/object/info/:bucket/*', async (req) => {
    const claims = await claimsFor(ctx, req);
    const p = req.params as { bucket: string; '*': string };
    const rows = await db.asUser(
      claims,
      async (c) =>
        (
          await c.query<ObjectRow>(
            `SELECT id, bucket_id, name, owner, size, mime_type, sha256, cache_control, created_at, updated_at
             FROM storage.objects WHERE bucket_id = $1 AND name = $2`,
            [bucketId(p.bucket), objectName(p['*'])],
          )
        ).rows,
    );
    if (!rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
    return { ...rows[0], size: Number(rows[0].size) };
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
    const src = objectName(b.sourceKey);
    const dst = objectName(b.destinationKey);
    const moved = await db.asUser(claims, async (c) => {
      let r;
      try {
        r = await c.query<ObjectRow>(
          `UPDATE storage.objects SET bucket_id = $3, name = $4, updated_at = now()
            WHERE bucket_id = $1 AND name = $2 RETURNING *`,
          [from, src, to, dst],
        );
      } catch (e) {
        if ((e as { code?: string }).code === '23505')
          throw new ApiError(409, 'Destination already exists', 'duplicate');
        throw e;
      }
      if (!r.rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
      if (from !== to) {
        // Copy inside the transaction; delete the original only after commit,
        // so a failed commit can never separate a row from its file.
        await mkdir(path.join(root, to), { recursive: true });
        await copyFile(filePath(from, r.rows[0].id), filePath(to, r.rows[0].id));
      }
      return r.rows[0];
    });
    if (from !== to) await rm(filePath(from, moved.id), { force: true });
    return { message: 'Successfully moved', Key: `${moved.bucket_id}/${moved.name}` };
  });

  app.post('/storage/v1/object/copy', async (req) => {
    const claims = await claimsFor(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const from = bucketId(b.bucketId);
    const to = bucketId(b.destinationBucket ?? b.bucketId);
    const src = objectName(b.sourceKey);
    const dst = objectName(b.destinationKey);
    const copied = await db.asUser(claims, async (c) => {
      const source = (
        await c.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [from, src])
      ).rows[0];
      if (!source) throw new ApiError(404, 'Object not found', 'not_found');
      let r;
      try {
        r = await c.query<ObjectRow>(
          `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256, cache_control)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [to, dst, source.size, source.mime_type, source.sha256, source.cache_control],
        );
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '23505') throw new ApiError(409, 'Destination already exists', 'duplicate');
        if (code === '42501') throw new ApiError(403, 'Not allowed to write to the destination', 'forbidden');
        throw e;
      }
      await mkdir(path.join(root, to), { recursive: true });
      await copyFile(filePath(from, source.id), filePath(to, r.rows[0].id));
      return r.rows[0];
    });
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
    try {
      await db.asUser(claims, async (c) => {
        await c.query(
          `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256) VALUES ($1, $2, 0, 'application/octet-stream', '')`,
          [bucket, name],
        );
        throw new ProbeDone();
      });
    } catch (e) {
      if (!(e instanceof ProbeDone)) {
        const code = (e as { code?: string }).code;
        if (code === '23505' && !upsert) throw new ApiError(409, 'Object already exists', 'duplicate');
        if (code === '42501') throw new ApiError(403, 'Not allowed to upload here', 'forbidden');
        if (code === '23503') throw new ApiError(404, 'Bucket not found');
        if (code !== '23505') throw e;
      }
    }
    const token = await jwt.signUploadToken(bucket, name, claims.sub ?? null, upsert);
    const url = `/storage/v1/object/upload/sign/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}?token=${token}`;
    return { url, token, path: name };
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
