import { createHash, randomBytes } from 'node:crypto';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { Claims, Database } from '../db/index.js';
import { allowlist, cidrProblem, type Allowlist } from '../net/allowlist.js';
import { ApiError } from '../rest/query.js';

/**
 * Scoped administrative access (design 02). Permissions, roles, the route policy that maps every
 * endpoint to one permission (default deny), and access tokens.
 */

export const PERMISSIONS = [
  'project:read',
  'sql:read',
  'sql:write',
  'sql:owner',
  'data:read',
  'data:write',
  'users:read',
  'users:write',
  'users:impersonate',
  'storage:read',
  'storage:write',
  'storage:quarantine',
  'functions:read',
  'functions:write',
  'functions:secrets',
  'functions:privileged',
  'webhooks:read',
  'webhooks:write',
  'security:read',
  'security:write',
  'sentinel:read',
  'sentinel:write',
  'opalava:read',
  'opalava:write',
  'audit:read',
  'audit:export',
  'backups:read',
  'backups:write',
  'backups:restore',
  'metrics:read',
  'logs:read',
  'alerts:write',
  'realtime:broadcast',
  'access:manage',
  'licence:manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_INFO: Record<Permission, string> = {
  'project:read': 'Overview, schema, generated types, the public anon key',
  'sql:read': 'Run read-only SQL',
  'sql:write': 'Run SQL that changes app tables and schemas, as the restricted SQL role (DATABASE_SQL_URL)',
  'sql:owner':
    'Run SQL as the database owner: the SQL editor without restrictions, migrations, database objects, cron jobs, branches, wrappers, pipelines and replicas',
  'data:read': 'Read every table through the REST API, bypassing RLS',
  'data:write': 'Change every table through the REST API, bypassing RLS',
  'users:read': 'List and view users',
  'users:write': 'Create, change, ban and delete users',
  'users:impersonate': 'Act as a user for a limited time (read-only by default; every use is audited)',
  'storage:read': 'List and download all files',
  'storage:write': 'Upload, move and delete files; manage buckets',
  'storage:quarantine': 'Review quarantined uploads (metadata only), release them into their bucket or delete them',
  'functions:read': 'View Edge Functions, settings, logs and schedules',
  'functions:write': 'Deploy, configure, invoke and delete Edge Functions',
  'functions:secrets': 'View names of and change project secrets',
  'functions:privileged': 'Deploy or change Edge Functions that run with the service key (full access to the project)',
  'webhooks:read': 'View webhooks and deliveries',
  'webhooks:write': 'Create, change and delete webhooks',
  'security:read': 'Security settings: sign-in security, signing keys, the JWT secret status, diagnostics, gates',
  'security:write': 'Change security settings, signing keys and the JWT secret',
  'sentinel:read': 'Sentinel: threat report, security events, posture audit, rules and incidents',
  'sentinel:write': 'Sentinel: block IPs, manage rules, exceptions, the rule feed and incidents',
  'opalava:read': 'OPALAVA: the connection and its security decisions',
  'opalava:write': 'OPALAVA: act on security decisions (connecting stays with owners)',
  'audit:read': 'Read the admin audit log',
  'audit:export': 'Export the audit log and download its archives (every export is audited)',
  'backups:read': 'View backups and point-in-time recovery',
  'backups:write': 'Take, test and delete backups; restore points and drills',
  'backups:restore': 'Restore backups and prepare recoveries',
  'metrics:read': 'Metrics and dashboards (Prometheus, analytics, health, usage)',
  'logs:read': 'Search and export logs and traces (they include user ids and IP addresses)',
  'alerts:write': 'Manage alert rules, alert channels and log drains; send your own events into the logs',
  'realtime:broadcast': 'Send server-side broadcasts',
  'access:manage': 'Create and revoke access tokens; manage members',
  'licence:manage': 'Activate, renew and remove the BautaBase licence',
};

/**
 * Permissions in groups, for choosing them a group at a time (None, Read or Write). Every
 * permission is in exactly one group (a test checks). Read gives the group's `:read` permissions;
 * Write gives all of them.
 */
export const PERMISSION_GROUPS: { id: string; label: string; description: string; permissions: Permission[] }[] = [
  {
    id: 'project',
    label: 'Project',
    description: 'Overview, metrics, logs and alerts',
    permissions: ['project:read', 'metrics:read', 'logs:read', 'alerts:write'],
  },
  {
    id: 'database',
    label: 'Database',
    description: 'SQL, table data and backups',
    permissions: [
      'sql:read',
      'sql:write',
      'sql:owner',
      'data:read',
      'data:write',
      'backups:read',
      'backups:write',
      'backups:restore',
    ],
  },
  {
    id: 'services',
    label: 'Application services',
    description: 'Users, storage and realtime',
    permissions: [
      'users:read',
      'users:write',
      'users:impersonate',
      'storage:read',
      'storage:write',
      'storage:quarantine',
      'realtime:broadcast',
    ],
  },
  {
    id: 'delivery',
    label: 'Infrastructure and delivery',
    description: 'Edge Functions, their secrets, and webhooks',
    permissions: [
      'functions:read',
      'functions:write',
      'functions:secrets',
      'functions:privileged',
      'webhooks:read',
      'webhooks:write',
    ],
  },
  {
    id: 'account',
    label: 'Account and organization',
    description: 'Members and tokens, security, the audit log and the licence',
    permissions: [
      'access:manage',
      'security:read',
      'security:write',
      'sentinel:read',
      'sentinel:write',
      'opalava:read',
      'opalava:write',
      'audit:read',
      'audit:export',
      'licence:manage',
    ],
  },
];

const all = [...PERMISSIONS];
/**
 * Sentinel and OPALAVA are for the people who run security (owner decision, December 2026):
 * owners, admins and the security role. Read-only members see everything else.
 */
const SECURITY_CONSOLES: Permission[] = ['sentinel:read', 'sentinel:write', 'opalava:read', 'opalava:write'];
const reads = all.filter((p) => p.endsWith(':read') && !SECURITY_CONSOLES.includes(p));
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
    'logs:read',
    'alerts:write',
    'realtime:broadcast',
  ],
  security: [
    'project:read',
    'security:read',
    'security:write',
    ...SECURITY_CONSOLES,
    'storage:quarantine',
    'audit:read',
    'audit:export',
    'users:read',
    'backups:read',
    'metrics:read',
    'logs:read',
    'alerts:write',
  ],
  read_only: reads,
  billing: ['project:read', 'metrics:read'],
} satisfies Record<string, Permission[]>;
export type RoleName = keyof typeof ROLES;

/**
 * Permissions a custom role may never hold: they would let its members grant themselves more.
 * sql:owner runs as the database owner, which can change bauta.admin_members itself.
 */
