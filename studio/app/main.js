// @ts-check
import { api, ApiError } from './api.js';
import { append, bytes, formDialog, h, icon, pageHeader, replace, toast, when } from './dom.js';
import { openPalette, installPalette } from './cmdk.js';
import { setShortcutChoices, shortcutLabel } from './shortcuts.js';
import {
  acceptScreen,
  emailChangeScreen,
  mfaSetupScreen,
  resetScreen,
  signInScreen,
  ssoReturn,
} from './pages/signin.js';
import { SQL_STORAGE_KEYS } from './storage-keys.js';
import { unmountDetached } from './engine/ui.js';
import { clearCache } from './engine/query.js';
import { AREAS, MODULES, areaOf, itemFor, moduleFor, visible } from './nav.js';

/** @typedef {(params: string[]) => Promise<HTMLElement>} Page */

/** @type {{ pattern: RegExp; nav: string; render: Page }[]} */
/** Each page's code, loaded the first time the page opens (and when its menu entry is hovered). */
const P = {
  access: () => import('./pages/access.js'),
  account: () => import('./pages/account.js'),
  advisors: () => import('./pages/advisors.js'),
  api: () => import('./pages/api.js'),
  assistant: () => import('./pages/assistant.js'),
  auth: () => import('./pages/auth.js'),
  authRisk: () => import('./pages/auth-risk.js'),
  authSecurity: () => import('./pages/auth-security.js'),
  backups: () => import('./pages/backups.js'),
  baselines: () => import('./pages/baselines.js'),
  branches: () => import('./pages/branches.js'),
  cliLogin: () => import('./pages/cli-login.js'),
  command: () => import('./pages/command.js'),
  compliance: () => import('./pages/compliance.js'),
  connect: () => import('./pages/connect.js'),
  database: () => import('./pages/database.js'),
  deployments: () => import('./pages/deployments.js'),
  functions: () => import('./pages/functions.js'),
  github: () => import('./pages/github.js'),
  integrations: () => import('./pages/integrations.js'),
  libraries: () => import('./pages/libraries.js'),
  licence: () => import('./pages/licence.js'),
  logs: () => import('./pages/logs.js'),
  notebooks: () => import('./pages/notebooks.js'),
  observability: () => import('./pages/observability.js'),
  opalava: () => import('./pages/opalava.js'),
  organisation: () => import('./pages/organisation.js'),
  overview: () => import('./pages/overview.js'),
  privileged: () => import('./pages/privileged.js'),
  projects: () => import('./pages/projects.js'),
  realtime: () => import('./pages/realtime.js'),
  realtimeInspector: () => import('./pages/realtime-inspector.js'),
  scopedPolicies: () => import('./pages/scoped-policies.js'),
  security: () => import('./pages/security.js'),
  securityOps: () => import('./pages/security-ops.js'),
  settings: () => import('./pages/settings.js'),
  sql: () => import('./pages/sql.js'),
  storage: () => import('./pages/storage.js'),
  storageAdmin: () => import('./pages/storage-admin.js'),
  stripeSync: () => import('./pages/stripe-sync.js'),
  system: () => import('./pages/system.js'),
  tables: () => import('./pages/tables.js'),
  webhooks: () => import('./pages/webhooks.js'),
  workflows: () => import('./pages/workflows.js'),
};

