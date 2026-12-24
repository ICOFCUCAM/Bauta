import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer as httpServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import type { Server } from '../../src/server.js';
import { readTar } from '../../src/backup/tar.js';
import { freshServer, newIp } from './helpers.js';
import { startFakeS3, type FakeS3 } from './fake-s3.js';

/** Observability (design 07): logs, statistics, traces, dashboards, alerts, drains, health, status, bundle. */
const DB = 'bauta_test_observability';
let s: Server;
let anon: string;
let service: string;
let hits: { path: string; headers: IncomingMessage['headers']; body: string }[] = [];
let sink: HttpServer;
let sinkUrl: string;
let failSink = false;
let fake: FakeS3;

before(async () => {
  sink = httpServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      hits.push({ path: req.url!, headers: req.headers, body });
      if (failSink) return res.writeHead(503).end('down');
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', () => r()));
  sinkUrl = `http://127.0.0.1:${(sink.address() as { port: number }).port}`;
  fake = await startFakeS3('logs');
  s = await freshServer(DB, {
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
    PAGERDUTY_EVENTS_URL: `${sinkUrl}/pagerduty`,
    STATUS_PAGE: 'true',
    LOG_DRAIN_SETTLE_SECONDS: '0',
    TRACE_SAMPLE_RATE: '0',
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  sink.close();
  await fake.close();
});

const req = (
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
) =>
  s.app.inject({
    method,
    url,
    headers: { apikey: service, ...headers },
    payload: payload as string,
    remoteAddress: newIp(),
  });
const flush = async () => {
  await s.telemetry.flush();
  await s.telemetry.flushRollups();
};

test('every request is logged with its service, status, timing and identity; credentials in URLs are redacted', async () => {
  const signup = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email: 'obs@example.com', password: 'observable pass' },
    remoteAddress: '10.9.9.9',
  });
  assert.equal(signup.statusCode, 200, signup.body);
  for (let i = 0; i < 3; i++)
    await s.app.inject({
      method: 'POST',
      url: '/auth/v1/token?grant_type=password',
      headers: { apikey: anon },
      payload: { email: 'obs@example.com', password: 'wrong' },
      remoteAddress: newIp(),
    });
  await s.app.inject({ url: `/rest/v1/nope?apikey=${anon}`, remoteAddress: newIp() });
  await flush();

  const logs = (await req('GET', '/admin/v1/logs?service=auth')).json();
  assert.ok(logs.some((l: { event: string; status: number }) => l.event === 'auth.signup' && l.status === 200));
  const failed = logs.filter(
    (l: { event: string; status: number }) => l.event === 'auth.login.password' && l.status === 400,
  );
  assert.equal(failed.length, 3, JSON.stringify(logs.map((l: { event: string }) => l.event)));
  assert.ok(failed.every((l: { level: string; duration_ms: number }) => l.level === 'warn' && l.duration_ms >= 0));
  const mine = (await req('GET', '/admin/v1/logs?ip=10.9.9.9')).json();
  assert.equal(mine.length, 1);
  const redacted = (await req('GET', '/admin/v1/logs?q=apikey')).json();
  assert.ok(
    redacted.length >= 1 &&
      redacted.every((l: { path: string }) => l.path.includes('apikey=[redacted]') && !l.path.includes(anon)),
  );
  // Filters: status class, level (and worse), request id.
  assert.ok(
    (await req('GET', '/admin/v1/logs?status=4xx'))
      .json()
      .every((l: { status: number }) => l.status >= 400 && l.status < 500),
  );
  const warn = (await req('GET', '/admin/v1/logs?level=warn')).json();
  assert.ok(warn.length >= 4 && warn.every((l: { level: string }) => l.level === 'warn' || l.level === 'error'));
  const one = (await req('GET', `/admin/v1/logs?request_id=${signup.headers['x-request-id']}`)).json();
  assert.equal(one.length, 1);
  // Paging and live tail.
  const page = (await req('GET', '/admin/v1/logs?limit=2')).json();
  const older = (await req('GET', `/admin/v1/logs?limit=2&before_id=${page[1].id}`)).json();
  assert.ok(older[0].id < page[1].id);
  const newer = (await req('GET', `/admin/v1/logs?after_id=${older[1].id}&limit=1000`)).json();
  assert.ok(newer[0].id > older[1].id && newer.length >= 3);
});

