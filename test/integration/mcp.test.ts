import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** The MCP server for AI agents (design 10). */
const DB = 'stopalava_test_mcp';
let s: Server;
let service: string;
let readToken: string;
let narrowToken: string;

before(async () => {
  s = await freshServer(DB);
  service = await s.ctx.jwt.serviceKey;
  const token = async (scopes: string[]) =>
    (
      await s.app.inject({
        method: 'POST',
        url: '/admin/v1/tokens',
        headers: { apikey: service },
        payload: { name: `mcp-${scopes.join('-')}`, scopes },
        remoteAddress: newIp(),
      })
    ).json().token as string;
  readToken = await token(['project:read', 'sql:read', 'metrics:read']);
  narrowToken = await token(['storage:read']);
  await s.ctx.db.query(
    `CREATE TABLE public.todos (id int PRIMARY KEY, title text); INSERT INTO public.todos VALUES (1, 'a'), (2, 'b');`,
  );
});

after(async () => {
  await s.close();
});

let n = 0;
const rpc = async (method: string, params?: object, key = readToken, headers: Record<string, string> = {}) => {
  const r = await s.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
    payload: { jsonrpc: '2.0', id: ++n, method, ...(params ? { params } : {}) },
    remoteAddress: newIp(),
  });
  return { status: r.statusCode, body: r.body ? r.json() : null };
};
const call = async (name: string, args: object = {}, key = readToken) =>
  (await rpc('tools/call', { name, arguments: args }, key)).body.result;

test('initialize, tools and prompts', async () => {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.equal(init.body.result.serverInfo.name, 'stopalava');
  assert.ok(init.body.result.capabilities.tools && init.body.result.capabilities.prompts);
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-06-18');

  const note = await s.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${readToken}` },
    payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    remoteAddress: newIp(),
  });
  assert.equal(note.statusCode, 202);

  const tools = (await rpc('tools/list')).body.result.tools;
  const names = tools.map((t: { name: string }) => t.name);
  assert.ok(names.includes('get_schema') && names.includes('execute_sql'));
  assert.ok(!names.includes('apply_migration'), 'write tools are hidden unless MCP_ALLOW_WRITES');
  assert.equal(tools.find((t: { name: string }) => t.name === 'list_tables').annotations.readOnlyHint, true);

  const prompts = (await rpc('prompts/list')).body.result.prompts;
  assert.ok(prompts.some((p: { name: string }) => p.name === 'secure_tables'));
  const got = (await rpc('prompts/get', { name: 'debug_slow_query', arguments: { query: 'select 1' } })).body.result;
  assert.match(got.messages[0].content.text, /explain_query with analyze=true/);
  assert.equal((await rpc('prompts/get', { name: 'debug_slow_query', arguments: {} })).body.error.code, -32602);
  assert.equal((await rpc('nope/method')).body.error.code, -32601);
});

test('tools act with the caller’s permissions', async () => {
  const list = await call('list_tables');
  assert.match(list.content[0].text, /table public\.todos \(~-?\d+ rows, RLS OFF, 0 policies\)/);
  const schema = await call('get_schema', { tables: ['public.todos'] });
  assert.match(schema.content[0].text, /title text/);

  const q = await call('execute_sql', { query: 'select count(*) from public.todos' });
  assert.equal(q.isError, false);
  assert.match(q.content[0].text, /"rows"/);
  const write = await call('execute_sql', { query: 'delete from public.todos', read_only: false });
  assert.equal(write.isError, true);
  assert.match(write.content[0].text, /MCP_ALLOW_WRITES/);
  const sneaky = await call('execute_sql', { query: 'delete from public.todos' });
  assert.equal(sneaky.isError, true, 'read-only mode refuses writes');
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.todos`)).rows[0].n, 2);

  const check = await call('check_sql', { sql: 'drop table public.todos' });
  assert.match(check.content[0].text, /danger/);
  assert.equal((await call('explain_query', { query: 'select * from public.todos' })).isError, false);
  assert.match((await call('generate_typescript_types')).content[0].text, /todos/);
  assert.match((await call('get_advisors')).content[0].text, /\[(info|warn)\//);

  // A token without project:read: the internal request is refused, and the tool says why.
  const denied = await call('get_schema', {}, narrowToken);
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /^403/);
  assert.equal((await call('list_storage_buckets', {}, narrowToken)).isError, false);
  assert.equal((await call('get_schema', { tables: 'x' })).isError, false, 'a bad argument type is ignored');
});

test('writes only when allowed, and then still checked', async () => {
  s.ctx.cfg.mcp.allowWrites = true;
  try {
    const names = (await rpc('tools/list', undefined, service)).body.result.tools.map((t: { name: string }) => t.name);
    assert.ok(names.includes('apply_migration'));
    const ok = await call(
      'apply_migration',
      { name: '0001_add_done.sql', sql: 'ALTER TABLE public.todos ADD COLUMN done boolean;' },
      service,
    );
    assert.equal(ok.isError, false, ok.content[0].text);
    const danger = await call('apply_migration', { name: '0002_drop.sql', sql: 'DROP TABLE public.todos;' }, service);
    assert.equal(danger.isError, true);
    assert.match(danger.content[0].text, /dangerous/);
    // A read-only token can't write even when writes are allowed.
    const ro = await call('apply_migration', { name: '0003_x.sql', sql: 'select 1;' }, readToken);
    assert.equal(ro.isError, true);
    assert.match(ro.content[0].text, /^403/);
    const audit = await s.ctx.db.query(
      `SELECT count(*)::int AS n FROM stopalava.audit_log WHERE action = 'migration.apply'`,
    );
    assert.equal(audit.rows[0].n, 1, 'MCP actions are audited like any other');
  } finally {
    s.ctx.cfg.mcp.allowWrites = false;
  }
});

test('authentication, origin, batches and transport', async () => {
  assert.equal((await rpc('tools/list', undefined, 'stp_pat_wrong')).status, 401);
  const anon = await s.ctx.jwt.anonKey;
  assert.ok([401, 403].includes((await rpc('tools/list', undefined, anon)).status));
  assert.equal((await rpc('tools/list', undefined, readToken, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await rpc('tools/list', undefined, readToken, { origin: 'null' })).status, 403);
  const batch = await s.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${readToken}` },
    payload: [
      { jsonrpc: '2.0', id: 'a', method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b', method: 'tools/list' },
    ],
    remoteAddress: newIp(),
  });
  assert.deepEqual(
    batch.json().map((r: { id: string }) => r.id),
    ['a', 'b'],
  );
  assert.equal(
    (
      await s.app.inject({
        method: 'GET',
        url: '/mcp',
        headers: { authorization: `Bearer ${readToken}` },
        remoteAddress: newIp(),
      })
    ).statusCode,
    405,
  );
  assert.equal((await rpc('tools/call', { name: 'nope' })).body.error.code, -32602);
});
