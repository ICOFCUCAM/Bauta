// @ts-check
/**
 * Starter code for new Edge Functions. Each one runs as-is on BautaBase's function runtime:
 * a single file, `Deno.serve(handler)`, outbound fetch through the egress gateway, and only the
 * variables BautaBase injects (BAUTA_URL, BAUTA_ANON_KEY, BAUTA_SERVICE_ROLE_KEY when enabled) plus
 * the secrets you declare.
 */

/** @typedef {{ id: string; title: string; description: string; secrets?: string[]; serviceKey?: boolean; source: string }} FunctionTemplate */

/** @type {FunctionTemplate[]} */
export const FUNCTION_TEMPLATES = [
  {
    id: 'hello-world',
    title: 'Hello world',
    description: 'Reads a name from the request body and answers with JSON.',
    source: `// Runs in a sandbox: no files, no env except declared secrets, and
// outbound fetch only to public hosts (or this function's allowed_hosts).
Deno.serve(async (req) => {
  const { name = 'world' } = req.method === 'POST' ? await req.json() : {};
  return Response.json({ message: \`Hello, \${name}!\` });
});
`,
  },
  {
    id: 'database-access',
    title: 'Database access',
    description:
      "Reads rows through the REST API as the caller, so the table's row level security policies still apply.",
    source: `// Query the database as the person who called this function.
// Their access token is passed on, so row level security decides what they can see.
const url = Deno.env.get('BAUTA_URL')!;
const anonKey = Deno.env.get('BAUTA_ANON_KEY')!;

Deno.serve(async (req) => {
  const auth = req.headers.get('Authorization') ?? \`Bearer \${anonKey}\`;
  const res = await fetch(\`\${url}/rest/v1/todos?select=id,title,done&order=id.desc&limit=20\`, {
    headers: { apikey: anonKey, Authorization: auth },
  });
  if (!res.ok) return Response.json({ error: await res.text() }, { status: res.status });
  return Response.json({ todos: await res.json() });
});
`,
  },
  {
    id: 'storage-upload',
    title: 'Storage upload',
    description: 'Accepts a file in a form upload and stores it in a bucket under the caller’s own folder.',
    source: `// Upload a file to Storage as the caller. Create the bucket first (Storage > New bucket)
// and a policy that lets people write to their own folder.
const url = Deno.env.get('BAUTA_URL')!;
const anonKey = Deno.env.get('BAUTA_ANON_KEY')!;
const BUCKET = 'uploads';

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Send a multipart form with a "file" field', { status: 405 });
  const auth = req.headers.get('Authorization');
  if (!auth) return new Response('Sign in first', { status: 401 });

  // Who is calling? The auth server answers for the token.
  const who = await fetch(\`\${url}/auth/v1/user\`, { headers: { apikey: anonKey, Authorization: auth } });
  if (!who.ok) return new Response('Invalid session', { status: 401 });
  const user = await who.json();

  const form = await req.formData();
  const file = form.get('file');
  if (!(file instanceof File)) return new Response('Missing "file"', { status: 400 });

  const path = \`\${user.id}/\${crypto.randomUUID()}-\${file.name.replace(/[^\\w.-]/g, '_')}\`;
  const put = await fetch(\`\${url}/storage/v1/object/\${BUCKET}/\${path}\`, {
    method: 'POST',
    headers: { apikey: anonKey, Authorization: auth, 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (!put.ok) return Response.json({ error: await put.text() }, { status: put.status });
  return Response.json({ path });
});
`,
  },
  {
    id: 'node-builtins',
    title: 'Node built-in APIs',
    description: 'Uses node:crypto and node:buffer, which the runtime supports alongside web APIs.',
    source: `// Node's built-in modules work with the node: prefix.
import { createHash, randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';

Deno.serve(async (req) => {
  const text = req.method === 'POST' ? await req.text() : 'hello';
  return Response.json({
    sha256: createHash('sha256').update(text).digest('hex'),
    base64: Buffer.from(text).toString('base64'),
    nonce: randomBytes(16).toString('hex'),
  });
});
`,
  },
  {
    id: 'router',
    title: 'HTTP router (Hono)',
    description:
      'Several routes in one function with the Hono router. This is how to build an Express-style server here, since functions answer through Deno.serve rather than app.listen.',
    source: `// Express-style routing in one function.
import { Hono } from 'jsr:@hono/hono@4';

const app = new Hono();
app.get('/', (c) => c.json({ ok: true }));
app.get('/hello/:who', (c) => c.json({ message: \`Hello, \${c.req.param('who')}!\` }));
app.post('/echo', async (c) => c.json(await c.req.json()));

// Requests arrive as /functions/v1/<name>/...: route on the part after the function's name.
Deno.serve((req) => {
  const url = new URL(req.url);
  url.pathname = url.pathname.replace(/^\\/functions\\/v1\\/[^/]+/, '') || '/';
  return app.fetch(new Request(url, req));
});
`,
  },
  {
    id: 'stream-text-ai',
    title: 'Stream text with Claude',
    description: 'Streams a Claude answer back to the browser as it is written, as Server-Sent Events.',
    secrets: ['ANTHROPIC_API_KEY'],
    source: `// Streams an answer from Claude as Server-Sent Events.
// Set the ANTHROPIC_API_KEY secret and allow api.anthropic.com in the function's settings.
import Anthropic from 'npm:@anthropic-ai/sdk';

const client = new Anthropic({ apiKey: Deno.env.get('ANTHROPIC_API_KEY') });

Deno.serve(async (req) => {
  const { prompt } = await req.json();
  const stream = client.messages.stream({
    model: 'claude-opus-5-5',
    max_tokens: 1024,
    messages: [{ role: 'user', content: String(prompt ?? 'Say hello') }],
  });

  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      try {
        for await (const event of stream) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            controller.enqueue(encoder.encode(\`data: \${JSON.stringify(event.delta.text)}\\n\\n\`));
          }
        }
        controller.enqueue(encoder.encode('data: [DONE]\\n\\n'));
      } catch (e) {
        controller.enqueue(encoder.encode(\`event: error\\ndata: \${JSON.stringify(String(e))}\\n\\n\`));
      }
      controller.close();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
});
`,
  },
  {
    id: 'generate-recipes-ai',
    title: 'Structured output with Claude',
    description: 'Asks Claude for a recipe and gets back JSON in a fixed shape, using a tool definition as the schema.',
    secrets: ['ANTHROPIC_API_KEY'],
    source: `// Returns a recipe as JSON in a fixed shape.
// Set the ANTHROPIC_API_KEY secret and allow api.anthropic.com in the function's settings.
import Anthropic from 'npm:@anthropic-ai/sdk';

const client = new Anthropic({ apiKey: Deno.env.get('ANTHROPIC_API_KEY') });

const recipeTool = {
  name: 'recipe',
  description: 'A cooking recipe',
  input_schema: {
    type: 'object' as const,
    properties: {
      title: { type: 'string' },
      servings: { type: 'integer' },
      ingredients: { type: 'array', items: { type: 'object', properties: { item: { type: 'string' }, amount: { type: 'string' } }, required: ['item', 'amount'] } },
      steps: { type: 'array', items: { type: 'string' } },
    },
    required: ['title', 'servings', 'ingredients', 'steps'],
  },
};

Deno.serve(async (req) => {
  const { dish = 'a quick vegetable curry' } = req.method === 'POST' ? await req.json() : {};
  const msg = await client.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 2048,
    tools: [recipeTool],
    tool_choice: { type: 'tool', name: 'recipe' },
    messages: [{ role: 'user', content: \`Write a recipe for \${dish}.\` }],
  });
  const block = msg.content.find((b) => b.type === 'tool_use');
  if (!block || block.type !== 'tool_use') return Response.json({ error: 'No recipe returned' }, { status: 502 });
  return Response.json(block.input);
});
`,
  },
  {
    id: 'stripe-webhook',
    title: 'Stripe webhook',
    description: 'Verifies the Stripe-Signature header (HMAC-SHA256, five-minute tolerance) before trusting an event.',
    secrets: ['STRIPE_WEBHOOK_SECRET'],
    source: `// Receives Stripe events. Turn off "Verify JWT" for this function: Stripe signs its own requests.
// Set STRIPE_WEBHOOK_SECRET (whsec_...) from the Stripe dashboard.
const secret = Deno.env.get('STRIPE_WEBHOOK_SECRET')!;
const TOLERANCE_SECONDS = 300;

async function verify(body: string, header: string | null): Promise<boolean> {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  const sigs = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > TOLERANCE_SECONDS) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(\`\${t}.\${body}\`)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  // Compare in constant time.
  return sigs.some((s) => s.length === expected.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ expected.charCodeAt(i)), 0) === 0);
}

Deno.serve(async (req) => {
  const body = await req.text();
  if (!(await verify(body, req.headers.get('Stripe-Signature')))) return new Response('Bad signature', { status: 400 });
  const event = JSON.parse(body);
  switch (event.type) {
    case 'checkout.session.completed':
      console.log('Checkout completed', event.data.object.id);
      break;
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      console.log('Subscription changed', event.data.object.id, event.data.object.status);
      break;
    default:
      console.log('Unhandled event', event.type);
  }
  return Response.json({ received: true });
});
`,
  },
  {
    id: 'send-email',
    title: 'Send emails',
    description: 'Sends an email through an email API (Resend in this example) with a key kept as a secret.',
    secrets: ['RESEND_API_KEY'],
    source: `// Sends an email. Set RESEND_API_KEY and allow api.resend.com in the function's settings.
const apiKey = Deno.env.get('RESEND_API_KEY')!;

Deno.serve(async (req) => {
  const { to, subject, html } = await req.json();
  if (!to || !subject) return Response.json({ error: 'to and subject are required' }, { status: 400 });
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: \`Bearer \${apiKey}\`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'BautaBase <onboarding@resend.dev>', to, subject, html: html ?? '<p>Hello</p>' }),
  });
  return Response.json(await res.json(), { status: res.status });
});
`,
  },
  {
    id: 'image-transform',
    title: 'Image transformation',
    description:
      'Returns a resized copy of an image from a public bucket, using BautaBase’s built-in image transformations.',
    source: `// Resize an image from a public bucket: /functions/v1/<name>?path=avatars/me.png&width=200
const url = Deno.env.get('BAUTA_URL')!;

Deno.serve(async (req) => {
  const q = new URL(req.url).searchParams;
  const path = q.get('path');
  if (!path) return new Response('Pass ?path=<bucket>/<file>', { status: 400 });
  const width = Math.min(Number(q.get('width') ?? 400) || 400, 2500);
  const height = q.get('height');
  const params = new URLSearchParams({ width: String(width), resize: q.get('resize') ?? 'cover', quality: '80' });
  if (height) params.set('height', height);
  const res = await fetch(\`\${url}/storage/v1/render/image/public/\${path}?\${params}\`);
  return new Response(res.body, {
    status: res.status,
    headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'image/webp', 'Cache-Control': 'public, max-age=3600' },
  });
});
`,
  },
  {
    id: 'websocket-server',
    title: 'WebSocket server',
    description:
      'Accepts WebSocket connections and echoes each message back; a starting point for chat or live updates. Connect to wss://<server>/functions/v1/<name>?apikey=<publishable key>.',
    source: `// One process per connection, open for up to 15 minutes.
// Browsers can't set headers on a WebSocket, so a key comes in the URL (?apikey= or ?access_token=).
Deno.serve((req) => {
  if (req.headers.get('upgrade') !== 'websocket') {
    return new Response('Connect with a WebSocket', { status: 426, headers: { Upgrade: 'websocket' } });
  }
  const { socket, response } = Deno.upgradeWebSocket(req);
  socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', at: new Date().toISOString() }));
  socket.onmessage = (e) => {
    if (typeof e.data !== 'string') return socket.send(e.data); // binary: send it back as is
    socket.send(JSON.stringify({ type: 'echo', text: e.data }));
  };
  socket.onclose = () => console.log('connection closed');
  socket.onerror = (e) => console.error('socket error', e);
  return response;
});
`,
  },
];
