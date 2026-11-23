// @ts-check
import { api, ApiError } from './api.js';
import { h, icon, replace, toast } from './dom.js';
import { overviewPage } from './pages/overview.js';
import { tablesPage } from './pages/tables.js';
import { sqlPage } from './pages/sql.js';
import { authPage, userPage } from './pages/auth.js';
import { storagePage, bucketPage } from './pages/storage.js';
import { webhooksPage, webhookPage } from './pages/webhooks.js';
import { securityPage } from './pages/security.js';
import { logsPage } from './pages/logs.js';
import { apiPage } from './pages/api.js';
import { functionsPage, functionPage } from './pages/functions.js';
import { backupsPage } from './pages/backups.js';
import { accessPage } from './pages/access.js';

/** @typedef {(params: string[]) => Promise<HTMLElement>} Page */

/** @type {{ pattern: RegExp; nav: string; render: Page }[]} */
const ROUTES = [
  { pattern: /^overview$/, nav: 'overview', render: overviewPage },
  { pattern: /^tables(?:\/([^/]+))?$/, nav: 'tables', render: tablesPage },
  { pattern: /^sql$/, nav: 'sql', render: sqlPage },
  { pattern: /^auth$/, nav: 'auth', render: authPage },
  { pattern: /^auth\/([^/]+)$/, nav: 'auth', render: userPage },
  { pattern: /^storage$/, nav: 'storage', render: storagePage },
  { pattern: /^storage\/([^/]+)$/, nav: 'storage', render: bucketPage },
  { pattern: /^webhooks$/, nav: 'webhooks', render: webhooksPage },
  { pattern: /^webhooks\/([^/]+)$/, nav: 'webhooks', render: webhookPage },
  { pattern: /^functions$/, nav: 'functions', render: functionsPage },
  { pattern: /^functions\/([^/]+)$/, nav: 'functions', render: functionPage },
  { pattern: /^backups$/, nav: 'backups', render: backupsPage },
  { pattern: /^security$/, nav: 'security', render: securityPage },
  { pattern: /^logs$/, nav: 'logs', render: logsPage },
  { pattern: /^api$/, nav: 'api', render: apiPage },
  { pattern: /^access$/, nav: 'access', render: accessPage },
];

/** Page id, label, icon, and the permission needed to see it. @type {[string, string, Parameters<typeof icon>[0], string][]} */
const NAV = [
  ['overview', 'Overview', 'home', 'project:read'],
  ['tables', 'Table editor', 'table', 'data:read'],
  ['sql', 'SQL editor', 'code', 'sql:read'],
  ['auth', 'Authentication', 'users', 'users:read'],
  ['storage', 'Storage', 'folder', 'storage:read'],
  ['functions', 'Edge Functions', 'bolt', 'functions:read'],
  ['webhooks', 'Webhooks', 'hook', 'webhooks:read'],
  ['backups', 'Backups', 'archive', 'backups:read'],
  ['security', 'Security', 'shield', 'security:read'],
  ['logs', 'Audit log', 'list', 'audit:read'],
  ['api', 'API & keys', 'key', 'project:read'],
  ['access', 'Access', 'lock', 'access:manage'],
];

/** Load who is signed in; the first page they may see. */
async function loadMe() {
  api.me = await api.get('/admin/v1/me');
  return NAV.find(([, , , p]) => api.can(p))?.[0] ?? 'overview';
}

const root = /** @type {HTMLElement} */ (document.getElementById('app'));
let renderSeq = 0;

function loginScreen(error = '') {
  /** @type {HTMLInputElement} */
  const input = /** @type {any} */ (
    h('input', {
      type: 'password',
      name: 'key',
      placeholder: 'stp_pat_… or eyJhbGciOi…',
      autocomplete: 'off',
      required: true,
      'aria-label': 'Access token or service role key',
    })
  );
  const err = h('p', { class: 'error' }, error);
  replace(
    root,
    h(
      'main',
      { class: 'login' },
      h(
        'form',
        {
          class: 'card login-card',
          onsubmit: async (/** @type {Event} */ e) => {
            e.preventDefault();
            api.save(input.value.trim());
            try {
              const first = await loadMe();
              if (!location.hash || location.hash === '#/') location.hash = `#/${first}`;
              shell();
            } catch (x) {
              api.clear();
              replace(
                err,
                x instanceof ApiError && (x.status === 401 || x.status === 403)
                  ? 'That is not a valid access token or service_role key.'
                  : `Could not connect: ${/** @type {Error} */ (x).message}`,
              );
            }
          },
        },
        h('div', { class: 'brand big' }, h('span', { class: 'logo' }, icon('shield')), 'Stopalava Studio'),
        h(
          'p',
          { class: 'muted' },
          'Sign in with an access token (recommended: it has only the permissions it needs, and expires) or the project’s service_role key (',
          h('code', null, 'npm run keys'),
          ').',
        ),
        input,
        err,
        h('button', { type: 'submit' }, 'Sign in'),
        h(
          'p',
          { class: 'fine' },
          'The key stays in this browser tab only and is cleared when you close it. Use Studio only on trusted devices.',
        ),
      ),
    ),
  );
  input.focus();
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
      NAV.filter(([, , , p]) => api.can(p)).map(([id, label, ic]) =>
        h('li', null, h('a', { href: `#/${id}`, 'data-nav': id }, icon(ic), h('span', null, label))),
      ),
    ),
    h(
      'div',
      { class: 'whoami fine', title: api.me?.permissions.join(', ') },
      api.me?.kind === 'token' ? `Token: ${api.me.name}` : 'Service key (full access)',
    ),
    h(
      'button',
      {
        class: 'ghost signout',
        onclick: () => {
          api.clear();
          // SQL drafts and history may contain sensitive queries: don't leave them behind.
          try {
            for (const k of ['stopalava.studio.sql', 'stopalava.studio.sql.history']) localStorage.removeItem(k);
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

/** Re-render the current page (after a change). */
export function refresh() {
  return route();
}

/** Report an API error to the user. @param {unknown} e */
export function reportError(e) {
  const err = /** @type {ApiError} */ (e);
  toast(err.message ?? String(e), 'error');
}

window.addEventListener('hashchange', () => {
  if (api.key) route();
});

if (api.load()) {
  loadMe()
    .then(() => shell())
    .catch(() => {
      api.clear();
      loginScreen();
    });
} else {
  loginScreen();
}
