import { fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError } from '../rest/query.js';
import type { Job, JobResult } from './worker.js';

export interface TransformParams {
  width?: number;
  height?: number;
  resize: 'cover' | 'contain' | 'fill';
  quality: number;
  format: 'origin' | 'webp' | 'avif' | 'jpeg' | 'png';
  /** Videos: the moment (seconds) the thumbnail is taken from. */
  time?: number;
}

/** Requested format, before `auto` is resolved from the browser's Accept header. */
export type RequestedFormat = TransformParams['format'] | 'auto';

/** `auto`: AVIF or WebP when the client accepts them, otherwise the original format. */
export function negotiateFormat(requested: RequestedFormat, accept: unknown): TransformParams['format'] {
  if (requested !== 'auto') return requested;
  const a = String(accept ?? '');
  if (/image\/avif/.test(a)) return 'avif';
  if (/image\/webp/.test(a)) return 'webp';
  return 'origin';
}

export const MAX_DIMENSION = 2500;
const JOB_TIMEOUT_MS = 15_000;
const VARIANTS_PER_OBJECT = 25;
const MIME: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
};

/** Parse and bound transform parameters (so attackers can't mint unlimited cache variants). */
export function parseTransform(
  q: Record<string, unknown>,
): Omit<TransformParams, 'format'> & { format: RequestedFormat } {
  const int = (name: string, min: number, max: number) => {
    const v = q[name];
    if (v === undefined || v === '') return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new ApiError(400, `${name} must be an integer ${min}–${max}`, 'invalid_transform');
    return n;
  };
  const oneOf = <T extends string>(name: string, allowed: readonly T[], def: T): T => {
    const v = q[name];
    if (v === undefined || v === '') return def;
    if (!allowed.includes(v as T))
      throw new ApiError(400, `${name} must be one of ${allowed.join(', ')}`, 'invalid_transform');
    return v as T;
  };
  return {
    width: int('width', 1, MAX_DIMENSION),
    height: int('height', 1, MAX_DIMENSION),
    resize: oneOf('resize', ['cover', 'contain', 'fill'] as const, 'cover'),
    quality: int('quality', 20, 100) ?? 80,
    format: oneOf('format', ['origin', 'auto', 'webp', 'avif', 'jpeg', 'png'] as const, 'origin'),
    ...(q.time !== undefined && q.time !== '' ? { time: int('time', 0, 86_400) } : {}),
  };
}

interface Pending {
  resolve: (r: JobResult) => void;
  timer: NodeJS.Timeout;
}

/** One crash-isolated worker process; restarted if it dies or hangs. */
class Worker {
  private child?: ChildProcess;
  private pending = new Map<number, Pending>();
  busy = false;

  private spawn() {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const ts = path.join(here, 'worker.ts');
    const file = existsSync(ts) ? ts : path.join(here, 'worker.js');
    // execArgv carries the TypeScript loader in development; the compiled build needs none.
    const child = fork(file, [], {
      serialization: 'advanced',
      env: { ...process.env, BAUTA_IMAGE_WORKER: '1' },
      execArgv: process.execArgv,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child.on('message', (r: JobResult) => {
      const p = this.pending.get(r.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(r.id);
      p.resolve(r);
    });
    child.on('exit', () => {
      if (this.child === child) this.child = undefined;
      // Fail whatever was in flight; the next job spawns a fresh worker.
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.resolve({ id, ok: false, error: 'image worker crashed while processing this image' });
      }
      this.pending.clear();
    });
    this.child = child;
    return child;
  }

  run(job: Job): Promise<JobResult> {
    const child = this.child ?? this.spawn();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(job.id);
        child.kill('SIGKILL');
        resolve({ id: job.id, ok: false, error: 'image processing timed out' });
      }, JOB_TIMEOUT_MS);
      this.pending.set(job.id, { resolve, timer });
      child.send(job);
    });
  }

  /** For tests and health: the current worker's pid. */
  get pid() {
    return this.child?.pid;
  }

  stop() {
    this.child?.kill();
  }
}

/**
 * Image transformations with a disk cache. Variants are keyed by the
 * object's content hash, so replacing an object never serves a stale image.
 */
export class ImageService {
  private workers: Worker[];
  private queue: (() => void)[] = [];
  private seq = 0;
  private cacheRoot: string;
  /** The cache's total size as last counted plus what was written since; null until counted. */
  private cacheBytes: number | null = null;
  private evicting: Promise<void> | null = null;

  constructor(
    private opts: {
      storageDir: string;
      workers: number;
      maxPixels: number;
      maxInputBytes: number;
      /** Total size limit of the variant cache (M6.10); default 1 GB. */
      cacheMaxBytes?: number;
    },
  ) {
    this.workers = Array.from({ length: opts.workers }, () => new Worker());
    this.cacheRoot = path.resolve(opts.storageDir, '.transforms');
  }

  get workerPids() {
    return this.workers.map((w) => w.pid);
  }

  stop() {
    for (const w of this.workers) w.stop();
  }

