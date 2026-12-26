import { Readable } from 'node:stream';
import type { Claims, Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { normalizeMime, type StorageEngine } from './engine.js';
import { bucketId, objectName } from './routes.js';
import { S3Client } from './s3.js';

/**
 * Importing files into Storage (design 06):
 *  - url:      download listed URLs into a bucket;
 *  - s3:       copy a bucket (or prefix) from any S3-compatible service;
 *  - supabase: migrate a Supabase project's Storage — buckets with their settings, then every
 *              file with its type and cache settings. Any BautaBase server works as a source too.
 *
 * Imports run as background jobs (storage.jobs) with progress. Credentials for the source are
 * kept in memory only, never written to the jobs table. Every file goes through the storage
 * engine, so the destination bucket's rules, quotas and encryption apply. Files that already
 * exist with the same contents are skipped, so an import can be run again to pick up new files.
 */

export type ImportSource =
  | { type: 'url'; bucket: string; files: { url: string; name: string }[]; upsert?: boolean }
  | {
      type: 's3';
      endpoint: string;
      region?: string;
      bucket: string;
      prefix?: string;
      access_key_id: string;
      secret_access_key: string;
      force_path_style?: boolean;
      target_bucket: string;
      target_prefix?: string;
      upsert?: boolean;
    }
  | { type: 'supabase'; url: string; service_key: string; buckets?: string[]; upsert?: boolean };

export interface ImportProgress {
  files: number;
  bytes: number;
  skipped: number;
  failed: number;
  buckets_created: string[];
  errors: string[];
  current?: string;
}

const SERVICE: Claims = { role: 'service_role', actor: 'storage-import' };

/** Validate an import request and return it with its secrets separated from what is stored. */
export function parseImport(raw: unknown): { source: ImportSource; stored: Record<string, unknown> } {
  const b = (raw ?? {}) as Record<string, unknown>;
  const str = (k: string) => {
    if (typeof b[k] !== 'string' || !b[k]) throw new ApiError(400, `${k} is required`);
    return b[k] as string;
  };
  const upsert = b.upsert === true;
  switch (b.type) {
    case 'url': {
      const files = b.files;
      if (!Array.isArray(files) || !files.length || files.length > 10_000)
        throw new ApiError(400, 'files must be a list of 1 to 10000 { url, name }');
      const list = files.map((f) => {
        const x = f as { url?: unknown; name?: unknown };
        return { url: String(x.url ?? ''), name: objectName(x.name) };
      });
      const source = { type: 'url' as const, bucket: bucketId(b.bucket), files: list, upsert };
      return { source, stored: { type: 'url', bucket: source.bucket, files: list.length, upsert } };
    }
    case 's3': {
      const source = {
        type: 's3' as const,
        endpoint: str('endpoint'),
        region: typeof b.region === 'string' ? b.region : 'us-east-1',
        bucket: str('bucket'),
        prefix: typeof b.prefix === 'string' ? b.prefix : '',
        access_key_id: str('access_key_id'),
        secret_access_key: str('secret_access_key'),
        force_path_style: b.force_path_style !== false,
        target_bucket: bucketId(b.target_bucket),
        target_prefix: typeof b.target_prefix === 'string' ? b.target_prefix : '',
        upsert,
      };
      const { secret_access_key: _s, ...stored } = source;
      void _s;
      return { source, stored };
    }
    case 'supabase': {
      const url = str('url').replace(/\/+$/, '');
      const buckets = Array.isArray(b.buckets) ? b.buckets.map(bucketId) : undefined;
      return {
        source: { type: 'supabase', url, service_key: str('service_key'), buckets, upsert },
        stored: { type: 'supabase', url, buckets: buckets ?? 'all', upsert },
      };
    }
    default:
      throw new ApiError(400, 'type must be url, s3 or supabase');
  }
}

export class Importer {
  constructor(
    private db: Database,
    private engine: StorageEngine,
    private fetch: typeof globalThis.fetch,
    private log: { warn: (m: string) => void },
  ) {}

  /** Start a job; returns its id at once. */
  async start(source: ImportSource, stored: Record<string, unknown>, by: string): Promise<string> {
    const id = (
      await this.db.query<{ id: string }>(
        `INSERT INTO storage.jobs (kind, params, created_by) VALUES ('import', $1, $2) RETURNING id`,
        [stored, by],
      )
    ).rows[0].id;
    void this.run(id, source);
    return id;
  }

  /** Mark jobs left running by a stopped server as failed (call at start-up). */
  async recover() {
    await this.db.query(
      `UPDATE storage.jobs SET status = 'failed', error = 'Interrupted: the server stopped. Start the import again; files already copied are skipped.', finished_at = now()
        WHERE status = 'running' AND created_at < now() - interval '10 seconds'`,
    );
  }

  async run(id: string, source: ImportSource): Promise<ImportProgress> {
    const p: ImportProgress = { files: 0, bytes: 0, skipped: 0, failed: 0, buckets_created: [], errors: [] };
    let last = 0;
    const save = async (force = false) => {
      if (!force && Date.now() - last < 1000) return;
      last = Date.now();
      await this.db.query(`UPDATE storage.jobs SET progress = $2 WHERE id = $1`, [id, p]).catch(() => {});
    };
    try {
      for await (const f of this.files(source, p)) {
        p.current = `${f.bucket}/${f.name}`;
        try {
          if (await this.unchanged(f.bucket, f.name, f.size, f.md5, source.upsert ?? false)) p.skipped++;
          else {
            const body = await f.body();
            const row = await this.engine.write({
              claims: SERVICE,
              bucket: f.bucket,
              name: f.name,
              body,
              size: f.size,
              mime: f.mime,
              cacheControl: f.cacheControl,
              upsert: source.upsert ?? false,
              maxBytes: Number.MAX_SAFE_INTEGER,
              // Files from another service are checked like uploads.
              inspect: {},
            });
            p.files++;
            p.bytes += Number(row.size);
          }
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) p.skipped++;
          else {
            p.failed++;
            if (p.errors.length < 50) p.errors.push(`${f.bucket}/${f.name}: ${(e as Error).message}`);
          }
        } finally {
          await f.discard?.();
        }
        await save();
      }
      delete p.current;
      await this.db.query(
        `UPDATE storage.jobs SET status = $2, progress = $3, finished_at = now(), error = $4 WHERE id = $1`,
        [id, p.failed ? 'failed' : 'completed', p, p.failed ? `${p.failed} files failed` : null],
      );
    } catch (e) {
      this.log.warn(`storage import ${id}: ${(e as Error).message}`);
      await this.db.query(
        `UPDATE storage.jobs SET status = 'failed', progress = $2, error = $3, finished_at = now() WHERE id = $1`,
        [id, p, (e as Error).message.slice(0, 1000)],
      );
    }
    return p;
  }

  /**
   * Is the file already there with the same contents? (Re-runs skip what was copied.) The same MD5
   * when the source gives one; otherwise the same size, except with upsert, where a changed file of
   * the same size must not be left stale: it is copied again.
   */
  private async unchanged(
    bucket: string,
    name: string,
    size: number | undefined,
    md5: string | undefined,
    upsert: boolean,
  ) {
    if (size === undefined) return false;
    const r = await this.db.query<{ md5: string | null }>(
      `SELECT md5 FROM storage.objects WHERE bucket_id = $1 AND name = $2 AND size = $3`,
      [bucket, name, size],
    );
    if (!r.rowCount) return false;
    const stored = r.rows[0].md5;
    if (md5 && stored) return md5 === stored;
    return !upsert;
  }

  private async *files(
    s: ImportSource,
    p: ImportProgress,
  ): AsyncGenerator<{
    bucket: string;
    name: string;
    size?: number;
    mime: string;
    cacheControl: string | null;
    body: () => Promise<AsyncIterable<Buffer>>;
    /** The source's MD5 of the contents, when it says (an S3 ETag of a single-part upload). */
    md5?: string;
    /** Releases a download that was not (fully) read: called after every file. */
    discard?: () => Promise<void>;
  }> {
    const download = async (url: string, headers: Record<string, string> = {}) => {
      const res = await this.fetch(url, { headers });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new Error(`download failed: HTTP ${res.status}`);
      }
      return res;
    };
    if (s.type === 'url') {
      await this.engine.bucket(s.bucket);
      for (const f of s.files) {
        let res: Response | undefined;
        try {
          res = await download(f.url);
        } catch (e) {
          p.failed++;
          if (p.errors.length < 50) p.errors.push(`${f.url}: ${(e as Error).message}`);
          continue;
        }
        const r = res;
        const len = Number(r.headers.get('content-length'));
        let stream: Readable | undefined;
        yield {
          bucket: s.bucket,
          name: f.name,
          size: Number.isSafeInteger(len) && len > 0 ? len : undefined,
          mime: safeMime(r.headers.get('content-type')),
          cacheControl: null,
          body: async () => (stream = Readable.fromWeb(r.body! as import('node:stream/web').ReadableStream)),
          // A skipped or refused file never reads its response: close it rather than leave the
          // socket open until it times out (thousands of them on a large re-run).
          discard: async () => {
            if (stream) stream.destroy();
            else await r.body?.cancel().catch(() => {});
          },
        };
      }
      return;
    }
    if (s.type === 's3') {
      await this.engine.bucket(s.target_bucket);
      const client = new S3Client({
        endpoint: s.endpoint,
        region: s.region ?? 'us-east-1',
        bucket: s.bucket,
        accessKeyId: s.access_key_id,
        secretAccessKey: s.secret_access_key,
        forcePathStyle: s.force_path_style ?? true,
        fetch: this.fetch,
      });
      for await (const o of client.list(s.prefix ?? '')) {
        if (o.key.endsWith('/')) continue; // folder markers
        let name: string;
        try {
          name = objectName(`${s.target_prefix ?? ''}${o.key.slice((s.prefix ?? '').length)}`);
        } catch {
          p.failed++;
          if (p.errors.length < 50) p.errors.push(`${o.key}: not a valid object name here`);
          continue;
        }
        yield {
          bucket: s.target_bucket,
          name,
          size: o.size,
          // A multipart ETag ("...-3") isn't an MD5 of the contents.
          ...(o.etag && /^[0-9a-f]{32}$/i.test(o.etag) && { md5: o.etag.toLowerCase() }),
          mime: guessMime(o.key),
          cacheControl: null,
          body: async () => {
            const b = await client.get(o.key);
            if (!b) throw new Error('disappeared from the source');
            return b;
          },
        };
      }
      return;
    }
    // Supabase (or BautaBase): the Storage API.
    const auth = { apikey: s.service_key, authorization: `Bearer ${s.service_key}` };
    const api = async (path: string, init: RequestInit = {}) => {
      const res = await this.fetch(`${s.url}${path}`, {
        ...init,
        headers: { ...auth, 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
      });
      if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return res.json();
    };
    const buckets = (await api('/storage/v1/bucket')) as {
      id: string;
      public?: boolean;
      file_size_limit?: number | null;
      allowed_mime_types?: string[] | null;
    }[];
    for (const b of buckets) {
      if (s.buckets && !s.buckets.includes(b.id)) continue;
      const id = bucketId(b.id);
      const created = await this.db.query(
        `INSERT INTO storage.buckets (id, public, file_size_limit, allowed_mime_types) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO NOTHING`,
        [id, b.public === true, b.file_size_limit ?? null, b.allowed_mime_types ?? null],
      );
      if (created.rowCount) p.buckets_created.push(id);
      // Walk the folders (Supabase lists one level at a time; BautaBase lists everything under a prefix).
      const queue = [''];
      while (queue.length) {
        const prefix = queue.shift()!;
        for (let offset = 0; ; offset += 1000) {
          const items = (await api(`/storage/v1/object/list/${encodeURIComponent(id)}`, {
            method: 'POST',
            body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }),
          })) as {
            name: string;
            id: string | null;
            size?: number;
            mime_type?: string;
            metadata?: { size?: number; mimetype?: string; cacheControl?: string } | null;
          }[];
          for (const it of items) {
            const flat = 'mime_type' in it; // BautaBase: full names
            const full = flat ? it.name : `${prefix}${it.name}`;
            if (it.id === null) {
              queue.push(`${full}/`);
              continue;
            }
            if (it.name === '.emptyFolderPlaceholder') continue;
            const size = flat ? Number(it.size) : it.metadata?.size;
            const path = full.split('/').map(encodeURIComponent).join('/');
            yield {
              bucket: id,
              name: objectName(full),
              size: size === undefined ? undefined : Number(size),
              mime: safeMime(flat ? it.mime_type : it.metadata?.mimetype),
              cacheControl: cacheControlOf(it.metadata?.cacheControl),
              body: async () => {
                const r = await download(`${s.url}/storage/v1/object/${encodeURIComponent(id)}/${path}`, auth);
                return Readable.fromWeb(r.body! as import('node:stream/web').ReadableStream);
              },
            };
          }
          if (items.length < 1000) break;
        }
      }
    }
  }
}

function safeMime(raw: unknown): string {
  try {
    return normalizeMime(raw ?? 'application/octet-stream');
  } catch {
    return 'application/octet-stream';
  }
}

function cacheControlOf(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  // Supabase stores "max-age=3600" (or just "3600").
  const v = /^\d+$/.test(raw) ? `max-age=${raw}` : raw;
  return /^[\w\-=, ]{1,100}$/.test(v) ? v : null;
}

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  zip: 'application/zip',
};
export const guessMime = (name: string) =>
  TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