test('exports, histograms and request statistics with latency percentiles', async () => {
  const csv = await req('GET', '/admin/v1/logs/export?service=auth&format=csv');
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body.split('\n')[0], /^at,service,level,event/);
  const nd = await req('GET', '/admin/v1/logs/export?service=auth&format=ndjson');
  assert.ok(
    nd.body
      .trim()
      .split('\n')
      .every((l) => JSON.parse(l).service === 'auth'),
  );
  const hist = (await req('GET', '/admin/v1/logs/histogram?range=1h')).json();
  assert.ok(hist.some((h: { level: string; n: number }) => h.level === 'warn' && h.n >= 3));

  const ov = (await req('GET', '/admin/v1/observability/overview?range=1h')).json();
  assert.ok(ov.totals.requests >= 5);
  assert.ok(ov.totals.latency.p50 !== null && ov.totals.latency.p99 >= ov.totals.latency.p50);
  assert.ok(ov.services.some((x: { service: string }) => x.service === 'auth'));
  assert.ok('requests' in ov.previous, 'the previous period, for comparison');
  const auth = (await req('GET', '/admin/v1/observability/services/auth?range=1h')).json();
  const tokenRoute = auth.routes.find((r: { route: string }) => r.route === '/auth/v1/token?grant_type=password');
  assert.equal(tokenRoute.requests, 3);
  assert.ok(tokenRoute.p95 >= tokenRoute.p50);
  assert.equal((await req('GET', '/admin/v1/observability/services/nope')).statusCode, 400);

  const a = (await req('GET', '/admin/v1/observability/auth?range=24h')).json();
  assert.equal(a.signups.succeeded, 1);
  assert.equal(a.failed_logins, 3);
  assert.equal(a.funnel.signed_up, 1);
  assert.ok(a.active.total >= 1);
});

test('traces: a traced request records its database queries; incoming traceparent is continued', async () => {
  const traceId = 'a'.repeat(32);
  const r = await req('GET', '/admin/v1/overview', undefined, {
    'x-bauta-trace': '1',
    traceparent: `00-${traceId}-${'b'.repeat(16)}-01`,
  });
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers.traceparent), new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
  await flush();
  const t = (await req('GET', `/admin/v1/traces/${traceId}`)).json();
  // The request span's parent is the caller's span (W3C trace context).
  const root = t.spans.find((x: { parent_id: string | null }) => x.parent_id === 'b'.repeat(16));
  assert.equal(root.name, 'GET /admin/v1/overview');
  assert.ok(root.attrs.db_queries >= 4, JSON.stringify(root.attrs));
  // The same trace by request id.
  const byRequest = (await req('GET', `/admin/v1/traces/${r.headers['x-request-id']}`)).json();
  assert.equal(byRequest.trace_id, traceId);
  assert.equal((await req('GET', '/admin/v1/traces/does-not-exist')).statusCode, 404);
});

