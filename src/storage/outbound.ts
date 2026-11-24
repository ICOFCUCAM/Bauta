import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { guardedLookup, validateWebhookUrl } from '../webhooks/index.js';

/**
 * A fetch() for requests to addresses an administrator typed (imports, migrations): the
 * connection's DNS answers are checked against private and internal ranges as it connects, so a
 * name can't be pointed at an internal service, now or later (DNS rebinding). Redirects are not
 * followed automatically: each hop is checked the same way.
 */
export function guardedFetch(allowPrivate: boolean, production: boolean): typeof fetch {
  const once = (url: URL, init: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      const mod = url.protocol === 'https:' ? https : http;
      const headers = new Headers(init.headers);
      const body = init.body;
      const req = mod.request(
        url,
        {
          method: init.method ?? 'GET',
          headers: (() => {
            const h: Record<string, string> = {};
            headers.forEach((v, k) => (h[k] = v));
            return h;
          })(),
          lookup: guardedLookup(allowPrivate),
          timeout: 60_000,
        },
        (res) => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            for (const x of [v].flat()) h.append(k, x);
          }
          const status = res.statusCode ?? 502;
          const nullBody = status === 204 || status === 304 || (init.method ?? 'GET') === 'HEAD';
          if (nullBody) res.resume();
          resolve(
            new Response(nullBody ? null : (Readable.toWeb(res) as unknown as ReadableStream), { status, headers: h }),
          );
        },
      );
      init.signal?.addEventListener('abort', () => req.destroy(new Error('aborted')));
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      if (body === undefined || body === null) req.end();
      else if (typeof body === 'string' || body instanceof Uint8Array) req.end(body);
      else reject(new Error('guardedFetch: unsupported body type'));
    });

  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    let url = new URL(
      validateWebhookUrl(String(input instanceof Request ? input.url : input), allowPrivate, production),
    );
    for (let hop = 0; hop < 5; hop++) {
      const res = await once(url, init);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc && (init.method ?? 'GET') === 'GET') {
        await res.body?.cancel();
        url = new URL(validateWebhookUrl(new URL(loc, url).toString(), allowPrivate, production));
        continue;
      }
      return res;
    }
    throw new Error('Too many redirects');
  }) as typeof fetch;
}