const ROUTES = [
  {
    pattern: /^overview$/,
    nav: 'overview',
    load: P.overview,
    render: async () => (await P.overview()).overviewPage(),
  },
  { pattern: /^topology$/, nav: 'topology', load: P.command, render: async () => (await P.command()).topologyPage() },
  {
    pattern: /^deployments$/,
    nav: 'deployments',
    load: P.deployments,
    render: async () => (await P.deployments()).deploymentsPage(),
  },
  { pattern: /^capacity$/, nav: 'capacity', load: P.command, render: async () => (await P.command()).capacityPage() },
  { pattern: /^health$/, nav: 'health', load: P.system, render: async () => (await P.system()).systemHealthPage() },
  { pattern: /^cli$/, nav: 'cli', load: P.system, render: async () => (await P.system()).cliPage() },
  {
    pattern: /^usage$/,
    nav: 'usage',
    load: P.observability,
    render: async () => (await P.observability()).usagePage(),
  },
  // Migrations: the Database page's tab, also reachable from Operations.
  {
    pattern: /^migrations$/,
    nav: 'migrations',
    load: P.database,
    render: async () => (await P.database()).databasePage(['migrations']),
  },
  {
    pattern: /^projects$/,
    nav: 'projects',
    load: P.projects,
    render: async () => (await P.projects()).projectsPage(),
  },
  {
    pattern: /^tables(?:\/([^/]+))?$/,
    nav: 'tables',
    load: P.tables,
    render: async (p) => (await P.tables()).tablesPage(p),
  },
  { pattern: /^sql$/, nav: 'sql', load: P.sql, render: async () => (await P.sql()).sqlPage() },
  {
    pattern: /^database$/,
    nav: 'database',
    load: P.database,
    render: async (p) => (await P.database()).databasePage(p),
  },
  {
    pattern: /^database\/~([a-z-]+)$/,
    nav: 'database',
    load: P.database,
    render: async (p) => (await P.database()).databasePage(p),
  },
  { pattern: /^auth$/, nav: 'auth', load: P.auth, render: async () => (await P.auth()).authPage() },
  {
    pattern: /^auth\/~settings$/,
    nav: 'auth',
    load: P.settings,
    render: async () => (await P.settings()).authSettingsPage(),
  },
  {
    pattern: /^auth\/~(security|hooks|templates|oauth-apps|sso|audit|import|data)$/,
    nav: 'auth',
    load: P.authSecurity,
    render: async (p) => (await P.authSecurity()).authAdminPage(p),
  },
  {
    pattern: /^auth\/~risk(?:\/([0-9a-f-]{36}))?$/,
    nav: 'auth',
    load: P.authRisk,
    render: async (p) => (await P.authRisk()).riskPage(p),
  },
  { pattern: /^auth\/([^/]+)$/, nav: 'auth', load: P.auth, render: async (p) => (await P.auth()).userPage(p) },
  { pattern: /^storage$/, nav: 'storage', load: P.storage, render: async () => (await P.storage()).storagePage() },
  {
    pattern: /^storage\/~([a-z0-9]+)$/,
    nav: 'storage',
    load: P.storageAdmin,
    render: async (p) => (await P.storageAdmin()).storageAdminPage(p),
  },
  {
    pattern: /^storage\/([^/]+)$/,
    nav: 'storage',
    load: P.storage,
    render: async (p) => (await P.storage()).bucketPage(p),
  },
  {
    pattern: /^webhooks$/,
    nav: 'webhooks',
    load: P.webhooks,
    render: async () => (await P.webhooks()).webhooksPage(),
  },
  {
    pattern: /^webhooks\/([^/]+)$/,
    nav: 'webhooks',
    load: P.webhooks,
    render: async (p) => (await P.webhooks()).webhookPage(p),
  },
  {
    pattern: /^workflows$/,
    nav: 'workflows',
    load: P.workflows,
    render: async () => (await P.workflows()).workflowsPage(),
  },
  {
    pattern: /^workflows\/([a-z0-9_-]+)$/,
    nav: 'workflows',
    load: P.workflows,
    render: async (p) => (await P.workflows()).workflowPage(p),
  },
  {
    pattern: /^functions$/,
    nav: 'functions',
    load: P.functions,
    render: async () => (await P.functions()).functionsPage(),
  },
  {
    pattern: /^functions\/([^/]+)$/,
    nav: 'functions',
    load: P.functions,
    render: async (p) => (await P.functions()).functionPage(p),
  },
  { pattern: /^backups$/, nav: 'backups', load: P.backups, render: async () => (await P.backups()).backupsPage() },
  {
    pattern: /^realtime$/,
    nav: 'realtime',
    load: P.realtime,
    render: async () => (await P.realtime()).realtimePage(),
  },
  {
    pattern: /^realtime\/inspector$/,
    nav: 'realtime',
    load: P.realtimeInspector,
    render: async () => (await P.realtimeInspector()).realtimeInspectorPage(),
  },
  {
    pattern: /^realtime\/policies$/,
    nav: 'realtime',
    load: P.scopedPolicies,
    render: async () => (await P.scopedPolicies()).realtimePoliciesPage(),
  },
  {
    pattern: /^integrations$/,
    nav: 'integrations',
    load: P.integrations,
    render: async () => (await P.integrations()).integrationsPage(),
  },
  {
    pattern: /^integrations\/wrappers$/,
    nav: 'integrations',
    load: P.integrations,
    render: async () => (await P.integrations()).wrappersPage(),
  },
  {
    pattern: /^integrations\/stripe-sync$/,
    nav: 'integrations',
    load: P.stripeSync,
    render: async () => (await P.stripeSync()).stripeSyncPage(),
  },
  {
    pattern: /^integrations\/github$/,
    nav: 'integrations',
    load: P.github,
    render: async () => (await P.github()).githubPage(),
  },
  {
    pattern: /^integrations\/wrappers\/([^/]+)$/,
    nav: 'integrations',
    load: P.integrations,
    render: async (p) => (await P.integrations()).wrapperPage(p),
  },
  {
    pattern: /^branches$/,
    nav: 'branches',
    load: P.branches,
    render: async () => (await P.branches()).branchesPage(),
  },
  {
    pattern: /^branches\/merge-requests$/,
    nav: 'branches',
    load: P.branches,
    render: async () => (await P.branches()).mergeRequestsPage(),
  },
  {
    pattern: /^branches\/masking$/,
    nav: 'branches',
    load: P.branches,
    render: async () => (await P.branches()).maskingPage(),
  },
  {
    pattern: /^branches\/([^/?]+)$/,
    nav: 'branches',
    load: P.branches,
    render: async (p) => (await P.branches()).branchPage(p),
  },
  {
    pattern: /^notebooks$/,
    nav: 'notebooks',
    load: P.notebooks,
    render: async () => (await P.notebooks()).notebooksPage(),
  },
  {
    pattern: /^notebooks\/([^/?]+)$/,
    nav: 'notebooks',
    load: P.notebooks,
    render: async (p) => (await P.notebooks()).notebookPage(p),
  },
  {
    pattern: /^integrations\/pipelines$/,
    nav: 'integrations',
    load: P.integrations,
    render: async (p) => (await P.integrations()).pipelinesPage(p),
  },
  {
    pattern: /^integrations\/pipelines\/new$/,
    nav: 'integrations',
    load: P.integrations,
    render: async (p) => (await P.integrations()).pipelinesPage(p, true),
  },
  {
    pattern: /^integrations\/pipelines\/([^/]+)$/,
    nav: 'integrations',
    load: P.integrations,
    render: async (p) => (await P.integrations()).pipelinePage(p),
  },
  {
    pattern: /^security$/,
    nav: 'security',
    load: P.security,
    render: async () => (await P.security()).securityPage(),
  },
  {
    pattern: /^baselines$/,
    nav: 'baselines',
    load: P.baselines,
    render: async () => (await P.baselines()).baselinesPage(),
  },
  {
    pattern: /^security\/~(rules|incidents|history)(?:\/(\d+))?$/,
    nav: 'security',
    load: P.securityOps,
    render: async (p) => (await P.securityOps()).securityOpsPage(p),
  },
  { pattern: /^logs$/, nav: 'logs', load: P.logs, render: async () => (await P.logs()).logsPage() },
  {
    pattern: /^advisors$/,
    nav: 'advisors',
    load: P.advisors,
    render: async (p) => (await P.advisors()).advisorsPage(p),
  },
  {
    pattern: /^advisors\/~([a-z]+)$/,
    nav: 'advisors',
    load: P.advisors,
    render: async (p) => (await P.advisors()).advisorsPage(p),
  },
  { pattern: /^issues$/, nav: 'issues', load: P.advisors, render: async () => (await P.advisors()).issuesPage() },
  {
    pattern: /^issues\/(.+)$/,
    nav: 'issues',
    load: P.advisors,
    render: async (p) => (await P.advisors()).issuePage(p),
  },
  {
    pattern: /^observability$/,
    nav: 'observability',
    load: P.observability,
    render: async (p) => (await P.observability()).observabilityPage(p),
  },
  {
    pattern: /^observability\/~([a-z]+)$/,
    nav: 'observability',
    load: P.observability,
    render: async (p) => (await P.observability()).observabilityPage(p),
  },
  {
    pattern: /^api\/~libraries$/,
    nav: 'libraries',
    load: P.libraries,
    render: async () => (await P.libraries()).librariesPage(),
  },
  { pattern: /^api$/, nav: 'api', load: P.api, render: async (p) => (await P.api()).apiPage(p) },
  { pattern: /^api\/~([a-z]+)$/, nav: 'api', load: P.api, render: async (p) => (await P.api()).apiPage(p) },
  {
    pattern: /^api\/~(webhooks)\/([0-9a-f-]{36})$/,
    nav: 'api',
    load: P.api,
    render: async (p) => (await P.api()).apiPage(p),
  },
  {
    pattern: /^mcp-consent$/,
    nav: 'account',
    load: P.account,
    render: async () => (await P.account()).mcpConsentPage(),
  },
  {
    pattern: /^cli-login$/,
    nav: 'account',
    load: P.cliLogin,
    render: async () => (await P.cliLogin()).cliLoginPage(),
  },
  { pattern: /^connect$/, nav: 'connect', load: P.connect, render: async () => (await P.connect()).connectPage() },
  { pattern: /^mcp$/, nav: 'connect', load: P.connect, render: async () => (await P.connect()).connectPage() },
  {
    pattern: /^assistant$/,
    nav: 'assistant',
    load: P.assistant,
    render: async (p) => (await P.assistant()).assistantPage(p),
  },
  {
    pattern: /^assistant\/chat\/([0-9a-f-]{36})$/,
    nav: 'assistant',
    load: P.assistant,
    render: async (p) => (await P.assistant()).assistantPage(p),
  },
  { pattern: /^access$/, nav: 'access', load: P.access, render: async () => (await P.access()).accessPage() },
  {
    pattern: /^privileged$/,
    nav: 'privileged',
    load: P.privileged,
    render: async () => (await P.privileged()).privilegedPage(),
  },
  {
    pattern: /^organisation$/,
    nav: 'organisation',
    load: P.organisation,
    render: async () => (await P.organisation()).organisationPage(),
  },
  {
    pattern: /^org-signin$/,
    nav: 'organisation',
    load: P.organisation,
    render: async () => (await P.organisation()).orgSigninPage(),
  },
  {
    pattern: /^settings$/,
    nav: 'settings',
    load: P.settings,
    render: async (p) => (await P.settings()).projectSettingsPage(p),
  },
  {
    pattern: /^settings\/~([a-z]+)$/,
    nav: 'settings',
    load: P.settings,
    render: async (p) => (await P.settings()).projectSettingsPage(p),
  },
  { pattern: /^licence$/, nav: 'licence', load: P.licence, render: async () => (await P.licence()).licencePage() },
  { pattern: /^opalava$/, nav: 'opalava', load: P.opalava, render: async () => (await P.opalava()).opalavaPage() },
  {
    pattern: /^compliance$/,
    nav: 'compliance',
    load: P.compliance,
    render: async () => (await P.compliance()).compliancePage(),
  },
  {
    pattern: /^decisions(?:\/(\d+))?$/,
    nav: 'decisions',
    load: P.opalava,
    render: async (p) => (await P.opalava()).decisionsPage(p),
  },
  { pattern: /^account$/, nav: 'account', load: P.account, render: async (p) => (await P.account()).accountPage(p) },
  {
    pattern: /^account\/~(tokens|activity|shortcuts)$/,
    nav: 'account',
    load: P.account,
    render: async (p) => (await P.account()).accountPage(p),
  },
];

/**
 * Start loading a page's code before the click: when a link to it is hovered or focused. A module
 * is fetched once; later calls reuse it.
 * @param {Element | null} target
 */
