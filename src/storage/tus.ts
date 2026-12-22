import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { claimsFor, type Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { normalizeMime, validateCacheControl } from './engine.js';
import { bucketId, objectName, probeInsert } from './routes.js';
import { UploadStore, type UploadRow } from './uploads.js';

/**
 * Resumable uploads with the TUS 1.0 protocol (https://tus.io), at the same address as Supabase:
 * /storage/v1/upload/resumable. Works with tus-js-client, Uppy and the other TUS clients.
 *
 * Extensions: creation, creation-with-upload, termination, expiration. Metadata (Upload-Metadata):
 * bucketName, objectName, contentType, cacheControl. `x-upsert: true` allows replacing.
 * Each PATCH is stored as a part, so an interrupted upload resumes from the last completed PATCH
 * (send it in chunks, e.g. 6 MB, to lose little on an interruption).
 */

export const TUS_PATH = '/storage/v1/upload/resumable';
export const TUS_HEADERS = {
  'Tus-Resumable': '1.0.0',
  'Tus-Version': '1.0.0',
  'Tus-Extension': 'creation,creation-with-upload,termination,expiration',
};

function parseMetadata(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw !== 'string' || !raw) return out;
  for (const pair of raw.split(',')) {
    const [k, v] = pair.trim().split(' ');
    if (!k) continue;
    out[k] = v ? Buffer.from(v, 'base64').toString('utf8') : '';
  }
  return out;
}

const httpDate = (d: Date) => d.toUTCString();

/** The size limit is read per request: STORAGE_MAX_RESUMABLE_BYTES applies without a restart. */
export function tusRoutes(app: FastifyInstance, ctx: Ctx, uploads: UploadStore, maxBytesOf: () => number) {
  const { db } = ctx;

  app.register(async (scope) => {
    // PATCH bodies are read from the request stream (req.raw), never buffered or parsed: req.body
    // stays empty, so nothing else (e.g. Sentinel's inspection) touches the stream.
    scope.addContentTypeParser('application/offset+octet-stream', (_req, _payload, done) => done(null, undefined));

    const tus = (reply: FastifyReply) => {
      for (const [k, v] of Object.entries(TUS_HEADERS)) reply.header(k, v);
      return reply.header('Tus-Max-Size', String(maxBytesOf())).header('Cache-Control', 'no-store');
    };

    const offsetOf = async (u: UploadRow) =>
      Number(
        (
          await db.query<{ n: string }>(
            `SELECT coalesce(sum(size), 0) AS n FROM storage.upload_parts WHERE upload_id = $1`,
            [u.id],
          )
        ).rows[0].n,
      );

    /**
     * Store a PATCH body as the next part, and finish the upload when it is complete. Sets the TUS
     * headers; returns false (and sends 409) when the client's offset is not the server's.
     */
    const append = async (req: FastifyRequest, reply: FastifyReply, u: UploadRow, claims: Claims) => {
      const length = Number(u.length);
      const offset = await offsetOf(u);
      const claimed = Number(req.headers['upload-offset']);
      if (!Number.isInteger(claimed) || claimed !== offset) {
        await tus(reply)
          .code(409)
          .header('Upload-Offset', String(offset))
          .send({
            error: 'offset_mismatch',
            message: `The upload is at byte ${offset}; resume from there`,
          });
        return false;
      }
      const parts = (await uploads.parts(u)).length;
      const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
      const body = hasBody ? (req.raw as AsyncIterable<Buffer>) : undefined;
      let received = 0;
      if (body && typeof (body as AsyncIterable<Buffer>)[Symbol.asyncIterator] === 'function') {
        const part = await uploads.putPart(u, parts + 1, body, length - offset);
        received = part.size;
        if (received === 0)
          await db.query(`DELETE FROM storage.upload_parts WHERE upload_id = $1 AND part_number = $2`, [
            u.id,
            parts + 1,
          ]);
      }
      const now = offset + received;
      tus(reply).header('Upload-Offset', String(now)).header('Upload-Expires', httpDate(u.expires_at));
      if (now === length) {
        const row = await uploads.complete(u, claims, undefined, req.ip);
        reply.header('X-Object-Id', row.id);
      }
      return true;
    };

    scope.post(TUS_PATH, async (req, reply) => {
      const claims = await claimsFor(ctx, req);
      if (req.headers['tus-resumable'] !== '1.0.0') return tus(reply).code(412).send();
      if (req.headers['upload-defer-length'])
        throw new ApiError(400, 'Upload-Length is required (deferred lengths are not supported)', 'length_required');
      const length = Number(req.headers['upload-length']);
      if (!Number.isSafeInteger(length) || length <= 0)
        throw new ApiError(400, 'Upload-Length must be a positive number of bytes', 'invalid_length');
      if (length > maxBytesOf())
        return tus(reply)
          .code(413)
          .send({ error: 'too_large', message: `Larger than ${maxBytesOf()} bytes` });
      const meta = parseMetadata(req.headers['upload-metadata']);
      const bucket = bucketId(meta.bucketName);
      const name = objectName(meta.objectName);
      const mime = normalizeMime(meta.contentType ?? 'application/octet-stream');
      const upsert = req.headers['x-upsert'] === 'true';
      // Refuse now, not after the whole file has been sent.
      uploads.engine.checkUpload(await uploads.engine.bucket(bucket), mime, length, maxBytesOf());
      await probeInsert(db, claims, bucket, name, upsert);
      const u = await uploads.create({
        kind: 'tus',
        bucket,
        name,
        claims,
        upsert,
        length,
        mime,
        cacheControl: validateCacheControl(meta.cacheControl),
        metadata: meta,
      });
      reply.code(201).header('Location', `${TUS_PATH}/${u.id}`);
      // creation-with-upload: the first bytes may come with the creation request.
      if (req.headers['content-type'] === 'application/offset+octet-stream') {
        req.headers['upload-offset'] = '0';
        if (!(await append(req, reply, u, claims))) return reply;
        return reply.code(201).send();
      }
      return tus(reply).header('Upload-Expires', httpDate(u.expires_at)).send();
    });

    const load = async (req: FastifyRequest) => {
      const claims = await claimsFor(ctx, req);
      const u = await uploads.get((req.params as { id: string }).id, 'tus');
      // The same answer for "no such upload" and "someone else's upload".
      if (!u || !UploadStore.sameUploader(u, claims)) throw new ApiError(404, 'Upload not found', 'not_found');
      return { u, claims };
    };

    scope.head(`${TUS_PATH}/:id`, async (req, reply) => {
      const { u } = await load(req);
      return tus(reply)
        .header('Upload-Offset', String(await offsetOf(u)))
        .header('Upload-Length', String(u.length))
        .header('Upload-Expires', httpDate(u.expires_at))
        .code(200)
        .send();
    });

    scope.patch(`${TUS_PATH}/:id`, async (req, reply) => {
      if (req.headers['content-type'] !== 'application/offset+octet-stream')
        return tus(reply)
          .code(415)
          .send({ error: 'unsupported_media_type', message: 'Use application/offset+octet-stream' });
      const { u, claims } = await load(req);
      if (!(await append(req, reply, u, claims))) return reply;
      return reply.code(204).send();
    });

    scope.delete(`${TUS_PATH}/:id`, async (req, reply) => {
      const { u } = await load(req);
      await uploads.abort(u);
      return tus(reply).code(204).send();
    });
  });
}
