import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { QUARANTINE_BUCKET } from '../../src/storage/quarantine.js';
import { freshServer, newIp } from './helpers.js';
import { EICAR, fakeClamd } from './fake-clamd.js';

/**
 * Upload quarantine (SENTINEL_UPLOAD_QUARANTINE) and download records (buckets with
 * download_log), with Sentinel's mass-download event.
 */
const DB = 'bauta_test_storage_quarantine';
let s: Server;
let anon: string;
let service: string;
let alice: { headers: Record<string, string>; id: string };
let bob: { headers: Record<string, string>; id: string };
let clam: Awaited<ReturnType<typeof fakeClamd>>;

const PE = Buffer.concat([Buffer.from('MZ\x90\x00', 'latin1'), Buffer.alloc(200, 1)]);

before(async () => {
  s = await freshServer(DB);
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  const user = async (email: string) => {
    const r = await s.app.inject({
      method: 'POST',
      url: '/auth/v1/signup',
      headers: { apikey: anon },
      payload: { email, password: 'quarantine passphrase' },
    });
    return { headers: { apikey: anon, authorization: `Bearer ${r.json().access_token}` }, id: r.json().user.id };
  };
  alice = await user('alice.q@example.com');
  bob = await user('bob.q@example.com');
  for (const [id, pub] of [
    ['inbox', false],
    ['reports', false],
    ['open', true],
  ] as const)
    await s.app.inject({
      method: 'POST',
      url: '/storage/v1/bucket',
      headers: { apikey: service },
      payload: { id, public: pub },
    });
  clam = await fakeClamd();
  s.ctx.cfg.sentinel.uploads.clamav = clam.address;
});

after(async () => {
  await clam.close().catch(() => {});
  await s.close();
});

const admin = (method: string, url: string, payload?: unknown, key = service) =>
  s.app.inject({ method: method as 'GET', url, headers: { apikey: key }, payload: payload as object });

const up = (bucket: string, name: string, body: Buffer | string, mime: string, as = alice, ip = newIp()) =>
  s.app.inject({
    method: 'POST',
    url: `/storage/v1/object/${bucket}/${name}`,
    headers: { ...as.headers, 'content-type': mime },
    payload: typeof body === 'string' ? Buffer.from(body) : body,
    remoteAddress: ip,
  });

const quarantined = async () =>
  (await admin('GET', '/admin/v1/storage/quarantine')).json() as {
    id: string;
    bucket_id: string;
    name: string;
    owner: string;
    kind: string;
    reason: string;
    signature: string | null;
    detected: string | null;
    ip: string;
    size: string;
    sha256: string;
  }[];

const audits = async (action: string) =>
  (await s.ctx.db.query(`SELECT target, detail FROM bauta.audit_log WHERE action = $1 ORDER BY id`, [action])).rows;

test('quarantine off (the default): refused files are discarded, as before', async () => {
  assert.equal(s.ctx.cfg.sentinel.uploads.quarantine, false);
  const r = await up('inbox', 'virus.txt', EICAR, 'text/plain');
  assert.equal(r.statusCode, 422);
  assert.equal(r.json().error, 'malware_detected');
  assert.doesNotMatch(r.json().message, /quarantine/);
  assert.deepEqual(await quarantined(), []);
});

