import { createHash, createHmac } from 'node:crypto';
import { Readable } from 'node:stream';

/**
 * A small S3 client (design 05): AWS Signature Version 4, no SDK. Works with AWS S3 and
 * S3-compatible services (Cloudflare R2, Backblaze B2, Wasabi, Garage, SeaweedFS, Ceph RGW...).
 */

export interface S3Config {
  /** e.g. https://s3.eu-west-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** https://endpoint/bucket/key instead of https://bucket.endpoint/key (needed by most self-hosted services). */
  forcePathStyle: boolean;
  /** Server-side encryption the bucket applies to new objects: AES256 (S3-managed keys) or aws:kms. */
  sse?: 'AES256' | 'aws:kms';
  /** With aws:kms: the KMS key (id or ARN); the bucket's default key when omitted. */
  sseKmsKeyId?: string;
  /** fetch to use (e.g. a guarded one for addresses typed by an administrator). */
  fetch?: typeof fetch;
}

/** Objects at least this large are uploaded in parts (and parts are this size). */
export const PART_SIZE = 16 * 1024 * 1024;

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
export const EMPTY_SHA256 = sha256('');

/** RFC 3986 encoding as S3 expects it (slashes kept in object keys). */
export function encodeKey(key: string, keepSlash = true): string {
  return encodeURIComponent(key)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%2F/g, keepSlash ? '/' : '%2F');
}

export interface SignInput {
  method: string;
  /** Path, already encoded. */
  path: string;
  query?: Record<string, string>;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  service?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** YYYYMMDDTHHMMSSZ */
  amzDate: string;
}

