import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import type { Server } from '../../src/server.js';
import { OpalavaConnector } from '../../src/opalava/connector.js';
import {
  canonical,
  checkDecision,
  fingerprint,
  privateKeyFromSeed,
  publicKeyOf,
  signPayload,
  verifySignature,
  type SignedMessage,
} from '../../src/opalava/protocol.js';
import { cleanEvent, routeTemplate } from '../../src/opalava/events.js';
import { freshServer } from './helpers.js';

/**
 * The OPALAVA connector against a fake OPALAVA written here, which follows
 * docs/protocols/bauta-opalava-1.md with the test keys of its vectors.
 */

const DB = 'bauta_test_opalava_connector';
const VECTORS = JSON.parse(readFileSync('docs/protocols/bauta-opalava-1.vectors.json', 'utf8'));
const KEYS = VECTORS.keys as Record<
  'bauta' | 'opalava' | 'other' | 'announced',
  { seed: string; keyId: string; publicKey: string; fingerprint: string }
>;
const OPALAVA_KEY = privateKeyFromSeed(Buffer.from(KEYS.opalava.seed, 'hex'));
const OTHER_KEY = privateKeyFromSeed(Buffer.from(KEYS.other.seed, 'hex'));
const ANNOUNCED_KEY = privateKeyFromSeed(Buffer.from(KEYS.announced.seed, 'hex'));
const INSTALLATION = VECTORS.decisions.installationId as string;
const BASE = '/integration/v1/backend-sources';
const keyById = (id: string) => Object.values(KEYS).find((k) => k.keyId === id)?.publicKey;

/**
 * Would OPALAVA accept this event in a batch? §5 as the vectors' reference checker reads it; the
 * fake OPALAVA refuses a whole batch otherwise, as the real one does.
 */
function opalavaAccepts(e: Record<string, unknown>): boolean {
  const FIELDS = ['id', 'at', 'type', 'severity', 'ip', 'userRef', 'route', 'status', 'count', 'detail'];
  if (Object.keys(e).some((k) => !FIELDS.includes(k))) return false;
  if (typeof e.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(e.id))
    return false;
  if (typeof e.at !== 'string' || Number.isNaN(Date.parse(e.at)) || new Date(e.at).toISOString() !== e.at) return false;
  if (typeof e.ip === 'string' && e.ip.includes('%')) return false;
  if ('count' in e && !(Number.isSafeInteger(e.count) && (e.count as number) >= 1)) return false;
  const d = e.detail as Record<string, unknown> | undefined;
  if (d !== undefined) {
    if (!d || typeof d !== 'object' || Object.keys(d).length > 16) return false;
    for (const [k, v] of Object.entries(d)) {
      const w = k.toLowerCase().replace(/[_-]/g, '');
      if (['email', 'password', 'token', 'cookie', 'header', 'body', 'query', 'name'].some((f) => w.includes(f)))
        return false;
      if (typeof v === 'string') {
        if (v.length > 200 || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(v) || /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./.test(v))
          return false;
      } else if (!(typeof v === 'boolean' || Number.isSafeInteger(v))) return false;
    }
  }
  return true;
}

// ------------------------------------------------------------------------ the fake OPALAVA

interface Batch {
  payload: Record<string, unknown> & { sequence: number; events: Record<string, unknown>[]; dropped: number };
  signature: string;
  raw: string;
}

class FakeOpalava {
  url = '';
  tokens = new Set<string>(['oet_valid_token_1', 'oet_valid_token_2', 'oet_valid_token_3']);
  credential = '';
  bautaKey = '';
  revoked = false;
  /** Accepted batches by sequence (canonical payload). */
  accepted = new Map<number, string>();
  next = 1;
  batches: Batch[] = [];
  decisions: SignedMessage[] = [];
  disconnects = 0;
  rotations = 0;
  /** 'up', 'refuse' (connection reset) or 'hang' (no answer). */
  mode: 'up' | 'refuse' | 'hang' = 'up';
  once: { status: number; body?: unknown; headers?: Record<string, string> }[] = [];
  private hanging: ServerResponse[] = [];
  private sockets = new Set<Socket>();
  private server = httpServer((req, res) => void this.handle(req, res));

  async start() {
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() {
    this.release();
    for (const s of this.sockets) s.destroy();
    await new Promise((r) => this.server.close(r));
  }
  /** End the requests left hanging. */
  release() {
    for (const r of this.hanging) r.socket?.destroy();
    this.hanging = [];
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    let raw = '';
    for await (const c of req) raw += c;
    if (this.mode === 'refuse') return req.socket.destroy();
    if (this.mode === 'hang') return void this.hanging.push(res);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? '').split('?')[0];
    if (path === `${BASE}/enroll` && req.method === 'POST') {
      const m = JSON.parse(raw) as SignedMessage<Record<string, string>>;
      const p = m.payload;
      if (p.protocol !== 'bauta-opalava/1' || p.kind !== 'enroll' || !verifySignature(p.publicKey, p, m.signature))
        return send(400, { error: 'invalid_enrollment' });
      if (!this.tokens.delete(p.enrollmentToken)) return send(401, { error: 'enrollment_token_invalid' });
      this.credential = `cred_${randomUUID()}_${randomUUID()}`;
      this.bautaKey = p.publicKey;
      this.revoked = false;
      this.accepted.clear();
      this.next = 1;
      return send(201, {
        installationId: INSTALLATION,
        credential: this.credential,
        tenantId: 'tenant-1',
        opalavaKeys: [{ keyId: KEYS.opalava.keyId, publicKey: KEYS.opalava.publicKey }],
        bautaKeyFingerprint: fingerprint(p.publicKey),
      });
    }
    if (req.headers['x-opalava-source-token'] !== this.credential || this.revoked)
      return send(401, { error: 'source_token_invalid' });
    const forced = this.once.shift();
    if (forced) return send(forced.status, forced.body ?? {}, forced.headers);
    if (path === `${BASE}/events` && req.method === 'POST') {
      if (Buffer.byteLength(raw) > 1024 * 1024) return send(413, { error: 'batch_too_large' });
      const m = JSON.parse(raw) as SignedMessage<Batch['payload']>;
      const p = m.payload;
      if (!verifySignature(this.bautaKey, p, m.signature) || p.installationId !== INSTALLATION || p.kind !== 'events')
        return send(400, { error: 'invalid_batch', message: 'bad signature' });
      if (!p.events.every(opalavaAccepts)) return send(400, { error: 'invalid_batch', message: 'refused event' });
      const c = canonical(p);
      if (this.accepted.has(p.sequence))
        return this.accepted.get(p.sequence) === c
          ? send(200, { accepted: p.sequence })
          : send(409, { error: 'sequence_conflict', expected: this.next });
      if (p.sequence !== this.next) return send(409, { error: 'sequence_conflict', expected: this.next });
      this.accepted.set(p.sequence, c);
      this.next++;
      this.batches.push({ payload: p, signature: m.signature, raw });
      return send(200, { accepted: p.sequence });
    }
    if (path === `${BASE}/decisions` && req.method === 'GET') {
      const q = new URL(req.url ?? '', 'http://x').searchParams;
      const after = Number(q.get('after'));
      const limit = Number(q.get('limit'));
      const list = this.decisions.filter((d) => (d.payload.sequence as number) > after).slice(0, limit);
      return send(200, { decisions: list, latestSequence: this.decisions.length });
    }
    if (path === `${BASE}/keys` && req.method === 'POST') {
      const m = JSON.parse(raw) as SignedMessage<Record<string, string>>;
      if (!verifySignature(this.bautaKey, m.payload, m.signature)) return send(400, { error: 'invalid' });
      this.bautaKey = m.payload.newPublicKey;
      this.rotations++;
      return send(200, { bautaKeyFingerprint: fingerprint(this.bautaKey) });
    }
    if (path === `${BASE}/disconnect` && req.method === 'POST') {
      const m = JSON.parse(raw) as SignedMessage;
      if (!verifySignature(this.bautaKey, m.payload, m.signature)) return send(400, { error: 'invalid' });
      this.revoked = true;
      this.disconnects++;
      return send(200, {});
    }
    send(404, { error: 'not_found' });
  }

