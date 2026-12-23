import { readFile, writeFile } from 'node:fs/promises';
import { verifyPack } from '../compliance/pack.js';
import type { PackRow } from '../compliance/evidence.js';
import { bold, CliError, dim, green, red, type Io } from './out.js';
import type { Target } from './target.js';

/**
 * `bauta evidence export` asks the server for a compliance evidence pack and saves it;
 * `bauta evidence verify` checks one offline (docs/compliance.md).
 */

const USAGE =
  'Usage: bauta evidence export [--from <date>] [--to <date>] [--out <file>] | bauta evidence verify <pack.tar.gz> [--fingerprint <hex>] [--json]';

export async function evidenceCommand(
  io: Io,
  target: () => Promise<Target>,
  sub: string | undefined,
  rest: string[],
  o: { from?: string; to?: string; out?: string; fingerprint?: string; json?: boolean },
): Promise<number> {
  if (sub === 'verify') {
    const file = rest[0];
    if (!file) throw new CliError(USAGE);
    let archive: Buffer;
    try {
      archive = await readFile(file);
    } catch (e) {
      throw new CliError(`Cannot read ${file}: ${(e as Error).message}`);
    }
    const r = await verifyPack(archive, { fingerprint: o.fingerprint });
    if (o.json) {
      io.out(JSON.stringify(r, null, 2));
      return r.ok ? 0 : 1;
    }
    if (r.ok) {
      io.out(green(`Evidence pack ${r.pack_id} is intact: ${r.files_checked} files match the signed manifest.`));
      io.out(`${bold('Signed by key')} ${r.key_id} ${dim(r.key_fingerprint ?? '')}`);
      if (!o.fingerprint)
        io.out(
          dim(
            'Compare this fingerprint with the one Studio shows (Settings → Compliance), or pass --fingerprint to check it.',
          ),
        );
    } else {
      io.out(red(`Evidence pack ${r.pack_id ?? file} failed verification:`));
      for (const p of r.problems) io.out(`  ${p}`);
    }
    return r.ok ? 0 : 1;
  }
  if (sub !== 'export') throw new CliError(USAGE);
  const t = await target();
  const pack = await t.request<PackRow>('POST', '/admin/v1/compliance/evidence', {
    ...(o.from && { from: o.from }),
    ...(o.to && { to: o.to }),
  });
  let res: Response;
  try {
    res = await fetch(`${t.url}/admin/v1/compliance/evidence/${pack.id}/download`, {
      headers: { apikey: t.key },
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    throw new CliError(`Cannot download the pack from ${t.url}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new CliError(`Downloading pack ${pack.id} failed (${res.status}): ${await res.text()}`);
  const archive = Buffer.from(await res.arrayBuffer());
  const out = o.out ?? `bauta-evidence-${pack.id}.tar.gz`;
  await writeFile(out, archive, { mode: 0o600 });
  const check = await verifyPack(archive, { fingerprint: pack.key_fingerprint });
  if (o.json) {
    io.out(JSON.stringify({ ...pack, file: out, verified: check.ok }, null, 2));
    return check.ok ? 0 : 1;
  }
  io.out(green(`Evidence pack ${pack.id} saved to ${out} (${archive.length} bytes).`));
  io.out(`  Period        ${pack.period_from} to ${pack.period_to}`);
  io.out(`  Signing key   ${pack.key_id} ${dim(pack.key_fingerprint)}`);
  io.out(`  Manifest      sha256 ${pack.manifest_sha256}`);
  if (!check.ok) {
    io.out(red('The downloaded pack does not verify:'));
    for (const p of check.problems) io.out(`  ${p}`);
    return 1;
  }
  io.out(dim(`Verified. Check it again any time with: bauta evidence verify ${out}`));
  return 0;
}
