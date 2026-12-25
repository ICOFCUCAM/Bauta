import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGzip, gzipSync } from 'node:zlib';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { CHAIN_SELECT, chainHead, entryHash, GENESIS, type ChainEntry } from '../sentinel/audit-chain.js';
import { sealAuthAudit } from '../auth/audit-chain.js';
import { toNdjson, verifyExport, type AuditSigner } from '../sentinel/audit-proof.js';

/**
 * Retention for data that otherwise grows without limit (design 11, BEFORE-STRIPE P5): the audit
 * streams (the admin audit log, the auth audit trail, Sentinel's security events and OPALAVA
 * decisions) and webhook delivery history. Old rows are deleted in small batches so the tables stay
 * available, and can be archived first as gzip-compressed JSON lines.
 *
 * The admin audit log is hash-chained, so it is only ever pruned through an archive: the range is
 * written to a signed archive file (the same format as a verifiable export), read back and checked,
 * copied off-site when off-site backups are configured, and only then deleted, in one transaction
 * that records the archive and moves the chain's base to its last entry. `bauta audit verify`
 * checks that the archives link up to the kept chain.
 *
 * A legal hold pauses every deletion from the audit streams until it is released.
 */

export interface RetentionConfig {
  /** Days to keep security events; 0 keeps them forever. */
  securityEventDays: number;
  /** Archive security events (gzip JSON lines in archiveDir) before deleting them. */
  archiveSecurityEvents: boolean;
  /** Days to keep finished webhook deliveries (delivered or dead); pending ones are always kept. */
  webhookDeliveryDays: number;
  /** Days to keep admin audit log entries (archived first, always); 0 keeps them forever. */
  auditLogDays: number;
  /** Days to keep settled OPALAVA decisions; 0 keeps them forever. */
  opalavaDecisionDays: number;
  archiveDir: string;
}

export const AUDIT_STREAMS = ['admin_audit', 'auth_audit', 'security_events', 'opalava_decisions'] as const;
export type AuditStream = (typeof AUDIT_STREAMS)[number];
type PolicyName = AuditStream | 'webhook_deliveries';

interface Policy {
  name: PolicyName;
  label: string;
  table: string;
  time: string;
  idType: 'bigint' | 'uuid';
  /** From the environment (or the security profile). */
  envDays: () => number;
  envArchive: boolean;
  where: string;
  /** Subject to the legal hold and configurable per stream. */
  audit: boolean;
  /** Hash-chained: pruned only through a signed archive. */
  chain?: boolean;
  /** The Auth audit trail's chain (0081): pruned only as its oldest chained entries, which moves its base. */
  authChain?: boolean;
}

interface Override {
  keep_days: number | null;
  archive: boolean | null;
}

export interface LegalHold {
  active: boolean;
  reason: string | null;
  set_by: string | null;
  set_at: Date | null;
}

/** Where archives are copied off-site (the backups' S3 destination), when configured. */
export interface ArchiveCopy {
  location: string;
  put(name: string, file: string): Promise<string>;
}

const BATCH = 5000;
/** Entries per admin audit archive file. */
const ARCHIVE_BATCH = 50_000;

type Queryable = { query: Database['query'] };

export class Retention {
  private timer?: NodeJS.Timeout;
  /** Set by the server: with several servers, only the leader runs the hourly pass (src/coordination.ts). */
  runsHere: () => boolean = () => true;
  /** Set by the server when off-site backups are configured. */
  offsite: () => ArchiveCopy | undefined = () => undefined;
  last: {
    at: Date;
    deleted: Record<string, number>;
    archived: string[];
    held: boolean;
    error: string | null;
  } | null = null;
  private policies: Policy[];

