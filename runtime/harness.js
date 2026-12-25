// Bauta Edge Functions harness. Runs inside a Deno process with no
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
//   <nonce>W               the request was upgraded to a WebSocket (instead of H)
//   <nonce>M{t,d|code,reason}  a WebSocket message (t: m text, b base64) or close (t: c)
//
// After W, stdin stays open and carries the client's side as JSON lines in the
// same shape as M, ending with {t: "c"}.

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

// A variable the function was not given reads as unset, as it would in a process without it, instead
// of throwing: SDKs probe optional variables (the Anthropic SDK reads ANTHROPIC_WEBHOOK_SIGNING_KEY
// and others when it is created). The process still holds only the variables it was given.
const envGet = Deno.env.get.bind(Deno.env);
Deno.env.get = (name) => {
  try {
    return envGet(name);
  } catch (e) {
    if (e instanceof Deno.errors.NotCapable || e instanceof Deno.errors.PermissionDenied) return undefined;
    throw e;
  }
};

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

// WebSockets: Deno.upgradeWebSocket(req) as in Deno, bridged to the client through the server.
const MAX_WS_MESSAGE = 1024 * 1024;
const upgraded = new WeakSet();
let currentRequest;
let wsSocket;
class FunctionWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  CONNECTING = 0;
  OPEN = 1;
  CLOSING = 2;
  CLOSED = 3;
  readyState = 0;
  binaryType = 'blob';
  bufferedAmount = 0;
  extensions = '';
  protocol = '';
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  #queue = Promise.resolve();
  constructor(url) {
    super();
    this.url = url;
  }
  #fire(ev) {
    this.dispatchEvent(ev);
    const h = this[`on${ev.type}`];
    if (typeof h === 'function') h.call(this, ev);
  }
  send(data) {
    if (this.readyState === 0) throw new DOMException('readyState not OPEN', 'InvalidStateError');
    if (this.readyState !== 1) return;
    const out = (bytes, text) => {
      const size = text === undefined ? bytes.byteLength : encoder.encode(text).byteLength;
      if (size > MAX_WS_MESSAGE) throw new RangeError('WebSocket messages are limited to 1 MB');
      emit('M', JSON.stringify(text === undefined ? { t: 'b', d: b64(bytes) } : { t: 'm', d: text }));
    };
    if (typeof data === 'string') return void (this.#queue = this.#queue.then(() => out(undefined, data)));
    if (data instanceof Blob) {
      this.#queue = this.#queue.then(async () => out(new Uint8Array(await data.arrayBuffer())));
      return;
    }
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const copy = bytes.slice();
    this.#queue = this.#queue.then(() => out(copy));
  }
  close(code = 1000, reason = '') {
    if (code !== 1000 && (code < 3000 || code > 4999))
      throw new DOMException('Invalid close code', 'InvalidAccessError');
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.#queue = this.#queue.then(() =>
      emit('M', JSON.stringify({ t: 'c', code, reason: String(reason).slice(0, 120) })),
    );
  }
  _open() {
    this.readyState = 1;
    this.#fire(new Event('open'));
  }
  _message(data) {
    if (this.readyState !== 1) return;
    this.#fire(new MessageEvent('message', { data }));
  }
  _closed(code, reason) {
    if (this.readyState === 3) return;
    const clean = code !== 1006;
    this.readyState = 3;
    if (!clean) this.#fire(new Event('error'));
    this.#fire(new CloseEvent('close', { code, reason, wasClean: clean }));
  }
  get _drained() {
    return this.#queue;
  }
}
Deno.upgradeWebSocket = (req) => {
  if (!currentRequest?.websocket || (req.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket')
    throw new TypeError("Invalid Headers: 'upgrade' header must contain 'websocket'");
  if (wsSocket) throw new TypeError('This request has already been upgraded');
  wsSocket = new FunctionWebSocket(req.url.replace(/^http/, 'ws'));
  const response = new Response(null, { status: 200 });
  upgraded.add(response);
  return { socket: wsSocket, response };
};

const fail = (error, stack) => {
  emit('X', JSON.stringify({ error, ...(stack && { stack: String(stack).slice(0, 8000) }), logs }));
  exit(0);
};
// "TypeError: message" and the stack, for error tracking (the stack is shown to project admins only).
const describe = (e) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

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
currentRequest = request;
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
  fail(describe(e), e instanceof Error ? e.stack : undefined);
}

if (upgraded.has(res)) {
  emit('W');
  wsSocket._open();
  for (;;) {
    const l = await nextLine();
    if (l === null) {
      wsSocket._closed(1006, '');
      break;
    }
    let m;
    try {
      m = JSON.parse(l);
    } catch {
      continue;
    }
    if (m.t === 'm') wsSocket._message(String(m.d));
    else if (m.t === 'b') {
      const bytes = unb64(m.d);
      wsSocket._message(wsSocket.binaryType === 'arraybuffer' ? bytes.buffer : new Blob([bytes]));
    } else if (m.t === 'c') {
      wsSocket._closed(Number(m.code) || 1005, String(m.reason ?? ''));
      break;
    }
  }
  // Let close handlers (and messages they queue) run before the process ends.
  await new Promise((r) => setTimeout(r, 50));
  await wsSocket._drained.catch(() => {});
  emit('E', JSON.stringify({ logs }));
  exit(0);
}

emit('H', JSON.stringify({ status: res.status, headers: [...res.headers] }));
let streamError;
let streamStack;
try {
  if (res.body) {
    for await (const chunk of res.body) {
      for (let i = 0; i < chunk.length; i += 48 * 1024) emit('C', b64(chunk.subarray(i, i + 48 * 1024)));
    }
  }
} catch (e) {
  streamError = describe(e);
  streamStack = e instanceof Error ? String(e.stack ?? '').slice(0, 8000) : undefined;
}
emit('E', JSON.stringify({ logs, ...(streamError && { error: streamError, stack: streamStack }) }));
exit(0);
