// @ts-check
import { api } from '../api.js';
import { activityCard } from './auth-audit.js';
import { authTabs } from './auth-security.js';
import { eraseUser, exportUser } from './auth-data.js';
import { confirmDialog, empty, formDialog, h, icon, openIfLinked, pageHeader, toast, when, emptyArt } from '../dom.js';
import { refresh, reportError } from '../main.js';

const PER_PAGE = 50;

/** @param {any} u */
function status(u) {
  if (u.banned_until && new Date(u.banned_until) > new Date()) return h('span', { class: 'badge bad' }, 'banned');
  if (u.is_anonymous) return h('span', { class: 'badge' }, 'anonymous');
  if (!u.email_confirmed_at && !u.phone_confirmed_at) {
    return h('span', { class: 'badge warn' }, u.invited_at ? 'invited' : 'unconfirmed');
  }
  return h('span', { class: 'badge good' }, 'active');
}

export async function authPage() {
  const page = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('page') ?? 1);
  const { users } = await api.get('/auth/v1/admin/users', { page, per_page: PER_PAGE });
  const search = /** @type {HTMLInputElement} */ (
    h('input', { type: 'search', placeholder: 'Search email, phone or id', 'aria-label': 'Search users' })
  );
  const tbody = h('tbody');
  /** @type {any[]} */
  let shown = users;
  let seq = 0;

  // Searching asks the server, so it covers every user, not just this page.
  const runSearch = async () => {
    const q = search.value.trim();
    const mine = ++seq;
    if (!q) shown = users;
    else {
      try {
        const r = await api.get('/auth/v1/admin/users', { filter: q, per_page: PER_PAGE });
        if (mine !== seq) return; // a newer search is on its way
        shown = r.users;
      } catch (e) {
        reportError(e);
        return;
      }
    }
    renderRows();
  };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;

  const renderRows = () => {
    tbody.replaceChildren(
      ...shown.map((/** @type {any} */ u) =>
        h(
          'tr',
          { class: 'clickable', onclick: () => (location.hash = `#/auth/${u.id}`) },
          h(
            'td',
            null,
            h('a', { href: `#/auth/${u.id}` }, u.email ?? u.phone ?? h('span', { class: 'null' }, 'anonymous')),
          ),
          h('td', null, status(u)),
          h('td', null, when(u.created_at)),
          h('td', null, when(u.last_sign_in_at)),
          h('td', null, h('code', { class: 'muted' }, u.id.slice(0, 8))),
        ),
      ),
    );
  };
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(runSearch, 250);
  });
  renderRows();

  const create = async () => {
    const v = await formDialog(
      'Create user',
      [
        { name: 'email', label: 'Email', type: 'email' },
        { name: 'phone', label: 'Phone (with country code)', type: 'tel', placeholder: '+14155550123' },
        { name: 'password', label: 'Password (optional: leave empty for code or link sign-in only)', type: 'password' },
        { name: 'confirm', label: 'Mark email and phone as confirmed', type: 'checkbox', value: true },
      ],
      'Create',
    );
    if (!v) return;
    try {
      await api.post('/auth/v1/admin/users', {
        email: v.email || undefined,
        phone: v.phone || undefined,
        password: v.password || undefined,
        email_confirm: v.confirm,
        phone_confirm: v.confirm,
      });
      toast('User created');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const invite = async () => {
    const v = await formDialog(
      'Invite user',
      [{ name: 'email', label: 'Email', type: 'email', required: true }],
      'Send invitation',
    );
    if (!v) return;
    try {
      await api.post('/auth/v1/invite', { email: v.email });
      toast(`Invitation sent to ${v.email}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  openIfLinked(create);
  return h(
    'div',
    null,
    pageHeader(
      'Authentication',
      [
        h('button', { class: 'secondary', onclick: invite }, 'Invite'),
        h('button', { onclick: create }, icon('plus'), 'Create user'),
      ],
      'Users of your project',
    ),
    authTabs('users'),
    h(
      'div',
      { class: 'toolbar' },
      search,
      h('span', { class: 'spacer' }),
      page > 1 ? h('a', { class: 'button secondary', href: `#/auth?page=${page - 1}` }, 'Previous') : null,
      users.length === PER_PAGE ? h('a', { class: 'button secondary', href: `#/auth?page=${page + 1}` }, 'Next') : null,
    ),
    users.length === 0
      ? emptyArt(
          'auth',
          'No users yet. Users, their sessions, linked identities and MFA factors are kept in the auth schema of your database.',
        )
      : h(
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
                ['User', 'Status', 'Created', 'Last sign-in', 'Id'].map((x) => h('th', null, x)),
              ),
            ),
            tbody,
          ),
        ),
  );
}

