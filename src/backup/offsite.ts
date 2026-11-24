import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { S3Target } from '../config.js';
import { S3Client } from '../storage/s3.js';

/**
 * Off-site copies of backups in an S3-compatible bucket (AWS S3, R2, B2, Wasabi, a self-hosted
 * service...): after each backup completes, its folder is uploaded to `<prefix><backup id>/`,
 * streamed (multipart for large files), and the copy is checked file by file. status.json goes
 * last, so a copy without it is incomplete. Retention follows the local backups. A backup that
 * exists only off-site (the server's disk was lost) is fetched back before it is restored.
 */
export class OffsiteBackups {
  readonly client: S3Client;
  constructor(readonly target: S3Target) {
    this.client = new S3Client({
      endpoint: target.endpoint,
      region: target.region,
      bucket: target.bucket,
      accessKeyId: target.accessKeyId,
      secretAccessKey: target.secretAccessKey,
      forcePathStyle: target.forcePathStyle,
    });
  }

  get location() {
    return `s3://${this.target.bucket}/${this.target.prefix} at ${new URL(this.target.endpoint).host}`;
  }

  private key(id: string, file: string) {
    return `${this.target.prefix}${id}/${file}`;
  }

  /** Upload a backup folder; returns the files copied. Throws if any copy is incomplete. */
  async upload(id: string, folder: string): Promise<{ files: number; bytes: number }> {
    const names = (await readdir(folder)).filter((f) => f !== 'status.json' && !f.endsWith('.tmp'));
    let bytes = 0;
    for (const f of [...names, 'status.json']) {
      const file = path.join(folder, f);
      if (!existsSync(file)) continue;
      const size = (await stat(file)).size;
      await this.client.putStream(this.key(id, f), createReadStream(file), 'application/octet-stream');
      const remote = await this.client.size(this.key(id, f));
      if (remote !== size) throw new Error(`The off-site copy of ${f} has ${remote ?? 'no'} bytes instead of ${size}`);
      bytes += size;
    }
    return { files: names.length + 1, bytes };
  }

  /** Backup ids with a complete copy off-site. */
  async list(): Promise<string[]> {
    const ids = new Set<string>();
    for await (const o of this.client.list(this.target.prefix)) {
      const rest = o.key.slice(this.target.prefix.length);
      const [id, file] = rest.split('/');
      if (file === 'status.json') ids.add(id);
    }
    return [...ids].sort().reverse();
  }

  /** Read a file of an off-site backup (small JSON files). */
  async readJson<T>(id: string, file: string): Promise<T | null> {
    const s = await this.client.get(this.key(id, file));
    if (!s) return null;
    const chunks: Buffer[] = [];
    for await (const c of s) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  }

  /** Download an off-site backup into `folder` (written to a temporary folder, then renamed). */
  async download(id: string, folder: string) {
    const tmp = `${folder}.download`;
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    try {
      for await (const o of this.client.list(`${this.target.prefix}${id}/`)) {
        const name = o.key.slice(`${this.target.prefix}${id}/`.length);
        if (!/^[\w.-]+$/.test(name)) continue; // never a path
        const s = await this.client.get(o.key);
        if (!s) throw new Error(`${name} disappeared while downloading`);
        await pipeline(s, createWriteStream(path.join(tmp, name), { mode: 0o600 }));
      }
      if (!existsSync(path.join(tmp, 'status.json')))
        throw new Error('The off-site copy is incomplete (no status.json)');
      await rename(tmp, folder);
    } catch (e) {
      await rm(tmp, { recursive: true, force: true });
      throw e;
    }
  }

  async remove(id: string) {
    for await (const o of this.client.list(`${this.target.prefix}${id}/`)) await this.client.delete(o.key);
  }
}
