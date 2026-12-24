import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { Database } from '../db/index.js';
import { nextRun, parseCron } from '../functions/cron.js';
import type { S3Client } from '../storage/s3.js';
import type { PitrService } from './pitr.js';
import type { BackupService, Manifest } from './service.js';

/**
 * Off-site copies re-verified on a schedule (M2.3, migration 0083). A copy that was fine when it
 * was uploaded can still be lost or damaged later (a lifecycle rule, a provider fault, someone with
 * the bucket's keys), so every copy is read back in full and checked:
 *
 * - daily backups: every file against the SHA-256 and size in its manifest (itself read back);
 * - PITR base backups: the archive file against the SHA-256 in its status.json;
 * - PITR WAL files: against the local archive's copy when the server still has it (WAL has no
 *   recorded checksum), otherwise counted as present only.
 *
 * Each run is recorded with what was checked and every problem; problems are logged, raise a
 * posture finding and show on the Backups page.
 */
export interface OffsiteProblem {
  what: string;
  detail: string;
}
export interface OffsiteVerification {
  id: string;
  started_at: string;
  finished_at: string | null;
  kind: 'scheduled' | 'manual';
  ok: boolean | null;
  checked: { backups: number; files: number; bytes: number; base_backups: number; wal: number; wal_unchecked: number };
  problems: OffsiteProblem[];
  error: string | null;
}

async function hashOf(s: Readable): Promise<{ sha256: string; bytes: number }> {
  const h = createHash('sha256');
  let bytes = 0;
  for await (const c of s) {
    h.update(c as Buffer);
    bytes += (c as Buffer).length;
  }
  return { sha256: h.digest('hex'), bytes };
}

