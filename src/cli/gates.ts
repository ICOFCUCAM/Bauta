import type { Gate, GatesDocument, GateStatus } from '../ops/gates.js';
import { bold, dim, green, red, yellow, type Io } from './out.js';
import { apiRequest, type Target } from './target.js';

/**
 * `bauta gates`: the deployment security gates (GET /admin/v1/gates), for people and for
 * deployment tools (--json). With an https:// target, the public certificate is also checked from
 * this machine, which sees it as the internet does. Exit code 1 when a gate fails (with --strict:
 * when any gate is not pass).
 */
export async function gatesCommand(
  io: Io,
  t: Target,
  o: { json?: boolean; accept?: string[]; strict?: boolean },
): Promise<number> {
  const accept = (o.accept ?? [])
    .flatMap((a) => a.split(','))
    .map((a) => a.trim())
    .filter(Boolean);
  const doc = await t.request<GatesDocument>(
    'GET',
    `/admin/v1/gates${accept.length ? `?accept=${encodeURIComponent(accept.join(','))}` : ''}`,
  );
  if (t.url.startsWith('https://')) {
    const tls = doc.gates.find((g) => g.id === 'tls');
    if (tls && !tls.accepted) {
      const { checkTls } = await import('../ops/gates.js');
      const here = await checkTls(t.url);
      tls.evidence.unshift(...here.evidence.map((e) => `From this machine: ${e}`));
      // The outside view decides; the server's own view only adds a failure or a warning.
      tls.status = worst(here.status, tls.status === 'unknown' ? 'pass' : tls.status);
      if (tls.status === 'pass') tls.fix = null;
      recount(doc);
    }
  }
  if (o.json) io.out(JSON.stringify(doc, null, 2));
  else print(io, doc, t.url);
  return doc.result === 'fail' || (o.strict && doc.result !== 'pass') ? 1 : 0;
}

const ORDER: GateStatus[] = ['fail', 'warn', 'unknown', 'pass'];
const worst = (a: GateStatus, b: GateStatus) => (ORDER.indexOf(a) <= ORDER.indexOf(b) ? a : b);

function recount(doc: GatesDocument) {
  doc.summary = { pass: 0, fail: 0, warn: 0, unknown: 0 };
  for (const g of doc.gates) doc.summary[g.status]++;
  const s = doc.summary;
  doc.result = s.fail ? 'fail' : s.warn ? 'warn' : s.unknown ? 'unknown' : 'pass';
}

const MARK: Record<GateStatus, string> = {
  pass: green('✓'),
  fail: red('✗'),
  warn: yellow('!'),
  unknown: dim('?'),
};

function print(io: Io, doc: GatesDocument, url: string) {
  io.out(dim(`Bauta ${doc.bauta_version} at ${url} (${doc.environment}), gates schema ${doc.schema_version}`));
  for (const g of doc.gates as Gate[]) {
    io.out(`  ${MARK[g.status]} ${g.title} ${dim(`[${g.id}]`)}${g.accepted ? dim(' (accepted)') : ''}`);
    for (const e of g.evidence) io.out(dim(`      ${e}`));
    if (g.fix) io.out(`      Fix: ${g.fix}`);
  }
  const s = doc.summary;
  const verdict =
    doc.result === 'pass' ? green('ready') : doc.result === 'fail' ? red('not ready') : yellow(doc.result);
  io.out(`\n${bold(verdict)}: ${s.pass} passed, ${s.fail} failed, ${s.warn} warnings, ${s.unknown} unknown`);
}

/** BAUTA_URL and BAUTA_TOKEN alone, without a project folder: how a deployment tool runs `bauta gates --remote`. */
export function envTarget(): Target | undefined {
  const url = process.env.BAUTA_URL?.replace(/\/+$/, '');
  const key = process.env.BAUTA_TOKEN;
  if (!url || !key) return undefined;
  return { kind: 'remote', url, key, request: (method, path, body) => apiRequest(url, key, method, path, body) };
}
