import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { auditCommand } from '../../src/cli/audit.js';
import { verifyChain } from '../../src/sentinel/audit-chain.js';
import { verifyExport } from '../../src/sentinel/audit-proof.js';
import { freshServer, newIp } from './helpers.js';

/** Audit retention per stream, legal hold, signed archives and exports, saved filters, alerts (BEFORE-STRIPE P5). */

let s: Server;
let service: string;
let publicKey: string;
const archiveDir = mkdtempSync(path.join(tmpdir(), 'bauta-audit-archive-'));
const work = mkdtempSync(path.join(tmpdir(), 'bauta-audit-export-'));

before(async () => {
  s = await freshServer('bauta_test_audit_controls', { RETENTION_ARCHIVE_DIR: archiveDir });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const call = (method: string, url: string, key = service, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, remoteAddress: newIp(), headers: { apikey: key } });

const insert = (action: string, o: { at?: string; actor?: string; ip?: string; detail?: object } = {}) =>
  s.ctx.db.query(
    `INSERT INTO bauta.audit_log (at, actor, action, target, ip, detail) VALUES ($1, $2, $3, 't', $4, $5) RETURNING id::text`,
    [o.at ?? null, o.actor ?? 'tester', action, o.ip ?? null, o.detail ?? {}],
  );

const cli = async (opts: Parameters<typeof auditCommand>[3]) => {
  const out: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
  const target = {
    kind: 'remote' as const,
    url: 'http://bauta.test',
    key: service,
    request: async <T>(_m: string, p: string) => (await call('GET', p)).json() as T,
  };
  const code = await auditCommand(io, opts.export ? null : target, 'verify', opts);
  return { code, text: out.join('\n') };
};

/** Change the database the way someone with owner access could: around the triggers. */
async function tamper(sql: string) {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE bauta.audit_log DISABLE TRIGGER audit_log_immutable');
    await c.query(sql);
    await c.query('ALTER TABLE bauta.audit_log ENABLE TRIGGER audit_log_immutable');
    await c.query('COMMIT');
  } finally {
    await c.end();
  }
}

