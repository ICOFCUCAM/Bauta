import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { access, constants, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { Config } from '../config.js';
import { S3Client } from './s3.js';

/**
 * Where object contents live (design 05). Object rows (names, owners, policies, sizes) are always in
 * PostgreSQL; a backend only stores the bytes, under `<bucket>/<object id>`.
 */
export interface ObjectBackend {
  readonly kind: 'fs' | 's3';
  /** A human description for diagnostics and Studio, e.g. "s3://bucket/prefix at r2.cloudflarestorage.com". */
  readonly description: string;
  put(bucket: string, id: string, data: Buffer, contentType: string): Promise<void>;
  /** Write from a stream of unknown length (large files; memory stays small). */
  putStream(bucket: string, id: string, input: AsyncIterable<Buffer | Uint8Array>, contentType: string): Promise<void>;
  /** The contents as a stream, or null when missing. `range` is inclusive, as in HTTP. */
  get(bucket: string, id: string, range?: { start: number; end?: number }): Promise<Readable | null>;
  /** Stored size in bytes, or null when missing. */
  size(bucket: string, id: string): Promise<number | null>;
  read(bucket: string, id: string): Promise<Buffer | null>;
  delete(bucket: string, id: string): Promise<void>;
  copy(fromBucket: string, fromId: string, toBucket: string, toId: string): Promise<void>;
  /** Remove everything stored for a bucket. */
  deleteBucket(bucket: string): Promise<void>;
  /** Every stored object, as `<bucket>/<id>` (for backups and migrations); reserved areas (".uploads") excluded. */
  list(): AsyncGenerator<{ bucket: string; id: string; size: number }>;
  /** Throws when the backend can't be used (diagnostics, start-up). */
  check(): Promise<void>;
}

/** Folders inside STORAGE_DIR that are not objects: the image cache and restore bookkeeping. */
export const isInternalDir = (name: string) =>
  name.startsWith('.') ||
  name === '.transforms' ||
  name.startsWith('.before-restore-') ||
  name.startsWith('.restoring-');

export class FsBackend implements ObjectBackend {
  readonly kind = 'fs' as const;
  readonly root: string;
  constructor(dir: string) {
    this.root = path.resolve(dir);
  }
  get description() {
    return `local disk: ${this.root}`;
  }
  private file(bucket: string, id: string) {
    return path.join(this.root, bucket, id);
  }
  async put(bucket: string, id: string, data: Buffer) {
    await mkdir(path.join(this.root, bucket), { recursive: true });
    // Write then rename: a reader never sees half a file.
    const tmp = this.file(bucket, `.${id}.${randomUUID()}.tmp`);
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, this.file(bucket, id));
  }
  async putStream(bucket: string, id: string, input: AsyncIterable<Buffer | Uint8Array>) {
    await mkdir(path.join(this.root, bucket), { recursive: true });
    const tmp = this.file(bucket, `.${id}.${randomUUID()}.tmp`);
    try {
      await pipeline(input, createWriteStream(tmp, { mode: 0o600 }));
      await rename(tmp, this.file(bucket, id));
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }
  async get(bucket: string, id: string, range?: { start: number; end?: number }) {
    const f = this.file(bucket, id);
    if (!existsSync(f)) return null;
    return createReadStream(f, range ? { start: range.start, end: range.end } : undefined);
  }
  async size(bucket: string, id: string) {
    return stat(this.file(bucket, id)).then(
      (s) => s.size,
      () => null,
    );
  }
  async read(bucket: string, id: string) {
    return readFile(this.file(bucket, id)).catch(() => null);
  }
  async delete(bucket: string, id: string) {
    await rm(this.file(bucket, id), { force: true });
  }
  async copy(fromBucket: string, fromId: string, toBucket: string, toId: string) {
    await mkdir(path.join(this.root, toBucket), { recursive: true });
    await copyFile(this.file(fromBucket, fromId), this.file(toBucket, toId));
  }
  async deleteBucket(bucket: string) {
    await rm(path.join(this.root, bucket), { recursive: true, force: true });
  }
  async *list() {
    if (!existsSync(this.root)) return;
    for (const b of await readdir(this.root, { withFileTypes: true })) {
      if (!b.isDirectory() || isInternalDir(b.name)) continue;
      for (const f of await readdir(path.join(this.root, b.name), { withFileTypes: true })) {
        if (!f.isFile() || f.name.startsWith('.')) continue;
        yield { bucket: b.name, id: f.name, size: (await stat(path.join(this.root, b.name, f.name))).size };
      }
    }
  }
  async check() {
    await mkdir(this.root, { recursive: true });
    await access(this.root, constants.W_OK);
  }
}

export class S3Backend implements ObjectBackend {
  readonly kind = 's3' as const;
  readonly client: S3Client;
  constructor(
    cfg: ConstructorParameters<typeof S3Client>[0],
    readonly prefix = '',
  ) {
    this.client = new S3Client(cfg);
  }
  get description() {
    return `s3://${this.client.cfg.bucket}/${this.prefix} at ${new URL(this.client.cfg.endpoint).host}`;
  }
  private key(bucket: string, id: string) {
    return `${this.prefix}${bucket}/${id}`;
  }
  async put(bucket: string, id: string, data: Buffer, contentType: string) {
    await this.client.put(this.key(bucket, id), data, contentType);
  }
  async putStream(bucket: string, id: string, input: AsyncIterable<Buffer | Uint8Array>, contentType: string) {
    await this.client.putStream(this.key(bucket, id), input, contentType);
  }
  async get(bucket: string, id: string, range?: { start: number; end?: number }) {
    return this.client.get(this.key(bucket, id), range);
  }
  async size(bucket: string, id: string) {
    return this.client.size(this.key(bucket, id));
  }
  async read(bucket: string, id: string) {
    const s = await this.get(bucket, id);
    if (!s) return null;
    const chunks: Buffer[] = [];
    for await (const c of s) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }
  async delete(bucket: string, id: string) {
    await this.client.delete(this.key(bucket, id));
  }
  async copy(fromBucket: string, fromId: string, toBucket: string, toId: string) {
    await this.client.copy(this.key(fromBucket, fromId), this.key(toBucket, toId));
  }
  async deleteBucket(bucket: string) {
    for await (const o of this.client.list(`${this.prefix}${bucket}/`)) await this.client.delete(o.key);
  }
  async *list() {
    for await (const o of this.client.list(this.prefix)) {
      const rest = o.key.slice(this.prefix.length);
      const i = rest.indexOf('/');
      if (i > 0 && !rest.startsWith('.')) yield { bucket: rest.slice(0, i), id: rest.slice(i + 1), size: o.size };
    }
  }
  async check() {
    await this.client.check();
  }
}

export function createBackend(cfg: Config): ObjectBackend {
  const s = cfg.storage;
  if (s.backend === 's3') {
    return new S3Backend(
      {
        endpoint: s.s3.endpoint,
        region: s.s3.region,
        bucket: s.s3.bucket,
        accessKeyId: s.s3.accessKeyId,
        secretAccessKey: s.s3.secretAccessKey,
        forcePathStyle: s.s3.forcePathStyle,
        sse: s.s3.sse,
        sseKmsKeyId: s.s3.sseKmsKeyId,
      },
      s.s3.prefix,
    );
  }
  return new FsBackend(cfg.storageDir);
}
