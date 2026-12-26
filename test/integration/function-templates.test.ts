import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import sharp from 'sharp';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/**
 * Each Edge Function starter in Studio's "New function" gallery, deployed as it is and invoked.
 * Calls to third parties (Claude, Resend) go to local fakes that answer as those APIs do: the
 * Anthropic SDK reads ANTHROPIC_BASE_URL, set as a secret; the Resend example has its fixed
 * address swapped for the fake's, which is the only change made to any template's source.
 * The Stripe webhook starter is covered by the Studio browser test.
 */
const studioModule: string = '../../studio/app/pages/function-templates.js';
const { FUNCTION_TEMPLATES } = (await import(studioModule)) as {
  FUNCTION_TEMPLATES: { id: string; title: string; secrets?: string[]; source: string }[];
};
const source = (id: string) => {
  const t = FUNCTION_TEMPLATES.find((x) => x.id === id);
  assert.ok(t, id);
  return t.source;
};

let s: Server;
let base: string;
let service: string;
let anon: string;
let fake: HttpServer;
let fakeUrl: string;
/** What the fakes were sent. */
const seen: { path: string; headers: Record<string, unknown>; body: any }[] = [];

before(async () => {
  fake = createHttp((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const json = body ? JSON.parse(body) : null;
      seen.push({ path: req.url ?? '', headers: req.headers, body: json });
      // Anthropic Messages API: a stream of server-sent events, or one message with a tool call.
      if (req.url === '/v1/messages' && json?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const ev = (type: string, data: object) =>
          res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev('message_start', {
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: json.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        });
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        for (const text of ['Hello', ' from', ' the fake'])
          ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
        ev('content_block_stop', { index: 0 });
        ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
        ev('message_stop', {});
        return res.end();
      }
      if (req.url === '/v1/messages') {
        res.setHeader('content-type', 'application/json');
        return res.end(
          JSON.stringify({
            id: 'msg_2',
            type: 'message',
            role: 'assistant',
            model: json.model,
            stop_reason: 'tool_use',
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 20 },
            content: [
              {
                type: 'tool_use',
                id: 'tu_1',
                name: 'recipe',
                input: {
                  title: 'Dal',
                  servings: 2,
                  ingredients: [{ item: 'lentils', amount: '200 g' }],
                  steps: ['Cook'],
                },
              },
            ],
          }),
        );
      }
      // Resend: POST /emails.
      if (req.url === '/emails') {
        res.setHeader('content-type', 'application/json');
        if (req.headers.authorization !== 'Bearer re_test_key') {
          res.statusCode = 401;
          return res.end(JSON.stringify({ message: 'API key is invalid' }));
        }
        return res.end(JSON.stringify({ id: 'email_1' }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  s = await freshServer('bauta_test_function_templates', {
    FUNCTIONS_DIR: '/tmp/bauta-test-function-templates',
    // The fakes listen on 127.0.0.1; real deployments keep private addresses blocked.
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
    AUTH_EMAIL_CONFIRM: 'false',
  });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  s.ctx.cfg.auth.externalUrl = base; // BAUTA_URL inside functions
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
});

after(async () => {
  await s?.close();
  fake?.close();
  for (const k of ['FUNCTIONS_DIR', 'WEBHOOK_ALLOW_PRIVATE_NETWORKS', 'AUTH_EMAIL_CONFIRM']) delete process.env[k];
});

const admin = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { apikey: service, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};
async function deploy(name: string, src: string, opts: Record<string, unknown> = {}) {
  const r = await admin('PUT', `/admin/v1/functions/${name}`, { source: src, ...opts });
  assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.json)}`);
}
const invoke = (name: string, init: RequestInit & { path?: string } = {}) =>
  fetch(`${base}/functions/v1/${name}${init.path ?? ''}`, { ...init, headers: { apikey: anon, ...init.headers } });
async function signUp(email: string) {
  const r = await fetch(`${base}/auth/v1/signup`, {
    method: 'POST',
    headers: { apikey: anon, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'function templates 1' }),
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  return { token: j.access_token as string, id: j.user.id as string };
}

test('hello world: a name in, a greeting out', async () => {
  await deploy('hello-world', source('hello-world'));
  const r = await invoke('hello-world', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada' }),
  });
  assert.deepEqual(await r.json(), { message: 'Hello, Ada!' });
  assert.deepEqual(await (await invoke('hello-world')).json(), { message: 'Hello, world!' });
});

test('database access: rows come through the API as the caller, so policies apply', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.todos (id serial PRIMARY KEY, title text, done boolean DEFAULT false,
                               user_id uuid DEFAULT auth.uid());
    ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own ON public.todos FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
    GRANT SELECT, INSERT ON public.todos TO authenticated;
    GRANT USAGE ON SEQUENCE public.todos_id_seq TO authenticated;
  `);
  await s.ctx.schema.load();
  const ann = await signUp('ann.fn@example.com');
  const bob = await signUp('bob.fn@example.com');
  await s.ctx.db.query(`INSERT INTO public.todos (title, user_id) VALUES ('ann task', $1), ('bob task', $2)`, [
    ann.id,
    bob.id,
  ]);
  await deploy('database-access', source('database-access'));
  const r = await invoke('database-access', { headers: { authorization: `Bearer ${ann.token}` } });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).todos, [{ id: 1, title: 'ann task', done: false }]);
  // Without a user token the anon role sees nothing (it has no grant): the API's answer is passed on.
  const guest = await invoke('database-access');
  assert.ok(guest.status >= 400);
  assert.ok((await guest.json()).error);
});

