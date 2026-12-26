// @ts-check
/**
 * Studio's one navigation definition (docs/roadmap/STUDIO-CONSOLE.md). The module rail, each
 * module's contextual sidebar, the breadcrumb, the active states and the command menu are all
 * drawn from AREAS, so there is no second menu to drift. Addresses are the router's (main.js
 * ROUTES); this file only says where each one belongs.
 *
 * A module claims addresses by prefix (`match`); the longest prefix wins, so `database/~migrations`
 * belongs to Migrations and `settings/~storage` to Storage, keeping each service's settings inside
 * its workspace. An entry with a `?s=` or other query is chosen over a plain one when the query
 * matches.
 */

/** @typedef {Parameters<typeof import('./dom.js').icon>[0]} IconName */
/** @typedef {{ label: string; href: string; perm?: string; nav?: string }} NavItem */
/** @typedef {{ label: string; items: NavItem[] }} NavSection */
/**
 * @typedef {{
 *   id: string; label: string; icon: IconName; perm: string; href: string;
 *   match?: string[]; sections?: NavSection[]; description?: string;
 * }} NavModule
 */
/** @typedef {{ id: string; label: string; modules: NavModule[] }} NavArea */

const SET = 'security:read'; // project settings pages
const MET = 'metrics:read';

/** @type {NavArea[]} */
export const AREAS = [
  {
    id: 'project',
    label: 'Project',
    modules: [
      {
        id: 'overview',
        label: 'Overview',
        icon: 'home',
        perm: 'project:read',
        href: '#/overview',
        description: 'Health, activity and what needs attention in this project.',
        match: ['overview', 'health'],
        sections: [
          {
            label: 'Project',
            items: [
              { label: 'Overview', href: '#/overview', nav: 'overview' },
              { label: 'System health', href: '#/health', perm: MET, nav: 'health' },
            ],
          },
        ],
      },
      {
        id: 'connect',
        label: 'Connect',
        icon: 'plug',
        perm: 'project:read',
        href: '#/connect',
        description: 'Connect an app, a server, a database tool or an AI agent.',
        match: ['connect', 'mcp'],
      },
      {
        id: 'projects',
        label: 'Projects',
        icon: 'columns',
        perm: 'project:read',
        href: '#/projects',
        description: 'The other BautaBase projects on this server.',
      },
    ],
  },
  {
    id: 'services',
    label: 'Build',
    modules: [
      {
        id: 'database',
        label: 'Database',
        icon: 'database',
        perm: 'project:read',
        href: '#/tables',
        description: 'Tables, SQL, schema, migrations, branches and backups of the PostgreSQL database.',
        match: [
          'tables',
          'sql',
          'notebooks',
          'database',
          'migrations',
          'branches',
          'backups',
          'settings/~database',
          'settings/~backups',
          'observability/~database',
        ],
        sections: [
          {
            label: 'Editors',
            items: [
              { label: 'Table editor', href: '#/tables', perm: 'data:read&project:read', nav: 'tables' },
              { label: 'SQL editor', href: '#/sql', perm: 'sql:read', nav: 'sql' },
              { label: 'Notebooks', href: '#/notebooks', perm: 'sql:read', nav: 'notebooks' },
            ],
          },
          {
            label: 'Schema',
            items: [
              { label: 'Schema', href: '#/database', nav: 'database' },
              { label: 'Views', href: '#/database/~views' },
              { label: 'Database functions', href: '#/database/~functions' },
              { label: 'Triggers', href: '#/database/~triggers' },
              { label: 'Event triggers', href: '#/database/~event-triggers' },
              { label: 'Indexes', href: '#/database/~indexes' },
              { label: 'Types', href: '#/database/~types' },
              { label: 'Extensions', href: '#/database/~extensions' },
            ],
          },
          {
            label: 'Changes',
            items: [
              { label: 'Migrations', href: '#/database/~migrations', nav: 'migrations' },
              { label: 'Branches', href: '#/branches', nav: 'branches' },
              { label: 'Merge requests', href: '#/branches/merge-requests' },
              { label: 'Data masking', href: '#/branches/masking' },
            ],
          },
          {
            label: 'Performance',
            items: [
              { label: 'Query performance', href: '#/database/~performance' },
              { label: 'Statistics', href: '#/database/~statistics' },
              { label: 'Size', href: '#/database/~storage' },
              { label: 'Database report', href: '#/observability/~database', perm: MET },
              { label: 'Explain', href: '#/database/~explain' },
            ],
          },
          {
            label: 'Operations',
            items: [
              { label: 'Connections', href: '#/database/~connections' },
              { label: 'Connection pooling', href: '#/settings/~database?s=database.pooler', perm: SET },
              { label: 'Publications', href: '#/database/~publications' },
              { label: 'Replication', href: '#/database/~replication' },
              { label: 'Read replicas', href: '#/database/~replicas' },
              { label: 'Failover', href: '#/database/~failover' },
              { label: 'Queues', href: '#/database/~queues' },
              { label: 'Semantic search', href: '#/database/~search' },
              { label: 'Cron', href: '#/database/~cron' },
              { label: 'Vault', href: '#/database/~vault' },
            ],
          },
          {
            label: 'Backups and recovery',
            items: [
              { label: 'Backups and recovery', href: '#/backups', perm: 'backups:read', nav: 'backups' },
              { label: 'Backup settings', href: '#/settings/~backups', perm: SET },
            ],
          },
          {
            label: 'Security',
            items: [
              { label: 'Roles', href: '#/database/~roles' },
              { label: 'Row level security', href: '#/database/~policies' },
              { label: 'Advisor', href: '#/database/~advisor' },
            ],
          },
          {
            label: 'Configuration',
            items: [
              { label: 'Database settings', href: '#/database/~settings' },
              { label: 'Server settings', href: '#/settings/~database', perm: SET },
            ],
          },
        ],
      },
      {
        id: 'auth',
        label: 'Authentication',
        icon: 'users',
        perm: 'users:read',
        href: '#/auth',
        description: 'Users, sign-in methods, sessions, security and the emails users get.',
        match: ['auth', 'observability/~auth'],
        sections: [
          {
            label: 'Identity management',
            items: [
              { label: 'Users', href: '#/auth', nav: 'auth' },
              { label: 'Identity providers', href: '#/auth/~settings?s=auth.thirdparty' },
              { label: 'Single sign-on', href: '#/auth/~sso' },
              { label: 'OAuth applications', href: '#/auth/~oauth-apps' },
              { label: 'Import users', href: '#/auth/~import' },
            ],
          },
          {
            label: 'Authentication',
            items: [
              { label: 'Sign-in methods', href: '#/auth/~settings' },
              { label: 'Password policies', href: '#/auth/~settings?s=auth.protection' },
              { label: 'Sessions', href: '#/auth/~settings?s=auth.sessions' },
              { label: 'Multi-factor', href: '#/auth/~settings?s=auth.mfa' },
              { label: 'Passkeys', href: '#/auth/~settings?s=auth.passkeys' },
              { label: 'Phone (SMS)', href: '#/auth/~settings?s=auth.sms' },
              { label: 'URL configuration', href: '#/auth/~settings?s=auth.urls' },
            ],
          },
          {
            label: 'Communications',
            items: [
              { label: 'Email templates', href: '#/auth/~templates' },
              { label: 'SMTP configuration', href: '#/auth/~settings?s=auth.email' },
              { label: 'Security notices', href: '#/auth/~settings?s=auth.notices' },
            ],
          },
          {
            label: 'Security',
            items: [
              { label: 'Rate limits', href: '#/auth/~settings?s=auth.ratelimits' },
              { label: 'Attack protection', href: '#/auth/~security' },
              { label: 'User risk', href: '#/auth/~risk' },
              { label: 'Auth hooks', href: '#/auth/~hooks' },
            ],
          },
          {
            label: 'Monitoring',
            items: [
              { label: 'Auth report', href: '#/observability/~auth', perm: MET },
              { label: 'Audit trail', href: '#/auth/~audit' },
              { label: 'Data requests', href: '#/auth/~data' },
            ],
          },
        ],
      },
      {
        id: 'storage',
        label: 'Storage',
        icon: 'folder',
        perm: 'storage:read',
        href: '#/storage',
        description: 'Buckets and files, with policies, image resizing and scanning.',
        match: ['storage', 'settings/~storage'],
        sections: [
          {
            label: 'Storage',
            items: [
              { label: 'Buckets', href: '#/storage', nav: 'storage' },
              { label: 'Vector buckets', href: '#/storage/~vectors' },
              { label: 'Analytics buckets', href: '#/storage/~analytics' },
              { label: 'Policies', href: '#/storage/~policies' },
            ],
          },
          {
            label: 'Configuration',
            items: [
              { label: 'Access', href: '#/storage/~access' },
              { label: 'S3 and delivery', href: '#/storage/~s3' },
              { label: 'Image presets', href: '#/storage/~presets' },
              { label: 'Lifecycle', href: '#/storage/~lifecycle' },
              { label: 'File limits and uploads', href: '#/settings/~storage', perm: SET },
            ],
          },
          {
            label: 'Operations',
            items: [
              { label: 'Usage', href: '#/storage/~usage' },
              { label: 'Downloads', href: '#/storage/~downloads' },
              { label: 'Quarantine', href: '#/storage/~quarantine' },
              { label: 'Imports', href: '#/storage/~imports' },
              { label: 'Storage logs', href: '#/storage/~logs' },
            ],
          },
        ],
      },
      {
        id: 'functions',
        label: 'Edge Functions',
        icon: 'bolt',
        perm: 'functions:read',
        href: '#/functions',
        description: 'Server-side code in a sandbox: deploy, secrets, variables, schedules and logs.',
        match: ['functions', 'observability/~functions'],
        sections: [
          {
            label: 'Functions',
            items: [
              { label: 'Functions', href: '#/functions', nav: 'functions' },
              { label: 'Secrets', href: '#/functions?section=secrets' },
              { label: 'Variables', href: '#/functions?section=variables' },
            ],
          },
          {
            label: 'Monitoring',
            items: [{ label: 'Functions report', href: '#/observability/~functions', perm: MET }],
          },
        ],
      },
      {
        id: 'webhooks',
        label: 'Webhooks',
        icon: 'hook',
        perm: 'webhooks:read',
        href: '#/webhooks',
        description: 'Signed HTTP calls when rows change, with retries and replay.',
        match: ['webhooks', 'observability/~webhooks', 'api/~events'],
        sections: [
          {
            label: 'Webhooks',
            items: [
              { label: 'Database webhooks', href: '#/webhooks', nav: 'webhooks' },
              { label: 'Event webhooks', href: '#/api/~events', perm: 'project:read' },
              { label: 'Webhooks report', href: '#/observability/~webhooks', perm: MET },
            ],
          },
        ],
      },
      {
        id: 'realtime',
        label: 'Realtime',
        icon: 'radio',
        perm: 'logs:read',
        href: '#/realtime',
        description: 'Broadcast, presence and row changes over WebSockets.',
        match: ['realtime', 'settings/~realtime', 'observability/~realtime'],
        sections: [
          {
            label: 'Realtime',
            items: [
              { label: 'Overview', href: '#/realtime', nav: 'realtime' },
              { label: 'Inspector', href: '#/realtime/inspector' },
              { label: 'Policies', href: '#/realtime/policies' },
              { label: 'Settings', href: '#/settings/~realtime', perm: SET },
              { label: 'Realtime report', href: '#/observability/~realtime', perm: MET },
            ],
          },
        ],
      },
      {
        id: 'workflows',
        label: 'Workflows',
        icon: 'refresh',
        perm: 'functions:read',
        href: '#/workflows',
        description: 'Steps that run on a schedule, a table change or a queue.',
      },
    ],
  },
  {
    id: 'developer',
    label: 'Develop',
    modules: [
      {
        id: 'api',
        label: 'API',
        icon: 'key',
        perm: 'project:read',
        href: '#/api',
        description: 'Keys, the REST and GraphQL API, its documentation and the tools that use it.',
        match: ['api', 'settings/~api', 'cli'],
        sections: [
          {
            label: 'API',
            items: [
              { label: 'API keys', href: '#/api', nav: 'api' },
              { label: 'API documentation', href: '#/api/~docs' },
              { label: 'Try it', href: '#/api/~explorer' },
              { label: 'GraphQL', href: '#/api/~graphql' },
              { label: 'API settings', href: '#/settings/~api', perm: SET },
            ],
          },
          {
            label: 'Tools',
            items: [
              { label: 'Client libraries', href: '#/api/~libraries', nav: 'libraries' },
              { label: 'CLI', href: '#/cli', nav: 'cli' },
            ],
          },
        ],
      },
      {
        id: 'integrations',
        label: 'Integrations',
        icon: 'link',
        perm: 'sql:read',
        href: '#/integrations',
        description: 'Wrappers, Stripe sync, GitHub and warehouse destinations.',
        sections: [
          {
            label: 'Integrations',
            items: [
              { label: 'Catalogue', href: '#/integrations', nav: 'integrations' },
              { label: 'Wrappers', href: '#/integrations/wrappers' },
              { label: 'Pipelines', href: '#/integrations/pipelines' },
              { label: 'GitHub', href: '#/integrations/github' },
              { label: 'Stripe Sync Engine', href: '#/integrations/stripe-sync' },
            ],
          },
        ],
      },
      {
        id: 'assistant',
        label: 'Assistant',
        icon: 'spark',
        perm: 'sql:read',
        href: '#/assistant',
        description: 'Ask about the project, write SQL and fix issues with AI.',
        match: ['assistant', 'settings/~ai'],
        sections: [
          {
            label: 'Assistant',
            items: [
              { label: 'Assistant', href: '#/assistant', nav: 'assistant' },
              { label: 'Assistant settings', href: '#/settings/~ai', perm: SET },
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'operations',
    label: 'Observe',
    modules: [
      {
        id: 'issues',
        label: 'Issues',
        icon: 'inspect',
        perm: 'security:read',
        href: '#/issues',
        description: 'Problems found across the project, in one inbox.',
      },
      {
        id: 'log-explorer',
        label: 'Logs',
        icon: 'logs',
        perm: MET,
        href: '#/observability/~logs',
        description: 'Search every log, save queries and send logs elsewhere.',
        match: ['observability/~logs', 'observability/~query', 'observability/~drains', 'settings/~logs'],
        sections: [
          {
            label: 'Logs',
            items: [
              { label: 'Log explorer', href: '#/observability/~logs' },
              { label: 'Log queries', href: '#/observability/~query' },
              { label: 'Log drains', href: '#/observability/~drains' },
              { label: 'Logs and traces settings', href: '#/settings/~logs', perm: SET },
            ],
          },
        ],
      },
      {
        id: 'observability',
        label: 'Monitoring',
        icon: 'chart',
        perm: MET,
        href: '#/observability',
        description: 'Reports, alerts and service levels.',
        sections: [
          {
            label: 'Monitoring',
            items: [
              { label: 'Overview', href: '#/observability', nav: 'observability' },
              { label: 'Reports', href: '#/observability/~reports' },
              { label: 'API and services', href: '#/observability/~api' },
            ],
          },
          {
            label: 'Reliability',
            items: [
              { label: 'Alerts', href: '#/observability/~alerts' },
              { label: 'SLOs and incidents', href: '#/observability/~slos' },
              { label: 'Errors', href: '#/observability/~errors' },
              { label: 'Diagnostics', href: '#/observability/~diagnostics' },
            ],
          },
        ],
      },
      {
        id: 'advisors',
        label: 'Advisors',
        icon: 'check',
        perm: MET,
        href: '#/advisors',
        description: 'Security and performance checks with fixes.',
        sections: [
          {
            label: 'Advisors',
            items: [
              { label: 'Security', href: '#/advisors', nav: 'advisors' },
              { label: 'Performance', href: '#/advisors/~performance' },
              { label: 'Indexes', href: '#/advisors/~indexes' },
              { label: 'Health', href: '#/advisors/~health' },
              { label: 'Rules', href: '#/advisors/~rules' },
            ],
          },
        ],
      },
      {
        id: 'logs',
        label: 'Audit logs',
        icon: 'list',
        perm: 'audit:read',
        href: '#/logs',
        description: 'Who changed what in the project, and when.',
      },
      {
        id: 'compliance',
        label: 'Compliance',
        icon: 'clipboard',
        perm: 'licence:manage&security:write',
        href: '#/compliance',
        description: 'Evidence and controls for audits.',
      },
    ],
  },
  {
    id: 'platform',
    label: 'Platform',
    modules: [
      {
        id: 'infrastructure',
        label: 'Infrastructure',
        icon: 'topology',
        perm: MET,
        href: '#/observability/~infrastructure',
        description: 'Servers, deployments, compute and network.',
        match: ['observability/~infrastructure', 'topology', 'deployments', 'capacity', 'settings/~network'],
        sections: [
          {
            label: 'Infrastructure',
            items: [
              { label: 'Servers', href: '#/observability/~infrastructure' },
              { label: 'Topology', href: '#/topology', nav: 'topology' },
              { label: 'Deployments', href: '#/deployments', nav: 'deployments', perm: 'project:read' },
            ],
          },
          {
            label: 'Resources',
            items: [
              { label: 'Compute', href: '#/capacity', nav: 'capacity' },
              { label: 'Network', href: '#/settings/~network', perm: SET },
            ],
          },
        ],
      },
      {
        id: 'security',
        label: 'Security',
        icon: 'shield',
        // Sentinel and OPALAVA: owners, admins and the security role only (checked on the server too).
        perm: 'sentinel:read',
        href: '#/security',
        description: 'Sentinel: firewall, rate limits, threats and decisions.',
        match: ['security', 'baselines', 'decisions', 'opalava', 'privileged'],
        sections: [
          {
            label: 'Sentinel',
            items: [
              { label: 'Overview', href: '#/security', nav: 'security' },
              { label: 'Rules', href: '#/security/~rules' },
              { label: 'Incidents', href: '#/security/~incidents' },
              { label: 'Posture history', href: '#/security/~history' },
              { label: 'Baselines', href: '#/baselines', nav: 'baselines' },
            ],
          },
          {
            label: 'Decisions',
            items: [
              { label: 'Security decisions', href: '#/decisions', nav: 'decisions', perm: 'opalava:read' },
              { label: 'OPALAVA', href: '#/opalava', nav: 'opalava', perm: 'opalava:read' },
            ],
          },
          {
            label: 'Access',
            items: [{ label: 'Privileged access', href: '#/privileged', perm: 'project:read', nav: 'privileged' }],
          },
        ],
      },
      {
        id: 'usage',
        label: 'Usage',
        icon: 'meter',
        perm: MET,
        href: '#/usage',
        description: 'What the project uses, against its limits.',
      },
      {
        id: 'licence',
        label: 'Licence',
        icon: 'certificate',
        perm: 'project:read',
        href: '#/licence',
        description: 'The licence: its plan, what it turns on, activation and updates.',
      },
      {
        id: 'settings',
        label: 'Project settings',
        icon: 'sliders',
        perm: 'project:read',
        href: '#/settings',
        description: 'The project, its organisation and members.',
        match: ['settings', 'organisation', 'org-signin', 'access'],
        sections: [
          {
            label: 'Project',
            items: [
              { label: 'General', href: '#/settings', perm: SET, nav: 'settings' },
              { label: 'Team access', href: '#/settings/~team', perm: SET },
            ],
          },
          {
            label: 'Organisation',
            items: [
              { label: 'Organisation', href: '#/organisation', nav: 'organisation' },
              { label: 'Members and roles', href: '#/access', perm: 'access:manage', nav: 'access' },
            ],
          },
        ],
      },
    ],
  },
];

/** Every module, in rail order. */
export const MODULES = AREAS.flatMap((a) => a.modules);

/** @param {string} href */
const pathOf = (href) => href.replace(/^#\/?/, '').split('?')[0];
/** @param {string} href */
const queryOf = (href) => new URLSearchParams(href.split('?')[1] ?? '');

/** Does `path` start at the address `prefix` (a whole segment, not half a word)? @param {string} path @param {string} prefix */
function under(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * The module an address belongs to: the longest matching prefix wins. Null for pages outside every
 * module (the account pages).
 * @param {string} hash e.g. "#/auth/~settings?s=auth.mfa"
 * @returns {NavModule | null}
 */
export function moduleFor(hash) {
  const path = pathOf(hash) || 'overview';
  /** @type {NavModule | null} */
  let best = null;
  let len = -1;
  for (const m of MODULES)
    for (const p of [pathOf(m.href), ...(m.match ?? [])])
      if (under(path, p) && p.length > len) {
        best = m;
        len = p.length;
      }
  return best;
}

/**
 * The contextual entry an address shows as active: an entry whose query matches beats a plain one;
 * then the longest path wins.
 * @param {NavModule} mod @param {string} hash @returns {NavItem | null}
 */
export function itemFor(mod, hash) {
  const path = pathOf(hash) || 'overview';
  const q = queryOf(hash);
  /** @type {NavItem | null} */
  let best = null;
  let score = -1;
  for (const s of mod.sections ?? [])
    for (const it of s.items) {
      const p = pathOf(it.href);
      if (!under(path, p)) continue;
      const iq = queryOf(it.href);
      const keys = [...iq.keys()];
      if (keys.length && !keys.every((k) => q.get(k) === iq.get(k))) continue;
      const sc = p.length * 2 + (keys.length ? 1 : 0) + (path === p ? 1000 : 0);
      if (sc > score) {
        best = it;
        score = sc;
      }
    }
  return best;
}

/** The area a module is in. @param {NavModule} mod */
export const areaOf = (mod) => AREAS.find((a) => a.modules.includes(mod)) ?? null;

/**
 * What the signed-in key may see of a module: null when nothing.
 * @param {NavModule} mod @param {(perm: string) => boolean} can
 * @returns {{ href: string; sections: NavSection[] } | null}
 */
export function visible(mod, can) {
  const sections = (mod.sections ?? [])
    .map((s) => ({ label: s.label, items: s.items.filter((i) => can(i.perm ?? mod.perm)) }))
    .filter((s) => s.items.length);
  if (!can(mod.perm) && !sections.length) return null;
  // The navigation opens the workspace's first page the key can see: its own address, unless that
  // is an entry the key may not open (the Database workspace opens the table editor, for data:read).
  const own = (mod.sections ?? []).flatMap((x) => x.items).find((i) => i.href === mod.href);
  const ownOk = can(mod.perm) && (!own || can(own.perm ?? mod.perm));
  const href = ownOk || !sections.length ? mod.href : sections[0].items[0].href;
  return { href, sections };
}
