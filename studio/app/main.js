// @ts-check
import { api, ApiError } from './api.js';
import { h, icon, replace, toast } from './dom.js';
import { overviewPage } from './pages/overview.js';
import { tablesPage } from './pages/tables.js';
import { SQL_STORAGE_KEYS, sqlPage } from './pages/sql.js';
import { authPage, userPage } from './pages/auth.js';
import { storagePage, bucketPage } from './pages/storage.js';
import { storageAdminPage } from './pages/storage-admin.js';
import { observabilityPage } from './pages/observability.js';
import { databasePage } from './pages/database.js';
import { connectPage } from './pages/connect.js';
import { assistantPage } from './pages/assistant.js';
import { webhooksPage, webhookPage } from './pages/webhooks.js';
import { securityPage } from './pages/security.js';
import { logsPage } from './pages/logs.js';
import { apiPage } from './pages/api.js';
import { functionsPage, functionPage } from './pages/functions.js';
import { backupsPage } from './pages/backups.js';
import { accessPage } from './pages/access.js';
import { accountPage } from './pages/account.js';
import { acceptScreen, mfaSetupScreen, signInScreen } from './pages/signin.js';

/** @typedef {(params: string[]) => Promise<HTMLElement>} Page */

/** @type {{ pattern: RegExp; nav: string; render: Page }[]} */
const ROUTES = [
  { pattern: /^overview$/, nav: 'overview', render: overviewPage },
  { pattern: /^tables(?:\/([^/]+))?$/, nav: 'tables', render: tablesPage },
  { pattern: /^sql$/, nav: 'sql', render: sqlPage },
  { pattern: /^database$/, nav: 'database', render: databasePage },
  { pattern: /^database\/~([a-z]+)$/, nav: 'database', render: databasePage },
  { pattern: /^auth$/, nav: 'auth', render: authPage },
  { pattern: /^auth\/([^/]+)$/, nav: 'auth', render: userPage },
  { pattern: /^storage$/, nav: 'storage', render: storagePage },
  { pattern: /^storage\/~([a-z0-9]+)$/, nav: 'storage', render: storageAdminPage },
  { pattern: /^storage\/([^/]+)$/, nav: 'storage', render: bucketPage },
  { pattern: /^webhooks$/, nav: 'webhooks', render: webhooksPage },
  { pattern: /^webhooks\/([^/]+)$/, nav: 'webhooks', render: webhookPage },
  { pattern: /^functions$/, nav: 'functions', render: functionsPage },
  { pattern: /^functions\/([^/]+)$/, nav: 'functions', render: functionPage },
  { pattern: /^backups$/, nav: 'backups', render: backupsPage },
  { pattern: /^security$/, nav: 'security', render: securityPage },
  { pattern: /^logs$/, nav: 'logs', render: logsPage },
  { pattern: /^observability$/, nav: 'observability', render: observabilityPage },
  { pattern: /^observability\/~([a-z]+)$/, nav: 'observability', render: observabilityPage },
  { pattern: /^api$/, nav: 'api', render: apiPage },
  { pattern: /^connect$/, nav: 'connect', render: connectPage },
  { pattern: /^assistant$/, nav: 'assistant', render: assistantPage },
  { pattern: /^access$/, nav: 'access', render: accessPage },
  { pattern: /^account$/, nav: 'account', render: accountPage },
];

/** Page id, label, icon, and the permission needed to see it. @type {[string, string, Parameters<typeof icon>[0], string][]} */
const NAV = [
  ['overview', 'Overview', 'home', 'project:read'],
  ['connect', 'Connect', 'plug', 'project:read'],
  ['tables', 'Table editor', 'table', 'data:read'],
  ['sql', 'SQL editor', 'code', 'sql:read'],
  ['database', 'Database', 'database', 'project:read'],
  ['assistant', 'Assistant', 'spark', 'sql:read'],
  ['auth', 'Authentication', 'users', 'users:read'],
  ['storage', 'Storage', 'folder', 'storage:read'],
  ['functions', 'Edge Functions', 'bolt', 'functions:read'],
  ['webhooks', 'Webhooks', 'hook', 'webhooks:read'],
  ['backups', 'Backups', 'archive', 'backups:read'],
  ['security', 'Security', 'shield', 'security:read'],
  ['observability', 'Observability', 'chart', 'metrics:read'],
  ['logs', 'Audit log', 'list', 'audit:read'],
  ['api', 'API & keys', 'key', 'project:read'],
  ['access', 'Access', 'lock', 'access:manage'],
];

