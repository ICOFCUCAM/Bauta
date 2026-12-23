import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateSigningKey, signLicence, type LicencePayload } from '../../src/licensing/format.js';
import { UpdateChecker } from '../../src/licensing/updates.js';
import type { LicenceReport } from '../../src/licensing/service.js';
import {
  checkSequence,
  fetchRelease,
  fingerprintOf,
  ReleaseError,
  sequenceOf,
  verifyRelease,
  writeReleaseState,
  readReleaseState,
} from '../../src/ops/release.js';
import { checkUpdateLicence } from '../../src/ops/update-licence.js';

const IMAGE = 'ghcr.io/icofcucam/bauta';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const script = path.resolve('scripts/sign-release.mjs');

/** A test release key, made and used through the real signing script. */
async function releaseKey(dir: string, kid = 'test-release') {
  const out = execFileSync('node', [script, 'keygen', '--out', path.join(dir, `${kid}.pem`), '--kid', kid], {
    encoding: 'utf8',
  });
  const raw = /'([A-Za-z0-9_-]{43})'/.exec(out)![1];
  return { kid, raw, pem: path.join(dir, `${kid}.pem`) };
}

function signRelease(dir: string, key: { kid: string; pem: string }, version: string, digest = DIGEST, name = version) {
  const out = path.join(dir, `${name}.json`);
  execFileSync('node', [
    script,
    'sign',
    '--version',
    version,
    '--digest',
    digest,
    '--kid',
    key.kid,
    '--key',
    key.pem,
    '--released-at',
    '2027-03-01T00:00:00Z',
    '--out',
    out,
  ]);
  return out;
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ReleaseError, String(e));
    return e.code;
  }
  assert.fail('expected a ReleaseError');
};

