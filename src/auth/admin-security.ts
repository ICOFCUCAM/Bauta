import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { EMAIL_KINDS, renderMail, type EmailKind, type EmailVars } from './hooks.js';
import type { KeyAlgorithm } from './keys.js';
import { authEmail } from './mailer.js';

/**
 * Auth security administration (design 11): signing keys and their public JWKS, email templates,
 * an overview of hooks and trusted issuers, and a user's sessions.
 */
export function authSecurityRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg } = ctx;
  const { keys, hooks } = ctx.auth;

  // ------------------------------------------------------------------ JWKS (public)

  /** Public keys for verifying user access tokens signed with a signing key (Supabase-compatible path). */
  app.get('/auth/v1/.well-known/jwks.json', async (_req, reply) => {
    reply.header('Cache-Control', 'public, max-age=600');
    return keys.jwks();
  });

  // ------------------------------------------------------------------ overview

  app.get('/admin/v1/auth/security', async (req) => {
    await requireService(ctx, req);
    const signer = keys.signer();
    return {
      signing: signer
        ? { mode: 'asymmetric', kid: signer.kid, algorithm: signer.algorithm }
        : { mode: 'shared_secret', algorithm: 'HS256' },
      jwks_url: `${cfg.auth.externalUrl}/auth/v1/.well-known/jwks.json`,
      third_party_issuers: cfg.auth.thirdPartyIssuers.map((i) => ({ issuer: i.issuer, audience: i.audience ?? null })),
      hooks: hooks.configured,
      session_revocation: 'instant',
      access_token_ttl_seconds: cfg.accessTokenTtlSec,
    };
  });

  // ------------------------------------------------------------------ signing keys

  app.get('/admin/v1/auth/signing-keys', async (req) => {
    await requireService(ctx, req);
    return keys.list();
  });

  app.post('/admin/v1/auth/signing-keys', async (req) => {
    const c = await requireService(ctx, req);
    const algorithm = ((req.body ?? {}) as { algorithm?: string }).algorithm ?? 'ES256';
    const key = await keys.create(algorithm as KeyAlgorithm);
    await audit(ctx, req, c, 'auth.signing_key.create', key.kid, { algorithm });
    return key;
  });

  app.post('/admin/v1/auth/signing-keys/:kid/activate', async (req) => {
    const c = await requireService(ctx, req);
    const { kid } = req.params as { kid: string };
    await keys.activate(kid);
    await audit(ctx, req, c, 'auth.signing_key.activate', kid);
    return { ok: true };
  });

  app.post('/admin/v1/auth/signing-keys/:kid/revoke', async (req) => {
    const c = await requireService(ctx, req);
    const { kid } = req.params as { kid: string };
    await keys.revoke(kid);
    await audit(ctx, req, c, 'auth.signing_key.revoke', kid);
    return { ok: true };
  });

  /** Go back to signing with the shared secret; signing keys keep verifying until revoked. */
  app.post('/admin/v1/auth/signing-keys/deactivate', async (req) => {
    const c = await requireService(ctx, req);
    await keys.deactivate();
    await audit(ctx, req, c, 'auth.signing_key.deactivate', null);
    return { ok: true };
  });

  // ------------------------------------------------------------------ email templates

  const kindOf = (raw: string): EmailKind => {
    if (!(EMAIL_KINDS as string[]).includes(raw)) throw new ApiError(404, `No email of kind "${raw}"`);
    return raw as EmailKind;
  };
  const sampleVars = (to: string): EmailVars => ({
    ConfirmationURL: `${cfg.auth.externalUrl}/auth/v1/verify?token=sample&type=signup`,
    Token: '123456',
    TokenHash: 'sample-token-hash',
    SiteURL: cfg.auth.siteUrl,
    Email: to,
    RedirectTo: cfg.auth.siteUrl,
    ExpiresInMinutes: Math.round(cfg.auth.otpTtlSec / 60),
  });
  /** The built-in email, with placeholders where the values go. */
  const builtIn = (kind: EmailKind) => {
    const m = authEmail(kind, '{{ .Email }}', '{{ .ConfirmationURL }}', '{{ .Token }}', 0);
    const minutes = (s: string) => s.replace(/expires in 0 minutes/g, 'expires in {{ .ExpiresInMinutes }} minutes');
    return { subject: m.subject, html: minutes(m.html), text_body: minutes(m.text) };
  };

  app.get('/admin/v1/auth/email-templates', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(`SELECT kind, subject, html, text_body, updated_at FROM auth.email_templates`);
    return {
      variables: ['ConfirmationURL', 'Token', 'TokenHash', 'SiteURL', 'Email', 'RedirectTo', 'ExpiresInMinutes'],
      delivered_by: hooks.configured.send_email ? 'send-email hook' : 'smtp',
      templates: EMAIL_KINDS.map((kind) => {
        const custom = rows.find((r) => r.kind === kind);
        return { kind, custom: Boolean(custom), ...(custom ?? builtIn(kind)), updated_at: custom?.updated_at ?? null };
      }),
    };
  });

  app.put('/admin/v1/auth/email-templates/:kind', async (req) => {
    const c = await requireService(ctx, req);
    const kind = kindOf((req.params as { kind: string }).kind);
    const b = (req.body ?? {}) as { subject?: unknown; html?: unknown; text_body?: unknown };
    if (typeof b.subject !== 'string' || !b.subject.trim() || b.subject.length > 300)
      throw new ApiError(400, 'subject is required (up to 300 characters)');
    if (typeof b.html !== 'string' || b.html.length > 100_000)
      throw new ApiError(400, 'html is required (up to 100 KB)');
    if (typeof b.text_body !== 'string' || b.text_body.length > 50_000)
      throw new ApiError(400, 'text_body is required (up to 50 KB)');
    // Every email must carry the link or the code, or the person can't finish the flow.
    if (!/\{\{\s*\.(ConfirmationURL|Token|TokenHash)\s*\}\}/.test(b.html + b.text_body))
      throw new ApiError(400, 'The template must include {{ .ConfirmationURL }} or {{ .Token }}');
    await db.query(
      `INSERT INTO auth.email_templates (kind, subject, html, text_body) VALUES ($1, $2, $3, $4)
       ON CONFLICT (kind) DO UPDATE SET subject = EXCLUDED.subject, html = EXCLUDED.html,
         text_body = EXCLUDED.text_body, updated_at = now()`,
      [kind, b.subject, b.html, b.text_body],
    );
    await audit(ctx, req, c, 'auth.email_template.update', kind);
    return { ok: true };
  });

  app.delete('/admin/v1/auth/email-templates/:kind', async (req, reply) => {
    const c = await requireService(ctx, req);
    const kind = kindOf((req.params as { kind: string }).kind);
    await db.query(`DELETE FROM auth.email_templates WHERE kind = $1`, [kind]);
    await audit(ctx, req, c, 'auth.email_template.reset', kind);
    return reply.code(204).send();
  });

  /**
   * Rendered previews waiting to be shown in Studio's preview frame. Emails rely on inline styles,
   * which Studio's own policy forbids, so the frame loads the HTML from its own URL with a policy
   * that allows styles and nothing else (no scripts, no connections, sandboxed). The token is the
   * only credential: random, single use, and gone after a minute.
   */
  const frames = new Map<string, { html: string; expires: number }>();
  const FRAME_TTL_MS = 60_000;

  /** Render a template (saved, or the one in the body) with sample values. */
  app.post('/admin/v1/auth/email-templates/:kind/preview', async (req) => {
    await requireService(ctx, req);
    const kind = kindOf((req.params as { kind: string }).kind);
    const b = (req.body ?? {}) as { subject?: unknown; html?: unknown; text_body?: unknown; frame?: unknown };
    const vars = sampleVars('ada@example.com');
    const mail =
      typeof b.subject === 'string' && typeof b.html === 'string' && typeof b.text_body === 'string'
        ? renderMail({ subject: b.subject, html: b.html, text_body: b.text_body }, vars.Email, vars)
        : ((await hooks.renderTemplate(kind, vars.Email, vars)) ?? renderMail(builtIn(kind), vars.Email, vars));
    if (b.frame !== true) return mail;
    const now = Date.now();
    for (const [t, f] of frames) if (f.expires < now) frames.delete(t);
    if (frames.size >= 100) frames.delete(frames.keys().next().value as string);
    const token = randomBytes(24).toString('base64url');
    frames.set(token, { html: mail.html, expires: now + FRAME_TTL_MS });
    return { ...mail, frame_url: `/admin/v1/auth/email-templates/frame/${token}` };
  });

  app.get('/admin/v1/auth/email-templates/frame/:token', async (req, reply) => {
    const token = (req.params as { token: string }).token;
    const f = frames.get(token);
    frames.delete(token);
    if (!f || f.expires < Date.now()) throw new ApiError(404, 'Preview expired', 'not_found');
    return reply
      .header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; font-src https: data:; frame-ancestors 'self'; sandbox",
      )
      .header('X-Frame-Options', 'SAMEORIGIN')
      .type('text/html; charset=utf-8')
      .send(f.html);
  });

  // ------------------------------------------------------------------ a user's sessions

  app.get('/auth/v1/admin/users/:id/sessions', async (req) => {
    await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const { rows } = await db.query(
      `SELECT family AS id, min(created_at) AS created_at, max(created_at) AS refreshed_at,
              (array_agg(user_agent ORDER BY id DESC))[1] AS user_agent,
              (array_agg(ip ORDER BY id DESC))[1] AS ip,
              (array_agg(aal ORDER BY id DESC))[1] AS aal,
              max(expires_at) AS expires_at
         FROM auth.refresh_tokens
        WHERE user_id::text = $1
        GROUP BY family
       HAVING bool_and(NOT revoked) AND max(expires_at) > now()
        ORDER BY max(created_at) DESC`,
      [id],
    );
    return rows;
  });

  app.delete('/auth/v1/admin/users/:id/sessions/:sid', async (req, reply) => {
    const c = await requireService(ctx, req);
    const { id, sid } = req.params as { id: string; sid: string };
    const r = await db.query(
      `UPDATE auth.refresh_tokens SET revoked = true WHERE user_id::text = $1 AND family::text = $2 AND NOT revoked`,
      [id, sid],
    );
    if (!r.rowCount) throw new ApiError(404, 'No such active session');
    await ctx.jwt.revoked?.sync();
    await audit(ctx, req, c, 'user.session.revoke', id, { session_id: sid });
    return reply.code(204).send();
  });
}
