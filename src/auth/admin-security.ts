import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { noticeTemplate, type NoticeEvent } from './notices.js';
import { EMAIL_KINDS, renderMail, type EmailKind, type EmailVars } from './hooks.js';
import type { KeyAlgorithm } from './keys.js';
import { authEmail } from './mailer.js';
import { sealAuthAudit, verifyAuthAudit } from './audit-chain.js';
import { findUserById, isBanned } from './users.js';

/**
 * Auth security administration (design 11): signing keys and their public JWKS, email templates,
 * an overview of hooks and trusted issuers, and a user's sessions.
 */
/**
 * Revoke an impersonation everywhere: its access token (by session id, on every server) and any
 * refresh token ever issued in its session family.
 */
export async function revokeImpersonation(ctx: Ctx, id: string, userId: string) {
  await ctx.db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE family::text = $1 AND NOT revoked`, [id]);
  await ctx.db.query(
    `INSERT INTO auth.session_revocations (session_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [id, userId],
  );
  await ctx.db.query(`SELECT pg_notify('bauta_coordination', $1)`, [
    JSON.stringify({ type: 'session_revoked', id, from: 'database' }),
  ]);
  await ctx.jwt.revoked?.sync();
}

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
    if (!(EMAIL_KINDS as readonly string[]).includes(raw)) throw new ApiError(404, `No email of kind "${raw}"`);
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
    OldEmail: 'old@example.com',
    Phone: '•••• 4567',
    Provider: 'GitHub',
    FactorType: 'authenticator app',
    IP: '203.0.113.7',
    Device: 'Firefox on Linux',
    Reasons: 'a new device, a new network',
  });
  /** The built-in email, with placeholders where the values go. */
  const builtIn = (kind: EmailKind) => {
    if (kind.endsWith('_notification')) return noticeTemplate(kind.replace(/_notification$/, '') as NoticeEvent);
    if (kind === 'reauthentication') {
      const r = authEmail(kind, '{{ .Email }}', '', '{{ .Token }}', 0);
      return {
        subject: r.subject,
        html: r.html.replace(/expires in 0 minutes/g, 'expires in {{ .ExpiresInMinutes }} minutes'),
        text_body: r.text.replace(/expires in 0 minutes/g, 'expires in {{ .ExpiresInMinutes }} minutes'),
      };
    }
    const m = authEmail(kind, '{{ .Email }}', '{{ .ConfirmationURL }}', '{{ .Token }}', 0);
    const minutes = (s: string) => s.replace(/expires in 0 minutes/g, 'expires in {{ .ExpiresInMinutes }} minutes');
    return { subject: m.subject, html: minutes(m.html), text_body: minutes(m.text) };
  };

  app.get('/admin/v1/auth/email-templates', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(`SELECT kind, subject, html, text_body, updated_at FROM auth.email_templates`);
    return {
      variables: ['ConfirmationURL', 'Token', 'TokenHash', 'SiteURL', 'Email', 'RedirectTo', 'ExpiresInMinutes'],
      notice_variables: ['Email', 'SiteURL', 'OldEmail', 'Phone', 'Provider', 'FactorType', 'IP', 'Device', 'Reasons'],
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
    if (
      !kind.endsWith('_notification') &&
      !/\{\{\s*\.(ConfirmationURL|Token|TokenHash)\s*\}\}/.test(b.html + b.text_body)
    )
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

  // ------------------------------------------------------------------ audit trail

  /**
   * The Auth audit trail (auth.audit_log_entries), newest first: filter by user (the actor, or the
   * user an admin acted on), action, text (actor, action, IP) and time; page with the x-next-cursor
   * header's value as `cursor`.
   */
  /** Check the trail's hash chain (0081): chain what's new, then recompute it from base to head. */
  app.get('/auth/v1/admin/audit/verify', async (req) => {
    await requireService(ctx, req);
    await sealAuthAudit(ctx.db);
    return verifyAuthAudit(ctx.db);
  });

  app.get('/auth/v1/admin/audit', async (req, reply) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string | undefined>;
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, ...v: unknown[]) => {
      let s = sql;
      for (const x of v) {
        args.push(x);
        s = s.replace('?', '$' + String(args.length));
      }
      where.push(s);
    };
    if (q.user_id) {
      if (!/^[0-9a-f-]{36}$/i.test(q.user_id)) throw new ApiError(400, 'user_id is a user id', 'invalid_user_id');
      add(`(payload->>'actor_id' = ? OR payload->'traits'->>'user_id' = ?)`, q.user_id, q.user_id);
    }
    if (q.action) add(`payload->>'action' = ?`, q.action);
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      add(
        `(payload->>'actor_username' ILIKE ? OR payload->>'action' ILIKE ? OR ip_address ILIKE ? OR payload->'traits'->>'user_email' ILIKE ?)`,
        like,
        like,
        like,
        like,
      );
    }
    for (const k of ['since', 'until'] as const) {
      if (!q[k]) continue;
      const t = new Date(q[k]!);
      if (Number.isNaN(t.getTime())) throw new ApiError(400, `${k} is not a date`, 'invalid_time');
      add(k === 'since' ? 'created_at >= ?::timestamptz' : 'created_at < ?::timestamptz', t.toISOString());
    }
    if (q.cursor) {
      const m = /^(.+)~([0-9a-f-]{36})$/i.exec(q.cursor);
      if (!m || Number.isNaN(new Date(m[1]).getTime())) throw new ApiError(400, 'Invalid cursor', 'invalid_cursor');
      add('(created_at, id) < (?::timestamptz, ?::uuid)', m[1], m[2]);
    }
    args.push(limit + 1);
    const { rows } = await db.query(
      `SELECT id, created_at, created_at::text AS at_text, ip_address, payload
         FROM auth.audit_log_entries ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC, id DESC LIMIT $${args.length}`,
      args,
    );
    if (rows.length > limit) {
      rows.length = limit;
      const last = rows[rows.length - 1];
      reply.header('x-next-cursor', `${last.at_text}~${last.id}`);
    }
    return rows.map(({ at_text: _, ...r }) => r);
  });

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

  // ------------------------------------------------------------------ impersonation (design 12)

  /**
   * Act as a user: a short-lived access token (no refresh token) that carries who issued it and why.
   * Read-only unless chosen otherwise; writes made with it are audited against the administrator;
   * ending it revokes the token on every server.
   */
  app.post('/auth/v1/admin/users/:id/impersonate', async (req) => {
    const c = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as { reason?: unknown; minutes?: unknown; read_only?: unknown };
    const reason = String(b.reason ?? '').trim();
    if (reason.length < 5) throw new ApiError(400, 'reason is required (at least 5 characters), e.g. a ticket number');
    // At most an hour, and never longer than an access token lives: ending an impersonation early is
    // tracked for that long.
    const maxMinutes = Math.max(1, Math.min(60, Math.floor(ctx.cfg.accessTokenTtlSec / 60)));
    const minutes = b.minutes === undefined ? Math.min(15, maxMinutes) : Number(b.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > maxMinutes)
      throw new ApiError(400, `minutes must be 1 to ${maxMinutes}`);
    const readOnly = b.read_only !== false;
    const user = /^[0-9a-f-]{36}$/i.test(id) ? await findUserById(db, id) : undefined;
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    if (isBanned(user)) throw new ApiError(409, 'This user is banned; unban them before acting as them', 'user_banned');
    const actor = req.adminActor?.label ?? (c.role === 'service_role' ? 'service_role' : String(c.sub ?? 'unknown'));
    const impId = randomUUID();
    const expires = new Date(Date.now() + minutes * 60_000);
    await db.query(
      `INSERT INTO auth.impersonations (id, user_id, actor, reason, read_only, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
      [impId, user.id, actor, reason.slice(0, 300), readOnly, expires],
    );
    const providers = (
      await db.query(`SELECT DISTINCT provider FROM auth.identities WHERE user_id = $1`, [user.id])
    ).rows.map((r) => r.provider as string);
    const token = await ctx.jwt.signClaims(
      {
        sub: user.id,
        role: 'authenticated',
        email: user.email,
        phone: user.phone,
        app_metadata: { ...user.app_metadata, provider: providers[0] ?? 'email', providers },
        user_metadata: user.user_metadata,
        session_id: impId,
        aal: 'aal1',
        amr: [{ method: 'impersonation', timestamp: Math.floor(Date.now() / 1000) }],
        is_anonymous: user.is_anonymous,
        impersonation: { id: impId, by: actor, reason: reason.slice(0, 300), read_only: readOnly },
      },
      minutes * 60,
    );
    await audit(ctx, req, c, 'auth.impersonation.start', user.id, {
      impersonation: impId,
      reason,
      minutes,
      read_only: readOnly,
    });
    return {
      id: impId,
      access_token: token,
      token_type: 'bearer',
      expires_at: Math.floor(expires.getTime() / 1000),
      read_only: readOnly,
      user: { id: user.id, email: user.email },
    };
  });

  app.get('/auth/v1/admin/impersonations', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(
      `SELECT i.id, i.user_id, u.email, i.actor, i.reason, i.read_only, i.created_at, i.expires_at, i.ended_at,
              (i.ended_at IS NULL AND i.expires_at > now()) AS active
         FROM auth.impersonations i LEFT JOIN auth.users u ON u.id = i.user_id
        ORDER BY i.created_at DESC LIMIT 200`,
    );
    return rows;
  });

  /** End an impersonation now: its token stops working on every server. */
  app.post('/auth/v1/admin/impersonations/:id/end', async (req) => {
    const c = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    const { rows } = await db.query(
      `UPDATE auth.impersonations SET ended_at = now() WHERE id::text = $1 AND ended_at IS NULL RETURNING user_id`,
      [id],
    );
    if (!rows[0]) throw new ApiError(404, 'No active impersonation with that id');
    await revokeImpersonation(ctx, id, rows[0].user_id);
    await audit(ctx, req, c, 'auth.impersonation.end', rows[0].user_id, { impersonation: id });
    return { ended: id };
  });
}
