// Usage: node bauta-opalava-1.gen-vectors.mjs bauta-opalava-1.vectors.json
// Generates bauta-opalava-1.vectors.json deterministically, and checks every
// expected result against small reference checkers of sections 5 (events) and
// 6.2 (decisions).
import { createPrivateKey, createPublicKey, sign, verify, createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { isIP } from 'node:net';

const canonical = (v) => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('number');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.some((k) => ['__proto__', 'prototype', 'constructor'].includes(k))) throw new Error('key');
    return '{' + keys.filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  throw new Error('type');
};

const keyFromSeed = (hex) =>
  createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(hex, 'hex')]), format: 'der', type: 'pkcs8' });
const spki = (priv) => createPublicKey(priv).export({ format: 'der', type: 'spki' });
const fingerprint = (der) => createHash('sha256').update(der).digest('hex');
const signMsg = (priv, payload) => ({ payload, signature: sign(null, Buffer.from(canonical(payload)), priv).toString('base64url') });

const seeds = {
  bauta: '4261757461207465737420736565642030303030303030303030303030303031',
  opalava: '4f50414c415641207465737420736565642030303030303030303030303030ff',
  other: '6f7468657220746573742073656564203030303030303030303030303030303f',
  announced: '616e6e6f756e63656420746573742073656564203030303030303030303030a1',
};
const priv = Object.fromEntries(Object.entries(seeds).map(([k, s]) => [k, keyFromSeed(s)]));
const keys = Object.fromEntries(
  Object.entries(priv).map(([k, p]) => [k, { seed: seeds[k], keyId: `test-${k}-1`, publicKey: spki(p).toString('base64'), fingerprint: fingerprint(spki(p)) }]),
);

const P = 'bauta-opalava/1';
const installationId = '6b1f8a52-3c1d-4e8a-9a51-2f0e7c3b9d10';
const otherInstallation = '0d9e2c41-7a55-4b9e-8f3c-1a2b3c4d5e6f';

// ---------- canonicalisation cases
const canonicalCases = [
  { name: 'keys sorted, nested', input: { b: 1, a: { d: [3, 2, 1], c: 'x' } }, expected: '{"a":{"c":"x","d":[3,2,1]},"b":1}' },
  { name: 'unicode keys sort by UTF-16 code units', input: { é: 1, z: 2, Z: 3, '😀': 4, a: 5 }, expected: null },
  { name: 'string escaping', input: { s: 'quote " backslash \\ newline \n tab \t é 😀' }, expected: null },
  { name: 'null and booleans', input: { n: null, t: true, f: false }, expected: '{"f":false,"n":null,"t":true}' },
  { name: 'empty object and array', input: { o: {}, a: [] }, expected: '{"a":[],"o":{}}' },
  { name: 'negative and large safe integers', input: { a: -9007199254740991, b: 9007199254740991, c: 0 }, expected: '{"a":-9007199254740991,"b":9007199254740991,"c":0}' },
  { name: 'fraction refused', input: { a: 1.5 }, expected: 'error' },
  { name: 'unsafe integer refused', input: { a: 9007199254740992 }, expected: 'error' },
  { name: 'prototype key refused', input: JSON.parse('{"__proto__":{"x":1}}'), expected: 'error', inputJson: '{"__proto__":{"x":1}}' },
  { name: 'constructor key refused', input: { constructor: 1 }, expected: 'error' },
];
for (const c of canonicalCases) {
  let got;
  try { got = canonical(c.input); } catch { got = 'error'; }
  if (c.expected === null) c.expected = got;
  if (got !== c.expected) throw new Error(`canonical case ${c.name}: ${got}`);
}