test('metrics: samples, the metrics API, database, realtime, infrastructure and usage dashboards', async () => {
  const points = await s.sampler.sample();
  const names = new Set(points.map((p) => p.name));
  for (const n of [
    'process_cpu_percent',
    'process_memory_rss_bytes',
    'event_loop_delay_p99_ms',
    'db_pool_total',
    'disk_free_percent',
    'realtime_connections',
    'db_connections_total',
    'db_size_bytes',
    'auth_users',
  ])
    assert.ok(names.has(n), `${n} sampled`);
  const list = (await req('GET', '/admin/v1/observability/metrics')).json();
  assert.ok(list.some((m: { name: string }) => m.name === 'db_size_bytes'));
  const series = (
    await req('GET', '/admin/v1/observability/metrics?name=disk_free_percent&labels={"dir":"storage"}&range=1h')
  ).json();
  assert.ok(series.points.length >= 1 && series.points[0].value > 0);
  const db = (await req('GET', '/admin/v1/observability/database?range=1h')).json();
  assert.ok(db.series.db_size_bytes.length >= 1);
  assert.ok(Array.isArray(db.connections) && 'available' in db.statements);
  const infra = (await req('GET', '/admin/v1/observability/infrastructure?range=1h')).json();
  assert.ok(infra.nodes.length >= 1 && infra.nodes[0].alive);
  assert.ok(infra.series.process_cpu_percent.length >= 1);
  assert.ok(
    (await req('GET', '/admin/v1/observability/realtime?range=1h')).json().series.realtime_connections.length >= 1,
  );
  assert.ok(Array.isArray((await req('GET', '/admin/v1/observability/functions?range=1h')).json().functions));
  const usage = (await req('GET', '/admin/v1/usage')).json();
  assert.ok(usage.requests >= 5 && usage.database_bytes > 0 && usage.total_users === 1);
  assert.equal((await req('GET', '/admin/v1/usage?month=bad')).statusCode, 400);
});

test('storage report: bytes and objects per bucket, upload and download volume, errors, image cache', async () => {
  const auth = { authorization: `Bearer ${service}` };
  assert.equal((await req('POST', '/storage/v1/bucket', { id: 'pics', name: 'pics' }, auth)).statusCode, 200);
  for (const [name, body] of [
    ['a.txt', 'x'.repeat(1000)],
    ['b.txt', 'y'.repeat(500)],
  ])
    assert.equal(
      (await req('POST', `/storage/v1/object/pics/${name}`, body, { ...auth, 'content-type': 'text/plain' }))
        .statusCode,
      200,
    );
  assert.equal((await req('GET', '/storage/v1/object/pics/a.txt', undefined, auth)).statusCode, 200);
  assert.equal((await req('GET', '/storage/v1/object/pics/missing.txt', undefined, auth)).statusCode, 404);
  await s.storageLog.flush();
  // Image renders say whether the transformation cache served them (x-transform-cache). The report's
  // window ends at the server's clock and these rows take the database's, which in CI's container can
  // be a little ahead: they are dated a minute back, well inside the hour.
  await s.ctx.db.query(`
    INSERT INTO storage.access_log (at, request_id, method, operation, bucket_id, name, status, bytes_in, bytes_out, duration_ms, cache)
    VALUES (now() - interval '1 minute', 'r1', 'GET', 'render', 'pics', 'p.png', 200, 0, 300, 40, 'miss'),
           (now() - interval '1 minute', 'r2', 'GET', 'render', 'pics', 'p.png', 200, 0, 300, 2, 'hit'),
           (now() - interval '1 minute', 'r3', 'GET', 'render', 'pics', 'p.png', 200, 0, 300, 2, 'hit'),
           (now() - interval '1 minute', 'r4', 'GET', 'download', 'pics', 'a.txt', 503, 0, 0, 5, NULL)`);
  const r = await req('GET', '/admin/v1/observability/storage?range=1h');
  assert.equal(r.statusCode, 200, r.body);
  const st = r.json();
  const pics = st.buckets.find((b: { bucket: string }) => b.bucket === 'pics');
  assert.equal(pics.objects, 2);
  assert.equal(pics.bytes, 1500);
  assert.equal(pics.bytes_uploaded, 1500);
  assert.ok(pics.bytes_downloaded >= 1000 + 900, JSON.stringify(pics));
  assert.equal(st.totals.bytes_uploaded, 1500);
  assert.equal(st.totals.errors, 1);
  assert.ok(st.totals.client_errors >= 1);
  assert.ok(st.totals.error_rate > 0 && st.totals.error_rate < 1);
  assert.deepEqual(st.totals.transform_cache, { hits: 2, renders: 3, hit_rate: 2 / 3 });
  assert.equal(
    st.series.reduce((n: number, x: { uploads: number }) => n + x.uploads, 0),
    2,
  );
  assert.equal(
    st.series.reduce((n: number, x: { transform_hits: number }) => n + x.transform_hits, 0),
    2,
  );
  const up = st.operations.find((o: { operation: string }) => o.operation === 'upload');
  assert.equal(up.requests, 2);
  assert.equal((await req('GET', '/admin/v1/observability/storage?range=1y')).statusCode, 400);
});