  /** Every event received so far. */
  events() {
    return this.batches.flatMap((b) => b.payload.events);
  }

  /** Publish a decision, signed with the vectors' OPALAVA key unless told otherwise. */
  publish(over: Record<string, unknown>, key = OPALAVA_KEY) {
    const now = Date.now();
    const payload = {
      protocol: 'bauta-opalava/1',
      kind: 'decision',
      installationId: INSTALLATION,
      keyId: KEYS.opalava.keyId,
      decisionId: randomUUID(),
      sequence: this.decisions.length + 1,
      issuedAt: new Date(now - 60_000).toISOString(),
      notBefore: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 3_600_000).toISOString(),
      action: 'block_ip',
      scope: { cidr: '203.0.113.7' },
      reason: 'Credential stuffing from this address',
      caseRef: 'OPA-1',
      ...over,
    };
    const m = signPayload(key, payload);
    this.decisions.push(m);
    return payload;
  }
}

// ------------------------------------------------------------------------ setup

let s: Server;
let service: string;
let anon: string;
const opa = new FakeOpalava();

before(async () => {
  await opa.start();
  s = await freshServer(DB, {
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
    OPALAVA_SEND_SECONDS: '240',
    OPALAVA_POLL_SECONDS: '60',
    OPALAVA_POSTURE_HOURS: '0',
    SENTINEL_RATE_LIMIT_PER_MIN: '100000',
  });
  // The background timer is replaced by explicit syncs, so each test sees exactly what it caused.
  await s.opalava.stop();
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
});

after(async () => {
  await s.close();
  await opa.stop();
});

const admin = (method: string, url: string, payload?: unknown) =>
  s.app.inject({ method: method as 'GET', url, headers: { apikey: service }, payload: payload as object });
const sync = () => s.opalava.syncNow();
const status = async () => (await admin('GET', '/admin/v1/opalava')).json();
const decision = async (decisionId: string) => (await admin('GET', `/admin/v1/opalava/decisions/${decisionId}`)).json();
const from = (ip: string) => s.app.inject({ method: 'GET', url: '/health', remoteAddress: ip });
const feedback = (type: string, decisionId: string) =>
  opa.events().filter((e) => e.type === type && (e.detail as Record<string, unknown>)?.decisionId === decisionId);

async function user(email: string) {
  const r = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email, password: 'opalava passphrase 1' },
  });
  assert.equal(r.statusCode, 200, r.body);
  return {
    id: r.json().user.id as string,
    access: r.json().access_token as string,
    refresh: r.json().refresh_token as string,
  };
}

/** The userRef OPALAVA would see for a user, by making BautaBase send an event about them. */
async function userRefFor(id: string) {
  s.ctx.sentinel.record({ ip: '203.0.113.200', kind: 'token_reuse', severity: 4, detail: { user_id: id } });
  await s.ctx.sentinel.flush();
  await sync();
  const ev = opa
    .events()
    .filter((e) => e.type === 'auth.refresh_token_reuse')
    .at(-1)!;
  return ev.userRef as string;
}

// ------------------------------------------------------------------------ the shared protocol

test('the protocol files are the ones both repositories share', () => {
  const hash = (f: string) =>
    createHash('sha256')
      .update(readFileSync(`docs/protocols/${f}`))
      .digest('hex');
  assert.equal(hash('bauta-opalava-1.md'), '68bfe97281e07578c51994778e3d3577df0b525f9e560a75367b3a863dc0192b');
  assert.equal(
    hash('bauta-opalava-1.vectors.json'),
    'db19f1fc8e7547c46e191650ec2058384c09cd390c1487d9ef336551d3b6c05b',
  );
  assert.equal(
    hash('bauta-opalava-1.gen-vectors.mjs'),
    '8ae396f4713c4130926e4714a9ce9fedee7b3cc4e3b680d34960911bf97f0360',
  );
});

