import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import type { Database } from '../db/index.js';

/**
 * Retention for data that otherwise grows without limit (design 11): Sentinel's security events and
 * webhook delivery history. Old rows are deleted in small batches so the tables stay available;
 * security events can be archived first, as gzip-compressed JSON lines, so an investigation can
 * still reach them. The audit log is append-only by design and is never pruned here.
 */

export interface RetentionConfig {
  /** Days to keep security events; 0 keeps them forever. */
  securityEventDays: number;
  /** Archive security events (gzip JSON lines in archiveDir) before deleting them. */
  archiveSecurityEvents: boolean;
  /** Days to keep finished webhook deliveries (delivered or dead); pending ones are always kept. */
  webhookDeliveryDays: number;
  archiveDir: string;
}

interface Policy {
  name: 'security_events' | 'webhook_deliveries';
  table: string;
  time: string;
  days: () => number;
  where: string;
  archive: () => boolean;
}

const BATCH = 5000;

export class Retention {
  private timer?: NodeJS.Timeout;
  /** Set by the server: with several servers, only the leader runs the hourly pass (src/coordination.ts). */
  runsHere: () => boolean = () => true;
  last: { at: Date; deleted: Record<string, number>; archived: string[]; error: string | null } | null = null;
  private policies: Policy[];

  constructor(
    private db: Database,
    private cfg: RetentionConfig,
    private log: (msg: string) => void,
  ) {
    this.policies = [
      {
        name: 'security_events',
        table: 'sentinel.events',
        time: 'at',
        days: () => this.cfg.securityEventDays,
        where: 'true',
        archive: () => this.cfg.archiveSecurityEvents,
      },
      {
        name: 'webhook_deliveries',
        table: 'bauta.webhook_deliveries',
        time: 'created_at',
        days: () => this.cfg.webhookDeliveryDays,
        where: `status IN ('delivered', 'dead')`,
        archive: () => false,
      },
    ];
  }

  start() {
    // First pass shortly after start, then hourly.
    const scheduled = () => void (this.runsHere() ? this.run() : Promise.resolve()).catch(() => {});
    const first = setTimeout(scheduled, 60_000);
    first.unref();
    this.timer = setInterval(scheduled, 3_600_000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** What each policy keeps, and what the tables hold now. */
  async status() {
    const out = [];
    for (const p of this.policies) {
      const { rows } = await this.db.query(
        `SELECT count(*)::bigint AS rows, min(${p.time}) AS oldest,
                count(*) FILTER (WHERE $1::int > 0 AND ${p.time} < now() - make_interval(days => $1::int) AND ${p.where})::bigint AS due
           FROM ${p.table}`,
        [p.days()],
      );
      out.push({
        name: p.name,
        keep_days: p.days() || null,
        archive: p.archive(),
        rows: Number(rows[0].rows),
        oldest: rows[0].oldest,
        due_for_deletion: Number(rows[0].due),
      });
    }
    return { policies: out, last_run: this.last, archive_dir: this.cfg.archiveDir };
  }

  /** Apply every policy now. */
  async run() {
    const deleted: Record<string, number> = {};
    const archived: string[] = [];
    let error: string | null = null;
    for (const p of this.policies) {
      const days = p.days();
      if (!days) continue;
      try {
        if (p.archive()) {
          const file = await this.archive(p, days);
          if (file) archived.push(file);
        }
        let total = 0;
        for (;;) {
          const r = await this.db.query(
            `DELETE FROM ${p.table} WHERE ctid IN (
               SELECT ctid FROM ${p.table}
                WHERE ${p.time} < now() - make_interval(days => $1) AND ${p.where} LIMIT ${BATCH})`,
            [days],
          );
          total += r.rowCount ?? 0;
          if ((r.rowCount ?? 0) < BATCH) break;
        }
        deleted[p.name] = total;
      } catch (e) {
        error = `${p.name}: ${(e as Error).message}`;
        this.log(`retention: ${error}`);
      }
    }
    this.last = { at: new Date(), deleted, archived, error };
    return this.last;
  }

  /** Write the rows about to be deleted to a gzip JSON-lines file; returns its path, or null if none. */
  private async archive(p: Policy, days: number): Promise<string | null> {
    const due = await this.db.query(
      `SELECT count(*)::int AS n FROM ${p.table} WHERE ${p.time} < now() - make_interval(days => $1) AND ${p.where}`,
      [days],
    );
    if (!due.rows[0].n) return null;
    await mkdir(this.cfg.archiveDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(this.cfg.archiveDir, `${p.name}-${stamp}.jsonl.gz`);
    const db = this.db;
    async function* rows() {
      let after = 0;
      for (;;) {
        const { rows: batch } = await db.query(
          `SELECT * FROM ${p.table} WHERE ${p.time} < now() - make_interval(days => $1) AND ${p.where} AND id > $2
            ORDER BY id LIMIT ${BATCH}`,
          [days, after],
        );
        for (const r of batch) yield `${JSON.stringify(r)}\n`;
        if (batch.length < BATCH) return;
        after = Number(batch[batch.length - 1].id);
      }
    }
    await pipeline(Readable.from(rows()), createGzip(), createWriteStream(file, { mode: 0o600 }));
    return file;
  }
}
