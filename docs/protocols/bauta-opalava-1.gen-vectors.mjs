// Usage: node bauta-opalava-1.gen-vectors.mjs bauta-opalava-1.vectors.json
// Generates bauta-opalava-1.vectors.json deterministically, and checks every
// expected decision result against a small reference checker of section 6.2.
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
const check = (msg, st) => {
  const d = msg.payload;
  if (d.protocol !== P || d.kind !== 'decision') return 'protocol_mismatch';
  const key = st.pinned[d.keyId];
  if (!key) return 'unknown_key';
  let ok = false;
  try { ok = verify(null, Buffer.from(canonical(d)), createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(msg.signature, 'base64url')); } catch { ok = false; }
  if (!ok) return 'bad_signature';
  if (d.installationId !== st.installationId) return 'wrong_installation';
  if (st.seen.includes(d.decisionId)) return 'replayed';
  if (!(d.sequence > st.lastSequence)) return 'sequence_regressed';
  if (!(d.action in CEIL)) return 'unknown_action';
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

const st = { installationId, lastSequence: state.lastSequence, seen: state.seenDecisionIds, checkAt, pinned: { [keys.opalava.keyId]: keys.opalava.publicKey } };
for (const c of cases) {
  const got = check(c.message, st);
  if (got !== c.expected) throw new Error(`decision case "${c.name}": expected ${c.expected}, reference gives ${got}`);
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
  decisions: {
    checkAt, installationId, lastSequence: state.lastSequence, seenDecisionIds: state.seenDecisionIds,
    pinnedKeys: [keys.opalava.keyId],
    cases,
  },
};
writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + '\n');
console.log('wrote', cases.length, 'decision cases,', canonicalCases.length, 'canonical cases');
