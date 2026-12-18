// @ts-check
import { api } from '../api.js';
import { confirmDialog, copyText, dialog, empty, h, icon, replace, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * Access tokens (theme 8K): the list (masked, filterable, with a menu per token to rename, limit
 * to addresses, see activity, regenerate or revoke), and a two-step Configure → Review flow for a
 * new token: expiry (7 days recommended, a date, or never for owners), scoped or full access, and
 * permissions a group at a time with a fine-grained list underneath. Shown on Account → Access
 * tokens (your own) and on the Access page (everyone's, with access:manage).
 */

const DAY = 86_400_000;
const NOTICE_KEY = 'bauta.tokens.full-access-notice';
const LEVELS = /** @type {const} */ (['none', 'read', 'write']);

/** @typedef {{ id: string; label: string; description: string; permissions: string[] }} Group */
/** @typedef {{ name: string; description: string }} Perm */
/**
 * @typedef {{ id: string; name: string; prefix: string; last4: string | null; scopes: string[]; full_access: boolean;
 *   allowed_cidrs: string[]; replaced_by: string | null; member_id: string | null; created_by: string; created_at: string;
 *   expires_at: string | null; last_used_at: string | null; last_used_ip: string | null; revoked_at: string | null;
 *   revoked_by: string | null }} Token
 */
/**
 * @typedef {{ tokens: Token[]; permissions: Perm[]; groups: Group[]; roles: Record<string, string[]>;
 *   limits: { max_days: number; max_grace_hours: number; can_never_expire: boolean; can_full_access: boolean } }} TokenData
 */

/** The token as it can be shown: the prefix, dots, and the last four characters. @param {Token} t */
export const masked = (t) => `${t.prefix}${'•'.repeat(8)}${t.last4 ?? '····'}`;

const live = (/** @type {Token} */ t) =>
  !t.revoked_at && (t.expires_at === null || Date.parse(t.expires_at) > Date.now());
const soon = (/** @type {Token} */ t) =>
  live(t) && !t.replaced_by && t.expires_at !== null && Date.parse(t.expires_at) - Date.now() < 7 * DAY;

/** @param {string} key */
function readFlag(key) {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}
/** @param {string} key */
function setFlag(key) {
  try {
    localStorage.setItem(key, '1');
  } catch {
    /* private window: the notice comes back next time */
  }
}

/** A group's level for a set of permissions: write (all), read (exactly its reads), none, or custom. */
function levelOf(/** @type {Group} */ g, /** @type {Set<string>} */ chosen) {
  const have = g.permissions.filter((p) => chosen.has(p));
  if (have.length === g.permissions.length) return 'write';
  if (!have.length) return 'none';
  const reads = g.permissions.filter((p) => p.endsWith(':read'));
  return have.length === reads.length && have.every((p) => p.endsWith(':read')) ? 'read' : 'custom';
}

/** What a token can do, a group at a time. @param {Token} t @param {TokenData} data */
function summary(t, data) {
  if (t.full_access)
    return h(
      'span',
      { class: 'muted', title: 'Follows its member’s role, whatever it becomes' },
      'Everything the role allows',
    );
  const chosen = new Set(t.scopes);
  const parts = data.groups
    .map((g) => [g.label, levelOf(g, chosen)])
    .filter(([, l]) => l !== 'none')
    .map(([label, l]) => h('span', { class: ['badge', l === 'write' && 'accent'] }, `${label}: ${l}`));
  return parts.length ? parts : h('span', { class: 'muted' }, 'No access');
}

/** @param {Token} t */
function expiryText(t) {
  if (t.revoked_at) return h('span', { class: 'badge bad' }, `revoked ${when(t.revoked_at)}`);
  if (t.expires_at === null)
    return h('span', { class: 'badge warn', title: 'Owners only; flagged by the advisors' }, 'never expires');
  if (Date.parse(t.expires_at) <= Date.now()) return h('span', { class: 'badge' }, `expired ${when(t.expires_at)}`);
  return h(
    'span',
    { class: soon(t) ? 'badge warn' : '', title: new Date(t.expires_at).toLocaleString() },
    `${t.replaced_by ? 'old value ends' : 'expires'} ${when(t.expires_at)}`,
  );
}

/** Show a new token once. @param {string} token @param {string} [note] */
async function showOnce(token, note) {
  await dialog('Copy your new token', (close) =>
    h(
      'div',
      { class: 'stack' },
      h(
        'p',
        null,
        'This is the only time the token is shown. Store it in your password manager or secret store.',
        note ? ` ${note}` : '',
      ),
      h(
        'div',
        { class: 'copy-row' },
        h('code', { class: 'key', 'data-new-token': '' }, token),
        h('button', { class: 'ghost', onclick: () => void copyText(token) }, 'Copy'),
      ),
      h('div', { class: 'actions' }, h('button', { onclick: () => close(true) }, 'Done')),
    ),
  );
}

/**
 * The Configure → Review dialog for a new token.
 * @param {TokenData} data
 */
export async function createToken(data) {
  const { groups, permissions, roles, limits } = data;
  /** @type {Set<string>} */
  const chosen = new Set(); // "No access" is the starting point: add what the job needs.
  let full = false;

  const name = /** @type {HTMLInputElement} */ (
    h('input', { name: 'name', required: true, placeholder: 'e.g. ci-deploy or alice-laptop', maxlength: 64 })
  );
  const expiry = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { name: 'expiry' },
      h('option', { value: '7', selected: true }, '7 days (recommended)'),
      [30, 60, 90, 180, 365].map((d) => h('option', { value: String(d) }, `${d} days`)),
      h('option', { value: 'custom' }, 'Custom date…'),
      limits.can_never_expire ? h('option', { value: 'never' }, 'Never (not recommended)') : null,
    )
  );
  const minDate = new Date(Date.now() + DAY).toISOString().slice(0, 10);
  const maxDate = new Date(Date.now() + limits.max_days * DAY).toISOString().slice(0, 10);
  const date = /** @type {HTMLInputElement} */ (
    h('input', { type: 'date', name: 'expires_at', min: minDate, max: maxDate, hidden: true })
  );
  const neverNote = h(
    'p',
    { class: 'callout warn', hidden: true },
    'A token that never expires keeps working wherever it leaks until someone revokes it. The advisors flag it.',
  );
  expiry.onchange = () => {
    date.hidden = expiry.value !== 'custom';
    date.required = expiry.value === 'custom';
    neverNote.hidden = expiry.value !== 'never';
  };
  const cidrs = /** @type {HTMLTextAreaElement} */ (
    h('textarea', {
      name: 'allowed_cidrs',
      rows: 2,
      placeholder: 'Anywhere. Or one address or CIDR range per line, e.g. 203.0.113.0/24',
    })
  );

  // Groups (None / Read / Write) and the fine-grained list stay in step.
  const boxes = permissions.map((p) =>
    h(
      'label',
      { class: 'check' },
      h('input', {
        type: 'checkbox',
        name: p.name,
        disabled: !api.can(p.name),
        onchange: (/** @type {Event} */ e) => {
          if (/** @type {HTMLInputElement} */ (e.target).checked) chosen.add(p.name);
          else chosen.delete(p.name);
          sync();
        },
      }),
      h('code', null, p.name),
      h('span', { class: 'muted' }, ` ${p.description}`),
    ),
  );
  /** @type {Map<string, HTMLElement>} */
  const segs = new Map();
  const groupRows = groups.map((g) => {
    const seg = h(
      'div',
      { class: 'segmented', role: 'radiogroup', 'aria-label': `${g.label} access` },
      LEVELS.map((l) =>
        h(
          'button',
          {
            type: 'button',
            role: 'radio',
            'data-level': l,
            onclick: () => {
              for (const p of g.permissions) chosen.delete(p);
              const add =
                l === 'write' ? g.permissions : l === 'read' ? g.permissions.filter((p) => p.endsWith(':read')) : [];
              for (const p of add) if (api.can(p)) chosen.add(p);
              sync();
            },
          },
          l[0].toUpperCase() + l.slice(1),
        ),
      ),
    );
    segs.set(g.id, seg);
    return h(
      'div',
      { class: 'perm-group', 'data-group': g.id },
      h('div', null, h('strong', null, g.label), h('div', { class: 'fine muted' }, g.description)),
      seg,
    );
  });
  const count = h('span', { class: 'muted' });
  const sync = () => {
    for (const b of boxes) {
      const input = /** @type {HTMLInputElement} */ (b.querySelector('input'));
      input.checked = chosen.has(input.name);
    }
    for (const g of groups) {
      const l = levelOf(g, chosen);
      for (const b of /** @type {HTMLElement} */ (segs.get(g.id)).children)
        b.setAttribute('aria-checked', String(/** @type {HTMLElement} */ (b).dataset.level === l));
    }
    count.textContent = chosen.size ? `${chosen.size} permission${chosen.size > 1 ? 's' : ''}` : 'No access yet';
  };
  const preset = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        'aria-label': 'Start from',
        onchange: () => {
          chosen.clear();
          if (preset.value !== 'none') for (const p of roles[preset.value] ?? []) if (api.can(p)) chosen.add(p);
          sync();
        },
      },
      h('option', { value: 'none' }, 'No access'),
      Object.keys(roles).map((r) => h('option', { value: r }, `Like the ${r.replace('_', ' ')} role`)),
    )
  );
  const scoped = h(
    'div',
    { class: 'stack' },
    h('div', { class: 'row' }, h('span', null, 'Start from '), preset, count),
    h('div', { class: 'perm-groups' }, groupRows),
    h(
      'details',
      null,
      h('summary', null, 'Fine-grained permissions'),
      h('fieldset', { class: 'perm-list' }, h('legend', null, 'Permissions'), boxes),
    ),
    h('p', { class: 'fine' }, 'You can only grant permissions you have. Give each token only what its job needs.'),
  );
  const kind = h(
    'div',
    { class: 'segmented', role: 'radiogroup', 'aria-label': 'Access' },
    h('button', { type: 'button', role: 'radio', 'aria-checked': 'true', 'data-kind': 'scoped' }, 'Scoped'),
    limits.can_full_access
      ? h('button', { type: 'button', role: 'radio', 'aria-checked': 'false', 'data-kind': 'full' }, 'Full access')
      : null,
  );
  const fullNote = h(
    'p',
    { class: 'callout warn', hidden: true },
    'A full-access token can do everything your role allows, now and after your role changes. Prefer a scoped token.',
  );
  kind.addEventListener('click', (e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest('button');
    if (!b) return;
    full = b.dataset.kind === 'full';
    for (const x of kind.children) x.setAttribute('aria-checked', String(x === b));
    scoped.hidden = full;
    fullNote.hidden = !full;
  });
  sync();

  /** @returns {{ body: Record<string, unknown>; rows: [string, string][] } | string} */
  const collect = () => {
    if (!name.value.trim()) return 'Give the token a name';
    if (!full && !chosen.size) return 'Choose at least one permission, or full access';
    if (expiry.value === 'custom' && !date.value) return 'Choose the expiry date';
    const list = cidrs.value
      .split(/[\s,]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    /** @type {Record<string, unknown>} */
    const body = { name: name.value.trim(), allowed_cidrs: list };
    if (full) body.full_access = true;
    else body.scopes = [...chosen];
    if (expiry.value === 'never') body.expires_in_days = null;
    else if (expiry.value === 'custom') body.expires_at = new Date(`${date.value}T23:59:59`).toISOString();
    else body.expires_in_days = Number(expiry.value);
    const levels = groups
      .map((g) => `${g.label}: ${levelOf(g, chosen)}`)
      .filter((x) => !x.endsWith(': none'))
      .join(', ');
    return {
      body,
      rows: [
        ['Name', String(body.name)],
        ['Access', full ? 'Full access (follows your role)' : `${levels} (${chosen.size} permissions)`],
        [
          'Expires',
          expiry.value === 'never'
            ? 'Never'
            : expiry.value === 'custom'
              ? new Date(String(body.expires_at)).toLocaleString()
              : new Date(Date.now() + Number(expiry.value) * DAY).toLocaleDateString(),
        ],
        ['Can be used from', list.length ? list.join(', ') : 'Anywhere'],
      ],
    };
  };

  const result = await dialog('Generate new token', (close) => {
    const steps = h(
      'ol',
      { class: 'steps-mini', 'aria-label': 'Steps' },
      h('li', { 'aria-current': 'step' }, 'Configure'),
      h('li', null, 'Review'),
    );
    const error = h('p', { class: 'callout bad', role: 'alert', hidden: true });
    const configure = h(
      'div',
      { class: 'form' },
      h('label', null, h('span', null, 'Name'), name),
      h('label', null, h('span', null, 'Expires'), expiry, date),
      neverNote,
      h('div', null, h('span', { class: 'label-text' }, 'Access '), kind),
      fullNote,
      scoped,
      h('label', null, h('span', null, 'Allowed addresses'), cidrs),
    );
    const review = h('div', { class: 'stack', hidden: true });
    const back = h('button', { type: 'button', class: 'ghost', hidden: true }, 'Back');
    const next = h('button', { type: 'button' }, 'Review');
    const create = h('button', { type: 'submit', hidden: true }, 'Generate token');
    /** @type {Record<string, unknown> | null} */
    let body = null;
    next.onclick = () => {
      const c = collect();
      if (typeof c === 'string') {
        error.textContent = c;
        error.hidden = false;
        return;
      }
      error.hidden = true;
      body = c.body;
      replace(
        review,
        h(
          'dl',
          { class: 'review-list' },
          c.rows.map(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
        ),
        full || expiry.value === 'never'
          ? h(
              'p',
              { class: 'callout warn' },
              'This token is broader or longer-lived than recommended. Check it is what you mean.',
            )
          : null,
      );
      configure.hidden = true;
      review.hidden = false;
      next.hidden = true;
      back.hidden = false;
      create.hidden = false;
      steps.children[0].removeAttribute('aria-current');
      steps.children[1].setAttribute('aria-current', 'step');
      create.focus();
    };
    back.onclick = () => {
      configure.hidden = false;
      review.hidden = true;
      next.hidden = false;
      back.hidden = true;
      create.hidden = true;
      steps.children[1].removeAttribute('aria-current');
      steps.children[0].setAttribute('aria-current', 'step');
    };
    return h(
      'form',
      {
        class: 'stack token-create',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          if (body) close(body);
          else next.click();
        },
      },
      steps,
      error,
      configure,
      review,
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', class: 'ghost', onclick: () => close(undefined) }, 'Cancel'),
        back,
        next,
        create,
      ),
    );
  });
  if (!result) return;
  try {
    const t = await api.post('/admin/v1/tokens', result);
    await showOnce(t.token);
    refresh();
  } catch (e) {
    reportError(e);
  }
}

