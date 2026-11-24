import { createClient, type StopalavaClient } from './index.js';
import type { ClientOptions, SessionStorage } from './types.js';

/**
 * Server-side rendering helpers (design 10): keep the session in cookies, so a server (Next.js,
 * SvelteKit, Remix, Astro, Express...) and the browser share one signed-in user, the way
 * @supabase/ssr does. Large sessions are split across several cookies (browsers cap each near
 * 4 KB) and stored base64url-encoded, so any value is cookie-safe.
 */

export interface CookieOptions {
  path?: string;
  domain?: string;
  maxAge?: number;
  sameSite?: 'lax' | 'strict' | 'none';
  secure?: boolean;
  httpOnly?: boolean;
}

export interface CookieMethods {
  /** All cookies of the request. */
  getAll(): { name: string; value: string }[] | Promise<{ name: string; value: string }[]>;
  /** Set (or, with maxAge 0, delete) cookies on the response. Optional where a request can't set cookies. */
  setAll?(cookies: { name: string; value: string; options: CookieOptions }[]): void | Promise<void>;
}

const CHUNK = 3180;
const PREFIX = 'base64-';
const DEFAULTS: CookieOptions = { path: '/', sameSite: 'lax', maxAge: 400 * 24 * 3600, httpOnly: false };

const cookieName = (key: string) => key.replace(/[^A-Za-z0-9_-]/g, '-');
const b64encode = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const b64decode = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

/** A session storage that reads and writes (chunked) cookies. */
export function cookieStorage(cookies: CookieMethods, options: CookieOptions = {}): SessionStorage {
  const opts = { ...DEFAULTS, ...options };
  const parts = async (key: string) => {
    const name = cookieName(key);
    const all = await cookies.getAll();
    const single = all.find((c) => c.name === name);
    const chunks = all
      .filter((c) => c.name.startsWith(`${name}.`) && /^\d+$/.test(c.name.slice(name.length + 1)))
      .sort((a, b) => Number(a.name.slice(name.length + 1)) - Number(b.name.slice(name.length + 1)));
    return { name, single, chunks };
  };
  return {
    async getItem(key) {
      const { single, chunks } = await parts(key);
      const raw = single ? single.value : chunks.length ? chunks.map((c) => c.value).join('') : null;
      if (raw === null) return null;
      try {
        return raw.startsWith(PREFIX) ? b64decode(raw.slice(PREFIX.length)) : decodeURIComponent(raw);
      } catch {
        return null;
      }
    },
    async setItem(key, value) {
      if (!cookies.setAll) return;
      const { name, single, chunks } = await parts(key);
      const encoded = PREFIX + b64encode(value);
      const out: { name: string; value: string; options: CookieOptions }[] = [];
      const pieces = encoded.length <= CHUNK ? [encoded] : (encoded.match(new RegExp(`.{1,${CHUNK}}`, 'g')) ?? []);
      if (pieces.length === 1) {
        out.push({ name, value: pieces[0], options: opts });
        for (const c of chunks) out.push({ name: c.name, value: '', options: { ...opts, maxAge: 0 } });
      } else {
        pieces.forEach((v, i) => out.push({ name: `${name}.${i}`, value: v, options: opts }));
        for (const c of chunks.slice(pieces.length))
          out.push({ name: c.name, value: '', options: { ...opts, maxAge: 0 } });
        if (single) out.push({ name, value: '', options: { ...opts, maxAge: 0 } });
      }
      await cookies.setAll(out);
    },
    async removeItem(key) {
      if (!cookies.setAll) return;
      const { name, single, chunks } = await parts(key);
      await cookies.setAll(
        [...(single ? [single] : []), ...chunks].map((c) => ({
          name: c.name,
          value: '',
          options: { ...opts, maxAge: 0 },
        })),
      );
      void name;
    },
  };
}

/** A client for server code (route handlers, server components, actions), with the session in cookies. */
export function createServerClient<DB = any>(
  url: string,
  apiKey: string,
  options: Omit<ClientOptions, 'storage'> & { cookies: CookieMethods; cookieOptions?: CookieOptions },
): StopalavaClient<DB> {
  const { cookies, cookieOptions, ...rest } = options;
  return createClient<DB>(url, apiKey, { ...rest, storage: cookieStorage(cookies, cookieOptions) });
}

/** A client for the browser that keeps the session in document.cookie, so the server sees it too. */
export function createBrowserClient<DB = any>(
  url: string,
  apiKey: string,
  options: Omit<ClientOptions, 'storage'> & { cookieOptions?: CookieOptions } = {},
): StopalavaClient<DB> {
  const { cookieOptions, ...rest } = options;
  const doc = (globalThis as { document?: { cookie: string } }).document;
  const cookies: CookieMethods = {
    getAll: () =>
      (doc?.cookie ?? '')
        .split(';')
        .map((c) => c.trim())
        .filter(Boolean)
        .map((c) => {
          const i = c.indexOf('=');
          return { name: decodeURIComponent(c.slice(0, i)), value: c.slice(i + 1) };
        }),
    setAll: (list) => {
      if (!doc) return;
      for (const c of list) doc.cookie = serializeCookie(c.name, c.value, c.options);
    },
  };
  return createClient<DB>(url, apiKey, {
    ...rest,
    storage: cookieStorage(cookies, { ...cookieOptions, httpOnly: false }),
  });
}

/** A Set-Cookie value, for frameworks that want the header (Express: res.append('Set-Cookie', ...)). */
export function serializeCookie(name: string, value: string, o: CookieOptions = {}) {
  return [
    `${encodeURIComponent(name)}=${value}`,
    `Path=${o.path ?? '/'}`,
    o.domain ? `Domain=${o.domain}` : '',
    o.maxAge !== undefined ? `Max-Age=${o.maxAge}` : '',
    o.sameSite ? `SameSite=${o.sameSite[0].toUpperCase()}${o.sameSite.slice(1)}` : '',
    o.secure ? 'Secure' : '',
    o.httpOnly ? 'HttpOnly' : '',
  ]
    .filter(Boolean)
    .join('; ');
}