  constructor(
    private db: Database,
    private cfg: RetentionConfig,
    private log: (msg: string) => void,
    private deps: { authAuditDays: () => number; signer?: AuditSigner } = { authAuditDays: () => 0 },
  ) {
    this.policies = [
      {
        name: 'security_events',
        label: 'Security events',
        table: 'sentinel.events',
        time: 'at',
        idType: 'bigint',
        envDays: () => this.cfg.securityEventDays,
        envArchive: this.cfg.archiveSecurityEvents,
        where: 'true',
        audit: true,
      },
      {
        name: 'webhook_deliveries',
        label: 'Webhook deliveries',
        table: 'bauta.webhook_deliveries',
        time: 'created_at',
        idType: 'bigint',
        envDays: () => this.cfg.webhookDeliveryDays,
        envArchive: false,
        where: `status IN ('delivered', 'dead')`,
        audit: false,
      },
      {
        name: 'admin_audit',
        label: 'Admin audit log',
        table: 'bauta.audit_log',
        time: 'at',
        idType: 'bigint',
        envDays: () => this.cfg.auditLogDays,
        envArchive: true,
        where: 'true',
        audit: true,
        chain: true,
      },
      {
        name: 'auth_audit',
        label: 'Auth audit trail',
        table: 'auth.audit_log_entries',
        time: 'created_at',
        idType: 'uuid',
        envDays: () => this.deps.authAuditDays(),
        envArchive: false,
        where: 'true',
        audit: true,
        authChain: true,
      },
      {
        name: 'opalava_decisions',
        label: 'OPALAVA decisions',
        table: 'bauta.opalava_decisions',
        time: 'received_at',
        idType: 'bigint',
        envDays: () => this.cfg.opalavaDecisionDays,
        envArchive: true,
        // Decisions still waiting or in force are kept, whatever their age.
        where: `status IN ('dismissed', 'rejected', 'expired', 'lifted')`,
        audit: true,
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

  private async overrides(): Promise<Map<string, Override>> {
    const { rows } = await this.db.query<Override & { stream: string }>(
      `SELECT stream, keep_days, archive FROM bauta.audit_retention_policies`,
    );
    return new Map(rows.map((r) => [r.stream, r]));
  }

  private effective(p: Policy, o: Map<string, Override>) {
    const r = p.audit ? o.get(p.name) : undefined;
    return {
      days: r?.keep_days ?? p.envDays(),
      // The admin audit log is always archived before it is pruned.
      archive: p.chain ? true : (r?.archive ?? p.envArchive),
      source: r && (r.keep_days !== null || r.archive !== null) ? ('studio' as const) : ('environment' as const),
    };
  }

  async legalHold(): Promise<LegalHold> {
    const r = await this.db.query<LegalHold>(
      `SELECT active, reason, set_by, set_at FROM bauta.audit_legal_hold WHERE one`,
    );
    return r.rows[0] ?? { active: false, reason: null, set_by: null, set_at: null };
  }

  async setLegalHold(active: boolean, reason: string | null, by: string): Promise<LegalHold> {
    const why = reason?.trim().slice(0, 500) || null;
    if (active && !why) throw new ApiError(400, 'A legal hold needs a reason (e.g. the matter it is for)');
    const r = await this.db.query<LegalHold>(
      `INSERT INTO bauta.audit_legal_hold (one, active, reason, set_by, set_at) VALUES (true, $1, $2, $3, now())
       ON CONFLICT (one) DO UPDATE SET active = excluded.active, reason = excluded.reason, set_by = excluded.set_by,
         set_at = excluded.set_at
       RETURNING active, reason, set_by, set_at`,
      [active, why, by],
    );
    return r.rows[0];
  }

  /** Change one audit stream's retention; null returns a value to the environment's. */
  async setPolicy(stream: string, b: { keep_days?: unknown; archive?: unknown }, by: string) {
    const p = this.policies.find((x) => x.name === stream && x.audit);
    if (!p) throw new ApiError(404, `Unknown audit stream: one of ${AUDIT_STREAMS.join(', ')}`);
    const cur = (await this.overrides()).get(stream) ?? { keep_days: null, archive: null };
    let keep = cur.keep_days;
    let archive = cur.archive;
    if (b.keep_days !== undefined) {
      const k = b.keep_days;
      if (k !== null && (typeof k !== 'number' || !Number.isInteger(k) || k < 0 || k > 36_500))
        throw new ApiError(400, 'keep_days must be a whole number of days from 0 (forever) to 36500, or null');
      keep = k as number | null;
    }
    if (b.archive !== undefined) {
      if (b.archive !== null && typeof b.archive !== 'boolean')
        throw new ApiError(400, 'archive must be true, false or null');
      if (p.chain && b.archive === false)
        throw new ApiError(
          400,
          'The admin audit log is always archived before it is pruned, so its chain stays verifiable',
        );
      archive = b.archive as boolean | null;
    }
    await this.db.query(
      `INSERT INTO bauta.audit_retention_policies (stream, keep_days, archive, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (stream) DO UPDATE SET keep_days = excluded.keep_days, archive = excluded.archive,
         updated_at = now(), updated_by = excluded.updated_by`,
      [stream, keep, archive, by],
    );
    return (await this.status()).policies.find((x) => x.name === stream)!;
  }

  /** What each policy keeps, and what the tables hold now. */
  async status() {
    const o = await this.overrides();
    const hold = await this.legalHold();
    const head = await chainHead(this.db);
    const out = [];
    for (const p of this.policies) {
      const e = this.effective(p, o);
      // The newest audit log entry is never pruned: the chain head points at it.
      const keepNewest = p.chain ? ` AND id < ${BigInt(head?.last_id ?? 0)}` : '';
      const { rows } = await this.db.query(
        `SELECT count(*)::bigint AS rows, min(${p.time}) AS oldest,
                count(*) FILTER (WHERE $1::int > 0 AND ${p.time} < now() - make_interval(days => $1::int) AND ${p.where}${keepNewest})::bigint AS due
           FROM ${p.table}`,
        [e.days],
      );
      out.push({
        name: p.name,
        label: p.label,
        keep_days: e.days || null,
        archive: e.archive,
        source: e.source,
        audit_stream: p.audit,
        held: p.audit && hold.active,
        rows: Number(rows[0].rows),
        oldest: rows[0].oldest,
        due_for_deletion: Number(rows[0].due),
      });
    }
    const copy = this.offsite();
    return {
      policies: out,
      legal_hold: hold,
      last_run: this.last,
      archive_dir: this.cfg.archiveDir,
      offsite: copy ? copy.location : null,
      archives: await this.archives(20),
      chain_base: head && head.base_id !== '0' ? { id: head.base_id, hash: head.base_hash } : null,
    };
  }

  async archives(limit = 100) {
    const { rows } = await this.db.query(
      `SELECT id::text, stream, first_id::text, last_id::text, first_prev_hash, last_hash, entries::int, file, offsite,
              bytes, sha256, key_id, created_at, created_by
         FROM bauta.audit_archives ORDER BY id DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 1000)],
    );
    return rows.map((r) => ({ ...r, bytes: Number(r.bytes), file: path.basename(r.file) }));
  }

  /** An archive's file, for download (checked against the recorded digest first). */
  async archiveFile(id: string): Promise<{ name: string; body: Buffer; record: Record<string, string | null> }> {
    if (!/^\d{1,18}$/.test(id)) throw new ApiError(400, 'id must be an archive id');
    const { rows } = await this.db.query(
      `SELECT id::text, stream, file, offsite, sha256, first_id::text, last_id::text, entries::int
         FROM bauta.audit_archives WHERE id = $1`,
      [id],
    );
    const r = rows[0];
    if (!r) throw new ApiError(404, 'No such archive');
    let body: Buffer;
    try {
      body = await readFile(r.file);
    } catch {
      throw new ApiError(
        404,
        `The archive file is not on this server (${path.basename(r.file)})${r.offsite ? `; a copy is at ${r.offsite}` : ''}`,
      );
    }
    if (createHash('sha256').update(body).digest('hex') !== r.sha256)
      throw new ApiError(409, 'The archive file was changed after it was written: its digest no longer matches');
    return { name: path.basename(r.file), body, record: { ...r, file: path.basename(r.file) } };
  }

  /**
   * The Auth audit trail: chain what's new, then delete the oldest chained entries, as long as they
   * are all older than the cutoff (an entry chained late keeps the ones after it until the next run).
   * The trail's trigger allows exactly this, and moves the chain's base past what was deleted.
   */
  private async pruneAuthChain(cutoff: Date) {
    await sealAuthAudit(this.db);
    let total = 0;
    for (;;) {
      const c = await this.db.pool.connect();
      let n = 0;
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('bauta.audit_prune', 'auth_retention', true)`);
        const r = await c.query(
          `DELETE FROM auth.audit_log_entries WHERE chain_pos IN (
             SELECT chain_pos FROM auth.audit_log_entries
              WHERE chain_pos IS NOT NULL
                AND chain_pos < coalesce(
                      (SELECT min(chain_pos) FROM auth.audit_log_entries WHERE chain_pos IS NOT NULL AND created_at >= $1),
                      (SELECT last_pos FROM auth.audit_chain_head WHERE one))
              ORDER BY chain_pos LIMIT ${BATCH})`,
          [cutoff],
        );
        await c.query('COMMIT');
        n = r.rowCount ?? 0;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
      total += n;
      if (n < BATCH) return total;
    }
  }

  /** Apply every policy now. */
  async run() {
    const deleted: Record<string, number> = {};
    const archived: string[] = [];
    let error: string | null = null;
    const o = await this.overrides();
    const hold = await this.legalHold();
    for (const p of this.policies) {
      const e = this.effective(p, o);
      if (!e.days) continue;
      if (p.audit && hold.active) continue;
      // One cutoff for both the archive and the delete, so nothing is deleted that wasn't archived.
      const cutoff = new Date(Date.now() - e.days * 86_400_000);
      try {
        if (p.chain) {
          const r = await this.pruneChain(cutoff);
          archived.push(...r.files);
          if (r.entries) deleted[p.name] = r.entries;
          continue;
        }
        if (p.authChain) {
          if (e.archive) {
            const file = await this.archive(p, cutoff);
            if (file) archived.push(file);
          }
          const n = await this.pruneAuthChain(cutoff);
          if (n) deleted[p.name] = n;
          continue;
        }
        if (e.archive) {
          const file = await this.archive(p, cutoff);
          if (file) archived.push(file);
        }
        let total = 0;
        for (;;) {
          const r = await this.db.query(
            `DELETE FROM ${p.table} WHERE ctid IN (
               SELECT ctid FROM ${p.table} WHERE ${p.time} < $1 AND ${p.where} LIMIT ${BATCH})`,
            [cutoff],
          );
          total += r.rowCount ?? 0;
          if ((r.rowCount ?? 0) < BATCH) break;
        }
        // Security events and webhook deliveries always report; the other streams when they pruned something.
        if (p.name === 'security_events' || p.name === 'webhook_deliveries' || total) deleted[p.name] = total;
      } catch (err) {
        error = `${p.name}: ${(err as Error).message}`;
        this.log(`retention: ${error}`);
      }
    }
    this.last = { at: new Date(), deleted, archived, held: hold.active, error };
    return this.last;
  }

  /** Write the rows about to be deleted to a gzip JSON-lines file; returns its path, or null if none. */
  private async archive(p: Policy, cutoff: Date): Promise<string | null> {
    const due = await this.db.query(`SELECT count(*)::int AS n FROM ${p.table} WHERE ${p.time} < $1 AND ${p.where}`, [
      cutoff,
    ]);
    if (!due.rows[0].n) return null;
    await mkdir(this.cfg.archiveDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(this.cfg.archiveDir, `${p.name}-${stamp}.jsonl.gz`);
    const db = this.db;
    let n = 0;
    async function* rows() {
      let after: [Date, string] | null = null;
      for (;;) {
        const { rows: batch }: { rows: Record<string, any>[] } = await db.query(
          `SELECT * FROM ${p.table} WHERE ${p.time} < $1 AND ${p.where}
              AND ($2::timestamptz IS NULL OR (${p.time}, id) > ($2::timestamptz, $3::${p.idType}))
            ORDER BY ${p.time}, id LIMIT ${BATCH}`,
          [cutoff, after?.[0] ?? null, after?.[1] ?? null],
        );
        for (const r of batch) {
          n++;
          yield `${JSON.stringify(r)}\n`;
        }
        if (batch.length < BATCH) return;
        const lastRow: Record<string, any> = batch[batch.length - 1];
        after = [lastRow[p.time], String(lastRow.id)];
      }
    }
    await pipeline(Readable.from(rows()), createGzip(), createWriteStream(file, { mode: 0o600 }));
    await this.record(this.db, p.name, file, { entries: n }, await this.copyOffsite(file));
    return file;
  }

  /** Copy an archive off-site, when configured; a failed copy is logged, the local file stays. */
  private async copyOffsite(file: string): Promise<string | null> {
    const copy = this.offsite();
    if (!copy) return null;
    try {
      return await copy.put(path.basename(file), file);
    } catch (e) {
      this.log(`retention: the off-site copy of ${path.basename(file)} failed: ${(e as Error).message}`);
      return null;
    }
  }

  private async record(
    client: Queryable,
    stream: string,
    file: string,
    meta: { entries: number; chain?: { first: ChainEntry; last: ChainEntry; keyId: string; publicKey: string } },
    offsite: string | null,
  ) {
    const body = await readFile(file);
    const sha = createHash('sha256').update(body).digest('hex');
    const c = meta.chain;
    await client.query(
      `INSERT INTO bauta.audit_archives (stream, first_id, last_id, first_prev_hash, last_hash, entries, file, offsite,
         bytes, sha256, key_id, public_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        stream,
        c?.first.id ?? null,
        c?.last.id ?? null,
        c?.first.prev_hash ?? null,
        c?.last.hash ?? null,
        meta.entries,
        file,
        offsite,
        body.length,
        sha,
        c?.keyId ?? null,
        c?.publicKey ?? null,
      ],
    );
  }

  /**
   * Prune admin audit log entries older than the cutoff, through signed archives. Each round: read
   * the next range after the chain's base, check its hashes and links, write the archive, read it
   * back and verify it, then in one transaction record it, move the base and delete the range.
   */
  async pruneChain(cutoff: Date): Promise<{ entries: number; files: string[] }> {
    const signer = this.deps.signer;
    if (!signer) throw new Error('No audit signing key: the admin audit log is not pruned');
    const files: string[] = [];
    let entries = 0;
    for (;;) {
      const head = await chainHead(this.db);
      if (!head) break;
      // Never the newest entry: the head points at it.
      const { rows } = await this.db.query<ChainEntry>(
        `${CHAIN_SELECT} WHERE id > $1::bigint AND id < $2::bigint ORDER BY audit_log.id LIMIT ${ARCHIVE_BATCH}`,
        [head.base_id, head.last_id],
      );
      // Only the leading run of old entries: the first newer entry ends the range.
      const stop = rows.findIndex((r) => new Date(r.at) >= cutoff);
      const range = stop < 0 ? rows : rows.slice(0, stop);
      if (!range.length) break;
      let prev = head.base_id === '0' ? GENESIS : head.base_hash;
      for (const e of range) {
        if (e.prev_hash !== prev || e.hash !== entryHash(prev, e))
          throw new Error(
            `the audit log chain does not verify at entry ${e.id}, so nothing was pruned: run bauta audit verify`,
          );
        prev = e.hash!;
      }
      const first = range[0];
      const last = range[range.length - 1];
      const proof = signer.prove(range, {
        kind: 'archive',
        stream: 'admin_audit',
        head: { last_id: head.last_id, hash: head.hash },
      });
      await mkdir(this.cfg.archiveDir, { recursive: true, mode: 0o700 });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = path.join(this.cfg.archiveDir, `admin_audit-${first.id}-${last.id}-${stamp}.jsonl.gz`);
      await writeFile(`${file}.tmp`, gzipSync(toNdjson(range, proof)), { mode: 0o600 });
      // Read back what is on disk and check it before anything is deleted.
      const check = verifyExport(await readFile(`${file}.tmp`), { publicKey: signer.publicKey });
      if (!check.ok || check.entries !== range.length || !check.contiguous) {
        await rm(`${file}.tmp`, { force: true });
        throw new Error(`the archive did not verify after writing (${check.problems[0]?.reason}); nothing was pruned`);
      }
      await rename(`${file}.tmp`, file);
      const offsite = await this.copyOffsite(file);
      const client = await this.db.pool.connect();
      let done = false;
      try {
        await client.query('BEGIN');
        const locked = await client.query(`SELECT base_id::text FROM bauta.audit_chain_head WHERE one FOR UPDATE`);
        const held = await client.query(`SELECT active FROM bauta.audit_legal_hold WHERE one`);
        // Another server pruned meanwhile, or a hold was placed: leave it.
        if (locked.rows[0]?.base_id === head.base_id && !held.rows[0]?.active) {
          await this.record(
            client as unknown as Queryable,
            'admin_audit',
            file,
            {
              entries: range.length,
              chain: { first, last, keyId: signer.keyId, publicKey: signer.publicKey },
            },
            offsite,
          );
          await client.query(`UPDATE bauta.audit_chain_head SET base_id = $1, base_hash = $2 WHERE one`, [
            last.id,
            last.hash,
          ]);
          await client.query(`SET LOCAL bauta.audit_prune = 'archived'`);
          const del = await client.query(`DELETE FROM bauta.audit_log WHERE id <= $1::bigint`, [last.id]);
          entries += del.rowCount ?? 0;
          done = true;
        }
        await client.query(done ? 'COMMIT' : 'ROLLBACK');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        done = false;
        throw e;
      } finally {
        client.release();
        if (done) files.push(file);
        else await rm(file, { force: true });
      }
      if (!done || stop >= 0 || rows.length < ARCHIVE_BATCH) break;
    }
    return { entries, files };
  }

  /** Check every admin audit archive file on this server against its record and its own proof. */
  async verifyArchiveFiles(publicKey?: string) {
    const { rows } = await this.db.query(
      `SELECT id::text, first_id::text, last_id::text, first_prev_hash, last_hash, entries::int, file, sha256, public_key
         FROM bauta.audit_archives WHERE stream = 'admin_audit' ORDER BY id`,
    );
    const out: { id: string; file: string; ok: boolean; reason?: string }[] = [];
    for (const r of rows) {
      const name = path.basename(r.file);
      let body: Buffer;
      try {
        body = await readFile(r.file);
      } catch {
        out.push({ id: r.id, file: name, ok: false, reason: 'The file is not on this server' });
        continue;
      }
      if (createHash('sha256').update(body).digest('hex') !== r.sha256) {
        out.push({ id: r.id, file: name, ok: false, reason: 'The file was changed after it was written' });
        continue;
      }
      const c = verifyExport(body, { publicKey: publicKey ?? r.public_key });
      const matches =
        c.first?.id === r.first_id &&
        c.first?.prev_hash === r.first_prev_hash &&
        c.last?.id === r.last_id &&
        c.last?.hash === r.last_hash &&
        c.entries === r.entries &&
        c.contiguous;
      out.push(
        c.ok && matches
          ? { id: r.id, file: name, ok: true }
          : { id: r.id, file: name, ok: false, reason: c.problems[0]?.reason ?? 'The file holds another range' },
      );
    }
    return out;
  }
}

/** Copy archive files to the off-site backup bucket, under <prefix>audit-archive/. */
export function s3ArchiveCopy(
  client: { putStream(key: string, input: AsyncIterable<Buffer | Uint8Array>, type?: string): Promise<unknown> },
  prefix: string,
  location: string,
): ArchiveCopy {
  return {
    location,
    async put(name, file) {
      const key = `${prefix}audit-archive/${name}`;
      await client.putStream(key, createReadStream(file), 'application/gzip');
      return key;
    },
  };
}