export const CUSTOM_ROLE_EXCLUDED: Permission[] = [
  'access:manage',
  'licence:manage',
  'sql:owner',
  // A function with the service key can do anything the service key can (M1.13, D-4).
  'functions:privileged',
];
/** Custom roles (phase D2), loaded from bauta.custom_roles by AccessService.loadCustomRoles(). */
const customRoles = new Map<string, Permission[]>();
export function setCustomRoles(rows: { name: string; permissions: string[] }[]) {
  customRoles.clear();
  for (const r of rows)
    customRoles.set(
      r.name,
      r.permissions.filter(
        (p): p is Permission =>
          (PERMISSIONS as readonly string[]).includes(p) && !CUSTOM_ROLE_EXCLUDED.includes(p as Permission),
      ),
    );
}
export const isBuiltInRole = (role: string): role is RoleName => Object.hasOwn(ROLES, role);
export const isRole = (role: string) => isBuiltInRole(role) || customRoles.has(role);
/** What a role allows: a built-in role, a custom role, or nothing for a name that is neither. */
export function permissionsOf(role: string | null | undefined): readonly Permission[] {
  if (!role) return [];
  if (isBuiltInRole(role)) return ROLES[role];
  return customRoles.get(role) ?? [];
}
export const customRoleNames = () => [...customRoles.keys()];

/** Who is acting with administrative power on this request. */
export interface AdminActor {
  kind: 'service_key' | 'token' | 'member';
  /** For the audit log, e.g. `token:deploy-bot (stp_pat_AbCd…)` or `member:ada@example.com`. */
  label: string;
  /** Token id, or member id for members. */
  id?: string;
  name?: string;
  permissions: ReadonlySet<Permission>;
  /** Tokens: the member who owns the token, if any (its permissions are capped by the member's role). */
  ownerMemberId?: string;
  /** Tokens: the addresses the token may be used from (none: anywhere). */
  allow?: Allowlist;
  /** Members: their session, email and role, and what MFA still needs (pending: code; setup: enrolment). */
  member?: {
    id: string;
    email: string;
    role: RoleName;
    sessionId?: string;
    mfa: 'ok' | 'pending' | 'setup';
    /** The member has a second factor (and this session passed it). */
    twoFactor?: boolean;
    /** A time-limited role on top of their own, approved by another member (privileged access). */
    elevated?: { role: RoleName; until: string };
  };
}