  private async acquire(): Promise<Worker> {
    const free = this.workers.find((w) => !w.busy);
    if (free) {
      free.busy = true;
      return free;
    }
    if (this.queue.length >= this.workers.length * 8) {
      throw new ApiError(503, 'Image service is busy; try again shortly', 'images_saturated');
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    return this.acquire();
  }

  private release(w: Worker) {
    w.busy = false;
    this.queue.shift()?.();
  }

  /** Cache directory for an object's variants (removed when the object is deleted). */
  variantDir(bucket: string, objectId: string) {
    return path.join(this.cacheRoot, bucket, objectId);
  }

  async render(
    obj: { bucket_id: string; id: string; sha256: string; size: string | number },
    /** The original's contents (from the storage backend). */
    load: () => Promise<Buffer | null>,
    params: TransformParams,
    /** Videos: the frame extracted from them is checked instead of the file's size. */
    opts: { skipSizeCheck?: boolean } = {},
  ): Promise<{ body: Buffer; mime: string; etag: string; cached: boolean }> {
    if (!opts.skipSizeCheck && Number(obj.size) > this.opts.maxInputBytes) {
      throw new ApiError(
        413,
        `Images larger than ${Math.round(this.opts.maxInputBytes / 1048576)} MB can't be transformed`,
        'image_too_large',
      );
    }
    const key = createHash('sha256')
      .update(`${obj.sha256}|${JSON.stringify(params)}`)
      .digest('hex')
      .slice(0, 40);
    const dir = this.variantDir(obj.bucket_id, obj.id);
    const cached = path.join(dir, key);
    try {
      const [body, meta] = await Promise.all([readFile(cached), readFile(`${cached}.type`, 'utf8')]);
      // The file's time is when it was last used, so eviction removes the least recently used.
      const now = new Date();
      void utimes(cached, now, now).catch(() => {});
      return { body, mime: meta, etag: key, cached: true };
    } catch {
      /* not cached */
    }

    // Take a worker slot before reading the original: loading first let any number of requests
    // hold an original (up to IMAGE_MAX_INPUT_BYTES each) in memory at once, past the queue limit.
    const w = await this.acquire();
    let r: JobResult;
    try {
      const input = await load();
      if (!input) throw new ApiError(404, 'The object’s contents are missing from storage', 'not_found');
      r = await w.run({ id: ++this.seq, input, ...params, maxPixels: this.opts.maxPixels });
    } finally {
      this.release(w);
    }
    if (!r.ok) throw new ApiError(422, r.error, 'image_transform_failed');
    const mime = MIME[r.format];

    await mkdir(dir, { recursive: true });
    const tmp = `${cached}.${process.pid}.${this.seq}.tmp`;
    await writeFile(tmp, r.output);
    await writeFile(`${cached}.type`, mime);
    await rename(tmp, cached);
    void this.prune(dir);
    if (this.cacheBytes !== null) this.cacheBytes += r.output.length;
    if (this.cacheBytes === null || this.cacheBytes > this.maxCacheBytes) void this.evict();
    return { body: r.output, mime, etag: key, cached: false };
  }

  get maxCacheBytes() {
    return this.opts.cacheMaxBytes ?? 1024 * 1024 * 1024;
  }

  /**
   * Count the cache and, when it is over its limit, remove the least recently used variants until it
   * is at 90% of it (so it isn't trimmed again on the next write). One run at a time.
   */
  evict(): Promise<void> {
    this.evicting ??= this.evictNow().finally(() => {
      this.evicting = null;
    });
    return this.evicting;
  }

  /** The cache's size, counted now, and its limit. */
  async cacheUsage(): Promise<{ bytes: number; files: number; max_bytes: number }> {
    const files = await this.variants();
    return { bytes: files.reduce((t, f) => t + f.size, 0), files: files.length, max_bytes: this.maxCacheBytes };
  }

  private async variants(): Promise<{ file: string; size: number; t: number }[]> {
    const out: { file: string; size: number; t: number }[] = [];
    const list = async (dir: string) => (await readdir(dir, { withFileTypes: true }).catch(() => [])) ?? [];
    for (const b of await list(this.cacheRoot)) {
      if (!b.isDirectory()) continue;
      for (const o of await list(path.join(this.cacheRoot, b.name))) {
        if (!o.isDirectory()) continue;
        const dir = path.join(this.cacheRoot, b.name, o.name);
        for (const f of await list(dir)) {
          if (!/^[0-9a-f]{40}$/.test(f.name)) continue;
          const st = await stat(path.join(dir, f.name)).catch(() => null);
          if (st) out.push({ file: path.join(dir, f.name), size: st.size, t: st.mtimeMs });
        }
      }
    }
    return out;
  }

  private async evictNow() {
    try {
      const files = await this.variants();
      let total = files.reduce((t, f) => t + f.size, 0);
      if (total > this.maxCacheBytes) {
        const target = this.maxCacheBytes * 0.9;
        files.sort((a, b) => a.t - b.t);
        for (const f of files) {
          if (total <= target) break;
          await rm(f.file, { force: true });
          await rm(`${f.file}.type`, { force: true });
          total -= f.size;
        }
      }
      this.cacheBytes = total;
    } catch {
      this.cacheBytes = null; // count again next time
    }
  }

  /** Keep at most VARIANTS_PER_OBJECT variants per object (oldest removed). */
  private async prune(dir: string) {
    try {
      const files = (await readdir(dir)).filter((f) => /^[0-9a-f]{40}$/.test(f));
      if (files.length <= VARIANTS_PER_OBJECT) return;
      const withTime = await Promise.all(files.map(async (f) => ({ f, t: (await stat(path.join(dir, f))).mtimeMs })));
      withTime.sort((a, b) => a.t - b.t);
      for (const { f } of withTime.slice(0, files.length - VARIANTS_PER_OBJECT)) {
        await rm(path.join(dir, f), { force: true });
        await rm(path.join(dir, `${f}.type`), { force: true });
      }
    } catch {
      /* best effort */
    }
  }
}