test('the oldest audit log entries are pruned through a signed archive, and the chain still verifies', async () => {
  // Old entries first, so they are the start of the chain (as they would be in a real log).
  // The auth trail is append-only too (0081): set-up clears it with its guard off.
  const clear = await s.ctx.db.pool.connect();
  try {
    await clear.query(`BEGIN`);
    await clear.query(`ALTER TABLE auth.audit_log_entries DISABLE TRIGGER audit_log_entries_guard`);
    await clear.query(`DELETE FROM auth.audit_log_entries`);
    await clear.query(`ALTER TABLE auth.audit_log_entries ENABLE TRIGGER audit_log_entries_guard`);
    await clear.query(`COMMIT`);
  } finally {
    clear.release();
  }
  const before = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.audit_log`)).rows[0].n;
  assert.equal(before, 0, 'a fresh installation starts with an empty audit log');
  for (let i = 0; i < 5; i++) await insert('old.action', { at: `2024-01-0${i + 1}T10:00:00.123456Z`, detail: { i } });
  for (let i = 0; i < 3; i++) await insert('new.action', { detail: { i, text: 'héllo ✓' } });

  publicKey = (await call('GET', '/sentinel/v1/audit-log/signing-key')).json().public_key;
  assert.match(publicKey, /^[A-Za-z0-9_-]{43}$/);

  // Nothing is pruned by default: the admin audit log is kept forever.
  let st = (await call('GET', '/admin/v1/retention')).json();
  const pol = (n: string) => st.policies.find((p: { name: string }) => p.name === n);
  assert.equal(pol('admin_audit').keep_days, null);
  assert.equal(pol('admin_audit').archive, true);
  assert.equal(pol('auth_audit').keep_days, 90);
  assert.equal(pol('opalava_decisions').keep_days, null);

  // It can't be pruned without an archive.
  const noArchive = await call('PUT', '/admin/v1/retention/policies/admin_audit', service, { archive: false });
  assert.equal(noArchive.statusCode, 400);
  assert.equal(
    (await call('PUT', '/admin/v1/retention/policies/admin_audit', service, { keep_days: -1 })).statusCode,
    400,
  );
  assert.equal((await call('PUT', '/admin/v1/retention/policies/nope', service, { keep_days: 3 })).statusCode, 404);
  const set = await call('PUT', '/admin/v1/retention/policies/admin_audit', service, { keep_days: 3650 * 2 });
  assert.equal(set.statusCode, 200, set.body);
  assert.equal(set.json().keep_days, 7300);
  assert.equal(set.json().source, 'studio');
  assert.equal(set.json().due_for_deletion, 0);
  await call('PUT', '/admin/v1/retention/policies/admin_audit', service, { keep_days: 365 });
  st = (await call('GET', '/admin/v1/retention')).json();
  assert.equal(pol('admin_audit').due_for_deletion, 5);

  // The application can't delete entries itself.
  await assert.rejects(s.ctx.db.query(`DELETE FROM bauta.audit_log`), /append-only/);

  const run = (await call('POST', '/admin/v1/retention/run')).json();
  assert.equal(run.error, null);
  assert.equal(run.deleted.admin_audit, 5);
  const left = (await s.ctx.db.query(`SELECT action FROM bauta.audit_log ORDER BY id`)).rows.map((r) => r.action);
  assert.ok(!left.includes('old.action'));
  assert.equal(left.filter((a) => a === 'new.action').length, 3);

  // The archive: a signed, contiguous range from the first entry ever written.
  const files = readdirSync(archiveDir).filter((f) => f.startsWith('admin_audit-'));
  assert.equal(files.length, 1);
  const body = readFileSync(path.join(archiveDir, files[0]));
  const check = verifyExport(body, { publicKey });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.equal(check.kind, 'archive');
  assert.equal(check.entries, 5);
  assert.equal(check.contiguous, true);
  assert.equal(check.first?.prev_hash, '0'.repeat(64));
  const lines = gunzipSync(body).toString().trim().split('\n');
  assert.equal(JSON.parse(lines[0]).at, '2024-01-01T10:00:00.123456Z');

  // The kept chain starts where the archive ends, and verify says so.
  const v = (await call('GET', '/sentinel/v1/audit-log/verify?archives=true')).json();
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.archived.archives, 1);
  assert.equal(v.archived.entries, 5);
  assert.equal(v.archived.through_id, check.last!.id);
  assert.equal(v.archive_files[0].ok, true);
  const out = await cli({ archives: true });
  assert.equal(out.code, 0, out.text);
  assert.match(out.text, /5 older entries are in 1 archive/);
  // The archive file checks out offline with the CLI too.
  const offline = await cli({ export: path.join(archiveDir, files[0]), publicKey });
  assert.equal(offline.code, 0, offline.text);
  assert.match(offline.text, /The archive verifies: 5 entries/);

  // Listed, and downloadable (which is audited, like an export).
  const archives = (await call('GET', '/admin/v1/retention/archives')).json();
  assert.equal(archives[0].stream, 'admin_audit');
  assert.equal(archives[0].entries, 5);
  const dl = await call('GET', `/admin/v1/retention/archives/${archives[0].id}/download`);
  assert.equal(dl.statusCode, 200);
  assert.ok(dl.rawPayload.equals(body));
  const logged = (await call('GET', '/sentinel/v1/audit-log?action=audit_log.archive_download')).json();
  assert.equal(logged.length, 1);
  assert.equal(logged[0].detail.first_id, check.first!.id);

  // Running again prunes nothing more: the newest entries are kept.
  assert.equal((await call('POST', '/admin/v1/retention/run')).json().deleted.admin_audit, undefined);
  assert.equal((await verifyChain(s.ctx.db)).ok, true);
});

test('a legal hold pauses every deletion from the audit streams', async () => {
  await s.ctx.db.query(
    `INSERT INTO auth.audit_log_entries (instance_id, id, payload, created_at, ip_address)
       VALUES ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), '{"action":"login"}', now() - interval '200 days', '')`,
  );
  // A recent one too: the auth trail's chain always keeps its newest entry (0081).
  await s.ctx.db.query(`INSERT INTO auth.audit_log_entries (payload) VALUES ('{"action":"token_refreshed"}')`);
  await s.ctx.db.query(
    `INSERT INTO sentinel.events (at, ip, kind, rule_id, severity, path) VALUES (now() - interval '400 days', '203.0.113.9', 'waf_block', 'x', 4, '/old')`,
  );
  await call('PUT', '/admin/v1/retention/policies/auth_audit', service, { keep_days: 30, archive: true });

  assert.equal((await call('PUT', '/admin/v1/retention/legal-hold', service, { active: true })).statusCode, 400);
  const placed = await call('PUT', '/admin/v1/retention/legal-hold', service, {
    active: true,
    reason: 'Matter 2026-17: preserve all records',
  });
  assert.equal(placed.statusCode, 200, placed.body);
  assert.equal(placed.json().active, true);

  const run = (await call('POST', '/admin/v1/retention/run')).json();
  assert.equal(run.held, true);
  assert.deepEqual(run.deleted, { webhook_deliveries: 0 });
  const n = async (sql: string) => (await s.ctx.db.query(sql)).rows[0].n;
  assert.equal(await n(`SELECT count(*)::int AS n FROM auth.audit_log_entries`), 2);
  assert.equal(await n(`SELECT count(*)::int AS n FROM sentinel.events WHERE path = '/old'`), 1);
  const st = (await call('GET', '/admin/v1/retention')).json();
  assert.equal(st.legal_hold.active, true);
  assert.ok(
    st.policies.filter((p: { audit_stream: boolean }) => p.audit_stream).every((p: { held: boolean }) => p.held),
  );
  // Even retention's own delete is refused by the database while the hold is on.
  const c = await s.ctx.db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL bauta.audit_prune = 'archived'`);
    await assert.rejects(c.query(`DELETE FROM bauta.audit_log WHERE id < 0`), /legal hold/);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  const placedLog = (await call('GET', '/sentinel/v1/audit-log?action=retention.legal_hold.place')).json();
  assert.equal(placedLog[0].detail.reason, 'Matter 2026-17: preserve all records');

  // Released: the next run deletes (and archives the auth entry, as chosen).
  await call('PUT', '/admin/v1/retention/legal-hold', service, { active: false });
  const after = (await call('POST', '/admin/v1/retention/run')).json();
  assert.equal(after.held, false);
  assert.equal(after.deleted.auth_audit, 1);
  assert.equal(await n(`SELECT count(*)::int AS n FROM auth.audit_log_entries`), 1);
  assert.ok(readdirSync(archiveDir).some((f) => f.startsWith('auth_audit-')));
});

