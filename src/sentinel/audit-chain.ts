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
}

const SELECT = `SELECT id::text, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, actor, action,
    target, ip, request_id, detail::text AS detail, prev_hash, hash FROM bauta.audit_log`;

export async function chainHead(db: Database): Promise<ChainHead | null> {
  const r = await db.query<ChainHead>(
    `SELECT last_id::text, hash, entries::int, updated_at FROM bauta.audit_chain_head WHERE one`,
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
  let prev = GENESIS;
  let after = '0';
  let checked = 0;
  let last: ChainReport['last'] = null;
  let broken: ChainReport['broken'];
  let anchor: ChainReport['anchor'];
  // Entries added while the walk runs are left for the next check: stop at the head read above.
  const until = head?.last_id ?? '9223372036854775807';
  walk: for (;;) {
    const { rows } = await db.query<ChainEntry>(
      `${SELECT} WHERE id > $1::bigint AND id <= $2::bigint ORDER BY audit_log.id LIMIT ${batch}`,
      [after, until],
    );
    for (const e of rows) {
      if (e.prev_hash !== prev) {
        broken = {
          id: e.id,
          reason:
            checked === 0
              ? 'The first entry does not start the chain: earlier entries were removed'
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
  if (!broken && head && (head.last_id !== (last?.id ?? '0') || head.hash !== prev)) {
    broken = {
      id: last?.id ?? null,
      reason:
        BigInt(head.last_id) > BigInt(last?.id ?? '0')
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
  };
}