test('every test vector: keys, canonical forms, signed messages and decisions', () => {
  for (const k of Object.values(KEYS)) {
    assert.equal(publicKeyOf(privateKeyFromSeed(Buffer.from(k.seed, 'hex'))), k.publicKey);
    assert.equal(fingerprint(k.publicKey), k.fingerprint);
  }
  for (const c of VECTORS.canonical as { name: string; input: string; expected: string }[]) {
    let got: string;
    try {
      got = canonical(JSON.parse(c.input));
    } catch {
      got = 'error';
    }
    assert.equal(got, c.expected, c.name);
  }
  for (const [name, m] of Object.entries(
    VECTORS.messages as Record<string, { message: SignedMessage; canonical: string; signer: 'bauta' }>,
  )) {
    assert.equal(canonical(m.message.payload), m.canonical, name);
    const signed = signPayload(privateKeyFromSeed(Buffer.from(KEYS[m.signer].seed, 'hex')), m.message.payload);
    assert.equal(signed.signature, m.message.signature, name);
    assert.ok(verifySignature(KEYS[m.signer].publicKey, m.message.payload, m.message.signature), name);
  }
  const d = VECTORS.decisions;
  assert.equal(d.cases.length, 66);
  assert.deepEqual(d.pinnedUnconfirmedKeys, [KEYS.announced.keyId]);
  const results = new Set<string>();
  for (const c of d.cases as { name: string; message: SignedMessage; expected: string }[]) {
    const got = checkDecision(c.message, {
      installationId: d.installationId,
      lastSequence: d.lastSequence,
      seen: (id) => d.seenDecisionIds.includes(id),
      confirmedKey: (id) => (d.pinnedKeys.includes(id) ? keyById(id) : undefined),
      unconfirmedKey: (id) => (d.pinnedUnconfirmedKeys.includes(id) ? keyById(id) : undefined),
      now: Date.parse(d.checkAt),
    });
    assert.equal(got, c.expected, c.name);
    results.add(got);
  }
  assert.ok(results.has('held') && results.has('protocol_mismatch') && results.has('valid'));
  // The event cases: the fake OPALAVA's checker agrees with every one, and BautaBase's sanitizer never
  // lets a refused one through as it is.
  const evs = VECTORS.events.cases as { name: string; event: Record<string, unknown>; expected: string }[];
  assert.equal(evs.length, 19);
  for (const c of evs) {
    assert.equal(opalavaAccepts(c.event) ? 'accepted' : 'invalid_batch', c.expected, c.name);
    const cleaned = cleanEvent(c.event);
    if (cleaned) assert.ok(opalavaAccepts(cleaned as unknown as Record<string, unknown>), c.name);
    if (c.expected === 'invalid_batch') assert.notDeepEqual(cleaned, c.event, c.name);
  }
});

test('events keep only what the protocol allows', () => {
  assert.equal(
    routeTemplate('GET', '/storage/v1/object/invoices/2026/payroll-ada.pdf?token=x'),
    'GET /storage/v1/object/*',
  );
  assert.equal(routeTemplate('POST', '/auth/v1/token?grant_type=password'), 'POST /auth/v1/token');
  for (let i = 0; i < 5000; i++)
    assert.equal(routeTemplate('GET', `/auth/v1/admin/users/${randomUUID()}`), 'GET /auth/v1/admin/users/:param');
  assert.equal(routeTemplate('GET', '/rest/v1/orders/deadbeefcafe'), 'GET /rest/v1/orders/:param');
  assert.equal(routeTemplate('POST', '/auth/v1/factors/abc12/verify'), 'POST /auth/v1/factors/:param/verify');
  assert.equal(routeTemplate('GET', '/auth/v1/oauth2/authorize'), 'GET /auth/v1/oauth2/authorize');
  const e = cleanEvent({
    id: randomUUID(),
    at: new Date().toISOString(),
    type: 'admin.action',
    severity: 'info',
    email: 'ada@example.com',
    body: 'x',
    route: 'GET /x?token=1',
    detail: { action: 'user.delete', email: 'ada@example.com', note: 'x', code: 'a@b', rule: 'a'.repeat(50) },
  });
  assert.deepEqual(Object.keys(e!).sort(), ['at', 'detail', 'id', 'severity', 'type']);
  assert.deepEqual(e!.detail, { action: 'user.delete' });
  assert.equal(cleanEvent({ id: randomUUID(), at: new Date().toISOString(), type: 'run_sql', severity: 'info' }), null);
  // count is at least 1, ip carries no zone, and detail never carries an email address or a JWT.
  const base = { id: randomUUID(), at: new Date().toISOString(), type: 'sentinel.blocked', severity: 'low' } as const;
  assert.equal(cleanEvent({ ...base, count: 0 })!.count, undefined);
  assert.equal(cleanEvent({ ...base, count: 3 })!.count, 3);
  assert.equal(cleanEvent({ ...base, ip: 'fe80::1%eth0' })!.ip, undefined);
  assert.equal(cleanEvent({ ...base, id: base.id.toUpperCase() }), null);
  assert.equal(cleanEvent({ ...base, at: '2026-02-30T00:00:00.000Z' }), null);
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln';
  const dirty = cleanEvent({
    ...base,
    detail: { rule: jwt, category: 'a@b.co', code: 'x.y@example.com', email: 'z', fileName: 'q', mode: 'observe' },
  })!;
  assert.deepEqual(dirty.detail, { mode: 'observe' });
  assert.ok(opalavaAccepts(dirty as unknown as Record<string, unknown>));
});

// ------------------------------------------------------------------------ enrollment

test('a production build refuses the test keys', async () => {
  const prod = new OpalavaConnector(
    { ...s.ctx, cfg: { ...s.ctx.cfg, env: 'production' } },
    { enforcer: { set() {}, refused: {} } as never, fetch },
  );
  await assert.rejects(prod.connect({ url: opa.url, enrollmentToken: 'oet_valid_token_2' }, 'test'), /test key/);
  assert.equal((await status()).connected, false);
  opa.tokens.add('oet_valid_token_2');
});

