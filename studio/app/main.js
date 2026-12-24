// @ts-check
import { api, ApiError } from './api.js';
import { append, formDialog, h, icon, replace, toast } from './dom.js';
import { openPalette, installPalette } from './cmdk.js';
import { setShortcutChoices, shortcutLabel } from './shortcuts.js';
import { overviewPage } from './pages/overview.js';
import { capacityPage, topologyPage } from './pages/command.js';
import { privilegedPage } from './pages/privileged.js';
import { baselinesPage } from './pages/baselines.js';
import { organisationPage, orgSigninPage } from './pages/organisation.js';
import { workflowPage, workflowsPage } from './pages/workflows.js';
import { tablesPage } from './pages/tables.js';
import { SQL_STORAGE_KEYS, sqlPage } from './pages/sql.js';
import { authPage, userPage } from './pages/auth.js';
import { authAdminPage } from './pages/auth-security.js';
import { riskPage } from './pages/auth-risk.js';
import { storagePage, bucketPage } from './pages/storage.js';
import { storageAdminPage } from './pages/storage-admin.js';
import { observabilityPage, usagePage } from './pages/observability.js';
import { cliPage, systemHealthPage } from './pages/system.js';
import { databasePage } from './pages/database.js';
import { connectPage } from './pages/connect.js';
import { assistantPage } from './pages/assistant.js';
import { webhooksPage, webhookPage } from './pages/webhooks.js';
import { realtimePage } from './pages/realtime.js';
import { realtimeInspectorPage } from './pages/realtime-inspector.js';
import { realtimePoliciesPage } from './pages/scoped-policies.js';
import { branchPage, branchesPage, mergeRequestsPage } from './pages/branches.js';
import { notebookPage, notebooksPage } from './pages/notebooks.js';
import { integrationsPage, pipelinePage, pipelinesPage, wrapperPage, wrappersPage } from './pages/integrations.js';
import { stripeSyncPage } from './pages/stripe-sync.js';
import { githubPage } from './pages/github.js';
import { securityOpsPage } from './pages/security-ops.js';
import { securityPage } from './pages/security.js';
import { logsPage } from './pages/logs.js';
import { apiPage } from './pages/api.js';
import { functionsPage, functionPage } from './pages/functions.js';
import { backupsPage } from './pages/backups.js';
import { licencePage } from './pages/licence.js';
import { compliancePage } from './pages/compliance.js';
import { decisionsPage, opalavaPage } from './pages/opalava.js';
import { accessPage } from './pages/access.js';
import { accountPage } from './pages/account.js';
import { cliLoginPage } from './pages/cli-login.js';
import { authSettingsPage, projectSettingsPage } from './pages/settings.js';
import { advisorsPage, issuePage, issuesPage } from './pages/advisors.js';
import {
  acceptScreen,
  emailChangeScreen,
  mfaSetupScreen,
  resetScreen,
  signInScreen,
  ssoReturn,
} from './pages/signin.js';
import { mcpConsentPage } from './pages/account.js';
import { loadProjectSwitcher, projectsPage } from './pages/projects.js';

/** @typedef {(params: string[]) => Promise<HTMLElement>} Page */

