// @ts-check
/**
 * The command palette (Ctrl/⌘ K): jump to any page or table, or run a common action. Every entry is
 * something Studio can already do; tables come from the schema the signed-in credential may read.
 */
import { api } from './api.js';
import { h, icon, replace } from './dom.js';
import { canSee, signOut, toggleTheme, visibleModules } from './main.js';
import { GO_TO, matches, shortcutLabel } from './shortcuts.js';

/** @typedef {{ group: string; label: string; hint?: string; icon: Parameters<typeof icon>[0]; run: () => void }} Entry */

/** @type {{ name: string; kind: string }[] | null} */
let tablesCache = null;

/** @returns {Promise<{ name: string; kind: string }[]>} */
async function tables() {
  if (tablesCache) return tablesCache;
  if (!canSee('project:read')) return [];
  try {
    const schema = await api.get('/admin/v1/schema');
    tablesCache = schema.tables.map((/** @type {any} */ t) => ({ name: t.name, kind: t.kind }));
    return tablesCache ?? [];
  } catch {
    tablesCache = [];
    return [];
  }
}
/** Forget cached tables (after a table is created or dropped). */
export function invalidatePaletteTables() {
  tablesCache = null;
}

/** @param {string} hash */
const go = (hash) => () => {
  location.hash = hash;
};

async function entries() {
  /** @type {Entry[]} */
  const out = [];
  // Every module and every entry of its sidebar, from the one navigation definition (nav.js).
  for (const { m, v } of visibleModules()) {
    out.push({ group: 'Pages', label: m.label, hint: 'Module', icon: m.icon, run: go(v.href) });
    for (const s of v.sections)
      for (const it of s.items)
        if (it.label !== m.label)
          out.push({ group: 'Pages', label: it.label, hint: m.label, icon: m.icon, run: go(it.href) });
  }
  if (canSee('data:read'))
    for (const t of await tables())
      out.push({
        group: 'Tables',
        label: t.name,
        hint: t.kind === 'view' ? 'view' : 'table',
        icon: 'table',
        run: go(`#/tables/${encodeURIComponent(t.name)}`),
      });
  if (canSee('sql:read')) out.push({ group: 'Actions', label: 'New SQL query', icon: 'code', run: go('#/sql') });
  // "New …" forms open from their deep links (?new=true), so each one is also a shareable address.
  /** @type {[string, string, string][]} */
  const NEW = [
    ['New table', '#/tables/~new', 'data:read&project:read'],
    ['New index', '#/database/~indexes?new=true', 'project:read'],
    ['New database function', '#/database/~functions?new=true', 'project:read'],
    ['New enumerated type', '#/database/~types?new=true', 'project:read'],
    ['New database trigger', '#/database/~triggers?new=true', 'project:read'],
    ['New database role', '#/database/~roles?new=true', 'project:read'],
    ['New RLS policy', '#/database/~policies?new=true', 'project:read'],
    ['Create auth user', '#/auth?new=true', 'users:read'],
    ['New OAuth app', '#/auth/~oauth-apps?new=true', 'users:read'],
    ['New auth hook', '#/auth/~hooks?new=true', 'security:read'],
    ['New storage bucket', '#/storage?new=true', 'storage:read'],
    ['New Edge Function', '#/functions?new=true', 'functions:read'],
    ['New database webhook', '#/webhooks?new=true', 'webhooks:read'],
    ['New event webhook', '#/api/~events?new=true', 'webhooks:read'],
    ['New workflow', '#/workflows?new=true', 'functions:write'],
    ['Add a project to the organisation', '#/organisation?new=true', 'access:manage'],
  ];
  for (const [label, hash, perm] of NEW)
    if (canSee(perm)) out.push({ group: 'Actions', label, icon: 'plus', run: go(hash) });
  if (canSee('security:read'))
    out.push({
      group: 'Actions',
      label: 'Review security events',
      hint: 'Sentinel',
      icon: 'shield',
      run: go('#/security'),
    });
  if (canSee('metrics:read'))
    out.push({ group: 'Actions', label: 'Search logs', icon: 'search', run: go('#/observability/~logs') });
  // The transformation plan's pages (phases A–E), under the words people look for.
  /** @type {[string, string, Parameters<typeof icon>[0], string, string?][]} */
  const MORE = [
    ['Try an API request', '#/api/~explorer', 'play', 'project:read', 'API explorer'],
    ['Suggest indexes for slow queries', '#/advisors/~indexes', 'index', 'metrics:read', 'Index advisor'],
    ['Forecast capacity', '#/capacity', 'gauge', 'metrics:read', 'Days left before limits'],
    ['See how the installation fits together', '#/topology', 'topology', 'metrics:read', 'Topology'],
    ['Unusual activity by credential', '#/baselines', 'gauge', 'security:read', 'Behavioural baselines'],
    ['Ask for approval or break glass', '#/privileged', 'key', 'project:read', 'Privileged access'],
    ['Manage custom roles', '#/access', 'lock', 'access:manage', 'Access'],
    ['Run a workflow', '#/workflows', 'refresh', 'functions:read', 'Workflows'],
  ];
  for (const [label, hash, ic, perm, hint] of MORE)
    if (canSee(perm)) out.push({ group: 'Actions', label, hint, icon: ic, run: go(hash) });
  out.push({
    group: 'Actions',
    label: 'Switch light / dark',
    hint: shortcutLabel('theme') === 'Off' ? undefined : shortcutLabel('theme'),
    icon: 'moon',
    run: () => toggleTheme(),
  });
  out.push({ group: 'Actions', label: 'Keyboard shortcuts', icon: 'sliders', run: go('#/account/~shortcuts') });
  out.push({ group: 'Actions', label: 'Sign out', icon: 'logout', run: () => void signOut() });
  return out;
}

