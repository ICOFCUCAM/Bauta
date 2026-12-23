// @ts-check
/**
 * Authentication → User risk (SEC-08/09/11/12): the riskiest users with what made them risky, one
 * user's factors as a timeline, their sessions with each session's risk, every decision taken
 * (step-ups, refusals, containment, administrators' actions), and the manual actions: revoke
 * sessions, lock, release a lock, force a password reset, reset the score.
 */
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, pageHeader, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { authTabs } from './auth-security.js';

/** @param {string} level */
const tone = (level) => ({ low: 'good', medium: 'warn', high: 'bad', critical: 'bad' })[level] ?? '';

/** @param {number} score @param {string} level */
const scoreBadge = (score, level) => h('span', { class: ['badge', tone(level)] }, `${score} · ${level}`);

const FACTOR_TEXT = /** @type {Record<string, string>} */ ({
  failed_sign_in: 'Failed sign-in',
  new_device: 'Sign-in from a new device',
  new_network: 'Sign-in from a new IP network',
  session_network_change: 'Session moved to another IP network',
  network_velocity: 'Session changed network quickly',
  session_ua_change: 'Session used from another browser or system',
  session_device_change: 'Session used from another device',
  token_reuse: 'Refresh token reused',
  mfa_removed: 'MFA factor or passkey removed',
  password_reset: 'Password reset',
  reset_new_device: 'Password reset, then a new device',
  sentinel_event: 'Sentinel event',
});

const MODE_TEXT = /** @type {Record<string, string>} */ ({
  off: 'Off: nothing is scored. Turn it on under Authentication → Settings → User risk and adaptive MFA.',
  monitor:
    'Monitor: users and sessions are scored and what would have happened is recorded; requests are not affected.',
  enforce: 'Enforce: risky sessions step up to MFA, sensitive actions need MFA, and the containment turned on applies.',
});

/** @param {any} d */
const detailText = (d) =>
  Object.entries(d ?? {})
    .filter(([k]) => k !== 'session_id')
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' · ');

/** @param {any[]} actions @param {boolean} withUser */
function actionsTable(actions, withUser) {
  if (!actions.length) return empty('No decisions yet.');
  return h(
    'table',
    { class: 'table' },
    h(
      'thead',
      null,
      h(
        'tr',
        null,
        ['When', ...(withUser ? ['User'] : []), 'Decision', 'Outcome', 'By', 'Score', 'Detail'].map((x) =>
          h('th', null, x),
        ),
      ),
    ),
    h(
      'tbody',
      null,
      actions.map((a) =>
        h(
          'tr',
          null,
          h('td', null, when(a.at)),
          withUser
            ? h('td', null, a.user_id ? h('a', { href: `#/auth/~risk/${a.user_id}` }, a.email ?? a.user_id) : '—')
            : null,
          h('td', null, a.action),
          h(
            'td',
            null,
            h(
              'span',
              {
                class: [
                  'badge',
                  a.outcome === 'applied' || a.outcome === 'required'
                    ? 'bad'
                    : a.outcome === 'monitored'
                      ? 'accent'
                      : 'warn',
                ],
              },
              a.outcome,
            ),
          ),
          h('td', null, a.automatic ? 'automatic' : (a.actor ?? 'administrator')),
          h('td', null, a.score ?? '—'),
          h('td', { class: 'muted' }, detailText(a.detail)),
        ),
      ),
    ),
  );
}

/** @param {string[]} params the user id, or nothing for the list */
export async function riskPage(params) {
  return params[0] ? userRiskPage(params[0]) : riskListPage();
}