/** Rename a token, or change where it may be used from. @param {Token} t @param {'name' | 'cidrs'} what */
async function edit(t, what) {
  const input =
    what === 'name'
      ? /** @type {HTMLInputElement} */ (h('input', { name: 'name', value: t.name, required: true, maxlength: 64 }))
      : /** @type {HTMLTextAreaElement} */ (
          h('textarea', { name: 'allowed_cidrs', rows: 4, placeholder: 'Anywhere' }, t.allowed_cidrs.join('\n'))
        );
  const v = await dialog(what === 'name' ? `Rename ${t.name}` : `Where ${t.name} can be used`, (close) =>
    h(
      'form',
      {
        class: 'form',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          close(input.value);
        },
      },
      h('label', null, h('span', null, what === 'name' ? 'Name' : 'Addresses or CIDR ranges, one per line'), input),
      what === 'cidrs'
        ? h(
            'p',
            { class: 'fine' },
            'Requests from anywhere else get 403. Leave empty to allow any address. Applies at once.',
          )
        : null,
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', class: 'ghost', onclick: () => close(undefined) }, 'Cancel'),
        h('button', { type: 'submit' }, 'Save'),
      ),
    ),
  );
  if (v === undefined) return;
  try {
    await api.patch(
      `/admin/v1/tokens/${t.id}`,
      what === 'name'
        ? { name: v.trim() }
        : {
            allowed_cidrs: v
              .split(/[\s,]+/)
              .map((x) => x.trim())
              .filter(Boolean),
          },
    );
    toast(what === 'name' ? 'Token renamed' : 'Addresses saved');
    refresh();
  } catch (e) {
    reportError(e);
  }
}

