// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, toast, when, copyText } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { oauthAppsSection } from './oauth-apps.js';
import { tokensSection } from './tokens.js';

/** @param {string} text */
const copy = (text) => void copyText(text);

/**
 * Access tokens: scoped, expiring credentials for people and automation (design 02).
 */
export async function accessPage() {
  const manage = api.can('access:manage');
  const [{ roles }, tokens, members, apps] = await Promise.all([
    api.get('/admin/v1/tokens'),
    tokensSection({ title: manage ? 'Access tokens' : 'Your access tokens' }),
    manage ? api.get('/admin/v1/members') : Promise.resolve(null),
    manage ? oauthAppsSection() : Promise.resolve(null),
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
      'Team members, and scoped, expiring tokens for people and automation',
    ),
    members ? membersSection(members, roles) : null,
    tokens,
    apps,
  );
}
