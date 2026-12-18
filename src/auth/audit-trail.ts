import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Ctx } from '../context.js';

/** Anything with query(): the pool, or a transaction's client so the entry commits with the change. */
interface Queryable {
  query(sql: string, values?: unknown[]): Promise<unknown>;
}

/**
 * One entry in auth.audit_log_entries (Authentication → Audit logs), in Supabase Auth's payload
 * shape: who did it (the user, or an admin acting on a user), what, and details in traits.
 */
export interface AuthAuditEntry {
  action: string;
  logType: 'account' | 'token' | 'user' | 'factor' | 'team';
  actorId?: string | null;
  actorUsername?: string | null;
  actorName?: string | null;
  traits?: Record<string, unknown>;
}

export async function writeAuthAudit(
  db: Queryable,
  cfg: Config,
  req: FastifyRequest | { ip?: string } | undefined,
  e: AuthAuditEntry,
) {
  if (!cfg.auth.auditLog) return;
  await db.query(
    `INSERT INTO auth.audit_log_entries (payload, ip_address, created_at) VALUES ($1, $2, clock_timestamp())`,
    [
      JSON.stringify({
        actor_id: e.actorId ?? '',
        actor_username: e.actorUsername ?? '',
        actor_name: e.actorName ?? '',
        actor_via_sso: false,
        action: e.action,
        log_type: e.logType,
        ...(e.traits && Object.keys(e.traits).length ? { traits: e.traits } : {}),
      }),
      String(req?.ip ?? '').slice(0, 64),
    ],
  );
}

/** The same, outside a transaction: a failure to write the trail is logged, never fatal. */
export function authAudit(ctx: Ctx, req: FastifyRequest, e: AuthAuditEntry) {
  return writeAuthAudit(ctx.db, ctx.cfg, req, e).catch((err: Error) => ctx.log.warn(`auth audit log: ${err.message}`));
}

/** The admin (service role, a token or a member) acting on a user, as the trail's actor. */
export function adminActor(claims: Record<string, unknown>): Pick<AuthAuditEntry, 'actorId' | 'actorUsername'> {
  return {
    actorId: typeof claims.sub === 'string' ? claims.sub : '',
    actorUsername: String(claims.actor ?? claims.role ?? 'service_role'),
  };
}

/** A user as the trail's actor. */
export function userActor(user: { id: string; email?: string | null; phone?: string | null }) {
  return { actorId: user.id, actorUsername: user.email ?? user.phone ?? '' };
}