/** A new value for a token, with the old one ending now or after a grace period. @param {Token} t @param {TokenData} data */
async function regenerate(t, data) {
  const grace = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { name: 'grace' },
      h('option', { value: '0' }, 'Stop the old value now'),
      [1, 24, 72, data.limits.max_grace_hours].map((n) =>
        h(
          'option',
          { value: String(n), selected: n === 24 },
          `Keep the old value working for ${n < 48 ? `${n} hour${n > 1 ? 's' : ''}` : `${n / 24} days`}`,
        ),
      ),
    )
  );
  const v = await dialog(`Regenerate ${t.name}`, (close) =>
    h(
      'form',
      {
        class: 'form',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          close(Number(grace.value));
        },
      },
      h(
        'p',
        null,
        'You get a new value with the same name, permissions and allowed addresses. Update whatever uses the token before the old value ends.',
      ),
      h('label', null, h('span', null, 'Old value'), grace),
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', class: 'ghost', onclick: () => close(undefined) }, 'Cancel'),
        h('button', { type: 'submit' }, 'Regenerate'),
      ),
    ),
  );
  if (v === undefined) return;
  try {
    const r = await api.post(`/admin/v1/tokens/${t.id}/regenerate`, { grace_hours: v });
    await showOnce(
      r.token,
      v
        ? `The old value works until ${new Date(r.previous.expires_at).toLocaleString()}.`
        : 'The old value has stopped working.',
    );
    refresh();
  } catch (e) {
    reportError(e);
  }
}

