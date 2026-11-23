/**
 * @stopalava/client: the official JavaScript/TypeScript client for Stopalava.
 *
 * Zero dependencies. Works in browsers, Node.js 20+, Deno and Bun (uses the
 * global `fetch` and `WebSocket`). Every call resolves to `{ data, error }`
 * and never throws for API errors.
 */

// ---------------------------------------------------------------------------- types

export interface User {
  id: string;
  email: string;
  role: string;
  user_metadata: Record<string, unknown>;
  app_metadata: Record<string, unknown>;
  banned_until: string | null;
  last_sign_in_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Session {
  access_token: string;
  token_type: 'bearer';
  expires_in: number;
  expires_at: number;
  refresh_token: string;
  user: User;
}

export type Result<T> = { data: T; error: null } | { data: null; error: StopalavaError };

export class StopalavaError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 for network failures. */
    readonly status: number,
    /** Machine-readable code, e.g. `invalid_credentials`. */
    readonly code: string,
    /** Server request id: include it when reporting problems. */
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'StopalavaError';
  }
}

export type AuthEvent = 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED';

/** Where sessions are persisted. `localStorage` fits this shape. */
export interface SessionStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export interface ClientOptions {
  /** Persist the session (e.g. `localStorage`). Default: memory only. */
  storage?: SessionStorage;
  /** Storage key for the session. Default `stopalava.session`. */
  storageKey?: string;
  /** Refresh the access token shortly before it expires. Default true. */
  autoRefreshToken?: boolean;
  /** Custom fetch implementation. */
  fetch?: typeof fetch;
  /** Custom WebSocket constructor (for runtimes without a global one). */
  WebSocket?: typeof WebSocket;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
}

// ---------------------------------------------------------------------------- client

export function createClient(url: string, apiKey: string, options: ClientOptions = {}): StopalavaClient {
  return new StopalavaClient(url, apiKey, options);
}

export class StopalavaClient {
  readonly auth: AuthClient;
  readonly storage: StorageClient;
  readonly realtime: RealtimeClient;
  /** @internal */
  readonly http: Http;

  constructor(url: string, apiKey: string, options: ClientOptions = {}) {
    if (!url) throw new Error('Stopalava URL is required');
    if (!apiKey) throw new Error('Stopalava API key is required');
    this.http = new Http(url.replace(/\/+$/, ''), apiKey, options);
    this.auth = new AuthClient(this.http, options);
    this.http.auth = this.auth;
    this.storage = new StorageClient(this.http);
    this.realtime = new RealtimeClient(this.http, this.auth, options.WebSocket);
  }

  /** Start a query on a table or view in the public schema. */
  from<Row extends Record<string, unknown> = Record<string, unknown>>(table: string): QueryBuilder<Row> {
    return new QueryBuilder<Row>(this.http, table);
  }

  /** Call a SQL function. */
  rpc<T = unknown>(fn: string, args: Record<string, unknown> = {}): Promise<Result<T>> {
    return this.http.request<T>('POST', `/rest/v1/rpc/${encodeURIComponent(fn)}`, { body: args });
  }
}

// ---------------------------------------------------------------------------- http

interface RequestOptions {
  body?: unknown;
  raw?: BodyInit;
  query?: URLSearchParams;
  headers?: Record<string, string>;
  /** Use only the API key, not the user's token. */
  anonymous?: boolean;
  /** Return the response body as a Blob. */
  blob?: boolean;
}

class Http {
  auth?: AuthClient;
  private fetchImpl: typeof fetch;

  constructor(
    readonly baseUrl: string,
    readonly apiKey: string,
    private options: ClientOptions,
  ) {
    this.fetchImpl = options.fetch ?? ((...a) => fetch(...a));
  }

