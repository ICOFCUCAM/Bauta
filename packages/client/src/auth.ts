import type { Http } from './http.js';
import {
  BautaError,
  type AuthEvent,
  type ClientOptions,
  type Factor,
  type Passkey,
  type Result,
  type Session,
  type User,
} from './types.js';
import { browserWebAuthn, type WebAuthnProvider } from './webauthn.js';

/** Built-in providers (and Supabase's names for them), or the name of a custom OpenID Connect provider. */
export type Provider =
  | 'apple'
  | 'azure'
  | 'discord'
  | 'github'
  | 'gitlab'
  | 'google'
  | 'linkedin'
  | 'linkedin_oidc'
  | 'microsoft'
  | 'slack'
  | 'slack_oidc'
  | (string & {});

type AuthListener = (event: AuthEvent, session: Session | null) => void;

const fail = <T>(message: string, code: string, status = 400): Result<T> => ({
  data: null,
  error: new BautaError(message, status, code),
});

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pkcePair() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

export class AuthClient {
  private session: Session | null = null;
  private listeners = new Set<AuthListener>();
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private refreshing?: Promise<Result<Session>>;
  private restored: Promise<void>;
  private storageKey: string;
  /** In-memory fallback for the PKCE verifier when no storage is configured. */
  private memoryVerifier?: string;
  readonly mfa: MfaApi;
  readonly admin: AdminApi;
  readonly passkeys: PasskeyApi;