/** What a token did: requests per day and address, and audited changes. @param {Token} t */
async function activity(t) {
  /** @type {{ usage: { day: string; ip: string; reads: number; writes: number; denied: number }[]; audit: { at: string; action: string; target: string | null; ip: string | null }[] }} */
  let a;
  try {
    a = await api.get(`/admin/v1/tokens/${t.id}/activity`);
  } catch (e) {
    return reportError(e);
  }
  const total = a.usage.reduce((n, u) => n + u.reads + u.writes, 0);
  const denied = a.usage.reduce((n, u) => n + u.denied, 0);
  const ips = new Set(a.usage.map((u) => u.ip)).size;
  await dialog(`Activity: ${t.name}`, (close) =>
    h(
      'div',
      { class: 'stack token-activity' },
      h(
        'p',
        { class: 'muted' },
        `${total} request${total === 1 ? '' : 's'} in the last 30 days from ${ips} address${ips === 1 ? '' : 'es'}`,
        denied ? `, ${denied} refused (not an allowed address)` : '',
        '.',
      ),
      a.usage.length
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
                  ['Day', 'Address', 'Reads', 'Writes', 'Refused'].map((c) => h('th', null, c)),
                ),
              ),
              h(
                'tbody',
                null,
                a.usage.map((u) =>
                  h(
                    'tr',
                    null,
                    h('td', null, u.day),
                    h('td', null, h('code', null, u.ip || '—')),
                    h('td', null, String(u.reads)),
                    h('td', null, String(u.writes)),
                    h('td', { class: u.denied ? 'warn' : '' }, String(u.denied)),
                  ),
                ),
              ),
            ),
          )
        : empty('Not used in the last 30 days.'),
      h('h3', { class: 'section-title' }, 'Changes made with or to this token'),
      a.audit.length
        ? h(
            'ul',
            { class: 'plain-list' },
            a.audit.map((e) =>
              h(
                'li',
                null,
                h('code', null, e.action),
                ' ',
                h('span', { class: 'muted' }, `${when(e.at)}${e.ip ? ` from ${e.ip}` : ''}`),
              ),
            ),
          )
        : empty('No audited changes.'),
      h('div', { class: 'actions' }, h('button', { onclick: () => close(true) }, 'Done')),
    ),
  );
}

