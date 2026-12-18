import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { ApiKey, LeakReport } from './api-keys.js';

/**
 * Leaked secret keys (batch 9 theme 8). A secret key is marked leaked when a browser page on
 * another site sends it, or when a secret scanner reports finding it (in a repository, a paste, a
 * log). Each new leak is logged as `security.secret_key_leaked` (an alert rule can raise an
 * incident from it), shown on the API keys page and in the advisors, and the key can be rotated
 * in one step.
 *
 * The scanner endpoint takes GitHub secret scanning's report shape — `[{token, type, url,
 * source}]` — signed with SECRET_SCANNING_SECRET: `X-Bauta-Signature: sha256=<hex HMAC of the
 * body>`. Its answer labels each token it knows, as GitHub expects.
 */

const MAX_ITEMS = 100;

/** Raise a newly leaked key once: a log entry for alerts and drains, and the audit log. */
export async function raiseLeak(ctx: Ctx, req: FastifyRequest, key: ApiKey, revoked: boolean) {
  ctx.telemetry?.log({
    service: 'security',
    level: 'error',
    event: 'security.secret_key_leaked',
    request_id: req.id,
    message: revoked
      ? `The secret key “${key.name}” leaked and was revoked`
      : `The secret key “${key.name}” leaked: rotate it`,
    data: { api_key: key.id, name: key.name, source: key.leak_source, url: key.leak_url, revoked },
  });
  await audit(ctx, req, { role: 'service_role', actor: 'secret-scanner' }, 'api_key.leaked', key.id, {
    name: key.name,
    source: key.leak_source,
    url: key.leak_url,
    revoked,
  });
}

/** The findings in a report body, or a 400. */
export function leakItems(body: unknown): LeakReport[] {
  const list = Array.isArray(body) ? body : (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(list) || !list.length)
    throw new ApiError(400, 'Send a JSON array of findings: [{"token": "...", "url": "..."}]', 'validation_failed');
  if (list.length > MAX_ITEMS) throw new ApiError(400, `At most ${MAX_ITEMS} findings per report`, 'validation_failed');
  return list.map((x, i) => {
    if (!x || typeof x !== 'object' || typeof (x as LeakReport).token !== 'string')
      throw new ApiError(400, `Finding ${i + 1} has no token`, 'validation_failed');
    const f = x as Record<string, unknown>;
    return {
      token: String(f.token).slice(0, 200),
      type: typeof f.type === 'string' ? f.type : undefined,
      url: typeof f.url === 'string' ? f.url : undefined,
      source: typeof f.source === 'string' ? f.source : undefined,
    };
  });
}

export function signatureOk(secret: string, body: string, header: unknown) {
  const m = typeof header === 'string' ? /^sha256=([0-9a-f]{64})$/i.exec(header.trim()) : null;
  if (!m) return false;
  const want = createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(m[1], 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

export function secretScanningRoutes(app: FastifyInstance, ctx: Ctx) {
  void app.register(async (scope) => {
    // The signature covers the exact bytes sent: keep the body as text.
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 256 * 1024 }, (_req, body, done) =>
      done(null, body),
    );
    scope.post('/secret-scanning/v1/report', async (req, reply) => {
      const secret = ctx.cfg.apiKeys.scanningSecret;
      if (!secret || !ctx.apiKeys)
        throw new ApiError(404, 'Secret scanning reports are turned off (SECRET_SCANNING_SECRET)', 'not_found');
      const raw = typeof req.body === 'string' ? req.body : '';
      if (!signatureOk(secret, raw, req.headers['x-bauta-signature']))
        throw new ApiError(401, 'The report signature is missing or wrong', 'invalid_signature');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new ApiError(400, 'The body is not JSON', 'invalid_json');
      }
      const { results, leaked } = await ctx.apiKeys.reportLeaks(leakItems(parsed), ctx.cfg.apiKeys.revokeLeaked);
      for (const l of leaked) await raiseLeak(ctx, req, l.key, l.revoked);
      return reply.send(results);
    });
  });
}
