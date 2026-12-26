import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { EICAR, fakeClamd } from './fake-clamd.js';

/**
 * Sentinel step 1: checks on stored files (content type, ClamAV) on every write path, whole-body
 * inspection with a configurable limit, and the proxy checks in the posture audit.
 */
const DB = 'bauta_test_sentinel_uploads';
let s: Server;
let service: string;
let base: string;

before(async () => {
  s = await freshServer(DB, { MAX_UPLOAD_BYTES: String(1024 * 1024) });
  service = await s.ctx.jwt.serviceKey;
  for (const id of ['files', 'images'])
    await s.app.inject({ method: 'POST', url: '/storage/v1/bucket', headers: { apikey: service }, payload: { id } });
  base = await s.app.listen({ port: 0, host: '127.0.0.1' });
});

after(async () => {
  await s.close();
});

function up(path: string, body: Buffer | string, mime: string, ip = newIp()) {
  return s.app.inject({
    method: 'POST',
    url: `/storage/v1/object/${path}`,
    headers: { apikey: service, 'content-type': mime, 'x-upsert': 'true' },
    payload: typeof body === 'string' ? Buffer.from(body) : body,
    remoteAddress: ip,
  });
}
const exists = async (bucket: string, name: string) =>
  (await s.ctx.db.query(`SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name])).rowCount! >
  0;
const events = async (ip: string) => {
  await s.ctx.sentinel.flush();
  return (
    await s.app.inject({ method: 'GET', url: `/sentinel/v1/events?ip=${ip}`, headers: { apikey: service } })
  ).json() as { kind: string; detail: Record<string, unknown> }[];
};
const findings = async () =>
  (
    (await s.app.inject({ method: 'GET', url: '/sentinel/v1/audit', headers: { apikey: service } })).json() as {
      findings: { id: string; detail: string }[];
    }
  ).findings;

const PE = Buffer.concat([Buffer.from('MZ\x90\x00', 'latin1'), Buffer.alloc(200, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]);

test('content checks: disguised programs and web pages are refused, honest files are stored', async () => {
  const ip = newIp();
  const exe = await up('images/cat.png', PE, 'image/png', ip);
  assert.equal(exe.statusCode, 422, exe.body);
  assert.equal(exe.json().error, 'content_rejected');
  assert.match(exe.json().message, /a program \(pe\) uploaded as image\/png/);
  assert.equal(await exists('images', 'cat.png'), false, 'nothing is stored');

  const page = await up('images/x.jpg', '<!doctype html><script>steal()</script>', 'image/jpeg');
  assert.equal(page.statusCode, 422);
  assert.match(page.json().message, /a web page/);

  assert.equal((await up('images/real.png', PNG, 'image/png')).statusCode, 200);
  assert.equal((await up('files/tool.exe', PE, 'application/octet-stream')).statusCode, 200, 'a program as a program');
  assert.equal((await up('files/run.sh', '#!/bin/sh\necho hi\n', 'text/plain')).statusCode, 200);

  const svgIp = newIp();
  const svg = await up('images/a.svg', '<svg onload="alert(1)"></svg>', 'image/svg+xml', svgIp);
  assert.equal(svg.statusCode, 200, 'SVG with script is stored (served as a download) but flagged');
  assert.equal((await events(svgIp))[0].kind, 'upload_flagged');

  const ev = await events(ip);
  assert.equal(ev[0].kind, 'upload_blocked');
  assert.equal(ev[0].detail.mime, 'image/png');
  assert.equal(ev[0].detail.detected, 'executable/pe');

  const report = (
    await s.app.inject({ method: 'GET', url: '/sentinel/v1/report', headers: { apikey: service } })
  ).json();
  assert.ok(report.totals.uploads_refused >= 2, 'the threat report counts refused files');
  assert.ok(report.recommendations.some((r: string) => r.startsWith('[uploads]')));

  // detect: logged, not refused.
  s.ctx.cfg.sentinel.uploads.checks = 'detect';
  try {
    const ip2 = newIp();
    assert.equal((await up('images/cat.png', PE, 'image/png', ip2)).statusCode, 200);
    assert.equal((await events(ip2))[0].kind, 'upload_flagged');
  } finally {
    s.ctx.cfg.sentinel.uploads.checks = 'block';
  }
});

test('every write path is checked: signed upload URLs, resumable (TUS) and the S3 API', async () => {
  // Signed upload URL.
  const sign = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/upload/sign/images/signed.png',
    headers: { apikey: service },
  });
  const token = new URL(sign.json().url, 'http://x').searchParams.get('token');
  const put = await s.app.inject({
    method: 'PUT',
    url: `/storage/v1/object/upload/sign/images/signed.png?token=${token}`,
    headers: { 'content-type': 'image/png' },
    payload: PE,
    remoteAddress: newIp(),
  });
  assert.equal(put.statusCode, 422, put.body);

  // TUS: the file arrives in two parts; the check runs when it is assembled.
  const meta = `bucketName ${Buffer.from('images').toString('base64')},objectName ${Buffer.from('tus.png').toString('base64')},contentType ${Buffer.from('image/png').toString('base64')}`;
  const c = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/upload/resumable',
    headers: { apikey: service, 'tus-resumable': '1.0.0', 'upload-length': String(PE.length), 'upload-metadata': meta },
    remoteAddress: newIp(),
  });
  assert.equal(c.statusCode, 201, c.body);
  const url = String(c.headers.location);
  const patch = (offset: number, body: Buffer) =>
    s.app.inject({
      method: 'PATCH',
      url,
      headers: {
        apikey: service,
        'tus-resumable': '1.0.0',
        'upload-offset': String(offset),
        'content-type': 'application/offset+octet-stream',
      },
      payload: body,
      remoteAddress: newIp(),
    });
  assert.equal((await patch(0, PE.subarray(0, 50))).statusCode, 204);
  const last = await patch(50, PE.subarray(50));
  assert.equal(last.statusCode, 422, last.body);
  assert.equal(await exists('images', 'tus.png'), false);

  // S3 PutObject.
  const k = (
    await s.app.inject({
      method: 'POST',
      url: '/admin/v1/storage/s3-keys',
      headers: { apikey: service },
      payload: { description: 'upload checks' },
    })
  ).json();
  const s3 = new S3Client({
    endpoint: `${base}/storage/v1/s3`,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: k.access_key_id, secretAccessKey: k.secret_access_key },
  });
  await assert.rejects(
    s3.send(new PutObjectCommand({ Bucket: 'images', Key: 's3.png', Body: PE, ContentType: 'image/png' })),
  );
  assert.equal(await exists('images', 's3.png'), false);
  await s3.send(new PutObjectCommand({ Bucket: 'images', Key: 's3-ok.png', Body: PNG, ContentType: 'image/png' }));
  assert.equal(await exists('images', 's3-ok.png'), true);
  s3.destroy();
});

test('ClamAV: malware is refused on every path, clean files pass, an outage follows SENTINEL_CLAMAV_ON_ERROR', async () => {
  const clam = await fakeClamd();
  const u = s.ctx.cfg.sentinel.uploads;
  u.clamav = clam.address;
  try {
    const ip = newIp();
    const bad = await up('files/eicar.txt', EICAR, 'text/plain', ip);
    assert.equal(bad.statusCode, 422, bad.body);
    assert.equal(bad.json().error, 'malware_detected');
    assert.match(bad.json().message, /Eicar-Test-Signature/);
    assert.equal(await exists('files', 'eicar.txt'), false);
    const ev = await events(ip);
    assert.equal(ev[0].kind, 'malware_detected');
    assert.equal(ev[0].detail.signature, 'Eicar-Test-Signature');

    assert.equal((await up('files/clean.txt', 'just text', 'text/plain')).statusCode, 200);
    // A larger file goes to clamd in several chunks.
    const big = Buffer.concat([Buffer.alloc(300 * 1024, 'a'), Buffer.from(EICAR)]);
    assert.equal((await up('files/big.txt', big, 'text/plain')).statusCode, 422);
    assert.ok(clam.scans >= 3);
    assert.ok(!(await findings()).some((f) => f.id === 'virus-scan-unavailable'));

    // Over the scan limit: treated as a scan that couldn't run.
    u.clamavMaxBytes = 1000;
    u.clamavOnError = 'reject';
    const over = await up('files/over.txt', Buffer.alloc(2000, 'b'), 'text/plain');
    assert.equal(over.statusCode, 422);
    assert.equal(over.json().error, 'scan_unavailable');
    u.clamavMaxBytes = 25 * 1024 * 1024;

    // ClamAV down.
    await clam.close();
    const down = await up('files/down.txt', 'text', 'text/plain');
    assert.equal(down.statusCode, 422, 'reject: refused while the scan can not run');
    assert.equal(down.json().error, 'scan_unavailable');
    u.clamavOnError = 'allow';
    const ip2 = newIp();
    assert.equal((await up('files/down.txt', 'text', 'text/plain', ip2)).statusCode, 200, 'allow: stored unscanned');
    assert.equal((await events(ip2))[0].kind, 'av_unavailable');
    const f = (await findings()).find((x) => x.id === 'virus-scan-unavailable');
    assert.ok(f, 'the posture audit reports the outage');
    assert.match(f.detail, /stored without a scan/);

    // Stored that way, it waits for a scan: a signed link (anyone but its owner) gets 423.
    const row = async (name: string) =>
      (
        await s.ctx.db.query(
          `SELECT scan_status, scan_note FROM storage.objects WHERE bucket_id = 'files' AND name = $1`,
          [name],
        )
      ).rows[0];
    assert.equal((await row('down.txt')).scan_status, 'pending');
    const signed = async (name: string) => {
      const r = await s.app.inject({
        method: 'POST',
        url: `/storage/v1/object/sign/files/${name}`,
        headers: { apikey: service },
        payload: { expiresIn: 60 },
      });
      return s.app.inject({ method: 'GET', url: r.json().signedURL });
    };
    const waiting = await signed('down.txt');
    assert.equal(waiting.statusCode, 423, waiting.body);
    assert.equal(waiting.json().error, 'scan_pending');
    // The service key still reads it.
    const own = await s.app.inject({
      method: 'GET',
      url: '/storage/v1/object/authenticated/files/down.txt',
      headers: { apikey: service },
    });
    assert.equal(own.statusCode, 200, own.body);
    // A file with malware stored during the outage too.
    assert.equal((await up('files/later-bad.txt', EICAR, 'text/plain')).statusCode, 200);
    assert.equal((await row('later-bad.txt')).scan_status, 'pending');

    // ClamAV is back: the rescan clears the clean file and withholds the infected one.
    const back = await fakeClamd();
    u.clamav = back.address;
    try {
      const done = await s.storage.rescanPending(10);
      assert.deepEqual(done, { checked: 2, clean: 1, infected: 1 });
      assert.equal((await row('down.txt')).scan_status, null);
      assert.equal((await signed('down.txt')).statusCode, 200);
      assert.equal((await row('later-bad.txt')).scan_status, 'infected');
      const infected = await signed('later-bad.txt');
      assert.equal(infected.statusCode, 423);
      assert.equal(infected.json().error, 'malware_detected');
      // Nothing left to rescan.
      assert.deepEqual(await s.storage.rescanPending(10), { checked: 0, clean: 0, infected: 0 });
    } finally {
      await back.close();
    }
  } finally {
    await clam.close().catch(() => {});
    u.clamav = '';
    u.clamavOnError = 'allow';
  }

  // A scanner that never answers: the timeout applies.
  const hang = await fakeClamd('hang');
  u.clamav = hang.address;
  u.clamavTimeoutMs = 300;
  u.clamavOnError = 'reject';
  try {
    const r = await up('files/slow.txt', 'text', 'text/plain');
    assert.equal(r.statusCode, 422);
    assert.match(r.json().message, /no answer from ClamAV within 300 ms/);
  } finally {
    await hang.close();
    u.clamav = '';
    u.clamavTimeoutMs = 30_000;
    u.clamavOnError = 'allow';
  }
});

test('request bodies are inspected whole up to SENTINEL_INSPECT_BYTES; longer ones per SENTINEL_LARGE_BODIES', async () => {
  const login = (password: string, ip = newIp()) =>
    s.app.inject({
      method: 'POST',
      url: '/auth/v1/token?grant_type=password',
      headers: { apikey: service },
      payload: { email: 'pad@example.com', password },
      remoteAddress: ip,
    });
  const attack = "x'; SELECT pg_sleep(10) --";
  // Padding past the old 64 KiB cut-off no longer hides the payload.
  assert.equal((await login(`${'a'.repeat(100 * 1024)} ${attack}`)).statusCode, 403);
  assert.notEqual((await login('a'.repeat(100 * 1024))).statusCode, 403);

  const cfg = s.ctx.cfg.sentinel;
  cfg.inspectBytes = 8192;
  try {
    // inspect: the start and the end are inspected, and the request is logged.
    const ip = newIp();
    assert.equal((await login(`${'a'.repeat(20_000)} ${attack}`, ip)).statusCode, 403, 'payload at the end');
    assert.equal((await login(`${attack} ${'a'.repeat(20_000)}`)).statusCode, 403, 'payload at the start');
    const ip2 = newIp();
    const mid = await login(`${'a'.repeat(10_000)} ${attack} ${'a'.repeat(10_000)}`, ip2);
    assert.notEqual(mid.statusCode, 403, 'the middle of a long body is not inspected');
    assert.ok((await events(ip2)).some((e) => e.kind === 'body_partly_inspected'));
    assert.ok((await findings()).some((f) => f.id === 'large-bodies-partly-inspected'));

    // reject: refused whole.
    cfg.largeBodies = 'reject';
    const ip3 = newIp();
    const r = await login('a'.repeat(20_000), ip3);
    assert.equal(r.statusCode, 413);
    assert.equal(r.json().error, 'body_too_large');
    assert.equal((await events(ip3))[0].kind, 'body_too_large');
  } finally {
    cfg.inspectBytes = 256 * 1024;
    cfg.largeBodies = 'inspect';
  }
});

test('posture audit: a proxy BautaBase does not trust, and TRUST_PROXY=true reachable from the internet', async () => {
  assert.ok(!(await findings()).some((f) => f.id.startsWith('proxy-')));
  const via = (peer: string, n: number) =>
    Promise.all(
      Array.from({ length: n }, (_, i) =>
        s.app.inject({
          method: 'GET',
          url: '/health',
          headers: { 'x-forwarded-for': `198.51.100.${i + 1}` },
          remoteAddress: peer,
        }),
      ),
    );
  await via('10.9.9.9', 200);
  const f = (await findings()).find((x) => x.id === 'proxy-not-trusted');
  assert.ok(f);
  assert.match(f.detail, /came from 10\.9\.9\.9/);

  const cfg = s.ctx.cfg.sentinel;
  cfg.trustProxy = true;
  try {
    await via('203.0.113.7', 6);
    const g = (await findings()).find((x) => x.id === 'proxy-trust-spoofable');
    assert.ok(g);
    assert.match(g.detail, /203\.0\.113\.7/);
  } finally {
    cfg.trustProxy = false;
  }
});

test('TRUST_PROXY with a range list or a hop count: the client address comes from trusted proxies only', async () => {
  const seen = async (trust: string, peer: string, xff: string) => {
    const t = await freshServer(`${DB}_proxy`, { TRUST_PROXY: trust, SENTINEL_STORE: 'memory' });
    try {
      await t.app.inject({
        method: 'GET',
        url: '/wp-login.php',
        headers: { 'x-forwarded-for': xff },
        remoteAddress: peer,
      });
      await t.ctx.sentinel.flush();
      const { rows } = await t.ctx.db.query(`SELECT ip FROM sentinel.events ORDER BY id DESC LIMIT 1`);
      return rows[0].ip as string;
    } finally {
      await t.close();
    }
  };
  // The proxy is in the trusted range: the address it reports is used.
  assert.equal(await seen('10.0.0.0/8', '10.2.3.4', '198.51.100.20'), '198.51.100.20');
  // A client outside the range can't pick its address.
  assert.equal(await seen('10.0.0.0/8', '203.0.113.50', '198.51.100.21'), '203.0.113.50');
  // One hop: the address the nearest proxy added, not what the client put before it.
  assert.equal(await seen('1', '10.2.3.4', '1.2.3.4, 198.51.100.22'), '198.51.100.22');
  process.env.TRUST_PROXY = '';
});

test('TRUST_PROXY_SECRET: forwarded addresses count only from the proxy that sends the secret', async () => {
  const secret = 'proxy-secret-for-the-test-0123456789';
  const t = await freshServer(`${DB}_proxy_secret`, {
    TRUST_PROXY: 'true',
    TRUST_PROXY_SECRET: secret,
    SENTINEL_STORE: 'memory',
  });
  const seen = async (headers: Record<string, string>) => {
    await t.app.inject({ method: 'GET', url: '/wp-login.php', headers, remoteAddress: '172.30.0.9' });
    await t.ctx.sentinel.flush();
    const { rows } = await t.ctx.db.query(`SELECT ip FROM sentinel.events ORDER BY id DESC LIMIT 1`);
    return rows[0].ip as string;
  };
  try {
    // Caddy, with the secret: the client address it reports is used.
    assert.equal(await seen({ 'x-forwarded-for': '198.51.100.30', 'x-bauta-proxy-secret': secret }), '198.51.100.30');
    // Another container on the same network, without it (or with a wrong one), can't pick an address.
    assert.equal(await seen({ 'x-forwarded-for': '198.51.100.31' }), '172.30.0.9');
    assert.equal(await seen({ 'x-forwarded-for': '198.51.100.32', 'x-bauta-proxy-secret': 'wrong' }), '172.30.0.9');
  } finally {
    await t.close();
    process.env.TRUST_PROXY = '';
    process.env.TRUST_PROXY_SECRET = '';
  }
});

test('a Studio sign-in with the service key is audited, raised, and a posture finding; so are legacy keys', async () => {
  const before = await findings();
  assert.ok(
    before.some((x) => x.id === 'legacy-keys-enabled'),
    'the legacy JWT keys are on by default',
  );
  assert.ok(!before.some((x) => x.id === 'studio-service-key-sign-in'));
  const r = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/me/sign-in',
    headers: { apikey: service },
    payload: {},
  });
  assert.equal(r.statusCode, 200, r.body);
  const row = (
    await s.ctx.db.query(`SELECT detail FROM bauta.audit_log WHERE action = 'studio.sign_in' ORDER BY id DESC LIMIT 1`)
  ).rows[0];
  assert.equal(row.detail.credential, 'service_key');
  const f = (await findings()).find((x) => x.id === 'studio-service-key-sign-in');
  assert.ok(f, 'flagged');
  assert.match(f!.detail, /1 sign-in/);
  // Without a valid key nothing is recorded.
  assert.equal(
    (await s.app.inject({ method: 'POST', url: '/admin/v1/me/sign-in', headers: { apikey: 'nope' }, payload: {} }))
      .statusCode,
    401,
  );
});