// ---------- enroll and events
const enroll = signMsg(priv.bauta, {
  protocol: P, kind: 'enroll', installationId: '', keyId: keys.bauta.keyId,
  enrollmentToken: 'oet_test_7Q2b4mVwX9cR1sLk0pZ8yH3nE6tJ5uA', publicKey: keys.bauta.publicKey,
  name: 'Example production', bautaVersion: '0.9.0',
});
const userRef = 'u_' + createHash('sha256').update('placeholder').digest('hex').slice(0, 32);
const events = signMsg(priv.bauta, {
  protocol: P, kind: 'events', installationId, keyId: keys.bauta.keyId, sequence: 42,
  sentAt: '2026-12-22T10:00:00.000Z', dropped: 0,
  auditHead: { id: 1234, hash: '9f2b'.repeat(16) },
  events: [
    { id: '1c3e5a7b-0000-4000-8000-000000000001', at: '2026-12-22T09:59:58.120Z', type: 'auth.sign_in_failed', severity: 'low',
      ip: '203.0.113.7', userRef, route: 'POST /auth/v1/token', status: 400, count: 5 },
    { id: '1c3e5a7b-0000-4000-8000-000000000002', at: '2026-12-22T09:59:59.004Z', type: 'sentinel.blocked', severity: 'medium',
      ip: '203.0.113.7', route: 'POST /auth/v1/token', status: 403, detail: { rule: 'credential_stuffing', blocked: true } },
    { id: '1c3e5a7b-0000-4000-8000-000000000003', at: '2026-12-22T09:59:59.500Z', type: 'decision.applied', severity: 'info',
      detail: { decisionId: '7a0c0000-0000-4000-8000-000000000001' } },
  ],
});
const heartbeat = signMsg(priv.bauta, {
  protocol: P, kind: 'events', installationId, keyId: keys.bauta.keyId, sequence: 43,
  sentAt: '2026-12-22T10:05:00.000Z', dropped: 3, auditHead: null, events: [],
});