declare module 'fastify' {
  interface FastifyRequest {
    adminActor?: AdminActor;
    /** The identity the request was served as (for request logs). */
    callerClaims?: { role?: string; sub?: string };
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
  // The public website: the homepage, its inner pages, pricing, the documentation and their assets.
  if (
    route === '/' ||
    route === '/platform' ||
    route.startsWith('/platform/') ||
    route === '/pricing' ||
    route === '/docs' ||
    route.startsWith('/docs/') ||
    route.startsWith('/site/')
  )
    return 'open';
  // Secret scanner reports are signed with their own secret, never sent with an admin token.
  if (route.startsWith('/secret-scanning/')) return 'deny';
  if (route.startsWith('/stripe/v1/')) return 'deny';
  if (route.startsWith('/github/v1/')) return 'deny';
  // Sign-in, invitations and one's own account: the handlers check who is asking.
  if (route === '/admin/v1/me' || route.startsWith('/admin/v1/me/')) return 'open';
  if (route.startsWith('/admin/v1/session') || route === '/admin/v1/invites/accept') return 'open';
  // The organisation (phase D1): its OpenID provider is public; a member approves their own sign-in.
  if (route.startsWith('/org/v1/') || route.startsWith('/admin/v1/org/requests/')) return 'open';
  if (route.startsWith('/admin/v1/org/projects')) return read ? 'project:read' : 'access:manage';
  // Deployment history (M4.6): anyone who can see the project; recording one is an owner's (or
  // the deployer's token with sql:owner) act. Named environments are read-only here.
  if (route === '/admin/v1/deployments') return read ? 'project:read' : 'sql:owner';
  if (route === '/admin/v1/environments') return read ? 'project:read' : undefined;
  // `bauta login`: the CLI asks for a code and collects its token; a member approves in Studio (/me/).
  if (route === '/admin/v1/cli/device' || route === '/admin/v1/cli/device/token') return 'open';
  // OAuth for MCP clients (gap batch 7): public endpoints; the handlers check who is asking.
  if (route.startsWith('/admin/v1/oauth/') || route.startsWith('/.well-known/oauth-')) return 'open';
  if (route.startsWith('/admin/v1/mcp-connections')) return 'access:manage';
  // OAuth apps an owner registers (batch 9 theme 6): their secrets and permissions are access control.
  if (route.startsWith('/admin/v1/oauth-apps')) return 'access:manage';
  if (route === '/admin/v1/overview' || route === '/admin/v1/schema') return read ? 'project:read' : undefined;
  // Settings → General: the project's name and id; restarting the servers is for operations staff.
  if (route === '/admin/v1/project') return read ? 'project:read' : undefined;
  // The deployment's other projects (names, public addresses, versions): no secret crosses over.
  if (route === '/admin/v1/projects') return read ? 'project:read' : undefined;
  if (route === '/admin/v1/project/domain/check') return 'security:write';
  if (route === '/admin/v1/restart') return 'security:write';
  // Connecting an app and the first-run checklist: the public key and addresses, no secrets.
  if (route === '/admin/v1/connect' || route === '/admin/v1/getting-started') return read ? 'project:read' : undefined;
  // Only the public anon key: the service key is never handed out to a token (it would be an escalation).
  if (route === '/admin/v1/keys') return 'project:read';
  if (route === '/admin/v1/schedules') return 'project:read';
  // Owners only (checked by the route), and never with an access token.
  if (route === '/admin/v1/api-keys/legacy/service-role') return method === 'POST' ? 'access:manage' : 'deny';
  if (route.startsWith('/admin/v1/api-keys')) return rw('project:read', 'access:manage');
  // JWT secret rotation (item 479): the state is for security staff; re-sealing is owners only
  // (checked by the route), and never with an access token.
  if (route === '/admin/v1/jwt-secret') return read ? 'security:read' : undefined;
  if (route === '/admin/v1/jwt-secret/reseal') return method === 'POST' ? 'security:write' : 'deny';
  if (route.startsWith('/admin/v1/project-webhooks')) return rw('webhooks:read', 'webhooks:write');
  // Diagnostics describe the infrastructure (hosts, versions, disks): for security and operations staff.
  if (route === '/admin/v1/diagnostics') return 'security:read';
  // Deployment security gates: the same audience, and they say where the weak spots are.
  if (route === '/admin/v1/gates') return 'security:read';
  // Applying migrations (even a rolled-back dry run) executes SQL as the owner.
  if (route === '/admin/v1/migrations') return read ? 'project:read' : 'sql:owner';
  if (route === '/admin/v1/migrations/rollback') return 'sql:owner';
  // Database tools (design 08). Reading the schema and its statistics is project:read; who is
  // connected and what they run, sql:read; anything that runs SQL or changes the database, sql:write.
  // Postgres major upgrades (theme 8I): reading the state is backups:read; starting or releasing one, backups:restore.
  // Failover moves the whole project to another database server: as weighty as a restore.
  if (route === '/admin/v1/database/failover') return read ? 'project:read' : 'backups:restore';
  if (route.startsWith('/admin/v1/database/upgrade')) return read ? 'backups:read' : 'backups:restore';
  if (route === '/admin/v1/database/check' || route === '/admin/v1/database/diff') return 'project:read';
  if (route === '/admin/v1/database/connections') return 'sql:read';
  // AI assistants (design 10): they read the schema and run read-only queries; the policies mode
  // also runs setup SQL in a rolled-back transaction, and so does the policy tester.
  if (route === '/admin/v1/ai') return read ? 'project:read' : undefined;
  // Saved assistant conversations: each person sees only their own (the handler checks).
  if (route.startsWith('/admin/v1/ai/chats')) return 'sql:read';
  // MCP: each tool call is an internal request checked against the caller's own permissions.
  if (route === '/mcp') return 'open';
  if (route === '/admin/v1/ai/chat')
    return (body as { mode?: unknown } | undefined)?.mode === 'policies' ? 'sql:owner' : 'sql:read';
  if (route === '/admin/v1/database/policies/test') return 'sql:owner';
  // Branches: reading them is project:read; creating, merging and deleting change databases.
  if (route.startsWith('/admin/v1/branches')) return read ? 'project:read' : 'sql:owner';
  // Licensing: anyone who can see the project sees its licence status; changing it is separate.
  // The licence and policy files that ship with BautaBase: anyone who can see the project.
  if (route === '/admin/v1/documents' || route === '/admin/v1/documents/:id') return read ? 'project:read' : undefined;
  if (route === '/admin/v1/licence' || route === '/admin/v1/licence/events' || route === '/admin/v1/licence/updates')
    return read ? 'project:read' : 'licence:manage';
  // The vault holds secrets (names are listed, values never returned); queues hold app data.
  if (route.startsWith('/admin/v1/vault')) return 'functions:secrets';
  // Auth security (design 11): signing keys and hook configuration are security settings; email
  // templates are part of managing users. The JWKS is public by design: it holds only public keys.
  if (route === '/auth/v1/.well-known/jwks.json') return 'open';
  if (route === '/.well-known/bauta-instance') return 'open';
  // OAuth server discovery documents (gap batch 6) are public too.
  if (
    route === '/auth/v1/.well-known/openid-configuration' ||
    route === '/auth/v1/.well-known/oauth-authorization-server'
  )
    return 'open';
  // Runtime settings hold provider secrets and SMTP credentials: security staff only.
  // Exporting the settings file (no secret values) and comparing one with them change nothing.
  if (route === '/admin/v1/settings/export' || route === '/admin/v1/settings/diff') return 'security:read';
  if (
    route === '/admin/v1/settings' ||
    route === '/admin/v1/settings/test-email' ||
    route === '/admin/v1/settings/test-sso'
  )
    return rw('security:read', 'security:write');
  // The OPALAVA connector: security staff look and act on decisions; owners (checked by the
  // handlers) connect, confirm fingerprints, disconnect and choose what applies automatically.
  if (route === '/admin/v1/opalava' || route.startsWith('/admin/v1/opalava/'))
    return rw('opalava:read', 'opalava:write');
  // Archived audit entries leave the server like an export.
  if (route === '/admin/v1/retention/archives/:id/download') return 'audit:export';
  // Compliance evidence packs: owners and admins only (checked by the handlers); they describe the
  // installation's security posture, so the route needs security permissions too.
  if (route.startsWith('/admin/v1/compliance/')) return rw('security:read', 'security:write');
  if (route.startsWith('/admin/v1/security/configuration') || route.startsWith('/admin/v1/retention'))
    return rw('security:read', 'security:write');
  if (route === '/admin/v1/auth/security' || route.startsWith('/admin/v1/auth/signing-keys'))
    return rw('security:read', 'security:write');
  // A rendered preview, fetched by Studio's preview frame with a single-use, short-lived token.
  if (route.startsWith('/auth/v1/admin/impersonations') || route === '/auth/v1/admin/users/:id/impersonate')
    return read ? 'users:read' : 'users:impersonate';
  if (route === '/admin/v1/auth/email-templates/frame/:token') return 'open';
  // Login providers: listing and testing them reads configuration and calls the provider; it changes nothing.
  if (route === '/admin/v1/auth/providers' || route === '/admin/v1/auth/providers/:name/test') return 'security:read';
  // Data-subject requests: an export reads the user's rows in every mapped table, bypassing RLS
  // (files also need storage:read); erasure changes them (and also needs users:write and
  // storage:write, checked by the handler). The column mapping decides what erasure changes.
  if (route === '/admin/v1/auth/users/:id/export') return read ? 'data:read' : undefined;
  if (route === '/admin/v1/auth/users/:id/erase') return read ? undefined : 'data:write';
  if (route === '/admin/v1/auth/data-subject/columns') return rw('users:read', 'data:write');
  if (route === '/admin/v1/auth/erasures') return read ? 'users:read' : undefined;
  // User risk (SEC-08/09/11/12): scores, factors (with IP networks) and sessions are security data;
  // revoking sessions, locking, releasing and forcing a password reset change users.
  if (route === '/admin/v1/auth/risk' || route.startsWith('/admin/v1/auth/risk/'))
    return rw('security:read', 'users:write');
  // Importing users from Supabase creates users, with their password hashes and sessions.
  if (route.startsWith('/admin/v1/auth/imports')) return rw('users:read', 'users:write');
  if (route.startsWith('/admin/v1/auth/email-templates'))
    return route.endsWith('/preview') ? 'users:read' : rw('users:read', 'users:write');
  if (route.startsWith('/admin/v1/queues')) return rw('data:read', 'data:write');
  // Search indexes (M6.16): creating one adds a trigger to a table (a schema change); trying a search
  // reads rows as the owner.
  if (route === '/admin/v1/embeddings/:id/search') return 'data:read';
  if (route.startsWith('/admin/v1/embeddings')) return rw('project:read', 'sql:write');
  // Workflows (phase E3) run functions and send messages; SQL steps also need sql:write (checked there).
  if (route.startsWith('/admin/v1/workflows')) return rw('functions:read', 'functions:write');
  // The advisor shows query text (slow queries, long transactions), like the performance dashboards.
  if (route === '/admin/v1/database/advisor') return read ? 'metrics:read' : undefined;
  // Advisors (gap batch 3): reading like the advisor; changing a rule changes what security reports.
  // Index advice: the workload's, or one query's (planned, never run: as read-only SQL).
  if (route === '/admin/v1/advisors/indexes') return read ? 'metrics:read' : 'sql:read';
  if (route === '/admin/v1/advisors') return read ? 'metrics:read' : undefined;
  if (route.startsWith('/admin/v1/advisors/rules')) return rw('metrics:read', 'security:write');
  // The Issues inbox includes Sentinel's audit and incidents.
  if (route === '/admin/v1/issues' || route === '/admin/v1/issues/:id') return read ? 'security:read' : undefined;
  // Query performance shows query text, like the performance dashboards; resetting it is a change.
  if (route === '/admin/v1/database/query-performance') return read ? 'metrics:read' : undefined;
  // A new role password is a credential: security staff who may also run SQL.
  if (route === '/admin/v1/database/roles/:name/password') return 'sql:owner';
  if (route === '/admin/v1/database/explain')
    return (body as { analyze?: unknown } | undefined)?.analyze === true ? 'sql:owner' : 'sql:read';
  // The advisor runs BautaBase's own lint queries; dismissing a finding changes nothing in the database.
  if (route.startsWith('/admin/v1/database/advisor')) return read ? 'project:read' : 'sql:write';
  if (route.startsWith('/admin/v1/database/')) return read ? 'project:read' : 'sql:owner';
  // Foreign data wrappers: reading rows through one reads remote data; everything else is DDL.
  if (route === '/admin/v1/wrappers/:server/tables/:schema/:name/rows') return 'data:read';
  if (route === '/admin/v1/wrappers/:server/remote' || route === '/admin/v1/wrappers/:server/test') return 'sql:read';
  if (route.startsWith('/admin/v1/wrappers')) return read ? 'sql:read' : 'sql:owner';
  if (route.startsWith('/admin/v1/integrations/stripe-sync')) return read ? 'sql:read' : 'sql:owner';
  if (route === '/admin/v1/integrations/github/webhook-secret') return 'sql:owner';
  if (route.startsWith('/admin/v1/integrations/github')) return read ? 'sql:read' : 'sql:owner';
  // Pipelines send table contents elsewhere: setting one up is as powerful as writing SQL.
  if (route.startsWith('/admin/v1/pipelines')) return read ? 'project:read' : 'sql:owner';
  if (route === '/admin/v1/replicas/:name/check') return 'project:read';
  if (route.startsWith('/admin/v1/replicas')) return read ? 'project:read' : 'sql:owner';
  // Saved queries: saving runs nothing, so anyone who may read SQL may keep and share them.
  if (route.startsWith('/admin/v1/sql/snippets')) return 'sql:read';
  // Notebooks, likewise: running a cell goes through /admin/v1/sql and its own permission.
  if (route.startsWith('/admin/v1/notebooks')) return 'sql:read';
  if (route === '/admin/v1/sql') {
    return (body as { read_only?: unknown } | undefined)?.read_only === true ? 'sql:read' : 'sql:write';
  }
  // Members manage their own tokens; everyone's needs access:manage (checked in the handlers).
  if (route.startsWith('/admin/v1/tokens')) return 'open';
  // Privileged access: any member may ask (the handler checks who may decide and break the glass).
  if (route === '/admin/v1/privileged/policy') return read ? 'project:read' : 'access:manage';
  if (route === '/admin/v1/privileged/requests/:id/approve' || route === '/admin/v1/privileged/requests/:id/reject')
    return 'access:manage';
  if (route.startsWith('/admin/v1/privileged/')) return read ? 'project:read' : 'open';
  // Custom roles: everyone may see them; owners and admins make them.
  if (route.startsWith('/admin/v1/roles')) return read ? 'project:read' : 'access:manage';
  if (route.startsWith('/admin/v1/members')) return 'access:manage';
  // SCIM (M6.15): provisioning endpoints check their own bearer tokens; making those tokens and
  // mapping groups to roles is access control.
  if (route.startsWith('/scim/v2/') || route.startsWith('/admin/scim/v2/')) return 'open';
  if (route.startsWith('/admin/v1/scim/')) return 'access:manage';
  if (route.startsWith('/admin/v1/backups')) {
    if (read) return 'backups:read';
    if (route.endsWith('/restore') || route.endsWith('/pitr/recover')) return 'backups:restore';
    return 'backups:write';
  }
  if (route.startsWith('/admin/v1/function-secrets')) return 'functions:secrets';
  // Plain variables are configuration, not secrets: read and changed like the functions themselves.
  if (route.startsWith('/admin/v1/function-variables')) return rw('functions:read', 'functions:write');
  if (route.startsWith('/admin/v1/functions') || route.startsWith('/admin/v1/function-schedules'))
    return rw('functions:read', 'functions:write');
  // Test invocations from Studio; the token itself is never passed on to the function.
  if (route.startsWith('/functions/v1/')) return 'functions:write';