/** @param {string} q @param {string} text */
function score(q, text) {
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t.startsWith(q)) return 3;
  if (t.includes(q)) return 2;
  // Letters in order (e.g. "sqed" → "SQL editor").
  let i = 0;
  for (const ch of t) if (ch === q[i]) i++;
  return i === q.length ? 1 : 0;
}

let open = false;

export async function openPalette() {
  if (open || !api.key) return;
  open = true;
  const all = await entries();
  const dlg = /** @type {HTMLDialogElement} */ (h('dialog', { class: 'cmdk', 'aria-label': 'Search Studio' }));
  const input = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'text',
      placeholder: 'Search pages, tables and actions…',
      'aria-label': 'Search',
      role: 'combobox',
      'aria-expanded': 'true',
      'aria-controls': 'cmdk-list',
      autocomplete: 'off',
      spellcheck: 'false',
    })
  );
  const list = h('ul', { id: 'cmdk-list', role: 'listbox', 'aria-label': 'Results' });
  /** @type {Entry[]} */
  let shown = [];
  let active = 0;

  const close = () => {
    dlg.close();
    dlg.remove();
    open = false;
  };
  /** @param {Entry} e */
  const run = (e) => {
    close();
    e.run();
  };

  function render() {
    const q = input.value.trim().toLowerCase();
    shown = all
      .map((e) => ({ e, s: Math.max(score(q, e.label), q ? score(q, `${e.hint ?? ''} ${e.group}`) - 1 : 0) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => (q ? b.s - a.s : 0))
      .map((x) => x.e)
      .slice(0, 40);
    if (active >= shown.length) active = Math.max(0, shown.length - 1);
    /** @type {Node[]} */
    const items = [];
    let group = '';
    shown.forEach((e, i) => {
      if (e.group !== group) {
        group = e.group;
        items.push(h('li', { class: 'group', role: 'presentation' }, group));
      }
      items.push(
        h(
          'li',
          {
            role: 'option',
            id: `cmdk-${i}`,
            'aria-selected': String(i === active),
            onclick: () => run(e),
            onmousemove: () => {
              if (active !== i) {
                active = i;
                render();
              }
            },
          },
          icon(e.icon),
          h('span', null, e.label),
          e.hint ? h('small', null, e.hint) : null,
        ),
      );
    });
    replace(list, items.length ? items : h('li', { class: 'cmdk-empty', role: 'presentation' }, 'Nothing matches.'));
    input.setAttribute('aria-activedescendant', shown.length ? `cmdk-${active}` : '');
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  input.addEventListener('input', () => {
    active = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') active = Math.min(shown.length - 1, active + 1);
    else if (e.key === 'ArrowUp') active = Math.max(0, active - 1);
    else if (e.key === 'Enter' && shown[active]) {
      // Cancel the key's default action first: closing returns focus to the element that had it
      // before the palette opened, and the same Enter would otherwise activate it (e.g. Run SQL).
      e.preventDefault();
      return run(shown[active]);
    } else return;
    e.preventDefault();
    render();
  });
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) close();
  });

  dlg.append(
    h('div', { class: 'cmdk-input' }, icon('search'), input, h('kbd', null, 'Esc')),
    list,
    h(
      'div',
      { class: 'cmdk-foot' },
      h('span', null, h('kbd', null, '↑'), ' ', h('kbd', null, '↓'), ' to move'),
      h('span', null, h('kbd', null, 'Enter'), ' to open'),
    ),
  );
  document.body.appendChild(dlg);
  dlg.showModal();
  render();
  input.focus();
}

let goPending = false;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let goTimer;

/** Ctrl/⌘ K anywhere in Studio, and the other global shortcuts. */
export function installPalette() {
  document.addEventListener('keydown', (e) => {
    // Not while typing: a shortcut without Ctrl/⌘ (like ?) would eat the key.
    const t = /** @type {HTMLElement | null} */ (e.target);
    const typing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (matches('palette', e)) {
      e.preventDefault();
      void openPalette();
    } else if (matches('theme', e)) {
      e.preventDefault();
      toggleTheme();
    } else if (!typing && !document.querySelector('dialog[open]') && matches('shortcuts', e)) {
      e.preventDefault();
      location.hash = '#/account/~shortcuts';
    } else if (!typing && !document.querySelector('dialog[open]') && goPending) {
      // The letter after the go-to key: a workspace, or nothing (the sequence ends either way).
      goPending = false;
      const to = GO_TO.find(([k]) => k === e.key.toLowerCase());
      if (to && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        location.hash = to[2];
      }
    } else if (!typing && !document.querySelector('dialog[open]') && matches('goto', e)) {
      e.preventDefault();
      goPending = true;
      clearTimeout(goTimer);
      goTimer = setTimeout(() => (goPending = false), 1500);
    }
  });
}