  constructor(
    private http: Http,
    private options: ClientOptions,
  ) {
    this.storageKey = options.storageKey ?? 'bauta.session';
    this.restored = this.restore();
    this.mfa = new MfaApi(http, this);
    this.admin = new AdminApi(http);
    this.passkeys = new PasskeyApi(http, options.webauthn ?? browserWebAuthn);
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

  /** @internal The current access token, refreshed first if it is about to expire. */
  async accessToken(): Promise<string | undefined> {
    await this.restored;
    if (this.session && this.session.expires_at * 1000 < Date.now() + 5_000) await this.refreshSession();
    return this.session?.access_token;
  }

  async getSession(): Promise<Session | null> {
    await this.restored;
    return this.session;
  }

  /** Subscribe to auth events. Returns an unsubscribe function. */
  onAuthStateChange(listener: AuthListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ------------------------------------------------------------------ sign up / sign in

  /**
   * Create an account. When email confirmation is required, `session` is null
   * until the user clicks the emailed link (or enters the code with verifyOtp).
   */
  async signUp(
    params: ({ email: string; phone?: never } | { phone: string; email?: never }) & {
      password: string;
      options?: { data?: Record<string, unknown>; redirectTo?: string };
      /** @deprecated use options.data */
      data?: Record<string, unknown>;
    },
  ): Promise<Result<{ user: User; session: Session | null }>> {
    const r = await this.http.request<Session | { user: User; session: null }>('POST', '/auth/v1/signup', {
      anonymous: true,
      body: {
        email: params.email,
        phone: params.phone,
        password: params.password,
        data: params.options?.data ?? params.data,
        redirect_to: params.options?.redirectTo,
      },
    });
    if (r.error) return r;
    if ('access_token' in r.data) {
      await this.setSession(r.data, 'SIGNED_IN');
      return { data: { user: r.data.user, session: r.data }, error: null };
    }
    return { data: { user: r.data.user, session: null }, error: null };
  }

  async signInWithPassword(
    params: { email: string; password: string } | { phone: string; password: string },
  ): Promise<Result<Session>> {
    return this.grant('password', params, 'SIGNED_IN');
  }

  /**
   * Sign in with a passkey (Face ID, Touch ID, Windows Hello, a phone or a
   * security key). No email or password needed: the passkey identifies the
   * account. Gives an aal2 session.
   */
  async signInWithPasskey(): Promise<Result<Session>> {
    const o = await this.http.request<{ challenge_id: string; options: unknown }>(
      'POST',
      '/auth/v1/passkeys/authentication/options',
      { anonymous: true, body: {} },
    );
    if (o.error) return o;
    let credential;
    try {
      credential = await this.passkeys.provider.get(o.data.options);
    } catch (e) {
      return passkeyError(e);
    }
    return this.grant('passkey', { challenge_id: o.data.challenge_id, credential }, 'SIGNED_IN');
  }

  /** Sign in without an account (requires AUTH_ANONYMOUS_ENABLED on the server). */
  async signInAnonymously(params: { data?: Record<string, unknown> } = {}): Promise<Result<Session>> {
    const r = await this.http.request<Session>('POST', '/auth/v1/signup', {
      anonymous: true,
      body: { data: params.data },
    });
    if (r.data) await this.setSession(r.data, 'SIGNED_IN');
    return r;
  }

  /** Email a magic link and a 6-digit code. Never reveals whether the account exists. */
  async signInWithOtp(
    params: ({ email: string; phone?: never } | { phone: string; email?: never }) & {
      options?: {
        shouldCreateUser?: boolean;
        redirectTo?: string;
        data?: Record<string, unknown>;
        channel?: 'sms';
      };
    },
  ): Promise<{ error: BautaError | null }> {
    const r = await this.http.request('POST', '/auth/v1/otp', {
      anonymous: true,
      body: {
        email: params.email,
        phone: params.phone,
        channel: params.phone ? (params.options?.channel ?? 'sms') : undefined,
        create_user: params.options?.shouldCreateUser ?? true,
        redirect_to: params.options?.redirectTo,
        data: params.options?.data,
      },
    });
    return { error: r.error };
  }

  /** Complete an email flow with the 6-digit code (or a token hash from a custom link). */
  async verifyOtp(
    params:
      | {
          email: string;
          token: string;
          type: 'email' | 'signup' | 'magiclink' | 'recovery' | 'invite' | 'email_change';
        }
      | { token_hash: string; type: 'email' | 'signup' | 'magiclink' | 'recovery' | 'invite' | 'email_change' }
      | { phone: string; token: string; type: 'sms' | 'phone_change' },
  ): Promise<Result<Session>> {
    const r = await this.http.request<Session>('POST', '/auth/v1/verify', { anonymous: true, body: params });
    if (r.data) await this.setSession(r.data, params.type === 'recovery' ? 'PASSWORD_RECOVERY' : 'SIGNED_IN');
    return r;
  }

  async resetPasswordForEmail(email: string, options: { redirectTo?: string } = {}) {
    const r = await this.http.request('POST', '/auth/v1/recover', {
      anonymous: true,
      body: { email, redirect_to: options.redirectTo },
    });
    return { error: r.error };
  }

  async resend(
    params:
      | { type: 'signup' | 'email_change'; email: string; options?: { redirectTo?: string } }
      | { type: 'sms' | 'phone_change'; phone: string },
  ) {
    const r = await this.http.request('POST', '/auth/v1/resend', {
      anonymous: true,
      body:
        'phone' in params
          ? { type: params.type, phone: params.phone }
          : { type: params.type, email: params.email, redirect_to: params.options?.redirectTo },
    });
    return { error: r.error };
  }

  /**
   * Sign in with an ID token from a provider's own SDK: Sign in with Apple on
   * iOS, Google on Android or One Tap, and other OpenID Connect providers. If
   * you passed a hashed nonce to the provider, pass the raw nonce here. Each
   * token can be used once.
   */
  async signInWithIdToken(params: { provider: Provider; token: string; nonce?: string }): Promise<Result<Session>> {
    return this.grant(
      'id_token',
      { provider: params.provider, id_token: params.token, nonce: params.nonce },
      'SIGNED_IN',
    );
  }

  /**
   * Sign in with an OAuth provider. In a browser this navigates to the
   * provider; elsewhere (or with skipBrowserRedirect) it returns the URL.
   * Uses PKCE by default: call exchangeCodeForSession (or getSessionFromUrl)
   * on the page the provider redirects back to.
   */
  async signInWithOAuth(params: {
    provider: Provider;
    options?: { redirectTo?: string; scopes?: string; skipBrowserRedirect?: boolean };
  }): Promise<Result<{ provider: string; url: string }>> {
    const qs = new URLSearchParams({ provider: params.provider });
    if (params.options?.redirectTo) qs.set('redirect_to', params.options.redirectTo);
    if (params.options?.scopes) qs.set('scopes', params.options.scopes);
    if ((this.options.flowType ?? 'pkce') === 'pkce') {
      const { verifier, challenge } = await pkcePair();
      await this.saveVerifier(verifier);
      qs.set('code_challenge', challenge);
      qs.set('code_challenge_method', 's256');
    }
    const url = `${this.http.baseUrl}/auth/v1/authorize?${qs}`;
    const loc = (globalThis as { location?: { assign(u: string): void } }).location;
    if (!params.options?.skipBrowserRedirect && loc) loc.assign(url);
    return { data: { provider: params.provider, url }, error: null };
  }

  /** Finish a PKCE OAuth sign-in with the `code` the app was redirected back with. */
  async exchangeCodeForSession(authCode: string): Promise<Result<Session>> {
    const verifier = await this.takeVerifier();
    if (!verifier) return fail('No PKCE code verifier found; start the sign-in again', 'missing_code_verifier');
    return this.grant('pkce', { auth_code: authCode, code_verifier: verifier }, 'SIGNED_IN');
  }

  /**
   * Handle the page an email link or OAuth provider redirected to: exchanges
   * a PKCE `?code=`, or adopts `#access_token=...` from the URL fragment.
   */
  async getSessionFromUrl(
    href: string = (globalThis as { location?: { href: string } }).location?.href ?? '',
  ): Promise<Result<Session>> {
    const url = new URL(href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    const error = url.searchParams.get('error') ?? fragment.get('error');
    if (error) {
      return fail(url.searchParams.get('error_description') ?? fragment.get('error_description') ?? error, error);
    }
    const code = url.searchParams.get('code');
    if (code) return this.exchangeCodeForSession(code);
    const access = fragment.get('access_token');
    const refresh = fragment.get('refresh_token');
    if (access && refresh) {
      const user = await this.http.request<User>('GET', '/auth/v1/user', { token: access });
      if (user.error) return user;
      const session: Session = {
        access_token: access,
        refresh_token: refresh,
        token_type: 'bearer',
        expires_in: Number(fragment.get('expires_in') ?? 3600),
        expires_at: Number(fragment.get('expires_at') ?? Math.floor(Date.now() / 1000) + 3600),
        user: user.data,
      };
      await this.setSession(session, fragment.get('type') === 'recovery' ? 'PASSWORD_RECOVERY' : 'SIGNED_IN');
      return { data: session, error: null };
    }
    return fail('No session information in the URL', 'no_session_in_url');
  }

  /** Exchange the refresh token for a new session. Concurrent calls share one request. */
  refreshSession(): Promise<Result<Session>> {
    this.refreshing ??= (async () => {
      const current = this.session;
      if (!current) return fail<Session>('No session to refresh', 'no_session', 401);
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

  // ------------------------------------------------------------------ user & sessions

  async getUser(): Promise<Result<User>> {
    return this.http.request<User>('GET', '/auth/v1/user');
  }

  /**
   * Update password, metadata, email or phone. An email change is confirmed at
   * the new address; a phone change with verifyOtp({ type: 'phone_change' }).
   */
  async updateUser(params: {
    email?: string;
    phone?: string;
    password?: string;
    data?: Record<string, unknown>;
    options?: { redirectTo?: string };
  }): Promise<Result<User>> {
    const r = await this.http.request<User>('PUT', '/auth/v1/user', {
      body: {
        email: params.email,
        phone: params.phone,
        password: params.password,
        data: params.data,
        redirect_to: params.options?.redirectTo,
      },
    });
    if (r.data && this.session) {
      this.session = { ...this.session, user: r.data };
      await this.persist();
      this.emit('USER_UPDATED');
    }
    return r;
  }

  /** Active sessions of the signed-in user (one per device or browser). */
  listSessions() {
    return this.http.request<
      {
        id: string;
        created_at: string;
        refreshed_at: string;
        user_agent: string | null;
        ip: string | null;
        aal: string;
        current: boolean;
      }[]
    >('GET', '/auth/v1/sessions');
  }

  async revokeSession(id: string) {
    return { error: (await this.http.request('DELETE', `/auth/v1/sessions/${encodeURIComponent(id)}`)).error };
  }

  async unlinkIdentity(identityId: string) {
    return {
      error: (await this.http.request('DELETE', `/auth/v1/user/identities/${encodeURIComponent(identityId)}`)).error,
    };
  }

  /** Sign out this device (`local`), every device (`global`), or every other device (`others`). */
  async signOut(options: { scope?: 'local' | 'global' | 'others' } = {}): Promise<{ error: BautaError | null }> {
    let error: BautaError | null = null;
    if (this.session) {
      const r = await this.http.request('POST', '/auth/v1/logout', {
        query: new URLSearchParams({ scope: options.scope ?? 'local' }),
      });
      error = r.error;
    }
    if (options.scope !== 'others') await this.clear();
    return { error };
  }

  // ------------------------------------------------------------------ internals

  private async grant(type: string, body: Record<string, unknown>, event: AuthEvent): Promise<Result<Session>> {
    const r = await this.http.request<Session>('POST', '/auth/v1/token', {
      body,
      anonymous: true,
      query: new URLSearchParams({ grant_type: type }),
    });
    if (r.data) await this.setSession(r.data, event);
    return r;
  }

  /** @internal */
  async setSession(session: Session, event: AuthEvent) {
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

  private async saveVerifier(v: string) {
    this.memoryVerifier = v;
    await this.options.storage?.setItem(`${this.storageKey}-code-verifier`, v);
  }

  private async takeVerifier(): Promise<string | undefined> {
    const stored = (await this.options.storage?.getItem(`${this.storageKey}-code-verifier`)) ?? this.memoryVerifier;
    this.memoryVerifier = undefined;
    await this.options.storage?.removeItem(`${this.storageKey}-code-verifier`);
    return stored ?? undefined;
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

  /** @internal */
  emit(event: AuthEvent) {
    for (const l of this.listeners) {
      try {
        l(event, this.session);
      } catch {
        /* a listener's error must not break auth */
      }
    }
  }
}

/** Multi-factor authentication (TOTP). */
/** Passkeys of the signed-in user. */
export class PasskeyApi {
  constructor(
    private http: Http,
    /** @internal */
    readonly provider: WebAuthnProvider,
  ) {}

  /**
   * Create a passkey for the signed-in user (the browser shows its passkey
   * prompt). Once an account has a passkey or MFA, this needs an aal2 session.
   */
  async register(params: { friendlyName?: string } = {}): Promise<Result<Passkey>> {
    const o = await this.http.request<{ challenge_id: string; options: unknown }>(
      'POST',
      '/auth/v1/passkeys/registration/options',
      { body: {} },
    );
    if (o.error) return o;
    let credential;
    try {
      credential = await this.provider.create(o.data.options);
    } catch (e) {
      return passkeyError(e);
    }
    return this.http.request<Passkey>('POST', '/auth/v1/passkeys/registration/verify', {
      body: { challenge_id: o.data.challenge_id, credential, friendly_name: params.friendlyName },
    });
  }

  list() {
    return this.http.request<Passkey[]>('GET', '/auth/v1/passkeys');
  }

  rename(id: string, friendlyName: string) {
    return this.http.request<Passkey>('PATCH', `/auth/v1/passkeys/${encodeURIComponent(id)}`, {
      body: { friendly_name: friendlyName },
    });
  }

  async remove(id: string) {
    const r = await this.http.request('DELETE', `/auth/v1/passkeys/${encodeURIComponent(id)}`);
    return { error: r.error };
  }
}

/** The user cancelled the passkey prompt, or the device doesn't support passkeys. */
function passkeyError(e: unknown): { data: null; error: BautaError } {
  const name = (e as Error)?.name;
  return fail(
    (e as Error)?.message ?? String(e),
    name === 'NotAllowedError' ? 'passkey_cancelled' : 'passkey_unavailable',
    0,
  ) as {
    data: null;
    error: BautaError;
  };
}

export class MfaApi {
  constructor(
    private http: Http,
    private auth: AuthClient,
  ) {}

  /**
   * Start enrolling an authenticator app. `totp.qr_code` is a QR code image (an SVG data: URL) to
   * put in an <img src>; `totp.secret` is for typing in by hand, and `totp.uri` opens the app directly.
   */
  enroll(params: { factorType?: 'totp'; friendlyName?: string; issuer?: string } = {}) {
    return this.http.request<Factor & { totp: { qr_code: string; secret: string; uri: string } }>(
      'POST',
      '/auth/v1/factors',
      {
        body: { factor_type: params.factorType ?? 'totp', friendly_name: params.friendlyName, issuer: params.issuer },
      },
    );
  }

  challenge(params: { factorId: string }) {
    return this.http.request<{ id: string; expires_at: string }>(
      'POST',
      `/auth/v1/factors/${encodeURIComponent(params.factorId)}/challenge`,
    );
  }

  /** Verify a code; on success the session is upgraded to aal2. */
  async verify(params: { factorId: string; challengeId: string; code: string }): Promise<Result<Session>> {
    const r = await this.http.request<Session>(
      'POST',
      `/auth/v1/factors/${encodeURIComponent(params.factorId)}/verify`,
      {
        body: { challenge_id: params.challengeId, code: params.code },
      },
    );
    if (r.data) await this.auth.setSession(r.data, 'MFA_CHALLENGE_VERIFIED');
    return r;
  }

  async challengeAndVerify(params: { factorId: string; code: string }): Promise<Result<Session>> {
    const ch = await this.challenge(params);
    if (ch.error) return ch;
    return this.verify({ factorId: params.factorId, challengeId: ch.data.id, code: params.code });
  }

  async unenroll(params: { factorId: string }) {
    return {
      error: (await this.http.request('DELETE', `/auth/v1/factors/${encodeURIComponent(params.factorId)}`)).error,
    };
  }

  listFactors() {
    return this.http.request<Factor[]>('GET', '/auth/v1/factors');
  }

  /** current_level is this session's level; next_level is aal2 when the user has a verified factor. */
  getAuthenticatorAssuranceLevel() {
    return this.http.request<{ current_level: 'aal1' | 'aal2'; next_level: 'aal1' | 'aal2'; current_amr: unknown[] }>(
      'GET',
      '/auth/v1/factors/aal',
    );
  }
}

/** User administration. Requires a client created with the service_role key: never ship it to browsers. */
export class AdminApi {
  constructor(private http: Http) {}

  listUsers(params: { page?: number; perPage?: number } = {}) {
    const q = new URLSearchParams({ page: String(params.page ?? 1), per_page: String(params.perPage ?? 50) });
    return this.http.request<{ users: User[] }>('GET', '/auth/v1/admin/users', { query: q, anonymous: true });
  }

  getUserById(id: string) {
    return this.http.request<User>('GET', `/auth/v1/admin/users/${encodeURIComponent(id)}`, { anonymous: true });
  }

  createUser(params: {
    email: string;
    password?: string;
    email_confirm?: boolean;
    user_metadata?: Record<string, unknown>;
    app_metadata?: Record<string, unknown>;
  }) {
    return this.http.request<User>('POST', '/auth/v1/admin/users', { body: params, anonymous: true });
  }

  updateUserById(
    id: string,
    params: {
      user_metadata?: Record<string, unknown>;
      app_metadata?: Record<string, unknown>;
      ban_duration?: number | 'none';
    },
  ) {
    return this.http.request<User>('PUT', `/auth/v1/admin/users/${encodeURIComponent(id)}`, {
      body: params,
      anonymous: true,
    });
  }

  async deleteUser(id: string) {
    return {
      error: (await this.http.request('DELETE', `/auth/v1/admin/users/${encodeURIComponent(id)}`, { anonymous: true }))
        .error,
    };
  }

  inviteUserByEmail(email: string, options: { data?: Record<string, unknown>; redirectTo?: string } = {}) {
    return this.http.request<User>('POST', '/auth/v1/invite', {
      body: { email, data: options.data, redirect_to: options.redirectTo },
      anonymous: true,
    });
  }

  generateLink(params: {
    type: 'signup' | 'magiclink' | 'recovery' | 'invite' | 'email_change';
    email: string;
    newEmail?: string;
    options?: { redirectTo?: string };
  }) {
    return this.http.request<{ user: User; action_link: string; email_otp: string; verification_type: string }>(
      'POST',
      '/auth/v1/admin/generate_link',
      {
        body: {
          type: params.type,
          email: params.email,
          new_email: params.newEmail,
          redirect_to: params.options?.redirectTo,
        },
        anonymous: true,
      },
    );
  }
}
