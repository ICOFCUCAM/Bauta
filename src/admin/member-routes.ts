import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { adminTokenOf, SERVICE_KEY_ACTOR as SERVICE, type AdminActor } from './access.js';
import { clearStudioCookie, setStudioCookie, wantsCookie } from './studio-cookie.js';
import type { MemberService } from './members.js';

/**
 * Team members (design 02, stage B): sign-in with password and TOTP, invitations, one's own
 * account, and member management (access:manage).
 */
export function memberRoutes(app: FastifyInstance, ctx: Ctx, members: MemberService) {
  const actorOf = async (req: FastifyRequest): Promise<AdminActor> => {
    await requireService(ctx, req);
    if (!req.adminActor) throw new ApiError(403, 'This needs a member session or access token', 'member_required');
    return req.adminActor;
  };
  const memberOf = async (req: FastifyRequest) => {
    const actor = await actorOf(req);
    if (actor.kind !== 'member' || !actor.member)
      throw new ApiError(403, 'Only a signed-in team member can do this', 'member_required');
    return { actor, member: actor.member, token: adminTokenOf(req)! };
  };
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const claims = (actor: AdminActor) => ({ role: 'service_role' as const, actor: actor.label });

  // ------------------------------------------------------------------ signing in

  app.post('/admin/v1/session', async (req, reply) => {
    const b = body(req);
    const s = await members.signIn(b.email, b.password, req);
    // Studio keeps the session in an HttpOnly cookie, out of reach of the page's scripts (M1.14).
    if (wantsCookie(req)) {
      setStudioCookie(reply, req, s.token);
      return { cookie: true, expires_at: s.expires_at, mfa: s.mfa };
    }
    return { access_token: s.token, expires_at: s.expires_at, mfa: s.mfa };
  });

  app.post('/admin/v1/session/mfa', async (req) => {
    const { actor, token } = await memberOf(req);
    const r = await members.verifyMfa(actor, body(req).code, token, req);
    await audit(ctx, req, claims(actor), 'member.sign_in', actor.member!.id, {
      mfa: true,
      ...(r.recovery_code_used && { recovery_code: true }),
    });
    return r;
  });

  /** Forgot password: always 202, whether or not the email is a member's. */
  app.post('/admin/v1/session/reset', async (req, reply) => {
    await members.requestReset(body(req).email, req);
    return reply.code(202).send({ sent: true });
  });

  app.post('/admin/v1/session/reset/complete', async (req) => {
    const b = body(req);
    const m = await members.completeReset(b.token, b.password, req);
    await audit(ctx, req, { role: 'service_role', actor: `member:${m.email}` }, 'member.password_reset', m.id);
    return { reset: true, email: m.email };
  });

  app.delete('/admin/v1/session', async (req, reply) => {
    const { member, token } = await memberOf(req);
    await members.endSession(member.sessionId!, token);
    if (wantsCookie(req)) clearStudioCookie(reply, req);
    return reply.code(204).send();
  });

  app.post('/admin/v1/invites/accept', async (req) => {
    const b = body(req);
    const m = await members.accept(b.token, b.name, b.password);
    await audit(ctx, req, { role: 'service_role', actor: `member:${m.email}` }, 'member.join', m.id, { role: m.role });
    return m;
  });

  // ------------------------------------------------------------------ one's own account

  app.post('/admin/v1/me/mfa', async (req) => {
    const { actor } = await memberOf(req);
    return members.startMfa(actor);
  });

  app.post('/admin/v1/me/mfa/verify', async (req) => {
    const { actor, token } = await memberOf(req);
    await members.confirmMfa(actor, body(req).code, token);
    await audit(ctx, req, claims(actor), 'member.mfa_enabled', actor.member!.id);
    return { mfa: true };
  });

  /** Recovery codes: how many are left, and a fresh set (shown once). */
  app.get('/admin/v1/me/recovery-codes', async (req) => {
    const { member } = await memberOf(req);
    if (member.mfa !== 'ok') throw new ApiError(403, 'Finish signing in (two-factor code) first', 'mfa_required');
    return members.recoveryCodesLeft(member.id);
  });

  app.post('/admin/v1/me/recovery-codes', async (req) => {
    const { actor } = await memberOf(req);
    const codes = await members.createRecoveryCodes(actor);
    await audit(ctx, req, claims(actor), 'member.recovery_codes_created', actor.member!.id);
    return { codes };
  });

  app.put('/admin/v1/me/password', async (req, reply) => {
    const { actor } = await memberOf(req);
    const b = body(req);
    await members.changePassword(actor, b.current_password, b.password);
    await audit(ctx, req, claims(actor), 'member.password_changed', actor.member!.id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ own profile (batch 9 theme 6)

  app.patch('/admin/v1/me', async (req) => {
    const { actor } = await memberOf(req);
    const m = await members.rename(actor, body(req).name);
    await audit(ctx, req, claims(actor), 'member.profile_updated', m.id, { name: m.name });
    return m;
  });

  app.get('/admin/v1/me/preferences', async (req) => {
    const { actor } = await memberOf(req);
    return members.preferences(actor);
  });

  app.put('/admin/v1/me/preferences', async (req) => {
    const { actor } = await memberOf(req);
    return members.setPreferences(actor, req.body);
  });

  app.post('/admin/v1/me/email', async (req, reply) => {
    const { actor } = await memberOf(req);
    const b = body(req);
    const r = await members.requestEmailChange(actor, b.email, b.password);
    await audit(ctx, req, claims(actor), 'member.email_change_requested', actor.member!.id, r);
    return reply.code(202).send(r);
  });

  /** The link from the new address: the token is the proof, so no session is needed. */
  app.post('/admin/v1/session/email-change', async (req) => {
    const r = await members.confirmEmailChange(body(req).token, req);
    await audit(
      ctx,
      req,
      { role: 'service_role', actor: `member:${r.member.email}` },
      'member.email_changed',
      r.member.id,
      {
        from: r.previous,
        to: r.member.email,
      },
    );
    return { changed: true, email: r.member.email };
  });

  /**
   * What this member (or token) did: their own audit trail, newest first, without the
   * audit:read permission the full log needs.
   */
  app.get('/admin/v1/me/audit', async (req) => {
    const actor = await actorOf(req);
    if (actor.member && actor.member.mfa !== 'ok')
      throw new ApiError(403, 'Finish signing in (two-factor code) first', 'mfa_required');
    const q = req.query as { before?: string; limit?: string; action?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const before = q.before && /^\d{1,18}$/.test(q.before) ? q.before : null;
    const action = q.action && /^[a-z0-9_.]{1,80}$/.test(q.action) ? q.action : null;
    // A member who changed their email address also acted under the old one.
    const labels = [actor.label];
    if (actor.member)
      labels.push(
        ...(
          await ctx.db.query(
            `SELECT DISTINCT 'member:' || (detail->>'from') AS label FROM bauta.audit_log
              WHERE action = 'member.email_changed' AND target = $1 AND detail ? 'from'`,
            [actor.member.id],
          )
        ).rows.map((x) => x.label as string),
      );
    const r = await ctx.db.query(
      `SELECT id::text, at, actor, action, target, ip, detail FROM bauta.audit_log
        WHERE actor = ANY($1::text[]) AND ($2::bigint IS NULL OR id < $2::bigint) AND ($3::text IS NULL OR action LIKE $3 || '%')
        ORDER BY id DESC LIMIT $4`,
      [labels, before, action, limit + 1],
    );
    const rows = r.rows.slice(0, limit).map((e) => ({ ...e, at: new Date(e.at).toISOString() }));
    return { actor: actor.label, entries: rows, next: r.rows.length > limit ? rows[rows.length - 1].id : null };
  });

  /** Seeing or ending sessions needs a fully signed-in session: a password alone (MFA pending) isn't enough. */
  const signedIn = async (req: FastifyRequest) => {
    const m = await memberOf(req);
    if (m.member.mfa !== 'ok') throw new ApiError(403, 'Finish signing in (two-factor code) first', 'mfa_required');
    return m;
  };

  app.get('/admin/v1/me/sessions', async (req) => {
    const { member } = await signedIn(req);
    return (await members.sessions(member.id)).map((s) => ({ ...s, current: s.id === member.sessionId }));
  });

  app.delete('/admin/v1/me/sessions/:id', async (req, reply) => {
    const { actor, member } = await signedIn(req);
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Session not found', 'session_not_found');
    if (!(await members.revokeSessions(member.id, undefined, id)))
      throw new ApiError(404, 'Session not found', 'session_not_found');
    await audit(ctx, req, claims(actor), 'member.session_revoked', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ managing members (access:manage)

  const manager = async (req: FastifyRequest) => {
    await requireService(ctx, req);
    return { actor: req.adminActor ?? SERVICE, claims: await requireService(ctx, req) };
  };

  app.get('/admin/v1/members', async (req) => {
    await manager(req);
    return members.list();
  });

  app.post('/admin/v1/members', async (req, reply) => {
    const { actor, claims: c } = await manager(req);
    const b = body(req);
    const { member, invite_url } = await members.invite(b.email, b.role, actor);
    await audit(ctx, req, c, 'member.invite', member.id, { email: member.email, role: member.role });
    const sent = await ctx.auth.mailer
      .send({
        to: member.email,
        subject: 'You are invited to BautaBase Studio',
        text: `You have been invited to administer a BautaBase project as ${member.role}.\n\nAccept within 7 days: ${invite_url}\n`,
        html: `<p>You have been invited to administer a BautaBase project as <strong>${member.role}</strong>.</p><p><a href="${invite_url}">Accept the invitation</a> within 7 days.</p>`,
      })
      .then(
        () => ctx.cfg.auth.mailTransport.startsWith('smtp'),
        () => false,
      );
    // The link is shown once, so it can be passed on another way when email isn't set up.
    return reply.code(201).send({ ...member, invite_url, email_sent: sent });
  });

  app.patch('/admin/v1/members/:id', async (req) => {
    const { actor, claims: c } = await manager(req);
    const id = (req.params as { id: string }).id;
    const b = body(req);
    const m = await members.update(id, { role: b.role, status: b.status }, actor);
    await audit(ctx, req, c, 'member.update', id, { role: b.role ?? null, status: b.status ?? null });
    return m;
  });

  app.delete('/admin/v1/members/:id', async (req) => {
    const { actor, claims: c } = await manager(req);
    const id = (req.params as { id: string }).id;
    const m = await members.remove(id, actor);
    await audit(ctx, req, c, 'member.remove', id, { email: m.email });
    return m;
  });

  app.post('/admin/v1/members/:id/reset-mfa', async (req) => {
    const { actor, claims: c } = await manager(req);
    const id = (req.params as { id: string }).id;
    const m = await members.resetMfa(id, actor);
    await audit(ctx, req, c, 'member.mfa_reset', id, { email: m.email });
    return m;
  });
}
