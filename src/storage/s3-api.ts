import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SecretBox } from '../auth/mfa.js';
import { audit, requireService, type Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { assertScanned, normalizeMime, validateCacheControl, type ObjectRow, type StorageEngine } from './engine.js';
import { bucketId, objectName, parseRange, probeInsert } from './routes.js';
import { encodeKey, xmlDecode, xmlEscape, xmlValue } from './s3.js';
import { decodeChunked, verifyPlain, type ChunkSigning } from './s3-chunked.js';
import { S3ApiError } from './s3-errors.js';
import { UploadStore, type UploadRow } from './uploads.js';

/**
 * An S3-compatible API for Storage (design 06), at /storage/v1/s3 (path-style addressing): the
 * AWS CLI and SDKs, rclone, Cyberduck and other S3 tools work with it.
 *
 * Authentication (AWS Signature Version 4, in headers or presigned URLs):
 *  - S3 access keys created in Studio or the admin API: full storage access (or read-only, or
 *    limited to some buckets), like the service role.
 *  - A user's session: access key id = anything (e.g. the project name), secret = the anon key,
 *    session token = the user's access token. Requests then run as that user, under RLS.
 *
 * Every object operation goes through the storage engine, so bucket rules, quotas, retention,
 * versioning, encryption, replication and CDN purges apply exactly as with the REST API.
 */

export const S3_PREFIX = '/storage/v1/s3';

const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
const NS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';
const iso = (d: Date) => new Date(d).toISOString().replace(/\.\d{3}Z$/, '.000Z');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();

interface Caller {
  claims: Claims;
  /** S3 access key: read-only, and the buckets it may use (null: all). */
  readOnly: boolean;
  buckets: string[] | null;
  accessKeyId: string;
  signing: ChunkSigning;
}

export function s3Routes(app: FastifyInstance, ctx: Ctx, engine: StorageEngine, uploads: UploadStore) {
  const { db, jwt } = ctx;
  const box = new SecretBox(ctx.cfg.jwtSecret, 's3-credential-encryption');

  // ------------------------------------------------------------------ authentication

  async function authenticate(req: FastifyRequest, url: URL): Promise<Caller> {
    const q = url.searchParams;
    const presigned = q.has('X-Amz-Signature');
    let accessKeyId: string, date: string, region: string, service: string, signedHeaders: string[], signature: string;
    let amzDate: string;
    if (presigned) {
      if (q.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256')
        throw new S3ApiError(400, 'AuthorizationQueryParametersError', 'X-Amz-Algorithm must be AWS4-HMAC-SHA256');
      [accessKeyId, date, region, service] = (q.get('X-Amz-Credential') ?? '').split('/');
      signedHeaders = (q.get('X-Amz-SignedHeaders') ?? '').split(';');
      signature = q.get('X-Amz-Signature') ?? '';
      amzDate = q.get('X-Amz-Date') ?? '';
      const expires = Number(q.get('X-Amz-Expires'));
      if (!Number.isInteger(expires) || expires < 1 || expires > 604800)
        throw new S3ApiError(400, 'AuthorizationQueryParametersError', 'X-Amz-Expires must be 1 to 604800');
      if (parseAmzDate(amzDate) + expires * 1000 < Date.now())
        throw new S3ApiError(403, 'AccessDenied', 'Request has expired');
    } else {
      const auth = String(req.headers.authorization ?? '');
      const m =
        /^AWS4-HMAC-SHA256\s+Credential=([^/,\s]+)\/(\d{8})\/([^/,\s]+)\/([^/,\s]+)\/aws4_request,\s*SignedHeaders=([^,\s]+),\s*Signature=([0-9a-f]{64})$/.exec(
          auth,
        );
      if (!m) throw new S3ApiError(403, 'AccessDenied', 'Requests must be signed with AWS Signature Version 4');
      [, accessKeyId, date, region, service] = m;
      signedHeaders = m[5].split(';');
      signature = m[6];
      amzDate = String(req.headers['x-amz-date'] ?? '');
      // Signed requests are valid for 15 minutes either way (replay window, clock skew).
      if (Math.abs(parseAmzDate(amzDate) - Date.now()) > 15 * 60_000)
        throw new S3ApiError(403, 'RequestTimeTooSkewed', 'The request time is too far from the server time');
    }
    if (service !== 's3' || amzDate.slice(0, 8) !== date)
      throw new S3ApiError(403, 'AuthorizationHeaderMalformed', 'The credential scope is invalid');
    if (!signedHeaders.includes('host')) throw new S3ApiError(403, 'AccessDenied', 'The host header must be signed');
    // As on AWS, every x-amz-* header must be signed: otherwise whoever holds a presigned PUT
    // could add x-amz-copy-source and copy any object the key can read to that destination, or
    // add x-amz-bypass-governance-retention to a presigned DELETE. (A presigned URL's payload is
    // UNSIGNED-PAYLOAD, so its x-amz-content-sha256 may go unsigned.)
    const unsigned = Object.keys(req.headers).filter(
      (h) => h.startsWith('x-amz-') && !signedHeaders.includes(h) && !(presigned && h === 'x-amz-content-sha256'),
    );
    if (unsigned.length)
      throw new S3ApiError(
        403,
        'AccessDenied',
        `There were headers present in the request which were not signed: ${unsigned.join(', ')}`,
      );

    // Who is it, and which secret signs for them?
    const sessionToken = presigned ? q.get('X-Amz-Security-Token') : (req.headers['x-amz-security-token'] as string);
    let caller: Omit<Caller, 'signing'>;
    let secret: string;
    if (sessionToken) {
      let claims: Claims;
      try {
        claims = await jwt.verify(sessionToken);
      } catch {
        throw new S3ApiError(403, 'InvalidToken', 'The session token is invalid or expired');
      }
      if (claims.role === 'service_role')
        throw new S3ApiError(403, 'AccessDenied', 'Use an S3 access key, not the service key, for full access');
      secret = await jwt.anonKey;
      caller = { claims, readOnly: false, buckets: null, accessKeyId };
    } else {
      const key = (
        await db.query<{
          secret_sealed: string;
          read_only: boolean;
          buckets: string[] | null;
          revoked_at: Date | null;
        }>(
          `SELECT secret_sealed, read_only, buckets, revoked_at FROM storage.s3_credentials WHERE access_key_id = $1`,
          [accessKeyId],
        )
      ).rows[0];
      if (!key || key.revoked_at) throw new S3ApiError(403, 'InvalidAccessKeyId', 'The access key does not exist');
      secret = box.open(key.secret_sealed).toString();
      caller = {
        claims: { role: 'service_role', actor: `s3:${accessKeyId}` },
        readOnly: key.read_only,
        buckets: key.buckets,
        accessKeyId,
      };
    }

    // The canonical request, from the request exactly as the client sent it.
    const query: [string, string][] = [];
    const rawQuery = (req.raw.url ?? '').split('?')[1] ?? '';
    for (const part of rawQuery.split('&').filter(Boolean)) {
      const i = part.indexOf('=');
      const k = decodeURIComponent((i < 0 ? part : part.slice(0, i)).replace(/\+/g, '%20'));
      const v = i < 0 ? '' : decodeURIComponent(part.slice(i + 1).replace(/\+/g, '%20'));
      if (presigned && k === 'X-Amz-Signature') continue;
      query.push([encodeKey(k, false), encodeKey(v, false)]);
    }
    query.sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
    const headers = signedHeaders.map((h) => {
      const v = req.headers[h];
      return `${h}:${(Array.isArray(v) ? v.join(',') : String(v ?? '')).trim().replace(/\s+/g, ' ')}\n`;
    });
    const payloadHash = presigned ? 'UNSIGNED-PAYLOAD' : String(req.headers['x-amz-content-sha256'] ?? '');
    if (!payloadHash) throw new S3ApiError(400, 'InvalidRequest', 'x-amz-content-sha256 is required');
    const rawPath = (req.raw.url ?? '/').split('?')[0];
    const canonical = [
      req.method,
      rawPath,
      query.map(([k, v]) => `${k}=${v}`).join('&'),
      headers.join(''),
      signedHeaders.join(';'),
      payloadHash,
    ].join('\n');
    const scope = `${date}/${region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonical).digest('hex')].join(
      '\n',
    );
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), 's3'), 'aws4_request');
    const expected = createHmac('sha256', signingKey).update(toSign).digest('hex');
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature.padEnd(64, '0').slice(0, 64))))
      throw new S3ApiError(403, 'SignatureDoesNotMatch', 'The request signature does not match');
    if (!sessionToken)
      void db.query(
        `UPDATE storage.s3_credentials SET last_used_at = now() WHERE access_key_id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
        [accessKeyId],
      );
    return { ...caller, signing: { amzDate, scope, signingKey, seedSignature: signature } };
  }

  /** The request body as a verified stream, whatever encoding the client used. */
  function body(req: FastifyRequest, caller: Caller): AsyncIterable<Buffer> {
    const hash = String(req.headers['x-amz-content-sha256'] ?? 'UNSIGNED-PAYLOAD');
    const trailer = String(req.headers['x-amz-trailer'] ?? '')
      .toLowerCase()
      .replace(/^x-amz-checksum-/, '');
    const raw = req.raw as AsyncIterable<Buffer>;
    if (hash.startsWith('STREAMING-AWS4-HMAC-SHA256-PAYLOAD'))
      return decodeChunked(raw, { signing: caller.signing, trailerChecksum: trailer || undefined });
    if (hash === 'STREAMING-UNSIGNED-PAYLOAD-TRAILER')
      return decodeChunked(raw, { trailerChecksum: trailer || undefined });
    if (hash.startsWith('STREAMING-'))
      throw new S3ApiError(400, 'NotImplemented', `x-amz-content-sha256 ${hash} is not supported`);
    const checksumHeader = Object.keys(req.headers).find(
      (h) => h.startsWith('x-amz-checksum-') && h !== 'x-amz-checksum-type',
    );
    return verifyPlain(raw, {
      sha256: hash === 'UNSIGNED-PAYLOAD' ? undefined : hash,
      md5: req.headers['content-md5'] as string | undefined,
      checksum: checksumHeader
        ? { name: checksumHeader.slice('x-amz-checksum-'.length), value: String(req.headers[checksumHeader]) }
        : undefined,
    });
  }

  async function bodyText(req: FastifyRequest, caller: Caller, max = 1024 * 1024) {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of body(req, caller)) {
      n += c.length;
      if (n > max) throw new S3ApiError(400, 'MaxMessageLengthExceeded', 'The request body is too large');
      parts.push(c);
    }
    return Buffer.concat(parts).toString('utf8');
  }

  // ------------------------------------------------------------------ routing

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const url = new URL(req.raw.url ?? '/', 'http://local');
    try {
      // Awaited here, so a failing operation's rejection reaches the catch below.
      return await (async () => {
        const caller = await authenticate(req, url);
        req.callerClaims = caller.claims as { role?: string; sub?: string };
        const rest = url.pathname.slice(S3_PREFIX.length).replace(/^\//, '');
        const slash = rest.indexOf('/');
        const bucket = slash < 0 ? rest : rest.slice(0, slash);
        const key = slash < 0 ? '' : decodeURIComponent(rest.slice(slash + 1));
        const q = url.searchParams;
        const write = !['GET', 'HEAD'].includes(req.method) && !(req.method === 'POST' && q.has('select'));
        if (write && caller.readOnly) throw new S3ApiError(403, 'AccessDenied', 'This access key is read-only');
        if (bucket && caller.buckets && !caller.buckets.includes(bucket))
          throw new S3ApiError(403, 'AccessDenied', `This access key can't use bucket ${bucket}`);

        if (!bucket) {
          if (req.method === 'GET') return listBuckets(reply, caller);
          throw new S3ApiError(405, 'MethodNotAllowed', 'Not allowed on the service');
        }
        const b = safeName(() => bucketId(bucket), 'InvalidBucketName');
        if (!key) {
          switch (req.method) {
            case 'HEAD':
              await visibleBucket(caller, b);
              return reply.code(200).header('x-amz-bucket-region', ctx.cfg.storage.s3.region).send();
            case 'PUT':
              return createBucket(reply, caller, b);
            case 'DELETE':
              return deleteBucket(reply, caller, b);
            case 'POST':
              if (q.has('delete')) return deleteObjects(req, reply, caller, b);
              break;
            case 'GET':
              await visibleBucket(caller, b);
              if (q.has('location'))
                return sendXml(
                  reply,
                  `<LocationConstraint ${NS}>${xmlEscape(ctx.cfg.storage.s3.region)}</LocationConstraint>`,
                );
              if (q.has('versioning')) {
                const v = await engine.bucket(b);
                return sendXml(
                  reply,
                  `<VersioningConfiguration ${NS}>${v.versioning ? '<Status>Enabled</Status>' : ''}</VersioningConfiguration>`,
                );
              }
              if (q.has('uploads')) return listUploads(reply, caller, b);
              if (q.has('versions')) return listVersions(reply, caller, b, q);
              return listObjects(reply, caller, b, q);
          }
          throw new S3ApiError(501, 'NotImplemented', 'This bucket operation is not supported');
        }
        const name = safeName(() => objectName(key), 'InvalidArgument');
        switch (req.method) {
          case 'GET':
            if (q.has('uploadId')) return listParts(reply, caller, q.get('uploadId')!);
            if (q.has('versionId'))
              return getObject(
                req,
                reply,
                caller,
                b,
                name,
                false,
                await versionOf(caller, b, name, q.get('versionId')!),
              );
            return getObject(req, reply, caller, b, name, false);
          case 'HEAD':
            if (q.has('versionId'))
              return getObject(
                req,
                reply,
                caller,
                b,
                name,
                true,
                await versionOf(caller, b, name, q.get('versionId')!),
              );
            return getObject(req, reply, caller, b, name, true);
          case 'PUT':
            if (q.has('uploadId')) return uploadPart(req, reply, caller, q, b, name);
            if (req.headers['x-amz-copy-source']) return copyObject(req, reply, caller, b, name);
            return putObject(req, reply, caller, b, name);
          case 'DELETE':
            if (q.has('uploadId')) return abortUpload(reply, caller, q.get('uploadId')!);
            if (q.has('versionId')) return deleteVersionS3(req, reply, caller, b, name, q.get('versionId')!);
            return deleteObject(req, reply, caller, b, name);
          case 'POST':
            if (q.has('uploads')) return createUpload(req, reply, caller, b, name);
            if (q.has('uploadId')) return completeUpload(req, reply, caller, b, name, q.get('uploadId')!);
            break;
        }
        throw new S3ApiError(501, 'NotImplemented', 'This operation is not supported');
      })();
    } catch (e) {
      return sendError(req, reply, url, e);
    }
  };

  app.register(async (scope) => {
    // Bodies are streamed and verified here, never parsed by Fastify.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, _payload, done) => done(null, undefined));
    for (const path of [S3_PREFIX, `${S3_PREFIX}/*`])
      scope.route({ method: ['GET', 'HEAD', 'PUT', 'POST', 'DELETE'], url: path, handler });
  });

  // ------------------------------------------------------------------ responses

  function sendXml(reply: FastifyReply, body: string, status = 200) {
    return reply.code(status).type('application/xml').header('Cache-Control', 'no-store').send(xml(body));
  }

  function sendError(req: FastifyRequest, reply: FastifyReply, url: URL, e: unknown) {
    let err: S3ApiError;
    if (e instanceof S3ApiError) err = e;
    else if (e instanceof ApiError) err = new S3ApiError(e.status, s3Code(e), e.message);
    else {
      req.log.error({ err: e }, 's3 api error');
      err = new S3ApiError(500, 'InternalError', 'We encountered an internal error. Please try again.');
    }
    // A request body may still be arriving: don't keep reading it.
    reply.header('Connection', 'close');
    if (req.method === 'HEAD') return reply.code(err.status).header('x-amz-error-code', err.code).send();
    return sendXml(
      reply,
      `<Error><Code>${err.code}</Code><Message>${xmlEscape(err.message)}</Message><Resource>${xmlEscape(url.pathname)}</Resource><RequestId>${req.id}</RequestId></Error>`,
      err.status,
    );
  }

  function s3Code(e: ApiError): string {
    switch (e.code) {
      case 'not_found':
        return e.message.startsWith('Bucket') ? 'NoSuchBucket' : 'NoSuchKey';
      case 'duplicate':
        return 'PreconditionFailed';
      case 'forbidden':
      case 'object_locked':
        return 'AccessDenied';
      case 'too_large':
        return 'EntityTooLarge';
      case 'quota_exceeded':
        return 'QuotaExceeded';
      case 'mime_not_allowed':
        return 'InvalidArgument';
      case 'bucket_not_empty':
        return 'BucketNotEmpty';
      default:
        return e.status >= 500 ? 'InternalError' : 'InvalidRequest';
    }
  }

  function safeName(fn: () => string, code: string) {
    try {
      return fn();
    } catch (e) {
      throw new S3ApiError(400, code, (e as Error).message);
    }
  }

  // ------------------------------------------------------------------ buckets

  /**
   * Does the bucket exist? (As with the REST API, existence is not hidden; what is inside it is
   * filtered by RLS. Users can write to private buckets their policies allow, which they can't list.)
   */
  async function visibleBucket(_caller: Caller, b: string) {
    const found = (await db.query(`SELECT 1 FROM storage.buckets WHERE id = $1`, [b])).rowCount;
    if (!found) throw new S3ApiError(404, 'NoSuchBucket', 'The specified bucket does not exist');
  }

  async function listBuckets(reply: FastifyReply, caller: Caller) {
    const rows = await db.asUser(
      caller.claims,
      async (c) =>
        (await c.query<{ id: string; created_at: Date }>(`SELECT id, created_at FROM storage.buckets ORDER BY id`))
          .rows,
    );
    const shown = rows.filter((r) => !caller.buckets || caller.buckets.includes(r.id));
    return sendXml(
      reply,
      `<ListAllMyBucketsResult ${NS}><Owner><ID>bauta</ID><DisplayName>bauta</DisplayName></Owner><Buckets>${shown
        .map((r) => `<Bucket><Name>${r.id}</Name><CreationDate>${iso(r.created_at)}</CreationDate></Bucket>`)
        .join('')}</Buckets></ListAllMyBucketsResult>`,
    );
  }

  async function createBucket(reply: FastifyReply, caller: Caller, b: string) {
    if (caller.claims.role !== 'service_role')
      throw new S3ApiError(403, 'AccessDenied', 'Only access keys can create buckets');
    const r = await db.query(`INSERT INTO storage.buckets (id) VALUES ($1) ON CONFLICT DO NOTHING`, [b]);
    if (!r.rowCount) throw new S3ApiError(409, 'BucketAlreadyOwnedByYou', 'The bucket already exists');
    await auditS3(caller, 'bucket.create', b);
    return reply.code(200).header('Location', `/${b}`).send();
  }

  async function deleteBucket(reply: FastifyReply, caller: Caller, b: string) {
    if (caller.claims.role !== 'service_role')
      throw new S3ApiError(403, 'AccessDenied', 'Only access keys can delete buckets');
    const n = (await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = $1`, [b])).rows[0].n;
    if (n > 0) throw new S3ApiError(409, 'BucketNotEmpty', 'The bucket you tried to delete is not empty');
    const d = await db.query(`DELETE FROM storage.buckets WHERE id = $1`, [b]);
    if (!d.rowCount) throw new S3ApiError(404, 'NoSuchBucket', 'The specified bucket does not exist');
    await engine.store.deleteBucket(b);
    await auditS3(caller, 'bucket.delete', b);
    return reply.code(204).send();
  }

  async function auditS3(caller: Caller, action: string, target: string) {
    await db
      .query(`INSERT INTO bauta.audit_log (actor, action, target, detail) VALUES ($1, $2, $3, $4)`, [
        caller.claims.actor ?? caller.claims.sub ?? caller.claims.role,
        action,
        target,
        { via: 's3' },
      ])
      .catch(() => {});
  }

  /**
   * ListObjectsV2 (and V1). Keys are listed in byte order; with a delimiter, keys sharing a
   * prefix are rolled up into CommonPrefixes, and the scan jumps past them.
   */
  async function listObjects(reply: FastifyReply, caller: Caller, b: string, q: URLSearchParams) {
    const v2 = q.get('list-type') === '2';
    const prefix = q.get('prefix') ?? '';
    const delimiter = q.get('delimiter') ?? '';
    const max = Math.min(Math.max(Number(q.get('max-keys') ?? 1000) || 0, 0), 1000);
    const urlEncode = q.get('encoding-type') === 'url';
    const enc = (s: string) => xmlEscape(urlEncode ? encodeKey(s) : s);
    let after = v2
      ? q.get('continuation-token')
        ? Buffer.from(q.get('continuation-token')!, 'base64url').toString('utf8')
        : (q.get('start-after') ?? '')
      : (q.get('marker') ?? '');
    const contents: ObjectRow[] = [];
    const prefixes: string[] = [];
    let truncated = false;
    let last = '';
    outer: while (contents.length + prefixes.length < max) {
      const rows = await db.asUser(
        caller.claims,
        async (c) =>
          (
            await c.query<ObjectRow>(
              `SELECT * FROM storage.objects WHERE bucket_id = $1 AND starts_with(name, $2) AND name COLLATE "C" > $3
                ORDER BY name COLLATE "C" LIMIT 1000`,
              [b, prefix, after],
            )
          ).rows,
      );
      if (!rows.length) break;
      for (const r of rows) {
        if (contents.length + prefixes.length >= max) {
          truncated = true;
          break outer;
        }
        const rest = r.name.slice(prefix.length);
        const i = delimiter ? rest.indexOf(delimiter) : -1;
        if (i >= 0) {
          const p = prefix + rest.slice(0, i + delimiter.length);
          prefixes.push(p);
          last = p;
          // Skip every other key under this prefix.
          after = `${p}\u{10FFFF}`;
          continue outer;
        }
        contents.push(r);
        last = r.name;
        after = r.name;
      }
      if (rows.length < 1000) break;
    }
    if (!truncated && contents.length + prefixes.length >= max && max > 0) {
      // Is there anything after the last entry?
      const more = await db.asUser(
        caller.claims,
        async (c) =>
          (
            await c.query(
              `SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND starts_with(name, $2) AND name COLLATE "C" > $3 LIMIT 1`,
              [b, prefix, after],
            )
          ).rowCount,
      );
      truncated = !!more;
    }
    const items = contents
      .map(
        (r) =>
          `<Contents><Key>${enc(r.name)}</Key><LastModified>${iso(r.updated_at)}</LastModified><ETag>&quot;${r.md5 ?? r.sha256.slice(0, 32)}&quot;</ETag><Size>${r.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
      )
      .join('');
    const common = prefixes.map((p) => `<CommonPrefixes><Prefix>${enc(p)}</Prefix></CommonPrefixes>`).join('');
    const head = `<Name>${b}</Name><Prefix>${enc(prefix)}</Prefix>${delimiter ? `<Delimiter>${enc(delimiter)}</Delimiter>` : ''}<MaxKeys>${max}</MaxKeys>${urlEncode ? '<EncodingType>url</EncodingType>' : ''}<IsTruncated>${truncated}</IsTruncated>`;
    const paging = v2
      ? `<KeyCount>${contents.length + prefixes.length}</KeyCount>${q.get('continuation-token') ? `<ContinuationToken>${xmlEscape(q.get('continuation-token')!)}</ContinuationToken>` : ''}${truncated ? `<NextContinuationToken>${Buffer.from(after).toString('base64url')}</NextContinuationToken>` : ''}${q.get('start-after') ? `<StartAfter>${enc(q.get('start-after')!)}</StartAfter>` : ''}`
      : `<Marker>${enc(q.get('marker') ?? '')}</Marker>${truncated && delimiter ? `<NextMarker>${enc(last)}</NextMarker>` : ''}`;
    return sendXml(reply, `<ListBucketResult ${NS}>${head}${paging}${items}${common}</ListBucketResult>`);
  }

  // ------------------------------------------------------------------ objects

  async function findObject(caller: Caller, b: string, name: string) {
    const row = await db.asUser(
      caller.claims,
      async (c) =>
        (await c.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [b, name]))
          .rows[0],
    );
    if (!row) {
      await visibleBucket(caller, b);
      throw new S3ApiError(404, 'NoSuchKey', 'The specified key does not exist.');
    }
    return row;
  }

  function objectHeaders(reply: FastifyReply, r: ObjectRow) {
    return reply
      .header('ETag', `"${r.md5 ?? r.sha256.slice(0, 32)}"`)
      .header('Last-Modified', new Date(r.updated_at).toUTCString())
      .header('Content-Type', r.mime_type)
      .header('Accept-Ranges', 'bytes')
      .header('x-amz-meta-sha256', r.sha256)
      .header('Cache-Control', r.cache_control ?? 'no-cache');
  }

  async function getObject(
    req: FastifyRequest,
    reply: FastifyReply,
    caller: Caller,
    b: string,
    name: string,
    head: boolean,
    found?: ObjectRow,
  ) {
    const r = found ?? (await findObject(caller, b, name));
    try {
      assertScanned(r, caller.claims);
    } catch (e) {
      throw new S3ApiError(403, 'AccessDenied', (e as Error).message);
    }
    const size = Number(r.size);
    const etag = `"${r.md5 ?? r.sha256.slice(0, 32)}"`;
    const inm = req.headers['if-none-match'];
    const im = req.headers['if-match'];
    if (
      typeof im === 'string' &&
      im !== '*' &&
      !im
        .split(',')
        .map((s) => s.trim())
        .includes(etag)
    )
      throw new S3ApiError(412, 'PreconditionFailed', 'At least one of the preconditions did not hold');
    objectHeaders(reply, r);
    // In a versioned bucket every answer names the version it is (M6.9).
    if ((await engine.bucket(b)).versioning) reply.header('x-amz-version-id', r.id);
    if (
      typeof inm === 'string' &&
      (inm === '*' ||
        inm
          .split(',')
          .map((s) => s.trim())
          .includes(etag))
    )
      return reply.code(304).send();
    const range = parseRange(req.headers.range, size);
    if (range === 'unsatisfiable') throw new S3ApiError(416, 'InvalidRange', 'The requested range is not satisfiable');
    // Downloads are proxied, so the stored-XSS defences of the REST API apply here too.
    reply.header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox");
    if (head) return reply.code(200).header('Content-Length', size).send();
    const stream = await engine.open(r, range ?? undefined);
    if (!stream) throw new S3ApiError(500, 'InternalError', 'The object’s contents are missing from storage');
    engine.downloads?.observe({
      bucket: r.bucket_id,
      name: r.name,
      objectId: r.id,
      claims: caller.claims,
      ip: req.ip,
      via: 's3',
      bytes: range ? range.end - range.start + 1 : size,
    });
    if (range)
      return reply
        .code(206)
        .header('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
        .header('Content-Length', range.end - range.start + 1)
        .send(stream);
    return reply.code(200).header('Content-Length', size).send(stream);
  }

  function declaredSize(req: FastifyRequest): number | undefined {
    const d = req.headers['x-amz-decoded-content-length'] ?? req.headers['content-length'];
    const n = Number(d);
    return d !== undefined && Number.isSafeInteger(n) ? n : undefined;
  }

  async function putObject(req: FastifyRequest, reply: FastifyReply, caller: Caller, b: string, name: string) {
    // If-None-Match: * — only create (S3 conditional writes).
    const createOnly = req.headers['if-none-match'] === '*';
    const row = await engine.write({
      claims: caller.claims,
      bucket: b,
      name,
      body: body(req, caller),
      size: declaredSize(req),
      mime: normalizeMime(req.headers['content-type'] ?? 'application/octet-stream'),
      cacheControl: validateCacheControl(req.headers['cache-control']),
      upsert: !createOnly,
      maxBytes: ctx.cfg.storage.maxResumableBytes,
      inspect: { ip: req.ip },
    });
    if ((await engine.bucket(b)).versioning) reply.header('x-amz-version-id', row.id);
    return reply.code(200).header('ETag', `"${row.md5}"`).send();
  }

  async function copyObject(req: FastifyRequest, reply: FastifyReply, caller: Caller, b: string, name: string) {
    const src = decodeURIComponent(String(req.headers['x-amz-copy-source']).split('?')[0]).replace(/^\//, '');
    const i = src.indexOf('/');
    if (i <= 0) throw new S3ApiError(400, 'InvalidArgument', 'x-amz-copy-source must be bucket/key');
    const fromBucket = safeName(() => bucketId(src.slice(0, i)), 'InvalidArgument');
    if (caller.buckets && !caller.buckets.includes(fromBucket))
      throw new S3ApiError(403, 'AccessDenied', `This access key can't use bucket ${fromBucket}`);
    const fromKey = safeName(() => objectName(src.slice(i + 1)), 'InvalidArgument');
    if (fromBucket === b && fromKey === name)
      throw new S3ApiError(400, 'InvalidRequest', 'Copying an object onto itself is not supported');
    const row = await engine.copy(caller.claims, fromBucket, fromKey, b, name, true);
    return sendXml(
      reply,
      `<CopyObjectResult ${NS}><LastModified>${iso(row.updated_at)}</LastModified><ETag>&quot;${row.md5}&quot;</ETag></CopyObjectResult>`,
    );
  }

  async function deleteObject(req: FastifyRequest, reply: FastifyReply, caller: Caller, b: string, name: string) {
    await visibleBucket(caller, b);
    // S3 answers 204 whether or not the key existed.
    await engine.remove(caller.claims, b, [name], {
      bypassGovernance: req.headers['x-amz-bypass-governance-retention'] === 'true',
    });
    return reply.code(204).send();
  }

  // ------------------------------------------------------------------ versions (M6.9)

  const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  function needsKey(caller: Caller) {
    // Previous versions are readable by the service role only, as in the REST API.
    if (caller.claims.role !== 'service_role')
      throw new S3ApiError(403, 'AccessDenied', 'Previous versions need an access key');
  }

  /** The object row for ?versionId=: the current one (as the caller may see it) or a previous one. */
  async function versionOf(caller: Caller, b: string, name: string, versionId: string): Promise<ObjectRow> {
    if (!VERSION_ID.test(versionId)) throw new S3ApiError(400, 'InvalidArgument', 'Invalid version id');
    const current = await findObject(caller, b, name).catch(() => null);
    if (current?.id === versionId) return current;
    needsKey(caller);
    const v = (
      await db.query<ObjectRow>(
        `SELECT *, created_at AS updated_at FROM storage.object_versions WHERE id = $1 AND bucket_id = $2 AND name = $3`,
        [versionId, b, name],
      )
    ).rows[0];
    if (!v) {
      await visibleBucket(caller, b);
      throw new S3ApiError(404, 'NoSuchVersion', 'The specified version does not exist.');
    }
    return v;
  }

  /**
   * DeleteObject with versionId: that version is deleted for good. For the current version, the
   * object is deleted and its archived copy too. Locks follow versions, so a locked one is refused.
   */
  async function deleteVersionS3(
    req: FastifyRequest,
    reply: FastifyReply,
    caller: Caller,
    b: string,
    name: string,
    versionId: string,
  ) {
    needsKey(caller);
    if (!VERSION_ID.test(versionId)) throw new S3ApiError(400, 'InvalidArgument', 'Invalid version id');
    await visibleBucket(caller, b);
    const bypassGovernance = req.headers['x-amz-bypass-governance-retention'] === 'true';
    const current = (
      await db.query<{ id: string; legal_hold: boolean; retain_until: Date | null; mode: string | null }>(
        `SELECT o.id, o.legal_hold, o.retain_until, b.retention_mode AS mode
           FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id
          WHERE o.bucket_id = $1 AND o.name = $2`,
        [b, name],
      )
    ).rows[0];
    if (current?.id === versionId) {
      // Its lock is checked before anything changes: deleting it for good must not leave it
      // half-done (the object gone, its locked copy kept).
      if (current.legal_hold) throw new S3ApiError(403, 'AccessDenied', `Object ${name} is under a legal hold`);
      const locked = current.retain_until && new Date(current.retain_until).getTime() > Date.now();
      if (locked && !(current.mode === 'governance' && bypassGovernance))
        throw new S3ApiError(
          403,
          'AccessDenied',
          `Object ${name} is retained until ${new Date(current.retain_until!).toISOString()}`,
        );
      await engine.remove(caller.claims, b, [name], { bypassGovernance });
    } else {
      const v = (
        await db.query(`SELECT 1 FROM storage.object_versions WHERE id = $1 AND bucket_id = $2 AND name = $3`, [
          versionId,
          b,
          name,
        ])
      ).rowCount;
      // S3 answers 204 for a version that is not there.
      if (!v) return reply.code(204).header('x-amz-version-id', versionId).send();
    }
    await engine.deleteVersion(versionId, { bypassGovernance });
    await auditS3(caller, 'object.delete_version', `${b}/${name}`);
    return reply.code(204).header('x-amz-version-id', versionId).send();
  }

  /** ListObjectVersions: current and previous versions, by key, newest first within a key. */
  async function listVersions(reply: FastifyReply, caller: Caller, b: string, q: URLSearchParams) {
    needsKey(caller);
    const prefix = q.get('prefix') ?? '';
    const keyMarker = q.get('key-marker') ?? '';
    const versionMarker = q.get('version-id-marker') ?? '';
    const max = Math.min(Math.max(Number(q.get('max-keys') ?? 1000) || 0, 0), 1000);
    const urlEncode = q.get('encoding-type') === 'url';
    const enc = (x: string) => xmlEscape(urlEncode ? encodeKey(x) : x);
    const rows = (
      await db.query<{
        name: string;
        id: string;
        ts: Date;
        size: string;
        md5: string | null;
        sha256: string;
        latest: boolean;
      }>(
        `WITH v AS (
           SELECT name, id, updated_at AS ts, size, md5, sha256, true AS latest
             FROM storage.objects WHERE bucket_id = $1 AND starts_with(name, $2)
           UNION ALL
           SELECT name, id, created_at, size, md5, sha256, false
             FROM storage.object_versions WHERE bucket_id = $1 AND starts_with(name, $2)
         ), r AS (
           SELECT *, row_number() OVER (PARTITION BY name ORDER BY latest DESC, ts DESC, id) AS n FROM v
         )
         SELECT name, id, ts, size, md5, sha256, latest FROM r
          WHERE name COLLATE "C" > $3
             OR ($4 <> '' AND name = $3
                 AND n > coalesce((SELECT r2.n FROM r r2 WHERE r2.name = $3 AND r2.id::text = $4), 2147483647))
          ORDER BY name COLLATE "C", n
          LIMIT $5`,
        [b, prefix, keyMarker, versionMarker, max + 1],
      )
    ).rows;
    const truncated = rows.length > max;
    const shown = rows.slice(0, max);
    const last = shown[shown.length - 1];
    return sendXml(
      reply,
      `<ListVersionsResult ${NS}><Name>${b}</Name><Prefix>${enc(prefix)}</Prefix><KeyMarker>${enc(keyMarker)}</KeyMarker><VersionIdMarker>${xmlEscape(versionMarker)}</VersionIdMarker><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${
        truncated && last
          ? `<NextKeyMarker>${enc(last.name)}</NextKeyMarker><NextVersionIdMarker>${last.id}</NextVersionIdMarker>`
          : ''
      }${shown
        .map(
          (r) =>
            `<Version><Key>${enc(r.name)}</Key><VersionId>${r.id}</VersionId><IsLatest>${r.latest}</IsLatest><LastModified>${iso(r.ts)}</LastModified><ETag>&quot;${r.md5 ?? r.sha256.slice(0, 32)}&quot;</ETag><Size>${r.size}</Size><StorageClass>STANDARD</StorageClass><Owner><ID>bauta</ID><DisplayName>bauta</DisplayName></Owner></Version>`,
        )
        .join('')}${urlEncode ? '<EncodingType>url</EncodingType>' : ''}</ListVersionsResult>`,
    );
  }

  async function deleteObjects(req: FastifyRequest, reply: FastifyReply, caller: Caller, b: string) {
    await visibleBucket(caller, b);
    const text = await bodyText(req, caller);
    const quiet = xmlValue(text, 'Quiet') === 'true';
    const keys = [...text.matchAll(/<Object>([\s\S]*?)<\/Object>/g)].map((m) => xmlDecode(xmlValue(m[1], 'Key') ?? ''));
    if (keys.length > 1000) throw new S3ApiError(400, 'MalformedXML', 'At most 1000 keys per request');
    const deleted: string[] = [];
    const errors: { key: string; code: string; message: string }[] = [];
    const bypass = req.headers['x-amz-bypass-governance-retention'] === 'true';
    for (const k of keys) {
      try {
        await engine.remove(caller.claims, b, [objectName(k)], { bypassGovernance: bypass });
        deleted.push(k);
      } catch (e) {
        const err = e instanceof ApiError ? new S3ApiError(e.status, s3Code(e), e.message) : (e as S3ApiError);
        errors.push({ key: k, code: err.code ?? 'InternalError', message: err.message });
      }
    }
    return sendXml(
      reply,
      `<DeleteResult ${NS}>${quiet ? '' : deleted.map((k) => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`).join('')}${errors
        .map(
          (e) =>
            `<Error><Key>${xmlEscape(e.key)}</Key><Code>${e.code}</Code><Message>${xmlEscape(e.message)}</Message></Error>`,
        )
        .join('')}</DeleteResult>`,
    );
  }

  // ------------------------------------------------------------------ multipart uploads

  async function loadUpload(caller: Caller, id: string): Promise<UploadRow> {
    const u = await uploads.get(id, 's3').catch((e) => {
      if (e instanceof ApiError && e.status === 410) return null;
      throw e;
    });
    if (!u || !UploadStore.sameUploader(u, caller.claims))
      throw new S3ApiError(404, 'NoSuchUpload', 'The specified multipart upload does not exist');
    return u;
  }

  async function createUpload(req: FastifyRequest, reply: FastifyReply, caller: Caller, b: string, name: string) {
    const mime = normalizeMime(req.headers['content-type'] ?? 'application/octet-stream');
    engine.checkUpload(await engine.bucket(b), mime, undefined, ctx.cfg.storage.maxResumableBytes);
    await probeInsert(db, caller.claims, b, name, true);
    const u = await uploads.create({
      kind: 's3',
      bucket: b,
      name,
      claims: caller.claims,
      upsert: true,
      mime,
      cacheControl: validateCacheControl(req.headers['cache-control']),
    });
    return sendXml(
      reply,
      `<InitiateMultipartUploadResult ${NS}><Bucket>${b}</Bucket><Key>${xmlEscape(name)}</Key><UploadId>${u.id}</UploadId></InitiateMultipartUploadResult>`,
    );
  }

  async function uploadPart(
    req: FastifyRequest,
    reply: FastifyReply,
    caller: Caller,
    q: URLSearchParams,
    b: string,
    name: string,
  ) {
    const u = await loadUpload(caller, q.get('uploadId')!);
    // The URL's bucket is the one the key's scope was checked against: it must be the upload's.
    if (u.bucket_id !== b || u.name !== name)
      throw new S3ApiError(400, 'InvalidRequest', 'The upload belongs to another key');
    const n = Number(q.get('partNumber'));
    if (!Number.isInteger(n) || n < 1 || n > 10000)
      throw new S3ApiError(400, 'InvalidArgument', 'partNumber must be 1 to 10000');
    if (req.headers['x-amz-copy-source'])
      throw new S3ApiError(501, 'NotImplemented', 'UploadPartCopy is not supported; copy the object instead');
    const part = await uploads.putPart(u, n, body(req, caller), ctx.cfg.storage.maxResumableBytes);
    return reply.code(200).header('ETag', `"${part.md5}"`).send();
  }

  async function listParts(reply: FastifyReply, caller: Caller, id: string) {
    const u = await loadUpload(caller, id);
    const parts = await uploads.parts(u);
    return sendXml(
      reply,
      `<ListPartsResult ${NS}><Bucket>${u.bucket_id}</Bucket><Key>${xmlEscape(u.name)}</Key><UploadId>${u.id}</UploadId><IsTruncated>false</IsTruncated>${parts
        .map(
          (p) =>
            `<Part><PartNumber>${p.part_number}</PartNumber><LastModified>${iso(p.created_at)}</LastModified><ETag>&quot;${p.md5}&quot;</ETag><Size>${p.size}</Size></Part>`,
        )
        .join('')}</ListPartsResult>`,
    );
  }

  async function listUploads(reply: FastifyReply, caller: Caller, b: string) {
    const rows = (
      await db.query<UploadRow>(
        `SELECT * FROM storage.uploads WHERE kind = 's3' AND bucket_id = $1 ORDER BY name, created_at LIMIT 1000`,
        [b],
      )
    ).rows.filter((u) => UploadStore.sameUploader(u, caller.claims));
    return sendXml(
      reply,
      `<ListMultipartUploadsResult ${NS}><Bucket>${b}</Bucket><IsTruncated>false</IsTruncated>${rows
        .map(
          (u) =>
            `<Upload><Key>${xmlEscape(u.name)}</Key><UploadId>${u.id}</UploadId><Initiated>${iso(u.created_at)}</Initiated></Upload>`,
        )
        .join('')}</ListMultipartUploadsResult>`,
    );
  }

  async function completeUpload(
    req: FastifyRequest,
    reply: FastifyReply,
    caller: Caller,
    b: string,
    name: string,
    id: string,
  ) {
    const u = await loadUpload(caller, id);
    if (u.bucket_id !== b || u.name !== name)
      throw new S3ApiError(400, 'InvalidRequest', 'The upload belongs to another key');
    const text = await bodyText(req, caller);
    const listed = [...text.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map((m) => ({
      n: Number(xmlValue(m[1], 'PartNumber')),
      etag: xmlDecode(xmlValue(m[1], 'ETag') ?? '').replace(/"/g, ''),
    }));
    if (!listed.length) throw new S3ApiError(400, 'MalformedXML', 'List the parts to assemble');
    const stored = new Map((await uploads.parts(u)).map((p) => [p.part_number, p]));
    let prev = 0;
    for (const p of listed) {
      if (p.n <= prev) throw new S3ApiError(400, 'InvalidPartOrder', 'Parts must be listed in ascending order');
      prev = p.n;
      const s = stored.get(p.n);
      if (!s || s.md5 !== p.etag)
        throw new S3ApiError(400, 'InvalidPart', `Part ${p.n} was not uploaded or its ETag differs`);
    }
    // S3's rule: every part but the last is at least 5 MiB.
    for (const p of listed.slice(0, -1))
      if (Number(stored.get(p.n)!.size) < 5 * 1024 * 1024)
        throw new S3ApiError(400, 'EntityTooSmall', `Part ${p.n} is smaller than the 5 MiB minimum`);
    const etag = `${createHash('md5')
      .update(Buffer.concat(listed.map((p) => Buffer.from(p.etag, 'hex'))))
      .digest('hex')}-${listed.length}`;
    await uploads.complete(
      u,
      caller.claims,
      listed.map((p) => p.n),
      req.ip,
    );
    return sendXml(
      reply,
      `<CompleteMultipartUploadResult ${NS}><Location>${xmlEscape(`${S3_PREFIX}/${b}/${encodeKey(name)}`)}</Location><Bucket>${b}</Bucket><Key>${xmlEscape(name)}</Key><ETag>&quot;${etag}&quot;</ETag></CompleteMultipartUploadResult>`,
    );
  }

  async function abortUpload(reply: FastifyReply, caller: Caller, id: string) {
    const u = await loadUpload(caller, id);
    await uploads.abort(u);
    return reply.code(204).send();
  }
}

function parseAmzDate(s: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) throw new S3ApiError(403, 'AccessDenied', 'X-Amz-Date is missing or malformed');
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

// ------------------------------------------------------------------ access keys (admin API)

export function s3KeyRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const box = new SecretBox(ctx.cfg.jwtSecret, 's3-credential-encryption');

  app.get('/admin/v1/storage/s3-keys', async (req) => {
    await requireService(ctx, req);
    return (
      await db.query(
        `SELECT access_key_id, description, read_only, buckets, created_by, created_at, last_used_at, revoked_at
           FROM storage.s3_credentials ORDER BY created_at DESC`,
      )
    ).rows;
  });

  app.post('/admin/v1/storage/s3-keys', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { description?: unknown; read_only?: unknown; buckets?: unknown };
    const description = typeof b.description === 'string' ? b.description.slice(0, 200) : '';
    let buckets: string[] | null = null;
    if (b.buckets !== undefined && b.buckets !== null) {
      if (!Array.isArray(b.buckets) || !b.buckets.length)
        throw new ApiError(400, 'buckets must be a non-empty list or null');
      buckets = b.buckets.map(bucketId);
    }
    // AWS-shaped keys, so tools that validate their format accept them.
    const accessKeyId = `STP${randomBytes(10).toString('hex').toUpperCase().slice(0, 17)}`;
    const secret = randomBytes(30).toString('base64url');
    await db.query(
      `INSERT INTO storage.s3_credentials (access_key_id, secret_sealed, description, read_only, buckets, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        accessKeyId,
        box.seal(Buffer.from(secret)),
        description,
        b.read_only === true,
        buckets,
        String(admin.actor ?? admin.sub ?? admin.role),
      ],
    );
    await audit(ctx, req, admin, 'storage.s3_key.create', accessKeyId, { read_only: b.read_only === true, buckets });
    return {
      access_key_id: accessKeyId,
      secret_access_key: secret,
      endpoint: `${S3_PREFIX}`,
      region: ctx.cfg.storage.s3.region,
      note: 'The secret is shown once. Use path-style addressing (force_path_style / s3ForcePathStyle).',
    };
  });

  app.delete('/admin/v1/storage/s3-keys/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    const r = await db.query(
      `UPDATE storage.s3_credentials SET revoked_at = now() WHERE access_key_id = $1 AND revoked_at IS NULL`,
      [id],
    );
    if (!r.rowCount) throw new ApiError(404, 'Access key not found', 'not_found');
    await audit(ctx, req, admin, 'storage.s3_key.revoke', id);
    return reply.code(204).send();
  });
}
