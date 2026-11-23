// Stopalava Edge Functions harness. Runs inside a Deno process with no
// permissions except a connection to the egress gateway (and the env vars it
// was explicitly given).
//
// Lifecycle (one process = one request, always):
//   1. stdin line 1: {nonce, token, gateway, entry}. Load the function, then
//      report READY. A process can wait "warm" here before a request exists.
//   2. stdin line 2: the request. Handle it, stream the response, exit.
//
// Every protocol line on stdout starts with the per-process nonce, which user
// code never learns, so whatever the function prints can't forge a result:
//   <nonce>R               ready
//   <nonce>H{status,headers}  response head
//   <nonce>C<base64>       response body chunk
//   <nonce>E{logs,error?}  end of response
//   <nonce>X{error,logs}   failed before a response started

const encoder = new TextEncoder();
// Captured before user code runs, so the function can't intercept or replace them.
const stdoutWrite = Deno.stdout.writeSync.bind(Deno.stdout);
const realFetch = globalThis.fetch.bind(globalThis);
const exit = Deno.exit.bind(Deno);

const writeAll = (s) => {
  const bytes = encoder.encode(s);
  let off = 0;
  while (off < bytes.length) off += stdoutWrite(bytes.subarray(off));
};

const reader = Deno.stdin.readable.pipeThrough(new TextDecoderStream()).getReader();
let pending = '';
const nextLine = async () => {
  for (;;) {
    const i = pending.indexOf('\n');
    if (i >= 0) {
      const line = pending.slice(0, i);
      pending = pending.slice(i + 1);
      return line;
    }
    const { value, done } = await reader.read();
    if (done) return null;
    pending += value;
  }
};

const init = JSON.parse((await nextLine()) ?? '{}');
const { nonce, token, gateway, entry } = init;
const emit = (kind, payload) => writeAll(`\n${nonce}${kind}${payload === undefined ? '' : payload}\n`);

const MAX_LOG_LINES = 200;
const logs = [];
const fmt = (v) => {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  console[level] = (...args) => {
    if (logs.length < MAX_LOG_LINES) logs.push({ level, msg: args.map(fmt).join(' ').slice(0, 2000), at: Date.now() });
  };
}

const b64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// fetch goes through the gateway (SSRF protection, allowed_hosts, logging).
// Redirects are followed here one validated hop at a time.
globalThis.fetch = async (resource, init) => {
  let req = new Request(resource, init);
  let body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
  for (let hop = 0; hop < 6; hop++) {
    const res = await realFetch(gateway, {
      method: 'POST',
      headers: {
        'x-egress-token': token,
        'x-egress-url': req.url,
        'x-egress-method': req.method,
        'x-egress-headers': JSON.stringify([...req.headers]),
      },
      body,
    });
    if (res.status === 599) throw new TypeError(`fetch to ${req.url} refused: ${await res.text()}`);
    const status = Number(res.headers.get('x-egress-status'));
    const headers = new Headers(JSON.parse(res.headers.get('x-egress-headers') ?? '[]'));
    const location = headers.get('location');
    if ([301, 302, 303, 307, 308].includes(status) && location && (init?.redirect ?? 'follow') === 'follow') {
      const next = new URL(location, req.url);
      const keepBody = status === 307 || status === 308;
      const nextHeaders = new Headers(req.headers);
      // Like browsers: never forward credentials to a different origin.
      if (next.origin !== new URL(req.url).origin) {
        for (const h of ['authorization', 'cookie', 'proxy-authorization']) nextHeaders.delete(h);
      }
      req = new Request(next.toString(), { method: keepBody ? req.method : 'GET', headers: nextHeaders });
      if (!keepBody) body = undefined;
      continue;
    }
    return new Response([101, 204, 205, 304].includes(status) ? null : res.body, { status, headers });
  }
  throw new TypeError('Too many redirects');
};

// Capture the handler from Deno.serve(handler) / Deno.serve(opts, handler) / Deno.serve({ handler }).
let handler;
Deno.serve = (a, b) => {
  handler = typeof a === 'function' ? a : typeof b === 'function' ? b : a?.handler;
  return {
    finished: Promise.resolve(),
    shutdown: async () => {},
    ref() {},
    unref() {},
    addr: { hostname: '0.0.0.0', port: 8000, transport: 'tcp' },
  };
};

const fail = (error) => {
  emit('X', JSON.stringify({ error, logs }));
  exit(0);
};

// Phase 1: load the function.
try {
  const mod = await import(entry);
  handler ??= mod.default?.fetch?.bind(mod.default) ?? (typeof mod.default === 'function' ? mod.default : undefined);
} catch (e) {
  fail(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
}
if (typeof handler !== 'function') fail('The function must call Deno.serve(handler) or export default { fetch }');
emit('R');

// Phase 2: exactly one request.
const line = await nextLine();
if (line === null) exit(0); // released without a request (e.g. the pool was shrunk)
const request = JSON.parse(line);
let res;
try {
  const req = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body && !['GET', 'HEAD'].includes(request.method) ? unb64(request.body) : undefined,
  });
  res = await handler(req);
  if (!(res instanceof Response)) fail('The handler must return a Response');
} catch (e) {
  fail(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
}

emit('H', JSON.stringify({ status: res.status, headers: [...res.headers] }));
let streamError;
try {
  if (res.body) {
    for await (const chunk of res.body) {
      for (let i = 0; i < chunk.length; i += 48 * 1024) emit('C', b64(chunk.subarray(i, i + 48 * 1024)));
    }
  }
} catch (e) {
  streamError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}
emit('E', JSON.stringify({ logs, ...(streamError && { error: streamError }) }));
exit(0);
