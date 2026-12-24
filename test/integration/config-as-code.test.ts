import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { applyConfig, exportConfig, planConfig, readProjectFile } from '../../src/cli/config.js';

/** Declarative project config (transformation plan, phase E1): plan, apply, export. */
let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_config_code');
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`CREATE TABLE public.orders (id serial PRIMARY KEY, total int)`);
  await s.ctx.schema.load();
});

after(async () => {
  await s?.close();
});

/** The same request function the CLI uses, through the server in-process. */
const req = async <T>(method: string, url: string, body?: unknown): Promise<T> => {
  const r = await s.app.inject({
    method: method as 'GET',
    url,
    payload: body as object,
    headers: { apikey: service },
    remoteAddress: newIp(),
  });
  if (r.statusCode >= 400) throw new Error(`${r.statusCode} ${r.body}`);
  return (r.body ? JSON.parse(r.body) : null) as T;
};
const io = { out: (_: string) => {}, err: (_: string) => {} };

test('plan lists the changes, apply makes them, and a second plan is empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bauta-config-'));
  const path = join(dir, 'bauta.config.json');
  await writeFile(
    path,
    JSON.stringify({
      settings: { AUTH_SIGNUP_ENABLED: false },
      buckets: { avatars: { public: true, file_size_limit: 1048576, allowed_mime_types: ['image/png'] } },
      cron: { nightly: { schedule: '0 3 * * *', command: 'SELECT 1' } },
      webhooks: {
        orders: {
          table: 'orders',
          url: 'https://hooks.example.com/orders',
          events: ['INSERT'],
          headers: { 'x-token': '${env:ORDERS_HOOK_TOKEN}' },
        },
      },
    }),
  );
  await assert.rejects(readProjectFile(path, {}), /ORDERS_HOOK_TOKEN/);
  const file = await readProjectFile(path, { ORDERS_HOOK_TOKEN: 'from-the-environment' });
  assert.deepEqual((file.webhooks!.orders.headers as Record<string, string>)['x-token'], 'from-the-environment');

  const plan = await planConfig(req, file);
  assert.deepEqual(
    plan.map((a) => `${a.op} ${a.kind} ${a.name}`),
    ['update setting AUTH_SIGNUP_ENABLED', 'create bucket avatars', 'create cron nightly', 'create webhook orders'],
  );
  // Planning changed nothing.
  assert.equal((await req<unknown[]>('GET', '/storage/v1/bucket')).length, 0);

  await applyConfig(io, req, plan);
  const bucket = (await req<Record<string, unknown>[]>('GET', '/storage/v1/bucket'))[0];
  assert.equal(bucket.public, true);
  assert.equal(Number(bucket.file_size_limit), 1048576);
  assert.equal((await req<{ jobs: unknown[] }>('GET', '/admin/v1/database/cron')).jobs.length, 1);
  assert.equal((await req<unknown[]>('GET', '/webhooks/v1/hooks')).length, 1);
  // Changes went through the admin API, so they are audited like Studio's.
  const { rows } = await s.ctx.db.query(
    `SELECT action FROM bauta.audit_log WHERE action IN ('bucket.create', 'database.cron.create', 'webhook.create', 'settings.update')`,
  );
  assert.ok(rows.length >= 3, JSON.stringify(rows));

  // Only the headers (which can't be compared) are sent again.
  const again = await planConfig(req, file);
  assert.deepEqual(
    again.map((a) => `${a.op} ${a.kind} ${a.name} ${Object.keys(a.changes).join(',')}`),
    ['update webhook orders headers'],
  );
  delete file.webhooks!.orders.headers;
  assert.deepEqual(await planConfig(req, file), []);

  // A change to one field is just that field; prune removes what the file doesn't list.
  file.buckets!.avatars.public = false;
  file.cron = {};
  file.prune = { cron: true };
  const third = await planConfig(req, file);
  assert.deepEqual(
    third.map((a) => `${a.op} ${a.kind} ${a.name} ${Object.keys(a.changes).join(',')}`),
    ['update bucket avatars public', 'delete cron nightly '],
  );
  await applyConfig(io, req, third);
  assert.equal((await req<{ jobs: unknown[] }>('GET', '/admin/v1/database/cron')).jobs.length, 0);
});

test('export writes the project as a file that plans clean, and keeps secrets out', async () => {
  const f = await exportConfig(req);
  assert.equal(f.settings!.AUTH_SIGNUP_ENABLED, false);
  assert.ok(f.buckets!.avatars);
  assert.equal(f.webhooks!.orders.table, 'orders');
  assert.ok(!JSON.stringify(f).includes('from-the-environment'));
  for (const v of Object.values(f.settings!))
    if (typeof v === 'string' && v.startsWith('${env:')) assert.match(v, /^\$\{env:[A-Z_0-9]+\}$/);
  const dir = await mkdtemp(join(tmpdir(), 'bauta-config-'));
  const path = join(dir, 'bauta.config.json');
  await writeFile(path, JSON.stringify(f));
  const envs = Object.fromEntries(
    Object.values(f.settings!)
      .filter((v): v is string => typeof v === 'string' && v.startsWith('${env:'))
      .map((v) => [v.slice(6, -1), 'x']),
  );
  const plan = await planConfig(req, await readProjectFile(path, envs));
  // Only secrets referenced from the environment are always sent; nothing else differs.
  assert.ok(
    plan.every((a) => a.kind === 'setting'),
    JSON.stringify(plan),
  );
});
