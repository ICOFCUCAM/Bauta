import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { signV4 } from '../../src/storage/s3.js';

/**
 * A small S3-compatible server for tests: path-style requests, Signature V4 checked on every
 * request, objects in memory. CI also runs the S3 tests against a third-party S3 implementation.
 */
export interface FakeS3 {
  url: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  objects: Map<string, { body: Buffer; type: string; lock?: { mode: string; until: string } }>;
  requests: string[];
  /** Keys whose upload was completed as a multipart upload. */
  multipartCompleted: string[];
  /** Multipart uploads started and neither completed nor aborted. */
  openUploads(): number;
  close(): Promise<void>;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * With `objectLock`, the bucket behaves as one created with S3 Object Lock: it reports its lock
 * configuration, PUTs with retention headers must carry Content-MD5, and an object under retention
 * can be neither overwritten nor deleted until its date.
 */
export async function startFakeS3(bucket = 'bauta-test', opts: { objectLock?: boolean } = {}): Promise<FakeS3> {
  const accessKeyId = 'FAKEACCESSKEY';
  const secretAccessKey = 'fake-secret-key-for-tests';
  const objects: FakeS3['objects'] = new Map();
  const lockedNow = (k: string) => {
    const l = objects.get(k)?.lock;
    return !!l && new Date(l.until).getTime() > Date.now();
  };
  const requests: string[] = [];
  const uploads = new Map<string, { key: string; type: string; parts: Map<number, { body: Buffer; etag: string }> }>();
  const multipartCompleted: string[] = [];
  let uploadSeq = 0;

  const readBody = (req: IncomingMessage) =>
    new Promise<Buffer>((resolve) => {
      const parts: Buffer[] = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => resolve(Buffer.concat(parts)));
    });

  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const send = (status: number, text = '', headers: Record<string, string> = {}) => {
      res.writeHead(status, headers);
      res.end(text);
    };
    const error = (status: number, code: string) =>
      send(status, `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`, {
        'content-type': 'application/xml',
      });

