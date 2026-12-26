import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { describeSchema } from '../../src/ai/assistant.js';
import { snapshot } from '../../src/schema/catalog.js';

/**
 * AI assistants (design 10), against a fake Messages API that replays scripted model turns and
 * records what BautaBase sent: the tool loop, the tools' results, the data policy, proposals, the
 * policy tester, and the request shape (model, effort, caching, fallbacks).
 */
const DB = 'bauta_test_ai';
let s: Server;
let service: string;
let fake: HttpServer;
let script: object[] = [];
const seen: { body: Record<string, unknown>; headers: IncomingMessage['headers'] }[] = [];

const turn = (content: object[], stop_reason = 'tool_use') => ({
  id: `msg_${Math.random().toString(36).slice(2)}`,
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content,
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
});
const use = (name: string, input: object) => ({
  type: 'tool_use',
  id: `toolu_${Math.random().toString(36).slice(2)}`,
  name,
  input,
});
const text = (t: string) => ({ type: 'text', text: t });

before(async () => {
  fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw);
      seen.push({ body, headers: req.headers });
      const next = script.shift();
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_test' });
      res.end(JSON.stringify(next ?? turn([text('done')], 'end_turn')));
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  const port = (fake.address() as { port: number }).port;
  s = await freshServer(DB, {
    AI_API_KEY: 'sk-test-not-real',
    AI_BASE_URL: `http://127.0.0.1:${port}`,
    AI_EFFORT: 'high',
  });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.notes (id int PRIMARY KEY, owner uuid NOT NULL, body text);
    COMMENT ON TABLE public.notes IS 'Private notes';
    INSERT INTO public.notes VALUES (1, '00000000-0000-0000-0000-000000000001', 'secret body'),
                                    (2, '00000000-0000-0000-0000-000000000002', 'other');
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.notes TO authenticated, anon;
  `);
});

after(async () => {
  await s.close();
  fake.close();
});

const chat = (payload: object, key = service) =>
  s.app.inject({ method: 'POST', url: '/admin/v1/ai/chat', headers: { apikey: key }, payload, remoteAddress: newIp() });

test('describeSchema is compact and complete', async () => {
  const d = describeSchema(await snapshot(s.ctx.db.pool));
  assert.match(d, /TABLE public\.notes -- Private notes \(~\d+ rows; RLS OFF\)/);
  assert.match(d, / {2}owner uuid NOT NULL/);
  assert.match(d, /CONSTRAINT notes_pkey PRIMARY KEY \(id\)/);
});

test('the tool loop: schema, a read-only query without row values, a proposal', async () => {
  seen.length = 0;
  script = [
    turn([text('Let me look.'), use('get_schema', {})]),
    turn([use('run_query', { sql: 'select body from public.notes' })]),
    turn([use('run_query', { sql: 'delete from public.notes' })]),
    turn([
      use('propose_change', {
        title: 'Protect notes',
        sql: 'ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;',
        explanation: 'Anyone can read every note.',
      }),
    ]),
    turn([text('Turn on RLS for **notes**.')], 'end_turn'),
  ];
  const r = await chat({
    messages: [{ role: 'user', content: 'Is my data safe?' }],
    mode: 'security',
    context: { table: 'public.notes' },
  });
  assert.equal(r.statusCode, 200, r.body);
  const j = r.json();
  assert.equal(j.reply, 'Let me look.\n\nTurn on RLS for **notes**.');
  assert.deepEqual(j.proposals, [
    {
      title: 'Protect notes',
      sql: 'ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;',
      explanation: 'Anyone can read every note.',
    },
  ]);
  assert.deepEqual(
    j.tools.map((t: { name: string; is_error: boolean }) => [t.name, t.is_error]),
    [
      ['get_schema', false],
      ['run_query', false],
      ['run_query', true],
      ['propose_change', false],
    ],
  );
  assert.equal(j.usage.input_tokens, 500);

  // The request shape.
  const first = seen[0].body as Record<string, any>;
  assert.equal(first.model, 'claude-opus-5-5');
  assert.equal(first.max_tokens, 16000);
  assert.deepEqual(first.output_config, { effort: 'high' });
  assert.deepEqual(first.cache_control, { type: 'ephemeral' });
  assert.equal(first.fallbacks, 'default');
  assert.match(String(seen[0].headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
  assert.equal(first.thinking, undefined, 'thinking is left to the model default (adaptive)');
  assert.equal(first.tool_choice, undefined);
  assert.match(first.system, /Review row level security/);
  assert.match(first.system, /does not share row values/);
  assert.ok(
    !first.tools.some((t: { name: string }) => t.name === 'test_policies'),
    'no policy tests outside policies mode',
  );
  assert.match(first.messages[0].content, /looking at the table public\.notes/);

  // Tool results went back, one message per turn; row values were withheld.
  const results = (i: number) => (seen[i].body as any).messages.at(-1).content;
  assert.match(results(1)[0].content, /TABLE public\.notes/);
  const q = JSON.parse(results(2)[0].content);
  assert.deepEqual(q, { columns: ['body'], row_count: 2, note: 'row values are not shared' });
  assert.ok(!JSON.stringify(seen).includes('secret body'), 'no row value ever reached the model');
  assert.equal(results(3)[0].is_error, true);
  assert.match(results(3)[0].content, /read-only/);
  assert.match(results(4)[0].content, /Proposed to the administrator/);
  // Nothing changed.
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.notes`)).rows[0].n, 2);
  const auditRow = (
    await s.ctx.db.query(`SELECT target, detail FROM bauta.audit_log WHERE action = 'ai.chat' ORDER BY id DESC LIMIT 1`)
  ).rows[0];
  assert.equal(auditRow.target, 'security');
  assert.deepEqual(auditRow.detail.proposals, ['Protect notes']);
});