  if (route === '/rest/v1/' || route === '/rest/v1/_types') return 'project:read';
  // GraphQL: a token needs data:write to run mutations, data:read otherwise.
  if (route === '/graphql/v1')
    return /\bmutation\b/.test(String((body as { query?: unknown } | undefined)?.query ?? ''))
      ? 'data:write'
      : 'data:read';
  if (route === '/rest/v1/_reload') return 'data:write';
  if (route.startsWith('/rest/v1/rpc/')) return 'data:write';
  if (route.startsWith('/rest/v1/')) return rw('data:read', 'data:write');
  // Semantic search reads rows with the caller's role, like a REST select.
  if (route === '/search/v1/:name') return 'data:read';

  if (route.startsWith('/storage/v1/object/public/') || route.startsWith('/storage/v1/render/image/public/'))
    return 'open';
  // The S3-compatible API authenticates with S3 access keys (Signature V4), never admin tokens.
  if (route.startsWith('/storage/v1/s3')) return 'deny';
  // Storage administration: explaining access and reading logs change nothing.
  if (route === '/admin/v1/storage/explain') return 'storage:read';
  // Revoking a URL signing key cancels every link it signed: a security decision.
  if (route.startsWith('/admin/v1/storage/signing-keys')) return rw('storage:read', 'security:write');
  // Vector buckets (gap batch 8): Get, List and Query only read.
  if (route.startsWith('/storage/v1/vector/'))
    return /\/(Get|List|Query)\w+$/.test(route) ? 'storage:read' : 'storage:write';
  // The quarantine holds what Sentinel refused; download records name users and IP addresses.
  if (route.startsWith('/admin/v1/storage/quarantine')) return 'storage:quarantine';
  if (route === '/admin/v1/storage/downloads') return 'logs:read';
  if (route.startsWith('/admin/v1/storage/')) return rw('storage:read', 'storage:write');
  if (route === '/storage/v1/object/list/:bucket') return 'storage:read';
  if (route.startsWith('/storage/v1/object/sign/') || route.startsWith('/storage/v1/render/image/sign/'))
    return 'storage:read';
  if (route.startsWith('/storage/v1/')) return rw('storage:read', 'storage:write');

  // An identity provider vouches for every account in its domains: security staff only.
  if (route.startsWith('/auth/v1/admin/sso/')) return rw('security:read', 'security:write');
  if (route === '/auth/v1/admin/audit/verify') return 'security:read';
  if (route.startsWith('/auth/v1/admin/') || route === '/auth/v1/invite') return rw('users:read', 'users:write');
  // Everything else under /auth/v1 acts for a signed-in user, which an admin token is not.
  if (route.startsWith('/auth/v1/')) return 'deny';