test('webhook analytics: per-destination success, latency and the queue', async () => {
  await s.ctx.db.query(`CREATE TABLE public.orders (id serial PRIMARY KEY, total int)`);
  await s.ctx.schema.load();
  const ok = await req('POST', '/webhooks/v1/hooks', {
    name: 'good',
    url: `${sinkUrl}/hook`,
    table: 'orders',
    events: ['INSERT'],
  });
  assert.equal(ok.statusCode, 200, ok.body);
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (1), (2)`);
  await s.webhooks.tick();
  for (let i = 0; i < 50 && hits.filter((h) => h.path === '/hook').length < 2; i++)
    await new Promise((r) => setTimeout(r, 100));
  await flush();
  const w = (await req('GET', '/admin/v1/observability/webhooks?range=1h')).json();
  const good = w.destinations.find((d: { name: string }) => d.name === 'good');
  assert.equal(good.delivered, 2, JSON.stringify(w));
  assert.equal(good.success_rate, 1);
  assert.ok(good.p50_ms !== null);
  assert.equal(good.host, new URL(sinkUrl).host);
  assert.ok('waiting' in w.queue);
  const logged = (await req('GET', '/admin/v1/logs?service=webhooks')).json();
  assert.ok(logged.some((l: { event: string }) => l.event === 'webhook.delivered'));
});

test('alerts: a rule fires, notifies every channel (signed), and resolves', async () => {
  hits = [];
  const mk = async (body: Record<string, unknown>) => {
    const r = await req('POST', '/admin/v1/alerts/channels', body);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const hook = await mk({ name: 'ops webhook', kind: 'webhook', target: `${sinkUrl}/alerts` });
  assert.ok(hook.signing_secret, 'the webhook secret is shown once');
  const slack = await mk({ name: 'slack', kind: 'slack', target: `${sinkUrl}/slack` });
  const pd = await mk({ name: 'pager', kind: 'pagerduty', target: 'R0UTINGKEY0123456789ABCDEF' });
  const mail = await mk({ name: 'mail', kind: 'email', target: 'oncall@example.com' });
  assert.equal(
    (await req('POST', '/admin/v1/alerts/channels', { name: 'x', kind: 'slack', target: 'not a url' })).statusCode,
    400,
  );
  assert.ok(!(await req('GET', '/admin/v1/alerts/channels')).body.includes('/slack'), 'targets are never returned');
  assert.equal((await req('POST', `/admin/v1/alerts/channels/${slack.id}/test`)).statusCode, 200);
  assert.match(hits.at(-1)!.body, /Test alert/);

  const rule = (
    await req('POST', '/admin/v1/alerts/rules', {
      name: 'Password guessing',
      kind: 'failed_logins',
      threshold: 2,
      window_min: 30,
      severity: 'critical',
      channels: [hook.id, slack.id, pd.id, mail.id],
      public: true,
    })
  ).json();
  await flush();
  hits = [];
  let ev = (await req('POST', '/admin/v1/alerts/evaluate')).json();
  assert.equal(ev.opened.length, 1, JSON.stringify(ev));
  const signed = hits.find((h) => h.path === '/alerts')!;
  const [, t, v1] = /t=(\d+),v1=([0-9a-f]{64})/.exec(String(signed.headers['x-bauta-signature']))!;
  assert.equal(createHmac('sha256', hook.signing_secret).update(`${t}.${signed.body}`).digest('hex'), v1);
  assert.equal(JSON.parse(signed.body).type, 'alert.firing');
  assert.match(hits.find((h) => h.path === '/slack')!.body, /CRITICAL: Password guessing/);
  const page = JSON.parse(hits.find((h) => h.path === '/pagerduty')!.body);
  assert.equal(page.event_action, 'trigger');
  assert.equal(page.routing_key, 'R0UTINGKEY0123456789ABCDEF');
  assert.ok(s.ctx.auth.mailer.outbox.some((m) => m.to === 'oncall@example.com' && /Password guessing/.test(m.subject)));
  // Still firing: no second notification.
  hits = [];
  ev = (await req('POST', '/admin/v1/alerts/evaluate')).json();
  assert.equal(ev.opened.length, 0);
  assert.equal(hits.length, 0);
  const open = (await req('GET', '/admin/v1/alerts/incidents?open=true')).json();
  assert.equal(open.length, 1);
  assert.equal(open[0].last_value, 3);
  // The public status page shows it.
  const status = await s.app.inject({ url: '/status.json' });
  assert.equal(status.json().status, 'degraded');
  assert.equal(status.json().incidents[0].title, 'Password guessing');
  const html = await s.app.inject({ url: '/status' });
  assert.match(html.body, /Password guessing/);
  assert.match(String(html.headers['content-security-policy']), /default-src 'none'/);

  await req('PUT', `/admin/v1/alerts/rules/${rule.id}`, { threshold: 100 });
  ev = (await req('POST', '/admin/v1/alerts/evaluate')).json();
  assert.equal(ev.resolved.length, 1);
  assert.equal(JSON.parse(hits.find((h) => h.path === '/pagerduty')!.body).event_action, 'resolve');
  await flush();
  const logs = (await req('GET', '/admin/v1/logs?event=alert.*')).json();
  assert.deepEqual(logs.map((l: { event: string }) => l.event).sort(), ['alert.firing', 'alert.resolved']);
});

test('log drains: HTTP (signed), Loki, OTLP, Datadog and S3 receive the log; filters and recovery', async () => {
  hits = [];
  const mk = async (body: Record<string, unknown>) => {
    const r = await req('POST', '/admin/v1/log-drains', body);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const http = await mk({
    name: 'archive',
    kind: 'http',
    config: { url: `${sinkUrl}/ndjson` },
    secret: 'drain-secret',
    services: ['auth'],
    min_level: 'warn',
  });
  await mk({ name: 'loki', kind: 'loki', config: { url: `${sinkUrl}/loki` }, secret: 'tok' });
  await mk({ name: 'otel', kind: 'otlp', config: { url: `${sinkUrl}/otel` } });
  await mk({ name: 'dd', kind: 'datadog', config: { url: `${sinkUrl}/dd` }, secret: 'dd-key' });
  await mk({
    name: 'bucket',
    kind: 's3',
    config: { endpoint: fake.url, bucket: 'logs', access_key_id: fake.accessKeyId, prefix: 'bauta/' },
    secret: fake.secretAccessKey,
  });
  assert.equal(
    (await req('POST', '/admin/v1/log-drains', { name: 'x', kind: 'datadog', config: {} })).statusCode,
    400,
    'secret required',
  );
  // New drains start from now; then produce matching and non-matching entries.
  for (let i = 0; i < 2; i++)
    await s.app.inject({
      method: 'POST',
      url: '/auth/v1/token?grant_type=password',
      headers: { apikey: anon },
      payload: { email: 'obs@example.com', password: 'nope' },
      remoteAddress: newIp(),
    });
  await req('GET', '/admin/v1/overview');
  await flush();
  await s.drains.shipAll();

  const nd = hits.filter((h) => h.path === '/ndjson');
  assert.equal(nd.length, 1);
  const lines = nd[0].body
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 2, 'only auth warnings');
  assert.ok(lines.every((l) => l.service === 'auth' && l.level === 'warn'));
  const [, ts, sig] = /t=(\d+),v1=([0-9a-f]{64})/.exec(String(nd[0].headers['x-bauta-signature']))!;
  assert.equal(createHmac('sha256', 'drain-secret').update(`${ts}.${nd[0].body}`).digest('hex'), sig);
  const loki = JSON.parse(hits.find((h) => h.path === '/loki/loki/api/v1/push')!.body);
  assert.ok(loki.streams.some((st: { stream: { service: string } }) => st.stream.service === 'auth'));
  const otel = JSON.parse(hits.find((h) => h.path === '/otel/v1/logs')!.body);
  assert.ok(otel.resourceLogs[0].scopeLogs[0].logRecords.length >= 3);
  const dd = hits.find((h) => h.path === '/dd')!;
  assert.equal(dd.headers['dd-api-key'], 'dd-key');
  const keys = [...fake.objects.keys()].filter((k) => k.startsWith('bauta/') && k.endsWith('.ndjson.gz'));
  assert.equal(keys.length, 1);
  assert.ok(gunzipSync(fake.objects.get(keys[0])!.body).toString().includes('"service":"auth"'));

  // Nothing new: nothing sent. A failing destination keeps its place and catches up.
  hits = [];
  await s.drains.shipAll();
  assert.equal(hits.length, 0);
  failSink = true;
  await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=password',
    headers: { apikey: anon },
    payload: { email: 'obs@example.com', password: 'again' },
    remoteAddress: newIp(),
  });
  await flush();
  await s.drains.shipAll();
  const list = (await req('GET', '/admin/v1/log-drains')).json();
  const archive = list.find((d: { id: string }) => d.id === http.id);
  assert.match(archive.last_error, /503/);
  assert.ok(!JSON.stringify(list).includes('drain-secret'), 'secrets are never returned');
  failSink = false;
  hits = [];
  await s.drains.shipAll();
  const again = hits.filter((h) => h.path === '/ndjson');
  assert.equal(again.length, 1);
  assert.equal(again[0].body.trim().split('\n').length, 1, 'the missed entry, once');
  assert.equal((await req('POST', `/admin/v1/log-drains/${http.id}/test`)).statusCode, 200);
});

test('health score, advisors, and the support bundle', async () => {
  const h = (await req('GET', '/admin/v1/health')).json();
  assert.ok(h.score >= 0 && h.score <= 100);
  assert.ok(h.checks.some((c: { id: string }) => c.id === 'backups'));
  assert.ok(h.checks.some((c: { id: string }) => c.id === 'diagnostics'));
  assert.ok(Array.isArray(h.advice));

  await s.ctx.db.query(
    `CREATE TABLE public.customers (id serial PRIMARY KEY); CREATE TABLE public.invoices (id serial PRIMARY KEY, customer_id int REFERENCES public.customers(id))`,
  );
  const p = (await req('GET', '/admin/v1/observability/performance')).json();
  const fk = p.items.find(
    (i: { kind: string; table: string }) => i.kind === 'unindexed_foreign_key' && i.table === 'invoices',
  );
  assert.ok(fk, JSON.stringify(p.items));
  assert.equal(fk.sql, 'CREATE INDEX CONCURRENTLY ON invoices (customer_id);');

  const b = await req('GET', '/admin/v1/support-bundle');
  assert.equal(b.statusCode, 200);
  assert.equal(b.headers['content-type'], 'application/gzip');
  const files: Record<string, string> = {};
  await readTar(
    (async function* () {
      yield gunzipSync(b.rawPayload);
    })(),
    async (name, data) => {
      files[name] = data.toString();
    },
  );
  for (const f of [
    'manifest.json',
    'config.json',
    'diagnostics.json',
    'health.json',
    'database.json',
    'logs-warnings-and-errors.ndjson',
  ])
    assert.ok(files[`bauta-support/${f}`] !== undefined, f);
  const all = Object.values(files).join('\n');
  assert.ok(!all.includes(s.ctx.cfg.jwtSecret), 'no JWT secret');
  assert.match(files['bauta-support/config.json'], /"jwtSecret": "\[redacted\]"/);
  assert.ok(!all.includes('10.9.9.9'), 'IP addresses are hashed');
});

test('permissions: dashboards need metrics:read, logs need logs:read, alert changes need alerts:write', async () => {
  const tok = async (scopes: string[]) =>
    (await req('POST', '/admin/v1/tokens', { name: `t-${scopes.join('-')}`, scopes })).json().token;
  const metricsOnly = await tok(['metrics:read']);
  assert.equal(
    (await req('GET', '/admin/v1/observability/overview', undefined, { apikey: metricsOnly })).statusCode,
    200,
  );
  assert.equal((await req('GET', '/admin/v1/logs', undefined, { apikey: metricsOnly })).statusCode, 403);
  assert.equal(
    (
      await req(
        'POST',
        '/admin/v1/alerts/rules',
        { name: 'x', kind: 'error_rate', threshold: 1 },
        { apikey: metricsOnly },
      )
    ).statusCode,
    403,
  );
  const logs = await tok(['logs:read']);
  assert.equal((await req('GET', '/admin/v1/logs', undefined, { apikey: logs })).statusCode, 200);
  assert.equal((await req('GET', '/admin/v1/support-bundle', undefined, { apikey: logs })).statusCode, 403);
});

test('Overview service tiles: function, delivery, workflow and database figures are measured, not estimated', async () => {
  const before = (await req('GET', '/admin/v1/observability/kpis?range=1h')).json();
  assert.equal(typeof before.functions.invocations, 'number');
  await s.ctx.db.query(`
    INSERT INTO bauta.function_logs (function, method, path, status, duration_ms, error) VALUES
      ('kpi-fn', 'GET', '/', 200, 10, NULL), ('kpi-fn', 'GET', '/', 200, 20, NULL),
      ('kpi-fn', 'GET', '/', 500, 30, 'boom'), ('kpi-fn', 'GET', '/', 200, 40, NULL);
    INSERT INTO bauta.webhooks (id, name, url, table_name, events, secret)
      VALUES ('00000000-0000-0000-0000-0000000000cc', 'kpi-hook', 'https://hooks.example.com/k', 'x', '{INSERT}', 'kpi-secret');
    INSERT INTO bauta.webhook_deliveries (webhook_id, event, status) VALUES
      ('00000000-0000-0000-0000-0000000000cc', '{}', 'delivered'),
      ('00000000-0000-0000-0000-0000000000cc', '{}', 'dead');
    -- Old deliveries are outside the range and must not count.
    INSERT INTO bauta.webhook_deliveries (webhook_id, event, status, created_at) VALUES
      ('00000000-0000-0000-0000-0000000000cc', '{}', 'delivered', now() - interval '3 days');
  `);
  const k = (await req('GET', '/admin/v1/observability/kpis?range=1h')).json();
  assert.equal(k.functions.invocations - before.functions.invocations, 4);
  assert.equal(k.functions.errors - before.functions.errors, 1);
  assert.ok(k.functions.p95_ms >= 30, JSON.stringify(k.functions));
  assert.equal(k.events.deliveries - before.events.deliveries, 2);
  assert.equal(k.events.failed_deliveries - before.events.failed_deliveries, 1);
  assert.equal(typeof k.events.workflow_runs, 'number');
  assert.ok(
    k.database.cache_hit_percent === null || (k.database.cache_hit_percent >= 0 && k.database.cache_hit_percent <= 100),
  );
  assert.ok(k.database.wraparound_percent >= 0 && k.database.wraparound_percent < 100);
  assert.equal(k.database.replicas, 0);
  assert.equal(k.database.replica_lag_bytes, null);
  assert.equal(typeof k.auth.sign_ins, 'number');
  // A key without metrics:read may not read it.
  assert.equal(
    (await s.app.inject({ method: 'GET', url: '/admin/v1/observability/kpis', headers: { apikey: anon } })).statusCode,
    403,
  );
});