test('read-only queries run as service_role: no internal schema, no server files', async () => {
  script = [
    turn([use('run_query', { sql: 'select * from bauta.access_tokens' })]),
    turn([use('run_query', { sql: "select pg_read_file('/etc/passwd')" })]),
    turn([use('explain_query', { sql: 'select * from public.notes where owner = gen_random_uuid()', analyze: true })]),
    turn([text('ok')], 'end_turn'),
  ];
  seen.length = 0;
  const r = (await chat({ messages: [{ role: 'user', content: 'x' }], mode: 'optimize' })).json();
  assert.deepEqual(
    r.tools.map((t: { is_error: boolean }) => t.is_error),
    [true, true, false],
  );
  const res = (i: number) => (seen[i].body as any).messages.at(-1).content[0].content;
  assert.match(res(1), /permission denied/);
  assert.match(res(2), /permission denied/);
  assert.match(res(3), /Seq Scan on notes/);
});

test('policies mode: test_policies proves policies in a rolled-back transaction', async () => {
  const setup = `ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON public.notes FOR SELECT TO authenticated USING (owner = auth.uid());`;
  script = [
    turn([
      use('test_policies', {
        setup,
        cases: [
          {
            name: 'owner sees own',
            role: 'authenticated',
            user_id: '00000000-0000-0000-0000-000000000001',
            sql: 'select * from public.notes',
            expect: '1 rows',
          },
          { name: 'anon sees nothing', role: 'anon', sql: 'select * from public.notes', expect: '0 rows' },
          {
            name: 'no writes',
            role: 'authenticated',
            user_id: '00000000-0000-0000-0000-000000000001',
            sql: 'delete from public.notes',
            expect: '0 rows',
          },
        ],
      }),
    ]),
    turn([text('All cases pass.')], 'end_turn'),
  ];
  seen.length = 0;
  const r = await chat({ messages: [{ role: 'user', content: 'Users see only their notes' }], mode: 'policies' });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok((seen[0].body as any).tools.some((t: { name: string }) => t.name === 'test_policies'));
  const out = JSON.parse((seen[1].body as any).messages.at(-1).content[0].content);
  assert.equal(out.setup_ok, true);
  assert.deepEqual(
    out.cases.map((c: { rows: number; matched: boolean }) => [c.rows, c.matched]),
    [
      [1, true],
      [0, true],
      [0, true],
    ],
  );
  // Rolled back: RLS still off, no policy.
  const rel = (await s.ctx.db.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.notes'::regclass`))
    .rows[0];
  assert.equal(rel.relrowsecurity, false);
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = 'public.notes'::regclass`)).rows[0]
      .n,
    0,
  );
});

test('the policy tester endpoint refuses setup that could escape the transaction', async () => {
  const call = (body: object) =>
    s.app.inject({
      method: 'POST',
      url: '/admin/v1/database/policies/test',
      headers: { apikey: service },
      payload: body,
      remoteAddress: newIp(),
    });
  const cases = [{ name: 'x', role: 'anon', sql: 'select 1' }];
  for (const bad of [
    'COMMIT',
    "COPY notes TO PROGRAM 'id'",
    'CREATE EXTENSION dblink',
    'ALTER SYSTEM SET work_mem = 1',
    'DROP TABLE public.notes',
    'VACUUM',
  ])
    assert.equal((await call({ setup: bad, cases })).statusCode, 400, bad);
  assert.equal((await call({ setup: '', cases: [{ name: 'x', role: 'postgres', sql: 'select 1' }] })).statusCode, 400);
  assert.equal(
    (await call({ setup: '', cases: [{ name: 'x', role: 'anon', sql: 'drop table public.notes' }] })).statusCode,
    400,
  );
  const ok = await call({
    setup: "INSERT INTO public.notes VALUES (3, gen_random_uuid(), 'tmp')",
    cases: [{ name: 'count', role: 'service_role', sql: 'select * from public.notes', expect: '3 rows' }],
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().cases[0].matched, true);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.notes`)).rows[0].n, 2, 'rolled back');
});

