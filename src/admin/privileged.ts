import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import type { Database } from '../db/index.js';
import type { Mailer } from '../auth/mailer.js';
import { ApiError } from '../rest/query.js';
import { decodedPath } from '../storage/cors.js';
import {
  permissionsOf,
  policyFor,
  SERVICE_KEY_ACTOR,
  type AdminActor,
  type AccessService,
  type RoleName,
} from './access.js';

/**
 * Privileged access (transformation plan, phase B).
 *
 * - **Protected operations** need a second member's approval: a member asks for one operation on one
 *   path with a reason, another member who manages access approves, and the approval is used once
 *   within an hour (header `X-Bauta-Approval`).
 * - **Just-in-time elevation**: a member asks for a higher role for up to 8 hours; another member who
 *   manages access approves; it ends by itself.
 * - **Break-glass**: an owner (or the service key) opens an emergency window of up to 60 minutes in
 *   which protected operations need no approval. Every owner is emailed, and it is in the audit log.
 *
 * Every step is in the tamper-evident audit log.
 */

/** Text that may name BautaBase's own schema (bauta.*): the word, or a Unicode-escaped identifier. */
const NAMES_BAUTA = /\bbauta\b|u&"/i;

export interface CatalogEntry {
  method: string;
  route: string;
  label: string;
  /**
   * Only requests whose body matches are protected (others go through), and an approval is for that
   * exact body: the approver sees `detail`, and the approval can't be used for another request.
   */
  when?: (body: Record<string, unknown>) => boolean;
  detail?: (body: Record<string, unknown>) => string;
}

/** Operations that can be protected: the dangerous, hard-to-undo ones. */
export const CATALOG: CatalogEntry[] = [
  { method: 'POST', route: '/admin/v1/backups/:id/restore', label: 'Restore a backup' },
  { method: 'POST', route: '/admin/v1/backups/pitr/restore', label: 'Point-in-time restore' },
  { method: 'POST', route: '/admin/v1/backups/pitr/recover', label: 'Point-in-time recovery' },
  { method: 'DELETE', route: '/admin/v1/backups/pitr/slot', label: 'Drop the PITR replication slot' },
  { method: 'POST', route: '/admin/v1/database/failover', label: 'Database failover' },
  { method: 'POST', route: '/admin/v1/database/upgrade', label: 'PostgreSQL major upgrade' },
  { method: 'POST', route: '/admin/v1/database/password', label: 'Change the database password' },
  { method: 'POST', route: '/admin/v1/jwt-secret/reseal', label: 'Re-seal secrets after a JWT secret change' },
  { method: 'POST', route: '/admin/v1/auth/signing-keys/:kid/activate', label: 'Activate a signing key' },
  { method: 'POST', route: '/admin/v1/auth/signing-keys/:kid/revoke', label: 'Revoke a signing key' },
  { method: 'POST', route: '/admin/v1/api-keys/:id/rotate', label: 'Rotate an API key' },
  { method: 'PATCH', route: '/admin/v1/members/:id', label: "Change a member's role or status" },
  { method: 'DELETE', route: '/admin/v1/members/:id', label: 'Remove a member' },
  { method: 'POST', route: '/admin/v1/members/:id/reset-mfa', label: "Reset a member's two-factor" },
  { method: 'POST', route: '/admin/v1/opalava/rotate-key', label: 'Rotate the OPALAVA key' },
  { method: 'POST', route: '/admin/v1/compliance/evidence/rotate-key', label: 'Rotate the evidence signing key' },
  { method: 'POST', route: '/admin/v1/queues/:name/purge', label: 'Purge a queue' },
  {
    method: 'POST',
    route: '/admin/v1/sql',
    label: "SQL that can change BautaBase's own data (bauta.*)",
    when: (b) => b.read_only !== true && typeof b.query === 'string' && NAMES_BAUTA.test(b.query),
    detail: (b) => String(b.query),
  },
  { method: 'POST', route: '/admin/v1/auth/users/:id/erase', label: "Erase a user's personal data" },
  {
    method: 'PUT',
    route: '/admin/v1/retention/legal-hold',
    label: 'Release the legal hold',
    when: (b) => b.active === false,
    detail: (b) => `Release the legal hold${typeof b.reason === 'string' && b.reason ? `: ${b.reason}` : ''}`,
  },
  {
    method: 'POST',
    route: '/admin/v1/tokens',
    label: 'Create a full-access token',
    when: (b) => b.full_access === true,
    detail: (b) => `Full-access token "${String(b.name ?? '')}"`,
  },
];