test('quarantine on: malware and disguised content are kept where no API user can read them', async () => {
  s.ctx.cfg.sentinel.uploads.quarantine = true;
  try {
    const ip = newIp();
    const r = await up('inbox', 'q/virus.txt', EICAR, 'text/plain', alice, ip);
    assert.equal(r.statusCode, 422, r.body);
    assert.equal(r.json().error, 'malware_detected', 'the uploader still gets the refusal');
    assert.match(r.json().message, /kept in quarantine/);

    // A content check that fails, through a resumable upload (the streamed write path).
    const meta = `bucketName ${Buffer.from('inbox').toString('base64')},objectName ${Buffer.from('q/cat.png').toString('base64')},contentType ${Buffer.from('image/png').toString('base64')}`;
    const c = await s.app.inject({
      method: 'POST',
      url: '/storage/v1/upload/resumable',
      headers: {
        ...alice.headers,
        'tus-resumable': '1.0.0',
        'upload-length': String(PE.length),
        'upload-metadata': meta,
      },
    });
    assert.equal(c.statusCode, 201, c.body);
    const patch = await s.app.inject({
      method: 'PATCH',
      url: String(c.headers.location),
      headers: {
        ...alice.headers,
        'tus-resumable': '1.0.0',
        'upload-offset': '0',
        'content-type': 'application/offset+octet-stream',
      },
      payload: PE,
    });
    assert.equal(patch.statusCode, 422, patch.body);
    assert.equal(patch.json().error, 'content_rejected');

    const list = await quarantined();
    assert.equal(list.length, 2);
    const virus = list.find((q) => q.name === 'q/virus.txt')!;
    assert.equal(virus.kind, 'malware_detected');
    assert.equal(virus.signature, 'Eicar-Test-Signature');
    assert.equal(virus.owner, alice.id);
    assert.equal(virus.ip, ip);
    assert.equal(Number(virus.size), EICAR.length);
    const png = list.find((q) => q.name === 'q/cat.png')!;
    assert.equal(png.kind, 'content_rejected');
    assert.equal(png.detected, 'executable/pe');
    assert.equal(Number(png.size), PE.length, 'the whole file is kept, not only what was read before the verdict');
    assert.equal((await s.storage.store.read(QUARANTINE_BUCKET, png.id))?.equals(PE), true);

    // Nothing in the bucket; the uploader, other users and the API roles can't reach it.
    const { rowCount } = await s.ctx.db.query(`SELECT 1 FROM storage.objects WHERE bucket_id = 'inbox'`);
    assert.equal(rowCount, 0);
    assert.equal(
      (await s.app.inject({ url: '/storage/v1/object/inbox/q/virus.txt', headers: alice.headers })).statusCode,
      404,
    );
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await assert.rejects(
        s.ctx.db.query(`SET ROLE ${role}; SELECT * FROM bauta.storage_quarantine; RESET ROLE`),
        /permission denied/,
      );
      await s.ctx.db.query('RESET ROLE').catch(() => {});
    }
    const sentinelAudit = await audits('storage.quarantine');
    assert.equal(sentinelAudit.length, 2);
    assert.equal(sentinelAudit[0].target, 'inbox/q/virus.txt');

    // Metadata of one file.
    const one = await admin('GET', `/admin/v1/storage/quarantine/${virus.id}`);
    assert.equal(one.statusCode, 200);
    assert.equal(one.json().sha256, virus.sha256);
    assert.equal((await admin('GET', `/admin/v1/storage/quarantine/${crypto.randomUUID()}`)).statusCode, 404);
    assert.equal((await admin('GET', '/admin/v1/storage/quarantine/not-an-id')).statusCode, 404);
    const filtered = (await admin('GET', '/admin/v1/storage/quarantine?kind=content_rejected')).json();
    assert.deepEqual(
      filtered.map((q: { id: string }) => q.id),
      [png.id],
    );

    // Release: the file is stored in its bucket as the uploader's, and leaves the quarantine.
    const rel = await admin('POST', `/admin/v1/storage/quarantine/${virus.id}/release`, { name: 'q/reviewed.txt' });
    assert.equal(rel.statusCode, 200, rel.body);
    assert.equal(rel.json().owner, alice.id);
    const got = await s.app.inject({ url: '/storage/v1/object/inbox/q/reviewed.txt', headers: alice.headers });
    assert.equal(got.statusCode, 200);
    assert.equal(got.body, EICAR);
    assert.equal(await s.storage.store.size(QUARANTINE_BUCKET, virus.id), null);
    const released = await audits('storage.quarantine_release');
    assert.equal(released.length, 1);
    assert.equal(released[0].target, 'inbox/q/reviewed.txt');
    assert.equal(released[0].detail.uploaded_as, 'q/virus.txt');
    // Releasing again: gone.
    assert.equal((await admin('POST', `/admin/v1/storage/quarantine/${virus.id}/release`, {})).statusCode, 404);

    // Delete: gone for good, audited.
    const del = await admin('DELETE', `/admin/v1/storage/quarantine/${png.id}`);
    assert.equal(del.statusCode, 204);
    assert.equal(await s.storage.store.size(QUARANTINE_BUCKET, png.id), null);
    assert.deepEqual(await quarantined(), []);
    assert.equal((await audits('storage.quarantine_delete'))[0].target, 'inbox/q/cat.png');

    // A scan that can't run is not quarantined: SENTINEL_CLAMAV_ON_ERROR still decides.
    const u = s.ctx.cfg.sentinel.uploads;
    u.clamavMaxBytes = 10;
    u.clamavOnError = 'reject';
    try {
      const big = await up('inbox', 'q/big.txt', 'more than ten bytes', 'text/plain');
      assert.equal(big.json().error, 'scan_unavailable');
      assert.deepEqual(await quarantined(), []);
    } finally {
      u.clamavMaxBytes = 25 * 1024 * 1024;
      u.clamavOnError = 'allow';
    }
  } finally {
    s.ctx.cfg.sentinel.uploads.quarantine = false;
  }
});