test('permissions, validation, refusals, provider errors, and when AI is off', async () => {
  const tok = async (scopes: string[]) =>
    (
      await s.app.inject({
        method: 'POST',
        url: '/admin/v1/tokens',
        headers: { apikey: service },
        payload: { name: `t${Math.random()}`, scopes },
        remoteAddress: newIp(),
      })
    ).json().token;
  const reader = await tok(['sql:read']);
  script = [turn([text('hi')], 'end_turn')];
  assert.equal((await chat({ messages: [{ role: 'user', content: 'x' }] }, reader)).statusCode, 200);
  assert.equal((await chat({ messages: [{ role: 'user', content: 'x' }], mode: 'policies' }, reader)).statusCode, 403);
  assert.equal((await chat({ messages: [{ role: 'user', content: 'x' }] }, await tok(['data:read']))).statusCode, 403);
  assert.equal((await chat({ messages: [] })).statusCode, 400);
  assert.equal((await chat({ messages: [{ role: 'assistant', content: 'x' }] })).statusCode, 400);
  assert.equal((await chat({ messages: [{ role: 'user', content: 'x' }], mode: 'nope' })).statusCode, 400);

  script = [{ ...turn([], 'refusal'), stop_details: { type: 'refusal', category: 'cyber', explanation: '' } }];
  const refused = (await chat({ messages: [{ role: 'user', content: 'x' }] })).json();
  assert.match(refused.reply, /declined to continue \(cyber\)/);

  const info = await s.app.inject({
    method: 'GET',
    url: '/admin/v1/ai',
    headers: { apikey: service },
    remoteAddress: newIp(),
  });
  assert.deepEqual(
    { enabled: info.json().enabled, model: info.json().model, allow_data: info.json().allow_data },
    { enabled: true, model: 'claude-opus-5-5', allow_data: false },
  );
});

test('policies mode: setup from the assistant may not run code as the owner', async () => {
  const owner = '00000000-0000-0000-0000-000000000001';
  const cases = [{ name: 'c', role: 'authenticated', user_id: owner, sql: 'select * from public.notes' }];
  const bad = [
    'SELECT pg_terminate_backend(pid) FROM pg_stat_activity',
    "CREATE FUNCTION public.x() RETURNS int LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'SELECT 1'; RETURN 1; END $$",
    'INSERT INTO public.notes VALUES (9, gen_random_uuid(), pg_terminate_backend(1)::text)',
    'INSERT INTO public.notes SELECT 9, owner, body FROM public.notes',
    'GRANT postgres TO anon',
    'GRANT EXECUTE ON FUNCTION pg_terminate_backend(int) TO anon',
    'ALTER TABLE public.notes OWNER TO anon',
  ];
  script = [
    turn(bad.map((setup) => use('test_policies', { setup, cases }))),
    turn(
      [
        use('test_policies', {
          setup: `ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON public.notes FOR SELECT TO authenticated USING (owner = auth.uid());
GRANT SELECT ON public.notes TO authenticated;
INSERT INTO public.notes (id, owner, body) VALUES (7, '${owner}', 'x''y'), (8, gen_random_uuid(), 'z')`,
          cases: [{ ...cases[0], expect: '2 rows' }],
        }),
      ],
      'tool_use',
    ),
    turn([text('ok')], 'end_turn'),
  ];
  seen.length = 0;
  const r = await chat({ messages: [{ role: 'user', content: 'Try these' }], mode: 'policies' });
  assert.equal(r.statusCode, 200, r.body);
  const refused = (seen[1].body as any).messages.at(-1).content;
  assert.equal(refused.length, bad.length);
  for (const [i, t] of refused.entries()) {
    assert.equal(t.is_error, true, bad[i]);
    assert.match(t.content, /setup from the assistant/, bad[i]);
  }
  const allowed = JSON.parse((seen[2].body as any).messages.at(-1).content[0].content);
  assert.equal(allowed.setup_ok, true, JSON.stringify(allowed));
  assert.equal(allowed.cases[0].matched, true);
  // A person may still use the wider setup on the policy tester endpoint.
  const human = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/database/policies/test',
    headers: { apikey: service },
    payload: { setup: 'SELECT 1', cases },
    remoteAddress: newIp(),
  });
  assert.equal(human.statusCode, 200, human.body);
});

