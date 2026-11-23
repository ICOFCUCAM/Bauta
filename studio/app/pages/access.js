// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, h, icon, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/** @param {string} text */
function copy(text) {
  navigator.clipboard?.writeText(text).then(
    () => toast('Copied'),
    () => toast('Copy failed', 'error'),
  );
}

/**
 * Access tokens: scoped, expiring credentials for people and automation (design 02).
 */
export async function accessPage() {
  const { tokens, permissions, roles } = await api.get('/admin/v1/tokens');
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
      h('button', { onclick: create }, icon('plus'), 'New access token'),
      'Scoped, expiring credentials for people and automation',
    ),
    h(
      'div',
      { class: 'callout' },
      'Give every person and every script its own token with only the permissions it needs. Tokens work wherever the service key does, are named in the audit log, and can be revoked on their own. Keep the service key for emergencies.',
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
  );
}
