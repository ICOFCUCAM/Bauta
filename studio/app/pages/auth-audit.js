// @ts-check
/**
 * Authentication → Audit logs: the Auth audit trail (auth.audit_log_entries), filterable by
 * action, text and time and paged; and the Activity card on a user's page.
 */
import { api } from '../api.js';
import { empty, h, pageHeader, toast, when } from '../dom.js';
import { authTabs } from './auth-security.js';

/** What each action means, for people. */
export const AUTH_ACTIONS = /** @type {Record<string, string>} */ ({
  login: 'Signed in',
  logout: 'Signed out',
  token_refreshed: 'Session refreshed',
  user_signedup: 'Signed up',
  user_modified: 'Changed their account',
  user_updated_password: 'Changed their password',
  user_recovery_requested: 'Asked for a password reset',
  mfa_verified: 'Verified a second factor',
  factor_unenrolled: 'Removed a second factor',
  identity_unlinked: 'Unlinked a login provider',
  user_invited: 'Invited',
  user_banned: 'Banned',
  user_unbanned: 'Unbanned',
  user_deleted: 'Deleted',
});

const UUID = /^[0-9a-f-]{36}$/i;

/** What the entry was about: provider, fields changed, scope, the user an admin acted on. @param {any} p */
function details(p) {
  const t = p.traits ?? {};
  /** @type {(string | Node)[]} */
  const parts = [];
  if (t.provider) parts.push(`via ${t.provider}`);
  if (t.method) parts.push(`with ${t.method}`);
  if (Array.isArray(t.fields) && t.fields.length) parts.push(`fields: ${t.fields.join(', ')}`);
  if (t.scope && t.scope !== 'local') parts.push(`scope: ${t.scope}`);
  if (t.factor_type) parts.push(t.factor_type);
  if (t.client_id) parts.push(`app ${t.client_id}`);
  if (t.user_id) {
    parts.push(
      h(
        'span',
        null,
        'user ',
        UUID.test(t.user_id) ? h('a', { href: `#/auth/${t.user_id}` }, t.user_email ?? t.user_id) : String(t.user_id),
      ),
    );
  }
  return parts.flatMap((x, i) => (i ? [' · ', x] : [x]));
}

/** @param {any} r @param {boolean} withActor */
function entryRow(r, withActor) {
  const p = r.payload ?? {};
  const label = AUTH_ACTIONS[p.action] ?? p.action;
  const tone = p.action === 'user_deleted' || p.action === 'user_banned' ? 'bad' : p.log_type === 'team' ? 'warn' : '';
  return h(
    'tr',
    { 'data-action': p.action },
    h('td', { title: new Date(r.created_at).toISOString() }, when(r.created_at)),
    h('td', null, h('span', { class: ['badge', tone] }, label)),
    withActor
      ? h(
          'td',
          null,
          p.log_type === 'team'
            ? h('span', null, p.actor_username || 'admin', ' ', h('span', { class: 'muted' }, '(admin)'))
            : UUID.test(p.actor_id ?? '')
              ? h('a', { href: `#/auth/${p.actor_id}` }, p.actor_username || p.actor_id)
              : p.actor_username || '—',
        )
      : null,
    h('td', null, details(p)),
    h('td', null, r.ip_address ? h('code', null, r.ip_address) : '—'),
  );
}

/**
 * A paged, filtered list of entries.
 * @param {{ user?: string; withActor: boolean; filters: boolean; pageSize: number }} o
 */
function trailView(o) {
  const action = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Action' },
      h('option', { value: '' }, 'Every action'),
      Object.entries(AUTH_ACTIONS).map(([v, l]) => h('option', { value: v }, l)),
    )
  );
  const range = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Time range' },
      [
        ['', 'Any time'],
        ['1', 'Last hour'],
        ['24', 'Last 24 hours'],
        ['168', 'Last 7 days'],
        ['720', 'Last 30 days'],
      ].map(([v, l]) => h('option', { value: v }, l)),
    )
  );
  const search = /** @type {HTMLInputElement} */ (
    h('input', { type: 'search', 'aria-label': 'Search audit logs', placeholder: 'Email, action or IP address' })
  );
  const body = h('tbody');
  const table = h(
    'div',
    { class: 'grid-wrap' },
    h(
      'table',
      { class: 'grid' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          ['Time', 'Action', ...(o.withActor ? ['Who'] : []), 'Details', 'IP address'].map((x) => h('th', null, x)),
        ),
      ),
      body,
    ),
  );
  const status = h('div');
  /** @type {string | null} */
  let cursor = null;
  const more = /** @type {HTMLButtonElement} */ (
    h('button', { class: 'secondary', hidden: true, onclick: () => load(true) }, 'Load more')
  );
  /** @param {boolean} [append] */
  const load = async (append = false) => {
    try {
      const res = await api.request('GET', '/auth/v1/admin/audit', {
        as: 'response',
        query: {
          limit: o.pageSize,
          user_id: o.user,
          action: action.value,
          q: search.value.trim(),
          since: range.value ? new Date(Date.now() - Number(range.value) * 3_600_000).toISOString() : undefined,
          cursor: append ? (cursor ?? undefined) : undefined,
        },
      });
      const rows = await res.json().catch(() => null);
      if (!res.ok) throw new Error(rows?.message ?? res.statusText);
      cursor = res.headers.get('x-next-cursor');
      more.hidden = !cursor;
      if (!append) body.replaceChildren();
      body.append(.../** @type {any[]} */ (rows).map((r) => entryRow(r, o.withActor)));
      const none = !body.childElementCount;
      table.hidden = none;
      status.replaceChildren(
        none
          ? empty(
              action.value || search.value.trim() || range.value
                ? 'No entries match these filters.'
                : o.user
                  ? 'No activity recorded for this user yet.'
                  : 'No entries yet.',
            )
          : '',
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  action.addEventListener('change', () => load());
  range.addEventListener('change', () => load());
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => load(), 300);
  });
  void load();
  return h(
    'div',
    { class: 'stack' },
    o.filters ? h('div', { class: 'toolbar' }, action, range, search) : null,
    status,
    table,
    more,
  );
}

/** Authentication → Audit logs. */
export async function auditLogsPage() {
  const [settings] = await Promise.all([api.get('/admin/v1/settings?section=auth.sessions').catch(() => null)]);
  const enabled = settings?.sections?.[0]?.settings?.find((/** @type {any} */ s) => s.key === 'AUTH_AUDIT_LOG');
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Authentication',
      null,
      'Sign-ins, sign-outs, session refreshes and account changes, from auth.audit_log_entries',
    ),
    authTabs('audit'),
    enabled && enabled.value === false
      ? h(
          'p',
          { class: 'callout warn' },
          'The audit trail is turned off: nothing new is recorded. Turn it on under ',
          h('a', { href: '#/auth/~settings?s=auth.sessions' }, 'Settings → Sessions'),
          '.',
        )
      : null,
    h('section', { class: 'card' }, trailView({ withActor: true, filters: true, pageSize: 50 })),
  );
}

/** The Activity card on a user's page: what they did, and what admins did to their account. @param {string} id */
export function activityCard(id) {
  return h(
    'section',
    { class: 'card', 'data-card': 'activity' },
    h('h2', null, 'Activity'),
    trailView({ user: id, withActor: false, filters: false, pageSize: 20 }),
  );
}