test('when row values are not shared, database errors reach the model without values; the SQL is audited', async () => {
  script = [
    turn([
      use('run_query', { sql: 'select body::int from public.notes' }),
      use('test_policies', {
        setup: '',
        cases: [{ name: 'cast', role: 'service_role', sql: 'select body::int from public.notes' }],
      }),
      use('run_query', { sql: 'select nope from public.notes' }),
    ]),
    turn([text('ok')], 'end_turn'),
  ];
  seen.length = 0;
  const r = await chat({ messages: [{ role: 'user', content: 'Cast it' }], mode: 'policies' });
  assert.equal(r.statusCode, 200, r.body);
  const results = (seen[1].body as any).messages.at(-1).content;
  const all = JSON.stringify(results);
  assert.doesNotMatch(all, /secret body/);
  assert.match(results[0].content, /SQLSTATE 22P02/);
  assert.match(JSON.parse(results[1].content).cases[0].error.message, /SQLSTATE 22P02/);
  // Errors that name objects, not data, keep their text.
  assert.match(results[2].content, /column "nope" does not exist/);
  const entry = (
    await s.ctx.db.query(`SELECT detail FROM bauta.audit_log WHERE action = 'ai.chat' ORDER BY id DESC LIMIT 1`)
  ).rows[0].detail;
  assert.deepEqual(
    entry.sql.map((x: { tool: string }) => x.tool),
    ['run_query', 'test_policies', 'run_query'],
  );
  assert.match(entry.sql[0].sql, /body::int/);
});