  async raw(method: string, path: string, opts: RequestOptions = {}): Promise<Response | StopalavaError> {
    const headers: Record<string, string> = { apikey: this.apiKey, ...this.options.headers, ...opts.headers };
    const token = opts.anonymous ? undefined : await this.auth?.accessToken();
    if (token) headers.authorization = `Bearer ${token}`;
    let body: BodyInit | undefined = opts.raw;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['content-type'] = 'application/json';
    }
    const qs = opts.query?.toString();
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}${qs ? `?${qs}` : ''}`, { method, headers, body });
    } catch (e) {
      return new StopalavaError((e as Error).message || 'Network error', 0, 'network_error');
    }
  }

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<Result<T>> {
    const res = await this.raw(method, path, opts);
    if (res instanceof StopalavaError) return { data: null, error: res };
    if (!res.ok) return { data: null, error: await toError(res) };
    if (opts.blob) return { data: (await res.blob()) as T, error: null };
    const text = await res.text();
    return { data: (text ? JSON.parse(text) : null) as T, error: null };
  }
}

async function toError(res: Response): Promise<StopalavaError> {
  let code = 'http_error';
  let message = res.statusText || `HTTP ${res.status}`;
  let requestId = res.headers.get('x-request-id') ?? undefined;
  try {
    const b = await res.json();
    code = b.error ?? code;
    message = b.message ?? message;
    requestId = b.request_id ?? requestId;
  } catch {
    /* non-JSON error body */
  }
  return new StopalavaError(message, res.status, code, requestId);
}

// ---------------------------------------------------------------------------- auth

type AuthListener = (event: AuthEvent, session: Session | null) => void;

export class AuthClient {
  private session: Session | null = null;
  private listeners = new Set<AuthListener>();
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private refreshing?: Promise<Result<Session>>;
  private restored: Promise<void>;
  private storageKey: string;

  constructor(
    private http: Http,
    private options: ClientOptions,
  ) {
    this.storageKey = options.storageKey ?? 'stopalava.session';
    this.restored = this.restore();
  }

  private async restore() {
    const raw = await this.options.storage?.getItem(this.storageKey);
    if (!raw) return;
    try {
      this.session = JSON.parse(raw);
      if (this.session && this.session.expires_at * 1000 < Date.now() + 10_000) await this.refreshSession();
      else this.schedule();
    } catch {
      await this.options.storage?.removeItem(this.storageKey);
    }
  }

  /** @internal The current access token, refreshing it first if it is about to expire. */
  async accessToken(): Promise<string | undefined> {
    await this.restored;
    if (this.session && this.session.expires_at * 1000 < Date.now() + 5_000) await this.refreshSession();
    return this.session?.access_token;
  }

  async getSession(): Promise<Session | null> {
    await this.restored;
    return this.session;
  }

  /** Subscribe to sign-in, sign-out, refresh and update events. Returns an unsubscribe function. */
  onAuthStateChange(listener: AuthListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async signUp(params: { email: string; password: string; data?: Record<string, unknown> }): Promise<Result<Session>> {
    const r = await this.http.request<Session>('POST', '/auth/v1/signup', { body: params, anonymous: true });
    if (r.data) await this.setSession(r.data, 'SIGNED_IN');
    return r;
  }

  async signInWithPassword(params: { email: string; password: string }): Promise<Result<Session>> {
    const r = await this.http.request<Session>('POST', '/auth/v1/token', {
      body: params,
      anonymous: true,
      query: new URLSearchParams({ grant_type: 'password' }),
    });
    if (r.data) await this.setSession(r.data, 'SIGNED_IN');
    return r;
  }

  /** Exchange the refresh token for a new session. Concurrent calls share one request. */
  refreshSession(): Promise<Result<Session>> {
    this.refreshing ??= (async () => {
      const current = this.session;
      if (!current) {
        return { data: null, error: new StopalavaError('No session to refresh', 401, 'no_session') };
      }
      const r = await this.http.request<Session>('POST', '/auth/v1/token', {
        body: { refresh_token: current.refresh_token },
        anonymous: true,
        query: new URLSearchParams({ grant_type: 'refresh_token' }),
      });
      if (r.data) await this.setSession(r.data, 'TOKEN_REFRESHED');
      else if (r.error.status === 401 || r.error.status === 403) await this.clear();
      return r;
    })().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  async getUser(): Promise<Result<User>> {
    return this.http.request<User>('GET', '/auth/v1/user');
  }

  async updateUser(params: { password?: string; data?: Record<string, unknown> }): Promise<Result<User>> {
    const r = await this.http.request<User>('PUT', '/auth/v1/user', { body: params });
    if (r.data && this.session) {
      this.session = { ...this.session, user: r.data };
      await this.persist();
      this.emit('USER_UPDATED');
    }
    return r;
  }

  /** Sign out this device (`local`) or every device (`global`). */
  async signOut(options: { scope?: 'local' | 'global' } = {}): Promise<{ error: StopalavaError | null }> {
    let error: StopalavaError | null = null;
    if (this.session) {
      const r = await this.http.request('POST', '/auth/v1/logout', {
        query: new URLSearchParams({ scope: options.scope ?? 'local' }),
      });
      error = r.error;
    }
    await this.clear();
    return { error };
  }

  private async setSession(session: Session, event: AuthEvent) {
    this.session = session;
    await this.persist();
    this.schedule();
    this.emit(event);
  }

  private async clear() {
    const had = this.session !== null;
    this.session = null;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    await this.options.storage?.removeItem(this.storageKey);
    if (had) this.emit('SIGNED_OUT');
  }

  private async persist() {
    if (this.session) await this.options.storage?.setItem(this.storageKey, JSON.stringify(this.session));
  }

  private schedule() {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.options.autoRefreshToken === false || !this.session) return;
    // Refresh one minute before expiry (or halfway, for very short-lived tokens).
    const ms = this.session.expires_at * 1000 - Date.now();
    const delay = Math.max(1000, Math.min(ms - 60_000, ms / 2));
    this.refreshTimer = setTimeout(() => void this.refreshSession(), delay);
    (this.refreshTimer as { unref?: () => void }).unref?.();
  }

  private emit(event: AuthEvent) {
    for (const l of this.listeners) {
      try {
        l(event, this.session);
      } catch {
        /* a listener's error must not break auth */
      }
    }
  }
}

// ---------------------------------------------------------------------------- query builder

type FilterOp =
  'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike' | 'is' | 'in' | 'cs' | 'cd' | 'fts' | 'wfts';

/** Quote a value for use inside in.(...) / or=(...) lists. */
function listValue(v: unknown): string {
  const s = String(v);
  return /[,()"\\\s]/.test(s) ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : s;
}

function opValue(op: FilterOp, value: unknown): string {
  if (op === 'in') return `in.(${(value as unknown[]).map(listValue).join(',')})`;
  if ((op === 'cs' || op === 'cd') && Array.isArray(value)) return `${op}.{${value.map(listValue).join(',')}}`;
  if ((op === 'cs' || op === 'cd') && typeof value === 'object') return `${op}.${JSON.stringify(value)}`;
  return `${op}.${value === null ? 'null' : String(value)}`;
}

export interface QueryResult<T> {
  data: T | null;
  error: StopalavaError | null;
  /** Total rows matching the filters when `count: 'exact'` was requested. */
  count: number | null;
  status: number;
}

type Mode = 'select' | 'insert' | 'upsert' | 'update' | 'delete';

/**
 * Chainable, awaitable query: `await client.from('todos').select('id,title').eq('done', false)`.
 */
export class QueryBuilder<Row extends Record<string, unknown>, Result = Row[]> implements PromiseLike<
  QueryResult<Result>
> {
  private params = new URLSearchParams();
  private mode: Mode = 'select';
  private body: unknown;
  private prefer: string[] = [];
  private returning = false;
  private singleMode: 'single' | 'maybe' | null = null;

  constructor(
    private http: Http,
    private table: string,
  ) {}

  select(columns = '*', options: { count?: 'exact' } = {}): this {
    if (this.mode === 'select') this.params.set('select', columns);
    else {
      this.returning = true;
      if (columns !== '*') this.params.set('select', columns);
    }
    if (options.count) this.prefer.push(`count=${options.count}`);
    return this;
  }

  insert(values: Partial<Row> | Partial<Row>[]): this {
    this.mode = 'insert';
    this.body = values;
    return this;
  }

  upsert(
    values: Partial<Row> | Partial<Row>[],
    options: { onConflict?: string; ignoreDuplicates?: boolean } = {},
  ): this {
    this.mode = 'upsert';
    this.body = values;
    if (options.onConflict) this.params.set('on_conflict', options.onConflict);
    this.prefer.push(`resolution=${options.ignoreDuplicates ? 'ignore' : 'merge'}-duplicates`);
    return this;
  }

  update(values: Partial<Row>): this {
    this.mode = 'update';
    this.body = values;
    return this;
  }

  delete(): this {
    this.mode = 'delete';
    return this;
  }

  // Filters ------------------------------------------------------------------

  filter(column: keyof Row & string, op: FilterOp, value: unknown): this {
    this.params.append(column, opValue(op, value));
    return this;
  }
  eq(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'eq', value);
  }
  neq(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'neq', value);
  }
  gt(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'gt', value);
  }
  gte(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'gte', value);
  }
  lt(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'lt', value);
  }
  lte(column: keyof Row & string, value: unknown) {
    return this.filter(column, 'lte', value);
  }
  /** SQL LIKE; `%` or `*` are wildcards. */
  like(column: keyof Row & string, pattern: string) {
    return this.filter(column, 'like', pattern.replace(/%/g, '*'));
  }
  ilike(column: keyof Row & string, pattern: string) {
    return this.filter(column, 'ilike', pattern.replace(/%/g, '*'));
  }
  is(column: keyof Row & string, value: null | boolean) {
    return this.filter(column, 'is', value);
  }
  in(column: keyof Row & string, values: unknown[]) {
    return this.filter(column, 'in', values);
  }
  contains(column: keyof Row & string, value: unknown[] | Record<string, unknown>) {
    return this.filter(column, 'cs', value);
  }
  containedBy(column: keyof Row & string, value: unknown[] | Record<string, unknown>) {
    return this.filter(column, 'cd', value);
  }
  textSearch(column: keyof Row & string, query: string, options: { type?: 'plain' | 'websearch' } = {}) {
    return this.filter(column, options.type === 'websearch' ? 'wfts' : 'fts', query);
  }
  not(column: keyof Row & string, op: FilterOp, value: unknown): this {
    this.params.append(column, `not.${opValue(op, value)}`);
    return this;
  }
  /** Raw OR expression, e.g. `.or('status.eq.active,priority.gt.3')`. */
  or(expression: string): this {
    this.params.append('or', `(${expression})`);
    return this;
  }

  // Modifiers ----------------------------------------------------------------

  order(column: keyof Row & string, options: { ascending?: boolean; nullsFirst?: boolean } = {}): this {
    const part = [column, options.ascending === false ? 'desc' : 'asc'];
    if (options.nullsFirst !== undefined) part.push(options.nullsFirst ? 'nullsfirst' : 'nullslast');
    const existing = this.params.get('order');
    this.params.set('order', existing ? `${existing},${part.join('.')}` : part.join('.'));
    return this;
  }
  limit(n: number): this {
    this.params.set('limit', String(n));
    return this;
  }
  /** Inclusive row range, e.g. `.range(0, 9)` for the first ten rows. */
  range(from: number, to: number): this {
    this.params.set('offset', String(from));
    this.params.set('limit', String(to - from + 1));
    return this;
  }
  /** Return exactly one row as an object; errors if zero or several match. */
  single(): QueryBuilder<Row, Row> {
    this.singleMode = 'single';
    return this as unknown as QueryBuilder<Row, Row>;
  }
  /** Return one row as an object, or null if none match. */
  maybeSingle(): QueryBuilder<Row, Row | null> {
    this.singleMode = 'maybe';
    return this as unknown as QueryBuilder<Row, Row | null>;
  }

  // Execution ----------------------------------------------------------------

  then<A = QueryResult<Result>, B = never>(
    onfulfilled?: ((value: QueryResult<Result>) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private async execute(): Promise<QueryResult<Result>> {
    const method = { select: 'GET', insert: 'POST', upsert: 'POST', update: 'PATCH', delete: 'DELETE' }[this.mode];
    const prefer = [...this.prefer];
    if (this.mode !== 'select') prefer.push(`return=${this.returning ? 'representation' : 'minimal'}`);
    const headers: Record<string, string> = {};
    if (prefer.length) headers.prefer = prefer.join(',');
    const res = await this.http.raw(method, `/rest/v1/${encodeURIComponent(this.table)}`, {
      query: this.params,
      body: this.body,
      headers,
    });
    if (res instanceof StopalavaError) return { data: null, error: res, count: null, status: 0 };
    if (!res.ok) return { data: null, error: await toError(res), count: null, status: res.status };

    const range = res.headers.get('content-range');
    const total = range?.split('/')[1];
    const count = total && total !== '*' ? Number(total) : null;
    const text = await res.text();
    let data: unknown = text ? JSON.parse(text) : null;

    if (this.singleMode && Array.isArray(data)) {
      if (data.length > 1 || (data.length === 0 && this.singleMode === 'single')) {
        const err = new StopalavaError(`Expected one row, got ${data.length}`, 406, 'not_single');
        return { data: null, error: err, count, status: 406 };
      }
      data = data[0] ?? null;
    }
    return { data: data as Result, error: null, count, status: res.status };
  }
}

// ---------------------------------------------------------------------------- storage

const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

export class StorageClient {
  constructor(private http: Http) {}

  from(bucket: string): BucketClient {
    return new BucketClient(this.http, bucket);
  }

  listBuckets() {
    return this.http.request<{ id: string; public: boolean }[]>('GET', '/storage/v1/bucket');
  }

  /** Requires the service_role key. */
  createBucket(id: string, options: { public?: boolean; fileSizeLimit?: number; allowedMimeTypes?: string[] } = {}) {
    return this.http.request<{ name: string }>('POST', '/storage/v1/bucket', {
      body: {
        id,
        public: options.public ?? false,
        file_size_limit: options.fileSizeLimit,
        allowed_mime_types: options.allowedMimeTypes,
      },
    });
  }
}

export interface StoredObject {
  id: string;
  name: string;
  size: string;
  mime_type: string;
  sha256: string;
  owner: string | null;
  created_at: string;
  updated_at: string;
}

export class BucketClient {
  constructor(
    private http: Http,
    readonly bucket: string,
  ) {}

  private url(path: string, kind = '') {
    return `/storage/v1/object/${kind}${encodeURIComponent(this.bucket)}/${encodePath(path)}`;
  }

  upload(
    path: string,
    body: Blob | ArrayBuffer | Uint8Array | string,
    options: { contentType?: string; upsert?: boolean } = {},
  ) {
    const contentType =
      options.contentType ??
      (typeof Blob !== 'undefined' && body instanceof Blob && body.type ? body.type : 'application/octet-stream');
    return this.http.request<{ Key: string; Id: string; size: number; sha256: string }>('POST', this.url(path), {
      raw: body as BodyInit,
      headers: { 'content-type': contentType, ...(options.upsert && { 'x-upsert': 'true' }) },
    });
  }

  download(path: string) {
    return this.http.request<Blob>('GET', this.url(path), { blob: true });
  }

  async remove(path: string): Promise<{ error: StopalavaError | null }> {
    return { error: (await this.http.request('DELETE', this.url(path))).error };
  }

  list(prefix = '', options: { limit?: number; offset?: number } = {}) {
    return this.http.request<StoredObject[]>('POST', `/storage/v1/object/list/${encodeURIComponent(this.bucket)}`, {
      body: { prefix, ...options },
    });
  }

  async createSignedUrl(path: string, expiresIn: number): Promise<Result<{ signedUrl: string }>> {
    const r = await this.http.request<{ signedURL: string }>('POST', this.url(path, 'sign/'), { body: { expiresIn } });
    if (r.error) return r;
    return { data: { signedUrl: `${this.http.baseUrl}${r.data.signedURL}` }, error: null };
  }

  /** URL of an object in a public bucket (no request is made). */
  getPublicUrl(path: string): string {
    return `${this.http.baseUrl}${this.url(path, 'public/')}`;
  }
}

// ---------------------------------------------------------------------------- realtime

export interface ChangeEvent<Row = Record<string, unknown>> {
  table: string;
  event: 'INSERT' | 'UPDATE' | 'DELETE';
  /** The row as the subscriber may see it (INSERT/UPDATE). */
  record?: Row;
  /** Primary key of the deleted row (DELETE). */
  old?: Record<string, unknown>;
}

interface Subscription {
  id: string;
  table: string;
  events: string[];
  filter?: Record<string, string>;
  callback: (e: ChangeEvent<any>) => void;
}

export type RealtimeStatus = 'connecting' | 'open' | 'closed';

/**
 * WebSocket change feeds. The connection opens on the first subscription,
 * reconnects with exponential backoff and re-subscribes automatically, and
 * picks up a fresh access token on every reconnect.
 */
export class RealtimeClient {
  private ws?: WebSocket;
  private subs = new Map<string, Subscription>();
  private seq = 0;
  private attempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private closedByUser = false;
  private statusListeners = new Set<(s: RealtimeStatus) => void>();
  status: RealtimeStatus = 'closed';

  constructor(
    private http: Http,
    private auth: AuthClient,
    private WS: typeof WebSocket | undefined,
  ) {}

  /**
   * Subscribe to changes. `filter` uses REST syntax, e.g. `{ room: 'eq.general' }`.
   * Returns a function that unsubscribes.
   */
  subscribe<Row = Record<string, unknown>>(
    options: { table: string; event?: 'INSERT' | 'UPDATE' | 'DELETE' | '*'; filter?: Record<string, string> },
    callback: (e: ChangeEvent<Row>) => void,
  ): () => void {
    const sub: Subscription = {
      id: `s${++this.seq}`,
      table: options.table,
      events: [options.event ?? '*'],
      filter: options.filter,
      callback,
    };
    this.subs.set(sub.id, sub);
    this.closedByUser = false;
    if (this.ws?.readyState === 1) this.sendSubscribe(sub);
    else if (!this.ws || this.ws.readyState > 1) void this.connect();
    return () => {
      this.subs.delete(sub.id);
      if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ type: 'unsubscribe', id: sub.id }));
      if (this.subs.size === 0) this.disconnect();
    };
  }

  onStatusChange(listener: (s: RealtimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  disconnect() {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close(1000);
    this.ws = undefined;
    this.setStatus('closed');
  }

  private setStatus(s: RealtimeStatus) {
    if (this.status === s) return;
    this.status = s;
    for (const l of this.statusListeners) l(s);
  }

  private async connect() {
    const WS = this.WS ?? globalThis.WebSocket;
    if (!WS) throw new Error('No WebSocket implementation available; pass options.WebSocket');
    this.setStatus('connecting');
    const params = new URLSearchParams({ apikey: this.http.apiKey });
    const token = await this.auth.accessToken();
    if (token) params.set('access_token', token);
    const ws = new WS(`${this.http.baseUrl.replace(/^http/, 'ws')}/realtime/v1/websocket?${params}`);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.setStatus('open');
      for (const sub of this.subs.values()) this.sendSubscribe(sub);
    };
    ws.onmessage = (ev) => {
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === 'change') {
        const { type: _t, id, ...change } = msg;
        this.subs.get(id)?.callback(change as ChangeEvent);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.setStatus('closed');
      if (this.closedByUser || this.subs.size === 0) return;
      const delay = Math.min(30_000, 500 * 2 ** this.attempt++);
      this.reconnectTimer = setTimeout(() => void this.connect(), delay);
    };
  }

  private sendSubscribe(sub: Subscription) {
    this.ws?.send(
      JSON.stringify({ type: 'subscribe', id: sub.id, table: sub.table, events: sub.events, filter: sub.filter }),
    );
  }
}
