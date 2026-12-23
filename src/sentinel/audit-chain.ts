import { createHash } from 'node:crypto';
import type { Database } from '../db/index.js';

/**
 * The audit log's hash chain (migration 0056, docs/security.md#tamper-evident-audit-log). The
 * database computes each entry's hash as it is written; this recomputes every hash here, in
 * order, so a changed function or trigger in the database can't make a rewritten log look intact.
 */

export const GENESIS = '0'.repeat(64);

/** The fields of an entry as text, exactly as they are hashed. */
export interface ChainEntry {
  id: string;
  at: string; // UTC, YYYY-MM-DDTHH:MI:SS.USZ
  actor: string | null;
  action: string | null;
  target: string | null;
  ip: string | null;
  request_id: string | null;
  detail: string | null; // detail::text
  prev_hash: string | null;
  hash: string | null;
}

/** sha256(prev || '|' || f(id) || '|' || … ) with f(null) = '~' and f(x) = byteLength(x) + ':' + x. */
export function entryHash(prev: string, e: Omit<ChainEntry, 'prev_hash' | 'hash'>): string {
  const f = (x: string | null) => (x === null ? '~' : `${Buffer.byteLength(x)}:${x}`);
  const fields = [e.id, e.at, e.actor, e.action, e.target, e.ip, e.request_id, e.detail];
  return createHash('sha256')
    .update(`${prev}|${fields.map(f).join('|')}`, 'utf8')
    .digest('hex');
}

export interface ChainHead {
  last_id: string;
  hash: string;
  entries: number;
  updated_at: string | null;
  /** The newest archived entry (0 when nothing was archived): the kept chain starts after it. */
  base_id: string;
  base_hash: string;
}

/** An archive of pruned audit log entries (src/ops/retention.ts). */
export interface ArchiveRecord {
  id: string;
  first_id: string;
  last_id: string;
  first_prev_hash: string;
  last_hash: string;
  entries: string;
  file: string;
  sha256: string;
}

export interface ChainReport {
  ok: boolean;
  /** Entries checked. */
  checked: number;
  /** The newest entry checked: an anchor to keep outside the database. */
  last: { id: string; at: string; hash: string } | null;
  head: ChainHead | null;
  /** The first entry that does not fit the chain, and why. */
  broken?: { id: string | null; reason: string; expected?: string; found?: string | null };
  anchor?: { id: string; hash: string; ok: boolean; reason?: string };
  /** Entries pruned into archives, and whether the archives link up to where the kept chain starts. */
  archived?: { archives: number; entries: number; through_id: string; ok: boolean; reason?: string };
}

export const CHAIN_SELECT = `SELECT id::text, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, actor, action,
    target, ip, request_id, detail::text AS detail, prev_hash, hash FROM bauta.audit_log`;

export async function chainHead(db: Database): Promise<ChainHead | null> {
  const r = await db.query<ChainHead>(
    `SELECT last_id::text, hash, entries::int, updated_at, base_id::text, base_hash FROM bauta.audit_chain_head WHERE one`,
  );
  return r.rows[0] ?? null;
}

/**
 * Walk the whole chain, oldest first, and report the first entry that doesn't fit. With an anchor
 * (an id and hash kept elsewhere, e.g. from a log drain or an earlier check), also confirm that
 * entry still has that hash, which shows the history up to it was not rebuilt.
 */
