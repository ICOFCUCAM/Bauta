import { createHash } from 'node:crypto';
import type { Database } from '../db/index.js';

/**
 * The Auth audit trail's hash chain (migration 0081). Entries get a content hash when written;
 * the sealer chains them in order, a few seconds later, so no auth request waits for a lock.
 */
export const AUTH_CHAIN_GENESIS = '0'.repeat(64);
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** Must match auth.audit_payload_hash. */
export const payloadHash = (payload: string | null, ip: string | null) => sha(`${payload ?? '~'}|${ip ?? '~'}`);

/** Must match auth.audit_entry_hash; `createdAt` is the database's own UTC text, to the microsecond. */
export const entryHash = (prev: string, pos: bigint | string, id: string, createdAt: string, contentHash: string) =>
  sha(`${prev}|${pos}|${id}|${createdAt}|${contentHash}`);

const CREATED = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Chain the entries written since the last run, oldest first. Returns how many were chained. */
export async function sealAuthAudit(db: Database, limit = 5000): Promise<number> {
  const c = await db.pool.connect();
  try {
    await c.query('BEGIN');
    // One sealer at a time, on every server.
    const head = (await c.query(`SELECT last_pos::text, hash FROM auth.audit_chain_head WHERE one FOR UPDATE`))
      .rows[0] as { last_pos: string; hash: string } | undefined;
    if (!head) {
      await c.query('ROLLBACK');
      return 0;
    }
    const { rows } = await c.query<{ id: string; created: string; payload_hash: string }>(
      `SELECT id::text, ${CREATED} AS created, payload_hash FROM auth.audit_log_entries
        WHERE chain_pos IS NULL ORDER BY created_at, id LIMIT $1`,
      [limit],
    );
    if (!rows.length) {
      await c.query('ROLLBACK');
      return 0;
    }
    await c.query(`SELECT set_config('bauta.auth_audit_seal', 'on', true)`);
    let pos = BigInt(head.last_pos);
    let prev = head.hash;
    const ids: string[] = [];
    const positions: string[] = [];
    const prevs: string[] = [];
    const hashes: string[] = [];
    for (const r of rows) {
      pos += 1n;
      const h = entryHash(prev, pos, r.id, r.created, r.payload_hash);
      ids.push(r.id);
      positions.push(pos.toString());
      prevs.push(prev);
      hashes.push(h);
      prev = h;
    }
    await c.query(
      `UPDATE auth.audit_log_entries e SET chain_pos = v.pos, prev_hash = v.prev, hash = v.hash
         FROM unnest($1::uuid[], $2::bigint[], $3::text[], $4::text[]) AS v(id, pos, prev, hash)
        WHERE e.id = v.id`,
      [ids, positions, prevs, hashes],
    );
    await c.query(`UPDATE auth.audit_chain_head SET last_pos = $1, hash = $2, updated_at = now() WHERE one`, [
      pos.toString(),
      prev,
    ]);
    await c.query('COMMIT');
    return rows.length;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export interface AuthChainReport {
  ok: boolean;
  /** Chained entries checked. */
  entries: number;
  /** Entries whose who-and-where a data erasure replaced (allowed; the chain still holds). */
  erased: number;
  /** Entries not chained yet (written in the last few seconds). */
  unchained: number;
  base: { pos: string; hash: string };
  head: { pos: string; hash: string };
  /** The first problem found, if any. */
  problem?: { pos: string | null; id: string | null; reason: string };
  /** With an anchor (a position and hash kept outside the database): whether that entry still has it. */
  anchor?: { pos: string; hash: string; ok: boolean; reason?: string };
}

/** Recompute the chain from its base to its head and check every entry's content. */
export async function verifyAuthAudit(
  db: Database,
  opts: { anchor?: { pos: string; hash: string } } = {},
): Promise<AuthChainReport> {
  const head = (
    await db.query<{ last_pos: string; hash: string; base_pos: string; base_hash: string }>(
      `SELECT last_pos::text, hash, base_pos::text, base_hash FROM auth.audit_chain_head WHERE one`,
    )
  ).rows[0];
  const unchained = Number(
    (await db.query(`SELECT count(*)::int AS n FROM auth.audit_log_entries WHERE chain_pos IS NULL`)).rows[0].n,
  );
  const report: AuthChainReport = {
    ok: true,
    entries: 0,
    erased: 0,
    unchained,
    base: { pos: head?.base_pos ?? '0', hash: head?.base_hash ?? AUTH_CHAIN_GENESIS },
    head: { pos: head?.last_pos ?? '0', hash: head?.hash ?? AUTH_CHAIN_GENESIS },
  };
  const fail = (pos: string | null, id: string | null, reason: string) => {
    report.ok = false;
    report.problem = { pos, id, reason };
    return report;
  };
  if (!head) return fail(null, null, 'the chain head is missing');
  const below = await db.query(
    `SELECT chain_pos::text AS pos, id::text FROM auth.audit_log_entries WHERE chain_pos <= $1 LIMIT 1`,
    [head.base_pos],
  );
  if (below.rowCount) return fail(below.rows[0].pos, below.rows[0].id, 'an entry before the chain base is still there');
  let expectPos = BigInt(head.base_pos);
  let prev = head.base_hash;
  for (;;) {
    const { rows } = await db.query<{
      pos: string;
      id: string;
      created: string;
      payload: string | null;
      ip: string | null;
      payload_hash: string;
      prev_hash: string;
      hash: string;
    }>(
      `SELECT chain_pos::text AS pos, id::text, ${CREATED} AS created, payload::text AS payload, ip_address AS ip,
              payload_hash, prev_hash, hash
         FROM auth.audit_log_entries WHERE chain_pos > $1 ORDER BY chain_pos LIMIT 5000`,
      [expectPos.toString()],
    );
    if (!rows.length) break;
    for (const r of rows) {
      expectPos += 1n;
      if (BigInt(r.pos) !== expectPos) return fail(expectPos.toString(), null, 'an entry is missing from the chain');
      if (r.prev_hash !== prev) return fail(r.pos, r.id, 'the entry does not link to the one before it');
      if (entryHash(prev, r.pos, r.id, r.created, r.payload_hash) !== r.hash)
        return fail(r.pos, r.id, 'the entry’s hash does not match: it was changed');
      if (payloadHash(r.payload, r.ip) !== r.payload_hash) {
        const erasure = (() => {
          try {
            return !!(JSON.parse(r.payload ?? 'null') as { traits?: { erasure_id?: string } })?.traits?.erasure_id;
          } catch {
            return false;
          }
        })();
        if (!erasure) return fail(r.pos, r.id, 'the entry’s content was changed');
        report.erased++;
      }
      if (opts.anchor && r.pos === opts.anchor.pos)
        report.anchor =
          r.hash === opts.anchor.hash
            ? { ...opts.anchor, ok: true }
            : { ...opts.anchor, ok: false, reason: `The entry's hash is now ${r.hash}` };
      prev = r.hash;
      report.entries++;
    }
  }
  if (expectPos.toString() !== head.last_pos || prev !== head.hash)
    return fail(head.last_pos, null, 'the chain does not end at its head: entries were removed from the end');
  return report;
}
