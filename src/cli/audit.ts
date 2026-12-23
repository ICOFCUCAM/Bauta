import { readFile } from 'node:fs/promises';
import type { ChainReport } from '../sentinel/audit-chain.js';
import { verifyExport } from '../sentinel/audit-proof.js';
import { bold, CliError, dim, green, red, yellow, type Io } from './out.js';
import type { Target } from './target.js';

const USAGE =
  'Usage: bauta audit verify [--anchor <id>:<hash>] [--archives] [--json]\n' +
  '       bauta audit verify --export <file> [--public-key <key>] [--anchor <id>:<hash>] [--json]';

function parseAnchor(a: string): { id: string; hash: string } {
  const m = /^(\d{1,18}):([0-9a-f]{64})$/i.exec(a.trim());
  if (!m) throw new CliError('--anchor must be <entry id>:<sha-256 hash>, e.g. 1042:9c19…');
  return { id: String(BigInt(m[1])), hash: m[2].toLowerCase() };
}

/**
 * `bauta audit verify`: recompute the audit log's hash chain on the server and report the first
 * entry that doesn't fit (docs/security.md#tamper-evident-audit-log). Needs audit:read remotely.
 * With --export, check an exported file or an archive offline instead: every entry's hash, the
 * links in a contiguous range, the proof and its signature (docs/security.md#verifying-an-export).
 * Returns the exit code: 0 when everything checks out, 1 otherwise.
 */
export async function auditCommand(
  io: Io,
  t: Target | null,
  sub: string | undefined,
  o: { anchor?: string; json?: boolean; export?: string; publicKey?: string; archives?: boolean },
): Promise<number> {
  if (sub !== 'verify') throw new CliError(USAGE);
  const anchor = o.anchor ? parseAnchor(o.anchor) : undefined;
  if (o.export) return verifyFile(io, o.export, { anchor, publicKey: o.publicKey, json: o.json });
  if (!t) throw new CliError(USAGE);
  const params = new URLSearchParams();
  if (anchor) {
    params.set('anchor_id', anchor.id);
    params.set('anchor_hash', anchor.hash);
  }
  if (o.archives) params.set('archives', 'true');
  const query = params.size ? `?${params}` : '';
  const r = await t.request<
    ChainReport & { archive_files?: { id: string; file: string; ok: boolean; reason?: string }[] }
  >('GET', `/sentinel/v1/audit-log/verify${query}`);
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
  if (r.archived?.ok)
    io.out(
      green(
        `${r.archived.entries} older entries are in ${r.archived.archives} archive(s), linked up to entry ${r.archived.through_id}.`,
      ),
    );
  for (const f of r.archive_files ?? [])
    io.out(f.ok ? green(`Archive ${f.id} (${f.file}) verifies.`) : red(`Archive ${f.id} (${f.file}): ${f.reason}`));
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

async function verifyFile(
  io: Io,
  file: string,
  o: { anchor?: { id: string; hash: string }; publicKey?: string; json?: boolean },
): Promise<number> {
  let body: Buffer;
  try {
    body = await readFile(file);
  } catch (e) {
    throw new CliError(`Can't read ${file}: ${(e as Error).message}`);
  }
  const r = verifyExport(body, { anchor: o.anchor, publicKey: o.publicKey?.trim() });
  if (o.json) {
    io.out(JSON.stringify(r, null, 2));
    return r.ok ? 0 : 1;
  }
  const what = r.kind === 'archive' ? 'archive' : 'export';
  if (r.ok) {
    io.out(
      green(
        `The ${what} verifies: ${r.entries} entries${r.first && r.last ? `, ${r.first.id} to ${r.last.id}` : ''}${
          r.contiguous ? ', contiguous (nothing in the range is left out)' : ', a filtered selection'
        }.`,
      ),
    );
  } else {
    io.out(red(`The ${what} does not verify (${r.problems.length} problem${r.problems.length === 1 ? '' : 's'}):`));
    for (const p of r.problems.slice(0, 20)) io.out(`  ${p.id ? `entry ${p.id}: ` : ''}${p.reason}`);
    if (r.problems.length > 20) io.out(dim(`  … and ${r.problems.length - 20} more`));
  }
  if (r.first) io.out(dim(`  first ${r.first.id}  prev_hash ${r.first.prev_hash}`));
  if (r.last) io.out(dim(`  last  ${r.last.id}  hash      ${r.last.hash}`));
  if (r.signature.ok && !r.signature.pinned)
    io.out(
      yellow(
        `Signed by ${r.signature.key_id}, the key named in the file. Pass --public-key with the key from ` +
          'GET /sentinel/v1/audit-log/signing-key (kept elsewhere) to prove who signed it.',
      ),
    );
  else if (r.signature.ok) io.out(green(`Signed by the pinned key ${r.signature.key_id}.`));
  if (r.anchor?.ok) io.out(green(`Anchor ${r.anchor.id} matches.`));
  return r.ok ? 0 : 1;
}