function prefetchLink(target) {
  const a = target?.closest?.('a[href^="#/"]');
  if (!a) return;
  const path = (a.getAttribute('href') ?? '').replace(/^#\/?/, '').split('?')[0] || 'overview';
  const r = ROUTES.find((x) => x.pattern.test(path));
  if (r && 'load' in r) void r.load().catch(() => {});
}
document.addEventListener('pointerover', (e) => prefetchLink(/** @type {Element} */ (e.target)), { passive: true });
document.addEventListener('focusin', (e) => prefetchLink(/** @type {Element} */ (e.target)));

/** May the signed-in key see a module or entry? Shared by the rail, the sidebar and the command menu. */
const canSeeNav = (/** @type {string} */ p) => canSee(p);
/** The modules the signed-in key may see, with the entries it may open. */
export function visibleModules() {
  /** @type {{ m: import('./nav.js').NavModule; v: { href: string; sections: import('./nav.js').NavSection[] } }[]} */
  const out = [];
  for (const m of MODULES) {
    const v = visible(m, canSeeNav);
    if (v) out.push({ m, v });
  }
  return out;
}
/** A page's name for the breadcrumb and the browser tab. @param {string} id */
export const navLabel = (id) =>
  MODULES.find((m) => m.id === id)?.label ??
  MODULES.flatMap((m) => m.sections ?? [])
    .flatMap((s) => s.items)
    .find((i) => i.nav === id)?.label ??
  (id === 'account' ? 'Your account' : id);

/** Load who is signed in; the first page they may see. */
export async function loadMe() {
  api.me = await api.get('/admin/v1/me');
  // A member's shortcut choices follow them; without an account they stay in this browser.
  if (api.me?.kind === 'member' && api.me.member?.mfa === 'ok')
    await api
      .get('/admin/v1/me/preferences')
      .then((p) => {
        setShortcutChoices(p.shortcuts);
        // The theme saved on the account wins over this browser's; without one, the browser's stays.
        if (p.theme) {
          savePrefs({ theme: p.theme === 'system' ? undefined : p.theme });
          applyTheme();
        }
      })
      .catch(() => {});
  return visibleModules()[0]?.v?.href.replace(/^#\//, '') ?? 'overview';
}

/**
 * May the signed-in credential use a page? `a&b` needs both permissions. Members always see
 * Access: they manage their own tokens there. @param {string} permission
 */
export function canSee(permission) {
  return permission.split('&').every((p) => api.can(p) || (p === 'access:manage' && api.me?.kind === 'member'));
}

const root = /** @type {HTMLElement} */ (document.getElementById('app'));
let renderSeq = 0;

// ---------------------------------------------------------------------------- preferences

const PREFS = 'bauta.studio.prefs';
/** @returns {{ theme?: 'light' | 'dark'; collapsed?: boolean; railExpanded?: boolean; closedGroups?: string[]; closedAreas?: string[] }} */
function prefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS) ?? '{}');
  } catch {
    return {};
  }
}
/** @param {Record<string, unknown>} patch */
function savePrefs(patch) {
  try {
    localStorage.setItem(PREFS, JSON.stringify({ ...prefs(), ...patch }));
  } catch {
    /* private mode: preferences just don't persist */
  }
}
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
/** Write the theme shown to data-theme: the saved choice, or the system's. The CSS has one dark block. */
function applyTheme() {
  document.documentElement.dataset.theme = themePreference() ?? (systemDark.matches ? 'dark' : 'light');
}
applyTheme();
systemDark.addEventListener('change', applyTheme);
function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}
/** The chosen theme: 'light', 'dark', or null to follow the system. */
export function themePreference() {
  const t = prefs().theme;
  return t === 'light' || t === 'dark' ? t : null;
}
/** Whether the theme is saved on the signed-in account (members), not only in this browser. */
export const themeOnAccount = () => api.me?.kind === 'member' && api.me.member?.mfa === 'ok';
/**
 * Save the theme in this browser and, for members, on their account (so it follows them).
 * @param {'light' | 'dark' | null} theme @returns {Promise<void>}
 */
export async function setTheme(theme) {
  savePrefs({ theme: theme ?? undefined });
  applyTheme();
  if (themeOnAccount()) await api.put('/admin/v1/me/preferences', { theme: theme ?? 'system' });
}
export function toggleTheme() {
  void setTheme(currentTheme() === 'dark' ? 'light' : 'dark').catch(() => {
    /* offline: the browser keeps the choice */
  });
}

/** @param {string} [error] */
function loginScreen(error = '') {
  signInScreen(root, signedIn, { error });
}

/** After any successful sign-in: load the credential, finish MFA setup if required, show Studio. */
async function signedIn() {
  const first = await loadMe();
  if (api.me?.member?.mfa === 'setup') return mfaSetupScreen(root, signedIn, true);
  if (!location.hash || location.hash === '#/' || location.hash.startsWith('#/accept')) location.hash = `#/${first}`;
  shell();
}

export async function signOut() {
  // Forgotten here first (so nothing can reuse it), then ended on the server too.
  const member = api.me?.kind === 'member' ? api.authHeaders() : null;
  api.clear();
  // With the cookie session, this also tells the browser to forget the cookie.
  if (member) await api.request('DELETE', '/admin/v1/session', { anonymous: true, headers: member }).catch(() => {});
  // SQL drafts and history may contain sensitive queries: don't leave them behind.
  try {
    for (const k of SQL_STORAGE_KEYS) localStorage.removeItem(k);
    // Cached admin data belongs to the one signed in.
    clearCache();
    sessionStorage.removeItem('bauta.studio.assistant');
  } catch {
    /* ignore */
  }
  location.hash = '';
  loginScreen();
}

/** Who is signed in, described without ever showing a credential. */
/** Show a changed name in the sidebar's account button without rebuilding the shell. */
export function showIdentity() {
  const who = identity();
  const avatar = document.querySelector('.account-btn .avatar');
  const name = document.querySelector('.account-btn .account-text strong');
  if (avatar) avatar.textContent = who.initials;
  if (name) name.textContent = who.name;
}

function identity() {
  const me = api.me;
  if (me?.kind === 'member')
    return {
      initials: (me.name ?? '?').slice(0, 2).toUpperCase(),
      name: me.name,
      detail: (me.member?.role ?? '').replace('_', ' '),
      service: false,
      note: null,
    };
  if (me?.kind === 'token')
    return {
      initials: 'AT',
      name: `Access token: ${me.name}`,
      detail: `${me.permissions.length} permissions`,
      service: false,
      note: null,
    };
  return {
    initials: 'SR',
    name: 'Service role',
    detail: 'Full access · bypasses RLS',
    service: true,
    note: 'You signed in with the service_role key. It can read and change everything and bypasses row level security. For daily work, sign in as a team member or use a scoped access token.',
  };
}

