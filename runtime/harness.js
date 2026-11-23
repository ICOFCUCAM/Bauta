// Stopalava Edge Functions harness. Runs inside a Deno process with no
// permissions except a connection to the egress gateway (and the env vars it
// was explicitly given). Handles exactly one request, then exits.
//
// Protocol: one JSON object on stdin; the result is written to stdout as a
// line starting with a per-invocation nonce (user code can't know it, so it
// can't forge a result by printing).

const input = JSON.parse(await new Response(Deno.stdin.readable).text());
const { nonce, token, gateway, entry, request } = input;

// Keep originals in this module's scope; user code never sees them.
const realFetch = globalThis.fetch.bind(globalThis);
const write = (s) => Deno.stdout.writeSync(new TextEncoder().encode(s));
const MAX_LOG_LINES = 200;
const logs = [];
const egress = [];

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

// fetch goes through the gateway, which applies SSRF protection and the
// function's host allow-list. Redirects are followed here, one validated hop at a time.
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
    if (res.status === 599) {
      const reason = await res.text();
      egress.push({ url: req.url, error: reason });
      throw new TypeError(`fetch to ${req.url} refused: ${reason}`);
    }
    const status = Number(res.headers.get('x-egress-status'));
    const headers = new Headers(JSON.parse(res.headers.get('x-egress-headers') ?? '[]'));
    egress.push({ url: req.url, status });
    const location = headers.get('location');
    const redirect = init?.redirect ?? 'follow';
    if ([301, 302, 303, 307, 308].includes(status) && location && redirect === 'follow') {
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

const done = (result) => {
  write(`\n${nonce}${JSON.stringify({ ...result, logs, egress })}\n`);
  Deno.exit(0);
};

try {
  const mod = await import(entry);
  handler ??= mod.default?.fetch?.bind(mod.default) ?? (typeof mod.default === 'function' ? mod.default : undefined);
  if (typeof handler !== 'function') {
    done({ error: 'The function must call Deno.serve(handler) or export default { fetch }' });
  }
  const req = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body && !['GET', 'HEAD'].includes(request.method) ? unb64(request.body) : undefined,
  });
  const res = await handler(req);
  if (!(res instanceof Response)) done({ error: 'The handler must return a Response' });
  const bytes = new Uint8Array(await res.arrayBuffer());
  done({ status: res.status, headers: [...res.headers], body: b64(bytes) });
} catch (e) {
  done({ error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
}
