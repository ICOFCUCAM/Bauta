// @ts-check
/** Talks to the BautaBase API with an access token or the service_role key. */

export class ApiError extends Error {
  /** @param {string} message @param {number} status @param {string} code @param {string} [requestId] */
  constructor(message, status, code, requestId) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    /** A protected operation that was refused (privileged access). @type {{ method: string; path: string; body?: unknown } | undefined} */
    this.operation = undefined;
  }
}

const KEY = 'bauta.studio.key';
/**
 * Stored in place of a team member's session token: the token itself is in an HttpOnly cookie that
 * scripts can't read (M1.14), and requests say "use the cookie" with this header.
 */
export const COOKIE_SESSION = 'cookie';
/** The requests the server runs on the selected branch (src/branches/scope.ts lists them). */
const BRANCHED = /^\/(rest\/v1\/|admin\/v1\/(sql$|schema$|migrations|database\/))/;

export const api = {
  /** @type {string | null} */
  key: null,
  /**
   * The signed-in credential (from /admin/v1/me).
   * @type {{ kind: 'service_key' | 'token' | 'member'; label: string; name: string | null; permissions: string[]; member: { id: string; email: string; role: string; mfa: string } | null } | null}
   */
  me: null,

  /** Whether the signed-in credential has a permission. @param {string} permission */
  can(permission) {
    return Boolean(this.me?.permissions.includes(permission));
  },

  load() {
    try {
      this.key = sessionStorage.getItem(KEY);
    } catch {
      this.key = null;
    }
    return this.key;
  },

  /**
   * The credential headers for a request: the cookie marker, or the key or token itself.
   * @returns {Record<string, string>}
   */
  authHeaders() {
    return this.key === COOKIE_SESSION ? { 'x-bauta-studio': 'cookie' } : { apikey: this.key ?? '' };
  },

  /** Whether the credential is a team member's session in the cookie. */
  get cookieSession() {
    return this.key === COOKIE_SESSION;
  },

  /** @param {string} key */
  save(key) {
    this.key = key;
    try {
      // Session storage: gone when the tab closes; never written to localStorage.
      sessionStorage.setItem(KEY, key);
    } catch {
      /* private mode */
    }
  },

  /**
   * Acting as a user (design 12): data requests (REST, Storage, GraphQL) carry the user's short-lived
   * token, so Studio shows what that user sees under row level security. Admin requests don't.
   * @type {{ id: string; token: string; email: string; userId: string; expiresAt: number; readOnly: boolean } | null}
   */
  impersonation: null,

  /**
   * The branch Studio works on (the sidebar's branch switcher), null for main. Sent as
   * x-bauta-branch with the requests the server runs on a branch: the SQL editor, the table
   * editor, the Database pages and migrations. Kept per tab, like the key.
   * @type {string | null}
   */
  branch: (() => {
    try {
      return sessionStorage.getItem(`${KEY}.branch`);
    } catch {
      return null;
    }
  })(),

  /** @param {string | null} name */
  setBranch(name) {
    this.branch = name && name !== 'main' ? name : null;
    try {
      if (this.branch) sessionStorage.setItem(`${KEY}.branch`, this.branch);
      else sessionStorage.removeItem(`${KEY}.branch`);
    } catch {
      /* private mode */
    }
    document.dispatchEvent(new Event('bauta:branch-changed'));
  },

  /** @param {typeof api.impersonation} imp */
  setImpersonation(imp) {
    this.impersonation = imp;
    try {
      if (imp) sessionStorage.setItem(`${KEY}.impersonation`, JSON.stringify(imp));
      else sessionStorage.removeItem(`${KEY}.impersonation`);
    } catch {
      /* private mode */
    }
  },

  /** The active impersonation, if it hasn't expired. */
  acting() {
    if (!this.impersonation) {
      try {
        const raw = sessionStorage.getItem(`${KEY}.impersonation`);
        if (raw) this.impersonation = JSON.parse(raw);
      } catch {
        /* ignore */
      }
    }
    if (this.impersonation && this.impersonation.expiresAt * 1000 < Date.now()) this.setImpersonation(null);
    return this.impersonation;
  },

  clear() {
    this.setImpersonation(null);
    this.key = null;
    this.me = null;
    try {
      sessionStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  },

  /**
   * @param {string} method
   * @param {string} path
   * @param {{ body?: unknown; raw?: BodyInit; query?: Record<string, string | number | undefined>; headers?: Record<string, string>; as?: 'json' | 'text' | 'blob' | 'response'; anonymous?: boolean }} [opts]
   * @returns {Promise<any>}
   */
  async request(method, path, opts = {}) {
    /** @type {Record<string, string>} */
    const headers = opts.anonymous ? { ...opts.headers } : { ...this.authHeaders(), ...opts.headers };
    const imp = opts.anonymous ? null : this.acting();
    if (imp && /^\/(rest|storage|graphql)\/v1\//.test(path)) headers.authorization = `Bearer ${imp.token}`;
    // On a branch: administrators' requests follow it, also while acting as one of the app's users.
    const onBranch = !opts.anonymous && this.branch && BRANCHED.test(path);
    if (onBranch) headers['x-bauta-branch'] = /** @type {string} */ (this.branch);
    let body = opts.raw;
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const qs = opts.query
      ? '?' +
        new URLSearchParams(
          Object.entries(opts.query)
            .filter(([, v]) => v !== undefined && v !== '')
            .map(([k, v]) => [k, String(v)]),
        )
      : '';
    let res = await fetch(path + (qs === '?' ? '' : qs), { method, headers, body });
    // A protected operation (privileged access): use this member's approval for it, if there is one.
    // Some are approved for one exact request: try each approval until one fits (a miss uses none up).
    if (res.status === 428 && this.me?.member && !headers['x-bauta-approval']) {
      for (const mine of await this.approvalsFor(method, path)) {
        headers['x-bauta-approval'] = mine;
        res = await fetch(path + (qs === '?' ? '' : qs), { method, headers, body });
        if (res.status !== 428) break;
      }
    }
    if (opts.as === 'response') return res;
    if (!res.ok) {
      let payload = {};
      try {
        payload = await res.json();
      } catch {
        /* not JSON */
      }
      const p = /** @type {any} */ (payload);
      // The branch is gone (deleted, or merged and cleaned up): back to main.
      if (onBranch && p.error === 'branch_not_found') this.setBranch(null);
      const err = new ApiError(
        p.message ?? res.statusText,
        res.status,
        p.error ?? 'http_error',
        p.request_id ?? res.headers.get('x-request-id') ?? undefined,
      );
      // What was refused, so Studio can offer to ask for an approval for exactly this.
      // The body goes with it: some approvals are for one exact request.
      if (p.error === 'approval_required')
        err.operation = { method, path, ...(opts.body !== undefined && { body: opts.body }) };
      throw err;
    }
    if (opts.as === 'text') return res.text();
    if (opts.as === 'blob') return res.blob();
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  },

  /**
   * The ids of this member's approvals for an operation on a path, still unused and in time.
   * @param {string} method @param {string} path @returns {Promise<string[]>}
   */
  async approvalsFor(method, path) {
    const r = await fetch('/admin/v1/privileged/requests?status=approved', { headers: this.authHeaders() });
    if (!r.ok) return [];
    const rows = /** @type {any[]} */ (await r.json());
    return rows
      .filter((x) => x.method === method && x.path === path && x.requested_member === this.me?.member?.id)
      .map((x) => String(x.id));
  },

  /** @param {string} path @param {any} [query] */
  get(path, query) {
    return this.request('GET', path, { query });
  },
  /** @param {string} path @param {unknown} [body] */
  post(path, body) {
    return this.request('POST', path, { body: body ?? {} });
  },
  /** @param {string} path @param {unknown} body */
  put(path, body) {
    return this.request('PUT', path, { body });
  },
  /** @param {string} path @param {unknown} body */
  patch(path, body) {
    return this.request('PATCH', path, { body });
  },
  /** @param {string} path */
  del(path) {
    return this.request('DELETE', path);
  },

  /** Run SQL through the admin SQL endpoint. @param {string} query @param {boolean} [readOnly] */
  sql(query, readOnly = false) {
    return this.post('/admin/v1/sql', { query, read_only: readOnly });
  },
};
