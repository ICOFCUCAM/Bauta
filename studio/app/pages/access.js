// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, toast, when, copyText } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { oauthAppsSection } from './oauth-apps.js';

/** @param {string} text */
const copy = (text) => void copyText(text);

/**
 * Access tokens: scoped, expiring credentials for people and automation (design 02).
 */
export async function accessPage() {
  const manage = api.can('access:manage');
  const [{ tokens, permissions, roles }, members, apps] = await Promise.all([
    api.get('/admin/v1/tokens'),
    manage ? api.get('/admin/v1/members') : Promise.resolve(null),
    manage ? oauthAppsSection() : Promise.resolve(null),
  ]);
  const active = tokens.filter((/** @type {any} */ t) => !t.revoked_at && Date.parse(t.expires_at) > Date.now());
  const inactive = tokens.filter((/** @type {any} */ t) => !active.includes(t));

  const create = async () => {
    /** @type {Set<string>} */
    const chosen = new Set(roles.developer.filter((/** @type {string} */ p) => api.can(p)));
    const boxes = permissions.map((/** @type {{ name: string; description: string }} */ p) =>
      h(
        'label',
        { class: 'check' },
        h('input', {
          type: 'checkbox',
          name: p.name,
          checked: chosen.has(p.name),
          disabled: !api.can(p.name),
          onchange: (/** @type {Event} */ e) => {
            if (/** @type {HTMLInputElement} */ (e.target).checked) chosen.add(p.name);
            else chosen.delete(p.name);
          },
        }),
        h('code', null, p.name),
        h('span', { class: 'muted' }, ` ${p.description}`),
      ),
    );
    const setRole = (/** @type {string} */ role) => {
      chosen.clear();
      for (const p of roles[role]) if (api.can(p)) chosen.add(p);
      for (const b of boxes) {
        const input = /** @type {HTMLInputElement} */ (b.querySelector('input'));
        input.checked = chosen.has(input.name);
      }
    };
    const name = /** @type {HTMLInputElement} */ (
      h('input', { name: 'name', required: true, placeholder: 'e.g. ci-deploy or alice-laptop', maxlength: 64 })
    );
    const days = /** @type {HTMLSelectElement} */ (
      h(
        'select',
        { name: 'days' },
        [7, 30, 90, 180, 365].map((d) => h('option', { value: String(d), selected: d === 90 }, `${d} days`)),
      )
    );
    const result = await dialog('New access token', (close) =>
      h(
        'form',
        {
          class: 'form',
          onsubmit: (/** @type {Event} */ e) => {
            e.preventDefault();
            close({ name: name.value.trim(), days: Number(days.value) });
          },
        },
        h('label', null, h('span', null, 'Name'), name),
        h('label', null, h('span', null, 'Expires after'), days),
        h(
          'div',
          null,
          h('span', null, 'Start from a role: '),
          Object.keys(roles).map((r) =>
            h('button', { type: 'button', class: 'ghost', onclick: () => setRole(r) }, r.replace('_', ' ')),
          ),
        ),
        h('fieldset', { class: 'perm-list' }, h('legend', null, 'Permissions'), boxes),
        h('p', { class: 'fine' }, 'You can only grant permissions you have. Give each token only what its job needs.'),
        h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', class: 'ghost', onclick: () => close(undefined) }, 'Cancel'),
          h('button', { type: 'submit' }, 'Create token'),
        ),
      ),
    );
    if (!result) return;
    if (!chosen.size) return reportError(new Error('Choose at least one permission'));
    try {
      const t = await api.post('/admin/v1/tokens', {
        name: result.name,
        scopes: [...chosen],
        expires_in_days: result.days,
      });
      await dialog('Copy your new token', (close) =>
        h(
          'div',
          { class: 'stack' },
          h('p', null, 'This is the only time the token is shown. Store it in your password manager or secret store.'),
          h(
            'div',
            { class: 'copy-row' },
            h('code', { class: 'key' }, t.token),
            h('button', { class: 'ghost', onclick: () => copy(t.token) }, 'Copy'),
          ),
          h('div', { class: 'actions' }, h('button', { onclick: () => close(true) }, 'Done')),
        ),
      );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const revoke = async (/** @type {any} */ t) => {
    if (!(await confirmDialog(`Revoke ${t.name}? Anything using it stops working at once.`, 'Revoke'))) return;
    try {
      await api.del(`/admin/v1/tokens/${t.id}`);
      toast('Token revoked');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const row = (/** @type {any} */ t, /** @type {boolean} */ live) =>
    h(
      'tr',
      null,
      h('td', null, h('strong', null, t.name), h('div', null, h('code', { class: 'fine' }, `${t.prefix}…`))),
      h(
        'td',
        { class: 'perm-cell' },
        t.scopes.length === permissions.length
          ? h('span', { class: 'badge warn' }, 'every permission')
          : t.scopes.map((/** @type {string} */ s) => h('span', { class: 'badge' }, s)),
      ),
      h(
        'td',
        null,
        t.last_used_at ? `${when(t.last_used_at)}${t.last_used_ip ? ` from ${t.last_used_ip}` : ''}` : 'never',
      ),
      h(
        'td',
        null,
        t.revoked_at
          ? h('span', { class: 'badge bad' }, `revoked ${when(t.revoked_at)}`)
          : Date.parse(t.expires_at) <= Date.now()
            ? h('span', { class: 'badge' }, 'expired')
            : `expires ${when(t.expires_at)}`,
      ),
      h('td', { class: 'fine' }, t.created_by),
      h(
        'td',
        { class: 'row-actions' },
        live
          ? h(
              'button',
              { class: 'ghost', 'aria-label': `Revoke ${t.name}`, onclick: () => revoke(t) },
              icon('trash'),
              'Revoke',
            )
          : null,
      ),
    );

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

  const table = (/** @type {any[]} */ list, /** @type {boolean} */ live) =>
    h(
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
            ['Name', 'Permissions', 'Last used', 'Status', 'Created by', ''].map((c) => h('th', null, c)),
          ),
        ),
        h(
          'tbody',
          null,
          list.map((t) => row(t, live)),
        ),
      ),
    );

  return h(
    'div',
    null,
    pageHeader(
      'Access',
      h(
        'div',
        { class: 'toolbar' },
        manage ? h('button', { class: 'secondary', onclick: invite }, icon('plus'), 'Invite member') : null,
        h('button', { onclick: create }, icon('plus'), 'New access token'),
      ),
      'Team members, and scoped, expiring tokens for people and automation',
    ),
    members ? membersSection(members, roles) : null,
    h('h2', { class: 'section-title' }, manage ? 'Access tokens' : 'Your access tokens'),
    h(
      'p',
      { class: 'muted' },
      'Give every script its own token with only the permissions it needs. Tokens work wherever the service key does, are named in the audit log, and can be revoked on their own. A member’s tokens never do more than the member’s role allows.',
    ),
    active.length ? table(active, true) : empty('No active tokens. Create one for each person or automation.'),
    inactive.length
      ? h(
          'details',
          { class: 'card' },
          h('summary', null, `Revoked and expired (${inactive.length})`),
          table(inactive, false),
        )
      : null,
    apps,
  );
}