  if (route === '/sentinel/v1/audit-log/export') return 'audit:export';
  // Writing or checking an audit anchor (M2.9) acts outside the database: a security change.
  if (route.startsWith('/sentinel/v1/audit-log/anchors')) return rw('audit:read', 'security:write');
  if (route.startsWith('/sentinel/v1/audit-log')) return 'audit:read';
  if (route === '/sentinel/v1/test') return 'sentinel:read'; // the firewall tester changes nothing
  if (route.startsWith('/sentinel/v1/')) return rw('sentinel:read', 'sentinel:write');
  if (route.startsWith('/webhooks/v1/')) return rw('webhooks:read', 'webhooks:write');
  if (route === '/metrics') return 'metrics:read';
  // Observability (design 07).
  // Sending your own events into the logs (the logs warehouse) writes: Project write.
  if (route === '/admin/v1/logs/events' && !read) return 'alerts:write';
  if (route.startsWith('/admin/v1/logs') || route.startsWith('/admin/v1/traces')) return 'logs:read';
  // Custom reports: charts of metrics (blocks that query logs also need logs:read, checked per block).
  if (route.startsWith('/admin/v1/reports')) return rw('metrics:read', 'alerts:write');
  if (route === '/admin/v1/support-bundle') return 'security:read';
  if (route.startsWith('/admin/v1/slos')) return rw('metrics:read', 'alerts:write');
  // Error groups show stacks and messages, like the logs.
  if (route.startsWith('/admin/v1/errors')) return rw('logs:read', 'alerts:write');
  if (route.startsWith('/admin/v1/alerts') || route.startsWith('/admin/v1/log-drains'))
    return read ? 'metrics:read' : 'alerts:write';
  if (
    route.startsWith('/admin/v1/observability') ||
    ['/admin/v1/health', '/admin/v1/usage', '/admin/v1/topology', '/admin/v1/capacity'].includes(route)
  )
    return read ? 'metrics:read' : undefined;
  // The CLI's command reference: the same text as `bauta help`, for anyone who can see the project.
  if (route === '/admin/v1/cli') return read ? 'project:read' : undefined;
  if (route === '/status' || route === '/status.json') return 'open';
  if (route === '/realtime/v1/api/broadcast') return 'realtime:broadcast';
  // The channel debugger shows clients' addresses, users and public payloads, like the logs;
  // disconnecting a client is an enforcement action (design 12).
  if (route === '/admin/v1/realtime/connections/:id') return read ? 'logs:read' : 'security:write';
  // A service_role token reads every table and channel, bypassing RLS: as much as data:write.
  if (route === '/admin/v1/realtime/inspector-token')
    return (body as { role?: unknown } | undefined)?.role === 'service_role' ? 'data:write' : 'logs:read';
  if (route.startsWith('/admin/v1/realtime')) return 'logs:read';
  if (route === '/realtime/v1/websocket') return 'deny';
  return undefined;
}

// ------------------------------------------------------------------------ tokens

export const TOKEN_PREFIX = 'stp_pat_';
export const SESSION_PREFIX = 'stp_ses_';
const TOKEN_RE = /^stp_pat_[A-Za-z0-9_-]{43}$/;
const SESSION_RE = /^stp_ses_[A-Za-z0-9_-]{43}$/;
/** Member sessions end after an hour without use (and 12 hours after sign-in at the latest). */
/** The idle limit for member sessions, as an SQL interval (a validated integer, so safe to inline). */
export const sessionIdle = (cfg: { adminSessionIdleMinutes: number }) =>
  `${Math.trunc(cfg.adminSessionIdleMinutes)} minutes`;
const CACHE_MS = 10_000;
export const MAX_DAYS = 365;
/** How long a regenerated token's old value keeps working, at most. */
export const MAX_GRACE_HOURS = 168;
const MAX_CIDRS = 20;
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface AccessToken {
  id: string;
  name: string;
  prefix: string;
  /** The token's last four characters (null for tokens made before they were kept). */
  last4: string | null;
  scopes: Permission[];
  /** Follows the member's role (or every permission, for a token without a member) instead of fixed scopes. */
  full_access: boolean;
  /** Addresses or CIDR ranges the token may be used from; empty: anywhere. */
  allowed_cidrs: string[];
  /** The token that replaced this one when it was regenerated. */
  replaced_by: string | null;
  member_id: string | null;
  created_by: string;
  created_at: string;
  /** null: never expires. */
  expires_at: string | null;
  updated_at: string | null;
  last_used_at: string | null;
  last_used_ip: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

export const isAdminToken = (t: string | undefined): t is string =>
  !!t && (t.startsWith(TOKEN_PREFIX) || t.startsWith(SESSION_PREFIX));
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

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
    /** Read on every check, so a configuration change applies at once. */
    private settings: { adminRequireMfa: boolean; adminSessionIdleMinutes: number },
    /** Records the use of an expired, revoked or unknown token (a leaked credential being tried). */
    private onBadToken: (req: FastifyRequest, reason: string) => void = () => {},
  ) {}

  async create(opts: {
    name: string;
    scopes: unknown;
    /** Follow the member's role instead of fixed scopes (members and the service key only). */
    fullAccess?: unknown;
    /** Days, or null / "never" for a token that never expires (owners only). */
    expiresInDays?: unknown;
    /** An exact expiry instead of a number of days (ISO 8601). */
    expiresAt?: unknown;
    allowedCidrs?: unknown;
    by: AdminActor;
  }): Promise<{ token: string; record: AccessToken }> {
    const name = checkName(opts.name);
    const fullAccess = opts.fullAccess === true;
    let scopes: string[];
    if (fullAccess) {
      if (!(opts.by.kind === 'service_key' || (opts.by.kind === 'member' && opts.by.member?.mfa === 'ok')))
        throw new ApiError(
          403,
          'Only a signed-in member or the service key can make a full-access token',
          'full_access_not_allowed',
        );
      scopes = [...(opts.by.member ? permissionsOf(opts.by.member.role) : PERMISSIONS)];
    } else {
      if (!Array.isArray(opts.scopes) || opts.scopes.length === 0)
        throw new ApiError(400, 'scopes must be a non-empty list of permissions', 'invalid_scopes');
      scopes = [...new Set(opts.scopes.map(String))];
      const unknown = scopes.filter((s) => !(PERMISSIONS as readonly string[]).includes(s));
      if (unknown.length) throw new ApiError(400, `Unknown permissions: ${unknown.join(', ')}`, 'invalid_scopes');
    }
    const missing = scopes.filter((s) => !opts.by.permissions.has(s as Permission));
    if (missing.length)
      throw new ApiError(
        403,
        `A token can't have permissions its creator lacks: ${missing.join(', ')}`,
        'scope_escalation',
      );
    const expiry = this.expiry(opts.expiresInDays, opts.expiresAt, opts.by, 90);
    const cidrs = checkCidrs(opts.allowedCidrs);
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const r = await this.db.query(
      `INSERT INTO bauta.access_tokens AS t (name, prefix, last4, token_hash, scopes, full_access, allowed_cidrs,
                                         created_by, expires_at, member_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::timestamptz, now() + make_interval(days => $10::int)), $11)
       RETURNING ${COLUMNS}`,
      // A member's token (directly or through one of their tokens) belongs to the member.
      [
        name,
        token.slice(0, 12),
        token.slice(-4),
        hashToken(token),
        scopes.sort(),
        fullAccess,
        cidrs,
        opts.by.label,
        expiry.at,
        expiry.days,
        opts.by.member?.id ?? opts.by.ownerMemberId ?? null,
      ],
    );
    return { token, record: row(r.rows[0]) };
  }

