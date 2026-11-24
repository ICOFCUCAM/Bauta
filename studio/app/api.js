// @ts-check
/** Talks to the Stopalava API with an access token or the service_role key. */

export class ApiError extends Error {
  /** @param {string} message @param {number} status @param {string} code @param {string} [requestId] */
  constructor(message, status, code, requestId) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

const KEY = 'stopalava.studio.key';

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
    const headers = opts.anonymous ? { ...opts.headers } : { apikey: this.key ?? '', ...opts.headers };
    const imp = opts.anonymous ? null : this.acting();
    if (imp && /^\/(rest|storage|graphql)\/v1\//.test(path)) headers.authorization = `Bearer ${imp.token}`;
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
    const res = await fetch(path + (qs === '?' ? '' : qs), { method, headers, body });
    if (opts.as === 'response') return res;
    if (!res.ok) {
      let payload = {};
      try {
        payload = await res.json();
      } catch {
        /* not JSON */
      }
      const p = /** @type {any} */ (payload);
      throw new ApiError(
        p.message ?? res.statusText,
        res.status,
        p.error ?? 'http_error',
        p.request_id ?? res.headers.get('x-request-id') ?? undefined,
      );
    }
    if (opts.as === 'text') return res.text();
    if (opts.as === 'blob') return res.blob();
    const text = await res.text();
    return text ? JSON.parse(text) : null;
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