async function riskListPage() {
  const data = await api.get('/admin/v1/auth/risk');
  const st = data.settings;
  const users = /** @type {any[]} */ (data.users);
  return h(
    'div',
    { class: 'page' },
    pageHeader('Authentication', null, 'Risk scores of users and sessions, and what was done about them'),
    authTabs('risk'),
    h(
      'section',
      { class: 'card', 'data-card': 'risk-mode' },
      h('h2', null, 'Mode ', h('span', { class: ['badge', st.mode === 'enforce' ? 'good' : 'accent'] }, st.mode)),
      h('p', { class: 'muted' }, MODE_TEXT[st.mode]),
      h(
        'div',
        { class: 'stats' },
        stat('Risky users', String(users.filter((u) => u.score > 0).length)),
        stat('Locked', String(users.filter((u) => u.locked).length), users.some((u) => u.locked) ? 'warn' : undefined),
        stat('Step-up from', st.mfa_threshold ? String(st.mfa_threshold) : 'never'),
        stat('Sensitive actions from', st.sensitive_threshold ? String(st.sensitive_threshold) : 'always'),
        stat(
          'Containment',
          st.containment.length ? `${st.containment.join(', ')} from ${st.containment_threshold}` : 'off',
        ),
      ),
    ),
    h(
      'section',
      { class: 'card', 'data-card': 'risk-users' },
      h('h2', null, 'Risky users ', h('span', { class: 'badge' }, String(users.length))),
      users.length
        ? h(
            'table',
            { class: 'table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['User', 'Score', 'Mostly', 'Last factor', 'State'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              users.map((u) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('a', { href: `#/auth/~risk/${u.id}` }, u.email ?? u.phone ?? u.id)),
                  h('td', null, scoreBadge(u.score, u.level)),
                  h(
                    'td',
                    null,
                    (u.top_factors ?? []).map((/** @type {string} */ f) => FACTOR_TEXT[f] ?? f).join(', ') || '—',
                  ),
                  h('td', null, u.last_factor_at ? when(u.last_factor_at) : '—'),
                  h(
                    'td',
                    null,
                    u.locked ? h('span', { class: 'badge bad' }, 'locked') : null,
                    u.password_reset_required ? h('span', { class: 'badge warn' }, 'must reset password') : null,
                  ),
                ),
              ),
            ),
          )
        : empty(st.mode === 'off' ? 'Scoring is off.' : 'No user has a risk score above 0.'),
    ),
    h(
      'section',
      { class: 'card', 'data-card': 'risk-actions' },
      h('h2', null, 'Recent decisions'),
      actionsTable(data.actions, true),
    ),
  );
}