/** @type {{ pattern: RegExp; nav: string; render: Page }[]} */
const ROUTES = [
  { pattern: /^overview$/, nav: 'overview', render: overviewPage },
  { pattern: /^topology$/, nav: 'topology', render: topologyPage },
  { pattern: /^capacity$/, nav: 'capacity', render: capacityPage },
  { pattern: /^health$/, nav: 'health', render: systemHealthPage },
  { pattern: /^cli$/, nav: 'cli', render: cliPage },
  { pattern: /^usage$/, nav: 'usage', render: () => usagePage() },
  // Migrations: the Database page's tab, also reachable from Operations.
  { pattern: /^migrations$/, nav: 'migrations', render: () => databasePage(['migrations']) },
  { pattern: /^projects$/, nav: 'projects', render: projectsPage },
  { pattern: /^tables(?:\/([^/]+))?$/, nav: 'tables', render: tablesPage },
  { pattern: /^sql$/, nav: 'sql', render: sqlPage },
  { pattern: /^database$/, nav: 'database', render: databasePage },
  { pattern: /^database\/~([a-z-]+)$/, nav: 'database', render: databasePage },
  { pattern: /^auth$/, nav: 'auth', render: authPage },
  { pattern: /^auth\/~settings$/, nav: 'auth', render: authSettingsPage },
  {
    pattern: /^auth\/~(security|hooks|templates|oauth-apps|sso|audit|import|data)$/,
    nav: 'auth',
    render: authAdminPage,
  },
  { pattern: /^auth\/~risk(?:\/([0-9a-f-]{36}))?$/, nav: 'auth', render: riskPage },
  { pattern: /^auth\/([^/]+)$/, nav: 'auth', render: userPage },
  { pattern: /^storage$/, nav: 'storage', render: storagePage },
  { pattern: /^storage\/~([a-z0-9]+)$/, nav: 'storage', render: storageAdminPage },
  { pattern: /^storage\/([^/]+)$/, nav: 'storage', render: bucketPage },
  { pattern: /^webhooks$/, nav: 'webhooks', render: webhooksPage },
  { pattern: /^webhooks\/([^/]+)$/, nav: 'webhooks', render: webhookPage },
  { pattern: /^workflows$/, nav: 'workflows', render: workflowsPage },
  { pattern: /^workflows\/([a-z0-9_-]+)$/, nav: 'workflows', render: workflowPage },
  { pattern: /^functions$/, nav: 'functions', render: functionsPage },
  { pattern: /^functions\/([^/]+)$/, nav: 'functions', render: functionPage },
  { pattern: /^backups$/, nav: 'backups', render: backupsPage },
  { pattern: /^realtime$/, nav: 'realtime', render: realtimePage },
  { pattern: /^realtime\/inspector$/, nav: 'realtime', render: realtimeInspectorPage },
  { pattern: /^realtime\/policies$/, nav: 'realtime', render: realtimePoliciesPage },
  { pattern: /^integrations$/, nav: 'integrations', render: integrationsPage },
  { pattern: /^integrations\/wrappers$/, nav: 'integrations', render: wrappersPage },
  { pattern: /^integrations\/stripe-sync$/, nav: 'integrations', render: stripeSyncPage },
  { pattern: /^integrations\/github$/, nav: 'integrations', render: githubPage },
  { pattern: /^integrations\/wrappers\/([^/]+)$/, nav: 'integrations', render: wrapperPage },
  { pattern: /^branches$/, nav: 'branches', render: branchesPage },
  { pattern: /^branches\/merge-requests$/, nav: 'branches', render: mergeRequestsPage },
  { pattern: /^branches\/([^/?]+)$/, nav: 'branches', render: branchPage },
  { pattern: /^notebooks$/, nav: 'notebooks', render: notebooksPage },
  { pattern: /^notebooks\/([^/?]+)$/, nav: 'notebooks', render: notebookPage },
  { pattern: /^integrations\/pipelines$/, nav: 'integrations', render: pipelinesPage },
  { pattern: /^integrations\/pipelines\/new$/, nav: 'integrations', render: (p) => pipelinesPage(p, true) },
  { pattern: /^integrations\/pipelines\/([^/]+)$/, nav: 'integrations', render: pipelinePage },
  { pattern: /^security$/, nav: 'security', render: securityPage },
  { pattern: /^baselines$/, nav: 'baselines', render: baselinesPage },
  { pattern: /^security\/~(rules|incidents|history)(?:\/(\d+))?$/, nav: 'security', render: securityOpsPage },
  { pattern: /^logs$/, nav: 'logs', render: logsPage },
  { pattern: /^advisors$/, nav: 'advisors', render: advisorsPage },
  { pattern: /^advisors\/~([a-z]+)$/, nav: 'advisors', render: advisorsPage },
  { pattern: /^issues$/, nav: 'issues', render: issuesPage },
  { pattern: /^issues\/(.+)$/, nav: 'issues', render: issuePage },
  { pattern: /^observability$/, nav: 'observability', render: observabilityPage },
  { pattern: /^observability\/~([a-z]+)$/, nav: 'observability', render: observabilityPage },
  { pattern: /^api$/, nav: 'api', render: apiPage },
  { pattern: /^api\/~([a-z]+)$/, nav: 'api', render: apiPage },
  { pattern: /^api\/~(webhooks)\/([0-9a-f-]{36})$/, nav: 'api', render: apiPage },
  { pattern: /^mcp-consent$/, nav: 'account', render: mcpConsentPage },
  { pattern: /^cli-login$/, nav: 'account', render: cliLoginPage },
  { pattern: /^connect$/, nav: 'connect', render: connectPage },
  { pattern: /^assistant$/, nav: 'assistant', render: assistantPage },
  { pattern: /^assistant\/chat\/([0-9a-f-]{36})$/, nav: 'assistant', render: assistantPage },
  { pattern: /^access$/, nav: 'access', render: accessPage },
  { pattern: /^privileged$/, nav: 'privileged', render: privilegedPage },
  { pattern: /^organisation$/, nav: 'organisation', render: organisationPage },
  { pattern: /^org-signin$/, nav: 'organisation', render: orgSigninPage },
  { pattern: /^settings$/, nav: 'settings', render: projectSettingsPage },
  { pattern: /^settings\/~([a-z]+)$/, nav: 'settings', render: projectSettingsPage },
  { pattern: /^licence$/, nav: 'licence', render: licencePage },
  { pattern: /^opalava$/, nav: 'opalava', render: opalavaPage },
  { pattern: /^compliance$/, nav: 'compliance', render: compliancePage },
  { pattern: /^decisions(?:\/(\d+))?$/, nav: 'decisions', render: decisionsPage },
  { pattern: /^account$/, nav: 'account', render: accountPage },
  { pattern: /^account\/~(tokens|activity|shortcuts)$/, nav: 'account', render: accountPage },
];