test('the quarantine needs storage:quarantine; download records need logs:read', async () => {
  const token = async (scopes: string[]) => {
    const r = await admin('POST', '/admin/v1/tokens', { name: `q-${scopes.join('-').replace(/:/g, '_')}`, scopes });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().token as string;
  };
  const storageAdmin = await token(['storage:read', 'storage:write']);
  const reviewer = await token(['storage:quarantine']);
  const logs = await token(['logs:read']);
  assert.equal((await admin('GET', '/admin/v1/storage/quarantine', undefined, storageAdmin)).statusCode, 403);
  assert.equal((await admin('GET', '/admin/v1/storage/quarantine', undefined, reviewer)).statusCode, 200);
  assert.equal((await admin('GET', '/admin/v1/storage/downloads', undefined, storageAdmin)).statusCode, 403);
  assert.equal((await admin('GET', '/admin/v1/storage/downloads', undefined, logs)).statusCode, 200);
});

test('download records: only buckets that opt in; who, what, bytes, IP and how; filters and retention', async () => {
  const on = await admin('PUT', '/storage/v1/bucket/reports', { download_log: true });
  assert.equal(on.statusCode, 200, on.body);
  assert.equal(on.json().download_log, true);
  await admin('PUT', '/storage/v1/bucket/open', { download_log: true });
  assert.equal((await up('reports', 'r1.txt', 'report one', 'text/plain')).statusCode, 200);
  assert.equal((await up('inbox', 'plain.txt', 'not recorded', 'text/plain')).statusCode, 200);
  const ip = newIp();
  const get = (url: string, headers: Record<string, string> = alice.headers, extra: Record<string, string> = {}) =>
    s.app.inject({ url, headers: { ...headers, ...extra }, remoteAddress: ip });
  assert.equal((await get('/storage/v1/object/reports/r1.txt')).statusCode, 200);
  assert.equal((await get('/storage/v1/object/reports/r1.txt', alice.headers, { range: 'bytes=0-3' })).statusCode, 206);
  assert.equal((await get('/storage/v1/object/inbox/plain.txt')).statusCode, 200);
  const head = await s.app.inject({ method: 'HEAD', url: '/storage/v1/object/reports/r1.txt', headers: alice.headers });
  assert.equal(head.statusCode, 200);
  // A signed URL and a public bucket.
  const sign = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/sign/reports/r1.txt',
    headers: alice.headers,
    payload: { expiresIn: 60 },
  });
  assert.equal((await get(`/storage/v1${sign.json().signedURL.replace(/^\/storage\/v1/, '')}`, {})).statusCode, 200);
  await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/open/pub.txt',
    headers: { apikey: service, 'content-type': 'text/plain' },
    payload: 'public',
  });
  assert.equal((await get('/storage/v1/object/public/open/pub.txt', {})).statusCode, 200);

  const rows = (await admin('GET', '/admin/v1/storage/downloads')).json() as {
    bucket_id: string;
    name: string;
    user_id: string | null;
    email: string | null;
    via: string;
    bytes: string;
    ip: string;
  }[];
  assert.equal(rows.length, 4, JSON.stringify(rows));
  assert.ok(!rows.some((r) => r.bucket_id === 'inbox'), 'a bucket without download_log is not recorded');
  const mine = rows.filter((r) => r.user_id === alice.id);
  assert.deepEqual(mine.map((r) => Number(r.bytes)).sort(), [10, 4], 'a range counts the bytes sent');
  assert.equal(mine[0].email, 'alice.q@example.com');
  assert.equal(mine[0].ip, ip);
  assert.deepEqual(rows.map((r) => r.via).sort(), ['api', 'api', 'public', 'signed']);

  const byUser = (await admin('GET', `/admin/v1/storage/downloads?user_id=${alice.id}&bucket=reports`)).json();
  assert.equal(byUser.length, 2);
  assert.equal((await admin('GET', '/admin/v1/storage/downloads?via=public')).json().length, 1);
  assert.equal((await admin('GET', `/admin/v1/storage/downloads?user_id=${bob.id}`)).json().length, 0);

  // Turning it off stops recording.
  await admin('PUT', '/storage/v1/bucket/reports', { download_log: false });
  await get('/storage/v1/object/reports/r1.txt');
  assert.equal((await admin('GET', '/admin/v1/storage/downloads?bucket=reports')).json().length, 3);

  // Retention.
  await s.ctx.db.query(`UPDATE bauta.storage_downloads SET at = now() - interval '100 days' WHERE via = 'public'`);
  await s.downloads.housekeeping();
  assert.equal((await admin('GET', '/admin/v1/storage/downloads?via=public')).json().length, 0);
  assert.equal((await admin('GET', '/admin/v1/storage/downloads')).json().length, 3);
});