test('enrollment: signed, keys pinned unconfirmed, credential and private key never shown', async () => {
  const bad = await admin('POST', '/admin/v1/opalava/connect', { url: opa.url, enrollment_token: 'oet_unknown' });
  assert.equal(bad.statusCode, 400);
  const r = await admin('POST', '/admin/v1/opalava/connect', {
    url: opa.url,
    enrollment_token: 'oet_valid_token_1',
    name: 'Test project',
  });
  assert.equal(r.statusCode, 200, r.body);
  const st = r.json();
  assert.equal(st.connected, true);
  assert.equal(st.installation_id, INSTALLATION);
  assert.equal(st.confirmed, false);
  assert.equal(st.bauta_key.fingerprint, fingerprint(opa.bautaKey));
  assert.deepEqual(
    st.opalava_keys.map((k: { key_id: string; fingerprint: string; confirmed: boolean }) => [
      k.key_id,
      k.fingerprint,
      k.confirmed,
    ]),
    [[KEYS.opalava.keyId, KEYS.opalava.fingerprint, false]],
  );
  assert.match(st.opalava_keys[0].fingerprint_display, /^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
  assert.ok(!r.body.includes(opa.credential), 'the credential is never returned');
  const row = (await s.ctx.db.query(`SELECT * FROM bauta.opalava_connection`)).rows[0];
  assert.ok(!JSON.stringify(row).includes(opa.credential), 'the credential is stored sealed');
  assert.ok(!/PRIVATE KEY|MC4CAQAw/.test(JSON.stringify(row)), 'the private key is stored sealed');
  assert.equal(
    (await admin('POST', '/admin/v1/opalava/connect', { url: opa.url, enrollment_token: 'x' })).statusCode,
    409,
  );
  const audit = await s.ctx.db.query(`SELECT detail FROM bauta.audit_log WHERE action = 'opalava.connect'`);
  assert.equal(audit.rowCount, 1);
  assert.ok(!JSON.stringify(audit.rows).includes(opa.credential));
});

test('no decision is applied, or offered, before the fingerprints are confirmed', async () => {
  // Even with the class switched to automatic.
  assert.equal((await admin('PUT', '/admin/v1/opalava/auto-apply', { classes: ['block_ip'] })).statusCode, 200);
  const d = opa.publish({ scope: { cidr: '203.0.113.7' } });
  await sync();
  const row = await decision(d.decisionId);
  assert.equal(row.status, 'held');
  assert.equal(row.can_apply, false);
  assert.notEqual((await from('203.0.113.7')).statusCode, 403);
  assert.equal((await admin('POST', `/admin/v1/opalava/decisions/${d.decisionId}/apply`)).statusCode, 409);
  assert.equal(feedback('decision.applied', d.decisionId).length, 0);
  assert.equal((await admin('PUT', '/admin/v1/opalava/auto-apply', { classes: [] })).statusCode, 200);

  // A wrong fingerprint is refused, and confirms nothing.
  const wrong = await admin('POST', '/admin/v1/opalava/confirm', {
    keys: [{ keyId: KEYS.opalava.keyId, fingerprint: KEYS.other.fingerprint }],
  });
  assert.equal(wrong.statusCode, 400);
  assert.equal((await status()).confirmed, false);

  const ok = await admin('POST', '/admin/v1/opalava/confirm', {
    keys: [{ keyId: KEYS.opalava.keyId, fingerprint: (await status()).opalava_keys[0].fingerprint_display }],
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().confirmed, true);
  // Checked again now: valid, so it waits in the inbox (block_ip is no longer automatic).
  assert.equal((await decision(d.decisionId)).status, 'inbox');
  assert.notEqual((await from('203.0.113.7')).statusCode, 403);

  const applied = await admin('POST', `/admin/v1/opalava/decisions/${d.decisionId}/apply`);
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal(applied.json().status, 'applied');
  assert.equal((await from('203.0.113.7')).statusCode, 403);
  assert.notEqual((await from('203.0.113.8')).statusCode, 403);
  await sync();
  assert.equal(feedback('decision.applied', d.decisionId).length, 1);
  const log = await s.ctx.db.query(`SELECT actor, action FROM bauta.audit_log WHERE target = $1 ORDER BY id`, [
    d.decisionId,
  ]);
  assert.deepEqual(
    log.rows.map((r) => `${r.actor} ${r.action}`),
    ['opalava opalava.decision.received', 'opalava opalava.decision.applied'],
  );
});

test('nothing applies automatically until the owner opts in; then only that class', async () => {
  const a = opa.publish({ scope: { cidr: '198.51.100.0/24' } });
  const b = opa.publish({ action: 'suspend_export', scope: {} });
  await sync();
  assert.equal((await decision(a.decisionId)).status, 'inbox');
  assert.notEqual((await from('198.51.100.9')).statusCode, 403);
  const list = (await admin('GET', '/admin/v1/opalava/decisions?status=inbox')).json();
  assert.ok(list.some((d: { decision_id: string }) => d.decision_id === a.decisionId));
  // Applying the first by hand; the class then goes automatic for the next one.
  assert.equal((await admin('POST', `/admin/v1/opalava/decisions/${a.decisionId}/apply`)).statusCode, 200);
  assert.equal(
    (await admin('PUT', '/admin/v1/opalava/auto-apply', { classes: ['block_ip', 'withdraw'] })).statusCode,
    200,
  );
  const c = opa.publish({ scope: { cidr: '2001:db8:1234::/48' } });
  await sync();
  assert.equal((await decision(c.decisionId)).status, 'applied');
  assert.equal((await from('2001:db8:1234::5')).statusCode, 403);
  assert.equal((await decision(b.decisionId)).status, 'inbox', 'suspend_export stays manual');
  const dismissed = await admin('POST', `/admin/v1/opalava/decisions/${b.decisionId}/dismiss`, { note: 'not now' });
  assert.equal(dismissed.json().status, 'dismissed');
  await sync();
  assert.equal(feedback('decision.dismissed', b.decisionId).length, 1);
  // Bad classes are refused.
  assert.equal((await admin('PUT', '/admin/v1/opalava/auto-apply', { classes: ['run_sql'] })).statusCode, 400);
  assert.equal((await admin('PUT', '/admin/v1/opalava/auto-apply', { classes: ['recommend'] })).statusCode, 400);
});

test('protected ranges and local caps are refused as local_policy', async () => {
  s.ctx.cfg.opalava.protectedRanges = ['192.0.2.0/24'];
  const priv = opa.publish({ scope: { cidr: '10.1.2.0/24' } });
  const prot = opa.publish({ scope: { cidr: '192.0.2.5' } });
  const loop = opa.publish({ action: 'rate_limit', scope: { target: 'ip', value: '127.0.0.1', perMinute: 5 } });
  const adm = opa.publish({
    action: 'rate_limit',
    scope: { target: 'route', value: 'POST /admin/v1/sql', perMinute: 5 },
  });
  await sync();
  for (const d of [priv, prot, loop, adm]) {
    const row = await decision(d.decisionId);
    assert.equal(row.status, row.action === 'rate_limit' ? 'inbox' : 'rejected', d.action);
    if (row.action === 'rate_limit') {
      const r = await admin('POST', `/admin/v1/opalava/decisions/${d.decisionId}/apply`);
      assert.equal(r.json().status, 'rejected');
    }
    const again = await decision(d.decisionId);
    assert.equal(again.check_result, 'local_policy');
  }
  await sync();
  for (const d of [priv, prot, loop, adm]) {
    const f = feedback('decision.rejected', d.decisionId);
    assert.equal(f.length, 1);
    assert.equal((f[0].detail as Record<string, unknown>).code, 'local_policy');
  }
  // At most so many blocks an hour: a burst cannot lock everyone out.
  const applied = (
    await s.ctx.db.query(
      `SELECT count(*)::int AS n FROM bauta.opalava_decisions WHERE status = 'applied' AND action IN ('block_ip', 'rate_limit')`,
    )
  ).rows[0].n;
  s.ctx.cfg.opalava.maxBlocksPerHour = applied;
  const over = opa.publish({ scope: { cidr: '203.0.113.66' } });
  await sync();
  const row = await decision(over.decisionId);
  assert.equal(row.check_result, 'local_policy');
  assert.match(row.detail, /OPALAVA_MAX_BLOCKS_PER_HOUR/);
  assert.notEqual((await from('203.0.113.66')).statusCode, 403);
  s.ctx.cfg.opalava.maxBlocksPerHour = 1000;
  s.ctx.cfg.opalava.protectedRanges = [];
});

test('rejections: unknown action, wrong installation, replay and a forged signature', async () => {
  const unknown = opa.publish({ action: 'run_sql', scope: { sql: 'select 1' } });
  const other = opa.publish({ installationId: randomUUID() });
  const forged = opa.publish({}, OTHER_KEY);
  const first = opa.publish({ scope: { cidr: '203.0.113.70' } });
  // The same decision id again, with a higher sequence.
  const replay = opa.publish({ decisionId: first.decisionId, scope: { cidr: '203.0.113.71' } });
  // Malformed common fields are protocol_mismatch (§6.2 check 1), whatever else is wrong.
  const noReason = opa.publish({ reason: '', scope: { cidr: '203.0.113.72' } });
  const upper = opa.publish({ decisionId: randomUUID().toUpperCase(), scope: { cidr: '203.0.113.73' } });
  const feb30 = opa.publish({ expiresAt: '2027-02-30T00:00:00.000Z', scope: { cidr: '203.0.113.74' } });
  await sync();
  const results = await s.ctx.db.query(
    `SELECT sequence::int, check_result FROM bauta.opalava_decisions WHERE sequence = ANY ($1) ORDER BY sequence`,
    [
      [
        unknown.sequence,
        other.sequence,
        forged.sequence,
        first.sequence,
        replay.sequence,
        noReason.sequence,
        upper.sequence,
        feb30.sequence,
      ],
    ],
  );
  assert.deepEqual(
    results.rows.map((r) => r.check_result),
    [
      'unknown_action',
      'wrong_installation',
      'bad_signature',
      'valid',
      'replayed',
      'protocol_mismatch',
      'protocol_mismatch',
      'protocol_mismatch',
    ],
  );
  for (const ip of ['203.0.113.72', '203.0.113.73', '203.0.113.74']) assert.notEqual((await from(ip)).statusCode, 403);
  await sync();
  assert.equal(
    (feedback('decision.rejected', noReason.decisionId)[0]?.detail as Record<string, unknown>)?.code,
    'protocol_mismatch',
  );
  assert.equal((await from('203.0.113.71')).statusCode !== 403, true);
});

test('expiry lifts a restriction on its own; withdraw lifts one early', async () => {
  const soon = opa.publish({ scope: { cidr: '203.0.113.99' }, expiresAt: new Date(Date.now() + 2500).toISOString() });
  await sync();
  assert.equal((await decision(soon.decisionId)).status, 'applied');
  assert.equal((await from('203.0.113.99')).statusCode, 403);
  await new Promise((r) => setTimeout(r, 2700));
  await sync();
  assert.notEqual((await from('203.0.113.99')).statusCode, 403);
  assert.equal((await decision(soon.decisionId)).status, 'expired');
  await sync();
  assert.equal(feedback('decision.expired', soon.decisionId).length, 1);

  const target = (
    await s.ctx.db.query(`SELECT decision_id FROM bauta.opalava_decisions WHERE scope->>'cidr' = '198.51.100.0/24'`)
  ).rows[0].decision_id;
  assert.equal((await from('198.51.100.9')).statusCode, 403);
  const w = opa.publish({
    action: 'withdraw',
    scope: { decisionId: target },
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  await sync();
  assert.equal((await decision(w.decisionId)).status, 'applied');
  assert.equal((await decision(target)).status, 'lifted');
  assert.notEqual((await from('198.51.100.9')).statusCode, 403);
  await sync();
  assert.equal(feedback('decision.lifted', target).length, 1);
});

test('a decision inside the notBefore grace is valid but waits until notBefore', async () => {
  assert.equal(
    (await admin('PUT', '/admin/v1/opalava/auto-apply', { classes: ['block_ip', 'withdraw'] })).statusCode,
    200,
  );
  const now = Date.now();
  const later = opa.publish({
    scope: { cidr: '203.0.113.130' },
    issuedAt: new Date(now).toISOString(),
    notBefore: new Date(now + 3000).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
  });
  await sync();
  const row = await decision(later.decisionId);
  assert.equal(row.check_result, 'valid');
  assert.equal(row.status, 'waiting');
  assert.equal(row.can_apply, false);
  assert.notEqual((await from('203.0.113.130')).statusCode, 403, 'not applied before notBefore');
  assert.equal((await admin('POST', `/admin/v1/opalava/decisions/${later.decisionId}/apply`)).statusCode, 409);
  await new Promise((r) => setTimeout(r, Math.max(0, now + 3200 - Date.now())));
  await sync();
  assert.equal((await decision(later.decisionId)).status, 'applied');
  assert.equal((await from('203.0.113.130')).statusCode, 403);
  await sync();
  assert.equal(feedback('decision.applied', later.decisionId).length, 1);
});

test('the other actions, each with BautaBase’s own mechanism', async () => {
  const ada = await user('ada.opalava@example.com');
  const ref = await userRefFor(ada.id);
  assert.match(ref, /^u_[0-9a-f]{32}$/);
  assert.ok(!ref.includes(ada.id.replace(/-/g, '').slice(0, 32)));
  const apply = async (over: Record<string, unknown>) => {
    const d = opa.publish(over);
    await sync();
    const r = await admin('POST', `/admin/v1/opalava/decisions/${d.decisionId}/apply`);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().status, 'applied', `${String(over.action)}: ${r.json().detail}`);
    return d;
  };

  // rate_limit an address: the floor (10 a minute) applies.
  await apply({ action: 'rate_limit', scope: { target: 'ip', value: '203.0.113.20', perMinute: 2 } });
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) codes.push((await from('203.0.113.20')).statusCode);
  assert.equal(codes.filter((c) => c === 429).length, 2, String(codes));

  // suspend_export: the admin export routes refuse while it is in force.
  await apply({ action: 'suspend_export', scope: {} });
  assert.equal((await admin('GET', '/admin/v1/settings/export')).statusCode, 423);
  assert.equal((await admin('GET', '/admin/v1/opalava')).statusCode, 200);

  // require_mfa: the user's next sign-in must step up (they have a verified factor).
  await s.ctx.db.query(
    `INSERT INTO auth.mfa_factors (user_id, factor_type, friendly_name, secret_enc, status) VALUES ($1, 'totp', 'phone app', 'verified-placeholder', 'verified')`,
    [ada.id],
  );
  await apply({ action: 'require_mfa', scope: { userRef: ref } });
  const signin = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=password',
    headers: { apikey: anon },
    payload: { email: 'ada.opalava@example.com', password: 'opalava passphrase 1' },
  });
  const claims = JSON.parse(Buffer.from(signin.json().access_token.split('.')[1], 'base64url').toString());
  assert.equal(claims.step_up_required, true);

  // revoke_session: that session ends at once.
  const sid = JSON.parse(Buffer.from(ada.access.split('.')[1], 'base64url').toString()).session_id;
  await apply({
    action: 'revoke_session',
    scope: { sessionId: sid },
    expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
  });
  const me = await s.app.inject({
    method: 'GET',
    url: '/auth/v1/user',
    headers: { apikey: anon, authorization: `Bearer ${ada.access}` },
  });
  assert.equal(me.statusCode, 401);

  // revoke_user_sessions: every session of the user.
  const bob = await user('bob.opalava@example.com');
  const bobRef = await userRefFor(bob.id);
  await apply({
    action: 'revoke_user_sessions',
    scope: { userRef: bobRef },
    expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
  });
  const refresh = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=refresh_token',
    headers: { apikey: anon },
    payload: { refresh_token: bob.refresh },
  });
  assert.equal(refresh.statusCode >= 400, true);

  // quarantine_object: the file moves to the quarantine for an admin to review.
  await admin('POST', '/storage/v1/bucket', { id: 'opa-files', public: false });
  const up = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/opa-files/docs/suspicious.bin',
    headers: { apikey: service, 'content-type': 'application/octet-stream' },
    payload: Buffer.from('suspicious contents'),
  });
  assert.equal(up.statusCode, 200, up.body);
  await apply({ action: 'quarantine_object', scope: { bucket: 'opa-files', name: 'docs/suspicious.bin' } });
  const gone = await s.app.inject({
    method: 'GET',
    url: '/storage/v1/object/opa-files/docs/suspicious.bin',
    headers: { apikey: service },
  });
  assert.equal(gone.statusCode, 404);
  const q = (await admin('GET', '/admin/v1/storage/quarantine')).json();
  assert.ok(
    q.some((x: { kind: string; name: string }) => x.kind === 'opalava_decision' && x.name === 'docs/suspicious.bin'),
  );

  // recommend: shown only.
  const rec = opa.publish({ action: 'recommend', scope: {}, reason: 'Turn on MFA for Studio admins' });
  await sync();
  assert.equal((await decision(rec.decisionId)).can_apply, false);
  assert.equal((await admin('POST', `/admin/v1/opalava/decisions/${rec.decisionId}/apply`)).statusCode, 400);

  // announce_key: the new key is added unconfirmed; its decisions wait until the owner confirms it.
  await apply({ action: 'announce_key', scope: { keyId: KEYS.other.keyId, publicKey: KEYS.other.publicKey } });
  const keys = (await status()).opalava_keys;
  assert.deepEqual(
    keys.map((k: { key_id: string; confirmed: boolean }) => [k.key_id, k.confirmed]),
    [
      [KEYS.opalava.keyId, true],
      [KEYS.other.keyId, false],
    ],
  );
  const byNew = opa.publish({ keyId: KEYS.other.keyId, scope: { cidr: '203.0.113.150' } }, OTHER_KEY);
  await sync();
  assert.equal((await decision(byNew.decisionId)).status, 'held');
  await admin('POST', '/admin/v1/opalava/confirm', {
    keys: [{ keyId: KEYS.other.keyId, fingerprint: KEYS.other.fingerprint }],
  });
  assert.equal((await decision(byNew.decisionId)).status, 'applied');
});