    // Signature V4: recompute from the request and compare.
    const auth = String(req.headers.authorization ?? '');
    const m =
      /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})/.exec(
        auth,
      );
    if (!m || m[1] !== accessKeyId) return error(403, 'InvalidAccessKeyId');
    const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '');
    if (payloadHash !== 'UNSIGNED-PAYLOAD' && payloadHash !== createHash('sha256').update(body).digest('hex'))
      return error(400, 'XAmzContentSHA256Mismatch');
    const headers: Record<string, string> = {};
    for (const h of m[4].split(';')) headers[h] = String(req.headers[h] ?? '');
    const expected = signV4({
      method: req.method!,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      payloadHash,
      region: m[3],
      accessKeyId,
      secretAccessKey,
      amzDate: String(req.headers['x-amz-date']),
    }).signature;
    if (expected !== m[5]) return error(403, 'SignatureDoesNotMatch');

    const [, b, ...rest] = url.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    requests.push(`${req.method} ${key || '/'}`);
    if (decodeURIComponent(b) !== bucket) return error(404, 'NoSuchBucket');

    if (!key) {
      if (req.method === 'HEAD') return send(200);
      if (req.method === 'GET' && url.searchParams.has('object-lock'))
        return opts.objectLock
          ? send(
              200,
              '<?xml version="1.0"?><ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>',
              { 'content-type': 'application/xml' },
            )
          : error(404, 'ObjectLockConfigurationNotFoundError');
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const max = Number(url.searchParams.get('max-keys') ?? 1000);
        const after = url.searchParams.get('continuation-token') ?? '';
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
        const page = keys.slice(0, Math.min(max, 2)); // small pages, to exercise continuation
        const truncated = keys.length > page.length;
        return send(
          200,
          `<?xml version="1.0"?><ListBucketResult>${page
            .map(
              (k) =>
                // As S3 does for single-part uploads: the ETag is the MD5 of the contents.
                `<Contents><Key>${xml(k)}</Key><Size>${objects.get(k)!.body.length}</Size><ETag>&quot;${createHash('md5').update(objects.get(k)!.body).digest('hex')}&quot;</ETag></Contents>`,
            )
            .join('')}<IsTruncated>${truncated}</IsTruncated>${
            truncated ? `<NextContinuationToken>${xml(page.at(-1)!)}</NextContinuationToken>` : ''
          }</ListBucketResult>`,
          { 'content-type': 'application/xml' },
        );
      }
      return error(400, 'NotImplemented');
    }
    // Multipart uploads, as S3 does them: create, parts, complete (the parts must be listed in
    // order with their ETags), abort.
    const uploadId = url.searchParams.get('uploadId');
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      const id = `upload-${++uploadSeq}`;
      uploads.set(id, {
        key,
        type: String(req.headers['content-type'] ?? 'application/octet-stream'),
        parts: new Map(),
      });
      return send(
        200,
        `<?xml version="1.0"?><InitiateMultipartUploadResult><Bucket>${xml(bucket)}</Bucket><Key>${xml(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        { 'content-type': 'application/xml' },
      );
    }
    if (uploadId !== null) {
      const u = uploads.get(uploadId);
      if (!u || u.key !== key) return error(404, 'NoSuchUpload');
      if (req.method === 'PUT') {
        const n = Number(url.searchParams.get('partNumber'));
        if (!Number.isInteger(n) || n < 1 || n > 10000) return error(400, 'InvalidArgument');
        const etag = `"${createHash('md5').update(body).digest('hex')}"`;
        u.parts.set(n, { body, etag });
        return send(200, '', { etag });
      }
      if (req.method === 'DELETE') {
        uploads.delete(uploadId);
        return send(204);
      }
      if (req.method === 'POST') {
        const listed = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>\s*<ETag>([^<]+)<\/ETag>/g)].map(
          (m) => ({ n: Number(m[1]), etag: m[2].replace(/&quot;/g, '"') }),
        );
        if (!listed.length) return error(400, 'MalformedXML');
        for (let i = 0; i < listed.length; i++) {
          const part = u.parts.get(listed[i].n);
          if (!part || part.etag !== listed[i].etag) return error(400, 'InvalidPart');
          if (i > 0 && listed[i].n <= listed[i - 1].n) return error(400, 'InvalidPartOrder');
        }
        if (lockedNow(key)) return error(403, 'AccessDenied');
        objects.set(key, { body: Buffer.concat(listed.map((p) => u.parts.get(p.n)!.body)), type: u.type });
        uploads.delete(uploadId);
        multipartCompleted.push(key);
        return send(
          200,
          `<?xml version="1.0"?><CompleteMultipartUploadResult><Key>${xml(key)}</Key><ETag>"x-${listed.length}"</ETag></CompleteMultipartUploadResult>`,
          { 'content-type': 'application/xml' },
        );
      }
      return error(405, 'MethodNotAllowed');
    }
    if (req.method === 'PUT') {
      const source = req.headers['x-amz-copy-source'];
      if (source) {
        const from = decodeURIComponent(String(source).replace(new RegExp(`^/${bucket}/`), ''));
        const o = objects.get(from);
        if (!o) return error(404, 'NoSuchKey');
        objects.set(key, { ...o });
        return send(200, '<?xml version="1.0"?><CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>');
      }
      if (lockedNow(key)) return error(403, 'AccessDenied');
      if (req.headers['if-none-match'] === '*' && objects.has(key)) return error(412, 'PreconditionFailed');
      const mode = req.headers['x-amz-object-lock-mode'];
      let lock: { mode: string; until: string } | undefined;
      if (mode) {
        if (!opts.objectLock) return error(400, 'InvalidRequest');
        const md5 = req.headers['content-md5'];
        if (!md5) return error(400, 'InvalidRequest');
        if (md5 !== createHash('md5').update(body).digest('base64')) return error(400, 'BadDigest');
        const until = String(req.headers['x-amz-object-lock-retain-until-date'] ?? '');
        if (!['COMPLIANCE', 'GOVERNANCE'].includes(String(mode)) || Number.isNaN(Date.parse(until)))
          return error(400, 'InvalidArgument');
        lock = { mode: String(mode), until };
      }
      objects.set(key, { body, type: String(req.headers['content-type'] ?? 'application/octet-stream'), lock });
      return send(200, '', { etag: '"x"' });
    }
    const o = objects.get(key);
    if (req.method === 'DELETE') {
      if (lockedNow(key)) return error(403, 'AccessDenied');
      objects.delete(key);
      return send(204);
    }
    if (!o) return req.method === 'HEAD' ? send(404) : error(404, 'NoSuchKey');
    const lockHeaders: Record<string, string> = o.lock
      ? { 'x-amz-object-lock-mode': o.lock.mode, 'x-amz-object-lock-retain-until-date': o.lock.until }
      : {};
    if (req.method === 'HEAD') return send(200, '', { 'content-length': String(o.body.length), ...lockHeaders });
    if (req.method === 'GET') return send(200, o.body as unknown as string, { 'content-type': o.type });
    return error(405, 'MethodNotAllowed');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    bucket,
    accessKeyId,
    secretAccessKey,
    objects,
    requests,
    multipartCompleted,
    openUploads: () => uploads.size,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