test('search by address and outcome; saved filters', async () => {
  await insert('member.role.grant', { ip: '203.0.113.7', actor: 'member:ada@example.com' });
  await insert('sql.error', { ip: '198.51.100.4' });
  await insert('thing.update', { ip: '198.51.100.5', detail: { error: 'boom' } });
  const get = async (q: string) => (await call('GET', `/sentinel/v1/audit-log?${q}`)).json();
  assert.deepEqual(
    (await get('ip=203.0.113.0/24')).map((e: { action: string }) => e.action),
    ['member.role.grant'],
  );
  assert.equal((await get('ip=198.51.100.4')).length, 1);
  assert.equal((await call('GET', '/sentinel/v1/audit-log?ip=nope')).statusCode, 400);
  const failed = (await get('outcome=failure')).map((e: { action: string }) => e.action);
  assert.ok(failed.includes('sql.error') && failed.includes('thing.update') && !failed.includes('member.role.grant'));
  assert.equal((await get('outcome=success&action=sql.error')).length, 0);
  assert.equal((await get('action=sql.error'))[0].outcome, 'failure');

  const saved = await call('POST', '/sentinel/v1/audit-log/filters', service, {
    name: 'Failures from the office',
    filters: { outcome: 'failure', ip: '198.51.100.0/24' },
  });
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal(
    (await call('POST', '/sentinel/v1/audit-log/filters', service, { name: 'Failures from the office', filters: {} }))
      .statusCode,
    409,
  );
  assert.equal(
    (await call('POST', '/sentinel/v1/audit-log/filters', service, { name: 'x', filters: { sql: '1' } })).statusCode,
    400,
  );
  assert.equal(
    (await call('POST', '/sentinel/v1/audit-log/filters', service, { name: 'y', filters: { ip: 'bad' } })).statusCode,
    400,
  );
  const list = (await call('GET', '/sentinel/v1/audit-log/filters')).json();
  assert.equal(list.length, 1);
  const q = new URLSearchParams(list[0].filters).toString();
  assert.equal((await get(q)).length, 2);
  assert.equal((await call('DELETE', `/sentinel/v1/audit-log/filters/${list[0].id}`)).statusCode, 204);
  assert.equal((await call('GET', '/sentinel/v1/audit-log/filters')).json().length, 0);
});