test('a route rate limit counts each client address on its own, never all clients together', async () => {
  const d = opa.publish({
    action: 'rate_limit',
    scope: { target: 'route', value: 'GET /auth/v1/settings', perMinute: 10 },
  });
  await sync();
  assert.equal((await admin('POST', `/admin/v1/opalava/decisions/${d.decisionId}/apply`)).json().status, 'applied');
  const hit = (ip: string) =>
    s.app.inject({ method: 'GET', url: '/auth/v1/settings', headers: { apikey: anon }, remoteAddress: ip });
  const a: number[] = [];
  for (let i = 0; i < 12; i++) a.push((await hit('198.18.0.1')).statusCode);
  assert.equal(a.filter((c) => c === 429).length, 2, String(a));
  // Another address still gets its own ten.
  const b: number[] = [];
  for (let i = 0; i < 10; i++) b.push((await hit('198.18.0.2')).statusCode);
  assert.equal(b.filter((c) => c === 429).length, 0, String(b));
  const w = opa.publish({ action: 'withdraw', scope: { decisionId: d.decisionId } });
  await sync();
  assert.equal((await decision(w.decisionId)).status, 'applied');
  assert.notEqual((await hit('198.18.0.1')).statusCode, 429);
});

test('an announced key not confirmed by its expiresAt is dropped; a confirmed one stays', async () => {
  const d = opa.publish({
    action: 'announce_key',
    scope: { keyId: KEYS.announced.keyId, publicKey: KEYS.announced.publicKey },
  });
  await sync();
  assert.equal((await admin('POST', `/admin/v1/opalava/decisions/${d.decisionId}/apply`)).json().status, 'applied');
  const ids = async () => (await status()).opalava_keys.map((k: { key_id: string }) => k.key_id);
  assert.ok((await ids()).includes(KEYS.announced.keyId));
  // A decision signed by it is held, then expires with the key unconfirmed.
  const byIt = opa.publish({ keyId: KEYS.announced.keyId, scope: { cidr: '203.0.113.140' } }, ANNOUNCED_KEY);
  await sync();
  assert.equal((await decision(byIt.decisionId)).status, 'held');
  // Both announcements run out: the unconfirmed key goes, the confirmed one (other) stays.
  await s.ctx.db.query(
    `UPDATE bauta.opalava_keys SET expires_at = now() - interval '1 second' WHERE source = 'announced'`,
  );
  await sync();
  const left = await ids();
  assert.ok(!left.includes(KEYS.announced.keyId), String(left));
  assert.ok(left.includes(KEYS.other.keyId), String(left));
  const after = opa.publish({ keyId: KEYS.announced.keyId, scope: { cidr: '203.0.113.141' } }, ANNOUNCED_KEY);
  await sync();
  assert.equal((await decision(after.decisionId)).check_result, 'unknown_key');
  assert.notEqual((await from('203.0.113.141')).statusCode, 403);
});

