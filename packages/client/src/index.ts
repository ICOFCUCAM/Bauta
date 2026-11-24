/**
 * @stopalava/client: the official JavaScript/TypeScript client for Stopalava.
 *
 * Zero dependencies. Works in browsers, Node.js 20+, Deno and Bun (uses the
 * global `fetch`, `WebSocket` and `crypto`). Every call resolves to
 * `{ data, error }` and never throws for API errors.
 *
 * Pass your generated `Database` type for end-to-end types:
 *   const db = createClient<Database>(url, anonKey);
 *   const { data } = await db.from('todos').select('*'); // data: Todo[]
 */
import { AuthClient } from './auth.js';
import { Http } from './http.js';
import { QueryBuilder } from './query.js';
import { RealtimeClient } from './realtime.js';
import { StorageClient } from './storage.js';
import { FunctionsClient } from './functions.js';
import type {
  ClientOptions,
  FunctionArgs,
  FunctionName,
  FunctionReturns,
  GenericDatabase,
  Result,
  RowOf,
  TableName,
} from './types.js';

export * from './types.js';
export { AuthClient, MfaApi, AdminApi, PasskeyApi, type Provider } from './auth.js';
export { browserWebAuthn, type WebAuthnProvider } from './webauthn.js';
export { QueryBuilder, type QueryResult } from './query.js';
export { StorageClient, BucketClient, type StoredObject, type Bucket, type TransformOptions } from './storage.js';
export { FunctionsClient, type InvokeOptions } from './functions.js';
export {
  RealtimeClient,
  RealtimeChannel,
  type ChangeEvent,
  type ChannelOptions,
  type ChannelStatus,
  type PresenceState,
  type RealtimeStatus,
} from './realtime.js';

export function createClient<DB = any>(url: string, apiKey: string, options: ClientOptions = {}): StopalavaClient<DB> {
  return new StopalavaClient<DB>(url, apiKey, options);
}

export class StopalavaClient<DB = any> {
  readonly auth: AuthClient;
  readonly storage: StorageClient;
  readonly realtime: RealtimeClient;
  readonly functions: FunctionsClient;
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
    this.functions = new FunctionsClient(this.http);
  }

  /** Start a query on a table or view. With a generated Database type, rows are fully typed. */
  from<T extends TableName<DB>>(table: T): QueryBuilder<RowOf<DB, T>>;
  /** Untyped form (no Database type): `from<MyRow>('table')`. */
  from<Row extends object>(table: DB extends GenericDatabase ? never : string): QueryBuilder<Row>;
  from(table: string): QueryBuilder<Record<string, unknown>> {
    return new QueryBuilder(this.http, table);
  }

  /** Call a SQL function. */
  rpc<F extends FunctionName<DB>>(fn: F, args?: FunctionArgs<DB, F>): Promise<Result<FunctionReturns<DB, F>>>;
  rpc<T = unknown>(fn: DB extends GenericDatabase ? never : string, args?: Record<string, unknown>): Promise<Result<T>>;
  rpc(fn: string, args: Record<string, unknown> = {}): Promise<Result<unknown>> {
    return this.http.request('POST', `/rest/v1/rpc/${encodeURIComponent(fn)}`, { body: args });
  }

  /** Shorthand for `realtime.channel(...)`. */
  channel(topic: string, options?: Parameters<RealtimeClient['channel']>[1]) {
    return this.realtime.channel(topic, options);
  }
}
export {
  cookieStorage,
  createBrowserClient,
  createServerClient,
  serializeCookie,
  type CookieMethods,
  type CookieOptions,
} from './ssr.js';
