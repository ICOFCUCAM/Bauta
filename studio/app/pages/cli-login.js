// @ts-check
/**
 * `bauta login` approval (batch 9 theme 6): the CLI shows an 8-letter code and this link. The
 * member checks the code and where the request came from, chooses what the CLI's token may do
 * (never more than their role) and for how long, then approves or denies.
 */
import { api } from '../api.js';
import { empty, h, pageHeader, replace, when } from '../dom.js';
import { reportError } from '../main.js';

export async function cliLoginPage() {
  const code = new URLSearchParams(location.hash.split('?')[1] ?? '').get('code') ?? '';
  if (api.me?.kind !== 'member')
    return h(
      'div',
      null,
      pageHeader('Sign in the CLI', null),
      empty('Sign in as a team member (not with a token or the service key) to approve a CLI sign-in.'),
    );
  const body = h('div', { class: 'stack' });
  const input = /** @type {HTMLInputElement} */ (
    h('input', { name: 'code', value: code, placeholder: 'BCDF-GHJK', autocomplete: 'off', spellcheck: 'false' })
  );
  const lookup = async () => {
    try {
      const r = await api.get('/admin/v1/me/cli-device', { code: input.value });
      replace(body, request(r));
    } catch (e) {
      replace(body, h('p', { class: 'callout bad', role: 'alert' }, /** @type {Error} */ (e).message));
    }
  };
  if (code) await lookup();
  return h(
    'div',
    null,
    pageHeader('Sign in the CLI', null, api.me.member?.email),
    h(
      'div',
      { class: 'card stack consent' },
      h(
        'form',
        {
          class: 'toolbar',
          onsubmit: (/** @type {Event} */ e) => {
            e.preventDefault();
            void lookup();
          },
        },
        h('label', null, h('span', null, 'Code shown by the CLI '), input),
        h('button', { type: 'submit', class: 'secondary' }, 'Look up'),
      ),
      body,
    ),
  );
}

/** @param {any} r */
function request(r) {
  const chosen = new Set(r.suggested);
  const days = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { name: 'days' },
      [
        [1, '1 day'],
        [7, '7 days'],
        [30, '30 days'],
        [90, '90 days'],
      ].map(([v, label]) => h('option', { value: String(v), selected: v === 30 }, String(label))),
    )
  );
  const out = h('div', { class: 'stack' });
  const decide = async (/** @type {boolean} */ approve) => {
    try {
      const res = await api.post('/admin/v1/me/cli-device', {
        code: r.user_code,
        approve,
        scopes: [...chosen],
        days: Number(days.value),
      });
      replace(
        out,
        res.approved
          ? h(
              'p',
              { class: 'callout good', 'data-cli-approved': '' },
              `Approved. The CLI now has the token “${res.token.name}” until ${new Date(res.token.expires_at).toLocaleDateString()}. Revoke it any time in Access.`,
            )
          : h('p', { class: 'callout', 'data-cli-denied': '' }, 'Denied. The CLI gets nothing.'),
      );
      for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('[data-decide]')))
        b.disabled = true;
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    { class: 'stack', 'data-cli-request': r.user_code },
    h('h2', null, `${r.client_name} wants to act as you`),
    h(
      'p',
      null,
      'Code ',
      h('strong', null, r.user_code),
      ` · asked ${when(r.created_at)} from ${r.ip ?? 'an unknown address'}`,
      r.user_agent ? h('span', { class: 'fine' }, ` (${r.user_agent})`) : null,
    ),
    h(
      'p',
      { class: 'callout warn' },
      'Only approve a code you started yourself with bauta login, just now. Anyone you approve can act as you with these permissions.',
    ),
    h(
      'fieldset',
      { class: 'perm-list' },
      h('legend', null, 'What the CLI may do'),
      r.permissions.map((/** @type {string} */ p) =>
        h(
          'label',
          { class: 'check' },
          h('input', {
            type: 'checkbox',
            name: p,
            checked: chosen.has(p),
            onchange: (/** @type {Event} */ e) =>
              /** @type {HTMLInputElement} */ (e.target).checked ? chosen.add(p) : chosen.delete(p),
          }),
          h('code', null, p),
        ),
      ),
    ),
    h('label', null, h('span', null, 'Token expires after '), days),
    h(
      'div',
      { class: 'toolbar' },
      h('button', { 'data-decide': '', onclick: () => void decide(true) }, 'Approve'),
      h('button', { 'data-decide': '', class: 'secondary', onclick: () => void decide(false) }, 'Deny'),
    ),
    out,
  );
}
