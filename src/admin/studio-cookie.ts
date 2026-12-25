import type { FastifyReply, FastifyRequest } from 'fastify';
import { SESSION_PREFIX } from './access.js';

/**
 * Studio's team-member session lives in an HttpOnly, SameSite=Strict cookie (M1.14, D-11), so a
 * script running in the page can't read it. The cookie only counts on a request that also carries
 * `x-bauta-studio: cookie`: a header that a page on another site can't add without a CORS
 * preflight, and that a plain link or form never has. API clients keep using the token itself.
 */
export const STUDIO_COOKIE = 'bauta_studio';
export const STUDIO_HEADER = 'x-bauta-studio';

const secure = (req: FastifyRequest) => req.protocol === 'https';

/** Set on sign-in. No expiry: the browser forgets it when it closes; the server ends it sooner. */
export function setStudioCookie(reply: FastifyReply, req: FastifyRequest, token: string) {
  reply.header(
    'set-cookie',
    `${STUDIO_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${secure(req) ? '; Secure' : ''}`,
  );
}

export function clearStudioCookie(reply: FastifyReply, req: FastifyRequest) {
  reply.header(
    'set-cookie',
    `${STUDIO_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure(req) ? '; Secure' : ''}`,
  );
}

export function studioCookieOf(req: FastifyRequest): string | undefined {
  const raw = req.headers.cookie;
  if (typeof raw !== 'string') return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === STUDIO_COOKIE) return part.slice(i + 1).trim() || undefined;
  }
  return undefined;
}

/** A sign-in request from Studio asks for the cookie instead of the token in the body. */
export const wantsCookie = (req: FastifyRequest) => req.headers[STUDIO_HEADER] === 'cookie';

const CREDENTIAL_FREE = new Set([
  'POST /admin/v1/session',
  'GET /admin/v1/session/options',
  'POST /admin/v1/session/reset',
  'POST /admin/v1/session/reset/complete',
  'POST /admin/v1/session/email-change',
  'POST /admin/v1/session/sso/exchange',
  'POST /admin/v1/invites/accept',
]);

/**
 * onRequest: a Studio request without an explicit credential uses the session in its cookie. Only a
 * member session token counts, and only from Studio's own origin when the browser says where the
 * request came from.
 */
export function useStudioCookie(req: FastifyRequest) {
  if (!wantsCookie(req) || req.headers.apikey || req.headers.authorization) return;
  // Routes that exist to get a session take none: an ended session's cookie, still in the browser,
  // would otherwise be refused as an invalid token before the password was even checked.
  if (CREDENTIAL_FREE.has(`${req.method} ${req.url.split('?')[0]}`)) return;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return;
  const token = studioCookieOf(req);
  if (token?.startsWith(SESSION_PREFIX) && /^[A-Za-z0-9_-]{8,200}$/.test(token)) req.headers.apikey = token;
}