function shell() {
  const p = prefs();
  const content = h('main', { class: 'content', id: 'content', tabindex: '-1' });
  const who = identity();
  // Pages draw (and redraw) their own tab bars after the route; check each one as it appears.
  let foldQueued = false;
  new MutationObserver(() => {
    if (foldQueued) return;
    foldQueued = true;
    requestAnimationFrame(() => {
      foldQueued = false;
      foldTabs();
    });
  }).observe(content, { childList: true, subtree: true });

  // ---------------------------------------------------------------- module rail (global)
  // Groups of workspaces (Project, Build, Develop, Observe, Platform), each folding away; the open
  // workspace's own menu is the second column. Names show unless the navigation is folded to icons.
  const closedAreas = new Set(p.closedAreas ?? []);
  const rail = h(
    'nav',
    { class: 'rail', 'aria-label': 'Workspaces' },
    AREAS.map((a) => {
      const mods = a.modules.map((m) => ({ m, v: visible(m, canSeeNav) })).filter((x) => x.v);
      if (!mods.length) return null;
      const group = h('div', { class: ['rail-group', closedAreas.has(a.id) && 'collapsed'], 'data-area': a.id });
      const head = h(
        'button',
        {
          type: 'button',
          class: 'rail-area',
          'aria-expanded': String(!closedAreas.has(a.id)),
          onclick: () => {
            const now = group.classList.toggle('collapsed');
            head.setAttribute('aria-expanded', String(!now));
            const set = new Set(prefs().closedAreas ?? []);
            if (now) set.add(a.id);
            else set.delete(a.id);
            savePrefs({ closedAreas: [...set] });
          },
        },
        h('span', null, a.label),
        icon('chevron'),
      );
      return append(group, [
        head,
        h(
          'ul',
          null,
          mods.map(({ m, v }) =>
            h(
              'li',
              null,
              h(
                'a',
                { class: 'rail-link', href: v?.href, 'data-nav': m.id, 'data-module': m.id, title: m.label },
                icon(m.icon),
                h('span', { class: 'rail-label' }, m.label),
              ),
            ),
          ),
        ),
      ]);
    }),
  );
  const railToggle = h(
    'button',
    {
      type: 'button',
      class: 'ghost icon-only small rail-toggle',
      'aria-pressed': String(p.railExpanded !== false),
      title: 'Show or hide workspace names',
      'aria-label': 'Show workspace names',
      onclick: () => {
        const on = !layout.classList.contains('rail-wide');
        layout.classList.toggle('rail-wide', on);
        railToggle.setAttribute('aria-pressed', String(on));
        savePrefs({ railExpanded: on });
      },
    },
    icon('sidebar'),
  );

  // ---------------------------------------------------------------- contextual sidebar
  const context = h('nav', { class: 'context', id: 'context', 'aria-label': 'Module sections' });
  const contextToggle = h(
    'button',
    {
      type: 'button',
      class: 'ghost icon-only small context-toggle',
      title: 'Hide the module menu',
      'aria-label': 'Hide the module menu',
      onclick: () => {
        const hide = !layout.classList.contains('context-hidden');
        layout.classList.toggle('context-hidden', hide);
        savePrefs({ collapsed: hide });
      },
    },
    icon('chevron'),
  );

  // Arrow keys move between the entries of the rail, or of the module menu (Home and End too).
  const arrows = (/** @type {KeyboardEvent} */ e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const box = /** @type {HTMLElement} */ (e.currentTarget);
    const links = /** @type {HTMLElement[]} */ ([...box.querySelectorAll('a[href]')]).filter((a) => a.offsetParent);
    const at = links.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (at < 0) return;
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? links.length - 1
          : Math.min(links.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)));
    e.preventDefault();
    links[next]?.focus();
  };
  rail.addEventListener('keydown', arrows);
  context.addEventListener('keydown', arrows);

  const nav = h(
    'div',
    { class: 'sidebar', id: 'sidebar' },
    h('div', { class: 'rail-col' }, rail, h('div', { class: 'rail-foot' }, railToggle)),
    context,
  );

  // ---------------------------------------------------------------- header: context switchers
  const project = h(
    'div',
    { class: 'hdr-project', title: 'This BautaBase project' },
    h('strong', { 'data-project-name': '' }, location.host),
  );
  // The other projects on this server, to switch to (their Studio, where you sign in there).
  if (canSee('project:read'))
    void P.projects()
      .then((m) => m.loadProjectSwitcher(project))
      .catch(() => {});
  const env = h(
    'span',
    { class: 'env-chip', 'data-project-meta': '', title: 'Environment' },
    h('span', { class: 'env-dot' }),
    '…',
  );
  // The organisation, when this project belongs to one the key can read (never a made-up name).
  const org = h('a', { class: 'hdr-org', href: '#/organisation', hidden: true });
  if (canSee('project:read'))
    void api
      .get('/admin/v1/org/projects')
      .then((/** @type {{ issuer?: string }} */ r) => {
        if (!r?.issuer) return;
        org.textContent = new URL(r.issuer).host;
        org.title = 'Organisation';
        org.hidden = false;
      })
      .catch(() => {});

  // The branch switcher: the SQL editor, the table editor and the Database pages work on the
  // chosen branch's database; everything else stays on main.
  const branchSelect = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        'aria-label': 'Branch',
        onchange: () => {
          api.setBranch(branchSelect.value);
          toast(api.branch ? `Working on branch ${api.branch}` : 'Back on main');
        },
      },
      h('option', { value: 'main' }, 'main'),
    )
  );
  const branchBox = canSee('project:read')
    ? h(
        'div',
        { class: 'hdr-branch', title: 'The database the SQL editor, Table editor and Database pages work on' },
        icon('branch'),
        branchSelect,
      )
    : null;
  const loadBranches = () =>
    api
      .get('/admin/v1/branches')
      .then((/** @type {{ name: string; merged_at: string | null }[]} */ list) => {
        const names = list.filter((b) => !b.merged_at).map((b) => b.name);
        if (api.branch && !list.some((b) => b.name === api.branch)) {
          api.setBranch(null);
          return;
        }
        if (api.branch && !names.includes(api.branch)) names.unshift(api.branch);
        replace(branchSelect, [
          h('option', { value: 'main' }, 'main'),
          ...names.map((n) => h('option', { value: n }, n)),
        ]);
        branchSelect.value = api.branch ?? 'main';
      })
      .catch(() => {});

  // ---------------------------------------------------------------- header: status and notifications
  const status = h(
    'span',
    { class: 'conn', role: 'status', 'aria-live': 'polite', title: 'Connection to the server' },
    h('span', { class: 'conn-dot' }),
    h('span', { class: 'conn-text' }, 'Connecting'),
  );
  /** @param {'up' | 'slow' | 'down'} s @param {string} text */
  const setStatus = (s, text) => {
    status.dataset.state = s;
    /** @type {HTMLElement} */ (status.querySelector('.conn-text')).textContent = text;
  };
  const ping = async () => {
    if (document.hidden) return;
    const t0 = performance.now();
    try {
      const r = await fetch('/health', { cache: 'no-store' });
      // Read the body: the request is not finished until it is, and it says what the server reports.
      const body = await r.json().catch(() => null);
      const ms = Math.round(performance.now() - t0);
      if (!r.ok || body?.status !== 'ok') setStatus('down', `Server answered ${r.status}`);
      else if (ms > 1500) setStatus('slow', `Slow (${ms} ms)`);
      else setStatus('up', 'Connected');
    } catch {
      setStatus('down', 'No connection');
    }
  };
  void ping();
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = setInterval(() => void ping(), 30_000);

  // A licence that is missing, expiring or lapsed shows in the header, so activating one is one click
  // away; an active licence shows nothing here (Platform → Licence has the details).
  const licenceChip = h('a', { class: 'licence-chip', href: '#/licence', hidden: true });
  api
    .get('/admin/v1/licence')
    .then((/** @type {{ state: string }} */ r) => {
      const text = {
        unlicensed: 'No licence',
        not_yet_valid: 'Licence not yet valid',
        expiring: 'Licence expiring',
        grace: 'Licence in grace period',
        expired: 'Licence expired',
      }[r.state];
      if (!text) return;
      licenceChip.dataset.state = r.state;
      replace(licenceChip, icon('certificate'), text, canSee('licence:manage') ? h('strong', null, 'Activate') : null);
      licenceChip.hidden = false;
    })
    .catch(() => {});

  const bellCount = h('span', { class: 'bell-count', hidden: true });
  const bellPanel = h('div', { class: 'menu bell-panel', role: 'dialog', 'aria-label': 'Notifications', hidden: true });
  const bell = canSee('security:read')
    ? h(
        'button',
        {
          type: 'button',
          class: 'ghost icon-only bell-btn',
          title: 'Notifications',
          'aria-label': 'Notifications',
          'aria-haspopup': 'dialog',
          'aria-expanded': 'false',
          onclick: () => setBell(bellPanel.hidden),
        },
        icon('bell'),
        bellCount,
      )
    : null;
  const SEV = { critical: 0, high: 1, medium: 2, low: 3 };
  // Open issues (advisor findings, firing alerts, Sentinel audits and incidents): nothing stored here.
  const loadBell = () =>
    api
      .get('/admin/v1/issues')
      .then((/** @type {any[]} */ list) => {
        const open = list.filter((i) => !i.resolved_at).sort((a, b) => (SEV[a.severity] ?? 9) - (SEV[b.severity] ?? 9));
        const urgent = open.filter((i) => i.severity === 'critical' || i.severity === 'high').length;
        bellCount.hidden = !urgent;
        bellCount.textContent = String(urgent);
        bell?.setAttribute('aria-label', urgent ? `Notifications: ${urgent} need attention` : 'Notifications');
        replace(bellPanel, [
          h('div', { class: 'menu-note' }, open.length ? `${open.length} open issues` : 'Nothing needs attention.'),
          ...open
            .slice(0, 8)
            .map((i) =>
              h(
                'a',
                { href: i.link || `#/issues/${encodeURIComponent(i.id)}`, class: 'bell-item' },
                h(
                  'span',
                  { class: ['badge', i.severity === 'critical' || i.severity === 'high' ? 'bad' : 'warn'] },
                  i.severity,
                ),
                h('span', null, i.title),
              ),
            ),
          h('div', { class: 'menu-sep' }),
          h('a', { href: '#/issues' }, 'All issues'),
        ]);
      })
      .catch(() => {});
  /** @param {boolean} open */
  function setBell(open) {
    bellPanel.hidden = !open;
    bell?.setAttribute('aria-expanded', String(open));
    if (open) {
      void loadBell();
      /** @type {HTMLElement | null} */ (bellPanel.querySelector('a'))?.focus();
    }
  }
  bellPanel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      setBell(false);
      bell?.focus();
    }
  });
  bellPanel.addEventListener('click', (e) => {
    if (/** @type {HTMLElement} */ (e.target).closest('a')) setBell(false);
  });
  if (bell) {
    void loadBell();
    if (bellTimer) clearInterval(bellTimer);
    bellTimer = setInterval(() => !document.hidden && void loadBell(), 60_000);
  }

  // ---------------------------------------------------------------- header: account
  const menu = h(
    'div',
    { class: 'menu account-menu', role: 'menu', hidden: true },
    who.note
      ? h(
          'div',
          { class: 'menu-note' },
          who.note,
          ' ',
          canSee('access:manage') ? h('a', { href: '#/access' }, 'Manage access') : null,
        )
      : null,
    api.me?.kind === 'member'
      ? h('a', { href: '#/account', role: 'menuitem', 'data-nav': 'account' }, icon('user'), 'Your account')
      : null,
    h(
      'button',
      { type: 'button', role: 'menuitem', onclick: () => toggleTheme() },
      icon('moon'),
      'Switch light / dark',
    ),
    h('div', { class: 'menu-sep' }),
    h('button', { type: 'button', role: 'menuitem', class: 'signout', onclick: signOut }, icon('logout'), 'Sign out'),
  );
  const account = h(
    'button',
    {
      type: 'button',
      class: 'account-btn',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      title: api.me?.permissions?.join(', '),
      onclick: () => setMenu(menu.hidden),
    },
    h('span', { class: ['avatar', who.service && 'service'], 'aria-hidden': 'true' }, who.initials),
    h('span', { class: 'account-text' }, h('strong', null, who.name), h('span', null, who.detail)),
  );
  /** @param {boolean} open */
  function setMenu(open) {
    menu.hidden = !open;
    account.setAttribute('aria-expanded', String(open));
    if (open) /** @type {HTMLElement | null} */ (menu.querySelector('a,button'))?.focus();
  }
  if (onDocClick) document.removeEventListener('click', onDocClick);
  onDocClick = (/** @type {MouseEvent} */ e) => {
    const t = /** @type {Node} */ (e.target);
    if (!menu.hidden && !menu.contains(t) && !account.contains(t)) setMenu(false);
    if (!bellPanel.hidden && !bellPanel.contains(t) && !bell?.contains(t)) setBell(false);
  };
  document.addEventListener('click', onDocClick);
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      setMenu(false);
      account.focus();
    }
  });

  const layout = h('div', {
    class: ['layout', p.collapsed && 'context-hidden', p.railExpanded !== false && 'rail-wide'],
  });
  const crumbs = h('nav', { class: 'crumbs-bar', 'aria-label': 'Breadcrumb', id: 'crumbs' });
  // The drawer on narrow screens: out of the tab order (inert) while closed; opening it moves focus
  // into it, and Escape, the backdrop or choosing a page closes it.
  const narrow = window.matchMedia('(max-width: 860px)');
  const menuBtn = h(
    'button',
    {
      type: 'button',
      class: 'ghost icon-only menu-btn',
      'aria-label': 'Open navigation',
      'aria-controls': 'sidebar',
      'aria-expanded': 'false',
      onclick: () => setNav(true),
    },
    icon('menu'),
  );
  const syncNav = () => {
    const open = layout.classList.contains('nav-open');
    nav.inert = narrow.matches && !open;
    menuBtn.setAttribute('aria-expanded', String(narrow.matches && open));
  };
  /** @param {boolean} open @param {boolean} [refocus] */
  const setNav = (open, refocus = false) => {
    layout.classList.toggle('nav-open', open);
    syncNav();
    if (open) /** @type {HTMLElement | null} */ (nav.querySelector('a, button'))?.focus();
    else if (refocus) menuBtn.focus();
  };
  narrow.addEventListener('change', syncNav);
  layout.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && layout.classList.contains('nav-open') && narrow.matches) setNav(false, true);
  });
  const header = h(
    'header',
    { class: 'app-header topbar' },
    menuBtn,
    h(
      'a',
      { class: 'brand brand-link', href: '#/overview', 'aria-label': 'BautaBase Studio: Overview' },
      h('span', { class: 'logo' }, icon('shield')),
      h('span', { class: 'brand-name' }, 'BautaBase'),
    ),
    h(
      'div',
      { class: 'hdr-context' },
      org,
      h('span', { class: 'hdr-sep', 'aria-hidden': 'true' }, '/'),
      project,
      env,
      branchBox,
    ),
    h(
      'button',
      { type: 'button', class: 'secondary search-btn', onclick: () => openPalette(), 'aria-label': 'Search Studio' },
      icon('search'),
      h('span', { class: 'search-label' }, 'Search tables, pages, actions'),
      shortcutLabel('palette') === 'Off' ? null : h('kbd', null, shortcutLabel('palette')),
    ),
    licenceChip,
    status,
    bell ? h('div', { class: 'hdr-pop' }, bell, bellPanel) : null,
    h(
      'a',
      {
        class: 'button ghost icon-only docs-link',
        href: 'https://github.com/ICOFCUCAM/Bauta/tree/main/docs',
        target: '_blank',
        rel: 'noopener noreferrer',
        title: 'Documentation',
        'aria-label': 'Documentation',
      },
      icon('help'),
    ),
    h(
      'button',
      {
        type: 'button',
        class: 'ghost icon-only theme-btn',
        title: 'Switch light / dark',
        'aria-label': 'Switch light / dark',
        onclick: () => toggleTheme(),
      },
      icon('moon'),
    ),
    h('div', { class: 'hdr-pop' }, account, menu),
  );
  layout.addEventListener('click', (e) => {
    if (e.target === layout) setNav(false, true);
  });
  nav.addEventListener('click', (e) => {
    if (/** @type {HTMLElement} */ (e.target).closest('a')) setNav(false);
  });
  const mainCol = h('div', { class: 'main-col' }, h('div', { class: 'subbar' }, crumbs, contextToggle), content);
  append(layout, [header, nav, mainCol]);
  syncNav();
  replace(root, layout);
  shownModule = undefined;

  // The server's environment and version, for the header (best effort).
  const loadProject = () =>
    api
      .get('/admin/v1/overview')
      .then((o) => {
        overview = o;
        overviewAt = Date.now();
        const facts = document.querySelector('[data-facts]');
        if (facts) replace(facts, moduleFacts(facts.getAttribute('data-facts') ?? ''));
        replace(env, h('span', { class: ['env-dot', o.env] }), o.env);
        env.title = `Environment ${o.env} · BautaBase v${o.version}`;
        if (canSee('project:read')) void loadEnvironments(env, o.env).catch(() => {});
        // Maintenance mode: a strip above every page, so nobody forgets the project is paused.
        mainCol.querySelector('[data-part="paused"]')?.remove();
        if (o.paused)
          mainCol.prepend(
            h(
              'div',
              { class: 'callout warn app-strip', 'data-part': 'paused' },
              'This project is paused: apps get 503 from the API, Auth, Storage, Realtime and Functions. ',
              h('a', { href: '#/settings/~general' }, 'Resume it in Settings → General'),
            ),
          );
        // Settings → General → Project name, when set.
        const name = project.querySelector('[data-project-name]');
        if (!name) return;
        projectName = o.project_name || null;
        name.textContent = projectName ?? location.host;
        if (projectName) name.setAttribute('title', location.host);
        else name.removeAttribute('title');
        document.title = document.title.replace(/· .*$/, `· ${projectName ?? 'BautaBase Studio'}`);
      })
      .catch(() => {});
  // On a branch: a strip above every page saying which pages follow it.
  const showBranch = () => {
    mainCol.querySelector('[data-part="branch"]')?.remove();
    if (!api.branch) return;
    mainCol.prepend(
      h(
        'div',
        { class: 'callout info app-strip', 'data-part': 'branch' },
        h('strong', null, `Branch ${api.branch}: `),
        'the SQL editor, Table editor and Database pages work on this branch (the few Database tabs that stay on main say so). Auth, Storage, Functions and settings stay on main. ',
        h('a', { href: `#/branches/${encodeURIComponent(api.branch)}` }, 'Review and merge'),
        h('button', { type: 'button', class: 'secondary small', onclick: () => api.setBranch(null) }, 'Back to main'),
      ),
    );
  };
  showBranch();
  if (onBranchChanged) document.removeEventListener('bauta:branch-changed', onBranchChanged);
  onBranchChanged = () => {
    showBranch();
    const facts = document.querySelector('[data-facts]');
    if (facts) replace(facts, moduleFacts(facts.getAttribute('data-facts') ?? ''));
    branchSelect.value = api.branch ?? 'main';
    if (branchBox) void loadBranches();
    route();
  };
  document.addEventListener('bauta:branch-changed', onBranchChanged);
  if (branchBox) void loadBranches();
  if (canSee('project:read')) {
    reloadOverview = loadProject;
    loadProject();
    // A saved project name shows in the sidebar and the browser tab without a reload.
    if (onSettingsSaved) document.removeEventListener('bauta:settings-saved', onSettingsSaved);
    onSettingsSaved = loadProject;
    document.addEventListener('bauta:settings-saved', onSettingsSaved);
  }
  route();
}