  /**
   * When a new token expires: `{ days }` from now, `{ at }` exactly, or neither for never. Never is
   * only for owners and the service key; an exact time must be an hour to a year away.
   */
  private expiry(
    days: unknown,
    at: unknown,
    by: AdminActor,
    fallbackDays: number | null,
  ): { days: number | null; at: string | null } {
    if (days === null || days === 'never') {
      if (!(by.kind === 'service_key' || (by.kind === 'member' && by.member?.role === 'owner')))
        throw new ApiError(403, 'Only owners can make a token that never expires', 'never_expires_not_allowed');
      return { days: null, at: null };
    }
    if (at !== undefined && at !== null && at !== '') {
      const t = Date.parse(String(at));
      if (!Number.isFinite(t)) throw new ApiError(400, 'expires_at must be a date and time', 'invalid_expiry');
      if (t < Date.now() + 3_600_000 || t > Date.now() + MAX_DAYS * 86_400_000)
        throw new ApiError(400, `expires_at must be between an hour and ${MAX_DAYS} days from now`, 'invalid_expiry');
      return { days: null, at: new Date(t).toISOString() };
    }
    if (days === undefined && fallbackDays === null) return { days: null, at: null };
    const n = days === undefined ? fallbackDays! : Number(days);
    if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS)
      throw new ApiError(400, `expires_in_days must be a whole number from 1 to ${MAX_DAYS}`, 'invalid_expiry');
    return { days: n, at: null };
  }

  /** The token, if `memberId` (when given) owns it; MCP connection tokens are managed with their connection. */
  private async find(id: string, memberId?: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Token not found', 'token_not_found');
    const r = await this.db.query(
      `SELECT ${COLUMNS}, t.token_hash, m.role AS member_role
         FROM bauta.access_tokens t LEFT JOIN bauta.admin_members m ON m.id = t.member_id
        WHERE t.id = $1 AND t.mcp_grant_id IS NULL AND ($2::uuid IS NULL OR t.member_id = $2)`,
      [id, memberId ?? null],
    );
    if (!r.rowCount) throw new ApiError(404, 'Token not found', 'token_not_found');
    return {
      record: row(r.rows[0]),
      hash: r.rows[0].token_hash as string,
      role: r.rows[0].member_role as RoleName | null,
    };
  }

  /** Rename a token or change the addresses it may be used from. */
  async update(
    id: string,
    patch: { name?: unknown; allowedCidrs?: unknown },
    memberId?: string,
  ): Promise<{ record: AccessToken; before: AccessToken }> {
    const { record: before, hash } = await this.find(id, memberId);
    if (before.revoked_at) throw new ApiError(409, 'This token is revoked', 'token_revoked');
    const name = patch.name === undefined ? null : checkName(patch.name);
    const cidrs = patch.allowedCidrs === undefined ? null : checkCidrs(patch.allowedCidrs);
    if (name === null && cidrs === null)
      throw new ApiError(400, 'Nothing to change: send name or allowed_cidrs', 'empty_patch');
    const r = await this.db.query(
      `UPDATE bauta.access_tokens t SET name = coalesce($2, name), allowed_cidrs = coalesce($3, allowed_cidrs),
              updated_at = now()
        WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, name, cidrs],
    );
    this.forget(hash);
    return { record: row(r.rows[0]), before };
  }

  /**
   * A new value for a token, with the same name, permissions and allow-list. The old value stops
   * now, or keeps working for `graceHours` (up to a week) so whatever uses it can be updated first.
   * Only the token's own member can regenerate a member's token (it would hand over their
   * credential), and never with more permissions than they have.
   */
  async regenerate(
    id: string,
    opts: { graceHours?: unknown; expiresInDays?: unknown; expiresAt?: unknown; by: AdminActor },
    memberId?: string,
  ): Promise<{ token: string; record: AccessToken; previous: AccessToken }> {
    const { record: old, role } = await this.find(id, memberId);
    if (old.revoked_at || old.replaced_by)
      throw new ApiError(409, 'This token is revoked or was already regenerated', 'token_revoked');
    if (old.expires_at && Date.parse(old.expires_at) <= Date.now())
      throw new ApiError(409, 'This token has expired; create a new one', 'token_expired');
    const own =
      opts.by.kind === 'service_key' ||
      (old.member_id ? (opts.by.member?.id ?? opts.by.ownerMemberId) === old.member_id : true);
    if (!own)
      throw new ApiError(403, 'You can only regenerate your own tokens; revoke this one instead', 'not_your_token');
    const effective = old.full_access ? (role ? permissionsOf(role) : PERMISSIONS) : old.scopes;
    const missing = effective.filter((p) => !opts.by.permissions.has(p));
    if (missing.length)
      throw new ApiError(403, `This token has permissions you lack: ${missing.join(', ')}`, 'scope_escalation');
    const grace = opts.graceHours === undefined ? 0 : Number(opts.graceHours);
    if (!Number.isInteger(grace) || grace < 0 || grace > MAX_GRACE_HOURS)
      throw new ApiError(400, `grace_hours must be a whole number from 0 to ${MAX_GRACE_HOURS}`, 'invalid_grace');
    // By default the new value lasts as long as the old one was meant to (or never expires, like it).
    const lifetime =
      old.expires_at === null
        ? null
        : Math.min(
            MAX_DAYS,
            Math.max(1, Math.round((Date.parse(old.expires_at) - Date.parse(old.created_at)) / 86_400_000)),
          );
    const expiry =
      opts.expiresInDays === undefined && opts.expiresAt === undefined
        ? { days: lifetime, at: null }
        : this.expiry(opts.expiresInDays, opts.expiresAt, opts.by, lifetime);
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const r = await this.db.query(
      `WITH old AS (
         SELECT * FROM bauta.access_tokens WHERE id = $1 AND revoked_at IS NULL AND replaced_by IS NULL FOR UPDATE
       ), fresh AS (
         INSERT INTO bauta.access_tokens AS t (name, prefix, last4, token_hash, scopes, full_access, allowed_cidrs,
                                           created_by, expires_at, member_id)
         SELECT name, $2, $3, $4, scopes, full_access, allowed_cidrs, $5,
                coalesce($6::timestamptz, now() + make_interval(days => $7::int)), member_id
           FROM old
         RETURNING ${COLUMNS}
       ), retired AS (
         UPDATE bauta.access_tokens t
            SET replaced_by = (SELECT id FROM fresh), updated_at = now(),
                revoked_at = CASE WHEN $8::int = 0 THEN now() END,
                revoked_by = CASE WHEN $8::int = 0 THEN $5 END,
                expires_at = CASE WHEN $8::int = 0 THEN t.expires_at
                                  ELSE least(coalesce(t.expires_at, 'infinity'), now() + make_interval(hours => $8::int)) END
           FROM old WHERE t.id = old.id
         RETURNING ${prefixed('t')}, t.token_hash
       )
       SELECT (SELECT row_to_json(fresh) FROM fresh) AS fresh, (SELECT row_to_json(retired) FROM retired) AS retired`,
      [id, token.slice(0, 12), token.slice(-4), hashToken(token), opts.by.label, expiry.at, expiry.days, grace],
    );
    const { fresh, retired } = r.rows[0] as {
      fresh: Record<string, unknown> | null;
      retired: Record<string, unknown> | null;
    };
    if (!fresh || !retired)
      throw new ApiError(409, 'This token was changed at the same time; try again', 'token_revoked');
    this.forget(retired.token_hash as string);
    return { token, record: row(fresh), previous: row(retired) };
  }

  /** What a token did: requests per day and address (the last 30 days), and its audited changes. */
  async activity(id: string, memberId?: string) {
    const { record } = await this.find(id, memberId);
    await this.flush();
    const [usage, audit] = await Promise.all([
      this.db.query(
        `SELECT day::text AS day, ip, reads::int, writes::int, denied::int, last_at
           FROM bauta.access_token_usage WHERE token_id = $1 AND day > current_date - 30
          ORDER BY day DESC, reads + writes DESC LIMIT 500`,
        [id],
      ),
      // Audit entries name the token by name and prefix; the creation time rules out older tokens.
      this.db.query(
        `SELECT id::text, at, action, target, ip, detail FROM bauta.audit_log
          WHERE at >= $2 AND (actor LIKE 'token:%(' || $3 || '…)%' OR target = $1::text)
          ORDER BY at DESC LIMIT 100`,
        [id, record.created_at, record.prefix],
      ),
    ]);
    return { token: record, usage: usage.rows, audit: audit.rows };
  }

  private usage = new Map<string, { id: string; ip: string; reads: number; writes: number; denied: number }>();
  private flushTimer?: NodeJS.Timeout;

  /** Count a request made with a token (added to the database about once a minute). */
  private count(actor: AdminActor, req: FastifyRequest, denied: boolean) {
    const ip = req.ip ?? '';
    const key = `${actor.id}|${ip}`;
    let u = this.usage.get(key);
    if (!u) {
      if (this.usage.size >= 10_000) return;
      u = { id: actor.id!, ip, reads: 0, writes: 0, denied: 0 };
      this.usage.set(key, u);
    }
    if (denied) u.denied++;
    else if (READ_METHODS.has(req.method)) u.reads++;
    else u.writes++;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => void this.flush(), 60_000);
      this.flushTimer.unref();
    }
  }

  /** Write the counted requests (and keep 180 days of them). */
  async flush() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.usage.size) return;
    const rows = [...this.usage.values()];
    this.usage.clear();
    await this.db
      .query(
        `INSERT INTO bauta.access_token_usage AS u (token_id, day, ip, reads, writes, denied)
         SELECT x.id, current_date, x.ip, x.reads, x.writes, x.denied
           FROM unnest($1::uuid[], $2::text[], $3::bigint[], $4::bigint[], $5::bigint[]) AS x(id, ip, reads, writes, denied)
          WHERE EXISTS (SELECT 1 FROM bauta.access_tokens t WHERE t.id = x.id)
         ON CONFLICT (token_id, day, ip) DO UPDATE
           SET reads = u.reads + excluded.reads, writes = u.writes + excluded.writes,
               denied = u.denied + excluded.denied, last_at = now()`,
        [
          rows.map((r) => r.id),
          rows.map((r) => r.ip),
          rows.map((r) => r.reads),
          rows.map((r) => r.writes),
          rows.map((r) => r.denied),
        ],
      )
      .then(() => this.db.query(`DELETE FROM bauta.access_token_usage WHERE day < current_date - 180`))
      .catch((e) => this.log.warn({ err: e }, 'could not record token usage'));
  }

  /** All tokens, or only one member's own. */
  async list(memberId?: string): Promise<AccessToken[]> {
    const r = await this.db.query(
      `SELECT ${COLUMNS} FROM bauta.access_tokens t
        WHERE mcp_grant_id IS NULL AND ($1::uuid IS NULL OR member_id = $1) ORDER BY created_at DESC`,
      [memberId ?? null],
    );
    return r.rows.map(row);
  }

  /** Revoke a token; `memberId` limits it to that member's own tokens. */
  async revoke(id: string, by: AdminActor, memberId?: string): Promise<AccessToken> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Token not found', 'token_not_found');
    const r = await this.db.query(
      `UPDATE bauta.access_tokens t SET revoked_at = coalesce(revoked_at, now()), revoked_by = coalesce(revoked_by, $2)
        WHERE id = $1 AND ($3::uuid IS NULL OR member_id = $3) RETURNING ${COLUMNS}, token_hash`,
      [id, by.label, memberId ?? null],
    );
    if (!r.rowCount) throw new ApiError(404, 'Token not found', 'token_not_found');
    this.forget(r.rows[0].token_hash);
    return row(r.rows[0]);
  }

  /** Set by the server: tells the other servers to forget too (design 03). */
  broadcast?: (m: { tokenHash?: string; all?: boolean }) => void;

  /** Forget a cached token or session (after revoking it), so every server rejects it at once. */
  forget(tokenHash: string) {
    this.cache.delete(tokenHash);
    this.broadcast?.({ tokenHash });
  }

  /** Forget everything cached (after a member's role or status changes, which affects their tokens too). */
  forgetAll() {
    this.cache.clear();
    this.broadcast?.({ all: true });
  }

  /** Apply a forget from another server. */
  forgetRemote(m: { tokenHash?: string; all?: boolean }) {
    if (m.all) this.cache.clear();
    else if (m.tokenHash) this.cache.delete(m.tokenHash);
  }

  /**
   * The actor for an access token or member session, or a 401. Cached for 10 seconds, so changes
   * reach other servers within that time; usage is recorded at most once a minute.
   */
  async resolve(token: string, req: FastifyRequest): Promise<AdminActor> {
    const hash = hashToken(token);
    const now = Date.now();
    const hit = this.cache.get(hash);
    let actor: AdminActor | null;
    if (hit && now - hit.at < CACHE_MS && now < hit.expires) {
      actor = hit.actor;
    } else {
      let expires = now + CACHE_MS;
      let reason = 'unknown';
      actor = null;
      if (TOKEN_RE.test(token)) {
        const r = await this.db.query(
          `SELECT t.id, t.name, t.prefix, t.scopes, t.full_access, t.allowed_cidrs, t.expires_at, t.revoked_at,
                  coalesce(t.expires_at <= now(), false) AS expired, t.member_id, m.email, m.role, m.status
             FROM bauta.access_tokens t LEFT JOIN bauta.admin_members m ON m.id = t.member_id
            WHERE t.token_hash = $1`,
          [hash],
        );
        const t = r.rows[0];
        if (t && t.member_id && t.status !== 'active') reason = 'member_disabled';
        else if (t && !t.revoked_at && !t.expired) {
          // A member's token never does more than the member's role allows now.
          const allowed = t.member_id ? new Set<string>(permissionsOf(t.role)) : null;
          // A full-access token follows the member's role as it is now (every permission without a member).
          const scopes: readonly Permission[] = t.full_access
            ? allowed
              ? permissionsOf(t.role)
              : PERMISSIONS
            : t.scopes;
          actor = {
            kind: 'token',
            id: t.id,
            name: t.name,
            label: `token:${t.name} (${t.prefix}…)${t.member_id ? ` of member:${t.email}` : ''}`,
            ownerMemberId: t.member_id ?? undefined,
            permissions: new Set(scopes.filter((p) => !allowed || allowed.has(p))),
            allow: (t.allowed_cidrs as string[]).length ? allowlist(t.allowed_cidrs) : undefined,
          };
          if (t.expires_at) expires = Math.min(expires, new Date(t.expires_at).getTime());
        } else if (t) reason = t.revoked_at ? 'revoked' : 'expired';
      } else if (SESSION_RE.test(token)) {
        const r = await this.db.query(
          `SELECT s.id AS session_id, s.mfa_pending, s.aal, s.expires_at, m.id, m.email, m.name, m.role,
                  (m.totp_secret_enc IS NOT NULL) AS has_mfa, e.role AS elevated_role, e.expires_at AS elevated_until
             FROM bauta.admin_sessions s JOIN bauta.admin_members m ON m.id = s.member_id
             -- A time-limited role elevation another member approved (privileged access).
             LEFT JOIN LATERAL (
               SELECT role, expires_at FROM bauta.privileged_requests
                WHERE kind = 'elevation' AND status = 'active' AND expires_at > now() AND requested_member = m.id
                ORDER BY expires_at DESC LIMIT 1) e ON true
            WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
              AND s.last_seen_at > now() - interval '${sessionIdle(this.settings)}' AND m.status = 'active'`,
          [hash],
        );
        const m = r.rows[0];
        if (m) {
          const mfa: 'ok' | 'pending' | 'setup' = m.mfa_pending
            ? 'pending'
            : !m.has_mfa && this.mfaRequired(m.role as RoleName)
              ? 'setup'
              : 'ok';
          actor = {
            kind: 'member',
            id: m.id,
            name: m.name ?? m.email,
            label: `member:${m.email}`,
            // Until MFA is done (or set up where required), a session can do nothing but finish it.
            permissions: new Set(
              mfa === 'ok'
                ? [...permissionsOf(m.role), ...(m.elevated_role ? permissionsOf(m.elevated_role) : [])]
                : [],
            ),
            member: {
              id: m.id,
              email: m.email,
              role: m.role,
              sessionId: m.session_id,
              mfa,
              twoFactor: Boolean(m.has_mfa),
              elevated: m.elevated_role
                ? { role: m.elevated_role as RoleName, until: new Date(m.elevated_until).toISOString() }
                : undefined,
            },
          };
          expires = Math.min(expires, new Date(m.expires_at).getTime());
          if (m.elevated_until) expires = Math.min(expires, new Date(m.elevated_until).getTime());
        } else reason = 'session_ended';
      }
      this.cache.set(hash, { actor, at: now, expires });
      if (this.cache.size > 10_000) this.cache.delete(this.cache.keys().next().value!);
      if (!actor) {
        // An ended session is routine (idle timeout); anything else may be a leaked credential.
        if (reason !== 'session_ended') this.onBadToken(req, reason);
      } else if (actor.kind === 'token' && (!actor.allow || actor.allow.allows(req.ip))) {
        void this.db
          .query(
            `UPDATE bauta.access_tokens SET last_used_at = now(), last_used_ip = $2
              WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
            [actor.id, req.ip],
          )
          .catch((e) => this.log.warn({ err: e }, 'could not record token use'));
      } else if (actor.member?.sessionId) {
        void this.db
          .query(
            `UPDATE bauta.admin_sessions SET last_seen_at = now()
              WHERE id = $1 AND last_seen_at < now() - interval '1 minute'`,
            [actor.member.sessionId],
          )
          .catch((e) => this.log.warn({ err: e }, 'could not record session use'));
      }
    }
    if (!actor) throw new ApiError(401, 'This access token or session is invalid, expired or revoked', 'invalid_token');
    if (actor.kind === 'token') {
      if (actor.allow && !actor.allow.allows(req.ip)) {
        this.count(actor, req, true);
        this.onBadToken(req, 'ip_not_allowed');
        throw new ApiError(403, "This access token can't be used from your address", 'token_ip_not_allowed');
      }
      this.count(actor, req, false);
    }
    return actor;
  }

  /** Whether a role must use MFA to sign in (owners and admins, when ADMIN_REQUIRE_MFA is on). */
  mfaRequired(role: RoleName): boolean {
    return this.settings.adminRequireMfa && (role === 'owner' || role === 'admin');
  }
}

