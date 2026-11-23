import { createHash, randomBytes } from 'node:crypto';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { Claims, Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';

/**
 * Scoped administrative access (design 02). Permissions, roles, the route policy that maps every
 * endpoint to one permission (default deny), and access tokens.
 */

export const PERMISSIONS = [
  'project:read',
  'sql:read',
  'sql:write',
  'data:read',
  'data:write',
  'users:read',
  'users:write',
  'storage:read',
  'storage:write',
  'functions:read',
  'functions:write',
  'functions:secrets',
  'webhooks:read',
  'webhooks:write',
  'security:read',
  'security:write',
  'audit:read',
  'backups:read',
  'backups:write',
  'backups:restore',
  'metrics:read',
  'realtime:broadcast',
  'access:manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_INFO: Record<Permission, string> = {
  'project:read': 'Overview, schema, generated types, the public anon key',
  'sql:read': 'Run read-only SQL',
  'sql:write': 'Run any SQL as the database owner',
  'data:read': 'Read every table through the REST API, bypassing RLS',
  'data:write': 'Change every table through the REST API, bypassing RLS',
  'users:read': 'List and view users',
  'users:write': 'Create, change, ban and delete users',
  'storage:read': 'List and download all files',
  'storage:write': 'Upload, move and delete files; manage buckets',
  'functions:read': 'View Edge Functions, settings, logs and schedules',
  'functions:write': 'Deploy, configure, invoke and delete Edge Functions',
  'functions:secrets': 'View names of and change project secrets',
  'webhooks:read': 'View webhooks and deliveries',
  'webhooks:write': 'Create, change and delete webhooks',
  'security:read': 'Threat report, security events, posture audit',
  'security:write': 'Block IPs, manage rules and the rule feed',
  'audit:read': 'Read the admin audit log',
  'backups:read': 'View backups and point-in-time recovery',
  'backups:write': 'Take, test and delete backups; restore points and drills',
  'backups:restore': 'Restore backups and prepare recoveries',
  'metrics:read': 'Prometheus metrics',
  'realtime:broadcast': 'Send server-side broadcasts',
  'access:manage': 'Create and revoke access tokens; manage members',
};

const all = [...PERMISSIONS];
const reads = all.filter((p) => p.endsWith(':read'));
export const ROLES = {
  owner: all,
  admin: all,
  developer: [
    'project:read',
    'sql:read',
    'sql:write',
    'data:read',
    'data:write',
    'users:read',
    'storage:read',
    'storage:write',
    'functions:read',
    'functions:write',
    'functions:secrets',
    'webhooks:read',
    'webhooks:write',
    'security:read',
    'backups:read',
    'audit:read',
    'metrics:read',
    'realtime:broadcast',
  ],
  security: [
    'project:read',
    'security:read',
    'security:write',
    'audit:read',
    'users:read',
    'backups:read',
    'metrics:read',
  ],
  read_only: reads,
  billing: ['project:read', 'metrics:read'],
} satisfies Record<string, Permission[]>;
export type RoleName = keyof typeof ROLES;

/** Who is acting with administrative power on this request. */
export interface AdminActor {
  kind: 'service_key' | 'token';
  /** For the audit log, e.g. `token:deploy-bot (stp_pat_AbCd…)`. */
  label: string;
  id?: string;
  name?: string;
  permissions: ReadonlySet<Permission>;
}

declare module 'fastify' {
  interface FastifyRequest {
    adminActor?: AdminActor;
  }
}

// ------------------------------------------------------------------------ route policy

/**
 * The permission an admin credential needs for a route. `open`: any admin credential (e.g. /admin/v1/me
 * and public pages). `deny`: never with an admin token (user-only endpoints such as sign-in).
 * `undefined`: no rule, which the hook treats as deny (a test checks every route has a rule).
 */
export function policyFor(method: string, route: string, body?: unknown): Permission | 'open' | 'deny' | undefined {
  const read = method === 'GET' || method === 'HEAD';
  const rw = (r: Permission, w: Permission) => (read ? r : w);

  if (route.startsWith('/health') || route.startsWith('/studio') || route === '/openapi.json') return 'open';
  if (route === '/admin/v1/me') return 'open';
  if (route === '/admin/v1/overview' || route === '/admin/v1/schema') return read ? 'project:read' : undefined;
  // Only the public anon key: the service key is never handed out to a token (it would be an escalation).
  if (route === '/admin/v1/keys') return 'project:read';
  if (route === '/admin/v1/sql') {
    return (body as { read_only?: unknown } | undefined)?.read_only === true ? 'sql:read' : 'sql:write';
  }
  if (route.startsWith('/admin/v1/tokens') || route.startsWith('/admin/v1/members')) return 'access:manage';
  if (route.startsWith('/admin/v1/backups')) {
    if (read) return 'backups:read';
    if (route.endsWith('/restore') || route.endsWith('/pitr/recover')) return 'backups:restore';
    return 'backups:write';
  }
  if (route.startsWith('/admin/v1/function-secrets')) return 'functions:secrets';
  if (route.startsWith('/admin/v1/functions') || route.startsWith('/admin/v1/function-schedules'))
    return rw('functions:read', 'functions:write');
  // Test invocations from Studio; the token itself is never passed on to the function.
  if (route.startsWith('/functions/v1/')) return 'functions:write';

  if (route === '/rest/v1/' || route === '/rest/v1/_types') return 'project:read';
  if (route === '/rest/v1/_reload') return 'data:write';
  if (route.startsWith('/rest/v1/rpc/')) return 'data:write';
  if (route.startsWith('/rest/v1/')) return rw('data:read', 'data:write');

  if (route.startsWith('/storage/v1/object/public/') || route.startsWith('/storage/v1/render/image/public/'))
    return 'open';
  if (route === '/storage/v1/object/list/:bucket') return 'storage:read';
  if (route.startsWith('/storage/v1/object/sign/') || route.startsWith('/storage/v1/render/image/sign/'))
    return 'storage:read';
  if (route.startsWith('/storage/v1/')) return rw('storage:read', 'storage:write');

  if (route.startsWith('/auth/v1/admin/') || route === '/auth/v1/invite') return rw('users:read', 'users:write');
  // Everything else under /auth/v1 acts for a signed-in user, which an admin token is not.
  if (route.startsWith('/auth/v1/')) return 'deny';

  if (route === '/sentinel/v1/audit-log') return 'audit:read';
  if (route === '/sentinel/v1/test') return 'security:read'; // the firewall tester changes nothing
  if (route.startsWith('/sentinel/v1/')) return rw('security:read', 'security:write');
  if (route.startsWith('/webhooks/v1/')) return rw('webhooks:read', 'webhooks:write');
  if (route === '/metrics') return 'metrics:read';
  if (route === '/realtime/v1/api/broadcast') return 'realtime:broadcast';
  if (route === '/realtime/v1/websocket') return 'deny';
  return undefined;
}

// ------------------------------------------------------------------------ tokens

export const TOKEN_PREFIX = 'stp_pat_';
const TOKEN_RE = /^stp_pat_[A-Za-z0-9_-]{43}$/;
const CACHE_MS = 10_000;
const MAX_DAYS = 365;

export interface AccessToken {
  id: string;
  name: string;
  prefix: string;
  scopes: Permission[];
  created_by: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  last_used_ip: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

export const isAdminToken = (t: string | undefined): t is string => !!t && t.startsWith(TOKEN_PREFIX);
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

/** The admin credential sent with a request, if it is an access token. */
export function adminTokenOf(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  const bearer =
    typeof auth === 'string' && /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : undefined;
  const apikey = typeof req.headers.apikey === 'string' ? req.headers.apikey : undefined;
  const token = bearer || apikey;
  return isAdminToken(token) ? token : undefined;
}

export class AccessService {
  private cache = new Map<string, { actor: AdminActor | null; at: number; expires: number }>();

  constructor(
    private db: Database,
    private log: FastifyBaseLogger,
    /** Records the use of an expired, revoked or unknown token (a leaked credential being tried). */
    private onBadToken: (req: FastifyRequest, reason: string) => void = () => {},
  ) {}

  async create(opts: {
    name: string;
    scopes: unknown;
    expiresInDays?: unknown;
    by: AdminActor;
  }): Promise<{ token: string; record: AccessToken }> {
    const name = String(opts.name ?? '').trim();
    if (!/^[\w .@:-]{1,64}$/.test(name))
      throw new ApiError(400, 'name must be 1-64 letters, digits, spaces or . _ - @ :', 'invalid_name');
    if (!Array.isArray(opts.scopes) || opts.scopes.length === 0)
      throw new ApiError(400, 'scopes must be a non-empty list of permissions', 'invalid_scopes');
    const scopes = [...new Set(opts.scopes.map(String))];
    const unknown = scopes.filter((s) => !(PERMISSIONS as readonly string[]).includes(s));
    if (unknown.length) throw new ApiError(400, `Unknown permissions: ${unknown.join(', ')}`, 'invalid_scopes');
    const missing = scopes.filter((s) => !opts.by.permissions.has(s as Permission));
    if (missing.length)
      throw new ApiError(
        403,
        `A token can't have permissions its creator lacks: ${missing.join(', ')}`,
        'scope_escalation',
      );
    const days = opts.expiresInDays === undefined ? 90 : Number(opts.expiresInDays);
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)
      throw new ApiError(400, `expires_in_days must be a whole number from 1 to ${MAX_DAYS}`, 'invalid_expiry');
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const r = await this.db.query(
      `INSERT INTO stopalava.access_tokens (name, prefix, token_hash, scopes, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6))
       RETURNING ${COLUMNS}`,
      [name, token.slice(0, 12), hashToken(token), scopes.sort(), opts.by.label, days],
    );
    return { token, record: row(r.rows[0]) };
  }

  async list(): Promise<AccessToken[]> {
    const r = await this.db.query(`SELECT ${COLUMNS} FROM stopalava.access_tokens ORDER BY created_at DESC`);
    return r.rows.map(row);
  }

  async revoke(id: string, by: AdminActor): Promise<AccessToken> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Token not found', 'token_not_found');
    const r = await this.db.query(
      `UPDATE stopalava.access_tokens SET revoked_at = coalesce(revoked_at, now()), revoked_by = coalesce(revoked_by, $2)
        WHERE id = $1 RETURNING ${COLUMNS}, token_hash`,
      [id, by.label],
    );
    if (!r.rowCount) throw new ApiError(404, 'Token not found', 'token_not_found');
    this.cache.delete(r.rows[0].token_hash);
    return row(r.rows[0]);
  }

  /** The actor for a token, or a 401. Cached for 10 seconds; usage is recorded at most once a minute. */
  async resolve(token: string, req: FastifyRequest): Promise<AdminActor> {
    const hash = hashToken(token);
    const now = Date.now();
    const hit = this.cache.get(hash);
    let actor: AdminActor | null;
    if (hit && now - hit.at < CACHE_MS && now < hit.expires) {
      actor = hit.actor;
    } else {
      actor = null;
      let expires = now + CACHE_MS;
      let reason = 'unknown';
      if (TOKEN_RE.test(token)) {
        const r = await this.db.query(
          `SELECT id, name, prefix, scopes, expires_at, revoked_at, (expires_at <= now()) AS expired
             FROM stopalava.access_tokens WHERE token_hash = $1`,
          [hash],
        );
        const t = r.rows[0];
        if (t && !t.revoked_at && !t.expired) {
          actor = {
            kind: 'token',
            id: t.id,
            name: t.name,
            label: `token:${t.name} (${t.prefix}…)`,
            permissions: new Set(t.scopes as Permission[]),
          };
          expires = Math.min(expires, new Date(t.expires_at).getTime());
        } else if (t) reason = t.revoked_at ? 'revoked' : 'expired';
      }
      this.cache.set(hash, { actor, at: now, expires });
      if (this.cache.size > 10_000) this.cache.delete(this.cache.keys().next().value!);
      if (!actor) {
        this.onBadToken(req, reason);
      } else {
        void this.db
          .query(
            `UPDATE stopalava.access_tokens SET last_used_at = now(), last_used_ip = $2
              WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
            [actor.id, req.ip],
          )
          .catch((e) => this.log.warn({ err: e }, 'could not record token use'));
      }
    }
    if (!actor) throw new ApiError(401, 'This access token is invalid, expired or revoked', 'invalid_token');
    return actor;
  }
}

const COLUMNS = `id, name, prefix, scopes, created_by, created_at, expires_at, last_used_at, host(last_used_ip) AS last_used_ip,
                 revoked_at, revoked_by`;
function row(r: Record<string, unknown>): AccessToken {
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return {
    id: r.id as string,
    name: r.name as string,
    prefix: r.prefix as string,
    scopes: r.scopes as Permission[],
    created_by: r.created_by as string,
    created_at: iso(r.created_at)!,
    expires_at: iso(r.expires_at)!,
    last_used_at: iso(r.last_used_at),
    last_used_ip: (r.last_used_ip as string | null) ?? null,
    revoked_at: iso(r.revoked_at),
    revoked_by: (r.revoked_by as string | null) ?? null,
  };
}

/** Claims an admin token acts with inside the database: service-role power, named for auditing. */
export function claimsForActor(actor: AdminActor): Claims {
  return { role: 'service_role', actor: actor.label };
}

export const SERVICE_KEY_ACTOR: AdminActor = {
  kind: 'service_key',
  label: 'service_role',
  permissions: new Set(PERMISSIONS),
};