/** Settings → General → Project name, for the browser tab (null: not set). @type {string | null} */
let projectName = null;
/** Reloads the project block after a settings save (one listener per signed-in shell). @type {(() => void) | null} */
let onSettingsSaved = null;
/** Redraws the page after the branch switcher changes (one listener per signed-in shell). @type {(() => void) | null} */
let onBranchChanged = null;

/** The module whose sidebar is drawn (undefined: none yet), so moving inside a module keeps it as it is. @type {string | null | undefined} */
let shownModule;
/** Header timers and the document click handler, one set per signed-in shell. */
/** @type {ReturnType<typeof setInterval> | null} */
let pingTimer = null;
/** @type {ReturnType<typeof setInterval> | null} */
let bellTimer = null;
/** @type {((e: MouseEvent) => void) | null} */
let onDocClick = null;

/** The last /admin/v1/overview answer, for the module headers. @type {any} */
let overview = null;
let overviewAt = 0;
/** Fetch the overview again (set by the shell). @type {(() => void) | null} */
let reloadOverview = null;

/**
 * What a module manages, in a line or two under its name: real figures from the overview (never
 * placeholders). Modules without such figures show none. On a branch, the database figures are
 * main's, so the Database line says which branch the editors work on instead.
 * @param {string} id @returns {(string | HTMLElement)[]}
 */