/** Load who is signed in; the first page they may see. */
async function loadMe() {
  api.me = await api.get('/admin/v1/me');
  return NAV.find(([, , , p]) => canSee(p))?.[0] ?? 'overview';
}

/** Members always see Access: they manage their own tokens there. @param {string} permission */
function canSee(permission) {
  return api.can(permission) || (permission === 'access:manage' && api.me?.kind === 'member');
}

const root = /** @type {HTMLElement} */ (document.getElementById('app'));
let renderSeq = 0;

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

function shell() {
  const content = h('main', { class: 'content', id: 'content', tabindex: '-1' });
  const nav = h(
    'nav',
    { class: 'sidebar', 'aria-label': 'Main' },
    h('div', { class: 'brand' }, h('span', { class: 'logo' }, icon('shield')), 'Stopalava'),
    h(
      'ul',
      null,
      NAV.filter(([, , , p]) => canSee(p)).map(([id, label, ic]) =>
        h('li', null, h('a', { href: `#/${id}`, 'data-nav': id }, icon(ic), h('span', null, label))),
      ),
    ),
    api.me?.kind === 'member'
      ? h(
          'a',
          { class: 'whoami fine', href: '#/account', 'data-nav': 'account', title: 'Your account' },
          `${api.me.name} · ${api.me.member?.role.replace('_', ' ')}`,
        )
      : h(
          'div',
          { class: 'whoami fine', title: api.me?.permissions.join(', ') },
          api.me?.kind === 'token' ? `Token: ${api.me.name}` : 'Service key (full access)',
        ),
    h(
      'button',
      {
        class: 'ghost signout',
        onclick: async () => {
          // Forgotten here first (so nothing can reuse it), then ended on the server too.
          const member = api.me?.kind === 'member' ? api.key : null;
          api.clear();
          if (member)
            await api
              .request('DELETE', '/admin/v1/session', { anonymous: true, headers: { apikey: member } })
              .catch(() => {});
          // SQL drafts and history may contain sensitive queries: don't leave them behind.
          try {
            for (const k of SQL_STORAGE_KEYS) localStorage.removeItem(k);
            sessionStorage.removeItem('stopalava.studio.assistant');
          } catch {
            /* ignore */
          }
          location.hash = '';
          loginScreen();
        },
      },
      icon('logout'),
      h('span', null, 'Sign out'),
    ),
  );
  replace(root, h('div', { class: 'layout' }, nav, content));
  route();
}

async function route() {
  const content = document.getElementById('content');
  if (!content) return;
  // Pages read their own ?query from the hash; routes match the path part only.
  const path = location.hash.replace(/^#\/?/, '').split('?')[0] || 'overview';
  const match = ROUTES.map((r) => ({ r, m: r.pattern.exec(path) })).find((x) => x.m);
  for (const a of document.querySelectorAll('[data-nav]')) {
    a.classList.toggle('active', a.getAttribute('data-nav') === match?.r.nav);
  }
  if (!match) {
    replace(content, h('div', { class: 'empty' }, 'Page not found.'));
    return;
  }
  const seq = ++renderSeq;
  replace(content, h('div', { class: 'loading' }, 'Loading…'));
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
  toast(err.message ?? String(e), 'error');
}

/** An invitation link (#/accept?token=…) opens the join screen, even in a tab already signed in. */
function openInvite() {
  const invite = /^#\/accept\?token=(stp_inv_[\w-]+)$/.exec(location.hash);
  if (!invite) return false;
  api.clear();
  acceptScreen(root, invite[1], signedIn);
  return true;
}

window.addEventListener('hashchange', () => {
  if (openInvite()) return;
  if (api.key) route();
});

if (openInvite()) {
  // Joining: nothing else to load.
} else if (api.load()) {
  signedIn().catch(() => {
    api.clear();
    loginScreen();
  });
} else {
  loginScreen();
}