/** Page id, label, icon, and the permission needed to see it. @typedef {[string, string, Parameters<typeof icon>[0], string]} NavItem */

/** The sidebar, in groups. @type {{ id: string; label: string; items: NavItem[] }[]} */
export const NAV_GROUPS = [
  // Master mandate M4.1 (docs/roadmap/MASTER-MANDATE.md 6.2): six domains. Page ids and addresses
  // are unchanged; only the grouping is new, with System health, Migrations, CLI and Usage added.
  {
    id: 'command',
    label: 'Command',
    items: [
      ['overview', 'Overview', 'home', 'project:read'],
      ['topology', 'Topology', 'topology', 'metrics:read'],
      ['capacity', 'Capacity', 'gauge', 'metrics:read'],
      ['issues', 'Issues', 'inspect', 'security:read'],
      ['health', 'System health', 'pulse', 'metrics:read'],
    ],
  },
  {
    id: 'build',
    label: 'Build',
    items: [
      // The table editor reads the schema (project:read) as well as the rows (data:read).
      ['tables', 'Table editor', 'table', 'data:read&project:read'],
      ['database', 'Database', 'database', 'project:read'],
      ['auth', 'Authentication', 'users', 'users:read'],
      ['storage', 'Storage', 'folder', 'storage:read'],
      ['functions', 'Edge Functions', 'bolt', 'functions:read'],
      ['realtime', 'Realtime', 'radio', 'logs:read'],
      ['webhooks', 'Webhooks', 'hook', 'webhooks:read'],
      ['workflows', 'Workflows', 'refresh', 'functions:read'],
      ['integrations', 'Integrations', 'link', 'sql:read'],
    ],
  },
  {
    id: 'intelligence',
    label: 'Intelligence',
    items: [
      ['advisors', 'Advisors', 'check', 'metrics:read'],
      ['observability', 'Observability', 'chart', 'metrics:read'],
      ['security', 'Sentinel security', 'shield', 'security:read'],
      ['baselines', 'Baselines', 'wave', 'security:read'],
      ['decisions', 'Security decisions', 'scale', 'security:read'],
      ['opalava', 'OPALAVA', 'radar', 'security:read'],
    ],
  },
  {
    id: 'operations',
    label: 'Operations',
    items: [
      ['projects', 'Projects', 'columns', 'project:read'],
      ['branches', 'Branches', 'branch', 'project:read'],
      ['migrations', 'Migrations', 'index', 'project:read'],
      ['backups', 'Backup & recovery', 'archive', 'backups:read'],
      ['logs', 'Audit log', 'list', 'audit:read'],
      // Owners and admins: the only roles with licence:manage.
      ['compliance', 'Compliance', 'clipboard', 'licence:manage&security:write'],
    ],
  },
  {
    id: 'developer',
    label: 'Developer workspace',
    items: [
      ['sql', 'SQL editor', 'code', 'sql:read'],
      ['notebooks', 'Notebooks', 'notebook', 'sql:read'],
      ['api', 'API', 'key', 'project:read'],
      ['connect', 'Connect', 'plug', 'project:read'],
      ['assistant', 'Assistant', 'spark', 'sql:read'],
      ['cli', 'CLI', 'book', 'project:read'],
    ],
  },
  {
    id: 'administration',
    label: 'Administration',
    items: [
      ['organisation', 'Organisation', 'building', 'project:read'],
      ['access', 'Access', 'lock', 'access:manage'],
      ['privileged', 'Privileged access', 'keyhole', 'project:read'],
      ['usage', 'Usage', 'meter', 'metrics:read'],
      ['licence', 'Licence', 'certificate', 'project:read'],
      ['settings', 'Project settings', 'sliders', 'security:read'],
    ],
  },
];
const NAV = NAV_GROUPS.flatMap((g) => g.items);
/** @param {string} id */
export const navLabel = (id) => NAV.find(([n]) => n === id)?.[1] ?? (id === 'account' ? 'Your account' : id);
/** @param {string} id */
const navGroup = (id) => NAV_GROUPS.find((g) => g.items.some(([n]) => n === id));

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
  return NAV.find(([, , , p]) => canSee(p))?.[0] ?? 'overview';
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
/** @returns {{ theme?: 'light' | 'dark'; collapsed?: boolean; closedGroups?: string[] }} */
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
  const closed = new Set(p.closedGroups ?? []);
  const content = h('main', { class: 'content', id: 'content', tabindex: '-1' });
  const who = identity();

  const groups = NAV_GROUPS.map((g) => {
    const items = g.items.filter(([, , , perm]) => canSee(perm));
    if (!items.length) return null;
    const box = h('div', { class: ['side-group', closed.has(g.id) && 'collapsed'] });
    const toggle = h(
      'button',
      {
        type: 'button',
        'aria-expanded': String(!closed.has(g.id)),
        onclick: () => {
          const now = box.classList.toggle('collapsed');
          toggle.setAttribute('aria-expanded', String(!now));
          const set = new Set(prefs().closedGroups ?? []);
          if (now) set.add(g.id);
          else set.delete(g.id);
          savePrefs({ closedGroups: [...set] });
        },
      },
      g.label,
      icon('chevron'),
    );
    append(box, [
      toggle,
      h(
        'ul',
        null,
        items.map(([id, label, ic]) =>
          h(
            'li',
            null,
            h(
              'a',
              { class: 'nav-link', href: `#/${id}`, 'data-nav': id, title: label },
              icon(ic),
              h('span', null, label),
            ),
          ),
        ),
      ),
    ]);
    return box;
  });

  const project = h(
    'div',
    { class: 'side-project', title: 'This Bauta server' },
    h('strong', { 'data-project-name': '' }, location.host),
    h('span', { 'data-project-meta': '' }, h('span', { class: 'env-dot' }), 'Bauta'),
  );
  // The other projects on this server, to switch to (their Studio, where you sign in there).
  if (canSee('project:read')) void loadProjectSwitcher(project).catch(() => {});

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
        { class: 'side-branch', title: 'The database the SQL editor, Table editor and Database pages work on' },
        icon('branch'),
        branchSelect,
        h(
          'a',
          { href: '#/branches', class: 'small', title: 'Manage branches', 'aria-label': 'Manage branches' },
          'Manage',
        ),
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

  const menu = h(
    'div',
    { class: 'menu', role: 'menu', hidden: true },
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
  document.addEventListener('click', (e) => {
    if (
      !menu.hidden &&
      !menu.contains(/** @type {Node} */ (e.target)) &&
      !account.contains(/** @type {Node} */ (e.target))
    )
      setMenu(false);
  });
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      setMenu(false);
      account.focus();
    }
  });

  const layout = h('div', { class: ['layout', p.collapsed && 'nav-collapsed'] });
  const nav = h(
    'nav',
    { class: 'sidebar', 'aria-label': 'Main', id: 'sidebar' },
    h(
      'div',
      { class: 'side-head' },
      h(
        'a',
        { class: 'brand brand-link', href: '#/overview' },
        h('span', { class: 'logo' }, icon('shield')),
        h('span', null, 'Bauta'),
        h('span', { class: 'brand-tag' }, 'Studio'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'ghost icon-only small collapse-btn',
          title: 'Collapse the sidebar',
          'aria-label': 'Collapse the sidebar',
          onclick: () => {
            layout.classList.add('nav-collapsed');
            savePrefs({ collapsed: true });
          },
        },
        icon('sidebar'),
      ),
    ),
    project,
    branchBox,
    h('div', { class: 'side-scroll' }, groups),
    h(
      'div',
      { class: 'side-foot' },
      menu,
      h(
        'button',
        {
          type: 'button',
          class: 'ghost icon-only small expand-btn',
          title: 'Expand the sidebar',
          'aria-label': 'Expand the sidebar',
          onclick: () => {
            layout.classList.remove('nav-collapsed');
            savePrefs({ collapsed: false });
          },
        },
        icon('sidebar'),
      ),
      account,
    ),
  );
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
  const topbar = h(
    'header',
    { class: 'topbar' },
    menuBtn,
    crumbs,
    h(
      'button',
      { type: 'button', class: 'secondary search-btn', onclick: () => openPalette(), 'aria-label': 'Search Studio' },
      icon('search'),
      h('span', { class: 'search-label' }, 'Search tables, pages, actions'),
      shortcutLabel('palette') === 'Off' ? null : h('kbd', null, shortcutLabel('palette')),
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
      icon('book'),
    ),
  );
  layout.addEventListener('click', (e) => {
    if (e.target === layout) setNav(false, true);
  });
  nav.addEventListener('click', (e) => {
    if (/** @type {HTMLElement} */ (e.target).closest('a')) setNav(false);
  });
  append(layout, [nav, h('div', { class: 'main-col' }, topbar, content)]);
  syncNav();
  replace(root, layout);

  // The server's environment and version, for the project block (best effort).
  const loadProject = () =>
    api
      .get('/admin/v1/overview')
      .then((o) => {
        const meta = nav.querySelector('[data-project-meta]');
        if (meta) replace(meta, h('span', { class: ['env-dot', o.env] }), `${o.env} · v${o.version}`);
        // Maintenance mode: a strip above every page, so nobody forgets the project is paused.
        topbar.parentElement?.querySelector('[data-part="paused"]')?.remove();
        if (o.paused)
          topbar.before(
            h(
              'div',
              { class: 'callout warn app-strip', 'data-part': 'paused' },
              'This project is paused: apps get 503 from the API, Auth, Storage, Realtime and Functions. ',
              h('a', { href: '#/settings/~general' }, 'Resume it in Settings → General'),
            ),
          );
        // Settings → General → Project name, when set.
        const name = nav.querySelector('[data-project-name]');
        if (!name) return;
        projectName = o.project_name || null;
        name.textContent = projectName ?? location.host;
        if (projectName) name.setAttribute('title', location.host);
        else name.removeAttribute('title');
        document.title = document.title.replace(/· .*$/, `· ${projectName ?? 'Bauta Studio'}`);
      })
      .catch(() => {});
  // On a branch: a strip above every page saying which pages follow it.
  const showBranch = () => {
    topbar.parentElement?.querySelector('[data-part="branch"]')?.remove();
    if (!api.branch) return;
    topbar.before(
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
    branchSelect.value = api.branch ?? 'main';
    if (branchBox) void loadBranches();
    route();
  };
  document.addEventListener('bauta:branch-changed', onBranchChanged);
  if (branchBox) void loadBranches();
  if (canSee('project:read')) {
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

/** @param {string} path @param {RegExpExecArray | null} m @param {string} nav */
function renderCrumbs(path, m, nav) {
  const el = document.getElementById('crumbs');
  if (!el) return;
  const group = navGroup(nav);
  const parts = [h('a', { href: '#/overview' }, location.host)];
  if (group) parts.push(h('span', null, group.label));
  const label = navLabel(nav);
  const param = m?.[1] ? decodeURIComponent(m[1]).replace(/^~/, '') : '';
  if (param) parts.push(h('a', { href: `#/${nav}` }, label), h('span', { 'aria-current': 'page' }, param));
  else parts.push(h('span', { 'aria-current': 'page' }, label));
  replace(
    el,
    parts.flatMap((p, i) => (i ? [h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'), p] : [p])),
  );
  document.title = `${param || label} · ${projectName ?? 'Bauta Studio'}`;
  void path;
}

async function route() {
  const content = document.getElementById('content');
  if (!content) return;
  // Pages read their own ?query from the hash; routes match the path part only.
  const path = location.hash.replace(/^#\/?/, '').split('?')[0] || 'overview';
  const match = ROUTES.map((r) => ({ r, m: r.pattern.exec(path) })).find((x) => x.m);
  for (const a of document.querySelectorAll('[data-nav]')) {
    const on = a.getAttribute('data-nav') === match?.r.nav;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  renderCrumbs(path, match?.m ?? null, match?.r.nav ?? '');
  // Wide workspaces (the table editor) manage their own padding.
  content.classList.toggle('flush', match?.r.nav === 'tables');
  // Sentinel has its own dark workspace.
  content.classList.toggle('sentinel', match?.r.nav === 'security');
  renderActingBanner();
  if (!match) {
    replace(content, h('div', { class: 'empty' }, 'Page not found.'));
    return;
  }
  const seq = ++renderSeq;
  replace(content, h('div', { class: 'loading', 'aria-busy': 'true' }, 'Loading…'));
  try {
    const page = await match.r.render((match.m ?? []).slice(1).map((p) => decodeURIComponent(p ?? '')));
    if (seq === renderSeq) replace(content, page);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      api.clear();
      loginScreen('Your session ended or the token was revoked. Sign in again.');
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
          h('h1', null, "Can't reach Bauta"),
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