/** A stable digest of a request body: the same JSON gives the same digest whatever the key order. */
export function bodyDigest(body: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  return createHash('sha256')
    .update(JSON.stringify(canon(body ?? {})))
    .digest('hex');
}

/**
 * Protected by default in production (D-4), once two members can approve: restores and recovery,
 * failover and upgrades, member changes, SQL on bauta.*, erasure, releasing the legal hold,
 * full-access tokens and revoking a signing key. Owners can change the list afterwards.
 */
export const DEFAULT_PROTECTED: [method: string, route: string][] = [
  ['POST', '/admin/v1/backups/:id/restore'],
  ['POST', '/admin/v1/backups/pitr/restore'],
  ['POST', '/admin/v1/backups/pitr/recover'],
  ['DELETE', '/admin/v1/backups/pitr/slot'],
  ['POST', '/admin/v1/database/failover'],
  ['POST', '/admin/v1/database/upgrade'],
  ['PATCH', '/admin/v1/members/:id'],
  ['DELETE', '/admin/v1/members/:id'],
  ['POST', '/admin/v1/members/:id/reset-mfa'],
  ['POST', '/admin/v1/sql'],
  ['POST', '/admin/v1/auth/users/:id/erase'],
  ['PUT', '/admin/v1/retention/legal-hold'],
  ['POST', '/admin/v1/tokens'],
  ['POST', '/admin/v1/auth/signing-keys/:kid/revoke'],
];

const entryOf = (method: string, route: string) => CATALOG.find((c) => c.method === method && c.route === route);
const bodyOf = (b: unknown) => (b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {});
/** Removing protection is itself protected (decided in setPolicy). */
const POLICY_OP = { method: 'PUT', route: '/admin/v1/privileged/policy', label: 'Remove protection' };
const inCatalog = (method: string, route: string) => CATALOG.some((c) => c.method === method && c.route === route);

/** How long an approval stays usable after it is given, a request waits, and the limits. */
export const APPROVAL_MINUTES = 60;
export const PENDING_HOURS = 24;
export const MAX_ELEVATION_MINUTES = 480;
export const MAX_BREAK_GLASS_MINUTES = 60;
const ELEVATABLE: RoleName[] = ['admin', 'developer', 'security', 'read_only', 'billing'];

/** The key a break-glass belongs to: the member, or the service key. */
const holderOf = (a: AdminActor) =>
  a.member?.id ?? (a.kind === 'service_key' ? 'service_role' : (a.ownerMemberId ?? null));

export class PrivilegedAccess {
  private protectedOps = new Set<string>();
  private loadedAt = 0;

  /** Production: seed DEFAULT_PROTECTED once two members can approve (checked on each reload). */
  private seedDefaults = false;

  constructor(
    private db: Database,
    private access: AccessService,
    private mailer: () => Mailer | undefined,
    private alert: (message: string, data: Record<string, unknown>) => void,
    opts: { production?: boolean } = {},
  ) {
    this.seedDefaults = opts.production === true;
  }