test('events carry no email, token, body, query string or file name', async () => {
  const eve = await user('eve.secret.person@example.com');
  // A failed sign-in (with the email), a request with credentials in the query string, an
  // upload with a telling file name, a risky sign-in and an admin action about the user.
  await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=password',
    headers: { apikey: anon },
    payload: { email: 'eve.secret.person@example.com', password: 'wrong-password-hunter2' },
    remoteAddress: '203.0.113.31',
  });
  s.ctx.sentinel.record({
    ip: '203.0.113.32',
    kind: 'waf_block',
    rule_id: 'sqli-union',
    category: 'sqli',
    severity: 4,
    method: 'GET',
    path: '/rest/v1/items?select=*&apikey=SECRETAPIKEY123&token=SECRETTOKEN456',
    detail: { target: 'query', score: 9, email: 'eve.secret.person@example.com', body: 'password=hunter2' },
  });
  s.ctx.sentinel.record({
    ip: '203.0.113.33',
    kind: 'mass_download',
    severity: 3,
    method: 'GET',
    path: '/storage/v1/object/payroll/2026/eve-salary-statement.pdf',
    detail: { user_id: eve.id, downloads: 500, window_sec: 300, reason: 'eve-salary-statement.pdf' },
  });
  s.ctx.sentinel.record({
    ip: '203.0.113.34',
    kind: 'risky_sign_in',
    severity: 2,
    detail: {
      user_id: eve.id,
      signals: ['new_device'],
      action: 'notify',
      method: 'password',
      email: 'eve.secret.person@example.com',
    },
  });
  await s.ctx.sentinel.flush();
  await admin('DELETE', `/auth/v1/admin/users/${eve.id}`);
  const before = opa.batches.length;
  await sync();
  const sent = opa.batches.slice(before);
  const text = sent.map((b) => b.raw).join('\n');
  const types = new Set(sent.flatMap((b) => b.payload.events.map((e) => e.type)));
  for (const t of [
    'auth.sign_in_failed',
    'sentinel.blocked',
    'storage.mass_download',
    'auth.risky_sign_in',
    'admin.action',
  ])
    assert.ok(types.has(t), `${t} sent (${[...types]})`);
  for (const secret of [
    'eve.secret.person',
    '@example.com',
    'hunter2',
    'SECRETAPIKEY',
    'SECRETTOKEN',
    'select=',
    '?',
    'salary',
    'payroll',
    eve.id,
    service,
    opa.credential,
  ])
    assert.ok(!text.includes(secret), `"${secret}" must not be sent`);
  for (const e of sent.flatMap((b) => b.payload.events)) {
    assert.ok(cleanEvent(e), 'every event passes the allowlist');
    assert.deepEqual(cleanEvent(e), e);
  }
  // Every batch is signed with BautaBase's key, in sequence, with the audit chain head.
  for (const b of sent) {
    assert.ok(verifySignature(opa.bautaKey, b.payload, b.signature));
    assert.ok(b.payload.auditHead === null || /^[0-9a-f]{64}$/.test((b.payload.auditHead as { hash: string }).hash));
  }
  const seqs = opa.batches.map((b) => b.payload.sequence);
  assert.deepEqual(
    seqs,
    seqs.map((_, i) => i + 1),
  );
});