/** @param {string} id */
async function userRiskPage(id) {
  const d = await api.get(`/admin/v1/auth/risk/users/${encodeURIComponent(id)}`);
  const canWrite = api.can('users:write');
  /** @param {string} action @param {Record<string, unknown>} [extra] @param {string} [done] */
  const act = async (action, extra = {}, done = 'Done') => {
    try {
      await api.post(`/admin/v1/auth/risk/users/${encodeURIComponent(id)}/actions`, { action, ...extra });
      toast(done);
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const lock = async () => {
    const v = await formDialog(
      'Lock the account',
      [
        { name: 'reason', label: 'Reason', placeholder: 'Shown here and in the audit log' },
        { name: 'hours', label: 'Hours (0: until released)', type: 'number', value: 24 },
      ],
      'Lock',
      { intro: 'Sign-ins and refreshes are refused and every session ends until the lock is released or expires.' },
    );
    if (v)
      await act(
        'lock',
        { reason: v.reason || undefined, lock_seconds: Math.round(Number(v.hours || 0) * 3600) },
        'Locked',
      );
  };
  const confirmAct = async (/** @type {string} */ action, /** @type {string} */ msg, /** @type {string} */ label) => {
    if (await confirmDialog(msg, label)) await act(action);
  };
  const st = d.state;
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      d.user.email ?? d.user.phone ?? d.user.id,
      h('a', { class: 'button secondary', href: `#/auth/${d.user.id}` }, 'User details'),
      h('span', null, 'Risk ', scoreBadge(d.score, d.level)),
    ),
    authTabs('risk'),
    h(
      'section',
      { class: 'card', 'data-card': 'risk-state' },
      h('h2', null, 'State'),
      d.protected
        ? h('p', { class: 'callout' }, `Automatic containment never applies to this account: ${d.protected}.`)
        : null,
      h(
        'p',
        null,
        st.locked
          ? `Locked ${when(st.locked_at)}${st.locked_until ? ` until ${when(st.locked_until)}` : ' until released'}${st.lock_reason ? ` (${st.lock_reason})` : ''}.`
          : 'Not locked.',
        ' ',
        st.password_reset_required ? 'Must reset the password before signing in.' : '',
      ),
      canWrite
        ? h(
            'div',
            { class: 'actions' },
            h(
              'button',
              {
                class: 'secondary',
                onclick: () => confirmAct('revoke_sessions', 'End every session of this user now?', 'Revoke sessions'),
              },
              'Revoke sessions',
            ),
            st.locked
              ? h('button', { onclick: () => act('release', {}, 'Lock released') }, 'Release lock')
              : h('button', { class: 'danger', onclick: lock }, 'Lock'),
            st.password_reset_required
              ? h('button', { class: 'secondary', onclick: () => act('clear_password_reset') }, 'Clear password reset')
              : h(
                  'button',
                  {
                    class: 'secondary',
                    onclick: () =>
                      confirmAct(
                        'password_reset',
                        'End every session and refuse sign-ins until the user resets the password through recovery?',
                        'Force reset',
                      ),
                  },
                  'Force password reset',
                ),
            h(
              'button',
              {
                class: 'secondary',
                onclick: () => confirmAct('reset_score', 'Forget every factor and set the score to 0?', 'Reset score'),
              },
              'Reset score',
            ),
          )
        : null,
    ),
    h(
      'section',
      { class: 'card', 'data-card': 'risk-factors' },
      h('h2', null, 'Factors'),
      h(
        'p',
        { class: 'muted' },
        'Each weight halves every half-life; the score is what they contribute now, at most 100.',
      ),
      d.factors.length
        ? h(
            'table',
            { class: 'table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['When', 'Factor', 'Weight', 'Now', 'Session', 'Detail'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              d.factors.map((/** @type {any} */ f) =>
                h(
                  'tr',
                  null,
                  h('td', null, when(f.at)),
                  h('td', null, FACTOR_TEXT[f.factor] ?? f.factor),
                  h('td', null, String(f.weight)),
                  h('td', null, String(f.contribution)),
                  h('td', null, f.session_id ? h('code', null, f.session_id.slice(0, 8)) : 'all'),
                  h('td', { class: 'muted' }, detailText(f.detail)),
                ),
              ),
            ),
          )
        : empty('No factors in the last 30 days.'),
    ),
    h(
      'section',
      { class: 'card', 'data-card': 'risk-sessions' },
      h('h2', null, 'Sessions ', h('span', { class: 'badge' }, String(d.sessions.length))),
      d.sessions.length
        ? h(
            'table',
            { class: 'table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Session', 'Risk', 'Level', 'Network', 'Browser', 'Started', 'Last refresh'].map((x) =>
                  h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              d.sessions.map((/** @type {any} */ x) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('code', null, x.session_id.slice(0, 8))),
                  h('td', null, scoreBadge(x.score, x.level)),
                  h('td', null, x.aal, x.step_up ? h('span', { class: 'badge warn' }, 'must pass MFA') : null),
                  h('td', null, x.network ?? '—'),
                  h('td', null, x.ua_family ?? '—'),
                  h('td', null, when(x.created_at)),
                  h('td', null, when(x.refreshed_at)),
                ),
              ),
            ),
          )
        : empty('No active sessions.'),
    ),
    h(
      'section',
      { class: 'card', 'data-card': 'risk-user-actions' },
      h('h2', null, 'Decisions'),
      actionsTable(d.actions, false),
    ),
  );
}