// ---------- decisions
const CEIL = { block_ip: 24 * 3600, rate_limit: 24 * 3600, revoke_session: 3600, revoke_user_sessions: 3600, require_mfa: 7 * 86400,
  suspend_export: 24 * 3600, quarantine_object: 7 * 86400, recommend: 30 * 86400, withdraw: 24 * 3600, announce_key: 30 * 86400 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USERREF = /^u_[0-9a-f]{32}$/;
const ROUTE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/[^?\s]*$/;
const KEYID = /^[A-Za-z0-9._-]{1,64}$/;
const exact = (s, ks) => s && typeof s === 'object' && !Array.isArray(s) && Object.keys(s).length === ks.length && ks.every((k) => k in s);
const cidrOk = (c) => {
  if (typeof c !== 'string') return false;
  const [ip, len, ...rest] = c.split('/');
  if (rest.length) return false;
  const v = isIP(ip);
  if (!v) return false;
  if (len === undefined) return true;
  if (!/^\d{1,3}$/.test(len)) return false;
  const n = Number(len);
  return v === 4 ? n >= 24 && n <= 32 : n >= 48 && n <= 128;
};
const scopeOk = (a, s) => {
  switch (a) {
    case 'block_ip': return exact(s, ['cidr']) && cidrOk(s.cidr);
    case 'rate_limit':
      if (!exact(s, ['target', 'value', 'perMinute'])) return false;
      if (!Number.isSafeInteger(s.perMinute) || s.perMinute < 1 || s.perMinute > 10000) return false;
      return (s.target === 'ip' && isIP(s.value) > 0) || (s.target === 'user' && USERREF.test(s.value)) || (s.target === 'route' && ROUTE.test(s.value));
    case 'revoke_session': return exact(s, ['sessionId']) && UUID.test(s.sessionId);
    case 'revoke_user_sessions': case 'require_mfa': return exact(s, ['userRef']) && USERREF.test(s.userRef);
    case 'suspend_export': case 'recommend': return exact(s, []);
    case 'quarantine_object': return exact(s, ['bucket', 'name']) && typeof s.bucket === 'string' && s.bucket.length > 0 && s.bucket.length <= 100 && typeof s.name === 'string' && s.name.length > 0 && s.name.length <= 1024;
    case 'withdraw': return exact(s, ['decisionId']) && UUID.test(s.decisionId);
    case 'announce_key': return exact(s, ['keyId', 'publicKey']) && KEYID.test(s.keyId) && typeof s.publicKey === 'string';
  }
  return false;
};
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// A timestamp is a real instant written exactly as toISOString writes it (§3).
const isTs = (t) => {
  if (typeof t !== 'string' || !TS.test(t)) return false;
  const ms = Date.parse(t);
  return Number.isFinite(ms) && new Date(ms).toISOString() === t;
};
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// §6.2 check 1: the common and decision fields other than action and scope.
const fieldsOk = (d) =>
  typeof d.installationId === 'string' && UUID.test(d.installationId) &&
  typeof d.keyId === 'string' && KEYID.test(d.keyId) &&
  typeof d.decisionId === 'string' && UUID.test(d.decisionId) &&
  Number.isSafeInteger(d.sequence) && d.sequence >= 1 &&
  [d.issuedAt, d.notBefore, d.expiresAt].every(isTs) &&
  typeof d.reason === 'string' && d.reason.length >= 1 && d.reason.length <= 500 &&
  (d.caseRef === undefined || (typeof d.caseRef === 'string' && d.caseRef.length <= 100));
const check = (msg, st) => {
  const d = plain(msg) && plain(msg.payload) ? msg.payload : null;
  if (!d || d.protocol !== P || d.kind !== 'decision' || !fieldsOk(d)) return 'protocol_mismatch';
  const key = Object.hasOwn(st.pinned, d.keyId) ? st.pinned[d.keyId] : undefined;
  if (!key) return 'unknown_key';
  let ok = false;
  try { ok = verify(null, Buffer.from(canonical(d)), createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' }), Buffer.from(msg.signature, 'base64url')); } catch { ok = false; }
  if (!ok) return 'bad_signature';
  if (d.installationId !== st.installationId) return 'wrong_installation';
  if (st.seen.includes(d.decisionId)) return 'replayed';
  if (!(d.sequence > st.lastSequence)) return 'sequence_regressed';
  if (!key.confirmed) return 'held';
  if (!Object.hasOwn(CEIL, d.action)) return 'unknown_action';
  if (!scopeOk(d.action, d.scope)) return 'bad_scope';
  const nb = Date.parse(d.notBefore), ex = Date.parse(d.expiresAt), now = Date.parse(st.checkAt);
  if (nb > ex || ex - nb > CEIL[d.action] * 1000) return 'lifetime_exceeds_ceiling';
  if (ex < now) return 'expired';
  if (nb > now + 5 * 60 * 1000) return 'not_yet_valid';
  return 'valid';
};

const checkAt = '2026-12-22T12:00:00.000Z';
const state = { installationId, lastSequence: 10, seenDecisionIds: ['7a0c0000-0000-4000-8000-0000000000aa'] };
let n = 0;
const base = (over) => ({
  protocol: P, kind: 'decision', installationId, keyId: keys.opalava.keyId,
  decisionId: `7a0c0000-0000-4000-8000-${String(++n).padStart(12, '0')}`, sequence: 10 + n,
  issuedAt: '2026-12-22T11:59:00.000Z', notBefore: '2026-12-22T11:59:00.000Z', expiresAt: '2026-12-22T13:59:00.000Z',
  action: 'block_ip', scope: { cidr: '203.0.113.7' }, reason: 'Credential stuffing from this address (case OPA-1042)', caseRef: 'OPA-1042',
  ...over,
});
const cases = [];
const add = (name, payload, expected, { signer = priv.opalava, tamper } = {}) => {
  const msg = signMsg(signer, payload);
  if (tamper) tamper(msg);
  cases.push({ name, message: msg, expected });
};
add('block one address for 2 hours', base({}), 'valid');
add('block a /24 for 24 hours exactly', base({ scope: { cidr: '198.51.100.0/24' }, expiresAt: '2026-12-23T11:59:00.000Z' }), 'valid');
add('block an IPv6 /48', base({ scope: { cidr: '2001:db8:1234::/48' } }), 'valid');
add('rate limit a route', base({ action: 'rate_limit', scope: { target: 'route', value: 'POST /auth/v1/token', perMinute: 30 } }), 'valid');
add('rate limit a user', base({ action: 'rate_limit', scope: { target: 'user', value: userRef, perMinute: 10 } }), 'valid');
add('revoke a session', base({ action: 'revoke_session', scope: { sessionId: '3d2c1b0a-0000-4000-8000-000000000123' }, expiresAt: '2026-12-22T12:59:00.000Z' }), 'valid');
add('revoke all sessions of a user', base({ action: 'revoke_user_sessions', scope: { userRef }, expiresAt: '2026-12-22T12:30:00.000Z' }), 'valid');
add('require MFA for 7 days', base({ action: 'require_mfa', scope: { userRef }, expiresAt: '2026-12-29T11:59:00.000Z' }), 'valid');
add('suspend exports', base({ action: 'suspend_export', scope: {} }), 'valid');
add('quarantine an object', base({ action: 'quarantine_object', scope: { bucket: 'uploads', name: 'invoices/2026/12/q.pdf' } }), 'valid');
add('recommendation without caseRef', base({ action: 'recommend', scope: {}, caseRef: undefined, reason: 'Turn on MFA for all Studio admins' }), 'valid');
add('withdraw an earlier decision', base({ action: 'withdraw', scope: { decisionId: '7a0c0000-0000-4000-8000-000000000001' }, expiresAt: '2026-12-22T12:59:00.000Z' }), 'valid');
add('announce a new OPALAVA key', base({ action: 'announce_key', scope: { keyId: keys.other.keyId, publicKey: keys.other.publicKey } }), 'valid');
add('not yet valid but within 5 minutes', base({ notBefore: '2026-12-22T12:04:00.000Z', expiresAt: '2026-12-22T13:00:00.000Z' }), 'valid');

add('wrong protocol', base({ protocol: 'bauta-opalava/2' }), 'protocol_mismatch');
add('wrong kind', base({ kind: 'events' }), 'protocol_mismatch');
add('signed by an unpinned key id', base({ keyId: keys.other.keyId }), 'unknown_key', { signer: priv.other });
add('signed by another key under the pinned key id', base({}), 'bad_signature', { signer: priv.other });
add('payload changed after signing', base({}), 'bad_signature', { tamper: (m) => { m.payload.scope = { cidr: '0.0.0.0/0' }; } });
add('another installation', base({ installationId: otherInstallation }), 'wrong_installation');
add('decision id already received', base({ decisionId: '7a0c0000-0000-4000-8000-0000000000aa' }), 'replayed');
add('sequence not after the last one', base({ sequence: 10 }), 'sequence_regressed');
add('unknown action run_sql', base({ action: 'run_sql', scope: { sql: 'select 1' } }), 'unknown_action');
add('unknown action grant_role', base({ action: 'grant_role', scope: { role: 'service_role' } }), 'unknown_action');
add('block a /16 (too wide)', base({ scope: { cidr: '203.0.0.0/16' } }), 'bad_scope');
add('block everything', base({ scope: { cidr: '0.0.0.0/0' } }), 'bad_scope');
add('block an IPv6 /32 (too wide)', base({ scope: { cidr: '2001:db8::/32' } }), 'bad_scope');
add('scope with an extra field', base({ scope: { cidr: '203.0.113.7', note: 'x' } }), 'bad_scope');
add('rate limit of zero', base({ action: 'rate_limit', scope: { target: 'ip', value: '203.0.113.7', perMinute: 0 } }), 'bad_scope');
add('user ref that is an email', base({ action: 'require_mfa', scope: { userRef: 'someone@example.com' } }), 'bad_scope');
add('block for 25 hours', base({ expiresAt: '2026-12-23T12:59:00.000Z' }), 'lifetime_exceeds_ceiling');
add('require MFA for 8 days', base({ action: 'require_mfa', scope: { userRef }, expiresAt: '2026-12-30T11:59:00.000Z' }), 'lifetime_exceeds_ceiling');
add('notBefore after expiresAt', base({ notBefore: '2026-12-22T14:00:00.000Z', expiresAt: '2026-12-22T13:00:00.000Z' }), 'lifetime_exceeds_ceiling');
add('expired', base({ issuedAt: '2026-12-22T08:00:00.000Z', notBefore: '2026-12-22T08:00:00.000Z', expiresAt: '2026-12-22T10:00:00.000Z' }), 'expired');
add('more than 5 minutes in the future', base({ notBefore: '2026-12-22T12:30:00.000Z', expiresAt: '2026-12-22T13:30:00.000Z' }), 'not_yet_valid');


// §6.2 check 1: malformed common and decision fields are protocol_mismatch, before any key is looked up.
add('decisionId missing', base({ decisionId: undefined }), 'protocol_mismatch');
add('decisionId in uppercase', base({ decisionId: '7A0C0000-0000-4000-8000-0000000000B1' }), 'protocol_mismatch');
add('decisionId not a UUID', base({ decisionId: 'decision-1' }), 'protocol_mismatch');
add('installationId in uppercase', base({ installationId: installationId.toUpperCase() }), 'protocol_mismatch');
add('keyId with a space', base({ keyId: 'test opalava 1' }), 'protocol_mismatch');
add('sequence zero', base({ sequence: 0 }), 'protocol_mismatch');
add('sequence as a string', base({ sequence: '12' }), 'protocol_mismatch');
add('reason empty', base({ reason: '' }), 'protocol_mismatch');
add('reason of 501 characters', base({ reason: 'r'.repeat(501) }), 'protocol_mismatch');
add('reason not a string', base({ reason: 42 }), 'protocol_mismatch');
add('caseRef of 101 characters', base({ caseRef: 'C'.repeat(101) }), 'protocol_mismatch');
add('caseRef null', base({ caseRef: null }), 'protocol_mismatch');
add('issuedAt without milliseconds', base({ issuedAt: '2026-12-22T11:59:00Z' }), 'protocol_mismatch');
add('notBefore with an offset', base({ notBefore: '2026-12-22T11:59:00.000+00:00' }), 'protocol_mismatch');
add('expiresAt on 30 February', base({ expiresAt: '2027-02-30T00:00:00.000Z' }), 'protocol_mismatch');
add('expiresAt missing', base({ expiresAt: undefined }), 'protocol_mismatch');
add('malformed field signed by an unpinned key', base({ keyId: keys.other.keyId, reason: '' }), 'protocol_mismatch', { signer: priv.other });
add('reason of exactly 500 characters', base({ reason: 'r'.repeat(500) }), 'valid');
add('caseRef of exactly 100 characters', base({ caseRef: 'C'.repeat(100) }), 'valid');

// Lowercase UUIDs inside scope (§3) and the quarantine limits (§6.1).
add('withdraw with an uppercase decisionId', base({ action: 'withdraw', scope: { decisionId: '7A0C0000-0000-4000-8000-000000000001' }, expiresAt: '2026-12-22T12:59:00.000Z' }), 'bad_scope');
add('revoke a session given in uppercase', base({ action: 'revoke_session', scope: { sessionId: '3D2C1B0A-0000-4000-8000-000000000123' }, expiresAt: '2026-12-22T12:59:00.000Z' }), 'bad_scope');
add('quarantine with an empty bucket', base({ action: 'quarantine_object', scope: { bucket: '', name: 'a.pdf' } }), 'bad_scope');
add('quarantine with a 101-character bucket', base({ action: 'quarantine_object', scope: { bucket: 'b'.repeat(101), name: 'a.pdf' } }), 'bad_scope');
add('quarantine with a 1025-character name', base({ action: 'quarantine_object', scope: { bucket: 'uploads', name: 'n'.repeat(1025) } }), 'bad_scope');
add('quarantine with a 100-character bucket and a 1024-character name', base({ action: 'quarantine_object', scope: { bucket: 'b'.repeat(100), name: 'n'.repeat(1024) } }), 'valid');

// §6.2: a key that is pinned but not yet confirmed. Checks 1 to 6 run; then the decision is held.
add('signed by a pinned key the owner has not confirmed', base({ keyId: keys.announced.keyId }), 'held', { signer: priv.announced });
add('held even when its scope is bad: checked in full once confirmed', base({ keyId: keys.announced.keyId, scope: { cidr: '0.0.0.0/0' } }), 'held', { signer: priv.announced });
add('unconfirmed key id, signed by another key', base({ keyId: keys.announced.keyId }), 'bad_signature', { signer: priv.other });
add('unconfirmed key, another installation', base({ keyId: keys.announced.keyId, installationId: otherInstallation }), 'wrong_installation', { signer: priv.announced });
add('unconfirmed key, decision id already received', base({ keyId: keys.announced.keyId, decisionId: '7a0c0000-0000-4000-8000-0000000000aa' }), 'replayed', { signer: priv.announced });
add('unconfirmed key, sequence not after the last one', base({ keyId: keys.announced.keyId, sequence: 9 }), 'sequence_regressed', { signer: priv.announced });

const st = {
  installationId, lastSequence: state.lastSequence, seen: state.seenDecisionIds, checkAt,
  pinned: {
    [keys.opalava.keyId]: { publicKey: keys.opalava.publicKey, confirmed: true },
    [keys.announced.keyId]: { publicKey: keys.announced.publicKey, confirmed: false },
  },
};
for (const c of cases) {
  const got = check(c.message, st);
  if (got !== c.expected) throw new Error(`decision case "${c.name}": expected ${c.expected}, reference gives ${got}`);
}

// ---------- events (§5): what OPALAVA accepts in a batch
const EVENT_TYPES = ['sentinel.blocked', 'sentinel.rule_match', 'sentinel.rate_limited', 'auth.sign_in_failed', 'auth.risky_sign_in',
  'auth.refresh_token_reuse', 'auth.mfa_changed', 'admin.action', 'storage.mass_download', 'storage.upload_quarantined',
  'functions.cpu_limit', 'posture.gates', 'decision.applied', 'decision.dismissed', 'decision.rejected', 'decision.expired', 'decision.lifted'];
const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const EVENT_FIELDS = ['id', 'at', 'type', 'severity', 'ip', 'userRef', 'route', 'status', 'count', 'detail'];
// §5 "What detail may contain": key words and value shapes that are refused.
const FORBIDDEN_KEY_WORDS = ['email', 'password', 'token', 'cookie', 'header', 'body', 'query', 'name'];
const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const JWT_LIKE = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./;
const eventOk = (e) => {
  if (!plain(e) || !['id', 'at', 'type', 'severity'].every((k) => k in e) || Object.keys(e).some((k) => !EVENT_FIELDS.includes(k))) return false;
  if (typeof e.id !== 'string' || !UUID.test(e.id) || !isTs(e.at) || !EVENT_TYPES.includes(e.type) || !SEVERITIES.includes(e.severity)) return false;
  if ('ip' in e && (typeof e.ip !== 'string' || !isIP(e.ip) || e.ip.includes('%'))) return false;
  if ('userRef' in e && (typeof e.userRef !== 'string' || !USERREF.test(e.userRef))) return false;
  if ('route' in e && (typeof e.route !== 'string' || e.route.length > 300 || !ROUTE.test(e.route))) return false;
  if ('status' in e && !(Number.isSafeInteger(e.status) && e.status >= 100 && e.status <= 599)) return false;
  if ('count' in e && !(Number.isSafeInteger(e.count) && e.count >= 1)) return false;
  if ('detail' in e) {
    if (!plain(e.detail) || Object.keys(e.detail).length > 16) return false;
    for (const [k, v] of Object.entries(e.detail)) {
      const word = k.toLowerCase().replace(/[_-]/g, '');
      if (FORBIDDEN_KEY_WORDS.some((w) => word.includes(w))) return false;
      if (typeof v === 'string') { if (v.length > 200 || EMAIL_LIKE.test(v) || JWT_LIKE.test(v)) return false; }
      else if (!(typeof v === 'boolean' || Number.isSafeInteger(v))) return false;
    }
  }
  if (e.type.startsWith('decision.') && !(plain(e.detail) && typeof e.detail.decisionId === 'string' && UUID.test(e.detail.decisionId))) return false;
  return true;
};
let en = 0;
const ev = (over) => ({
  id: `1c3e5a7b-0000-4000-8000-${String(100 + ++en).padStart(12, '0')}`, at: '2026-12-22T09:59:58.120Z',
  type: 'sentinel.blocked', severity: 'medium', ip: '203.0.113.7', ...over,
});
const eventCases = [];
const addEvent = (name, event, expected) => {
  for (const k of Object.keys(event)) if (event[k] === undefined) delete event[k];
  eventCases.push({ name, event, expected });
};
addEvent('an event with count 1', ev({ count: 1 }), 'accepted');
addEvent('detail of identifiers, codes, integers and booleans', ev({ detail: { rule: 'credential_stuffing', category: 'auth', seconds: 600, blocked: true } }), 'accepted');
addEvent('count zero', ev({ count: 0 }), 'invalid_batch');
addEvent('id in uppercase', ev({ id: '1C3E5A7B-0000-4000-8000-0000000001FF' }), 'invalid_batch');
addEvent('ip with a zone identifier', ev({ ip: 'fe80::1%eth0' }), 'invalid_batch');
addEvent('detail key email', ev({ detail: { email: 'x' } }), 'invalid_batch');
addEvent('detail key containing email', ev({ detail: { userEmail: 'x' } }), 'invalid_batch');
addEvent('detail key password', ev({ detail: { password: 'x' } }), 'invalid_batch');
addEvent('detail key containing token', ev({ detail: { refresh_token: 'x' } }), 'invalid_batch');
addEvent('detail key cookie', ev({ detail: { Cookie: 'x' } }), 'invalid_batch');
addEvent('detail key containing header', ev({ detail: { authHeader: 'x' } }), 'invalid_batch');
addEvent('detail key body', ev({ detail: { body: 'x' } }), 'invalid_batch');
addEvent('detail key containing query', ev({ detail: { queryString: 'x' } }), 'invalid_batch');
addEvent('detail key name', ev({ detail: { name: 'x' } }), 'invalid_batch');
addEvent('detail key filename', ev({ detail: { fileName: 'x' } }), 'invalid_batch');
addEvent('detail value that is an email address', ev({ detail: { rule: 'ada@example.com' } }), 'invalid_batch');
addEvent('detail value that is a JWT', ev({ detail: { rule: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl' } }), 'invalid_batch');
addEvent('detail value of 201 characters', ev({ detail: { rule: 'r'.repeat(201) } }), 'invalid_batch');
addEvent('detail with 17 keys', ev({ detail: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i])) }), 'invalid_batch');
for (const c of eventCases) {
  const got = eventOk(c.event) ? 'accepted' : 'invalid_batch';
  if (got !== c.expected) throw new Error(`event case "${c.name}": expected ${c.expected}, reference gives ${got}`);
}

const out = {
  protocol: P,
  note: 'Test vectors for docs/protocols/bauta-opalava-1.md. The keys are test keys: production builds must not accept them.',
  keys,
  canonical: canonicalCases.map((c) => ({ name: c.name, input: c.inputJson ?? JSON.stringify(c.input), expected: c.expected })),
  messages: {
    enroll: { message: enroll, canonical: canonical(enroll.payload), signer: 'bauta' },
    events: { message: events, canonical: canonical(events.payload), signer: 'bauta' },
    heartbeat: { message: heartbeat, canonical: canonical(heartbeat.payload), signer: 'bauta' },
  },
  events: { cases: eventCases },
  decisions: {
    checkAt, installationId, lastSequence: state.lastSequence, seenDecisionIds: state.seenDecisionIds,
    pinnedKeys: [keys.opalava.keyId],
    pinnedUnconfirmedKeys: [keys.announced.keyId],
    cases,
  },
};
writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + '\n');
console.log('wrote', cases.length, 'decision cases,', eventCases.length, 'event cases,', canonicalCases.length, 'canonical cases');