export async function verifyChain(
  db: Database,
  opts: { anchor?: { id: string; hash: string }; batch?: number } = {},
): Promise<ChainReport> {
  const batch = opts.batch ?? 5000;
  const head = await chainHead(db);
  // After pruning, the kept chain starts at the newest archived entry, and the archives must link
  // from the very first entry up to it.
  const archived = head && head.base_id !== '0' ? await checkArchives(db, head) : undefined;
  let prev = archived ? head!.base_hash : GENESIS;
  let after = archived ? head!.base_id : '0';
  let checked = 0;
  let last: ChainReport['last'] = null;
  let broken: ChainReport['broken'];
  let anchor: ChainReport['anchor'];
  // Entries added while the walk runs are left for the next check: stop at the head read above.
  const until = head?.last_id ?? '9223372036854775807';
  walk: for (;;) {
    const { rows } = await db.query<ChainEntry>(
      `${CHAIN_SELECT} WHERE id > $1::bigint AND id <= $2::bigint ORDER BY audit_log.id LIMIT ${batch}`,
      [after, until],
    );
    for (const e of rows) {
      if (e.prev_hash !== prev) {
        broken = {
          id: e.id,
          reason:
            checked === 0
              ? archived
                ? `The first kept entry does not follow the newest archived entry (${head!.base_id}): entries were removed`
                : 'The first entry does not start the chain: earlier entries were removed'
              : 'prev_hash does not match the entry before it: an entry was removed or changed',
          expected: prev,
          found: e.prev_hash,
        };
        break walk;
      }
      const expected = entryHash(prev, e);
      if (e.hash !== expected) {
        broken = { id: e.id, reason: 'The entry was changed after it was written', expected, found: e.hash };
        break walk;
      }
      if (opts.anchor && e.id === opts.anchor.id) {
        anchor =
          e.hash === opts.anchor.hash
            ? { ...opts.anchor, ok: true }
            : { ...opts.anchor, ok: false, reason: `The entry's hash is now ${e.hash}` };
      }
      prev = e.hash;
      last = { id: e.id, at: e.at, hash: e.hash };
      checked++;
    }
    if (rows.length < batch) break;
    after = rows[rows.length - 1].id;
  }
  // A gap in the archives is earlier in history than anything the walk found.
  if (archived && !archived.ok) broken = { id: null, reason: archived.reason! };
  // With everything up to the head archived, the head is the newest archived entry.
  const lastId = last?.id ?? (archived ? head!.base_id : '0');
  if (!broken && head && (head.last_id !== lastId || head.hash !== prev)) {
    broken = {
      id: last?.id ?? null,
      reason:
        BigInt(head.last_id) > BigInt(lastId)
          ? `The chain head names entry ${head.last_id}, which is missing: the newest entries were removed`
          : 'The chain head does not match the newest entry',
      expected: head.hash,
      found: prev,
    };
  }
  if (opts.anchor && !anchor) {
    anchor = {
      ...opts.anchor,
      ok: false,
      reason:
        broken?.id && BigInt(opts.anchor.id) >= BigInt(broken.id)
          ? 'Not reached: the chain breaks before it'
          : 'No entry has this id',
    };
  }
  return {
    ok: !broken && (anchor?.ok ?? true),
    checked,
    last,
    head,
    ...(broken ? { broken } : {}),
    ...(anchor ? { anchor } : {}),
    ...(archived ? { archived } : {}),
  };
}

/** The archive records must form one chain from the first entry ever written to the head's base. */
async function checkArchives(db: Database, head: ChainHead): Promise<NonNullable<ChainReport['archived']>> {
  const { rows } = await db.query<ArchiveRecord>(
    `SELECT id::text, first_id::text, last_id::text, first_prev_hash, last_hash, entries::text, file, sha256
       FROM bauta.audit_archives WHERE stream = 'admin_audit' ORDER BY id`,
  );
  const out = {
    archives: rows.length,
    entries: rows.reduce((n, r) => n + Number(r.entries), 0),
    through_id: head.base_id,
    ok: true,
  };
  let prev = GENESIS;
  let prevLast = 0n;
  for (const r of rows) {
    if (r.first_prev_hash !== prev || BigInt(r.first_id) <= prevLast)
      return {
        ...out,
        ok: false,
        reason: `Archive ${r.id} (entries ${r.first_id}–${r.last_id}) does not follow the one before it: an archive is missing or was replaced`,
      };
    prev = r.last_hash;
    prevLast = BigInt(r.last_id);
  }
  if (prev !== head.base_hash || String(prevLast) !== head.base_id)
    return {
      ...out,
      ok: false,
      reason: rows.length
        ? `The newest archive ends at entry ${prevLast}, but the chain head says entries up to ${head.base_id} were archived`
        : `Entries up to ${head.base_id} were removed, and no archive holds them`,
    };
  return out;
}
