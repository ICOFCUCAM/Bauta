// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, toast, when, copyText } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { oauthAppsSection } from './oauth-apps.js';
import { tokensSection } from './tokens.js';
import { scimSection } from './scim.js';

/** @param {string} text */
const copy = (text) => void copyText(text);

/**
 * Access tokens: scoped, expiring credentials for people and automation (design 02).
 */
export async function accessPage() {
  const manage = api.can('access:manage');
  const [{ roles, permissions }, tokens, members, apps, custom, scim] = await Promise.all([
    api.get('/admin/v1/tokens'),
    tokensSection({ title: manage ? 'Access tokens' : 'Your access tokens' }),
    manage ? api.get('/admin/v1/members') : Promise.resolve(null),
    manage ? oauthAppsSection() : Promise.resolve(null),
    api.get('/admin/v1/roles'),
    manage ? scimSection() : Promise.resolve(null),
  ]);

  const invite = async () => {
    const v = await formDialog(
      'Invite a team member',
      [
        { name: 'email', label: 'Email', type: 'email', required: true },
        {
          name: 'role',
          label: 'Role',
          type: 'select',
          options: Object.keys(roles).filter(
            (r) => r !== 'owner' || api.me?.member?.role === 'owner' || api.me?.kind === 'service_key',
          ),
          value: 'developer',
        },
      ],
      'Invite',
    );
    if (!v) return;
    try {
      const m = await api.post('/admin/v1/members', v);
      await dialog('Invitation created', (close) =>
        h(
          'div',
          { class: 'stack' },
          h(
            'p',
            null,
            m.email_sent
              ? `An email with this link was sent to ${m.email}. It works once, for 7 days.`
              : `Email isn't set up (SMTP_URL), so send ${m.email} this link yourself. It works once, for 7 days, and isn't shown again.`,
          ),
          h(
            'div',
            { class: 'copy-row' },
            h('code', { class: 'key' }, m.invite_url),
            h('button', { class: 'ghost', onclick: () => copy(m.invite_url) }, 'Copy'),
          ),
          h('div', { class: 'actions' }, h('button', { onclick: () => close(true) }, 'Done')),
        ),
      );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const act = (/** @type {() => Promise<unknown>} */ fn, /** @type {string} */ msg) => async () => {
    try {
      await fn();
      toast(msg);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const membersSection = (/** @type {any[]} */ list, /** @type {Record<string, string[]>} */ roleSets) =>
    h(
      'section',
      { class: 'stack', 'aria-labelledby': 'members-title' },
      h('h2', { id: 'members-title', class: 'section-title' }, 'Team members'),
      list.length
        ? h(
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
                  ['Member', 'Role', 'Status', 'Two-factor', 'Last sign-in', ''].map((c) => h('th', null, c)),
                ),
              ),
              h(
                'tbody',
                null,
                list.map((m) => {
                  const self = api.me?.member?.id === m.id;
                  return h(
                    'tr',
                    null,
                    h(
                      'td',
                      null,
                      h('strong', null, m.name ?? m.email),
                      m.name ? h('div', { class: 'fine' }, m.email) : null,
                    ),
                    h(
                      'td',
                      null,
                      self
                        ? h('span', { class: 'badge' }, m.role.replace('_', ' '))
                        : h(
                            'select',
                            {
                              'aria-label': `Role of ${m.email}`,
                              onchange: (/** @type {Event} */ e) =>
                                act(
                                  () =>
                                    api.patch(`/admin/v1/members/${m.id}`, {
                                      role: /** @type {HTMLSelectElement} */ (e.target).value,
                                    }),
                                  'Role changed',
                                )(),
                            },
                            Object.keys(roleSets).map((r) =>
                              h('option', { value: r, selected: r === m.role }, r.replace('_', ' ')),
                            ),
                          ),
                    ),
                    h(
                      'td',
                      null,
                      h(
                        'span',
                        {
                          class: [
                            'badge',
                            { active: 'good', invited: 'warn', disabled: 'bad' }[/** @type {'active'} */ (m.status)],
                          ],
                        },
                        m.status === 'invited' && m.invite_expires_at
                          ? `invited, until ${when(m.invite_expires_at)}`
                          : m.status,
                      ),
                    ),
                    h(
                      'td',
                      null,
                      m.mfa ? h('span', { class: 'badge good' }, 'on') : h('span', { class: 'badge' }, 'off'),
                    ),
                    h('td', null, m.last_sign_in_at ? when(m.last_sign_in_at) : 'never'),
                    h(
                      'td',
                      { class: 'row-actions' },
                      self
                        ? h('span', { class: 'fine' }, 'you')
                        : [
                            m.status === 'invited'
                              ? h('button', { class: 'ghost', onclick: () => resend(m) }, 'Resend invite')
                              : h(
                                  'button',
                                  {
                                    class: 'ghost',
                                    onclick: act(
                                      () =>
                                        api.patch(`/admin/v1/members/${m.id}`, {
                                          status: m.status === 'disabled' ? 'active' : 'disabled',
                                        }),
                                      m.status === 'disabled' ? 'Member enabled' : 'Member disabled',
                                    ),
                                  },
                                  m.status === 'disabled' ? 'Enable' : 'Disable',
                                ),
                            m.mfa
                              ? h(
                                  'button',
                                  {
                                    class: 'ghost',
                                    onclick: async () => {
                                      if (
                                        await confirmDialog(
                                          `Reset two-factor authentication for ${m.email}? Use this when they lost their device.`,
                                          'Reset',
                                        )
                                      )
                                        await act(
                                          () => api.post(`/admin/v1/members/${m.id}/reset-mfa`, {}),
                                          'Two-factor reset',
                                        )();
                                    },
                                  },
                                  'Reset 2FA',
                                )
                              : null,
                            h(
                              'button',
                              {
                                class: 'ghost',
                                'aria-label': `Remove ${m.email}`,
                                onclick: async () => {
                                  if (
                                    await confirmDialog(
                                      `Remove ${m.email}? Their sessions and tokens stop at once.`,
                                      'Remove',
                                    )
                                  )
                                    await act(() => api.del(`/admin/v1/members/${m.id}`), 'Member removed')();
                                },
                              },
                              icon('trash'),
                            ),
                          ],
                    ),
                  );
                }),
              ),
            ),
          )
        : empty(
            'No team members yet. Invite people so each has their own sign-in, role and two-factor authentication.',
          ),
    );

  const resend = async (/** @type {any} */ m) => {
    try {
      const r = await api.post('/admin/v1/members', { email: m.email, role: m.role });
      copy(r.invite_url);
      toast(r.email_sent ? 'Invitation sent again' : 'New invitation link copied');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    pageHeader(
      'Access',
      h(
        'div',
        { class: 'toolbar' },
        manage ? h('button', { class: 'secondary', onclick: invite }, icon('plus'), 'Invite member') : null,
      ),
      [
        'Team members, custom roles, and scoped, expiring tokens for people and automation. Sensitive operations can need a second person: see ',
        h('a', { href: '#/privileged' }, 'Privileged access'),
        '. To sign members in to other projects with this one, see ',
        h('a', { href: '#/organisation' }, 'Organisation'),
        '.',
      ],
    ),
    members ? membersSection(members, roles) : null,
    rolesSection(custom, permissions, manage),
    scim,
    tokens,
    apps,
  );
}

/**
 * Custom roles (transformation plan, phase D2): built from the permission list.
 * @param {{ roles: any[]; excluded: string[] }} custom
 * @param {{ name: string; description: string }[]} permissions
 * @param {boolean} manage
 */
function rolesSection(custom, permissions, manage) {
  const allowed = permissions.filter((p) => !custom.excluded.includes(p.name));
  /** @param {any} [role] */
  const edit = async (role) => {
    const v = await formDialog(
      role ? `Edit ${role.name}` : 'New role',
      [
        ...(role
          ? []
          : [
              {
                name: 'name',
                label: 'Name',
                required: true,
                placeholder: 'support',
                hint: 'Lowercase letters, digits and _',
              },
            ]),
        { name: 'description', label: 'Description', value: role?.description ?? '' },
        ...allowed.map((p) => ({
          name: `perm:${p.name}`,
          label: `${p.name} — ${p.description}`,
          type: 'checkbox',
          value: role ? role.permissions.includes(p.name) : false,
        })),
      ],
      role ? 'Save' : 'Create role',
      {
        intro: `Choose what members with this role can do. ${custom.excluded.join(' and ')} stay with owners and admins.`,
        validate: (x) =>
          Object.entries(x).some(([k, val]) => k.startsWith('perm:') && val)
            ? undefined
            : 'Choose at least one permission.',
      },
    );
    if (!v) return;
    const perms = Object.entries(v)
      .filter(([k, val]) => k.startsWith('perm:') && val)
      .map(([k]) => k.slice(5));
    try {
      if (role) await api.patch(`/admin/v1/roles/${role.name}`, { description: v.description, permissions: perms });
      else await api.post('/admin/v1/roles', { name: v.name, description: v.description, permissions: perms });
      toast(role ? 'Role saved' : 'Role created');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    { class: 'card custom-roles' },
    h(
      'div',
      { class: 'row spread' },
      h('h2', null, 'Custom roles'),
      manage ? h('button', { class: 'secondary small', onclick: () => edit() }, icon('plus'), 'New role') : null,
    ),
    h('p', { class: 'muted' }, 'Roles built from BautaBase’s permissions, assigned to members like the built-in ones.'),
    custom.roles.length
      ? h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Role', 'Permissions', 'Members', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            custom.roles.map((r) =>
              h(
                'tr',
                null,
                h(
                  'td',
                  null,
                  h('strong', null, r.name),
                  r.description ? h('div', { class: 'muted fine' }, r.description) : null,
                ),
                h(
                  'td',
                  null,
                  r.permissions.map((/** @type {string} */ p) => h('code', { class: 'tag' }, p)),
                ),
                h('td', null, String(r.members)),
                h(
                  'td',
                  null,
                  manage
                    ? [
                        h('button', { class: 'ghost small', onclick: () => edit(r) }, 'Edit'),
                        h(
                          'button',
                          {
                            class: 'ghost small',
                            onclick: async () => {
                              if (!(await confirmDialog(`Delete the role ${r.name}?`, 'Delete'))) return;
                              try {
                                await api.del(`/admin/v1/roles/${r.name}`);
                                toast('Role deleted');
                                await refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Delete',
                        ),
                      ]
                    : null,
                ),
              ),
            ),
          ),
        )
      : empty('No custom roles yet.'),
  );
}