test('storage upload: the caller’s file lands in their own folder', async () => {
  await admin('POST', '/storage/v1/bucket', { id: 'uploads', public: false });
  await s.ctx.db.query(`
    CREATE POLICY own_uploads ON storage.objects FOR INSERT TO authenticated
      WITH CHECK (bucket_id = 'uploads' AND (storage.foldername(name))[1] = auth.uid()::text);
  `);
  const ann = await signUp('ann.upload@example.com');
  await deploy('storage-upload', source('storage-upload'));
  const form = new FormData();
  form.set('file', new Blob(['hello file'], { type: 'text/plain' }), 'notes v1.txt');
  const r = await invoke('storage-upload', {
    method: 'POST',
    headers: { authorization: `Bearer ${ann.token}` },
    body: form,
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.match(j.path, new RegExp(`^${ann.id}/[0-9a-f-]{36}-notes_v1\\.txt$`));
  const { rows } = await s.ctx.db.query(
    `SELECT owner::text FROM storage.objects WHERE bucket_id = 'uploads' AND name = $1`,
    [j.path],
  );
  assert.equal(rows[0]?.owner, ann.id);
  // No session: refused before anything is stored.
  assert.equal((await invoke('storage-upload', { method: 'POST', body: form })).status, 401);
  assert.equal((await invoke('storage-upload')).status, 405);
});

test('node built-ins: node:crypto and node:buffer', async () => {
  await deploy('node-builtins', source('node-builtins'));
  const j = await (await invoke('node-builtins', { method: 'POST', body: 'abc' })).json();
  assert.equal(j.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(j.base64, 'YWJj');
  assert.match(j.nonce, /^[0-9a-f]{32}$/);
});

test('HTTP router (Hono): several routes in one function', async () => {
  // Downloads jsr:@hono/hono at deploy time.
  await deploy('router', source('router'));
  assert.deepEqual(await (await invoke('router')).json(), { ok: true });
  assert.deepEqual(await (await invoke('router', { path: '/hello/Ada' })).json(), { message: 'Hello, Ada!' });
  const echo = await invoke('router', {
    path: '/echo',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ a: 1 }),
  });
  assert.deepEqual(await echo.json(), { a: 1 });
  assert.equal((await invoke('router', { path: '/nope' })).status, 404);
});

test('Claude starters: streamed text and structured output, against a fake Messages API', async () => {
  for (const id of ['stream-text-ai', 'generate-recipes-ai'])
    assert.deepEqual(FUNCTION_TEMPLATES.find((t) => t.id === id)!.secrets, ['ANTHROPIC_API_KEY']);
  for (const [name, value] of [
    ['ANTHROPIC_API_KEY', 'sk-ant-test'],
    ['ANTHROPIC_BASE_URL', fakeUrl],
  ])
    assert.equal((await admin('PUT', `/admin/v1/function-secrets/${name}`, { value })).status < 300, true);
  // Downloads npm:@anthropic-ai/sdk at deploy time.
  await deploy('stream-text-ai', source('stream-text-ai'), { allowed_hosts: ['127.0.0.1'] });
  const r = await invoke('stream-text-ai', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Say hello' }),
  });
  assert.equal(r.status, 200, await r.clone().text());
  assert.match(String(r.headers.get('content-type')), /text\/event-stream/);
  const events = await r.text();
  assert.equal(events, 'data: "Hello"\n\ndata: " from"\n\ndata: " the fake"\n\ndata: [DONE]\n\n');
  const sent = seen.filter((x) => x.path === '/v1/messages').at(-1)!;
  // The key from the secret (as x-api-key or a bearer token, by SDK version).
  assert.ok(
    sent.headers['x-api-key'] === 'sk-ant-test' || sent.headers.authorization === 'Bearer sk-ant-test',
    JSON.stringify(sent.headers),
  );
  assert.equal(sent.body.stream, true);
  assert.deepEqual(sent.body.messages, [{ role: 'user', content: 'Say hello' }]);

  await deploy('generate-recipes-ai', source('generate-recipes-ai'), { allowed_hosts: ['127.0.0.1'] });
  const recipe = await invoke('generate-recipes-ai', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dish: 'dal' }),
  });
  assert.equal(recipe.status, 200);
  assert.deepEqual(await recipe.json(), {
    title: 'Dal',
    servings: 2,
    ingredients: [{ item: 'lentils', amount: '200 g' }],
    steps: ['Cook'],
  });
  const asked = seen.filter((x) => x.path === '/v1/messages').at(-1)!;
  assert.deepEqual(asked.body.tool_choice, { type: 'tool', name: 'recipe' });
  assert.equal(asked.body.messages[0].content, 'Write a recipe for dal.');
  // Without the host allowed, the call is blocked by the function's outbound policy.
  await deploy('generate-recipes-ai', source('generate-recipes-ai'), { allowed_hosts: ['api.anthropic.com'] });
  const blocked = await invoke('generate-recipes-ai', { method: 'POST', body: '{}' });
  assert.ok(blocked.status >= 500);
});

