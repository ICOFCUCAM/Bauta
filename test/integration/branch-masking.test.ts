import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

// M6.7: masking rules replace chosen columns in every branch made with data; main keeps its data,
// and a rule that cannot be applied fails the branch instead of leaving an unmasked copy.
const DB = 'bauta_test_branch_masking';
const skip = !process.env.PG_BIN_DIR && 'PG_BIN_DIR not set';
let s: Server;
let service: string;

before(async () => {
  s = await freshServer(DB);
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.customers (
      id int PRIMARY KEY, email text UNIQUE NOT NULL, phone text, full_name text NOT NULL,
      notes jsonb, balance numeric NOT NULL DEFAULT 10, api_token text, country text,
      touched int NOT NULL DEFAULT 0);
    -- A user trigger that must not fire on masking.
    CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.touched := NEW.touched + 1; RETURN NEW; END $$;
    CREATE TRIGGER customers_touch BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.touch();
    INSERT INTO public.customers (id, email, phone, full_name, notes, api_token, country) VALUES
      (1, 'ada@example.com', '+4791234567', 'Ada Lovelace', '{"vip": true}', 'tok_secret_1', 'NO'),
      (2, 'alan@example.com', NULL, 'Alan Turing', NULL, 'tok_secret_2', 'GB');`);
});

after(async () => {
  for (const b of await s.branches.list()) await s.branches.remove(b.name).catch(() => {});
  await s.close();
});

const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  s.app.inject({ method, url, headers: { apikey: service }, remoteAddress: newIp(), ...(payload ? { payload } : {}) });

const onBranch = async (database: string, sql: string) => {
  const u = new URL(s.ctx.cfg.databaseUrl);
  u.pathname = `/${database}`;
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return (await c.query(sql)).rows;
  } finally {
    await c.end();
  }
};

test('suggestions, and rules checked against main’s columns', async () => {
  const g = (await req('GET', '/admin/v1/branches/masking')).json();
  assert.deepEqual(g.rules, []);
  assert.ok(g.strategies.email);
  assert.deepEqual(
    g.suggestions.map((x: { column: string; strategy: string }) => `${x.column}:${x.strategy}`),
    ['email:email', 'phone:phone', 'full_name:redact', 'api_token:hash'],
  );
  const bad = async (rule: object, msg: RegExp) => {
    const r = await req('PUT', '/admin/v1/branches/masking', { rules: [rule] });
    assert.equal(r.statusCode, 400, r.body);
    assert.match(r.json().message, msg);
  };
  await bad({ table: 'customers', column: 'nope', strategy: 'null' }, /no column public\.customers\.nope/);
  await bad({ table: 'customers', column: 'full_name', strategy: 'null' }, /does not accept null/);
  await bad({ table: 'customers', column: 'balance', strategy: 'email' }, /needs a text column/);
  await bad({ table: 'customers', column: 'email', strategy: 'scramble' }, /strategy is one of/);
  await bad({ schema: 'auth', table: 'users', column: 'email', strategy: 'email' }, /never copied/);
});

test('a data branch gets masked values; main keeps the originals', { skip }, async () => {
  const put = await req('PUT', '/admin/v1/branches/masking', {
    rules: [
      { table: 'customers', column: 'email', strategy: 'email' },
      { table: 'customers', column: 'phone', strategy: 'phone' },
      { table: 'customers', column: 'full_name', strategy: 'redact' },
      { table: 'customers', column: 'notes', strategy: 'redact' },
      { table: 'customers', column: 'balance', strategy: 'zero' },
      { table: 'customers', column: 'api_token', strategy: 'hash' },
      { table: 'customers', column: 'country', strategy: 'null' },
    ],
  });
  assert.equal(put.statusCode, 200, put.body);

  const b = await req('POST', '/admin/v1/branches', { name: 'masked', with_data: true, hours: 0 });
  assert.equal(b.statusCode, 201, b.body);
  const rows = await onBranch(b.json().database, `SELECT * FROM public.customers ORDER BY id`);
  assert.equal(rows.length, 2);
  assert.match(rows[0].email, /^user_[0-9a-f]{12}@example\.invalid$/);
  assert.notEqual(rows[0].email, rows[1].email, 'distinct values stay distinct (the UNIQUE constraint holds)');
  assert.match(rows[0].phone, /^\+1555\d{7}$/);
  assert.equal(rows[1].phone, null, 'null stays null');
  assert.equal(rows[0].full_name, '[redacted]');
  assert.deepEqual(rows[0].notes, {});
  assert.equal(rows[0].balance, '0');
  assert.equal(rows[0].api_token.length, 32);
  assert.ok(!JSON.stringify(rows).includes('tok_secret'));
  assert.ok(!JSON.stringify(rows).includes('Lovelace'));
  assert.equal(rows[0].country, null);
  assert.equal(rows[0].touched, 0, 'the table’s own triggers did not fire');
  // The trigger is back on afterwards.
  assert.deepEqual(
    await onBranch(b.json().database, `SELECT tgenabled FROM pg_trigger WHERE tgname = 'customers_touch'`),
    [{ tgenabled: 'O' }],
  );
  // The branch list says what was masked.
  const listed = (await req('GET', '/admin/v1/branches')).json().find((x: { name: string }) => x.name === 'masked');
  assert.deepEqual(listed.masked, [
    {
      table: 'public.customers',
      columns: [
        { column: 'api_token', strategy: 'hash' },
        { column: 'balance', strategy: 'zero' },
        { column: 'country', strategy: 'null' },
        { column: 'email', strategy: 'email' },
        { column: 'full_name', strategy: 'redact' },
        { column: 'notes', strategy: 'redact' },
        { column: 'phone', strategy: 'phone' },
      ],
      rows: 2,
    },
  ]);

  // Main is untouched.
  const main = (await s.ctx.db.query(`SELECT email, full_name, api_token FROM public.customers WHERE id = 1`)).rows[0];
  assert.deepEqual(main, { email: 'ada@example.com', full_name: 'Ada Lovelace', api_token: 'tok_secret_1' });

  // Reset makes the copy again, masked again.
  assert.equal((await req('POST', '/admin/v1/branches/masked/reset')).statusCode, 200);
  const again = await onBranch(b.json().database, `SELECT email FROM public.customers WHERE id = 1`);
  assert.equal(again[0].email, rows[0].email);

  // A schema-only branch has nothing to mask.
  const plain = await req('POST', '/admin/v1/branches', { name: 'plain', hours: 0 });
  assert.equal(plain.statusCode, 201, plain.body);
  assert.equal(plain.json().masked, null);
});

test('a rule that cannot be applied fails the branch; no unmasked copy is left', { skip }, async () => {
  await req('PUT', '/admin/v1/branches/masking', {
    rules: [{ table: 'customers', column: 'country', strategy: 'null' }],
  });
  // Main changes after the rule was set: country no longer accepts null.
  await s.ctx.db.query(`UPDATE public.customers SET country = 'NO' WHERE country IS NULL;
    ALTER TABLE public.customers ALTER COLUMN country SET NOT NULL`);
  const r = await req('POST', '/admin/v1/branches', { name: 'leaky', with_data: true, hours: 0 });
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(r.json().error, 'masking_failed');
  assert.match(r.json().message, /Masking public\.customers\.country failed: the column does not accept null/);
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE '%_branch_leaky'`)).rows[0].n,
    0,
    'the copy is dropped',
  );
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.branches WHERE name = 'leaky'`)).rows[0].n,
    0,
  );
});