test('409 with expected: the batch is resent under the expected sequence, ahead or behind', async () => {
  // OPALAVA already has more than BautaBase thinks (e.g. BautaBase's database was restored): BautaBase sends
  // the same events again under the sequence OPALAVA expects, so none are lost.
  const next = (await status()).events.next_sequence;
  opa.once.push({ status: 409, body: { error: 'sequence_conflict', expected: next + 3 } });
  s.ctx.sentinel.record({ ip: '203.0.113.40', kind: 'rate_limited', severity: 2 });
  await s.ctx.sentinel.flush();
  await sync();
  assert.equal((await status()).events.next_sequence, next + 3);
  opa.next = next + 3;
  await sync();
  const ahead = opa.batches.at(-1)!;
  assert.equal(ahead.payload.sequence, next + 3);
  assert.ok(
    ahead.payload.events.some((e) => e.ip === '203.0.113.40'),
    'the events of the conflicting batch are sent',
  );
  assert.equal((await status()).events.next_sequence, next + 4);
  // OPALAVA lost batches it had accepted: BautaBase sends under the expected sequence, counting them as dropped.
  s.ctx.sentinel.record({ ip: '203.0.113.41', kind: 'rate_limited', severity: 2 });
  await s.ctx.sentinel.flush();
  const lostFrom = opa.batches.at(-1)!.payload.sequence;
  opa.next = lostFrom;
  opa.accepted.delete(lostFrom);
  opa.batches.pop();
  await sync(); // 409 expected=lostFrom → resigned
  await sync();
  const last = opa.batches.at(-1)!;
  assert.equal(last.payload.sequence, lostFrom);
  assert.ok(last.payload.dropped >= 0);
  assert.ok(last.payload.events.some((e) => e.ip === '203.0.113.41'));
});

test('429 and 413 are handled', async () => {
  opa.once.push({ status: 429, body: {}, headers: { 'retry-after': '120' } });
  s.ctx.sentinel.record({ ip: '203.0.113.42', kind: 'rate_limited', severity: 2 });
  await s.ctx.sentinel.flush();
  await sync();
  const st = await status();
  assert.equal(st.events.last_error, 'rate_limited');
  assert.ok(new Date(st.events.retry_after).getTime() > Date.now() + 100_000);
  await s.ctx.db.query(`UPDATE bauta.opalava_connection SET retry_after = NULL`);
  opa.once.push({ status: 413, body: { error: 'batch_too_large' } });
  await sync(); // 413: smaller batches; the events stay in the spool
  await sync();
  assert.ok(opa.events().some((e) => e.ip === '203.0.113.42'));
});