/** @param {Token} t */
async function revoke(t) {
  if (!(await confirmDialog(`Revoke ${t.name}? Anything using it stops working at once.`, 'Revoke'))) return;
  try {
    await api.del(`/admin/v1/tokens/${t.id}`);
    toast('Token revoked');
    refresh();
  } catch (e) {
    reportError(e);
  }
}

/** The ⋮ menu for a token. @param {Token} t @param {TokenData} data */
function rowMenu(t, data) {
  const menu = h('div', { class: 'menu row-menu', role: 'menu', hidden: true });
  const item = (/** @type {string} */ label, /** @type {() => unknown} */ fn, /** @type {any} */ ic, danger = false) =>
    h(
      'button',
      {
        type: 'button',
        role: 'menuitem',
        class: danger ? 'danger-text' : '',
        onclick: () => {
          menu.hidden = true;
          void fn();
        },
      },
      icon(ic),
      label,
    );
  const isLive = live(t);
  const own = !t.member_id || t.member_id === api.me?.member?.id || api.me?.kind === 'service_key';
  replace(
    menu,
    isLive ? item('Rename', () => edit(t, 'name'), 'edit') : null,
    isLive ? item('Allowed addresses', () => edit(t, 'cidrs'), 'shield') : null,
    item('Activity', () => activity(t), 'inspect'),
    isLive && own && !t.replaced_by ? item('Regenerate', () => regenerate(t, data), 'refresh') : null,
    isLive ? h('div', { class: 'menu-sep' }) : null,
    isLive ? item('Revoke', () => revoke(t), 'trash', true) : null,
  );
  const btn = h(
    'button',
    {
      type: 'button',
      class: 'ghost icon-only',
      'aria-label': `Actions for ${t.name}`,
      'aria-haspopup': 'menu',
      onclick: (/** @type {Event} */ e) => {
        e.stopPropagation();
        for (const m of document.querySelectorAll('.row-menu'))
          if (m !== menu) /** @type {HTMLElement} */ (m).hidden = true;
        menu.hidden = !menu.hidden;
        if (!menu.hidden) {
          // Fixed to the button, so neither the table's scrolling nor the next row covers it.
          const r = /** @type {HTMLElement} */ (e.currentTarget).getBoundingClientRect();
          menu.style.top = `${r.bottom + 4}px`;
          menu.style.right = `${Math.max(8, document.documentElement.clientWidth - r.right)}px`;
          const close = () => {
            menu.hidden = true;
            document.removeEventListener('click', close);
            window.removeEventListener('scroll', close, true);
          };
          setTimeout(() => {
            document.addEventListener('click', close);
            window.addEventListener('scroll', close, true);
          }, 0);
        }
      },
    },
    icon('more'),
  );
  return h('div', { class: 'menu-anchor' }, btn, menu);
}

