import type { ChainReport } from '../sentinel/audit-chain.js';
import { bold, CliError, dim, green, red, type Io } from './out.js';
import type { Target } from './target.js';

/**
 * `bauta audit verify`: recompute the audit log's hash chain on the server and report the first
 * entry that doesn't fit (docs/security.md#tamper-evident-audit-log). Needs audit:read remotely.
 * Returns the exit code: 0 when the chain is intact (and the anchor matches), 1 otherwise.
 */
export async function auditCommand(
  io: Io,
  t: Target,
  sub: string | undefined,
  o: { anchor?: string; json?: boolean },
): Promise<number> {
  if (sub !== 'verify') throw new CliError('Usage: bauta audit verify [--anchor <id>:<hash>] [--json]');
  let query = '';
  if (o.anchor) {
    const m = /^(\d{1,18}):([0-9a-f]{64})$/i.exec(o.anchor.trim());
    if (!m) throw new CliError('--anchor must be <entry id>:<sha-256 hash>, e.g. 1042:9c19…');
    query = `?anchor_id=${m[1]}&anchor_hash=${m[2].toLowerCase()}`;
  }
  const r = await t.request<ChainReport>('GET', `/sentinel/v1/audit-log/verify${query}`);
  if (o.json) {
    io.out(JSON.stringify(r, null, 2));
    return r.ok ? 0 : 1;
  }
  if (r.broken) {
    io.out(red(`The audit log chain is broken at entry ${r.broken.id ?? '(none)'}`));
    io.out(`  ${r.broken.reason}`);
    if (r.broken.expected) io.out(dim(`  expected ${r.broken.expected}`));
    if (r.broken.found !== undefined) io.out(dim(`  found    ${r.broken.found ?? '(empty)'}`));
    io.out(dim(`  ${r.checked} entries before it are intact.`));
  } else {
    io.out(green(`The audit log chain is intact: ${r.checked} entries checked.`));
  }
  if (r.anchor) {
    if (r.anchor.ok) io.out(green(`Anchor ${r.anchor.id} matches.`));
    else io.out(red(`Anchor ${r.anchor.id} does not match: ${r.anchor.reason}`));
  }
  if (r.last && !r.broken) {
    io.out(`${bold('Anchor')} (keep it elsewhere to prove this history later):`);
    io.out(`  ${r.last.id}:${r.last.hash}  ${dim(r.last.at)}`);
  }
  return r.ok ? 0 : 1;
}