test('while OPALAVA is unreachable requests are unaffected and the spool stays bounded', async () => {
  opa.mode = 'hang';
  s.ctx.cfg.opalava.spoolMaxRows = 100;
  for (let i = 0; i < 250; i++)
    s.ctx.sentinel.record({ ip: `203.0.113.${i % 200}`, kind: 'rate_limited', severity: 2 });
  await s.ctx.sentinel.flush();
  const running = sync();
  const t0 = Date.now();
  for (let i = 0; i < 20; i++) assert.equal((await s.app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
  assert.ok(Date.now() - t0 < 5000, 'requests are not held up by the connector');
  opa.release();
  opa.mode = 'refuse';
  await running;
  await sync();
  const spool = (await admin('GET', '/admin/v1/opalava/spool')).json();
  assert.ok(spool.rows <= 100 + 500, `spool ${spool.rows}`);
  const total = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.opalava_spool`)).rows[0].n;
  assert.ok(total <= 600);
  const st = await status();
  assert.ok(
    st.spool.dropped > 0 ||
      (await s.ctx.db.query(`SELECT pending_batch->'payload'->>'dropped' AS d FROM bauta.opalava_connection`)).rows[0]
        .d > 0,
  );
  assert.match(st.events.last_error, /unreachable/);
  // Back up: the backlog goes out, with the drop count.
  opa.mode = 'up';
  await s.ctx.db.query(`UPDATE bauta.opalava_connection SET retry_after = NULL`);
  const before = opa.batches.length;
  for (let i = 0; i < 4; i++) {
    await sync();
    await s.ctx.db.query(`UPDATE bauta.opalava_connection SET retry_after = NULL`);
  }
  const after = opa.batches.slice(before);
  assert.ok(
    after.some((b) => b.payload.dropped > 0),
    'the drop count is sent',
  );
  s.ctx.cfg.opalava.spoolMaxRows = 50_000;
});

test('BautaBase rotates its key; batches are then signed with the new one', async () => {
  const r = await admin('POST', '/admin/v1/opalava/rotate-key');
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().opalava_shows_same, true);
  assert.equal(opa.rotations, 1);
  s.ctx.sentinel.record({ ip: '203.0.113.43', kind: 'rate_limited', severity: 2 });
  await s.ctx.sentinel.flush();
  await sync();
  const last = opa.batches.at(-1)!;
  assert.equal(last.payload.keyId, r.json().key_id);
  assert.ok(verifySignature(opa.bautaKey, last.payload, last.signature));
});

test('disconnecting lifts every OPALAVA restriction, even when OPALAVA is unreachable', async () => {
  const active = (await status()).restrictions;
  assert.ok(Object.keys(active).length > 0, JSON.stringify(active));
  assert.equal((await from('203.0.113.7')).statusCode, 403);
  opa.mode = 'refuse';
  const r = await admin('POST', '/admin/v1/opalava/disconnect');
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().told_opalava, false);
  assert.ok(r.json().lifted > 0);
  assert.notEqual((await from('203.0.113.7')).statusCode, 403);
  assert.notEqual((await admin('GET', '/admin/v1/settings/export')).statusCode, 423);
  const left = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM bauta.opalava_restrictions WHERE lifted_at IS NULL`,
  );
  assert.equal(left.rows[0].n, 0);
  for (const t of ['opalava_connection', 'opalava_keys', 'opalava_spool', 'opalava_user_refs'])
    assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.${t}`)).rows[0].n, 0, t);
  assert.equal((await status()).connected, false);
  // Except quarantine_object: the object stays in quarantine for an admin to review.
  const q = (await admin('GET', '/admin/v1/storage/quarantine')).json();
  assert.ok(
    q.some((x: { kind: string; name: string }) => x.kind === 'opalava_decision' && x.name === 'docs/suspicious.bin'),
  );
  opa.mode = 'up';
});

test('a credential OPALAVA revokes marks the connection revoked and sending stops', async () => {
  const r = await admin('POST', '/admin/v1/opalava/connect', { url: opa.url, enrollment_token: 'oet_valid_token_2' });
  assert.equal(r.statusCode, 200, r.body);
  await sync();
  const sent = opa.batches.length;
  opa.revoked = true;
  await sync();
  const st = await status();
  assert.equal(st.status, 'revoked');
  assert.equal(st.events.last_error, 'source_token_invalid');
  opa.revoked = false;
  await sync();
  assert.equal(opa.batches.length, sent, 'nothing more is sent once revoked');
  // Disconnecting still works, and tells OPALAVA nothing it can't take.
  assert.equal((await admin('POST', '/admin/v1/opalava/disconnect')).statusCode, 200);
});

test('after a 401, applied restrictions stay until they expire or BautaBase disconnects', async () => {
  opa.decisions = [];
  const r = await admin('POST', '/admin/v1/opalava/connect', { url: opa.url, enrollment_token: 'oet_valid_token_3' });
  assert.equal(r.statusCode, 200, r.body);
  const ok = await admin('POST', '/admin/v1/opalava/confirm', {
    keys: [{ keyId: KEYS.opalava.keyId, fingerprint: (await status()).opalava_keys[0].fingerprint_display }],
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await admin('PUT', '/admin/v1/opalava/auto-apply', { classes: ['block_ip'] })).statusCode, 200);
  const short = opa.publish({ scope: { cidr: '203.0.113.120' }, expiresAt: new Date(Date.now() + 2500).toISOString() });
  const long = opa.publish({ scope: { cidr: '203.0.113.121' } });
  await sync();
  assert.equal((await decision(short.decisionId)).status, 'applied');
  assert.equal((await decision(long.decisionId)).status, 'applied');
  opa.revoked = true;
  await sync();
  assert.equal((await status()).status, 'revoked');
  assert.equal((await from('203.0.113.120')).statusCode, 403, 'still applied after the 401');
  assert.equal((await from('203.0.113.121')).statusCode, 403, 'still applied after the 401');
  await new Promise((res) => setTimeout(res, 2700));
  await sync();
  assert.notEqual((await from('203.0.113.120')).statusCode, 403, 'expired on its own schedule');
  assert.equal((await decision(short.decisionId)).status, 'expired');
  assert.equal((await from('203.0.113.121')).statusCode, 403);
  opa.revoked = false;
  assert.equal((await admin('POST', '/admin/v1/opalava/disconnect')).statusCode, 200);
  assert.notEqual((await from('203.0.113.121')).statusCode, 403, 'lifted by disconnecting');
});