async function readAll(client: S3Client, key: string): Promise<Buffer | null> {
  const s = await client.get(key);
  if (!s) return null;
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

export class OffsiteVerifier {
  private running = false;
  constructor(
    private db: Database,
    private backups: BackupService,
    private pitr: PitrService | null,
    private schedule: () => string | null,
    private log: { warn: (o: object, m: string) => void; error: (o: object, m: string) => void },
  ) {}

  get configured() {
    return !!this.backups.offsite;
  }

  async history(limit = 20): Promise<OffsiteVerification[]> {
    const { rows } = await this.db.query(
      `SELECT id::text, started_at, finished_at, kind, ok, checked, problems, error
         FROM bauta.offsite_verifications ORDER BY id DESC LIMIT $1`,
      [Math.max(1, Math.min(limit, 200))],
    );
    return rows;
  }

  /** When the next scheduled run is due; null when there is nothing to check or no schedule. */
  async nextAt(): Promise<Date | null> {
    const sched = this.schedule();
    if (!this.configured || !sched) return null;
    const last = (
      await this.db.query(
        `SELECT started_at FROM bauta.offsite_verifications WHERE kind = 'scheduled' ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
    return last ? nextRun(parseCron(sched), new Date(last.started_at)) : new Date();
  }

  /** Run it when due (call on one server). */
  async tick(now?: Date) {
    const due = await this.nextAt();
    // The clock is read after the due time: a schedule that never ran is due "now".
    if (!due || (now ?? new Date()) < due || this.running) return null;
    return this.run('scheduled');
  }

  async run(kind: 'scheduled' | 'manual'): Promise<OffsiteVerification> {
    if (this.running) throw new Error('An off-site check is already running');
    const off = this.backups.offsite;
    if (!off) throw new Error('Off-site backups are not configured (BACKUP_S3_BUCKET)');
    this.running = true;
    const row = (
      await this.db.query(`INSERT INTO bauta.offsite_verifications (kind) VALUES ($1) RETURNING id::text`, [kind])
    ).rows[0];
    const checked = { backups: 0, files: 0, bytes: 0, base_backups: 0, wal: 0, wal_unchecked: 0 };
    const problems: OffsiteProblem[] = [];
    let error: string | null = null;
    try {
      // 1. Daily backups.
      const prefix = off.target.prefix;
      for (const id of await off.list()) {
        const manifest = await off.readJson<Manifest>(id, 'manifest.json').catch(() => null);
        if (!manifest?.files) {
          problems.push({ what: `backup ${id}`, detail: 'its manifest.json is missing or unreadable off-site' });
          continue;
        }
        checked.backups++;
        for (const f of manifest.files) {
          const s = await off.client.get(`${prefix}${id}/${f.name}`);
          if (!s) {
            problems.push({ what: `backup ${id}/${f.name}`, detail: 'missing off-site' });
            continue;
          }
          const r = await hashOf(s);
          checked.files++;
          checked.bytes += r.bytes;
          if (r.bytes !== f.bytes || r.sha256 !== f.sha256)
            problems.push({
              what: `backup ${id}/${f.name}`,
              detail: `does not match its manifest (${r.bytes} bytes, SHA-256 ${r.sha256.slice(0, 12)}…; expected ${f.bytes} bytes, ${f.sha256.slice(0, 12)}…)`,
            });
        }
      }
      // 2. Point-in-time recovery archive.
      const po = this.pitr?.offsite;
      if (po) {
        const pp = `${po.target.prefix}pitr/`;
        const keys: string[] = [];
        for await (const o of po.client.list(pp)) keys.push(o.key.slice(pp.length));
        for (const k of keys) {
          const id = /^base\/([\w.-]+)\/status\.json$/.exec(k)?.[1];
          if (!id) continue;
          const raw = await readAll(po.client, pp + k);
          let st: { file?: { name: string; bytes: number; sha256: string } } | null = null;
          try {
            st = raw ? JSON.parse(raw.toString('utf8')) : null;
          } catch {
            st = null;
          }
          if (!st?.file) {
            problems.push({ what: `PITR base backup ${id}`, detail: 'its status.json is unreadable off-site' });
            continue;
          }
          const s = await po.client.get(`${pp}base/${id}/${st.file.name}`);
          if (!s) {
            problems.push({ what: `PITR base backup ${id}`, detail: `${st.file.name} is missing off-site` });
            continue;
          }
          const r = await hashOf(s);
          checked.base_backups++;
          checked.bytes += r.bytes;
          if (r.bytes !== st.file.bytes || r.sha256 !== st.file.sha256)
            problems.push({
              what: `PITR base backup ${id}`,
              detail: `${st.file.name} does not match its recorded SHA-256`,
            });
        }
        const walDir = path.join(path.resolve(this.backups.dirPath), 'pitr', 'wal');
        for (const k of keys.filter((x) => /^wal\/[\w.-]+$/.test(x))) {
          const local = path.join(walDir, k.slice(4));
          if (!existsSync(local)) {
            checked.wal_unchecked++;
            continue;
          }
          const s = await po.client.get(pp + k);
          if (!s) {
            problems.push({ what: `PITR ${k}`, detail: 'listed off-site but could not be read' });
            continue;
          }
          const [remote, mine] = await Promise.all([hashOf(s), hashOf(createReadStream(local))]);
          checked.wal++;
          checked.bytes += remote.bytes;
          if (remote.sha256 !== mine.sha256)
            problems.push({ what: `PITR ${k}`, detail: 'differs from the copy on this server' });
        }
      }
    } catch (e) {
      error = (e as Error).message.slice(0, 1000);
    } finally {
      this.running = false;
    }
    const ok = !error && problems.length === 0;
    await this.db.query(
      `UPDATE bauta.offsite_verifications SET finished_at = now(), ok = $2, checked = $3, problems = $4, error = $5 WHERE id = $1`,
      [row.id, ok, JSON.stringify(checked), JSON.stringify(problems.slice(0, 500)), error],
    );
    if (problems.length)
      this.log.error({ problems: problems.slice(0, 20) }, 'off-site backup copies failed verification');
    else if (error) this.log.warn({ error }, 'off-site backup check could not finish');
    return (await this.history(1))[0];
  }
}