test('exports carry a signed proof that verifies offline; an edited export does not', async () => {
  const nd = await call('GET', '/sentinel/v1/audit-log/export?format=json');
  assert.equal(nd.statusCode, 200);
  const ndFile = path.join(work, 'all.jsonl');
  writeFileSync(ndFile, nd.body);
  const all = verifyExport(nd.body, { publicKey });
  assert.equal(all.ok, true, JSON.stringify(all.problems));
  assert.equal(all.contiguous, true, 'the whole kept log is one contiguous range');
  assert.equal(all.kind, 'export');
  assert.equal(all.first?.prev_hash, (await call('GET', '/admin/v1/retention')).json().chain_base.hash);
  let r = await cli({ export: ndFile, publicKey });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /contiguous/);
  // Unpinned: still checked, with a note to pin the key.
  r = await cli({ export: ndFile });
  assert.equal(r.code, 0);
  assert.match(r.text, /Pass --public-key/);
  // Another key: refused.
  r = await cli({ export: ndFile, publicKey: 'A'.repeat(43) });
  assert.equal(r.code, 1);
  // An anchor kept from earlier.
  r = await cli({ export: ndFile, anchor: `${all.last!.id}:${all.last!.hash}` });
  assert.equal(r.code, 0, r.text);

  // CSV and filtered exports.
  const csv = (await call('GET', '/sentinel/v1/audit-log/export?format=csv')).body;
  const csvCheck = verifyExport(csv, { publicKey });
  assert.equal(csvCheck.ok, true, JSON.stringify(csvCheck.problems));
  assert.equal(csvCheck.entries, all.entries + 1, 'the first export is in the log now');
  const filtered = verifyExport((await call('GET', '/sentinel/v1/audit-log/export?format=csv&outcome=failure')).body, {
    publicKey,
  });
  assert.equal(filtered.ok, true, JSON.stringify(filtered.problems));
  assert.equal(filtered.contiguous, false);
  assert.deepEqual(filtered.filters, { outcome: 'failure' });

  // Tampering, every way.
  const lines = nd.body.trim().split('\n');
  const bad = (text: string, why: RegExp) => {
    const c = verifyExport(text, { publicKey });
    assert.equal(c.ok, false);
    assert.match(c.problems.map((p) => p.reason).join('\n'), why);
  };
  const edit = (i: number, f: (o: Record<string, unknown>) => void) => {
    const copy = [...lines];
    const o = JSON.parse(copy[i]);
    f(o);
    copy[i] = JSON.stringify(o);
    return copy.join('\n') + '\n';
  };
  bad(
    edit(1, (o) => (o.actor = 'someone-else')),
    /hash does not match/,
  );
  bad(
    edit(1, (o) => (o.detail = { forged: true })),
    /detail does not match/,
  );
  bad([...lines.slice(0, 1), ...lines.slice(2)].join('\n'), /not the ones the proof covers/);
  bad(lines.slice(0, -1).join('\n'), /no proof/);
  bad(
    edit(lines.length - 1, (o) => ((o.bauta_audit_proof as { entries: number }).entries = 1)),
    /Signature|proof is for/,
  );
  const csvEdited = csv.replace('member:ada@example.com', 'member:eve@example.com');
  assert.notEqual(csvEdited, csv);
  bad(csvEdited, /hash does not match/);
  const editedFile = path.join(work, 'edited.jsonl');
  writeFileSync(
    editedFile,
    edit(1, (o) => (o.target = 'x')),
  );
  r = await cli({ export: editedFile, publicKey });
  assert.equal(r.code, 1);
  assert.match(r.text, /does not verify/);

  // Every export is audited with the range it covered.
  const exp = (await call('GET', '/sentinel/v1/audit-log?action=audit_log.export&limit=10')).json();
  assert.ok(exp.length >= 3);
  const first = exp[exp.length - 1].detail;
  assert.equal(first.first_id, all.first!.id);
  assert.equal(first.last_id, all.last!.id);
  assert.equal(first.format, 'ndjson');
  // proof=false gives plain entries.
  const plain = (await call('GET', '/sentinel/v1/audit-log/export?format=json&proof=false&action=sql.error')).body;
  assert.equal(JSON.parse(plain.trim()).action, 'sql.error');
});

