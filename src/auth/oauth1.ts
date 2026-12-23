// OAuth 1.0a request signing (RFC 5849, HMAC-SHA1), for the deprecated Twitter sign-in (gap 164).
// Node's crypto only: the signature base string is the method, the URL without its query, and
// every oauth_*, query and form parameter, percent-encoded and sorted.
import { createHmac, randomBytes } from 'node:crypto';

/** RFC 3986 percent-encoding, as OAuth 1.0a requires (encodeURIComponent leaves !'()* alone). */
export const pct = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface OAuth1Credentials {
  consumerKey: string;
  consumerSecret: string;
  /** The request or access token, once there is one. */
  token?: string;
  tokenSecret?: string;
}

/** The signature base string (RFC 5849 3.4.1). */
export function signatureBase(method: string, url: string, params: [string, string][]): string {
  const u = new URL(url);
  const all: [string, string][] = [...params, ...[...u.searchParams.entries()]];
  const normal = all
    .map(([k, v]) => [pct(k), pct(v)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  // Scheme and host in lower case, default ports dropped (the URL parser does both), no query.
  const base = `${u.protocol}//${u.host}${u.pathname}`;
  return [method.toUpperCase(), pct(base), pct(normal)].join('&');
}

/** HMAC-SHA1 over the base string, keyed by the consumer secret and the token secret. */
export function sign(base: string, consumerSecret: string, tokenSecret = ''): string {
  return createHmac('sha1', `${pct(consumerSecret)}&${pct(tokenSecret)}`)
    .update(base)
    .digest('base64');
}

/**
 * The Authorization header for one request. `extra` are oauth_* parameters of this step
 * (oauth_callback, oauth_verifier); `form` the request's form body parameters, which are signed too.
 */
export function authorizationHeader(
  method: string,
  url: string,
  creds: OAuth1Credentials,
  extra: Record<string, string> = {},
  form: Record<string, string> = {},
  fixed?: { nonce: string; timestamp: string },
): string {
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: fixed?.nonce ?? randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: fixed?.timestamp ?? String(Math.floor(Date.now() / 1000)),
    oauth_version: '1.0',
    ...(creds.token && { oauth_token: creds.token }),
    ...extra,
  };
  const base = signatureBase(method, url, [...Object.entries(oauth), ...Object.entries(form)]);
  oauth.oauth_signature = sign(base, creds.consumerSecret, creds.tokenSecret);
  return (
    'OAuth ' +
    Object.entries(oauth)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${pct(k)}="${pct(v)}"`)
      .join(', ')
  );
}

/** Make a signed request; the answer is form-encoded (token steps) or JSON (API calls). */
export async function oauth1Fetch(
  method: 'GET' | 'POST',
  url: string,
  creds: OAuth1Credentials,
  extra: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    method,
    headers: { authorization: authorizationHeader(method, url, creds, extra), accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  const text = await res.text();
  if (text.length > 1_000_000) throw new Error('provider response too large');
  return { status: res.status, text };
}
