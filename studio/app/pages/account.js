// @ts-check
import { api } from '../api.js';
import { confirmDialog, copyText, dialog, empty, formDialog, h, pageHeader, replace, toast, when } from '../dom.js';
import {
  loadMe,
  refresh,
  reportError,
  setTheme,
  setUpMfa,
  showIdentity,
  themeOnAccount,
  themePreference,
} from '../main.js';
import { tokensSection } from './tokens.js';
import {
  GO_TO,
  SHORTCUTS,
  comboOf,
  conflicts,
  display,
  keysOf,
  setShortcutChoices,
  shortcutChoices,
  shortcutLabel,
} from '../shortcuts.js';

const ACCOUNT_TABS = /** @type {[string, string, string][]} */ ([
  ['profile', 'Profile', '#/account'],
  ['tokens', 'Access tokens', '#/account/~tokens'],
  ['activity', 'Your activity', '#/account/~activity'],
  ['shortcuts', 'Keyboard shortcuts', '#/account/~shortcuts'],
]);

/** @param {string} tab */
function accountTabs(tab) {
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'Account' },
    ACCOUNT_TABS.map(([id, label, href]) =>
      h('a', { href, class: ['tab', id === tab && 'active'], 'aria-current': id === tab ? 'page' : null }, label),
    ),
  );
}

/**
 * A team member's own account: profile, preferences, two-factor authentication, password and
 * sessions; and, on its second tab, what they did (their own audit trail).
 * @param {string[]} [params]
 */