/** @param {string[]} params */
export async function userPage(params) {
  const id = params[0];
  const [u, sessions, devices] = await Promise.all([
    api.get(`/auth/v1/admin/users/${encodeURIComponent(id)}`),
    api.get(`/auth/v1/admin/users/${encodeURIComponent(id)}/sessions`).catch(() => []),
    api.get(`/auth/v1/admin/users/${encodeURIComponent(id)}/devices`).catch(() => []),
  ]);
  const banned = u.banned_until && new Date(u.banned_until) > new Date();

  const act = (/** @type {() => Promise<unknown>} */ fn, /** @type {string} */ msg) => async () => {
    try {
      await fn();
      toast(msg);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const ban = async () => {
    const v = await formDialog(
      'Ban user',
      [
        {
          name: 'hours',
          label: 'Duration',
          type: 'select',
          options: ['1', '24', '168', '720', '87600'],
          value: '24',
          hint: 'Hours. Banning also signs the user out everywhere.',
        },
      ],
      'Ban',
    );
    if (v)
      await act(() => api.put(`/auth/v1/admin/users/${id}`, { ban_duration: Number(v.hours) * 3600 }), 'User banned')();
  };

  const editMeta = async () => {
    const v = await formDialog('Edit metadata', [
      {
        name: 'user_metadata',
        label: 'user_metadata (editable by the user)',
        type: 'textarea',
        value: JSON.stringify(u.user_metadata, null, 2),
      },
      {
        name: 'app_metadata',
        label: 'app_metadata (only the service role can change it; safe for roles/plans)',
        type: 'textarea',
        value: JSON.stringify(u.app_metadata, null, 2),
      },
    ]);
    if (!v) return;
    try {
      await api.put(`/auth/v1/admin/users/${id}`, {
        user_metadata: JSON.parse(v.user_metadata || '{}'),
        app_metadata: JSON.parse(v.app_metadata || '{}'),
      });
      toast('Metadata saved');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const sendLink = async () => {
    try {
      const r = await api.post('/auth/v1/admin/generate_link', { type: 'recovery', email: u.email });
      toast(`Recovery link created (code ${r.email_otp}); copy it from the details below`);
      prompt('Recovery link (share it with the user over a trusted channel):', r.action_link);
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/auth' }, '← All users')),
    pageHeader(
      u.email ?? u.phone ?? 'Anonymous user',
      [
        u.email ? h('button', { class: 'secondary', onclick: sendLink }, 'Recovery link') : null,
        !banned && api.can('users:impersonate')
          ? h(
              'button',
              {
                class: 'secondary',
                onclick: async () => {
                  const v = await formDialog(
                    `Act as ${u.email ?? u.phone ?? 'this user'}`,
                    [
                      {
                        name: 'reason',
                        label: 'Reason (kept in the audit log)',
                        required: true,
                        placeholder: 'Support ticket #1234',
                      },
                      { name: 'minutes', label: 'For how many minutes', type: 'number', value: 15 },
                      {
                        name: 'write',
                        label: 'Allow changes (each is audited against you)',
                        type: 'checkbox',
                        value: false,
                      },
                    ],
                    'Start',
                  );
                  if (!v) return;
                  try {
                    const r = await api.post(`/auth/v1/admin/users/${id}/impersonate`, {
                      reason: v.reason,
                      minutes: Number(v.minutes),
                      read_only: !v.write,
                    });
                    api.setImpersonation({
                      id: r.id,
                      token: r.access_token,
                      email: u.email ?? u.phone ?? id,
                      userId: id,
                      expiresAt: r.expires_at,
                      readOnly: r.read_only,
                    });
                    toast(`Acting as ${u.email ?? id}: the table editor and storage now show what this user sees`);
                    location.hash = '#/tables';
                  } catch (e) {
                    reportError(e);
                  }
                },
              },
              'Act as user',
            )
          : null,
        !u.email_confirmed_at && u.email
          ? h(
              'button',
              {
                class: 'secondary',
                onclick: act(() => api.put(`/auth/v1/admin/users/${id}`, { email_confirm: true }), 'Email confirmed'),
              },
              'Confirm email',
            )
          : null,
        banned
          ? h(
              'button',
              {
                class: 'secondary',
                onclick: act(() => api.put(`/auth/v1/admin/users/${id}`, { ban_duration: 'none' }), 'User unbanned'),
              },
              'Unban',
            )
          : h('button', { class: 'warn', onclick: ban }, 'Ban'),
        api.can('data:read')
          ? h(
              'button',
              { class: 'secondary', 'data-action': 'export-user', onclick: () => exportUser(id) },
              'Export data',
            )
          : null,
        api.can('data:write') && api.can('users:write') && api.can('storage:write')
          ? h('button', { class: 'danger', 'data-action': 'erase-user', onclick: () => eraseUser(id) }, 'Erase user')
          : null,
        h(
          'button',
          {
            class: 'danger',
            onclick: async () => {
              if (await confirmDialog(`Delete ${u.email ?? 'this user'} and everything that cascades from them?`)) {
                // Leave the page instead of refreshing it: the record no longer exists.
                try {
                  await api.del(`/auth/v1/admin/users/${id}`);
                  toast('User deleted');
                  location.hash = '#/auth';
                } catch (e) {
                  reportError(e);
                }
              }
            },
          },
          icon('trash'),
          'Delete',
        ),
      ],
      status(u),
    ),
    h(
      'section',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Details'),
        h(
          'dl',
          { class: 'kv' },
          ...[
            ['Id', h('code', null, u.id)],
            ['Email confirmed', when(u.email_confirmed_at)],
            ...(u.phone
              ? [
                  ['Phone', u.phone],
                  ['Phone confirmed', when(u.phone_confirmed_at)],
                ]
              : []),
            ['Created', when(u.created_at)],
            ['Last sign-in', when(u.last_sign_in_at)],
            ['Banned until', u.banned_until ? new Date(u.banned_until).toLocaleString() : '—'],
          ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
        ),
      ),
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'row-between' },
          h('h2', null, 'Metadata'),
          h('button', { class: 'ghost', onclick: editMeta }, icon('edit'), 'Edit'),
        ),
        h('h3', null, 'user_metadata'),
        h('pre', null, JSON.stringify(u.user_metadata, null, 2)),
        h('h3', null, 'app_metadata'),
        h('pre', null, JSON.stringify(u.app_metadata, null, 2)),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Sign-in methods'),
        u.identities.length === 0 && !u.email && !u.phone
          ? empty('None')
          : h(
              'ul',
              { class: 'plain' },
              u.email ? h('li', null, h('span', { class: 'badge' }, 'email'), ' ', u.email) : null,
              u.phone ? h('li', null, h('span', { class: 'badge' }, 'phone'), ' ', u.phone) : null,
              u.identities.map((/** @type {any} */ i) =>
                h(
                  'li',
                  null,
                  h('span', { class: 'badge' }, i.provider),
                  ' ',
                  i.email ?? '',
                  h('span', { class: 'muted' }, ` · last used ${when(i.last_sign_in_at)}`),
                ),
              ),
            ),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'MFA factors'),
        u.factors.length === 0
          ? empty('No MFA factors.')
          : h(
              'ul',
              { class: 'plain' },
              u.factors.map((/** @type {any} */ f) =>
                h(
                  'li',
                  { class: 'row-between' },
                  h(
                    'span',
                    null,
                    h('span', { class: ['badge', f.status === 'verified' ? 'good' : 'warn'] }, f.status),
                    ' ',
                    f.friendly_name ?? 'TOTP',
                    h('span', { class: 'muted' }, ` · added ${when(f.created_at)}`),
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost',
                      onclick: async () => {
                        if (
                          await confirmDialog(
                            'Remove this MFA factor? Use this when the user lost their device.',
                            'Remove',
                          )
                        ) {
                          await act(() => api.del(`/auth/v1/admin/users/${id}/factors/${f.id}`), 'Factor removed')();
                        }
                      },
                    },
                    'Remove',
                  ),
                ),
              ),
            ),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Passkeys'),
        (u.passkeys ?? []).length === 0
          ? empty('No passkeys.')
          : h(
              'ul',
              { class: 'plain' },
              u.passkeys.map((/** @type {any} */ p) =>
                h(
                  'li',
                  { class: 'row-between' },
                  h(
                    'span',
                    null,
                    h('span', { class: 'badge' }, p.device_type === 'multiDevice' ? 'synced' : 'device-bound'),
                    ' ',
                    p.friendly_name ?? 'Passkey',
                    h('span', { class: 'muted' }, ` · added ${when(p.created_at)} · last used ${when(p.last_used_at)}`),
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost',
                      'aria-label': `Remove passkey ${p.friendly_name ?? ''}`,
                      onclick: async () => {
                        if (
                          await confirmDialog('Remove this passkey? Use this when the user lost the device.', 'Remove')
                        ) {
                          await act(() => api.del(`/auth/v1/admin/users/${id}/passkeys/${p.id}`), 'Passkey removed')();
                        }
                      },
                    },
                    'Remove',
                  ),
                ),
              ),
            ),
      ),
    ),
    sessionsCard(id, sessions, act),
    devicesCard(id, devices, act),
    activityCard(id),
  );
}