test('operations tools: logs, traces, error groups and incidents, read-only and redacted (M3.6)', async () => {
  const db = s.ctx.db;
  const traceId = 'c'.repeat(32);
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl';
  await db.query(
    `INSERT INTO bauta.logs (service, level, event, request_id, trace_id, method, route, path, status, duration_ms,
                             user_id, role, ip, user_agent, message, data)
     VALUES ('api', 'error', 'rest.select', 'req-ops-1', $1, 'GET', '/rest/v1/:table', '/rest/v1/notes?apikey=sb_secret_abcdefghijklmnop',
             500, 1234, '00000000-0000-0000-0000-000000000009', 'authenticated', '203.0.113.7', 'Mozilla/5.0 secret-agent',
             $2, '{"email": "someone@example.com"}')`,
    [traceId, `failed with Bearer ${jwt}`],
  );
  await db.query(
    `INSERT INTO bauta.spans (trace_id, span_id, parent_id, name, service, start_at, duration_ms, status, attrs)
     VALUES ($1, 'd000000000000001', NULL, 'GET /rest/v1/:table', 'api', now(), 1234, 'error', '{"db_queries": 3, "ip": "203.0.113.7"}'),
            ($1, 'd000000000000002', 'd000000000000001', 'db query', 'postgres', now(), 1200, 'ok',
             '{"sql": "SELECT * FROM public.notes WHERE body = ''secret body'' AND id = 42"}')`,
    [traceId],
  );
  await db.query(
    `INSERT INTO bauta.error_groups (fingerprint, source, title, culprit, service, status, count, first_seen, last_seen, last_trace_id)
     VALUES ('f'::text || repeat('0', 31), 'server', 'TypeError: x is undefined', 'GET /rest/v1/:table', 'api', 'open', 4, now(), now(), $1)`,
    [traceId],
  );
  const rule = (
    await db.query(
      `INSERT INTO bauta.alert_rules (name, kind, threshold, severity) VALUES ('API errors', 'error_rate', 5, 'critical') RETURNING id`,
    )
  ).rows[0].id;
  await db.query(
    `INSERT INTO bauta.alert_incidents (rule_id, rule_name, severity, message, last_value, peak_value, notes, assignee)
     VALUES ($1, 'API errors', 'critical', 'Error rate 12% (threshold 5)', 12, 15,
             jsonb_build_array(jsonb_build_object('at', now(), 'by', 'ops', 'text', 'rolled back; key sb_secret_zzzzzzzzzzzzzzzz')), 'ops@example.com')`,
    [rule],
  );

  seen.length = 0;
  script = [
    turn([use('search_logs', { level: 'error', minutes: 30 })]),
    turn([use('get_trace', { id: 'req-ops-1' })]),
    turn([use('list_error_groups', {})]),
    turn([use('list_incidents', { state: 'firing' })]),
    turn([text('The API errors come from a slow query on notes.')], 'end_turn'),
  ];
  const r = await chat({ messages: [{ role: 'user', content: 'Why is the API failing?' }] });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(
    r.json().tools.map((t: { name: string; is_error: boolean }) => [t.name, t.is_error]),
    [
      ['search_logs', false],
      ['get_trace', false],
      ['list_error_groups', false],
      ['list_incidents', false],
    ],
  );
  const first = seen[0].body as Record<string, any>;
  const names = first.tools.map((t: { name: string }) => t.name);
  for (const n of ['search_logs', 'get_trace', 'list_error_groups', 'list_incidents']) assert.ok(names.includes(n), n);
  assert.match(first.system, /operations data/);

  const results = (i: number) => String((seen[i].body as any).messages.at(-1).content[0].content);
  const logs = JSON.parse(results(1));
  const entry = logs.find((l: { request_id: string }) => l.request_id === 'req-ops-1');
  assert.equal(entry.status, 500);
  assert.equal(entry.trace_id, traceId);
  assert.match(entry.message, /Bearer \[redacted\]/);
  assert.ok(!('ip' in entry) && !('user_agent' in entry) && !('user_id' in entry) && !('data' in entry));
  const trace = JSON.parse(results(2));
  assert.equal(trace.trace_id, traceId);
  const q = trace.spans.find((x: { name: string }) => x.name === 'db query');
  // Row values are not shared: the literals in the SQL are removed.
  assert.equal(q.attrs.sql, "SELECT * FROM public.notes WHERE body = '?' AND id = ?");
  assert.ok(!('ip' in trace.spans[0].attrs));
  assert.match(results(3), /TypeError: x is undefined/);
  const incidents = JSON.parse(results(4));
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].rule, 'API errors');
  assert.equal(incidents[0].state, 'firing');
  assert.equal(incidents[0].assigned, true);
  assert.match(incidents[0].notes[0], /rolled back/);

  // Nothing personal or secret reached the model.
  const sent = JSON.stringify(seen);
  for (const secret of [
    jwt,
    'sb_secret_abcdefghijklmnop',
    'sb_secret_zzzzzzzzzzzzzzzz',
    '203.0.113.7',
    'secret-agent',
    'someone@example.com',
    'ops@example.com',
    'secret body',
    '00000000-0000-0000-0000-000000000009',
  ])
    assert.ok(!sent.includes(secret), secret);

  // Without logs:read and metrics:read, the tools are not offered and cannot be called.
  const reader = (
    await s.app.inject({
      method: 'POST',
      url: '/admin/v1/tokens',
      headers: { apikey: service },
      payload: { name: `ops${Math.random()}`, scopes: ['sql:read'] },
      remoteAddress: newIp(),
    })
  ).json().token;
  seen.length = 0;
  script = [turn([use('search_logs', {})]), turn([text('ok')], 'end_turn')];
  const denied = await chat({ messages: [{ role: 'user', content: 'logs?' }] }, reader);
  assert.equal(denied.statusCode, 200, denied.body);
  const offered = (seen[0].body as any).tools.map((t: { name: string }) => t.name);
  assert.ok(!offered.includes('search_logs') && !offered.includes('list_incidents'));
  assert.doesNotMatch((seen[0].body as any).system, /operations data/);
  assert.deepEqual(
    denied.json().tools.map((t: { is_error: boolean }) => t.is_error),
    [true],
  );
  assert.match(results(1), /not allowed/);
});