test('an alert rule on audit actions notifies the alert channels', async () => {
  const channel = await call('POST', '/admin/v1/alerts/channels', service, {
    name: 'security mail',
    kind: 'email',
    target: 'security@example.com',
  });
  assert.equal(channel.statusCode, 200, channel.body);
  const rule = await call('POST', '/admin/v1/alerts/rules', service, {
    name: 'Mass user deletion',
    kind: 'audit_actions',
    params: { action: 'user.delete' },
    threshold: 2,
    window_min: 10,
    severity: 'critical',
    channels: [channel.json().id],
  });
  assert.equal(rule.statusCode, 200, rule.body);
  await call('POST', '/admin/v1/alerts/rules', service, {
    name: 'Any role grant',
    kind: 'audit_actions',
    params: { action: 'member.role.*' },
    threshold: 0,
    window_min: 60,
    channels: [channel.json().id],
  });
  for (let i = 0; i < 2; i++) await insert('user.delete');
  let ev = (await call('POST', '/admin/v1/alerts/evaluate')).json();
  assert.deepEqual(ev.opened.length, 1, JSON.stringify(ev)); // the role grant from the search test
  await insert('user.delete');
  ev = (await call('POST', '/admin/v1/alerts/evaluate')).json();
  assert.equal(ev.opened.length, 1, JSON.stringify(ev));
  const mails = s.ctx.auth.mailer.outbox.filter((m) => m.to === 'security@example.com');
  assert.ok(mails.some((m) => /CRITICAL: Mass user deletion/.test(m.subject)));
  assert.ok(mails.some((m) => /Any role grant/.test(m.subject)));
});

test('only roles with audit:export can export or download archives; reading needs audit:read', async () => {
  const tok = async (role: string) => {
    const r = await call('POST', '/admin/v1/tokens', service, { name: `t-${role}`, role });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().token as string;
  };
  const dev = await tok('developer');
  const sec = await tok('security');
  const billing = await tok('billing');
  assert.equal((await call('GET', '/sentinel/v1/audit-log?limit=1', dev)).statusCode, 200);
  assert.equal((await call('GET', '/sentinel/v1/audit-log/export', dev)).statusCode, 403);
  const archive = (await call('GET', '/admin/v1/retention/archives')).json()[0];
  assert.equal((await call('GET', `/admin/v1/retention/archives/${archive.id}/download`, dev)).statusCode, 403);
  assert.equal((await call('GET', '/sentinel/v1/audit-log/export', sec)).statusCode, 200);
  assert.equal((await call('GET', `/admin/v1/retention/archives/${archive.id}/download`, sec)).statusCode, 200);
  assert.equal((await call('GET', '/sentinel/v1/audit-log?limit=1', billing)).statusCode, 403);
  // Changing retention or the hold is a security change.
  assert.equal(
    (await call('PUT', '/admin/v1/retention/legal-hold', dev, { active: true, reason: 'x' })).statusCode,
    403,
  );
  assert.equal((await call('PUT', '/admin/v1/retention/policies/admin_audit', dev, { keep_days: 1 })).statusCode, 403);
  // Alerts on the audit log need audit:read as well as alerts:write.
  const ops = (
    await call('POST', '/admin/v1/tokens', service, { name: 'ops', scopes: ['alerts:write', 'metrics:read'] })
  ).json().token;
  const r = await call('POST', '/admin/v1/alerts/rules', ops, {
    name: 'x',
    kind: 'audit_actions',
    params: { action: 'x' },
    threshold: 0,
    window_min: 5,
  });
  assert.equal(r.statusCode, 403, r.body);
  const anon = await s.ctx.jwt.anonKey;
  assert.ok([401, 403].includes((await call('GET', '/sentinel/v1/audit-log/export', anon)).statusCode));
});

test('verification catches a missing archive, an edited archive and entries removed after the archive', async () => {
  const file = path.join(
    archiveDir,
    readdirSync(archiveDir).find((f) => f.startsWith('admin_audit-'))!,
  );
  // An archive file changed on disk.
  const original = readFileSync(file);
  writeFileSync(file, Buffer.concat([original, Buffer.from('x')]));
  let v = (await call('GET', '/sentinel/v1/audit-log/verify?archives=true')).json();
  assert.equal(v.ok, false);
  assert.match(v.archive_files[0].reason, /changed after it was written/);
  writeFileSync(file, original);
  // The first kept entry removed around the triggers.
  await tamper(`DELETE FROM bauta.audit_log WHERE id = (SELECT min(id) FROM bauta.audit_log)`);
  v = (await call('GET', '/sentinel/v1/audit-log/verify')).json();
  assert.equal(v.ok, false);
  assert.match(v.broken.reason, /does not follow the newest archived entry/);
  // The archive record removed: the chain head still says entries were archived.
  await tamper(`DELETE FROM bauta.audit_archives WHERE stream = 'admin_audit'`);
  const r = await verifyChain(s.ctx.db);
  assert.equal(r.ok, false);
  assert.match(r.broken!.reason, /no archive holds them/);
});