/**
 * The access tokens section.
 * @param {{ mine?: boolean; title?: string }} [opts] mine: only the signed-in member's own tokens.
 */
export async function tokensSection(opts = {}) {
  /** @type {TokenData} */
  const data = await api.get('/admin/v1/tokens');
  const meId = api.me?.member?.id;
  const tokens = opts.mine && meId ? data.tokens.filter((t) => t.member_id === meId) : data.tokens;
  const active = tokens.filter(live);
  const inactive = tokens.filter((t) => !live(t));
  const expiring = active.filter(soon);
  const fullOnes = active.filter((t) => t.full_access || t.scopes.length === data.permissions.length);

  const filter = /** @type {HTMLInputElement} */ (
    h('input', { type: 'search', placeholder: 'Filter by name, last 4 or permission', 'aria-label': 'Filter tokens' })
  );
  const body = h('tbody');
  const row = (/** @type {Token} */ t) =>
    h(
      'tr',
      { 'data-token': t.id },
      h(
        'td',
        null,
        h('strong', null, t.name),
        t.full_access ? [' ', h('span', { class: 'badge warn', title: 'Not scoped' }, 'Legacy: full access')] : null,
        h('div', null, h('code', { class: 'fine token-mask' }, masked(t))),
      ),
      h('td', { class: 'perm-cell' }, summary(t, data)),
      h(
        'td',
        null,
        t.last_used_at ? `${when(t.last_used_at)}${t.last_used_ip ? ` from ${t.last_used_ip}` : ''}` : 'never',
        t.allowed_cidrs.length
          ? h(
              'div',
              { class: 'fine muted' },
              `only from ${t.allowed_cidrs.slice(0, 2).join(', ')}${t.allowed_cidrs.length > 2 ? '…' : ''}`,
            )
          : null,
      ),
      h('td', null, expiryText(t)),
      opts.mine ? null : h('td', { class: 'fine' }, t.created_by),
      h('td', { class: 'row-actions' }, rowMenu(t, data)),
    );
  const render = () => {
    const q = filter.value.trim().toLowerCase();
    const shown = active.filter(
      (t) =>
        !q ||
        t.name.toLowerCase().includes(q) ||
        (t.last4 ?? '').toLowerCase().includes(q) ||
        t.scopes.some((s) => s.includes(q)),
    );
    replace(
      body,
      shown.length ? shown.map(row) : h('tr', null, h('td', { colspan: 6, class: 'muted' }, 'No tokens match.')),
    );
  };
  filter.oninput = render;
  render();

  const head = ['Name', 'Access', 'Last used', 'Expires', ...(opts.mine ? [] : ['Created by']), ''];
  const table = (/** @type {Node} */ tbody) =>
    h(
      'div',
      { class: 'grid-wrap' },
      h(
        'table',
        { class: 'grid tokens-grid' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            head.map((c) => h('th', null, c)),
          ),
        ),
        tbody,
      ),
    );

  const notice =
    fullOnes.length && !readFlag(NOTICE_KEY)
      ? h(
          'div',
          { class: 'callout warn token-notice' },
          h('strong', null, `${fullOnes.length} token${fullOnes.length > 1 ? 's have' : ' has'} full access. `),
          'A scoped token can do only what its job needs, so a leak does less harm. Generate scoped tokens and revoke these when you can.',
          h(
            'button',
            {
              type: 'button',
              class: 'ghost',
              onclick: (/** @type {Event} */ e) => {
                setFlag(NOTICE_KEY);
                /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (e.target).closest('.token-notice')).remove();
              },
            },
            'Dismiss',
          ),
        )
      : null;

  return h(
    'section',
    { class: 'stack', 'aria-labelledby': 'tokens-title', 'data-section': 'access-tokens' },
    h(
      'div',
      { class: 'section-head' },
      h('h2', { id: 'tokens-title', class: 'section-title' }, opts.title ?? 'Access tokens'),
      h('button', { onclick: () => createToken(data) }, icon('plus'), 'Generate new token'),
    ),
    h(
      'p',
      { class: 'muted' },
      'Personal access tokens let scripts, CI and the bauta command act for you. Give each its own token with only what it needs; a token never does more than your role allows. ',
      h('a', { href: '/docs/access#api', target: '_blank', rel: 'noopener' }, 'Admin API docs'),
      '\u00a0·\u00a0',
      h('a', { href: '/docs/cli', target: '_blank', rel: 'noopener' }, 'CLI docs'),
    ),
    notice,
    expiring.length
      ? h(
          'div',
          { class: 'callout warn' },
          h('strong', null, 'Expiring soon: '),
          expiring.map((t, i) => [i ? ', ' : '', `${t.name} (${when(/** @type {string} */ (t.expires_at))})`]),
          '. Regenerate them with a grace period so nothing breaks.',
        )
      : null,
    active.length
      ? [h('div', { class: 'toolbar' }, filter), table(body)]
      : empty(opts.mine ? 'You have no active tokens. Generate one for each script or machine.' : 'No active tokens.'),
    inactive.length
      ? h(
          'details',
          { class: 'card' },
          h('summary', null, `Revoked, replaced and expired (${inactive.length})`),
          table(h('tbody', null, inactive.map(row))),
        )
      : null,
  );
}