export async function accountPage(params = []) {
  const me = api.me;
  if (params[0] === 'activity') return activityPage();
  if (params[0] === 'shortcuts') return shortcutsPage();
  if (params[0] === 'tokens') return accountTokensPage();
  if (me?.kind !== 'member' || !me.member) {
    return h(
      'div',
      null,
      pageHeader('Account', null),
      accountTabs('profile'),
      empty('You are signed in with an access token or the service key, not as a team member.'),
    );
  }
  const member = me.member;
  const policy = me.session_policy ?? { hours: 12, idle_minutes: 60 };
  const span = (/** @type {number} */ n, /** @type {string} */ unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const idle =
    policy.idle_minutes % 60 === 0 ? span(policy.idle_minutes / 60, 'hour') : span(policy.idle_minutes, 'minute');

  const rename = async () => {
    const v = await formDialog(
      'Your name',
      [
        {
          name: 'name',
          label: 'Name',
          value: me.name ?? '',
          placeholder: 'Ada Lovelace',
          hint: 'Shown to your team and in the audit log.',
        },
      ],
      'Save',
    );
    if (!v) return;
    try {
      await api.patch('/admin/v1/me', { name: v.name });
      await loadMe();
      showIdentity();
      toast('Name saved');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const changeEmail = async () => {
    const v = await formDialog(
      'Change your email address',
      [
        { name: 'email', label: 'New email address', type: 'email', required: true },
        {
          name: 'password',
          label: 'Your password',
          type: 'password',
          required: true,
          hint: 'We send a link to the new address; it changes once you open it. Your current address is told.',
        },
      ],
      'Send confirmation link',
    );
    if (!v) return;
    try {
      const r = await api.post('/admin/v1/me/email', v);
      toast(`Check ${r.pending_email} for the confirmation link`);
    } catch (e) {
      reportError(e);
    }
  };

  const themeSelect = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        name: 'theme',
        onchange: (/** @type {Event} */ e) => {
          const v = /** @type {HTMLSelectElement} */ (e.target).value;
          setTheme(v === 'light' || v === 'dark' ? v : null)
            .then(() => toast(themeOnAccount() ? 'Theme saved on your account' : 'Theme saved for this browser'))
            .catch(reportError);
        },
      },
      [
        ['system', 'Same as the system'],
        ['light', 'Light'],
        ['dark', 'Dark'],
      ].map(([value, label]) => h('option', { value, selected: (themePreference() ?? 'system') === value }, label)),
    )
  );
  const [sessions, recovery, connections] = await Promise.all([
    api.get('/admin/v1/me/sessions'),
    api.get('/admin/v1/me/recovery-codes').catch(() => ({ total: 0, left: 0 })),
    api.get('/admin/v1/me/mcp-connections').catch(() => ({ items: [] })),
  ]);

  const newCodes = async () => {
    if (
      recovery.total &&
      !(await confirmDialog('Make new recovery codes? The ones you have stop working.', 'Make new codes'))
    )
      return;
    try {
      const r = await api.post('/admin/v1/me/recovery-codes');
      const text = r.codes.join('\n');
      await dialog('Your recovery codes', (close) =>
        h(
          'div',
          { class: 'form' },
          h(
            'p',
            { class: 'callout warn' },
            'Save them somewhere safe now (a password manager): they are shown only once. Each works once, in place of a code from your authenticator app.',
          ),
          h('pre', { class: 'recovery-codes' }, text),
          h(
            'footer',
            null,
            h('button', { type: 'button', class: 'secondary', onclick: () => void copyText(text) }, 'Copy'),
            h('button', { type: 'button', onclick: () => close(undefined) }, 'Done'),
          ),
        ),
      );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const disconnect = async (/** @type {any} */ c) => {
    if (!(await confirmDialog(`Disconnect ${c.app}? It loses access at once.`, 'Disconnect'))) return;
    try {
      await api.del(`/admin/v1/me/mcp-connections/${c.id}`);
      toast(`Disconnected ${c.app}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const changePassword = async () => {
    const v = await formDialog(
      'Change your password',
      [
        { name: 'current_password', label: 'Current password', type: 'password', required: true },
        { name: 'password', label: 'New password', type: 'password', required: true, hint: 'Your other sessions end.' },
      ],
      'Change password',
    );
    if (!v) return;
    try {
      await api.put('/admin/v1/me/password', v);
      toast('Password changed; other sessions ended');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    pageHeader('Account', null, member.email),
    accountTabs('profile'),
    h(
      'div',
      { class: 'card', 'data-card': 'profile' },
      h(
        'dl',
        { class: 'kv' },
        ...[
          [
            'Name',
            h(
              'span',
              null,
              h('span', { 'data-name': '' }, me.name ?? '—'),
              ' ',
              h('button', { class: 'link', onclick: rename }, 'Edit'),
            ),
          ],
          [
            'Email',
            h('span', null, member.email, ' ', h('button', { class: 'link', onclick: changeEmail }, 'Change…')),
          ],
          ['Role', h('span', { class: 'badge' }, me.member.role.replace('_', ' '))],
          ['Permissions', `${me.permissions.length}`],
        ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
      ),
      h(
        'div',
        { class: 'toolbar' },
        h('button', { class: 'secondary', onclick: changePassword }, 'Change password…'),
        h('button', { class: 'secondary', onclick: () => setUpMfa() }, 'Set up two-factor authentication…'),
      ),
      h(
        'p',
        { class: 'fine' },
        'Setting up two-factor authentication again replaces your current authenticator. Lost your device? Ask an owner or admin to reset it.',
      ),
    ),
    h(
      'div',
      { class: 'card', 'data-card': 'preferences' },
      h('h2', null, 'Preferences'),
      h('label', { class: 'field' }, h('span', null, 'Theme'), themeSelect),
      h(
        'p',
        { class: 'fine' },
        themeOnAccount()
          ? 'The theme is saved on your account and follows you to any browser (this browser keeps it too, for the sign-in screen). The sidebar groups you open and close stay in this browser. '
          : 'Kept in this browser, like the sidebar groups you open and close. ',
        h('a', { href: '#/account/~shortcuts' }, 'Keyboard shortcuts'),
        ` follow you to any browser: ${shortcutLabel('palette')} searches pages, tables and actions.`,
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Recovery codes'),
      h(
        'p',
        { class: 'muted' },
        recovery.total
          ? `${recovery.left} of ${recovery.total} left. Use one to sign in when you don’t have your authenticator app.`
          : 'One-time codes to sign in if you lose your authenticator app. Set up two-factor authentication first.',
      ),
      h(
        'button',
        { class: 'secondary', onclick: newCodes },
        recovery.total ? 'Make new codes…' : 'Make recovery codes…',
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Connected apps'),
      h(
        'p',
        { class: 'muted' },
        'AI apps such as Claude or ChatGPT you allowed to use the MCP server as you, and your team’s OAuth apps. They never get more than your role allows.',
      ),
      connections.items.length
        ? h(
            'ul',
            { class: 'plain stack' },
            connections.items.map((/** @type {any} */ c) =>
              h(
                'li',
                null,
                h('strong', null, c.app),
                ` · ${c.read_only ? 'read only' : 'full access'} · connected ${when(c.created_at)}`,
                c.last_used_at ? ` · last used ${when(c.last_used_at)}` : '',
                ' ',
                h('button', { class: 'ghost', onclick: () => disconnect(c) }, 'Disconnect'),
              ),
            ),
          )
        : empty('No apps connected.'),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Sessions'),
      h(
        'p',
        { class: 'muted' },
        `Sessions end after ${idle} without use, and ${span(policy.hours, 'hour')} after signing in.`,
      ),
      h(
        'ul',
        { class: 'plain stack' },
        sessions.map((/** @type {any} */ s) =>
          h(
            'li',
            null,
            s.current ? h('span', { class: 'badge good' }, 'this session') : null,
            ` ${s.user_agent || 'unknown browser'} · ${s.ip ?? ''} · signed in ${when(s.created_at)} · last used ${when(s.last_seen_at)} `,
            s.aal === 'aal2' ? h('span', { class: 'badge' }, '2FA') : null,
            s.current
              ? null
              : h(
                  'button',
                  {
                    class: 'ghost',
                    onclick: async () => {
                      if (!(await confirmDialog('End this session?', 'End session'))) return;
                      try {
                        await api.del(`/admin/v1/me/sessions/${s.id}`);
                        refresh();
                      } catch (e) {
                        reportError(e);
                      }
                    },
                  },
                  'End',
                ),
          ),
        ),
      ),
    ),
  );
}

/** Account → Your activity: the caller's own audit trail, newest first, a page at a time. */
/**
 * Keyboard shortcuts: each can be turned off or bound to other keys. A member's choices are kept
 * on their account; a session without one (an access token, the service key) keeps them here.
 */
function shortcutsPage() {
  const member = api.me?.kind === 'member' && api.me.member?.mfa === 'ok';
  const body = h('div');
  const save = async (/** @type {Record<string, string | false>} */ next) => {
    const clash = conflicts(next);
    if (clash.length) {
      const names = clash[0].map((id) => SHORTCUTS.find((x) => x.id === id)?.label ?? id);
      if (!(await confirmDialog(`${names.join(' and ')} would use the same keys. Keep both?`, 'Keep both'))) return;
    }
    try {
      if (member) {
        const r = await api.put('/admin/v1/me/preferences', { shortcuts: next });
        setShortcutChoices(r.shortcuts);
      } else setShortcutChoices(next);
      toast('Shortcuts saved');
      render();
    } catch (e) {
      reportError(e);
    }
  };
  /** Wait for the new keys. @param {import('../shortcuts.js').Shortcut} s */
  const record = (s) =>
    dialog(`Keys for “${s.label}”`, (close) => {
      const shown = h('kbd', { 'data-recorded': '' }, display(keysOf(s.id)));
      /** @type {string | null} */
      let combo = null;
      const input = h('input', {
        'aria-label': 'Press the new keys',
        placeholder: 'Press the new keys',
        readonly: true,
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          if (e.key === 'Tab') return;
          e.preventDefault();
          if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) return close(undefined);
          const c = comboOf(e);
          if (!c) return;
          combo = c;
          replace(shown, display(c));
        },
      });
      setTimeout(() => /** @type {HTMLInputElement} */ (input).focus());
      return h(
        'div',
        { class: 'form' },
        h(
          'p',
          { class: 'muted' },
          'Press the keys, then Save. A shortcut without Ctrl, ⌘ or Alt only works outside text fields.',
        ),
        input,
        h('p', null, 'New keys: ', shown),
        h(
          'footer',
          null,
          h('button', { type: 'button', class: 'ghost', onclick: () => close(undefined) }, 'Cancel'),
          h(
            'button',
            {
              type: 'button',
              onclick: () => {
                close(undefined);
                if (combo) void save({ ...shortcutChoices(), [s.id]: combo });
              },
            },
            'Save',
          ),
        ),
      );
    });
  const render = () => {
    const c = shortcutChoices();
    replace(
      body,
      h(
        'div',
        { class: 'grid-wrap' },
        h(
          'table',
          { class: 'grid', 'data-shortcuts': '' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Shortcut', 'Where', 'Keys', 'On', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            SHORTCUTS.map((s) => {
              const on = c[s.id] !== false;
              const changed = s.id in c;
              const toggle = h('input', {
                type: 'checkbox',
                checked: on,
                'aria-label': `${s.label}: on`,
                onchange: (/** @type {Event} */ e) => {
                  const next = { ...shortcutChoices() };
                  if (/** @type {HTMLInputElement} */ (e.target).checked) delete next[s.id];
                  else next[s.id] = false;
                  void save(next);
                },
              });
              return h(
                'tr',
                { 'data-shortcut': s.id },
                h('td', null, s.label),
                h('td', { class: 'muted' }, s.where),
                h('td', null, on ? h('kbd', null, display(keysOf(s.id))) : h('span', { class: 'muted' }, 'Off')),
                h('td', null, toggle),
                h(
                  'td',
                  { class: 'row-actions' },
                  on ? h('button', { class: 'ghost small', onclick: () => record(s) }, 'Change keys') : null,
                  changed
                    ? h(
                        'button',
                        {
                          class: 'ghost small',
                          onclick: () => {
                            const next = { ...shortcutChoices() };
                            delete next[s.id];
                            void save(next);
                          },
                        },
                        `Reset to ${display(s.keys)}`,
                      )
                    : null,
                ),
              );
            }),
          ),
        ),
      ),
    );
  };
  render();
  return h(
    'div',
    null,
    pageHeader('Account', null),
    accountTabs('shortcuts'),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Keyboard shortcuts'),
      h(
        'p',
        { class: 'muted' },
        member
          ? 'Kept on your account, so they follow you to any browser. Press ? anywhere to come back here.'
          : 'You are signed in without a team account, so these are kept in this browser only.',
      ),
      body,
    ),
    h(
      'div',
      { class: 'card', 'data-part': 'go-to' },
      h('h2', null, 'Go to a workspace'),
      h('p', { class: 'muted' }, `Press ${display(keysOf('goto'))}, then one of these letters.`),
      h(
        'div',
        { class: 'go-to-grid' },
        GO_TO.map(([k, label]) => h('div', null, h('kbd', null, k.toUpperCase()), ' ', label)),
      ),
    ),
  );
}

async function activityPage() {
  const list = h('div', { class: 'grid-wrap' });
  const more = h('div', { class: 'toolbar' });
  /** @type {any[]} */
  const rows = [];
  const render = () =>
    replace(
      list,
      rows.length
        ? h(
            'table',
            { class: 'grid', 'data-activity': '' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, 'When'),
                h('th', null, 'Action'),
                h('th', null, 'Target'),
                h('th', null, 'From'),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((e) =>
                h(
                  'tr',
                  { 'data-action': e.action, title: JSON.stringify(e.detail) },
                  h('td', null, when(e.at)),
                  h('td', null, h('code', null, e.action)),
                  h('td', null, e.target ?? ''),
                  h('td', null, e.ip ?? ''),
                ),
              ),
            ),
          )
        : empty('Nothing recorded yet.'),
    );
  /** @param {string | null} before */
  const load = async (before) => {
    const r = await api.get('/admin/v1/me/audit', before ? { before } : {});
    rows.push(...r.entries);
    render();
    replace(
      more,
      r.next
        ? h('button', { class: 'secondary', onclick: () => void load(r.next).catch(reportError) }, 'Older entries')
        : null,
    );
    return r;
  };
  const first = await load(null);
  return h(
    'div',
    null,
    pageHeader('Account', null, api.me?.member?.email ?? first.actor),
    accountTabs('activity'),
    h(
      'div',
      { class: 'card stack', 'data-card': 'activity' },
      h(
        'p',
        { class: 'muted' },
        'What you did in Studio and the admin API, as recorded in the audit log: sign-ins, tokens, settings and changes.',
      ),
      list,
      more,
    ),
  );
}

/**
 * An AI app asks to connect to the MCP server as this member (gap batch 7). Reached from the app
 * through /admin/v1/oauth/authorize; the member approves full or read-only access, or declines.
 */
export async function mcpConsentPage() {
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const error = q.get('error');
  const request = q.get('request');
  if (error || !request)
    return h(
      'div',
      null,
      pageHeader('Connect an app', null),
      h(
        'div',
        { class: 'card error-card' },
        h('h2', null, 'This connection can’t go ahead'),
        h('p', null, error ?? 'The request is missing.'),
      ),
    );
  if (api.me?.kind !== 'member')
    return h(
      'div',
      null,
      pageHeader('Connect an app', null),
      empty('Sign in as a team member (not with a token or the service key) to connect an app.'),
    );
  const info = await api.get('/admin/v1/me/mcp-authorize', { request });
  const readOnly = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'checkbox',
      name: 'read_only',
      checked: info.scope === 'mcp:read',
      disabled: info.scope === 'mcp:read',
    })
  );
  const decide = async (/** @type {boolean} */ approve) => {
    try {
      const r = await api.post('/admin/v1/me/mcp-authorize', { request, approve, read_only: readOnly.checked });
      location.href = r.redirect;
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader('Connect an app', null, api.me.member?.email),
    h(
      'div',
      { class: 'card consent' },
      h('h2', null, `${info.client.name} wants to use this project`),
      h(
        'p',
        null,
        info.client.kind === 'app'
          ? 'It will use this project’s admin API as you, '
          : 'It will use the MCP server as you, ',
        h('strong', null, api.me.member?.email),
        ` (${info.role.replace('_', ' ')}), and return to `,
        h('code', null, info.client.redirect_host),
        '.',
      ),
      info.client.client_uri ? h('p', { class: 'fine' }, 'App website: ', info.client.client_uri) : null,
      h('label', { class: 'check' }, readOnly, h('span', null, 'Read only: look, but change nothing')),
      h(
        'details',
        { open: info.client.kind === 'app' },
        h('summary', null, 'What it may do'),
        h('p', { class: 'fine' }, (readOnly.checked ? info.permissions.read_only : info.permissions.full).join(', ')),
      ),
      h(
        'p',
        { class: 'fine' },
        info.client.kind === 'app'
          ? 'Only connect apps you trust. You can disconnect it at any time from your account page.'
          : 'Only connect apps you trust. You can disconnect it at any time from your account page. Writes through MCP also depend on the server allowing them.',
      ),
      h(
        'div',
        { class: 'toolbar' },
        h('button', { onclick: () => decide(true) }, 'Allow'),
        h('button', { class: 'secondary', onclick: () => decide(false) }, 'Deny'),
      ),
    ),
  );
}

/** Your own access tokens (Account → Access tokens). */
async function accountTokensPage() {
  return h(
    'div',
    null,
    pageHeader('Account', null, api.me?.member?.email ?? api.me?.label),
    accountTabs('tokens'),
    await tokensSection({ mine: api.me?.kind === 'member', title: 'Your access tokens' }),
  );
}
