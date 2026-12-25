import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Workflows (transformation plan, phase E3). */
let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_workflows', { FUNCTIONS_DIR: '/tmp/bauta-test-workflow-functions' });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.orders (id serial PRIMARY KEY, total int);
    CREATE TABLE public.audit_trail (id serial PRIMARY KEY, note text, payload jsonb);
    SELECT pgmq.create('fulfilment');`);
  await s.ctx.schema.load();
});

after(async () => {
  await s?.close();
  delete process.env.FUNCTIONS_DIR;
});

const call = (method: string, url: string, payload?: object, key = service) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: key }, remoteAddress: newIp() });
const json = (r: { body: string }) => JSON.parse(r.body);

/** Run the engine until the run has finished (or attempts are spent). */
async function settle(runId: string, tries = 40) {
  const engine = (s as unknown as { workflows?: { tick(): Promise<number> } }).workflows;
  for (let i = 0; i < tries; i++) {
    await engine?.tick();
    const r = json(await call('GET', `/admin/v1/workflows/runs/${runId}`));
    if (r.status === 'succeeded' || r.status === 'failed') return r;
    // A failed attempt waits before the next one: make it due now.
    await s.ctx.db.query(`UPDATE bauta.workflow_runs SET available_at = now() WHERE id = $1 AND status = 'pending'`, [
      runId,
    ]);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('run did not finish');
}

test('a manual workflow runs its steps in order, each with the context, and records every step', async () => {
  const made = await call('POST', '/admin/v1/workflows', {
    name: 'ship-order',
    trigger: { type: 'manual' },
    steps: [
      {
        name: 'record',
        type: 'sql',
        query: `INSERT INTO public.audit_trail (note, payload) VALUES ('shipped', $1::jsonb -> 'input') RETURNING id`,
      },
      { name: 'notify', type: 'queue', queue: 'fulfilment' },
    ],
  });
  assert.equal(made.statusCode, 201, made.body);
  const run = json(await call('POST', `/admin/v1/workflows/ship-order/run`, { input: { order: 7 } }));
  const done = await settle(run.id);
  assert.equal(done.status, 'succeeded', JSON.stringify(done));
  assert.deepEqual(
    done.steps.map((x: { name: string; status: string }) => `${x.name}:${x.status}`),
    ['record:succeeded', 'notify:succeeded'],
  );
  const { rows } = await s.ctx.db.query(`SELECT payload FROM public.audit_trail`);
  assert.deepEqual(rows[0].payload, { order: 7 });
  // The queue step got the context: the run's input and the previous step's output.
  const msg = (await s.ctx.db.query(`SELECT message FROM pgmq.read('fulfilment', 30, 1)`)).rows[0].message;
  assert.deepEqual(msg.input, { order: 7 });
  assert.equal(msg.steps.record.row_count, 1);
  const list = json(await call('GET', '/admin/v1/workflows'));
  assert.equal(list.workflows[0].last_run.status, 'succeeded');
});

test('a failing step is tried again from where it failed; a retry after the last attempt resumes too', async () => {
  await s.ctx.db.query(`CREATE TABLE public.flaky (ok boolean); INSERT INTO public.flaky VALUES (false)`);
  const made = await call('POST', '/admin/v1/workflows', {
    name: 'flaky',
    trigger: { type: 'manual' },
    max_attempts: 2,
    steps: [
      {
        name: 'count',
        type: 'sql',
        query: `INSERT INTO public.audit_trail (note) VALUES ('flaky-first') RETURNING id`,
      },
      { name: 'check', type: 'sql', query: `SELECT 1 / (CASE WHEN ok THEN 1 ELSE 0 END) AS v FROM public.flaky` },
    ],
  });
  assert.equal(made.statusCode, 201, made.body);
  const run = json(await call('POST', `/admin/v1/workflows/flaky/run`, {}));
  const failed = await settle(run.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempt, 2);
  assert.match(failed.error, /check: division by zero/);
  // The first step ran once, not once per attempt.
  const firsts = await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.audit_trail WHERE note = 'flaky-first'`);
  assert.equal(firsts.rows[0].n, 1);

  await s.ctx.db.query(`UPDATE public.flaky SET ok = true`);
  assert.equal((await call('POST', `/admin/v1/workflows/runs/${run.id}/retry`)).statusCode, 200);
  const ok = await settle(run.id);
  assert.equal(ok.status, 'succeeded');
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.audit_trail WHERE note = 'flaky-first'`)).rows[0].n,
    1,
  );
  assert.equal((await call('POST', `/admin/v1/workflows/runs/${run.id}/retry`)).statusCode, 409);
});

test('a database trigger queues a run in the same transaction; a schedule runs at its time', async () => {
  const made = await call('POST', '/admin/v1/workflows', {
    name: 'on-order',
    trigger: { type: 'database', table: 'orders', events: ['INSERT'] },
    steps: [
      {
        name: 'log',
        type: 'sql',
        query: `INSERT INTO public.audit_trail (note, payload) VALUES ('order', $1::jsonb -> 'input' -> 'record')`,
      },
    ],
  });
  assert.equal(made.statusCode, 201, made.body);
  await s.ctx.db.query(`BEGIN; INSERT INTO public.orders (total) VALUES (1); ROLLBACK`);
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (42)`);
  const id = made.json().id;
  const runs = (await s.ctx.db.query(`SELECT id FROM bauta.workflow_runs WHERE workflow_id = $1`, [id])).rows;
  assert.equal(runs.length, 1, 'only the committed insert queued a run');
  assert.equal((await settle(runs[0].id)).status, 'succeeded');
  const row = (await s.ctx.db.query(`SELECT payload FROM public.audit_trail WHERE note = 'order'`)).rows[0];
  assert.equal(row.payload.total, 42);
  // Turning it off removes the trigger.
  await call('PATCH', `/admin/v1/workflows/${id}`, { enabled: false });
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (5)`);
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.workflow_runs WHERE workflow_id = $1`, [id])).rows[0].n,
    1,
  );

  const sched = await call('POST', '/admin/v1/workflows', {
    name: 'every-minute',
    trigger: { type: 'schedule', cron: '* * * * *' },
    steps: [{ name: 'tick', type: 'sql', query: `SELECT 1 AS one` }],
  });
  assert.equal(sched.statusCode, 201, sched.body);
  const engine = (s as unknown as { workflows: { tick(): Promise<number> } }).workflows;
  await engine.tick(); // sets the first time, runs nothing
  const sid = sched.json().id;
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.workflow_runs WHERE workflow_id = $1`, [sid])).rows[0]
      .n,
    0,
  );
  await s.ctx.db.query(`UPDATE bauta.workflows SET next_run_at = now() - interval '1 second' WHERE id = $1`, [sid]);
  await engine.tick();
  const srun = (await s.ctx.db.query(`SELECT id FROM bauta.workflow_runs WHERE workflow_id = $1`, [sid])).rows;
  assert.equal(srun.length, 1);
  assert.equal((await settle(srun[0].id)).status, 'succeeded');
});

test('queue messages each start a run and are deleted once it finishes; checks on what may be added', async () => {
  await s.ctx.db.query(
    `SELECT pgmq.create('inbox'); SELECT pgmq.send('inbox', '{"n": 1}'); SELECT pgmq.send('inbox', '{"n": 2}')`,
  );
  const made = await call('POST', '/admin/v1/workflows', {
    name: 'from-inbox',
    trigger: { type: 'queue', queue: 'inbox' },
    steps: [
      {
        name: 'save',
        type: 'sql',
        query: `INSERT INTO public.audit_trail (note, payload) VALUES ('inbox', $1::jsonb -> 'input' -> 'message')`,
      },
    ],
  });
  assert.equal(made.statusCode, 201, made.body);
  const engine = (s as unknown as { workflows: { tick(): Promise<number> } }).workflows;
  await engine.tick();
  const runs = (await s.ctx.db.query(`SELECT id FROM bauta.workflow_runs WHERE workflow_id = $1`, [made.json().id]))
    .rows;
  assert.equal(runs.length, 2);
  for (const r of runs) assert.equal((await settle(r.id)).status, 'succeeded');
  const saved = (
    await s.ctx.db.query(`SELECT payload->>'n' AS n FROM public.audit_trail WHERE note = 'inbox' ORDER BY 1`)
  ).rows;
  assert.deepEqual(
    saved.map((r) => r.n),
    ['1', '2'],
  );
  // Finished messages were deleted: even once hidden ones show again, nothing is left.
  assert.equal((await s.ctx.db.query(`SELECT * FROM pgmq.read('inbox', 0, 10)`)).rowCount, 0);
  assert.equal(Number((await s.ctx.db.query(`SELECT * FROM pgmq.metrics('inbox')`)).rows[0].queue_length), 0);

  // A message whose run fails for good moves to the dead-letter queue, with what went wrong.
  await s.ctx.db.query(`SELECT pgmq.create('orders_in'); SELECT pgmq.send('orders_in', '{"order": 7}')`);
  const failing = await call('POST', '/admin/v1/workflows', {
    name: 'from-orders',
    trigger: { type: 'queue', queue: 'orders_in' },
    max_attempts: 2,
    steps: [{ name: 'store', type: 'sql', query: `SELECT 1 / 0` }],
  });
  assert.equal(failing.statusCode, 201, failing.body);
  assert.equal(failing.json().trigger.dead_letter_queue, 'orders_in_dlq');
  await engine.tick();
  const run = (await s.ctx.db.query(`SELECT id FROM bauta.workflow_runs WHERE workflow_id = $1`, [failing.json().id]))
    .rows[0];
  assert.equal((await settle(run.id)).status, 'failed');
  assert.equal((await s.ctx.db.query(`SELECT * FROM pgmq.read('orders_in', 0, 10)`)).rowCount, 0);
  const dead = (await s.ctx.db.query(`SELECT message FROM pgmq.read('orders_in_dlq', 0, 10)`)).rows;
  assert.equal(dead.length, 1);
  assert.deepEqual(dead[0].message.message, { order: 7 });
  assert.equal(dead[0].message.workflow, 'from-orders');
  assert.equal(dead[0].message.run_id, run.id);
  assert.match(dead[0].message.error, /store: .*division by zero/);
  // Turned off, a failed message is deleted as before; a dead-letter queue can't be the queue itself.
  const off = await call('POST', '/admin/v1/workflows', {
    name: 'no-dlq',
    trigger: { type: 'queue', queue: 'orders_in', dead_letter_queue: false },
    steps: [{ type: 'sql', query: 'SELECT 1' }],
  });
  assert.equal(off.json().trigger.dead_letter_queue, null);
  await call('DELETE', `/admin/v1/workflows/${off.json().id}`);
  const same = await call('POST', '/admin/v1/workflows', {
    name: 'same-dlq',
    trigger: { type: 'queue', queue: 'orders_in', dead_letter_queue: 'orders_in' },
    steps: [{ type: 'sql', query: 'SELECT 1' }],
  });
  assert.equal(same.statusCode, 400);

  const bad = [
    { trigger: { type: 'schedule', cron: 'nope' }, steps: [{ type: 'sql', query: 'SELECT 1' }] },
    {
      trigger: { type: 'database', table: 'missing', events: ['INSERT'] },
      steps: [{ type: 'sql', query: 'SELECT 1' }],
    },
    { trigger: { type: 'manual' }, steps: [] },
    { trigger: { type: 'manual' }, steps: [{ type: 'http', url: 'http://127.0.0.1:9/x' }] },
    {
      trigger: { type: 'manual' },
      steps: [
        { name: 'a', type: 'sql', query: 'SELECT 1' },
        { name: 'a', type: 'sql', query: 'SELECT 1' },
      ],
    },
  ];
  for (const [i, b] of bad.entries())
    assert.equal(
      (await call('POST', '/admin/v1/workflows', { name: `bad-${i}`, ...b })).statusCode,
      400,
      JSON.stringify(b),
    );

  // A token that may manage functions but not run SQL can't add an SQL step.
  const t = await call('POST', '/admin/v1/tokens', { name: 'fn-only', scopes: ['functions:read', 'functions:write'] });
  assert.equal(t.statusCode, 201, t.body);
  const token = t.json().token as string;
  const r = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/workflows',
    payload: {
      name: 'sneaky',
      trigger: { type: 'manual' },
      steps: [{ type: 'sql', query: 'DROP TABLE public.orders' }],
    },
    headers: { authorization: `Bearer ${token}` },
    remoteAddress: newIp(),
  });
  assert.ok([403].includes(r.statusCode), `${r.statusCode} ${r.body}`);
});

test('a function step calls the Edge Function with the context and passes its JSON on', async (t) => {
  const dep = await call('PUT', '/admin/v1/functions/double', {
    source: `export default async (req) => { const c = await req.json(); return Response.json({ doubled: c.input.n * 2 }); }`,
  });
  if (dep.statusCode >= 500) return t.skip(`functions are not available here: ${dep.body}`);
  assert.ok(dep.statusCode < 300, dep.body);
  const made = await call('POST', '/admin/v1/workflows', {
    name: 'double-it',
    trigger: { type: 'manual' },
    steps: [
      { name: 'double', type: 'function', function: 'double' },
      {
        name: 'save',
        type: 'sql',
        query: `INSERT INTO public.audit_trail (note, payload) VALUES ('double', $1::jsonb -> 'previous')`,
      },
    ],
  });
  assert.equal(made.statusCode, 201, made.body);
  const run = json(await call('POST', '/admin/v1/workflows/double-it/run', { input: { n: 21 } }));
  const done = await settle(run.id, 100);
  assert.equal(done.status, 'succeeded', JSON.stringify(done));
  assert.deepEqual(done.steps[0].output, { doubled: 42 });
  const row = (await s.ctx.db.query(`SELECT payload FROM public.audit_trail WHERE note = 'double'`)).rows[0];
  assert.deepEqual(row.payload, { doubled: 42 });
});

test('a retried function step gets the same idempotency key as its first attempt (M2.7)', async (t) => {
  const dep = await call('PUT', '/admin/v1/functions/once', {
    source: `export default async (req) => {
      const c = await req.json();
      console.log('key', c.run.attempt, req.headers.get('idempotency-key'));
      return c.run.attempt < 2 ? new Response('busy', { status: 503 }) : Response.json({ ok: true });
    }`,
  });
  if (dep.statusCode >= 500) return t.skip(`functions are not available here: ${dep.body}`);
  const made = await call('POST', '/admin/v1/workflows', {
    name: 'once-only',
    trigger: { type: 'manual' },
    max_attempts: 2,
    steps: [{ name: 'charge', type: 'function', function: 'once' }],
  });
  assert.equal(made.statusCode, 201, made.body);
  const run = json(await call('POST', '/admin/v1/workflows/once-only/run', {}));
  // The first attempt fails; skip the backoff so the second runs now.
  for (let i = 0; i < 100; i++) {
    const r = json(await call('GET', `/admin/v1/workflows/runs/${run.id}`));
    if (r.status === 'pending' && r.attempt === 1) break;
    await (s as unknown as { workflows: { tick(): Promise<number> } }).workflows.tick();
    await new Promise((res) => setTimeout(res, 50));
  }
  await s.ctx.db.query(`UPDATE bauta.workflow_runs SET available_at = now() WHERE id = $1`, [run.id]);
  const done = await settle(run.id, 100);
  assert.equal(done.status, 'succeeded', JSON.stringify(done));
  assert.equal(done.attempt, 2);
  let lines: string[] = [];
  for (let i = 0; i < 50 && lines.length < 2; i++) {
    const logs = json(await call('GET', '/admin/v1/functions/once/logs'));
    lines = logs
      .flatMap((l: { logs: { msg: string }[] }) => l.logs.map((x) => x.msg))
      .filter((m: string) => m.startsWith('key'));
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.deepEqual(lines.sort(), [`key 1 ${run.id}:charge`, `key 2 ${run.id}:charge`]);
});

test('review fixes: a taken-over run is not recorded twice, headers are hidden, a renamed table loses its trigger', async () => {
  // A run whose lease ran out is taken over; the first attempt can no longer change it.
  const made = await call('POST', '/admin/v1/workflows', {
    name: 'slow',
    trigger: { type: 'manual' },
    max_attempts: 1,
    steps: [{ name: 'wait', type: 'sql', query: 'SELECT pg_sleep(0.01)' }],
  });
  assert.equal(made.statusCode, 201, made.body);
  const run = json(await call('POST', '/admin/v1/workflows/slow/run', {}));
  // As if a server had claimed it and stopped: running, lease gone, attempts used up.
  await s.ctx.db.query(
    `UPDATE bauta.workflow_runs SET status = 'running', attempt = 1, lease_until = now() - interval '1 second' WHERE id = $1`,
    [run.id],
  );
  const ended = await settle(run.id);
  assert.equal(ended.status, 'failed');
  assert.match(ended.error, /no attempts are left/);
  assert.equal(ended.steps.length, 0, 'the step did not run again');

  // HTTP headers are never shown, and saving the form unchanged keeps them.
  const h = await call('POST', '/admin/v1/workflows', {
    name: 'with-token',
    trigger: { type: 'manual' },
    steps: [
      {
        name: 'post',
        type: 'http',
        url: 'https://hooks.example.com/x',
        headers: { authorization: 'Bearer secret-token' },
      },
    ],
  });
  assert.equal(h.statusCode, 201, h.body);
  assert.ok(!h.body.includes('secret-token'));
  const got = json(await call('GET', '/admin/v1/workflows/with-token'));
  assert.ok(!JSON.stringify(got).includes('secret-token'));
  assert.ok(!JSON.stringify(json(await call('GET', '/admin/v1/workflows'))).includes('secret-token'));
  assert.equal(
    (await call('PATCH', `/admin/v1/workflows/${got.id}`, { steps: got.steps, description: 'x' })).statusCode,
    200,
  );
  const stored = (await s.ctx.db.query(`SELECT steps FROM bauta.workflows WHERE id = $1`, [got.id])).rows[0].steps;
  assert.equal(stored[0].headers.authorization, 'Bearer secret-token');

  // A table renamed after its workflow was made: deleting the workflow still removes the trigger.
  await s.ctx.db.query(`CREATE TABLE public.renamed_src (id int)`);
  await s.ctx.schema.load();
  const t = await call('POST', '/admin/v1/workflows', {
    name: 'on-renamed',
    trigger: { type: 'database', table: 'renamed_src', events: ['INSERT'] },
    steps: [{ name: 'x', type: 'sql', query: 'SELECT 1' }],
  });
  assert.equal(t.statusCode, 201, t.body);
  await s.ctx.db.query(`ALTER TABLE public.renamed_src RENAME TO renamed_dst`);
  await s.ctx.schema.load();
  assert.equal((await call('DELETE', `/admin/v1/workflows/${t.json().id}`)).statusCode, 204);
  await s.ctx.db.query(`INSERT INTO public.renamed_dst VALUES (1)`); // would fail if the trigger were left
});