function moduleFacts(id) {
  const o = overview;
  if (!o) return [];
  /** @param {string} t @param {string} [tone] */
  const fact = (t, tone) => h('span', { class: ['fact', tone] }, t);
  const n = (/** @type {number} */ v, /** @type {string} */ one, /** @type {string} */ many) =>
    `${v.toLocaleString()} ${v === 1 ? one : many}`;
  switch (id) {
    case 'tables':
    case 'database':
    case 'sql':
      if (api.branch) return [fact(`Branch ${api.branch}`, 'info')];
      return [
        fact(`PostgreSQL ${String(o.database?.version ?? '').split(' ')[0]}`),
        fact(bytes(Number(o.database?.size ?? 0))),
        fact(n(o.counts?.tables ?? 0, 'table', 'tables')),
      ];
    case 'auth':
      return [
        fact(n(o.counts?.users ?? 0, 'user', 'users')),
        fact(`${(o.counts?.users_7d ?? 0).toLocaleString()} new this week`),
        fact(n(o.counts?.sessions ?? 0, 'active session', 'active sessions')),
      ];
    case 'storage':
      return [
        fact(n(o.counts?.buckets ?? 0, 'bucket', 'buckets')),
        fact(n(o.counts?.objects ?? 0, 'object', 'objects')),
        fact(bytes(Number(o.counts?.storage_bytes ?? 0))),
      ];
    case 'webhooks':
      return [
        fact(n(o.webhooks?.hooks ?? 0, 'webhook', 'webhooks')),
        o.webhooks?.dead_deliveries
          ? fact(n(o.webhooks.dead_deliveries, 'failed delivery', 'failed deliveries'), 'bad')
          : fact('No failed deliveries'),
      ];
    case 'security': {
      if (!o.security) return [];
      const f = o.security.findings ?? {};
      const urgent = (f.critical ?? 0) + (f.high ?? 0);
      return [
        urgent
          ? fact(n(urgent, 'critical or high finding', 'critical or high findings'), 'bad')
          : fact('No critical findings'),
        fact(n(o.security?.active_blocks ?? 0, 'blocked address', 'blocked addresses')),
      ];
    }
    case 'backups':
      return [
        o.backups?.schedule ? fact(`Schedule ${o.backups.schedule}`) : fact('Scheduled backups are off', 'warn'),
        o.backups?.last_success_at ? fact(`Last ${when(o.backups.last_success_at)}`) : fact('No backup yet'),
      ];
    default:
      return [];
  }
}

/** Modules with at most this many pages show them as tabs (no second column). */
const TAB_MAX = 6;
/** Sidebar groups with more entries than this can be folded away. */
const FOLD_MIN = 5;

/**
 * Draw the contextual sidebar for a module: its name, then its sections, each collapsible.
 * Redrawn only when the module changes; inside a module only the active entry moves.
 * @param {import('./nav.js').NavModule | null} mod
 */
function renderContext(mod) {
  const el = document.getElementById('context');
  const layout = el?.closest('.layout');
  if (!el || !layout) return;
  const v = mod ? visible(mod, canSeeNav) : null;
  const sections = v?.sections ?? [];
  const items = sections.flatMap((s) => s.items);
  // A module with a handful of pages shows them as tabs above the page, not as a second column.
  const tabs = !!mod && items.length > 0 && items.length <= TAB_MAX;
  layout.classList.toggle('no-context', !sections.length);
  layout.classList.toggle('context-tabs', tabs);
  const home = tabs ? document.getElementById('content') : document.querySelector('.sidebar .rail-col');
  if (tabs && home && el.nextElementSibling !== home) home.before(el);
  else if (!tabs && home && el.previousElementSibling !== home) home.after(el);
  if (!mod || !sections.length) {
    replace(el, []);
    el.setAttribute('aria-label', 'Module sections');
    return;
  }
  el.setAttribute('aria-label', `${mod.label} sections`);
  if (tabs) {
    replace(el, [
      h(
        'div',
        { class: 'module-tabs' },
        h('span', { class: 'context-icon' }, icon(mod.icon)),
        h(
          'ul',
          null,
          items.map((it) =>
            h(
              'li',
              null,
              h('a', { class: 'ctx-link', href: it.href, ...(it.nav ? { 'data-nav': it.nav } : {}) }, it.label),
            ),
          ),
        ),
        h('div', { class: 'context-facts', 'data-facts': mod.id }, moduleFacts(mod.id)),
      ),
    ]);
    return;
  }
  const closed = new Set(prefs().closedGroups ?? []);
  // The area (Build, Platform…) is in the breadcrumb and the rail's group label: not repeated here.
  replace(el, [
    h(
      'div',
      { class: 'context-head' },
      h('span', { class: 'context-icon' }, icon(mod.icon)),
      h('div', { class: 'context-title' }, h('h2', null, mod.label)),
      mod.description ? h('p', { class: 'context-desc' }, mod.description) : null,
      h('div', { class: 'context-facts', 'data-facts': mod.id }, moduleFacts(mod.id)),
    ),
    h(
      'div',
      { class: 'context-scroll' },
      sections.map((s) => {
        const key = `${mod.id}:${s.label}`;
        const box = h('div', { class: ['side-group', closed.has(key) && 'collapsed'] });
        const toggle = h(
          'button',
          {
            type: 'button',
            'aria-expanded': String(!closed.has(key)),
            onclick: () => {
              const now = box.classList.toggle('collapsed');
              toggle.setAttribute('aria-expanded', String(!now));
              const set = new Set(prefs().closedGroups ?? []);
              if (now) set.add(key);
              else set.delete(key);
              savePrefs({ closedGroups: [...set] });
            },
          },
          s.label,
          icon('chevron'),
        );
        // Short groups don't fold: their label is a plain heading, without an arrow.
        const labelled = sections.length > 1 || s.label !== mod.label;
        append(box, [
          labelled ? (s.items.length > FOLD_MIN ? toggle : h('h3', { class: 'side-label' }, s.label)) : null,
          h(
            'ul',
            null,
            s.items.map((it) =>
              h(
                'li',
                null,
                h('a', { class: 'ctx-link', href: it.href, ...(it.nav ? { 'data-nav': it.nav } : {}) }, it.label),
              ),
            ),
          ),
        ]);
        return box;
      }),
    ),
  ]);
}