test('mass download: one user reaching the threshold within the window raises one Sentinel event', async () => {
  const cfg = s.ctx.cfg.sentinel;
  cfg.massDownloadThreshold = 5;
  cfg.massDownloadWindowSec = 60;
  try {
    for (let i = 0; i < 6; i++)
      assert.equal((await up('inbox', `m/${i}.txt`, `file ${i}`, 'text/plain', bob)).statusCode, 200);
    const ip = newIp();
    for (let i = 0; i < 4; i++)
      await s.app.inject({ url: `/storage/v1/object/inbox/m/${i}.txt`, headers: bob.headers, remoteAddress: ip });
    const events = async () => {
      await s.ctx.sentinel.flush();
      return (await s.app.inject({ url: `/sentinel/v1/events?ip=${ip}`, headers: { apikey: service } })).json() as {
        kind: string;
        detail: Record<string, unknown>;
      }[];
    };
    assert.ok(!(await events()).some((e) => e.kind === 'mass_download'), 'below the threshold');
    for (let i = 4; i < 6; i++)
      await s.app.inject({ url: `/storage/v1/object/inbox/m/${i}.txt`, headers: bob.headers, remoteAddress: ip });
    const mass = (await events()).filter((e) => e.kind === 'mass_download');
    assert.equal(mass.length, 1, 'one event per window');
    assert.equal(mass[0].detail.user_id, bob.id);
    assert.equal(mass[0].detail.downloads, 5);
    // The service role (Studio, backups, server code) is not counted.
    for (let i = 0; i < 6; i++)
      await s.app.inject({
        url: `/storage/v1/object/inbox/m/${i}.txt`,
        headers: { apikey: service },
        remoteAddress: ip,
      });
    assert.equal((await events()).filter((e) => e.kind === 'mass_download').length, 1);
  } finally {
    cfg.massDownloadThreshold = 500;
    cfg.massDownloadWindowSec = 300;
  }
});
