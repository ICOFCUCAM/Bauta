import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import { WebSocket } from 'ws';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

// M3.4: the request's trace is carried into Postgres (application_name), into the webhook
// deliveries its changes queue, and into Realtime joins; browsers may send traceparent (CORS);
// stored spans are exported over OTLP/HTTP to a collector.
let s: Server;
let key: string;
let sink: HttpServer;
let sinkUrl: string;
const collected: { resourceSpans: { resource: unknown; scopeSpans: { spans: Record<string, unknown>[] }[] }[] }[] = [];
const hooks: { headers: IncomingHttpHeaders }[] = [];
let collectorFails = 0;

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT = '00f067aa0ba902b7';
const sampled = (trace = TRACE) => `00-${trace}-${PARENT}-01`;

before(async () => {
  sink = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      if (req.url === '/v1/traces') {
        if (collectorFails > 0) {
          collectorFails--;
          res.statusCode = 503;
          return res.end('busy');
        }
        assert.equal(req.headers['x-collector-key'], 'k=1');
        collected.push(JSON.parse(b));
      } else hooks.push({ headers: req.headers });
      res.end('{}');
    });
  });
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', () => r()));
  sinkUrl = `http://127.0.0.1:${(sink.address() as { port: number }).port}`;
  s = await freshServer('bauta_test_trace_propagation', {
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
    TRACE_SAMPLE_RATE: '0',
    OTEL_EXPORTER_OTLP_ENDPOINT: sinkUrl,
    // The OpenTelemetry header format: key=value, values URL-encoded.
    OTEL_EXPORTER_OTLP_HEADERS: 'x-collector-key=k%3D1',
    OTEL_SERVICE_NAME: 'bauta-test',
  });
  key = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.traced (id serial PRIMARY KEY, note text);
    GRANT ALL ON public.traced TO service_role;
    CREATE FUNCTION public.whoami() RETURNS text LANGUAGE sql AS $$ SELECT current_setting('application_name') $$;
    GRANT EXECUTE ON FUNCTION public.whoami() TO anon, service_role;
  `);
  await s.ctx.schema.load();
});
after(async () => {
  await s.close();
  sink.close();
  for (const k of [
    'WEBHOOK_ALLOW_PRIVATE_NETWORKS',
    'TRACE_SAMPLE_RATE',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_HEADERS',
    'OTEL_SERVICE_NAME',
  ])
    delete process.env[k];
});

test('browsers may send traceparent, and can read the one answered', async () => {
  const pre = await s.app.inject({
    method: 'OPTIONS',
    url: '/rest/v1/traced',
    headers: { origin: 'https://app.example', 'access-control-request-headers': 'traceparent' },
  });
  assert.match(String(pre.headers['access-control-allow-headers']), /(^|,)traceparent(,|$)/);
  assert.match(String(pre.headers['access-control-allow-headers']), /tracestate/);
  const r = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/',
    headers: { apikey: key, origin: 'https://app.example' },
  });
  assert.match(String(r.headers['access-control-expose-headers']), /Traceparent/);
});

test("a request's trace is in Postgres application_name inside its transaction", async () => {
  const r = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/rpc/whoami',
    headers: { apikey: key, traceparent: sampled(), 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(r.statusCode, 200, r.body);
  const ours = String(r.headers.traceparent).split('-')[2];
  assert.equal(r.json(), `bauta 00-${TRACE}-${ours}-01`);
  // Outside a request transaction it is the server's own.
  const plain = await s.ctx.db.query(`SELECT current_setting('application_name') AS a`);
  assert.ok(!String(plain.rows[0].a).includes(TRACE));
});

test('a webhook delivery continues the trace of the request whose change queued it', async () => {
  const created = await s.app.inject({
    method: 'POST',
    url: '/webhooks/v1/hooks',
    remoteAddress: newIp(),
    headers: { apikey: key },
    payload: { name: 'traced', table: 'traced', events: ['INSERT'], url: `${sinkUrl}/hook` },
  });
  assert.equal(created.statusCode, 200, created.body);
  const trace = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1';
  const ins = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/traced',
    headers: { apikey: key, traceparent: sampled(trace), 'content-type': 'application/json' },
    payload: { note: 'hello' },
  });
  assert.equal(ins.statusCode, 201, ins.body);
  const requestSpan = String(ins.headers.traceparent).split('-')[2];
  const row = await s.ctx.db.query(`SELECT traceparent FROM bauta.webhook_deliveries ORDER BY id DESC LIMIT 1`);
  assert.equal(row.rows[0].traceparent, `00-${trace}-${requestSpan}-01`);
  // A change made outside a request records none.
  await s.ctx.db.query(`INSERT INTO public.traced (note) VALUES ('from a job')`);
  assert.equal(
    (await s.ctx.db.query(`SELECT traceparent FROM bauta.webhook_deliveries ORDER BY id DESC LIMIT 1`)).rows[0]
      .traceparent,
    null,
  );

  await s.ctx.db.query(`UPDATE bauta.webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'`);
  await s.webhooks.tick();
  const withTrace = hooks.filter((h) => h.headers.traceparent);
  assert.equal(withTrace.length, 1, JSON.stringify(hooks.map((h) => h.headers.traceparent ?? null)));
  const [, t, span, flags] = String(withTrace[0].headers.traceparent).split('-');
  assert.equal(t, trace);
  assert.equal(flags, '01');
  assert.notEqual(span, requestSpan);
  await s.telemetry.flush();
  const stored = await s.ctx.db.query(
    `SELECT name, parent_id, service FROM bauta.spans WHERE trace_id = $1 AND span_id = $2`,
    [trace, span],
  );
  assert.deepEqual(stored.rows[0], { name: 'webhook traced', parent_id: requestSpan, service: 'webhooks' });
});