/**
 * A page's own tab bar repeats its module's sidebar once every tab is in the sidebar too. Mark
 * such a bar `.covered` (the styles hide it while the sidebar shows); a bar with even one tab
 * the sidebar lacks stays, so no section is ever out of reach.
 */
function foldTabs() {
  const ctx = document.getElementById('context');
  const content = document.getElementById('content');
  if (!ctx || !content) return;
  const path = (/** @type {string} */ href) => href.replace(/\?.*$/, '');
  const inSidebar = new Set([...ctx.querySelectorAll('a.ctx-link')].map((a) => path(a.getAttribute('href') ?? '')));
  const here = moduleFor(location.hash)?.id;
  // A tab is in reach if the sidebar has it, or it belongs to another module (on the rail): a page
  // a module borrows (Authentication's Auth report) keeps its old home's tabs, which lead elsewhere.
  const reachable = (/** @type {string} */ href) => inSidebar.has(path(href)) || moduleFor(href)?.id !== here;
  for (const bar of content.querySelectorAll('nav.tabs')) {
    const links = [...bar.querySelectorAll('a[href^="#/"]')];
    // The first tab is usually the page's own address too (#/advisors is #/advisors/~security).
    const first = path(links[0]?.getAttribute('href') ?? '').replace(/\/~[^/]*$/, '');
    const covered =
      links.length > 0 &&
      links.every((a, i) => reachable(a.getAttribute('href') ?? '') || (i === 0 && inSidebar.has(first)));
    bar.classList.toggle('covered', covered);
  }
}

/** Mark the active module in the rail and the active entry in its sidebar. @param {string} routeNav */
function markActive(routeNav) {
  const mod = moduleFor(location.hash);
  if ((mod?.id ?? null) !== shownModule) {
    renderContext(mod);
    // The new workspace's menu slides in once (the styles skip it with reduced motion).
    const ctxEl = document.getElementById('context');
    if (ctxEl && shownModule !== null) {
      ctxEl.classList.remove('entering');
      void ctxEl.offsetWidth;
      ctxEl.classList.add('entering');
    }
    shownModule = mod?.id ?? null;
    // Figures in the module header are at most 15 seconds old when you open a module.
    if (overview && Date.now() - overviewAt > 15_000) reloadOverview?.();
  }
  const item = mod ? itemFor(mod, location.hash) : null;
  for (const a of document.querySelectorAll('.rail-link')) {
    const on = a.getAttribute('data-module') === mod?.id;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'true');
    else a.removeAttribute('aria-current');
  }
  for (const a of document.querySelectorAll('#context .ctx-link')) {
    const on = !!item && a.getAttribute('href') === item.href;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  for (const a of document.querySelectorAll('.account-menu [data-nav]'))
    a.classList.toggle('active', routeNav === 'account');
  return { mod, item };
}

/**
 * The breadcrumb says where you are: area › module, then the object you opened (a user, a
 * bucket) if any. The project is in the header and the page is marked in the module's menu, so
 * neither is repeated here.
 * @param {RegExpExecArray | null} m @param {string} routeNav
 * @param {import('./nav.js').NavModule | null} mod @param {import('./nav.js').NavItem | null} item
 */
