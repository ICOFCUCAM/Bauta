// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, formDialog, h, icon, toast, when, copyText } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * Provisioning (SCIM 2.0, M6.15): tokens an identity provider uses to keep the project's users or
 * Studio members in step with its directory, and which group gives a member which role.
 */
export async function scimSection() {
  const [tokens, map] = await Promise.all([api.get('/admin/v1/scim/tokens'), api.get('/admin/v1/scim/role-mappings')]);
  const origin = location.origin;

  const create = async () => {
    const v = await formDialog(
      'New SCIM token',
      [
        { name: 'name', label: 'Name', required: true, placeholder: 'Okta' },
        {
          name: 'target',
          label: 'Provisions',
          type: 'select',
          options: ['members', 'users'],
          value: 'members',
          hint: 'members: Studio members (roles from the mappings below). users: the project’s users (auth.users).',
        },
      ],
      'Create token',
    );
    if (!v) return;
    try {
      const t = await api.post('/admin/v1/scim/tokens', v);
      await dialog('SCIM token created', (close) =>
        h(
          'div',
          { class: 'stack' },
          h('p', null, 'Give your identity provider these two values. The token is shown only now.'),
          h('dl', { class: 'kv' }, h('dt', null, 'Base URL'), h('dd', null, h('code', null, origin + t.base_url))),
          h(
            'dl',
            { class: 'kv' },
            h('dt', null, 'Token'),
            h('dd', null, h('code', { 'data-scim-token': '' }, t.token)),
          ),
          h(
            'div',
            { class: 'toolbar' },
            h('button', { class: 'secondary', onclick: () => void copyText(t.token) }, icon('copy'), 'Copy token'),
            h('button', { onclick: () => close() }, 'Done'),
          ),
        ),
      );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const editMappings = async () => {
    /** @type {{group_name: string, role: string, precedence: number}[]} */
    const current = map.mappings;
    const v = await formDialog(
      'Group → role',
      [
        {
          name: 'text',
          label: 'One mapping per line: group, role, precedence',
          type: 'textarea',
          value: current.map((m) => `${m.group_name}, ${m.role}, ${m.precedence}`).join('\n'),
          hint: `The lowest precedence wins. "*" is the role of a member in no mapped group (read_only if unset). Roles: ${map.roles.join(', ')}. Owners are never set by a group.`,
        },
      ],
      'Save mappings',
    );
    if (!v) return;
    const mappings = String(v.text)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [group_name, role, precedence] = l.split(',').map((x) => x.trim());
        return { group_name, role, ...(precedence ? { precedence: Number(precedence) } : {}) };
      });
    try {
      const r = await api.put('/admin/v1/scim/role-mappings', { mappings });
      toast(r.roles_changed ? `Saved: ${r.roles_changed} members' roles changed` : 'Saved');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'section',
    { class: 'stack', 'data-section': 'scim' },
    h('h2', { class: 'section-title' }, 'Provisioning (SCIM)'),
    h(
      'p',
      { class: 'muted' },
      'An identity provider (Okta, Entra ID, OneLogin, JumpCloud) creates, changes and removes people here as they change in its directory. Members it adds are invited until their first single sign-on; their role comes from the mappings below, never from the provider. Owners are not changed by SCIM.',
    ),
    h(
      'div',
      { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => void create() }, icon('plus'), 'New SCIM token'),
    ),
    tokens.length
      ? h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'data-scim-tokens': '' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Name', 'Provisions', 'Created', 'Last used', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              tokens.map((/** @type {any} */ t) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('strong', null, t.name), h('div', { class: 'fine' }, `by ${t.created_by}`)),
                  h('td', null, t.target === 'users' ? 'Project users' : 'Studio members'),
                  h('td', null, when(t.created_at)),
                  h('td', null, t.last_used_at ? when(t.last_used_at) : 'Never'),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h(
                      'button',
                      {
                        class: 'ghost danger',
                        'aria-label': `Revoke ${t.name}`,
                        onclick: async () => {
                          if (
                            !(await confirmDialog(
                              `Revoke ${t.name}? The identity provider stops provisioning at once.`,
                              'Revoke',
                            ))
                          )
                            return;
                          try {
                            await api.del(`/admin/v1/scim/tokens/${t.id}`);
                            toast('Token revoked');
                            refresh();
                          } catch (e) {
                            reportError(e);
                          }
                        },
                      },
                      'Revoke',
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'fine' }, 'No SCIM tokens yet.'),
    h('h3', null, 'Member roles from groups'),
    h(
      'div',
      { class: 'grid-wrap' },
      h(
        'table',
        { class: 'grid', 'data-scim-mappings': '' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            ['Group', 'Role', 'Precedence', 'Members now'].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          map.mappings.length
            ? map.mappings.map((/** @type {any} */ m) =>
                h(
                  'tr',
                  null,
                  h('td', null, m.group_name === '*' ? 'Everyone else (*)' : m.group_name),
                  h('td', null, m.role.replace('_', ' ')),
                  h('td', null, String(m.precedence)),
                  h(
                    'td',
                    null,
                    String(
                      map.groups.find((/** @type {any} */ g) => g.display_name === m.group_name)?.members ??
                        (m.group_name === '*' ? '' : 0),
                    ),
                  ),
                ),
              )
            : h('tr', null, h('td', { colspan: 4, class: 'fine' }, 'No mappings: provisioned members are read only.')),
        ),
      ),
    ),
    map.groups.some(
      (/** @type {any} */ g) => !map.mappings.some((/** @type {any} */ m) => m.group_name === g.display_name),
    )
      ? h(
          'p',
          { class: 'fine' },
          `Groups from the provider without a mapping: ${map.groups
            .filter(
              (/** @type {any} */ g) => !map.mappings.some((/** @type {any} */ m) => m.group_name === g.display_name),
            )
            .map((/** @type {any} */ g) => g.display_name)
            .join(', ')}`,
        )
      : null,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => void editMappings() }, 'Edit mappings'),
    ),
  );
}
