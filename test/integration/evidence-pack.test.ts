import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { tarStream } from '../../src/backup/tar.js';
import { main } from '../../src/cli/index.js';
import { FORBIDDEN, scanFiles, type PackRow } from '../../src/compliance/evidence.js';
import { MAPPINGS } from '../../src/compliance/mapping.js';
import { keyFingerprint, readPack, sha256, verifyPack, type Manifest } from '../../src/compliance/pack.js';
import { configuredSecrets, GATE_IDS } from '../../src/ops/gates.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Compliance evidence packs (docs/compliance.md): generate one, verify it offline, show that
 * tampering fails, that no secret, personal data or row data gets in, and who may make one.
 */
let s: Server;
let service: string;
let dir: string;
const PASSWORD = 'Evidence-Pack-Passphrase-77';
const OWNER_EMAIL = 'owner.person@evidence-example.com';
const USER_EMAIL = 'app.user@evidence-example.com';
const ROW_MARKER = 'ROW-MARKER-the-quick-brown-fox-2b9c';
const secretsSeen: string[] = [];

const call = (method: string, url: string, key?: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: key ? { apikey: key } : {}, remoteAddress: newIp() });
const json = (r: { body: string }) => JSON.parse(r.body);

async function join(email: string, role: string) {
  const inv = await call('POST', '/admin/v1/members', service, { email, role });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = new URL(json(inv).invite_url).hash.split('token=')[1];
  const acc = await call('POST', '/admin/v1/invites/accept', undefined, {
    token,
    name: 'Person Name',
    password: PASSWORD,
  });
  assert.equal(acc.statusCode, 200, acc.body);
  const r = await call('POST', '/admin/v1/session', undefined, { email, password: PASSWORD });
  assert.equal(r.statusCode, 200, r.body);
  return { id: json(inv).id as string, session: json(r).access_token as string };
}

before(async () => {
  await rm('/tmp/bauta-test-backups-bauta_test_evidence_pack', { recursive: true, force: true });
  s = await freshServer('bauta_test_evidence_pack');
  service = await s.ctx.jwt.serviceKey;
  dir = await mkdtemp(path.join(tmpdir(), 'bauta-evidence-'));
  assert.equal(
    (await call('PATCH', '/admin/v1/settings', service, { values: { ADMIN_REQUIRE_MFA: false } })).statusCode,
    200,
  );
  // Things that must never end up in a pack: people, secrets and rows.
  await s.ctx.db.query(`
    CREATE TABLE public.ev_notes (id serial PRIMARY KEY, body text NOT NULL);
    ALTER TABLE public.ev_notes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY ev_read ON public.ev_notes FOR SELECT USING (true);
    GRANT SELECT ON public.ev_notes TO anon;
    INSERT INTO public.ev_notes (body) VALUES ('${ROW_MARKER}');
    CREATE TABLE public.ev_open (id int, secret_note text);
    GRANT SELECT ON public.ev_open TO anon;
    INSERT INTO public.ev_open VALUES (1, '${ROW_MARKER}');
  `);
  const signup = await call('POST', '/auth/v1/signup', await s.ctx.jwt.anonKey, {
    email: USER_EMAIL,
    password: PASSWORD,
  });
  assert.ok(signup.statusCode < 300, signup.body);
  const tok = await call('POST', '/admin/v1/tokens', service, { name: 'deploy-bot', scopes: ['project:read'] });
  assert.equal(tok.statusCode, 201, tok.body);
  secretsSeen.push(json(tok).token);
  const key = await call('POST', '/admin/v1/api-keys', service, { kind: 'secret', name: 'backend' });
  assert.equal(key.statusCode, 201, key.body);
  secretsSeen.push(json(key).secret);
  secretsSeen.push(service, await s.ctx.jwt.anonKey, PASSWORD);
  await s.ctx.db.query(`INSERT INTO bauta.logs (service, event, message, data) VALUES ('api', 'http', 'debug', $1)`, [
    JSON.stringify({ authorization: `Bearer ${service}` }),
  ]);
  await s.ctx.auditor.runAndRecord();
});

after(async () => {
  await s?.close();
  await rm(dir, { recursive: true, force: true });
  await rm('/tmp/bauta-test-backups-bauta_test_evidence_pack', { recursive: true, force: true });
});

let pack: PackRow;
let archive: Buffer;
let owner: { id: string; session: string };