function renderCrumbs(m, routeNav, mod, item) {
  const el = document.getElementById('crumbs');
  if (!el) return;
  const label = mod?.label ?? navLabel(routeNav);
  const page = item && item.label !== label ? item.label : null;
  const raw = m?.[1] ? decodeURIComponent(m[1]) : '';
  // A ~tab is the page itself (already marked in the menu); anything else is an object.
  // Some routes capture the tab without its ~ (database/~indexes gives "indexes"): that is the page too.
  const tabOfItem = !!item && !!raw && item.href.split('?')[0].endsWith(`/~${raw}`);
  const object = raw && !raw.startsWith('~') && !tabOfItem ? raw : '';
  const area = mod ? areaOf(mod) : null;
  const parts = [];
  if (area) parts.push(h('span', null, area.label));
  if (object && mod) parts.push(h('a', { href: visible(mod, canSeeNav)?.href ?? mod.href }, label));
  else parts.push(h('span', { 'aria-current': 'page' }, label));
  if (object) parts.push(h('span', { 'aria-current': 'page' }, object));
  replace(
    el,
    parts.flatMap((p, i) => (i ? [h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'), p] : [p])),
  );
  // The browser tab still names the page, so tabs and history stay telling apart.
  document.title = `${object || page || label} · ${projectName ?? 'BautaBase Studio'}`;
}

async function route() {
  const content = document.getElementById('content');
  if (!content) return;
  // Pages read their own ?query from the hash; routes match the path part only.
  const path = location.hash.replace(/^#\/?/, '').split('?')[0] || 'overview';
  const match = ROUTES.map((r) => ({ r, m: r.pattern.exec(path) })).find((x) => x.m);
  const { mod, item } = markActive(match?.r.nav ?? '');
  renderCrumbs(match?.m ?? null, match?.r.nav ?? '', mod, item);
  // Wide workspaces (the table editor) manage their own padding.
  content.classList.toggle('flush', match?.r.nav === 'tables');
  // Sentinel has its own dark workspace.
  content.classList.toggle('sentinel', match?.r.nav === 'security');
  renderActingBanner();
  if (!match) {
    replace(content, h('div', { class: 'empty' }, 'Page not found.'));
    unmountDetached();
    return;
  }
  const seq = ++renderSeq;
  replace(content, pageSkeleton());
  // The page just replaced may be an engine page: end its effects and subscriptions.
  unmountDetached();
  try {
    const page = await match.r.render((match.m ?? []).slice(1).map((p) => decodeURIComponent(p ?? '')));
    if (seq === renderSeq) {
      replace(content, page);
      scrollToSection(content);
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      api.clear();
      loginScreen('Your session ended or the token was revoked. Sign in again.');
      return;
    }
    // Sentinel without a licence (self-hosted): the server refuses its workspace; say why and how.
    if (e instanceof ApiError && e.code === 'sentinel_unlicensed' && seq === renderSeq) {
      content.classList.remove('sentinel');
      replace(content, sentinelUnlicensed(e.message));
      return;
    }
    if (e instanceof ApiError && e.status === 403 && seq === renderSeq) {
      replace(
        content,
        h(
          'div',
          { class: 'card error-card' },
          h('h2', null, 'Not allowed'),
          h('p', null, e.message),
          h('p', { class: 'fine' }, 'Ask an administrator for a token with this permission.'),
        ),
      );
      return;
    }
    if (seq === renderSeq) {
      replace(
        content,
        h(
          'div',
          { class: 'card error-card' },
          h('h2', null, 'Something went wrong'),
          h('p', null, /** @type {Error} */ (e).message),
          e instanceof ApiError && e.requestId ? h('p', { class: 'fine' }, `Request id: ${e.requestId}`) : null,
        ),
      );
    }
  }
}

/**
 * Shown in place of a Sentinel page on a self-hosted installation without an active licence. The
 * server refused the data; this only explains it. BautaBase's built-in protections are listed so that
 * nobody concludes the backend is unprotected.
 * @param {string} message
 */
function sentinelUnlicensed(message) {
  const builtIn = [
    'Rate limits per address and on sign-in',
    'Account lockout after repeated failed sign-ins',
    'Limits per API key and per signed-in user',
    'Row level security and API key checks',
    'Upload size and type limits',
    'Outbound request guard (SSRF) for webhooks and functions',
    'The audit log',
  ];
  return h(
    'div',
    { class: 'licence-gate' },
    pageHeader('Sentinel', [], 'Threat detection and response for this installation.'),
    h(
      'div',
      { class: 'card licence-gate-card' },
      h(
        'div',
        { class: 'row-between' },
        h('h2', null, 'Sentinel needs a licence'),
        h('span', { class: 'badge warn' }, 'Off'),
      ),
      h('p', null, message),
      h(
        'p',
        { class: 'muted' },
        'With a licence, Sentinel adds signature rules against known attacks, detection of scanning and token guessing, automatic and manual IP blocks, upload inspection and virus scanning, the security posture audit, incidents, and this workspace.',
      ),
      h(
        'div',
        { class: 'actions' },
        canSee('licence:manage')
          ? h('button', { class: 'primary', onclick: () => (location.hash = '#/licence') }, 'Activate a licence')
          : h('p', { class: 'fine' }, 'Ask an administrator who manages the licence to activate one.'),
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Still protecting this installation'),
      h('p', { class: 'muted' }, 'These are part of BautaBase and never depend on a licence:'),
      h('ul', { class: 'check-list' }, ...builtIn.map((t) => h('li', null, icon('check'), h('span', null, t)))),
    ),
  );
}

/** While a page loads: its shape (a header, a row of figures, two cards), not a line of text. */
function pageSkeleton() {
  const bar = (/** @type {string} */ w, /** @type {string} */ hgt = '12px') =>
    h('span', { class: 'sk', style: { width: w, height: hgt } });
  return h(
    'div',
    { class: 'loading skeleton', 'aria-busy': 'true' },
    h('span', { class: 'sr-only' }, 'Loading…'),
    h('div', { class: 'sk-head', 'aria-hidden': 'true' }, bar('220px', '22px'), bar('360px')),
    h(
      'div',
      { class: 'sk-tiles', 'aria-hidden': 'true' },
      [1, 2, 3, 4].map(() => h('div', { class: 'sk-tile' }, bar('40%', '20px'), bar('70%'))),
    ),
    h(
      'div',
      { class: 'sk-cards', 'aria-hidden': 'true' },
      [1, 2].map(() => h('div', { class: 'sk-card' }, bar('30%', '14px'), bar('90%'), bar('80%'), bar('60%'))),
    ),
  );
}

/**
 * A menu entry can open a part of a page (`?section=secrets`): the card whose heading names it.
 * @param {HTMLElement} content
 */
function scrollToSection(content) {
  const want = new URLSearchParams(location.hash.split('?')[1] ?? '').get('section');
  if (!want) return;
  const heading = [...content.querySelectorAll('h2, h3')].find(
    (el) => el.textContent?.trim().toLowerCase() === want.toLowerCase(),
  );
  const box = heading?.closest('.card, section') ?? heading;
  box?.scrollIntoView({ block: 'start' });
  box?.classList.add('flash');
  setTimeout(() => box?.classList.remove('flash'), 1200);
}

/** Set up (or replace) two-factor authentication, then return to Studio. */
export function setUpMfa() {
  return mfaSetupScreen(root, signedIn, false);
}

/** Re-render the current page (after a change). */
export function refresh() {
  return route();
}

/** Report an API error to the user. @param {unknown} e */
export function reportError(e) {
  const err = /** @type {ApiError} */ (e);
  // A protected operation: offer to ask another member to approve exactly this (privileged access).
  if (err.code === 'approval_required' && err.operation && api.me?.member) {
    const op = err.operation;
    void formDialog(
      'Ask for approval',
      [
        {
          name: 'reason',
          label: 'Why',
          type: 'textarea',
          required: true,
          hint: 'The approver and the audit log read this (at least 10 characters).',
        },
      ],
      'Ask for approval',
      {
        intro: `${err.message} Another owner or admin approves it, and you then repeat the action within an hour.`,
        validate: (v) => (String(v.reason).trim().length < 10 ? 'Give a reason of at least 10 characters.' : undefined),
      },
    ).then(async (v) => {
      if (!v) return;
      try {
        await api.post('/admin/v1/privileged/requests', { kind: 'approval', ...op, reason: v.reason });
        toast('Asked. You can repeat the action once it is approved (Privileged access).');
      } catch (e2) {
        toast(/** @type {Error} */ (e2).message, 'error');
      }
    });
    return;
  }
  toast(err.message ?? String(e), 'error');
}

/** An invitation link (#/accept?token=…) opens the join screen, even in a tab already signed in. */
function openInvite() {
  // A password reset link, or the way back from single sign-on.
  const reset = /^#\/reset\?token=(stp_rst_[\w-]+)$/.exec(location.hash);
  if (reset) {
    api.clear();
    resetScreen(root, reset[1], signedIn);
    return true;
  }
  // Confirming a new email address (from the link sent to it).
  const emailChange = /^#\/email-change\?token=(stp_eml_[\w-]+)$/.exec(location.hash);
  if (emailChange) {
    api.clear();
    emailChangeScreen(root, emailChange[1], signedIn);
    return true;
  }
  const sso = /^#\/sso\?code=([\w-]+)$/.exec(location.hash);
  if (sso) {
    api.clear();
    void ssoReturn(root, sso[1], signedIn);
    return true;
  }
  const failed = /^#\/signin\?error=(.*)$/.exec(location.hash);
  if (failed) {
    window.history.replaceState(null, '', location.pathname);
    api.clear();
    loginScreen(decodeURIComponent(failed[1]));
    return true;
  }
  const invite = /^#\/accept\?token=(stp_inv_[\w-]+)$/.exec(location.hash);
  if (!invite) return false;
  api.clear();
  acceptScreen(root, invite[1], signedIn);
  return true;
}

installPalette();

window.addEventListener('hashchange', () => {
  if (openInvite()) return;
  if (api.key) route();
});

if (openInvite()) {
  // Joining: nothing else to load.
} else if (api.load()) {
  resume();
} else {
  loginScreen();
}

/**
 * Resume a stored session. Only a refused credential (401/403) signs out; a server that can't be
 * reached or answers with an error keeps the key and offers to retry, instead of erasing it.
 */
function resume() {
  signedIn().catch((/** @type {{ status?: number, message?: string }} */ e) => {
    if (e.status === 401 || e.status === 403) {
      api.clear();
      loginScreen();
      return;
    }
    replace(
      root,
      h(
        'main',
        { class: 'login' },
        h(
          'div',
          { class: 'card', role: 'alert' },
          h('h1', null, "Can't reach BautaBase"),
          h('p', { class: 'muted' }, e.message ?? 'The server did not answer.'),
          h(
            'div',
            { class: 'toolbar' },
            h('button', { onclick: resume }, 'Retry'),
            h(
              'button',
              {
                class: 'secondary',
                onclick: () => {
                  api.clear();
                  loginScreen();
                },
              },
              'Sign in again',
            ),
          ),
        ),
      ),
    );
  });
}

/** The "acting as a user" banner (design 12), shown above every page while an impersonation is active. */
function renderActingBanner() {
  document.getElementById('acting-banner')?.remove();
  const imp = api.acting();
  const col = document.querySelector('.main-col');
  if (!imp || !col) return;
  const mins = Math.max(0, Math.round((imp.expiresAt * 1000 - Date.now()) / 60000));
  const banner = h(
    'div',
    { id: 'acting-banner', class: 'acting-banner', role: 'status' },
    h('strong', null, `Acting as ${imp.email}`),
    h(
      'span',
      null,
      ` · ${imp.readOnly ? 'read-only' : 'changes are allowed and audited'} · ends in ${mins} min. Tables and files show what this user sees.`,
    ),
    h(
      'button',
      {
        class: 'small',
        onclick: async () => {
          try {
            await api.post(`/auth/v1/admin/impersonations/${imp.id}/end`);
          } catch {
            /* already ended or expired */
          }
          api.setImpersonation(null);
          toast(`Stopped acting as ${imp.email}`);
          void route();
        },
      },
      'Stop',
    ),
  );
  col.prepend(banner);
}

/**
 * The environment selector (M4.6): when the owner has labelled linked projects with the
 * environment they serve, the chip becomes a list of them. Choosing one opens that project's
 * Studio, where you sign in there; nothing is shared between them. Branches keep their own switcher.
 * @param {HTMLElement} chip @param {string} current
 */
async function loadEnvironments(chip, current) {
  const r = await api.get('/admin/v1/environments');
  const others = (r.environments ?? []).filter((/** @type {any} */ e) => e.kind === 'project' && !e.current);
  if (!others.length) return;
  const select = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        class: 'env-select',
        'aria-label': 'Environment',
        onchange: () => {
          const to = others.find((/** @type {any} */ e) => e.url === select.value);
          if (to) location.href = new URL('/studio/', to.url).href;
        },
      },
      h('option', { value: '', selected: true }, current),
      others.map((/** @type {any} */ e) => h('option', { value: e.url }, `${e.name} · ${e.project}`)),
    )
  );
  replace(chip, h('span', { class: ['env-dot', current] }), select);
  chip.classList.add('has-select');
}