const prefixed = (t: string) =>
  `${t}.id, ${t}.name, ${t}.prefix, ${t}.last4, ${t}.scopes, ${t}.full_access, ${t}.allowed_cidrs, ${t}.replaced_by,
   ${t}.member_id, ${t}.created_by, ${t}.created_at, ${t}.expires_at, ${t}.updated_at, ${t}.last_used_at,
   host(${t}.last_used_ip) AS last_used_ip, ${t}.revoked_at, ${t}.revoked_by`;
const COLUMNS = prefixed('t');

function checkName(v: unknown): string {
  const name = String(v ?? '').trim();
  if (!/^[\w .@:-]{1,64}$/.test(name))
    throw new ApiError(400, 'name must be 1-64 letters, digits, spaces or . _ - @ :', 'invalid_name');
  return name;
}

function checkCidrs(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v))
    throw new ApiError(400, 'allowed_cidrs must be a list of addresses or CIDR ranges', 'invalid_cidrs');
  const list = [...new Set(v.map((x) => String(x).trim()).filter(Boolean))];
  if (list.length > MAX_CIDRS) throw new ApiError(400, `At most ${MAX_CIDRS} addresses or ranges`, 'invalid_cidrs');
  for (const e of list) {
    const problem = cidrProblem(e);
    if (problem) throw new ApiError(400, problem, 'invalid_cidrs');
  }
  return list;
}
function row(r: Record<string, unknown>): AccessToken {
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return {
    id: r.id as string,
    name: r.name as string,
    prefix: r.prefix as string,
    last4: (r.last4 as string | null) ?? null,
    scopes: r.scopes as Permission[],
    full_access: r.full_access === true,
    allowed_cidrs: (r.allowed_cidrs as string[] | null) ?? [],
    replaced_by: (r.replaced_by as string | null) ?? null,
    member_id: (r.member_id as string | null) ?? null,
    created_by: r.created_by as string,
    created_at: iso(r.created_at)!,
    expires_at: iso(r.expires_at),
    updated_at: iso(r.updated_at),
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