test('an owner generates a pack; it lists, downloads and verifies offline', async () => {
  owner = await join(OWNER_EMAIL, 'owner');
  const b = await s.backups.create('manual');
  assert.equal(b.verification?.status, 'passed', JSON.stringify(b.verification));
  await call('PATCH', '/admin/v1/settings', owner.session, { values: { ADMIN_SESSION_IDLE_MINUTES: 45 } });
  const from = new Date(Date.now() - 86_400_000).toISOString();
  const r = await call('POST', '/admin/v1/compliance/evidence', owner.session, { from });
  assert.equal(r.statusCode, 201, r.body);
  pack = json(r);
  assert.match(pack.id, /^ev_\d{8}T\d{6}Z_[0-9a-f]{6}$/);
  assert.equal(pack.period_from, from);
  assert.equal(pack.created_by, `member:${owner.id}`, 'the e-mail address became the member id');
  assert.match(pack.key_fingerprint, /^[0-9a-f]{64}$/);

  const list = json(await call('GET', '/admin/v1/compliance/evidence', owner.session));
  assert.equal(list.signing_key.fingerprint, pack.key_fingerprint);
  assert.equal(list.packs[0].id, pack.id);
  assert.equal(list.packs[0].available, true);

  const dl = await call('GET', `/admin/v1/compliance/evidence/${pack.id}/download`, owner.session);
  assert.equal(dl.statusCode, 200);
  assert.equal(dl.headers['content-type'], 'application/gzip');
  archive = dl.rawPayload;
  assert.equal(sha256(archive), pack.archive_sha256);

  const v = await verifyPack(archive, { fingerprint: pack.key_fingerprint.slice(0, 32) });
  assert.deepEqual(v.problems, []);
  assert.equal(v.ok, true);
  assert.equal(v.pack_id, pack.id);

  // Audited, with the manifest's hash: the audit chain vouches for the pack.
  const a = await s.ctx.db.query(
    `SELECT actor, detail FROM bauta.audit_log WHERE action = 'compliance.evidence.export' AND target = $1`,
    [pack.id],
  );
  assert.equal(a.rows[0].detail.manifest_sha256, pack.manifest_sha256);
  const dla = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM bauta.audit_log WHERE action = 'compliance.evidence.download' AND target = $1`,
    [pack.id],
  );
  assert.equal(dla.rows[0].n, 1);
});

test('the pack holds facts from every source, mapped to controls without claiming compliance', async () => {
  const { dir: top, files } = await readPack(archive);
  assert.equal(top, pack.id);
  const read = (n: string) => JSON.parse(files.get(n)!.toString('utf8'));
  for (const m of MAPPINGS) assert.ok(files.has(m.file), `${m.file} is in the pack`);
  for (const n of ['pack.json', 'mapping.json', 'manifest.json', 'manifest.sig', 'public-key.pem', 'SHA256SUMS'])
    assert.ok(files.has(n), n);

  const gates = read('posture/gates.json').gates;
  assert.deepEqual(
    gates.gates.map((g: { id: string }) => g.id),
    [...GATE_IDS],
  );
  assert.ok(
    gates.gates.some((g: { status: string }) => g.status === 'fail'),
    'failing gates are reported as such',
  );
  assert.equal(read('posture/audit.json').runs_in_period.length >= 1, true);

  const chain = read('audit-log/chain.json');
  assert.equal(chain.verification.ok, true);
  assert.equal(chain.head.hash.length, 64);

  const members = read('access/members.json');
  assert.deepEqual(members.by_role, { owner: 1 });
  assert.equal(members.members[0].id, owner.id);
  assert.equal(members.members[0].email, undefined);
  const tokens = read('access/tokens.json').tokens;
  assert.ok(tokens.some((t: { name: string; state: string }) => t.name === 'deploy-bot' && t.state === 'active'));
  const keys = read('access/api-keys.json');
  assert.ok(keys.api_keys.some((k: { name: string; kind: string }) => k.name === 'backend' && k.kind === 'secret'));
  const authn = read('access/authentication.json');
  assert.deepEqual(authn.studio_members.ADMIN_REQUIRE_MFA, {
    label: authn.studio_members.ADMIN_REQUIRE_MFA.label,
    value: false,
    source: 'studio',
  });
  assert.equal(authn.studio_members.ADMIN_SESSION_IDLE_MINUTES.value, 45);

  const rls = read('data-protection/rls.json');
  assert.ok(rls.tables_without_rls.includes('public.ev_open'));
  assert.ok(!rls.tables_without_rls.includes('public.ev_notes'));
  assert.deepEqual(rls.tables_without_rls_reachable_by_api_roles, ['public.ev_open']);
  const notes = rls.relations.find((r: { name: string }) => r.name === 'ev_notes');
  assert.equal(notes.rls_enabled, true);
  assert.equal(notes.policies, 1);

  const enc = read('data-protection/encryption.json');
  assert.equal(enc.in_transit.public_url_is_https, false);
  assert.equal(enc.at_rest.vault.key_source, 'derived from the JWT secret');
  const bk = read('data-protection/backups.json');
  assert.equal(bk.configuration.schedule, null);
  assert.equal(bk.last_backup.state, 'completed');
  assert.equal(bk.last_passed_restore_test.verification.status, 'passed');
  assert.equal(bk.in_period.restore_tests_passed, 1);
  assert.equal(bk.point_in_time_recovery.enabled, false);

  const sentinel = read('sentinel/sentinel.json');
  assert.match(sentinel.rules.core_rule_set_version, /^core-/);
  assert.ok(sentinel.rules.loaded > 0);
  assert.equal(typeof sentinel.events_by_kind, 'object');

  const migrations = read('changes/migrations.json').migrations;
  assert.ok(migrations.some((m: { name: string }) => m.name.startsWith('0064_')));
  assert.equal(read('changes/versions.json').bauta_version.length > 0, true);
  const changes = read('changes/settings-changes.json').changes.entries;
  const upd = changes.find((c: { action: string; setting_keys?: string[] }) =>
    c.setting_keys?.includes('ADMIN_SESSION_IDLE_MINUTES'),
  );
  assert.ok(upd, 'the settings change is in the history');
  assert.equal(upd.actor, `member:${owner.id}`);
  assert.match(upd.chain_hash, /^[0-9a-f]{64}$/);

  const sbom = read('supply-chain/sbom.cdx.json');
  assert.equal(sbom.bomFormat, 'CycloneDX');
  assert.equal(sbom.specVersion, '1.5');
  const fastify = sbom.components.find((c: { name: string }) => c.name === 'fastify');
  assert.ok(fastify?.purl.startsWith('pkg:npm/fastify@'));
  assert.ok(
    !sbom.components.some((c: { name: string }) => c.name === 'typescript'),
    'development-only packages are left out',
  );
  assert.ok(sbom.dependencies.find((d: { ref: string }) => d.ref.startsWith('pkg:npm/bauta@')).dependsOn.length > 3);

  const mapping = read('mapping.json');
  assert.match(mapping.version, /^bauta-evidence-controls\//);
  const all = [...files.values()].map((b) => b.toString('utf8')).join('\n');
  assert.doesNotMatch(all, /compliant with|certif(y|ies) that/i);
  assert.match(read('pack.json').statement, /not a statement of compliance/);
});

test('no secrets, personal data or row data are in the pack', async () => {
  const { files } = await readPack(archive);
  const list = [...files].filter(([n]) => n !== 'manifest.sig').map(([name, data]) => ({ name, data }));
  assert.deepEqual(scanFiles(list, configuredSecrets(s.ctx.cfg)), []);
  const text = list.map((f) => f.data.toString('utf8')).join('\n');
  for (const p of FORBIDDEN) assert.doesNotMatch(text, p.re, p.name);
  for (const v of [...secretsSeen, OWNER_EMAIL, USER_EMAIL, ROW_MARKER, 'Person Name', s.ctx.cfg.jwtSecret])
    assert.ok(!text.includes(v), `the pack does not contain ${v.slice(0, 12)}…`);
  assert.doesNotMatch(text, /eyJ[A-Za-z0-9_-]{8,}\./, 'no JWT');
  assert.doesNotMatch(text, /stp_pat_[A-Za-z0-9_-]{8,}/, 'no access token');
  assert.doesNotMatch(text, /bauta_secret_[A-Za-z0-9_-]{8,}/, 'no secret key');
  assert.doesNotMatch(text, /\$argon2|\$2[aby]\$|scrypt\$/, 'no password hashes');

  // A value that would leak is refused, not shipped: the scan runs before the pack is signed.
  assert.deepEqual(
    scanFiles([{ name: 'x.json', data: Buffer.from(`{"note": "${USER_EMAIL}"}`) }], []).map((h) => h.kind),
    ['email'],
  );
});

/** Rebuild an archive with `change` applied to its files. */
async function rebuild(change: (files: Map<string, Buffer>) => void) {
  const { dir: top, files } = await readPack(archive);
  change(files);
  const chunks: Buffer[] = [];
  for await (const c of tarStream(
    (async function* () {
      for (const [name, data] of files) yield { name: `${top}/${name}`, size: data.length, body: async () => data };
    })(),
  ))
    chunks.push(c as Buffer);
  return gzipSync(Buffer.concat(chunks));
}

test('tampering fails verification: a changed, added or removed file, a re-signed or edited manifest', async () => {
  const changed = await rebuild((f) => f.set('posture/gates.json', Buffer.from('{"gates":"all pass"}\n')));
  const r1 = await verifyPack(changed);
  assert.equal(r1.ok, false);
  assert.deepEqual(r1.problems, ['posture/gates.json was changed']);

  const added = await rebuild((f) => f.set('extra.json', Buffer.from('{}')));
  assert.match((await verifyPack(added)).problems.join(' '), /extra\.json is not listed/);

  const removed = await rebuild((f) => f.delete('access/members.json'));
  assert.match(
    (await verifyPack(removed)).problems.join(' '),
    /access\/members\.json is listed in the manifest but missing/,
  );

  // Changing a file and its manifest entry breaks the signature.
  const edited = await rebuild((f) => {
    const data = Buffer.from('{"tables_without_rls":[]}\n');
    f.set('data-protection/rls.json', data);
    const m = JSON.parse(f.get('manifest.json')!.toString()) as Manifest;
    const e = m.files.find((x) => x.name === 'data-protection/rls.json')!;
    e.sha256 = sha256(data);
    e.bytes = data.length;
    f.set('manifest.json', Buffer.from(`${JSON.stringify(m, null, 2)}\n`));
  });
  assert.match((await verifyPack(edited)).problems.join(' '), /signature .* does not match/);

  // Re-signing everything with another key is consistent, but not the installation's key.
  const other = generateKeyPairSync('ed25519');
  const resigned = await rebuild((f) => {
    const pem = Buffer.from(other.publicKey.export({ format: 'pem', type: 'spki' }) as string);
    f.set('public-key.pem', pem);
    const m = JSON.parse(f.get('manifest.json')!.toString()) as Manifest;
    m.key_fingerprint = keyFingerprint(other.publicKey);
    const e = m.files.find((x) => x.name === 'public-key.pem')!;
    e.sha256 = sha256(pem);
    e.bytes = pem.length;
    const bytes = Buffer.from(`${JSON.stringify(m, null, 2)}\n`);
    f.set('manifest.json', bytes);
    f.set('manifest.sig', sign(null, bytes, other.privateKey));
  });
  assert.equal((await verifyPack(resigned)).ok, true, 'internally consistent');
  const pinned = await verifyPack(resigned, { fingerprint: pack.key_fingerprint });
  assert.equal(pinned.ok, false);
  assert.match(pinned.problems.join(' '), /may not come from your installation/);

  assert.equal((await verifyPack(Buffer.from('not an archive'))).ok, false);
});

test('bauta evidence export and verify', async () => {
  const lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  const addr = await s.app.listen({ port: 0, host: '127.0.0.1' });
  const tok = json(
    await call('POST', '/admin/v1/tokens', owner.session, {
      name: 'auditor-cli',
      scopes: ['security:read', 'security:write'],
    }),
  ).token as string;
  Object.assign(process.env, { BAUTA_URL: addr, BAUTA_TOKEN: tok });
  const out = path.join(dir, 'pack.tar.gz');
  try {
    const code = await main(
      ['evidence', 'export', '--remote', '--from', '2026-01-01', '--to', '2026-06-30', '--out', out],
      io,
    );
    assert.equal(code, 0, lines.join('\n'));
    assert.match(lines.join('\n'), /Verified/);
  } finally {
    delete process.env.BAUTA_URL;
    delete process.env.BAUTA_TOKEN;
  }
  // Auditors without BautaBase: tar, openssl and sha256sum are enough.
  const x = path.join(dir, 'x');
  await mkdir(x);
  execFileSync('tar', ['-xzf', out, '-C', x]);
  const [top] = await readdir(x);
  const cwd = path.join(x, top);
  const opts = { cwd, encoding: 'utf8' as const };
  const hasOpenssl = (() => {
    try {
      execFileSync('openssl', ['version']);
      return true;
    } catch {
      return false;
    }
  })();
  if (hasOpenssl)
    assert.match(
      execFileSync(
        'openssl',
        [
          'pkeyutl',
          '-verify',
          '-pubin',
          '-inkey',
          'public-key.pem',
          '-rawin',
          '-in',
          'manifest.json',
          '-sigfile',
          'manifest.sig',
        ],
        opts,
      ),
      /Signature Verified Successfully/,
    );
  assert.doesNotMatch(execFileSync('sha256sum', ['-c', 'SHA256SUMS'], opts), /FAILED/);
  lines.length = 0;
  assert.equal(await main(['evidence', 'verify', out], io), 0, lines.join('\n'));
  assert.match(lines.join('\n'), /is intact/);
  const r = await verifyPack(await readFile(out));
  lines.length = 0;
  assert.equal(await main(['evidence', 'verify', out, '--fingerprint', r.key_fingerprint!.slice(0, 32)], io), 0);
  const bad = path.join(dir, 'bad.tar.gz');
  archive = await readFile(out);
  await writeFile(bad, await rebuild((f) => f.set('pack.json', Buffer.from('{}'))));
  lines.length = 0;
  assert.equal(await main(['evidence', 'verify', bad], io), 1);
  assert.match(lines.join('\n'), /pack\.json was changed/);
  lines.length = 0;
  assert.equal(await main(['evidence', 'verify', out, '--fingerprint', '0'.repeat(32)], io), 1);
});

test('only owners and admins may generate, list or download packs', async () => {
  const dev = await join('dev.person@evidence-example.com', 'developer');
  const sec = await join('sec.person@evidence-example.com', 'security');
  const adm = await join('admin.person@evidence-example.com', 'admin');
  for (const who of [dev.session, sec.session]) {
    const r = await call('POST', '/admin/v1/compliance/evidence', who, {});
    assert.equal(r.statusCode, 403, r.body);
    assert.equal((await call('GET', '/admin/v1/compliance/evidence', who)).statusCode, 403);
    assert.equal((await call('GET', `/admin/v1/compliance/evidence/${pack.id}/download`, who)).statusCode, 403);
  }
  // A token with the right permissions but no owner or admin behind it is refused too.
  const orphan = json(
    await call('POST', '/admin/v1/tokens', service, { name: 'no-owner', scopes: ['security:read', 'security:write'] }),
  ).token as string;
  assert.equal((await call('POST', '/admin/v1/compliance/evidence', orphan, {})).statusCode, 403);
  // A token without security permissions never reaches the handler.
  const weak = json(await call('POST', '/admin/v1/tokens', owner.session, { name: 'weak', scopes: ['project:read'] }))
    .token as string;
  assert.equal((await call('GET', '/admin/v1/compliance/evidence', weak)).statusCode, 403);
  assert.equal((await call('GET', '/admin/v1/compliance/evidence', await s.ctx.jwt.anonKey)).statusCode, 403);
  assert.equal((await call('GET', '/admin/v1/compliance/evidence')).statusCode, 401);

  const ok = await call('POST', '/admin/v1/compliance/evidence', adm.session, { from: '2026-12-01', to: '2026-12-02' });
  assert.equal(ok.statusCode, 201, ok.body);
  const bad = await call('POST', '/admin/v1/compliance/evidence', adm.session, {
    from: '2026-12-02',
    to: '2026-12-01',
  });
  assert.equal(bad.statusCode, 400);
  assert.equal(
    (await call('POST', '/admin/v1/compliance/evidence', adm.session, { from: '2020-01-01', to: '2026-01-01' }))
      .statusCode,
    400,
  );
  assert.equal((await call('GET', '/admin/v1/compliance/evidence/ev_nope/download', adm.session)).statusCode, 404);

  // Rotating the key: new packs name the new key, old ones still verify with theirs.
  const rot = await call('POST', '/admin/v1/compliance/evidence/rotate-key', adm.session);
  assert.equal(rot.statusCode, 200, rot.body);
  assert.notEqual(json(rot).fingerprint, pack.key_fingerprint);
  const after = json(await call('POST', '/admin/v1/compliance/evidence', adm.session, {}));
  assert.equal(after.key_fingerprint, json(rot).fingerprint);
  const old = await call('GET', `/admin/v1/compliance/evidence/${pack.id}/download`, adm.session);
  assert.equal((await verifyPack(old.rawPayload, { fingerprint: pack.key_fingerprint })).ok, true);

  // The audit chain still holds after all of this.
  const v = await call('GET', '/sentinel/v1/audit-log/verify', service);
  assert.equal(json(v).ok, true, v.body);
});
