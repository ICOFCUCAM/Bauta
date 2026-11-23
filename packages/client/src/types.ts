import type { WebAuthnProvider } from './webauthn.js';

export interface Factor {
  id: string;
  factor_type: 'totp';
  friendly_name: string | null;
  status: 'unverified' | 'verified';
  created_at: string;
  updated_at: string;
}

export interface Identity {
  id: string;
  provider: string;
  email: string | null;
  identity_data: Record<string, unknown>;
  created_at: string;
  last_sign_in_at: string | null;
}

export interface Passkey {
  id: string;
  friendly_name: string | null;
  device_type: 'singleDevice' | 'multiDevice';
  backed_up: boolean;
  transports?: string[];
  created_at: string;
  last_used_at: string | null;
}

export interface User {
  id: string;
  email: string | null;
  phone: string | null;
  role: string;
  user_metadata: Record<string, unknown>;
  app_metadata: Record<string, unknown>;
  email_confirmed_at: string | null;
  phone_confirmed_at: string | null;
  is_anonymous: boolean;
  banned_until: string | null;
  last_sign_in_at: string | null;
  created_at: string;
  updated_at: string;
  identities?: Identity[];
  factors?: Factor[];
  passkeys?: Passkey[];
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

export type AuthEvent =
  'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED' | 'PASSWORD_RECOVERY' | 'MFA_CHALLENGE_VERIFIED';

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
  /** OAuth flow: 'pkce' (default, recommended) or 'implicit'. */
  flowType?: 'pkce' | 'implicit';
  /** Custom fetch implementation. */
  fetch?: typeof fetch;
  /** Custom WebSocket constructor (for runtimes without a global one). */
  WebSocket?: typeof WebSocket;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Passkey implementation for runtimes without navigator.credentials (e.g. a React Native module). */
  webauthn?: WebAuthnProvider;
}

// ---------------------------------------------------------------------------- generated-types support

/** Shape of the `Database` type produced by `npm run gen:types`. */
export interface GenericDatabase {
  public: {
    Tables: Record<
      string,
      { Row: Record<string, unknown>; Insert: Record<string, unknown>; Update: Record<string, unknown> }
    >;
    Views: Record<string, { Row: Record<string, unknown> }>;
    Functions: Record<string, { Args: Record<string, unknown>; Returns: unknown }>;
  };
}

export type TableName<DB> = DB extends GenericDatabase
  ? (keyof DB['public']['Tables'] | keyof DB['public']['Views']) & string
  : string;

export type RowOf<DB, T> = DB extends GenericDatabase
  ? T extends keyof DB['public']['Tables']
    ? DB['public']['Tables'][T]['Row']
    : T extends keyof DB['public']['Views']
      ? DB['public']['Views'][T]['Row']
      : Record<string, unknown>
  : Record<string, unknown>;

export type FunctionName<DB> = DB extends GenericDatabase ? keyof DB['public']['Functions'] & string : string;
export type FunctionArgs<DB, F> = DB extends GenericDatabase
  ? F extends keyof DB['public']['Functions']
    ? DB['public']['Functions'][F]['Args']
    : Record<string, unknown>
  : Record<string, unknown>;
export type FunctionReturns<DB, F> = DB extends GenericDatabase
  ? F extends keyof DB['public']['Functions']
    ? DB['public']['Functions'][F]['Returns']
    : unknown
  : unknown;