/** A browser and system from a user agent string, for people rather than parsers. @param {string | null} ua */
export function describeDevice(ua) {
  if (!ua) return 'Unknown device';
  const browser =
    /Edg\/(\d+)/.exec(ua)?.[0].replace('Edg/', 'Edge ') ??
    /OPR\/(\d+)/.exec(ua)?.[0].replace('OPR/', 'Opera ') ??
    /Firefox\/(\d+)/.exec(ua)?.[0].replace('/', ' ') ??
    (/Chrome\/(\d+)/.exec(ua)?.[0].replace('/', ' ') ||
      (/Version\/(\d+).*Safari/.exec(ua) ? `Safari ${/Version\/(\d+)/.exec(ua)?.[1]}` : null)) ??
    /^(\w[\w-]*)\/[\d.]+/.exec(ua)?.[1] ??
    'Unknown browser';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  return os ? `${browser} on ${os}` : browser;
}

/**
 * The devices a user signed in from (device trust): when first and last seen, from where, and how
 * many sessions each holds. Signing a device out ends those sessions and forgets the device.
 * @param {string} id @param {any[]} devices @param {(fn: () => Promise<unknown>, msg: string) => () => Promise<void>} act
 */
function devicesCard(id, devices, act) {
  return h(
    'section',
    { class: 'card' },
    h('h2', null, 'Devices ', h('span', { class: 'badge' }, String(devices.length))),
    devices.length === 0
      ? h('p', { class: 'muted' }, 'No devices on record.')
      : h(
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
                ['Device', 'Last IP address', 'First seen', 'Last seen', 'Sessions', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              devices.map((d) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    { title: d.user_agent ?? '' },
                    describeDevice(d.user_agent),
                    ' ',
                    d.identified
                      ? h('span', { class: 'badge good', title: 'The app sent a device id' }, 'identified')
                      : h('span', { class: 'badge', title: 'Told apart by its user agent only' }, 'by user agent'),
                  ),
                  h('td', null, d.ip ? h('code', null, d.ip) : '—'),
                  h('td', null, when(d.first_seen_at)),
                  h('td', null, when(d.last_seen_at)),
                  h('td', null, String(d.sessions)),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h(
                      'button',
                      {
                        class: 'danger-ghost small',
                        onclick: act(
                          () => api.del(`/auth/v1/admin/users/${encodeURIComponent(id)}/devices/${d.id}`),
                          'Device signed out',
                        ),
                      },
                      'Sign out device',
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
    h(
      'p',
      { class: 'fine' },
      'Signing a device out ends all its sessions and forgets it: the next sign-in from it counts as a new device.',
    ),
  );
}

/**
 * A user's active sessions, with device, address, assurance level and activity (AUTH-24).
 * @param {string} id @param {any[]} sessions @param {(fn: () => Promise<unknown>, msg: string) => () => Promise<void>} act
 */
function sessionsCard(id, sessions, act) {
  return h(
    'section',
    { class: 'card' },
    h('h2', null, 'Sessions ', h('span', { class: 'badge' }, String(sessions.length))),
    sessions.length === 0
      ? h('p', { class: 'muted' }, 'No active sessions.')
      : h(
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
                ['Device', 'IP address', 'Level', 'Signed in', 'Last active', 'Expires', ''].map((x) =>
                  h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              sessions.map((x) =>
                h(
                  'tr',
                  null,
                  h('td', { title: x.user_agent ?? '' }, describeDevice(x.user_agent)),
                  h('td', null, x.ip ? h('code', null, x.ip) : '—'),
                  h(
                    'td',
                    null,
                    h('span', { class: ['badge', x.aal === 'aal2' && 'good'] }, x.aal === 'aal2' ? 'MFA' : 'password'),
                  ),
                  h('td', null, when(x.created_at)),
                  h('td', null, when(x.refreshed_at)),
                  h('td', null, when(x.expires_at)),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h(
                      'button',
                      {
                        class: 'danger-ghost small',
                        onclick: act(
                          () => api.del(`/auth/v1/admin/users/${encodeURIComponent(id)}/sessions/${x.id}`),
                          'Session ended',
                        ),
                      },
                      'End session',
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
    h(
      'p',
      { class: 'fine' },
      'Ending a session signs that device out at once: its access token stops working immediately.',
    ),
  );
}
