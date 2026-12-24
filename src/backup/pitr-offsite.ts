import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { S3Target } from '../config.js';
import { S3Client } from '../storage/s3.js';

/**
 * Off-site copies of the point-in-time recovery archive (M2.1): the WAL archive, the base backups
 * and the key salt, under `<BACKUP_S3_PREFIX>pitr/` in the off-site backup bucket.
 *
 * - Uploads only add: a file already off-site at the same size is skipped, every upload's size is
 *   checked, and a base backup's status.json goes last (a copy without it is incomplete).
 * - Nothing is deleted off-site except what PITR retention deleted locally, so losing the local
 *   disk never empties the off-site copy.
 * - Fetching brings back what is off-site and missing locally (written to a temporary name, then
 *   renamed), so recovery works after the local archive is gone.
 */
const SAFE = /^[\w.-]+$/;

export interface PitrOffsiteState {
  at: string | null;
  location: string;
  wal_files: number;
  bases: number;
  uploaded_files: number;
  uploaded_bytes: number;
  error: string | null;
}

export class PitrOffsite {
  readonly client: S3Client;
  /** Keys known to be off-site with their size: listed once, then kept up to date by uploads. */
  private known: Map<string, number> | null = null;
  state: PitrOffsiteState;

  constructor(
    readonly target: S3Target,
    private dirs: { root: string; wal: string; base: string },
  ) {
    this.client = new S3Client({
      endpoint: target.endpoint,
      region: target.region,
      bucket: target.bucket,
      accessKeyId: target.accessKeyId,
      secretAccessKey: target.secretAccessKey,
      forcePathStyle: target.forcePathStyle,
    });
    this.state = {
      at: null,
      location: this.location,
      wal_files: 0,
      bases: 0,
      uploaded_files: 0,
      uploaded_bytes: 0,
      error: null,
    };
  }

  get location() {
    return `s3://${this.target.bucket}/${this.target.prefix}pitr/ at ${new URL(this.target.endpoint).host}`;
  }

  private get prefix() {
    return `${this.target.prefix}pitr/`;
  }

  private async remote(): Promise<Map<string, number>> {
    if (this.known) return this.known;
    const m = new Map<string, number>();
    for await (const o of this.client.list(this.prefix)) m.set(o.key.slice(this.prefix.length), o.size);
    this.known = m;
    return m;
  }

  private async put(rel: string, file: string) {
    const size = (await stat(file)).size;
    const known = await this.remote();
    if (known.get(rel) === size) return 0;
    await this.client.putStream(this.prefix + rel, createReadStream(file), 'application/octet-stream');
    const got = await this.client.size(this.prefix + rel);
    if (got !== size) throw new Error(`The off-site copy of ${rel} has ${got ?? 'no'} bytes instead of ${size}`);
    known.set(rel, size);
    this.state.uploaded_files++;
    this.state.uploaded_bytes += size;
    return size;
  }

  /** Copy what isn't off-site yet: the key salt, archived WAL, then completed base backups. */
  async sync(completedBases: string[]): Promise<PitrOffsiteState> {
    try {
      const key = path.join(this.dirs.root, 'key.json');
      if (existsSync(key)) await this.put('key.json', key);
      if (existsSync(this.dirs.wal))
        for (const f of (await readdir(this.dirs.wal)).sort()) {
          if (!SAFE.test(f) || f.endsWith('.tmp')) continue;
          await this.put(`wal/${f}`, path.join(this.dirs.wal, f));
        }
      for (const id of completedBases) {
        const folder = path.join(this.dirs.base, id);
        if (!existsSync(path.join(folder, 'status.json'))) continue;
        const files = (await readdir(folder)).filter((f) => SAFE.test(f) && f !== 'status.json' && !f.endsWith('.tmp'));
        for (const f of [...files, 'status.json']) await this.put(`base/${id}/${f}`, path.join(folder, f));
      }
      const known = await this.remote();
      this.state.wal_files = [...known.keys()].filter((k) => k.startsWith('wal/')).length;
      this.state.bases = [...known.keys()].filter((k) => /^base\/[^/]+\/status\.json$/.test(k)).length;
      this.state.error = null;
    } catch (e) {
      this.state.error = (e as Error).message.slice(0, 500);
      this.known = null; // list again next time
      throw e;
    } finally {
      this.state.at = new Date().toISOString();
    }
    return this.state;
  }

  /** Delete off-site what retention deleted locally. */
  async removed(bases: string[], walFiles: string[]) {
    const known = await this.remote();
    for (const id of bases) {
      if (!SAFE.test(id)) continue;
      for (const rel of [...known.keys()].filter((k) => k.startsWith(`base/${id}/`))) {
        await this.client.delete(this.prefix + rel);
        known.delete(rel);
      }
    }
    for (const f of walFiles) {
      if (!SAFE.test(f) || !known.has(`wal/${f}`)) continue;
      await this.client.delete(`${this.prefix}wal/${f}`);
      known.delete(`wal/${f}`);
    }
  }

  private async fetch(rel: string, file: string) {
    const s = await this.client.get(this.prefix + rel);
    if (!s) throw new Error(`${rel} is listed off-site but could not be read`);
    const tmp = `${file}.download`;
    await pipeline(s, createWriteStream(tmp, { mode: 0o600 }));
    const want = (await this.remote()).get(rel);
    const got = (await stat(tmp)).size;
    if (want !== undefined && got !== want) {
      await rm(tmp, { force: true });
      throw new Error(`The off-site copy of ${rel} came back with ${got} bytes instead of ${want}`);
    }
    await rename(tmp, file);
  }

  /** Bring back what is off-site and missing here. Returns what was fetched. */
  async fetchMissing(): Promise<{ wal: number; bases: string[]; key: boolean }> {
    this.known = null; // the bucket is the truth here
    const known = await this.remote();
    const out = { wal: 0, bases: [] as string[], key: false };
    const key = path.join(this.dirs.root, 'key.json');
    if (known.has('key.json') && !existsSync(key)) {
      await mkdir(this.dirs.root, { recursive: true, mode: 0o700 });
      await this.fetch('key.json', key);
      out.key = true;
    }
    await mkdir(this.dirs.wal, { recursive: true, mode: 0o700 });
    for (const rel of known.keys()) {
      const f = rel.slice('wal/'.length);
      if (!rel.startsWith('wal/') || !SAFE.test(f) || existsSync(path.join(this.dirs.wal, f))) continue;
      await this.fetch(rel, path.join(this.dirs.wal, f));
      out.wal++;
    }
    const ids = [...known.keys()]
      .map((k) => /^base\/([^/]+)\/status\.json$/.exec(k)?.[1])
      .filter((id): id is string => !!id && SAFE.test(id));
    for (const id of ids) {
      const folder = path.join(this.dirs.base, id);
      if (existsSync(path.join(folder, 'status.json'))) continue;
      const tmp = `${folder}.download`;
      await rm(tmp, { recursive: true, force: true });
      await mkdir(tmp, { recursive: true, mode: 0o700 });
      for (const rel of [...known.keys()].filter((k) => k.startsWith(`base/${id}/`))) {
        const f = rel.slice(`base/${id}/`.length);
        if (SAFE.test(f)) await this.fetch(rel, path.join(tmp, f));
      }
      await rm(folder, { recursive: true, force: true });
      await rename(tmp, folder);
      out.bases.push(id);
    }
    return out;
  }
}