test('a release signed by scripts/sign-release.mjs verifies against the pinned key', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-release-'));
  try {
    const key = await releaseKey(dir);
    const file = signRelease(dir, key, '1.4.2');
    const files = (await fetchRelease(file))!;
    const r = verifyRelease(
      files.manifest,
      files.signature,
      { version: '1.4.2', image: IMAGE },
      { [key.kid]: key.raw },
    );
    assert.equal(r.sequence, 1_004_002);
    assert.equal(r.reference, `${IMAGE}@${DIGEST}`);
    assert.equal(r.fingerprint, fingerprintOf(key.raw));
    assert.match(r.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
    // The script's own verify agrees.
    assert.match(execFileSync('node', [script, 'verify', file, '--public-key', key.raw], { encoding: 'utf8' }), /^OK/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tampered manifests, other keys, other releases and unsigned files are refused', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-release-'));
  try {
    const key = await releaseKey(dir);
    const other = await releaseKey(dir, 'other-key');
    const trusted = { [key.kid]: key.raw };
    const { manifest, signature } = (await fetchRelease(signRelease(dir, key, '1.4.2')))!;
    const expect = { version: '1.4.2', image: IMAGE };
    // One changed character in the digest: the signature no longer covers it.
    const tampered = Buffer.from(manifest.toString().replace(DIGEST, `sha256:${'b'.repeat(64)}`));
    assert.equal(
      code(() => verifyRelease(tampered, signature, expect, trusted)),
      'bad_signature',
    );
    // Even whitespace changes the signed bytes.
    assert.equal(
      code(() => verifyRelease(Buffer.from(`${manifest} `), signature, expect, trusted)),
      'bad_signature',
    );
    // Signed with a key this binary does not pin.
    const foreign = (await fetchRelease(signRelease(dir, other, '1.4.2', DIGEST, 'foreign')))!;
    assert.equal(
      code(() => verifyRelease(foreign.manifest, foreign.signature, expect, trusted)),
      'untrusted_key',
    );
    // Same key id, but signed by another private key (a forged key id).
    const forged = { [other.kid]: key.raw };
    assert.equal(
      code(() => verifyRelease(foreign.manifest, foreign.signature, expect, forged)),
      'bad_signature',
    );
    // No keys pinned at all (today's default): nothing verifies.
    assert.equal(
      code(() => verifyRelease(manifest, signature, expect, {})),
      'untrusted_key',
    );
    // A valid signature over another release, or another image, is not this release.
    assert.equal(
      code(() => verifyRelease(manifest, signature, { version: '1.5.0', image: IMAGE }, trusted)),
      'wrong_release',
    );
    assert.equal(
      code(() => verifyRelease(manifest, signature, { version: '1.4.2', image: 'evil.example/bauta' }, trusted)),
      'wrong_release',
    );
    assert.equal(
      code(() => verifyRelease(manifest, '', expect, trusted)),
      'bad_signature',
    );
    // Missing files.
    assert.equal(await fetchRelease(path.join(dir, 'missing.json')), null);
    await rm(path.join(dir, '1.4.2.json.sig'));
    assert.deepEqual((await fetchRelease(path.join(dir, '1.4.2.json')))!.signature, '');
    // The script refuses to sign development builds and non-digests.
    assert.throws(() => signRelease(dir, key, 'ci-2'));
    assert.throws(() => signRelease(dir, key, '1.0.0', 'latest'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('anti-rollback: a lower release sequence is refused unless allowed, and the mark never drops', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-release-'));
  try {
    assert.equal(sequenceOf('2.10.3'), 2_010_003);
    assert.equal(sequenceOf('ci-2'), null);
    assert.ok(sequenceOf('1.10.0')! > sequenceOf('1.9.99')!);
    const key = await releaseKey(dir);
    const trusted = { [key.kid]: key.raw };
    const load = async (v: string, digest = DIGEST) => {
      const f = (await fetchRelease(signRelease(dir, key, v, digest, `${v}-${digest.slice(-1)}`)))!;
      return verifyRelease(f.manifest, f.signature, { version: v, image: IMAGE }, trusted);
    };
    const stateFile = path.join(dir, '.release-state.json');
    assert.equal(await readReleaseState(stateFile), null);
    await writeReleaseState(stateFile, await load('2.0.0'));
    const st = (await readReleaseState(stateFile))!;
    assert.equal(st.highest_sequence, 2_000_000);
    const older = await load('1.9.0');
    assert.equal(
      code(() => checkSequence(older, st)),
      'downgrade',
    );
    checkSequence(older, st, true); // --allow-downgrade
    await writeReleaseState(stateFile, older);
    assert.equal((await readReleaseState(stateFile))!.highest_sequence, 2_000_000, 'the mark stays');
    checkSequence(await load('2.0.1'), st);
    checkSequence(await load('2.0.0'), st); // the same release again
    // The same sequence signed over another image is refused.
    assert.equal(
      code(() => checkSequence(st && { ...older, sequence: 2_000_000, digest: `sha256:${'c'.repeat(64)}` }, st)),
      'downgrade',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- Update authorisation (L10) -------------------------------------------------------------

const lkey = generateSigningKey();
const ltrusted = { 'lic-test': lkey.publicKey };
const INSTALL = '0b9d5e8e-6b0e-4d3f-9a59-2f2a5d1c7e11';
const DAY = 86_400_000;
const T0 = Date.parse('2027-01-01T00:00:00Z');
const licence = (over: Partial<LicencePayload> = {}) =>
  signLicence(
    {
      v: 1,
      kid: 'lic-test',
      id: 'lic_update1234',
      licensee: 'Acme Ltd',
      plan: 'professional',
      edition: 'self-hosted',
      installations: [INSTALL],
      entitlements: { production_installations: 1, projects: 5, studio_members: null, features: [] },
      issued_at: new Date(T0).toISOString(),
      starts_at: new Date(T0).toISOString(),
      expires_at: new Date(T0 + 365 * DAY).toISOString(),
      grace_days: 30,
      ...over,
    },
    lkey.privateKeyPem,
  );

test('updates need a valid licence: expired, not entitled, foreign or missing licences block them', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-upd-'));
  const cacheFile = path.join(dir, '.licence-cache.json');
  const check = (text: string | null, now = T0 + 10 * DAY, releasedAt?: string, installation = INSTALL) =>
    checkUpdateLicence({
      source: { read: async () => ({ licence: text, installation_id: installation }) },
      cacheFile,
      now,
      releasedAt,
      trusted: ltrusted,
    });
  try {
    const ok = await check(licence());
    assert.equal(ok.authorised, true, ok.reason);
    assert.equal(ok.source, 'deployment');
    assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).installation_id, INSTALL, 'cached for outages');

    // In grace: still authorised. Past grace: blocked, with a clear reason.
    assert.equal((await check(licence(), T0 + 380 * DAY)).authorised, true);
    const expired = await check(licence(), T0 + 400 * DAY);
    assert.equal(expired.authorised, false);
    assert.equal(expired.state, 'expired');
    assert.match(expired.reason, /expired on 2028-01-01 .* keeps running; renew/);

    // A licence whose update entitlement ended (updates_until) but which is still valid.
    const noUpdates = licence({ updates_until: new Date(T0 + 30 * DAY).toISOString(), grace_days: 0 });
    const r = await check(noUpdates, T0 + 60 * DAY);
    assert.equal(r.authorised, false);
    assert.match(r.reason, /covers updates released until/);
    // A release published after the entitlement is not covered, even if checked early.
    const late = await check(noUpdates, T0 + 10 * DAY, new Date(T0 + 45 * DAY).toISOString());
    assert.equal(late.authorised, false);
    assert.match(late.reason, /published on .* after/);

    assert.equal(
      (await check(licence(), T0 + 10 * DAY, undefined, '11111111-2222-4333-8444-555555555555')).authorised,
      false,
    );
    assert.match((await check(licence().replace('A', 'B'))).reason, /does not verify/);
    const none = await check(null);
    assert.equal(none.authorised, false);
    assert.match(none.reason, /No licence is activated/);
    await assert.rejects(readFile(cacheFile), 'a removed licence is no longer cached');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a licence-service outage uses the cached signed licence, and never fails open', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-upd-'));
  const cacheFile = path.join(dir, '.licence-cache.json');
  const down = { read: async (): Promise<never> => Promise.reject(new Error('connection refused')) };
  try {
    // No cache yet: not authorised.
    const first = await checkUpdateLicence({ source: down, cacheFile, now: T0 + DAY, trusted: ltrusted });
    assert.equal(first.authorised, false);
    assert.equal(first.source, 'none');
    assert.match(first.reason, /could not be read \(connection refused\)/);

    // Once cached from a good read, an outage still authorises, from the verified cache.
    await checkUpdateLicence({
      source: { read: async () => ({ licence: licence(), installation_id: INSTALL }) },
      cacheFile,
      now: T0 + DAY,
      trusted: ltrusted,
    });
    const cached = await checkUpdateLicence({ source: down, cacheFile, now: T0 + 2 * DAY, trusted: ltrusted });
    assert.equal(cached.authorised, true, cached.reason);
    assert.equal(cached.source, 'cache');

    // The cache is verified like any licence: dates still count, and edits break it.
    assert.equal(
      (await checkUpdateLicence({ source: down, cacheFile, now: T0 + 400 * DAY, trusted: ltrusted })).authorised,
      false,
    );
    const c = JSON.parse(await readFile(cacheFile, 'utf8'));
    await writeFile(cacheFile, JSON.stringify({ ...c, licence: c.licence.replace(/[A-Z]/, 'x') }));
    assert.equal(
      (await checkUpdateLicence({ source: down, cacheFile, now: T0 + 2 * DAY, trusted: ltrusted })).authorised,
      false,
    );
    await writeFile(cacheFile, 'not json');
    assert.equal(
      (await checkUpdateLicence({ source: down, cacheFile, now: T0 + 2 * DAY, trusted: ltrusted })).authorised,
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('licence checks send nothing: no network calls, and the release download carries no customer data', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-upd-'));
  try {
    await checkUpdateLicence({
      source: { read: async () => ({ licence: licence(), installation_id: INSTALL }) },
      cacheFile: path.join(dir, 'c.json'),
      now: T0 + DAY,
      trusted: ltrusted,
    });
    assert.equal(calls.length, 0, 'checking the licence makes no request');

    await fetchRelease('https://releases.example.com/v1.4.2/release.json');
    assert.equal(calls.length, 1);
    const { url, init } = calls[0];
    assert.equal(url, 'https://releases.example.com/v1.4.2/release.json');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.body, undefined);
    assert.equal(init?.headers, undefined, 'no headers: no keys, cookies or installation id');
    assert.equal(url.includes(INSTALL), false);
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true });
  }
  // And the licensing code contains no way to send anything: no fetch, sockets or HTTP clients.
  for (const f of [...(await readdir('src/licensing')).map((x) => `src/licensing/${x}`), 'src/ops/update-licence.ts']) {
    const src = await readFile(f, 'utf8');
    const allowed = f.endsWith('updates.ts') ? /fetchRelease|fetchImpl: typeof fetch = / : null;
    for (const line of src.split('\n')) {
      if (allowed?.test(line)) continue;
      assert.doesNotMatch(
        line,
        /\bfetch\(|node:https?\b|node:net\b|node:dgram\b|undici|XMLHttpRequest/,
        `${f}: ${line}`,
      );
    }
  }
});

test('Studio’s update check verifies the latest release and says whether the licence authorises it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-release-'));
  try {
    const key = await releaseKey(dir);
    const file = signRelease(dir, key, '1.5.0');
    const bytes = await readFile(file);
    const sig = await readFile(`${file}.sig`, 'utf8');
    const seen: { url: string; init?: RequestInit }[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return new Response(url.endsWith('.sig') ? sig : bytes, { status: 200 });
    }) as unknown as typeof fetch;
    const report = (authorised: boolean): LicenceReport =>
      ({
        installation_id: INSTALL,
        state: authorised ? 'active' : 'expired',
        licensed: authorised,
        updates_authorised: authorised,
        days_left: 100,
        grace_ends_at: null,
        warnings: [],
        licence: authorised
          ? ({ updates_until: '2028-01-01T00:00:00Z', grace_days: 30 } as LicenceReport['licence'])
          : null,
      }) as LicenceReport;
    const url = 'https://releases.example.com/latest/release.json';
    const c = new UpdateChecker(url, '1.4.2', fake, () => ({ [key.kid]: key.raw }));
    const u = await c.check(report(true));
    assert.equal(u.signature.verified, true);
    assert.equal(u.update_available, true);
    assert.equal(u.updates_authorised, true);
    assert.equal(u.latest!.fingerprint, fingerprintOf(key.raw));
    assert.match(u.summary, /1\.5\.0 is available .* authorises it/);
    assert.ok(seen.every((s) => s.init?.method === 'GET' && s.init.body === undefined && !s.init.headers));
    // Cached: the licence is judged again, the release is not read again.
    const n = seen.length;
    const v = await c.check(report(false));
    assert.equal(seen.length, n);
    assert.equal(v.updates_authorised, false);
    assert.match(v.summary, /does not authorise/);

    // A release signed by an unpinned key is shown as unverified, never as available.
    const untrusted = await new UpdateChecker(url, '1.4.2', fake, () => ({})).check(report(true));
    assert.equal(untrusted.latest, null);
    assert.equal(untrusted.signature.verified, false);
    assert.match(untrusted.summary, /Could not check for updates: .*not signed by a release key/);
    // Off: no request at all.
    const before = seen.length;
    const off = await new UpdateChecker(null, '1.4.2', fake).check(report(true));
    assert.equal(seen.length, before);
    assert.match(off.summary, /off/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