/** Returns the Authorization header value for a request (headers must include host and x-amz-date). */
export function signV4(i: SignInput): { authorization: string; signedHeaders: string; signature: string } {
  const service = i.service ?? 's3';
  const date = i.amzDate.slice(0, 8);
  const headers = Object.entries(i.headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')] as const);
  headers.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = headers.map(([k]) => k).join(';');
  const canonicalQuery = Object.entries(i.query ?? {})
    .map(([k, v]) => [encodeKey(k, false), encodeKey(v, false)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalRequest = [
    i.method,
    i.path,
    canonicalQuery,
    headers.map(([k, v]) => `${k}:${v}\n`).join(''),
    signedHeaders,
    i.payloadHash,
  ].join('\n');
  const scope = `${date}/${i.region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', i.amzDate, scope, sha256(canonicalRequest)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${i.secretAccessKey}`, date), i.region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    signedHeaders,
    signature,
  };
}

export class S3Error extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export const xmlValue = (xml: string, tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1];
export const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const xmlDecode = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

export class S3Client {
  private base: URL;
  constructor(readonly cfg: S3Config) {
    this.base = new URL(cfg.endpoint);
  }

  /** URL and canonical path for a key in the bucket. */
  private target(key: string): { url: URL; path: string } {
    const encoded = key ? `/${encodeKey(key)}` : '/';
    const basePath = this.base.pathname.replace(/\/+$/, '');
    if (this.cfg.forcePathStyle) {
      const path = `${basePath}/${encodeKey(this.cfg.bucket)}${key ? encoded : ''}`;
      return { url: new URL(path, this.base), path };
    }
    const url = new URL(this.base);
    url.hostname = `${this.cfg.bucket}.${this.base.hostname}`;
    const path = `${basePath}${encoded}`;
    url.pathname = path;
    return { url, path };
  }

  async send(
    method: string,
    key: string,
    opts: { query?: Record<string, string>; headers?: Record<string, string>; body?: Buffer; stream?: boolean } = {},
  ): Promise<Response> {
    const { url, path } = this.target(key);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const amzDate = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z');
    const payloadHash = opts.body ? sha256(opts.body) : EMPTY_SHA256;
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      ...opts.headers,
    };
    const { authorization } = signV4({
      method,
      path,
      query: opts.query,
      headers,
      payloadHash,
      region: this.cfg.region,
      accessKeyId: this.cfg.accessKeyId,
      secretAccessKey: this.cfg.secretAccessKey,
      amzDate,
    });
    const { host: _host, ...sendHeaders } = headers;
    void _host;
    let res: Response;
    try {
      res = await (this.cfg.fetch ?? fetch)(url, {
        method,
        headers: { ...sendHeaders, authorization },
        body: opts.body ? new Uint8Array(opts.body) : undefined,
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new S3Error(`Cannot reach ${this.base.host}: ${(e as Error).message}`, 0, 'NetworkError');
    }
    if (!res.ok && !(method === 'HEAD' && res.status === 404)) {
      const text = method === 'HEAD' ? '' : await res.text();
      const code = xmlValue(text, 'Code') ?? `HTTP${res.status}`;
      const message = xmlValue(text, 'Message') ?? res.statusText;
      throw new S3Error(`S3 ${method} ${key || '/'}: ${code}: ${message}`, res.status, code);
    }
    return res;
  }

  /** Headers that ask the service to encrypt a new object (SSE settings). */
  private sseHeaders(): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.cfg.sse) h['x-amz-server-side-encryption'] = this.cfg.sse;
    if (this.cfg.sse === 'aws:kms' && this.cfg.sseKmsKeyId)
      h['x-amz-server-side-encryption-aws-kms-key-id'] = this.cfg.sseKmsKeyId;
    return h;
  }

  async put(key: string, body: Buffer, contentType = 'application/octet-stream') {
    await this.send('PUT', key, { body, headers: { 'content-type': contentType, ...this.sseHeaders() } });
  }

  /**
   * Upload from a stream of unknown length: one PUT when it fits in a part, otherwise a multipart
   * upload (aborted if anything fails, so no hidden parts are left behind). Memory: one part.
   */
  async putStream(key: string, input: AsyncIterable<Buffer | Uint8Array>, contentType = 'application/octet-stream') {
    let buf: Buffer[] = [];
    let buffered = 0;
    let uploadId: string | undefined;
    const parts: { n: number; etag: string }[] = [];
    const flush = async () => {
      const body = Buffer.concat(buf, buffered);
      buf = [];
      buffered = 0;
      uploadId ??= await this.createMultipart(key, contentType);
      const n = parts.length + 1;
      parts.push({ n, etag: await this.uploadPart(key, uploadId, n, body) });
    };
    try {
      for await (const chunk of input) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        buf.push(b);
        buffered += b.length;
        if (buffered >= PART_SIZE) await flush();
      }
      if (!uploadId) return await this.put(key, Buffer.concat(buf, buffered), contentType);
      if (buffered > 0) await flush();
      await this.completeMultipart(key, uploadId, parts);
    } catch (e) {
      if (uploadId) await this.abortMultipart(key, uploadId).catch(() => {});
      throw e;
    }
  }

  async createMultipart(key: string, contentType = 'application/octet-stream'): Promise<string> {
    const xml = await (
      await this.send('POST', key, {
        query: { uploads: '' },
        headers: { 'content-type': contentType, ...this.sseHeaders() },
      })
    ).text();
    const id = xmlValue(xml, 'UploadId');
    if (!id) throw new S3Error(`S3 did not return an upload id for ${key}`, 500, 'NoUploadId');
    return xmlDecode(id);
  }

  async uploadPart(key: string, uploadId: string, n: number, body: Buffer): Promise<string> {
    const res = await this.send('PUT', key, { query: { partNumber: String(n), uploadId }, body });
    const etag = res.headers.get('etag');
    await res.arrayBuffer();
    if (!etag) throw new S3Error(`S3 returned no ETag for part ${n} of ${key}`, 500, 'NoETag');
    return etag;
  }

  async completeMultipart(key: string, uploadId: string, parts: { n: number; etag: string }[]) {
    const body = Buffer.from(
      `<CompleteMultipartUpload>${parts
        .map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`)
        .join('')}</CompleteMultipartUpload>`,
    );
    const res = await this.send('POST', key, {
      query: { uploadId },
      body,
      headers: { 'content-type': 'application/xml' },
    });
    // Like copies, completion can fail with a 200 and an error document.
    const text = await res.text();
    if (/<Error>/.test(text))
      throw new S3Error(
        `S3 complete ${key}: ${xmlValue(text, 'Message')}`,
        500,
        xmlValue(text, 'Code') ?? 'CompleteError',
      );
  }

  async abortMultipart(key: string, uploadId: string) {
    await this.send('DELETE', key, { query: { uploadId } });
  }

  /**
   * The object as a stream, or null when it does not exist. `range` is inclusive, as in HTTP
   * (`end` omitted: to the end of the object).
   */
  async get(key: string, range?: { start: number; end?: number }): Promise<Readable | null> {
    try {
      const headers: Record<string, string> = {};
      if (range) headers.range = `bytes=${range.start}-${range.end ?? ''}`;
      const res = await this.send('GET', key, { headers });
      return Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
    } catch (e) {
      if (e instanceof S3Error && (e.status === 404 || e.code === 'NoSuchKey')) return null;
      throw e;
    }
  }

  /** Size of an object, or null when it does not exist. */
  async size(key: string): Promise<number | null> {
    const res = await this.send('HEAD', key);
    return res.status === 404 ? null : Number(res.headers.get('content-length') ?? 0);
  }

  async exists(key: string): Promise<boolean> {
    return (await this.send('HEAD', key)).status === 200;
  }

  async delete(key: string) {
    await this.send('DELETE', key);
  }

  async copy(from: string, to: string) {
    const res = await this.send('PUT', to, {
      headers: { 'x-amz-copy-source': `/${encodeKey(this.cfg.bucket)}/${encodeKey(from)}`, ...this.sseHeaders() },
    });
    // S3 can answer 200 with an error document for copies.
    const text = await res.text();
    if (/<Error>/.test(text))
      throw new S3Error(`S3 copy ${from}: ${xmlValue(text, 'Message')}`, 500, xmlValue(text, 'Code') ?? 'CopyError');
  }

  /** Every key under a prefix (ListObjectsV2, following continuation tokens). */
  async *list(prefix: string): AsyncGenerator<{ key: string; size: number; etag?: string }> {
    let token: string | undefined;
    do {
      const query: Record<string, string> = { 'list-type': '2', prefix, 'max-keys': '1000' };
      if (token) query['continuation-token'] = token;
      const xml = await (await this.send('GET', '', { query })).text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const etag = xmlDecode(xmlValue(m[1], 'ETag') ?? '').replace(/"/g, '');
        yield {
          key: xmlDecode(xmlValue(m[1], 'Key') ?? ''),
          size: Number(xmlValue(m[1], 'Size') ?? 0),
          ...(etag && { etag }),
        };
      }
      token =
        xmlValue(xml, 'IsTruncated') === 'true' ? xmlDecode(xmlValue(xml, 'NextContinuationToken') ?? '') : undefined;
    } while (token);
  }

  /** Is the bucket reachable with these credentials? */
  async check(): Promise<void> {
    const res = await this.send('HEAD', '');
    if (res.status === 404) throw new S3Error(`The bucket ${this.cfg.bucket} does not exist`, 404, 'NoSuchBucket');
  }
}