  /**
   * Seed the defaults, once: only in production, only when no policy was ever recorded, and only
   * with two active owners or admins (with one, every protected operation would need a
   * break-glass). A policy set by hand first counts as the decision, and nothing is added to it.
   */
  private async maybeSeed() {
    if (!this.seedDefaults) return;
    const done = await this.db.query(`SELECT 1 FROM bauta.privileged_defaults`);
    if (done.rowCount) {
      this.seedDefaults = false;
      return;
    }
    const existing = await this.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM bauta.protected_operations`);
    if (existing.rows[0].n > 0) {
      await this.db.query(`INSERT INTO bauta.privileged_defaults (operations) VALUES ('{}') ON CONFLICT DO NOTHING`);
      this.seedDefaults = false;
      return;
    }
    if ((await this.approverCount()) < 2) return;
    const ops = DEFAULT_PROTECTED.filter(([m, r]) => inCatalog(m, r));
    const r = await this.db.query(
      `WITH mark AS (INSERT INTO bauta.privileged_defaults (operations) VALUES ($1) ON CONFLICT DO NOTHING RETURNING 1)
       INSERT INTO bauta.protected_operations (method, route, enabled_by)
       SELECT m, r, 'default (production)' FROM unnest($2::text[], $3::text[]) AS t(m, r)
        WHERE EXISTS (SELECT 1 FROM mark)
       ON CONFLICT DO NOTHING`,
      [ops.map(([m, r]) => `${m} ${r}`), ops.map(([m]) => m), ops.map(([, r]) => r)],
    );
    this.seedDefaults = false;
    if (r.rowCount)
      this.alert('Privileged-access protection turned on with the production defaults', { operations: r.rowCount });
  }

  private key = (method: string, route: string) => `${method} ${route}`;

  async refresh(force = false) {
    if (!force && Date.now() - this.loadedAt < 15_000) return;
    await this.maybeSeed();
    const rows = (
      await this.db.query<{ method: string; route: string }>(`SELECT method, route FROM bauta.protected_operations`)
    ).rows;
    this.protectedOps = new Set(rows.map((r) => this.key(r.method, r.route)));
    this.loadedAt = Date.now();
  }

  async isProtected(method: string, route: string) {
    await this.refresh();
    return this.protectedOps.has(this.key(method, route));
  }

  /** Expire what has run out (called before reads and checks). */
  async sweep() {
    await this.db.query(
      `UPDATE bauta.privileged_requests SET status = 'expired'
        WHERE status IN ('pending', 'approved', 'active') AND expires_at <= now()`,
    );
  }

  /**
   * The preHandler check: a protected operation goes ahead with an approval for this exact path
   * (used up by this request) or during the caller's active break-glass; otherwise 428.
   */
  async enforce(ctx: Ctx, req: FastifyRequest) {
    const route = req.routeOptions?.url;
    if (!route || !route.startsWith('/admin/v1/')) return;
    if (!(await this.isProtected(req.method, route))) return;
    const entry = entryOf(req.method, route);
    if (entry?.when && !entry.when(bodyOf(req.body))) return;
    await this.permit(ctx, req, req.method, route, entry?.when ? bodyDigest(req.body) : null);
  }

  /** Let a protected operation through, or refuse it with 428. */
  private async permit(ctx: Ctx, req: FastifyRequest, method: string, route: string, digest: string | null) {
    // Who is asking: a member session or token, or the service key (the handler checks the key too).
    if (!req.adminActor) await requireService(ctx, req);
    const actor = req.adminActor ?? SERVICE_KEY_ACTOR;
    const holder = holderOf(actor);
    const path = decodedPath(req.url).split('?')[0];
    const glass = holder
      ? (
          await this.db.query<{ id: string }>(
            `SELECT id FROM bauta.privileged_requests
              WHERE kind = 'break_glass' AND status = 'active' AND expires_at > now()
                AND coalesce(requested_member::text, 'service_role') = $1 LIMIT 1`,
            [holder],
          )
        ).rows[0]
      : undefined;
    if (glass) {
      await audit(ctx, req, { role: 'service_role', actor: actor.label }, 'privileged.break_glass_used', path, {
        break_glass: glass.id,
        operation: `${method} ${route}`,
      });
      return;
    }
    const approvalId = req.headers['x-bauta-approval'];
    const member = actor.member?.id ?? actor.ownerMemberId;
    if (typeof approvalId === 'string' && /^[0-9a-f-]{36}$/.test(approvalId) && member) {
      const used = await this.db.query<{ id: string; decided_by: string }>(
        `UPDATE bauta.privileged_requests SET status = 'used', used_at = now()
          WHERE id = $1 AND kind = 'approval' AND status = 'approved' AND expires_at > now()
            AND method = $2 AND route = $3 AND path = $4 AND requested_member = $5
            AND body_sha256 IS NOT DISTINCT FROM $6
          RETURNING id, decided_by`,
        [approvalId, method, route, path, member, digest],
      );
      if (used.rowCount) {
        await audit(ctx, req, { role: 'service_role', actor: actor.label }, 'privileged.approval_used', path, {
          request: approvalId,
          approved_by: used.rows[0].decided_by,
          operation: `${method} ${route}`,
        });
        return;
      }
    }
    throw new ApiError(
      428,
      `This operation is protected: it needs another member's approval for ${method} ${path}` +
        (digest ? ' with exactly this request' : '') +
        (actor.kind === 'service_key'
          ? ', which the service key can’t ask for. Start a break-glass session to use it in an emergency.'
          : '. Ask for one under Access → Privileged access, then retry with the approval.'),
      'approval_required',
    );
  }

  /** The protection policy: every operation that can be protected, and whether it is. */
  async policy() {
    await this.refresh(true);
    const approvers = await this.approverCount();
    return {
      approvers,
      operations: CATALOG.map((c) => ({ ...c, protected: this.protectedOps.has(this.key(c.method, c.route)) })),
    };
  }

  private async approverCount() {
    return (
      await this.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM bauta.admin_members WHERE status = 'active' AND role IN ('owner', 'admin')`,
      )
    ).rows[0].n;
  }

  /**
   * Set the protected operations. Turning protection on needs two members who can approve; turning
   * any of it off is itself a two-person decision (an approval for this endpoint) or a break-glass.
   */
  async setPolicy(ctx: Ctx, req: FastifyRequest, actor: AdminActor, ops: unknown) {
    if (!Array.isArray(ops)) throw new ApiError(400, 'operations must be a list of {method, route}');
    const want = ops.map((o) => {
      const { method, route } = (o ?? {}) as { method?: unknown; route?: unknown };
      if (typeof method !== 'string' || typeof route !== 'string' || !inCatalog(method, route))
        throw new ApiError(400, `Not an operation that can be protected: ${String(method)} ${String(route)}`);
      return { method, route };
    });
    await this.refresh(true);
    const wantKeys = new Set(want.map((w) => this.key(w.method, w.route)));
    const removing = [...this.protectedOps].filter((k) => !wantKeys.has(k));
    const adding = [...wantKeys].filter((k) => !this.protectedOps.has(k));
    if (adding.length && (await this.approverCount()) < 2)
      throw new ApiError(
        409,
        'Protection needs at least two active owners or admins, so that someone can approve: invite one first',
        'not_enough_approvers',
      );
    if (removing.length) await this.requireTwoPerson(ctx, req, 'PUT', '/admin/v1/privileged/policy');
    await this.db.query('BEGIN');
    try {
      await this.db.query(`DELETE FROM bauta.protected_operations`);
      for (const w of want)
        await this.db.query(`INSERT INTO bauta.protected_operations (method, route, enabled_by) VALUES ($1, $2, $3)`, [
          w.method,
          w.route,
          actor.label,
        ]);
      await this.db.query('COMMIT');
    } catch (e) {
      await this.db.query('ROLLBACK');
      throw e;
    }
    await this.refresh(true);
    await audit(ctx, req, { role: 'service_role', actor: actor.label }, 'privileged.policy_changed', null, {
      added: adding,
      removed: removing,
    });
    return this.policy();
  }

  /** The same check as enforce(), for an operation decided inside a handler. */
  private async requireTwoPerson(ctx: Ctx, req: FastifyRequest, method: string, route: string) {
    await this.permit(ctx, req, method, route, null);
  }

  // ------------------------------------------------------------------ requests

  async list(status?: string) {
    await this.sweep();
    const r = await this.db.query(
      `SELECT r.*, m.email AS requested_email FROM bauta.privileged_requests r
         LEFT JOIN bauta.admin_members m ON m.id = r.requested_member
        WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.created_at DESC LIMIT 200`,
      [status ?? null],
    );
    return r.rows;
  }

  async request(ctx: Ctx, req: FastifyRequest, actor: AdminActor, b: Record<string, unknown>) {
    if (actor.kind !== 'member' || !actor.member)
      throw new ApiError(403, 'Only a signed-in team member can ask for privileged access', 'member_required');
    const reason = String(b.reason ?? '').trim();
    if (reason.length < 10 || reason.length > 1000)
      throw new ApiError(400, 'Give a reason of 10 to 1000 characters: the approver and the audit log read it');
    const claims = { role: 'service_role' as const, actor: actor.label };
    if (b.kind === 'approval') {
      const method = String(b.method ?? '').toUpperCase();
      const path = String(b.path ?? '');
      // The route can be left out: it is the protectable operation this path belongs to.
      const route =
        typeof b.route === 'string' && b.route
          ? b.route
          : ([...CATALOG, POLICY_OP].find((c) => c.method === method && pathMatches(c.route, path))?.route ?? '');
      if (!inCatalog(method, route) && !(method === 'PUT' && route === '/admin/v1/privileged/policy'))
        throw new ApiError(400, 'Not an operation that can be protected');
      if (!pathMatches(route, path)) throw new ApiError(400, `path must be a concrete path for ${route}`);
      // An operation protected for some bodies only: the approval is for this body.
      const entry = entryOf(method, route);
      let digest: string | null = null;
      let detail: string | null = null;
      if (entry?.when) {
        const body = b.body;
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new ApiError(400, `body is required: the approval for ${method} ${route} is for one exact request`);
        if (!entry.when(body as Record<string, unknown>))
          throw new ApiError(400, 'This request is not protected: it needs no approval');
        digest = bodyDigest(body);
        detail = entry.detail?.(body as Record<string, unknown>).slice(0, 4000) ?? null;
      }
      const need = policyFor(method, route);
      if (typeof need === 'string' && need !== 'open' && need !== 'deny' && !actor.permissions.has(need))
        throw new ApiError(403, `You can’t do this operation yourself (it needs ${need}): ask someone who can`);
      const row = (
        await this.db.query(
          `INSERT INTO bauta.privileged_requests (kind, method, route, path, reason, requested_by, requested_member, status, expires_at,
                                                  body_sha256, detail)
           VALUES ('approval', $1, $2, $3, $4, $5, $6, 'pending', now() + make_interval(hours => $7), $8, $9) RETURNING *`,
          [method, route, path, reason, actor.label, actor.member.id, PENDING_HOURS, digest, detail],
        )
      ).rows[0];
      await audit(ctx, req, claims, 'privileged.approval_requested', path, {
        request: row.id,
        method,
        route,
        reason,
        ...(detail && { detail }),
      });
      return row;
    }
    if (b.kind === 'elevation') {
      const role = String(b.role ?? '') as RoleName;
      const minutes = Number(b.minutes);
      if (!ELEVATABLE.includes(role)) throw new ApiError(400, `role must be one of ${ELEVATABLE.join(', ')}`);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_ELEVATION_MINUTES)
        throw new ApiError(400, `minutes must be 1 to ${MAX_ELEVATION_MINUTES}`);
      if (permissionsOf(role).every((p) => actor.permissions.has(p)))
        throw new ApiError(400, `You already have everything the ${role} role allows`);
      const row = (
        await this.db.query(
          `INSERT INTO bauta.privileged_requests (kind, role, minutes, reason, requested_by, requested_member, status, expires_at)
           VALUES ('elevation', $1, $2, $3, $4, $5, 'pending', now() + make_interval(hours => $6)) RETURNING *`,
          [role, minutes, reason, actor.label, actor.member.id, PENDING_HOURS],
        )
      ).rows[0];
      await audit(ctx, req, claims, 'privileged.elevation_requested', actor.member.email, {
        request: row.id,
        role,
        minutes,
        reason,
      });
      return row;
    }
    throw new ApiError(400, 'kind must be approval or elevation (break-glass has its own endpoint)');
  }

  /** Approve or reject: another member who manages access, and can do the operation themselves. */
  async decide(ctx: Ctx, req: FastifyRequest, actor: AdminActor, id: string, approve: boolean, note: unknown) {
    if (actor.kind !== 'member' || !actor.member)
      throw new ApiError(403, 'Only a signed-in team member can approve or reject', 'member_required');
    if (!actor.permissions.has('access:manage'))
      throw new ApiError(403, 'Only owners and admins can approve or reject', 'insufficient_permission');
    await this.sweep();
    const r = (await this.db.query(`SELECT * FROM bauta.privileged_requests WHERE id = $1`, [id])).rows[0];
    if (!r) throw new ApiError(404, 'Request not found', 'request_not_found');
    if (r.status !== 'pending') throw new ApiError(409, `This request is ${r.status}`, 'request_not_pending');
    if (r.requested_member === actor.member.id)
      throw new ApiError(403, 'Someone else has to decide on your own request', 'own_request');
    if (r.kind === 'approval') {
      const need = policyFor(r.method, r.route);
      if (typeof need === 'string' && need !== 'open' && need !== 'deny' && !actor.permissions.has(need))
        throw new ApiError(403, `Approving this needs ${need}, which you don’t have`);
    }
    const status = !approve ? 'rejected' : r.kind === 'elevation' ? 'active' : 'approved';
    const minutes = r.kind === 'elevation' ? r.minutes : APPROVAL_MINUTES;
    const row = (
      await this.db.query(
        `UPDATE bauta.privileged_requests
            SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4,
                expires_at = CASE WHEN $2 = 'rejected' THEN expires_at ELSE now() + make_interval(mins => $5) END
          WHERE id = $1 AND status = 'pending' RETURNING *`,
        [id, status, actor.label, note ? String(note).slice(0, 1000) : null, minutes],
      )
    ).rows[0];
    if (!row) throw new ApiError(409, 'This request was decided meanwhile', 'request_not_pending');
    // A role change: every cached session must see it at once, on every server.
    if (r.kind === 'elevation') this.access.forgetAll();
    await audit(
      ctx,
      req,
      { role: 'service_role', actor: actor.label },
      `privileged.${r.kind}_${approve ? 'approved' : 'rejected'}`,
      r.path ?? r.requested_by,
      { request: id, requested_by: r.requested_by, note: row.decision_note },
    );
    return row;
  }

  /** Withdraw one's own pending request, or end one's own elevation or break-glass early. */
  async end(ctx: Ctx, req: FastifyRequest, actor: AdminActor, id: string) {
    const holder = holderOf(actor);
    this.glassCache.at = 0;
    const r = (
      await this.db.query(
        `UPDATE bauta.privileged_requests
            SET status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE 'ended' END, expires_at = least(expires_at, now())
          WHERE id = $1 AND status IN ('pending', 'approved', 'active')
            AND (coalesce(requested_member::text, 'service_role') = $2 OR $3::boolean)
          RETURNING *`,
        [id, holder, actor.permissions.has('access:manage') && actor.kind === 'member'],
      )
    ).rows[0];
    if (!r) throw new ApiError(404, 'No open request of yours with this id', 'request_not_found');
    if (r.kind === 'elevation') this.access.forgetAll();
    await audit(ctx, req, { role: 'service_role', actor: actor.label }, `privileged.${r.kind}_ended`, null, {
      request: id,
    });
    return r;
  }

  /** Whether a break-glass started with the service key is open now (cached for five seconds). */
  private glassCache = { at: 0, open: false };
  async serviceKeyGlassOpen() {
    if (Date.now() - this.glassCache.at < 5000) return this.glassCache.open;
    const r = await this.db.query(
      `SELECT 1 FROM bauta.privileged_requests
        WHERE kind = 'break_glass' AND status = 'active' AND expires_at > now() AND requested_member IS NULL LIMIT 1`,
    );
    this.glassCache = { at: Date.now(), open: !!r.rowCount };
    return this.glassCache.open;
  }

  /** Open a break-glass window: owners (or the service key) only, alerts every owner at once. */
  async breakGlass(ctx: Ctx, req: FastifyRequest, actor: AdminActor, b: Record<string, unknown>) {
    const owner = actor.kind === 'member' && actor.member?.role === 'owner' && actor.member.mfa === 'ok';
    if (!owner && actor.kind !== 'service_key')
      throw new ApiError(403, 'Only an owner, or the service key, can break the glass', 'owner_required');
    const reason = String(b.reason ?? '').trim();
    if (reason.length < 10 || reason.length > 1000)
      throw new ApiError(400, 'Give a reason of 10 to 1000 characters: every owner receives it');
    const minutes = b.minutes === undefined ? 30 : Number(b.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_BREAK_GLASS_MINUTES)
      throw new ApiError(400, `minutes must be 1 to ${MAX_BREAK_GLASS_MINUTES}`);
    const row = (
      await this.db.query(
        `INSERT INTO bauta.privileged_requests (kind, minutes, reason, requested_by, requested_member, status, expires_at)
         VALUES ('break_glass', $1, $2, $3, $4, 'active', now() + make_interval(mins => $1)) RETURNING *`,
        [minutes, reason, actor.label, actor.member?.id ?? null],
      )
    ).rows[0];
    this.glassCache.at = 0;
    await audit(ctx, req, { role: 'service_role', actor: actor.label }, 'privileged.break_glass_started', null, {
      request: row.id,
      minutes,
      reason,
    });
    this.alert(`Break-glass started by ${actor.label} for ${minutes} minutes: ${reason}`, {
      request: row.id,
      actor: actor.label,
      minutes,
    });
    const mailer = this.mailer();
    if (mailer) {
      const owners = (
        await this.db.query<{ email: string }>(
          `SELECT email FROM bauta.admin_members WHERE role = 'owner' AND status = 'active'`,
        )
      ).rows;
      const safe = (s: string) => s.replace(/[<>&"]/g, '');
      for (const o of owners)
        await mailer
          .send({
            to: o.email,
            subject: 'BautaBase: break-glass access started',
            text: `${actor.label} started break-glass access for ${minutes} minutes.\n\nReason: ${reason}\n\nProtected operations need no approval until it ends. Review or end it in Studio under Access → Privileged access.`,
            html: `<p><b>${safe(actor.label)}</b> started break-glass access for ${minutes} minutes.</p><p>Reason: ${safe(reason)}</p><p>Protected operations need no approval until it ends. Review or end it in Studio under Access → Privileged access.</p>`,
          })
          .catch(() => undefined);
    }
    return row;
  }

  /** The member's elevation in force, for /admin/v1/me. */
  async elevationOf(memberId: string) {
    return (
      (
        await this.db.query<{ id: string; role: string; expires_at: Date }>(
          `SELECT id, role, expires_at FROM bauta.privileged_requests
            WHERE kind = 'elevation' AND status = 'active' AND expires_at > now() AND requested_member = $1
            ORDER BY expires_at DESC LIMIT 1`,
          [memberId],
        )
      ).rows[0] ?? null
    );
  }
}

/** A concrete path for a route pattern: same segments, a value in place of each :param. */
export function pathMatches(route: string, path: string) {
  const a = route.split('/');
  const b = path.split('/');
  return (
    a.length === b.length &&
    a.every((seg, i) => (seg.startsWith(':') ? b[i].length > 0 && !b[i].includes('..') : seg === b[i]))
  );
}

export function privilegedRoutes(app: FastifyInstance, ctx: Ctx, pa: PrivilegedAccess) {
  const actorOf = async (req: FastifyRequest) => {
    await requireService(ctx, req);
    return req.adminActor ?? SERVICE_KEY_ACTOR;
  };
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const id = (req: FastifyRequest) => {
    const v = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/.test(v)) throw new ApiError(400, 'Invalid id');
    return v;
  };

  app.get('/admin/v1/privileged/policy', async (req) => {
    await actorOf(req);
    return pa.policy();
  });
  app.put('/admin/v1/privileged/policy', async (req) =>
    pa.setPolicy(ctx, req, await actorOf(req), body(req).operations),
  );
  app.get('/admin/v1/privileged/requests', async (req) => {
    await actorOf(req);
    const s = (req.query as { status?: string }).status;
    return pa.list(s || undefined);
  });
  app.post('/admin/v1/privileged/requests', async (req, reply) =>
    reply.code(201).send(await pa.request(ctx, req, await actorOf(req), body(req))),
  );
  app.post('/admin/v1/privileged/requests/:id/approve', async (req) =>
    pa.decide(ctx, req, await actorOf(req), id(req), true, body(req).note),
  );
  app.post('/admin/v1/privileged/requests/:id/reject', async (req) =>
    pa.decide(ctx, req, await actorOf(req), id(req), false, body(req).note),
  );
  app.post('/admin/v1/privileged/requests/:id/end', async (req) => pa.end(ctx, req, await actorOf(req), id(req)));
  app.post('/admin/v1/privileged/break-glass', async (req, reply) =>
    reply.code(201).send(await pa.breakGlass(ctx, req, await actorOf(req), body(req))),
  );
}