test('send emails: the key goes as a bearer token, the email API’s answer comes back', async () => {
  const src = source('send-email');
  assert.ok(src.includes("'https://api.resend.com/emails'"));
  await admin('PUT', '/admin/v1/function-secrets/RESEND_API_KEY', { value: 're_test_key' });
  await deploy('send-email', src.replace('https://api.resend.com', fakeUrl), { allowed_hosts: ['127.0.0.1'] });
  const missing = await invoke('send-email', { method: 'POST', body: JSON.stringify({ to: 'a@example.com' }) });
  assert.equal(missing.status, 400);
  const r = await invoke('send-email', {
    method: 'POST',
    body: JSON.stringify({ to: 'ada@example.com', subject: 'Hi' }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { id: 'email_1' });
  const sent = seen.filter((x) => x.path === '/emails').at(-1)!;
  assert.equal(sent.headers.authorization, 'Bearer re_test_key');
  assert.deepEqual(sent.body, {
    from: 'BautaBase <onboarding@resend.dev>',
    to: 'ada@example.com',
    subject: 'Hi',
    html: '<p>Hello</p>',
  });
});

test('image transformation: a resized copy of a public image', async () => {
  await admin('POST', '/storage/v1/bucket', { id: 'avatars', public: true });
  const png = await sharp({ create: { width: 800, height: 400, channels: 3, background: '#3a6' } })
    .png()
    .toBuffer();
  const up = await fetch(`${base}/storage/v1/object/avatars/me.png`, {
    method: 'POST',
    headers: { apikey: service, authorization: `Bearer ${service}`, 'content-type': 'image/png' },
    body: png,
  });
  assert.equal(up.status, 200, await up.text());
  await deploy('image-transform', source('image-transform'));
  assert.equal((await invoke('image-transform')).status, 400);
  const r = await invoke('image-transform', { path: '?path=avatars/me.png&width=200&height=100' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'public, max-age=3600');
  const meta = await sharp(Buffer.from(await r.arrayBuffer())).metadata();
  assert.equal(meta.width, 200);
  assert.equal(meta.height, 100);
});

test('WebSocket server: hello on open, each message echoed', async () => {
  const { default: WebSocket } = await import('ws');
  await deploy('websocket-server', source('websocket-server'));
  assert.equal((await invoke('websocket-server')).status, 426);
  const ws = new WebSocket(`${base.replace('http', 'ws')}/functions/v1/websocket-server?apikey=${anon}`);
  const got: string[] = [];
  ws.on('message', (m) => got.push(m.toString()));
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  const until = async (n: number) => {
    for (let i = 0; i < 400 && got.length < n; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(got.length >= n, JSON.stringify(got));
  };
  await until(1);
  assert.equal(JSON.parse(got[0]).type, 'hello');
  ws.send('ping');
  await until(2);
  assert.deepEqual(JSON.parse(got[1]), { type: 'echo', text: 'ping' });
  const closed = new Promise<void>((r) => ws.on('close', () => r()));
  ws.close(1000);
  await closed;
});
