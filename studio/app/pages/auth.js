// @ts-check
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, icon, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

const PER_PAGE = 50;

/** @param {any} u */
function status(u) {
  if (u.banned_until && new Date(u.banned_until) > new Date()) return h('span', { class: 'badge bad' }, 'banned');
  if (u.is_anonymous) return h('span', { class: 'badge' }, 'anonymous');
  if (!u.email_confirmed_at) return h('span', { class: 'badge warn' }, u.invited_at ? 'invited' : 'unconfirmed');
  return h('span', { class: 'badge good' }, 'active');
}

export async function authPage() {
  const page = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('page') ?? 1);
  const { users } = await api.get('/auth/v1/admin/users', { page, per_page: PER_PAGE });
  const search = /** @type {HTMLInputElement} */ (
    h('input', { type: 'search', placeholder: 'Search email or id', 'aria-label': 'Search users' })
  );
  const tbody = h('tbody');

  const renderRows = () => {
    const q = search.value.trim().toLowerCase();
    const shown = users.filter(
      (/** @type {any} */ u) => !q || (u.email ?? '').toLowerCase().includes(q) || u.id.includes(q),
    );
    tbody.replaceChildren(
      ...shown.map((/** @type {any} */ u) =>
        h(
          'tr',
          { class: 'clickable', onclick: () => (location.hash = `#/auth/${u.id}`) },
          h('td', null, h('a', { href: `#/auth/${u.id}` }, u.email ?? h('span', { class: 'null' }, 'anonymous'))),
          h('td', null, status(u)),
          h('td', null, when(u.created_at)),
          h('td', null, when(u.last_sign_in_at)),
          h('td', null, h('code', { class: 'muted' }, u.id.slice(0, 8))),
        ),
      ),
    );
  };
  search.addEventListener('input', renderRows);
  renderRows();

  const create = async () => {
    const v = await formDialog(
      'Create user',
      [
        { name: 'email', label: 'Email', type: 'email', required: true },
        { name: 'password', label: 'Password (optional: leave empty for magic-link only)', type: 'password' },
        { name: 'confirm', label: 'Mark email as confirmed', type: 'checkbox', value: true },
      ],
      'Create',
    );
    if (!v) return;
    try {
      await api.post('/auth/v1/admin/users', {
        email: v.email,
        password: v.password || undefined,
        email_confirm: v.confirm,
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
    h(
      'div',
      { class: 'toolbar' },
      search,
      h('span', { class: 'spacer' }),
      page > 1 ? h('a', { class: 'button secondary', href: `#/auth?page=${page - 1}` }, 'Previous') : null,
      users.length === PER_PAGE ? h('a', { class: 'button secondary', href: `#/auth?page=${page + 1}` }, 'Next') : null,
    ),
    users.length === 0
      ? empty('No users yet.')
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
                ['Email', 'Status', 'Created', 'Last sign-in', 'Id'].map((x) => h('th', null, x)),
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
  const u = await api.get(`/auth/v1/admin/users/${encodeURIComponent(id)}`);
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
      u.email ?? 'Anonymous user',
      [
        u.email ? h('button', { class: 'secondary', onclick: sendLink }, 'Recovery link') : null,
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
        h(
          'button',
          {
            class: 'danger',
            onclick: async () => {
              if (await confirmDialog(`Delete ${u.email ?? 'this user'} and everything that cascades from them?`)) {
                await act(() => api.del(`/auth/v1/admin/users/${id}`), 'User deleted')();
                location.hash = '#/auth';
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
        u.identities.length === 0 && !u.email
          ? empty('None')
          : h(
              'ul',
              { class: 'plain' },
              u.email ? h('li', null, h('span', { class: 'badge' }, 'email'), ' ', u.email) : null,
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
    ),
  );
}