test('a Realtime join is a span in the trace of the request that opened the connection', async () => {
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  const port = (s.app.server.address() as { port: number }).port;
  const anon = await s.ctx.jwt.anonKey;
  const trace = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2';
  const ws = new WebSocket(`ws://127.0.0.1:${port}/realtime/v1/websocket?apikey=${anon}`, {
    headers: { traceparent: sampled(trace) },
  });
  const inbox: { type: string; id?: string }[] = [];
  ws.on('message', (m) => inbox.push(JSON.parse(m.toString())));
  const until = async (f: () => boolean) => {
    for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 30));
  };
  await until(() => inbox.some((m) => m.type === 'connected'));
  ws.send(JSON.stringify({ id: 'j1', type: 'join', topic: 'lobby' }));
  await until(() => inbox.some((m) => m.id === 'j1'));
  ws.close();
  await s.telemetry.flush();
  const spans = await s.ctx.db.query(
    `SELECT name, service, status FROM bauta.spans WHERE trace_id = $1 AND name LIKE 'realtime%'`,
    [trace],
  );
  assert.deepEqual(spans.rows, [{ name: 'realtime join lobby', service: 'realtime', status: 'ok' }]);
});

test('stored spans are exported to the OTLP collector, and kept for a retry when it fails', async () => {
  collectorFails = 1;
  const trace = 'cccccccccccccccccccccccccccccc33';
  const r = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/traced?select=id',
    headers: { apikey: key, traceparent: sampled(trace) },
  });
  assert.equal(r.statusCode, 200);
  await s.telemetry.flush();
  const exporter = s.otlp;
  await exporter.flush(); // the collector answers 503 once
  let st = (
    await s.app.inject({ method: 'GET', url: '/admin/v1/observability/trace-export', headers: { apikey: key } })
  ).json();
  assert.equal(st.enabled, true);
  assert.equal(st.endpoint, `${sinkUrl}/v1/traces`);
  assert.equal(st.failures, 1);
  assert.match(st.last_error, /503/);
  assert.ok(st.queued > 0);
  await exporter.flush();
  st = (
    await s.app.inject({ method: 'GET', url: '/admin/v1/observability/trace-export', headers: { apikey: key } })
  ).json();
  assert.equal(st.queued, 0);
  assert.ok(st.exported > 0);

  const spans = collected.flatMap((c) => c.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)));
  const ours = spans.filter((x) => x.traceId === trace);
  assert.ok(ours.length >= 1, JSON.stringify(spans.map((x) => x.name)));
  const root = ours.find((x) => x.parentSpanId === PARENT)!;
  assert.ok(root, 'the request span continues the caller’s span');
  assert.equal(root.kind, 2);
  assert.ok(BigInt(root.endTimeUnixNano as string) >= BigInt(root.startTimeUnixNano as string));
  const resource = JSON.stringify(collected[0].resourceSpans[0].resource);
  assert.match(resource, /"service.name","value":\{"stringValue":"bauta-test"\}/);
  // The webhook and Realtime spans from the earlier tests went too.
  assert.ok(spans.some((x) => x.name === 'webhook traced'));
  assert.ok(spans.some((x) => x.name === 'realtime join lobby'));
});
