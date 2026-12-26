// @ts-check
/**
 * The table editor: a full-height workspace with a table explorer on the left and, for the selected
 * table, a header with its state and actions, and tabs for its data, structure, relationships, policies,
 * indexes and triggers.
 *
 * Data is read and written through the REST API (with the signed-in credential), so what Studio shows
 * and allows is exactly what the API allows that credential.
 */
import { api } from '../api.js';
import { invalidatePaletteTables } from '../cmdk.js';
import { cell, confirmDialog, dialog, empty, formDialog, h, icon, qi, replace, toast, copyText } from '../dom.js';
import { refresh, reportError } from '../main.js';

const OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in'];
const SAFE_TYPE = /^[a-z][a-z0-9_ ]*(\(\d+(,\s*\d+)?\))?(\[\])?$/i;
const PAGE_SIZES = [25, 50, 100, 200];
const PREFS = 'bauta.studio.tables';
/** Every table and view, for foreign-key lookups (DB-50). @type {TableInfo[]} */
let allTables = [];
/**
 * The schema the editor shows (gap batch 9): `base` is the API's default schema; others are named
 * in the URL (#/tables/name?schema=x). Schemas the API doesn't expose need sql:read, and platform
 * schemas (auth, storage...) are read-only.
 */
const S = { name: 'public', base: 'public', exposed: true, read_only: false };
/** The schema-qualified name of a table in the current schema. @param {string} name */
const sref = (name) => `${S.name === 'public' ? 'public' : qi(S.name)}.${qi(name)}`;
/** Accept-Profile / Content-Profile for REST calls outside the default schema. @param {boolean} write @param {Record<string, string>} [extra] */
const prof = (write, extra = {}) =>
  S.name === S.base ? extra : { ...extra, [write ? 'content-profile' : 'accept-profile']: S.name };
/** A link to a table in the current schema. @param {string} name @param {string} [query] */
export function tableHref(name, query = '') {
  const q = [S.name === S.base ? '' : `schema=${encodeURIComponent(S.name)}`, query].filter(Boolean).join('&');
  return `#/tables/${encodeURIComponent(name)}${q ? `?${q}` : ''}`;
}

/** @typedef {{ name: string; type: string; nullable: boolean; hasDefault: boolean }} Column */
/** @typedef {{ name: string; table: string; columns: string[]; refTable: string; refColumns: string[] }} ForeignKey */
/** @typedef {{ name: string; kind: string; primary_key: string[]; columns: Column[]; rls_enabled: boolean; realtime: boolean; row_estimate: number; comment: string | null; foreign_keys: ForeignKey[]; policies: any[] }} TableInfo */

/** @returns {{ pageSize?: number; explorer?: boolean; hidden?: Record<string, string[]> }} */
function prefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS) ?? '{}');
  } catch {
    return {};
  }
}
/** @param {Record<string, unknown>} patch */
function savePrefs(patch) {
  try {
    localStorage.setItem(PREFS, JSON.stringify({ ...prefs(), ...patch }));
  } catch {
    /* preferences are a convenience */
  }
}

// ---------------------------------------------------------------------------- types

/** @param {Column} c */
const isNumeric = (c) =>
  /^(smallint|integer|bigint|int\d?|numeric|decimal|real|double precision|float\d?)/.test(c.type);
/** @param {Column} c */
const isTextual = (c) => /^(text|character varying|varchar|character|char|citext|name)\b/.test(c.type);
/** @param {Column} c */
function isJsonish(c) {
  return /^(json|jsonb)$/.test(c.type) || c.type.endsWith('[]');
}
/** A sensible starting width for a column, from its type and a sample of values. @param {Column} c @param {Record<string, unknown>[]} rows */
function defaultWidth(c, rows) {
  const head = c.name.length * 7.6 + 40;
  let w;
  if (c.type === 'boolean') w = 96;
  else if (c.type === 'uuid') w = 296;
  else if (/^timestamp/.test(c.type)) w = 232;
  else if (c.type === 'date') w = 120;
  else if (/^time/.test(c.type)) w = 120;
  else if (isNumeric(c)) w = 104;
  else {
    const lens = rows.slice(0, 50).map((r) => {
      const v = r[c.name];
      return v === null || v === undefined ? 4 : (typeof v === 'object' ? JSON.stringify(v) : String(v)).length;
    });
    const typical = lens.length ? lens.sort((a, b) => a - b)[Math.floor(lens.length * 0.8)] : 12;
    w = Math.min(380, Math.max(120, typical * 7.4 + 28));
  }
  return Math.round(Math.max(w, Math.min(head, 220)));
}

/** Render a value for the grid, by type. @param {Column} c @param {unknown} v */
function gridCell(c, v) {
  if (v === null || v === undefined) return h('span', { class: 'null' }, 'NULL');
  if (c.type === 'boolean') return h('span', { class: ['bool-pill', v ? 'on' : 'off'] }, String(v));
  if (typeof v === 'object') return h('code', { class: 'json' }, JSON.stringify(v));
  if (c.type === 'uuid' || /^timestamp|^date|^time/.test(c.type)) return h('span', { class: 'mono' }, String(v));
  return String(v);
}

// ---------------------------------------------------------------------------- page

/** @param {string[]} params */
export async function tablesPage(params) {
  const wanted = new URLSearchParams(location.hash.split('?')[1] ?? '').get('schema') ?? '';
  const schema = await api.get('/admin/v1/schema', wanted ? { schema: wanted } : undefined);
  S.name = schema.schema;
  S.base = schema.schemas.find((/** @type {any} */ x) => x.exposed)?.name ?? schema.schema;
  S.exposed = schema.exposed;
  S.read_only = schema.read_only;
  enumTypes = Object.keys(schema.enums ?? {});
  /** @type {TableInfo[]} */
  const tables = schema.tables;
  allTables = tables;
  const selected = tables.find((t) => t.name === params[0]) ?? null;
  // #/tables/~new opens the new table form (links from elsewhere in Studio).
  if (params[0] === '~new') setTimeout(() => void newTable(), 0);
  const root = h('div', {
    class: ['tw', prefs().explorer === false && 'explorer-closed', !selected && 'nothing-selected'],
  });

  const explorer = explorerPanel(tables, selected, root, schema.schemas);
  const main = h('section', { class: 'tw-main', 'aria-label': selected ? `Table ${selected.name}` : 'Tables' });
  replace(
    main,
    selected
      ? await tableWorkspace(selected, tables, root)
      : h(
          'div',
          { class: 'tw-empty' },
          h(
            'div',
            { class: 'empty' },
            h('h2', null, tables.length ? 'Choose a table' : `No tables in ${S.name} yet`),
            h(
              'p',
              null,
              tables.length
                ? S.read_only
                  ? `The ${S.name} schema is managed by BautaBase: browse its rows and structure here, read-only.`
                  : 'Pick a table or view in the explorer to browse and edit its rows, structure and policies.'
                : 'Create a table here, or with SQL. Row level security is on by default.',
            ),
            h(
              'div',
              { class: 'actions', style: { justifyContent: 'center' } },
              S.read_only ? null : h('button', { onclick: newTable }, icon('plus'), 'Create a table'),
              h('a', { class: 'button secondary', href: '#/sql' }, icon('code'), 'Open the SQL editor'),
            ),
          ),
        ),
  );
  replace(root, explorer, main);
  return root;
}

/** @param {TableInfo[]} tables @param {TableInfo | null} selected @param {HTMLElement} root @param {{ name: string; exposed: boolean; read_only: boolean; tables: number }[]} schemas */
function explorerPanel(tables, selected, root, schemas) {
  // Schemas outside the API take sql:read: offer them only to credentials that have it.
  const offered = schemas.filter((x) => x.exposed || x.name === S.name || api.can('sql:read'));
  const picker = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        class: 'tx-schema-pick',
        'aria-label': 'Schema',
        title: 'Schema',
        onchange: () => {
          const v = picker.value;
          location.hash = v === S.base ? '#/tables' : `#/tables?schema=${encodeURIComponent(v)}`;
        },
      },
      offered.map((x) =>
        h(
          'option',
          { value: x.name, selected: x.name === S.name },
          x.name,
          x.read_only ? ' · read-only' : x.exposed ? '' : ' · not in API',
        ),
      ),
    )
  );
  const list = h('ul', { class: 'tx-list', role: 'list' });
  const search = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'search',
      placeholder: 'Search tables and views',
      'aria-label': 'Search tables and views',
      oninput: () => renderList(),
    })
  );
  function renderList() {
    const q = search.value.trim().toLowerCase();
    const shown = tables.filter((t) => t.name.toLowerCase().includes(q));
    const groups = [
      ['Tables', shown.filter((t) => t.kind !== 'view')],
      ['Views', shown.filter((t) => t.kind === 'view')],
    ];
    replace(
      list,
      shown.length === 0
        ? h('li', { class: 'tx-none' }, q ? 'Nothing matches.' : 'No tables yet.')
        : groups.map(([label, items]) =>
            /** @type {TableInfo[]} */ (items).length
              ? [
                  h(
                    'li',
                    { class: 'tx-group' },
                    /** @type {string} */ (label),
                    h('span', null, String(/** @type {TableInfo[]} */ (items).length)),
                  ),
                  /** @type {TableInfo[]} */ (items).map((t) =>
                    h(
                      'li',
                      null,
                      h(
                        'a',
                        {
                          href: tableHref(t.name),
                          class: t === selected ? 'active' : '',
                          'aria-current': t === selected ? 'page' : null,
                          title: t.comment ?? t.name,
                        },
                        icon(t.kind === 'view' ? 'eye' : 'table'),
                        h('span', { class: 'tx-name' }, t.name),
                        t.kind !== 'view' && !t.rls_enabled
                          ? h('span', { class: 'tx-warn', title: 'Row level security is off' }, 'no RLS')
                          : h('span', { class: 'tx-count' }, t.row_estimate > 0 ? compact(t.row_estimate) : ''),
                      ),
                    ),
                  ),
                ]
              : null,
          ),
    );
  }
  renderList();
  return h(
    'aside',
    { class: 'tx', 'aria-label': 'Table explorer' },
    h(
      'div',
      { class: 'tx-head' },
      h('div', null, h('strong', null, 'Tables'), picker),
      h(
        'div',
        { class: 'actions' },
        S.read_only
          ? null
          : h(
              'button',
              { class: 'ghost icon-only small', title: 'New table', 'aria-label': 'New table', onclick: newTable },
              icon('plus'),
            ),
        h(
          'button',
          {
            class: 'ghost icon-only small tx-hide',
            title: 'Hide the explorer',
            'aria-label': 'Hide the explorer',
            onclick: () => {
              root.classList.add('explorer-closed');
              savePrefs({ explorer: false });
            },
          },
          icon('sidebar'),
        ),
      ),
    ),
    h('div', { class: 'tx-search' }, icon('search'), search),
    h('nav', { class: 'tx-scroll' }, list),
    h(
      'div',
      { class: 'tx-foot' },
      S.exposed ? null : 'Not served by the REST API. ',
      'Functions and types are in ',
      h('a', { href: '#/database' }, 'Database'),
      '.',
    ),
  );
}

/** @param {number} n */
function compact(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

// ---------------------------------------------------------------------------- workspace

/** @param {TableInfo} t @param {TableInfo[]} tables @param {HTMLElement} root */
async function tableWorkspace(t, tables, root) {
  const body = h('div', { class: 'tw-body' });
  const incoming = tables.flatMap((o) => o.foreign_keys.filter((f) => f.refTable === t.name));
  /** @type {[string, () => Promise<Node> | Node, number | null][]} */
  const tabs = [
    ['Data', () => dataTab(t), null],
    [
      'Structure',
      () =>
        structureTab(
          t,
          allTables.map((x) => x.name),
        ),
      t.columns.length,
    ],
    ['Relationships', () => relationshipsTab(t, incoming), t.foreign_keys.length + incoming.length],
    ['Policies', () => policiesTab(t), t.policies.length],
    ['Indexes', () => indexesTab(t), null],
    ['Triggers', () => triggersTab(t), null],
  ];
  const tabBar = h('div', { class: 'tabs tw-tabs', role: 'tablist', 'aria-label': 'Table views' });
  let current = 'Data';
  /** @param {string} name */
  const show = async (name) => {
    current = name;
    for (const b of tabBar.children) {
      const on = b.getAttribute('data-tab') === name;
      b.setAttribute('aria-selected', String(on));
      b.setAttribute('tabindex', on ? '0' : '-1');
      b.classList.toggle('active', on);
    }
    replace(body, h('div', { class: 'loading tw-pad' }, 'Loading…'));
    try {
      const tab = tabs.find(([n]) => n === name);
      replace(body, await /** @type {any} */ (tab)[1]());
    } catch (e) {
      replace(body, h('div', { class: 'card error-card tw-pad' }, /** @type {Error} */ (e).message));
    }
  };
  tabs.forEach(([name, , count], i) =>
    tabBar.appendChild(
      h(
        'button',
        {
          role: 'tab',
          class: 'tab',
          'data-tab': name,
          onclick: () => show(name),
          onkeydown: (/** @type {KeyboardEvent} */ e) => {
            const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
            if (!d) return;
            const next = tabs[(i + d + tabs.length) % tabs.length][0];
            void show(next);
            /** @type {HTMLElement | null} */ (tabBar.querySelector(`[data-tab="${next}"]`))?.focus();
          },
        },
        name,
        count ? h('span', { class: 'count' }, String(count)) : null,
      ),
    ),
  );

  const isTable = t.kind === 'table';
  // Platform schemas are browse-only (gap batch 9).
  const writable = isTable && !S.read_only;
  const actions = [
    h(
      'button',
      {
        class: 'secondary icon-only tw-only-narrow',
        title: 'Tables',
        'aria-label': 'Show the table explorer',
        onclick: () => root.classList.toggle('explorer-open'),
      },
      icon('table'),
    ),
    h(
      'button',
      {
        class: 'secondary icon-only explorer-show',
        title: 'Show the explorer',
        'aria-label': 'Show the explorer',
        onclick: () => {
          root.classList.remove('explorer-closed');
          savePrefs({ explorer: true });
        },
      },
      icon('sidebar'),
    ),
    h(
      'button',
      { class: 'secondary icon-only', title: 'Refresh', 'aria-label': 'Refresh', onclick: () => show(current) },
      icon('refresh'),
    ),
    writable && !t.rls_enabled
      ? h(
          'button',
          {
            class: 'warn',
            title: 'Anyone with table privileges can read and change every row',
            onclick: () =>
              sqlAction(`ALTER TABLE ${sref(t.name)} ENABLE ROW LEVEL SECURITY`, 'Row level security enabled'),
          },
          icon('lock'),
          'Enable RLS',
        )
      : null,
    writable
      ? h(
          'button',
          {
            class: 'secondary',
            title: t.realtime
              ? 'Stop streaming changes to subscribers'
              : 'Stream inserts, updates and deletes to subscribers',
            onclick: () =>
              sqlAction(
                t.realtime
                  ? `DROP TRIGGER bauta_realtime ON ${sref(t.name)}`
                  : `SELECT realtime.enable('${sref(t.name).replace(/'/g, "''")}')`,
                t.realtime ? 'Realtime disabled' : 'Realtime enabled',
              ),
          },
          icon('radio'),
          t.realtime ? 'Disable realtime' : 'Enable realtime',
        )
      : null,
    writable
      ? h(
          'button',
          {
            class: 'danger-ghost',
            onclick: async () => {
              if (
                await confirmDialog(`Drop table "${t.name}" and all its data? This cannot be undone.`, 'Drop table')
              ) {
                await sqlAction(`DROP TABLE ${sref(t.name)}`, 'Table dropped');
                invalidatePaletteTables();
                location.hash = S.name === S.base ? '#/tables' : `#/tables?schema=${encodeURIComponent(S.name)}`;
              }
            },
          },
          icon('trash'),
          'Drop',
        )
      : null,
    writable
      ? h(
          'button',
          {
            class: 'secondary',
            title: 'Import rows from a CSV file or pasted data',
            onclick: () =>
              importRows(t).then((n) => {
                if (n) void show('Data');
              }),
          },
          icon('upload'),
          'Import',
        )
      : null,
    writable
      ? h(
          'button',
          {
            onclick: () =>
              insertRow(t).then((ok) => {
                if (ok) void show('Data');
              }),
          },
          icon('plus'),
          'Insert row',
        )
      : null,
  ];

  const head = h(
    'header',
    { class: 'page-header tw-head' },
    h(
      'div',
      { class: 'tw-title' },
      h(
        'div',
        { class: 'tw-eyebrow' },
        S.name,
        h('span', null, '·'),
        isTable ? 'table' : 'view',
        S.read_only ? [h('span', null, '·'), 'read-only'] : null,
      ),
      h('h1', null, t.name),
      h(
        'div',
        { class: 'tw-meta' },
        isTable
          ? t.rls_enabled
            ? h('span', { class: 'badge good' }, icon('lock'), 'RLS on')
            : h('span', { class: 'badge bad' }, 'RLS off')
          : null,
        t.realtime ? h('span', { class: 'badge accent' }, icon('radio'), 'Realtime') : null,
        t.row_estimate > 0
          ? h('span', { class: 'badge', title: 'PostgreSQL’s estimate' }, `~${compact(t.row_estimate)} rows`)
          : null,
        h('span', { class: 'badge' }, `${t.columns.length} columns`),
        t.primary_key.length
          ? h('span', { class: 'badge', title: 'Primary key' }, 'PK ', t.primary_key.join(', '))
          : h('span', { class: 'badge warn' }, 'no primary key'),
        t.comment ? h('span', { class: 'tw-comment' }, t.comment) : null,
      ),
    ),
    h('div', { class: 'actions' }, actions),
  );
  void show('Data');
  return h('div', { class: 'tw-ws' }, head, tabBar, body);
}

/** @param {string} sql @param {string} message */
async function sqlAction(sql, message) {
  try {
    const r = await api.sql(sql);
    if (r.error) throw new Error(r.error.message);
    toast(message);
    await refresh();
  } catch (e) {
    reportError(e);
  }
}

// ---------------------------------------------------------------------------- data tab

/** Filters passed in the URL (#/tables/name?col=x&op=eq&v=1), e.g. from a foreign key link. */
function filterFromHash() {
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  return q.get('col') ? { col: q.get('col') ?? '', op: q.get('op') ?? 'eq', value: q.get('v') ?? '' } : null;
}

/** @param {TableInfo} t */
function dataTab(t) {
  const hidden = new Set(prefs().hidden?.[t.name] ?? []);
  const state = {
    page: 0,
    pageSize: PAGE_SIZES.includes(Number(prefs().pageSize)) ? Number(prefs().pageSize) : 50,
    order: t.primary_key[0] ? `${t.primary_key[0]}.asc` : '',
    filter: filterFromHash() ?? { col: t.columns[0]?.name ?? '', op: 'eq', value: '' },
    /** Extra conditions and groups (DB-48). @type {{ match: 'and' | 'or'; conds: { col: string; op: string; value: string }[]; groups: { match: 'and' | 'or'; conds: { col: string; op: string; value: string }[] }[] }} */
    adv: { match: 'and', conds: [], groups: [] },
    search: '',
    total: 0,
    /** @type {Record<string, unknown>[]} */
    rows: [],
    /** @type {Map<string, Record<string, unknown>>} */
    selected: new Map(),
    /** @type {Record<string, number>} */
    widths: {},
  };
  const editable = t.kind === 'table' && t.primary_key.length > 0 && !S.read_only;
  const textCols = t.columns.filter(isTextual);
  const gridHost = h('div', { class: 'grid-wrap data-wrap' });
  const foot = h('div', { class: 'tw-foot' });
  const bulk = h('div', { class: 'toolbar bulk tw-bulk', hidden: true });

  /** @param {Record<string, unknown>} row */
  const keyOf = (row) => JSON.stringify(t.primary_key.map((k) => row[k]));
  /** One condition as `column.op.value`, quoting values that contain separators. @param {{ col: string; op: string; value: string }} c */
  const cond = (c) => {
    const v = c.value;
    const raw = c.op === 'in' || c.op === 'is' || !/[,()"\s]/.test(v);
    return `${c.col}.${c.op}.${raw ? v : `"${v.replace(/"/g, '\\"')}"`}`;
  };

  function query(withPaging = true) {
    /** @type {Record<string, string>} */
    const q = { select: '*' };
    if (withPaging) {
      q.limit = String(state.pageSize);
      q.offset = String(state.page * state.pageSize);
    }
    if (state.order) q.order = state.order;
    // Filters (DB-48): the quick condition plus any extra conditions and nested groups, matched
    // all or any, become one logic tree; the text search is ANDed with it.
    const conds = [state.filter, ...state.adv.conds].filter((c) => c.value !== '').map(cond);
    const groups = state.adv.groups
      .map((g) => ({ match: g.match, parts: g.conds.filter((c) => c.value !== '').map(cond) }))
      .filter((g) => g.parts.length)
      .map((g) => `${g.match}(${g.parts.join(',')})`);
    /** @type {string[]} */
    const top = [];
    if (state.adv.match === 'or' && conds.length + groups.length > 1)
      top.push(`or(${[...conds, ...groups].join(',')})`);
    else top.push(...conds, ...groups);
    const s = state.search.replace(/[,()"\\]/g, ' ').trim();
    if (s && textCols.length) top.push(`or(${textCols.map((c) => `${c.name}.ilike.*${s}*`).join(',')})`);
    const simple = top.length === 1 && !/^(and|or)\(/.test(top[0]) ? /^([^.]+)\.(.*)$/.exec(top[0]) : null;
    if (simple) q[simple[1]] = simple[2];
    else if (top.length === 1) q[top[0].slice(0, top[0].indexOf('('))] = top[0].slice(top[0].indexOf('('));
    else if (top.length) q.and = `(${top.join(',')})`;
    return q;
  }

  async function load() {
    gridHost.setAttribute('aria-busy', 'true');
    if (!state.rows.length)
      replace(
        gridHost,
        h(
          'div',
          { class: 'grid-skeleton', 'aria-hidden': 'true' },
          Array.from({ length: 8 }, () => h('span')),
        ),
      );
    try {
      const res = await api.request('GET', `/rest/v1/${encodeURIComponent(t.name)}`, {
        query: query(),
        headers: prof(false, { prefer: 'count=exact' }),
        as: 'response',
      });
      if (!res.ok) throw new Error((await res.json()).message);
      state.rows = await res.json();
      state.total = Number((res.headers.get('content-range') ?? '*/0').split('/')[1]) || 0;
      state.selected.clear();
      renderGrid();
      renderFoot();
      renderBulk();
    } catch (e) {
      replace(
        gridHost,
        h(
          'div',
          { class: 'callout bad tw-pad' },
          h('strong', null, 'Could not load rows. '),
          /** @type {Error} */ (e).message,
        ),
      );
      replace(foot);
    } finally {
      gridHost.removeAttribute('aria-busy');
    }
  }

  function visibleColumns() {
    return t.columns.filter((c) => !hidden.has(c.name));
  }

  function renderGrid() {
    const cols = visibleColumns();
    if (state.rows.length === 0) {
      // Any filter at all, advanced conditions and groups included.
      const filtered =
        state.filter.value !== '' ||
        state.search ||
        state.adv.conds.some((c) => c.value !== '') ||
        state.adv.groups.some((g) => g.conds.some((c) => c.value !== ''));
      replace(
        gridHost,
        h(
          'div',
          { class: 'empty grid-empty' },
          h('strong', null, 'No rows.'),
          h('p', null, filtered ? 'Nothing matches the filter or search.' : `${t.name} is empty.`),
          !filtered && t.kind === 'table'
            ? h(
                'button',
                {
                  class: 'secondary',
                  onclick: () =>
                    insertRow(t).then((ok) => {
                      if (ok) void load();
                    }),
                },
                icon('plus'),
                'Insert the first row',
              )
            : null,
        ),
      );
      return;
    }
    for (const c of cols) state.widths[c.name] ??= defaultWidth(c, state.rows);
    const pkFirst = t.primary_key[0];
    const fixed = editable ? 36 + 72 : 0;
    const total = fixed + cols.reduce((n, c) => n + state.widths[c.name], 0);
    const [ocol, odir] = state.order.split('.');

    const colgroup = h(
      'colgroup',
      null,
      editable ? [h('col', { style: { width: '36px' } }), h('col', { style: { width: '72px' } })] : null,
      cols.map((c) => h('col', { 'data-col': c.name, style: { width: `${state.widths[c.name]}px` } })),
    );
    const allBox = /** @type {HTMLInputElement} */ (
      h('input', {
        type: 'checkbox',
        'aria-label': 'Select all rows on this page',
        onchange: (/** @type {Event} */ e) => {
          const on = /** @type {HTMLInputElement} */ (e.target).checked;
          for (const r of state.rows) {
            if (on) state.selected.set(keyOf(r), r);
            else state.selected.delete(keyOf(r));
          }
          for (const b of gridHost.querySelectorAll('tbody input[type=checkbox]'))
            /** @type {HTMLInputElement} */ (b).checked = on;
          for (const tr of gridHost.querySelectorAll('tbody tr')) tr.classList.toggle('selected', on);
          renderBulk();
        },
      })
    );
    const headRow = h(
      'tr',
      null,
      editable
        ? [
            h('th', { class: 'sel sticky-0' }, allBox),
            h('th', { class: 'row-actions sticky-1' }, h('span', { class: 'sr-only' }, 'Actions')),
          ]
        : null,
      cols.map((c) => {
        const isPk = t.primary_key.includes(c.name);
        const fk = t.foreign_keys.find((f) => f.columns.length === 1 && f.columns[0] === c.name);
        const th = h(
          'th',
          {
            class: [isNumeric(c) && 'num', c.name === pkFirst && editable && 'sticky-2'],
            'aria-sort': ocol === c.name ? (odir === 'desc' ? 'descending' : 'ascending') : null,
          },
          h(
            'button',
            {
              class: 'th-sort',
              title: `Sort by ${c.name}`,
              onclick: () => {
                state.order = `${c.name}.${ocol === c.name && odir === 'asc' ? 'desc' : 'asc'}`;
                state.page = 0;
                load();
              },
            },
            isPk ? h('span', { class: 'key-mark', title: 'Primary key' }, 'PK') : null,
            fk ? h('span', { class: 'key-mark fk', title: `References ${fk.refTable}` }, 'FK') : null,
            c.name,
            ocol === c.name
              ? h('span', { class: 'sort-arrow', 'aria-hidden': 'true' }, odir === 'desc' ? ' ↓' : ' ↑')
              : null,
          ),
          h('small', null, c.type),
          h('span', {
            class: 'col-resize',
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': `Resize ${c.name}`,
            tabindex: '0',
            onpointerdown: (/** @type {PointerEvent} */ e) => startResize(e, c.name),
            onkeydown: (/** @type {KeyboardEvent} */ e) => {
              const d = e.key === 'ArrowRight' ? 16 : e.key === 'ArrowLeft' ? -16 : 0;
              if (!d) return;
              e.preventDefault();
              setWidth(c.name, state.widths[c.name] + d);
            },
          }),
        );
        return th;
      }),
    );

    const body = h(
      'tbody',
      null,
      state.rows.map((row) => {
        const key = keyOf(row);
        const box = /** @type {HTMLInputElement} */ (
          h('input', {
            type: 'checkbox',
            'aria-label': 'Select row',
            checked: state.selected.has(key),
            onchange: (/** @type {Event} */ e) => {
              const on = /** @type {HTMLInputElement} */ (e.target).checked;
              if (on) state.selected.set(key, row);
              else state.selected.delete(key);
              tr.classList.toggle('selected', on);
              allBox.checked = state.selected.size === state.rows.length;
              renderBulk();
            },
          })
        );
        const tr = h(
          'tr',
          {
            tabindex: '0',
            class: state.selected.has(key) ? 'selected' : null,
            onclick: (/** @type {MouseEvent} */ e) => {
              if (/** @type {HTMLElement} */ (e.target).closest('button, input, a, .col-resize')) return;
              inspectRow(t, row, cols, () => load());
            },
            onkeydown: (/** @type {KeyboardEvent} */ e) => {
              if (e.target !== tr) return;
              if (e.key === 'Enter') inspectRow(t, row, cols, () => load());
              else if (e.key === ' ' && editable) {
                e.preventDefault();
                box.click();
              } else if (e.key === 'ArrowDown') /** @type {HTMLElement | null} */ (tr.nextElementSibling)?.focus();
              else if (e.key === 'ArrowUp') /** @type {HTMLElement | null} */ (tr.previousElementSibling)?.focus();
            },
          },
          editable
            ? [
                h('td', { class: 'sel sticky-0' }, box),
                h(
                  'td',
                  { class: 'row-actions sticky-1' },
                  h(
                    'button',
                    {
                      class: 'ghost icon-only small',
                      title: 'Edit row',
                      'aria-label': 'Edit row',
                      onclick: () =>
                        editRow(t, row).then((ok) => {
                          if (ok) void load();
                        }),
                    },
                    icon('edit'),
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost icon-only small',
                      title: 'Delete row',
                      'aria-label': 'Delete row',
                      onclick: () =>
                        deleteRows(t, [row]).then((ok) => {
                          if (ok) void load();
                        }),
                    },
                    icon('trash'),
                  ),
                ),
              ]
            : null,
          cols.map((c) => {
            const v = row[c.name];
            const text = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
            return h(
              'td',
              {
                class: [isNumeric(c) && 'num', c.name === pkFirst && editable && 'sticky-2'],
                title: text.length > 24 ? text.slice(0, 2000) : null,
              },
              gridCell(c, v),
            );
          }),
        );
        return tr;
      }),
    );
    const table = h(
      'table',
      { class: 'grid data-grid', style: { width: `${total}px` } },
      colgroup,
      h('thead', null, headRow),
      body,
    );
    replace(gridHost, table);

    /** @param {string} name @param {number} w */
    function setWidth(name, w) {
      state.widths[name] = Math.max(64, Math.min(900, Math.round(w)));
      const col = /** @type {HTMLElement | null} */ (
        colgroup.querySelector(`col[data-col="${window.CSS.escape(name)}"]`)
      );
      if (col) col.style.width = `${state.widths[name]}px`;
      table.style.width = `${fixed + visibleColumns().reduce((n, c) => n + state.widths[c.name], 0)}px`;
    }
    /** @param {PointerEvent} e @param {string} name */
    function startResize(e, name) {
      e.preventDefault();
      const x0 = e.clientX;
      const w0 = state.widths[name];
      const move = (/** @type {PointerEvent} */ ev) => setWidth(name, w0 + ev.clientX - x0);
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        document.body.classList.remove('resizing');
      };
      document.body.classList.add('resizing');
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    }
  }

  function renderFoot() {
    const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
    const from = state.rows.length ? state.page * state.pageSize + 1 : 0;
    replace(
      foot,
      h(
        'span',
        { class: 'muted' },
        `${from.toLocaleString()}–${(state.page * state.pageSize + state.rows.length).toLocaleString()} of ${state.total.toLocaleString()} rows`,
      ),
      h('span', { class: 'spacer' }),
      h(
        'label',
        { class: 'check muted' },
        'Rows per page',
        h(
          'select',
          {
            'aria-label': 'Rows per page',
            onchange: (/** @type {Event} */ e) => {
              state.pageSize = Number(/** @type {HTMLSelectElement} */ (e.target).value);
              state.page = 0;
              savePrefs({ pageSize: state.pageSize });
              load();
            },
          },
          PAGE_SIZES.map((n) => h('option', { value: String(n), selected: n === state.pageSize }, String(n))),
        ),
      ),
      h('span', { class: 'muted' }, `Page ${state.page + 1} of ${pages}`),
      h(
        'button',
        {
          class: 'secondary',
          disabled: state.page === 0,
          onclick: () => {
            state.page--;
            load();
          },
        },
        'Previous',
      ),
      h(
        'button',
        {
          class: 'secondary',
          disabled: state.page + 1 >= pages,
          onclick: () => {
            state.page++;
            load();
          },
        },
        'Next',
      ),
    );
  }

  function renderBulk() {
    const n = state.selected.size;
    bulk.hidden = n === 0;
    if (!n) return;
    replace(
      bulk,
      h('strong', null, `${n} ${n === 1 ? 'row' : 'rows'} selected`),
      h(
        'button',
        {
          class: 'secondary small',
          onclick: async () => {
            await copyText(
              JSON.stringify([...state.selected.values()], null, 2),
              `Copied ${n} ${n === 1 ? 'row' : 'rows'} as JSON`,
            );
          },
        },
        icon('copy'),
        'Copy as JSON',
      ),
      h(
        'button',
        {
          class: 'danger-ghost small',
          onclick: () =>
            deleteRows(t, [...state.selected.values()]).then((ok) => {
              if (ok) void load();
            }),
        },
        icon('trash'),
        'Delete selected',
      ),
      h('span', { class: 'spacer' }),
      h(
        'button',
        {
          class: 'ghost small',
          onclick: () => {
            state.selected.clear();
            renderGrid();
            renderBulk();
          },
        },
        'Clear selection',
      ),
    );
  }

  // Toolbar: filter, search, columns, export, insert.
  const colSelect = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        'aria-label': 'Filter column',
        onchange: (/** @type {Event} */ e) => (state.filter.col = /** @type {HTMLSelectElement} */ (e.target).value),
      },
      t.columns.map((c) => h('option', { value: c.name, selected: c.name === state.filter.col }, c.name)),
    )
  );
  const opSelect = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        'aria-label': 'Operator',
        onchange: (/** @type {Event} */ e) => (state.filter.op = /** @type {HTMLSelectElement} */ (e.target).value),
      },
      OPS.map((o) => h('option', { value: o, selected: o === state.filter.op }, o)),
    )
  );
  const valueInput = /** @type {HTMLInputElement} */ (
    h('input', {
      placeholder: 'value · in: (a,b) · like: *x*',
      'aria-label': 'Filter value',
      value: state.filter.value,
    })
  );
  let searchTimer = 0;
  const searchInput = textCols.length
    ? h('input', {
        type: 'search',
        class: 'tw-search',
        placeholder: `Search ${textCols.length === 1 ? textCols[0].name : 'text columns'}`,
        'aria-label': 'Search rows',
        title: `Searches ${textCols.map((c) => c.name).join(', ')}`,
        oninput: (/** @type {Event} */ e) => {
          clearTimeout(searchTimer);
          searchTimer = window.setTimeout(() => {
            state.search = /** @type {HTMLInputElement} */ (e.target).value;
            state.page = 0;
            load();
          }, 250);
        },
      })
    : null;

  const colsMenu = h('div', { class: 'menu cols-menu', role: 'menu', hidden: true });
  const colsBtn = h(
    'button',
    {
      type: 'button',
      class: 'secondary icon-only',
      title: 'Show or hide columns',
      'aria-label': 'Columns',
      'aria-haspopup': 'menu',
      onclick: () => {
        colsMenu.hidden = !colsMenu.hidden;
        if (!colsMenu.hidden) renderColsMenu();
      },
    },
    icon('columns'),
  );
  function renderColsMenu() {
    replace(
      colsMenu,
      h('div', { class: 'menu-note' }, 'Shown columns'),
      t.columns.map((c) =>
        h(
          'label',
          { class: 'check menu-check' },
          h('input', {
            type: 'checkbox',
            checked: !hidden.has(c.name),
            onchange: (/** @type {Event} */ e) => {
              if (/** @type {HTMLInputElement} */ (e.target).checked) hidden.delete(c.name);
              else hidden.add(c.name);
              savePrefs({ hidden: { ...(prefs().hidden ?? {}), [t.name]: [...hidden] } });
              renderGrid();
            },
          }),
          h('span', null, c.name),
          h('small', null, c.type),
        ),
      ),
      h('div', { class: 'menu-sep' }),
      h(
        'button',
        {
          type: 'button',
          onclick: () => {
            hidden.clear();
            savePrefs({ hidden: { ...(prefs().hidden ?? {}), [t.name]: [] } });
            renderColsMenu();
            renderGrid();
          },
        },
        'Show all columns',
      ),
    );
  }
  document.addEventListener('click', (e) => {
    if (
      !colsMenu.hidden &&
      !colsMenu.contains(/** @type {Node} */ (e.target)) &&
      !colsBtn.contains(/** @type {Node} */ (e.target))
    )
      colsMenu.hidden = true;
  });

  async function exportCsv() {
    try {
      const res = await api.request('GET', `/rest/v1/${encodeURIComponent(t.name)}`, {
        query: { ...query(false), limit: '10000' },
        headers: prof(false, { accept: 'text/csv' }),
        as: 'response',
      });
      if (!res.ok) throw new Error((await res.json()).message);
      const url = URL.createObjectURL(await res.blob());
      const a = h('a', { href: url, download: `${t.name}.csv` });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast(`Exported ${t.name}.csv (up to 10,000 rows, with the current filter)`);
    } catch (e) {
      reportError(e);
    }
  }

  // ---------------------------------------------------------------- advanced filters (DB-48)
  const advPanel = h('div', { class: 'adv-filters', hidden: true });
  const advCount = h('span', { class: 'count' });
  const newCond = () => ({ col: t.columns[0]?.name ?? '', op: 'eq', value: '' });
  /** @param {{ col: string; op: string; value: string }} c @param {() => void} remove */
  const condRow = (c, remove) =>
    h(
      'div',
      { class: 'adv-row' },
      h(
        'select',
        {
          'aria-label': 'Column',
          onchange: (/** @type {Event} */ e) => (c.col = /** @type {HTMLSelectElement} */ (e.target).value),
        },
        t.columns.map((col) => h('option', { value: col.name, selected: col.name === c.col }, col.name)),
      ),
      h(
        'select',
        {
          'aria-label': 'Operator',
          onchange: (/** @type {Event} */ e) => (c.op = /** @type {HTMLSelectElement} */ (e.target).value),
        },
        OPS.map((o) => h('option', { value: o, selected: o === c.op }, o)),
      ),
      h('input', {
        'aria-label': 'Value',
        value: c.value,
        placeholder: 'value',
        oninput: (/** @type {Event} */ e) => (c.value = /** @type {HTMLInputElement} */ (e.target).value),
      }),
      h(
        'button',
        {
          type: 'button',
          class: 'ghost icon-only small',
          'aria-label': 'Remove condition',
          title: 'Remove',
          onclick: remove,
        },
        icon('x'),
      ),
    );
  /** @param {'and' | 'or'} value @param {(v: 'and' | 'or') => void} set @param {string} label */
  const matchSelect = (value, set, label) =>
    h(
      'select',
      { 'aria-label': label, onchange: (/** @type {Event} */ e) => set(/** @type {any} */ (e.target).value) },
      h('option', { value: 'and', selected: value === 'and' }, 'all'),
      h('option', { value: 'or', selected: value === 'or' }, 'any'),
    );
  function renderAdv() {
    const n = state.adv.conds.length + state.adv.groups.reduce((m, g) => m + g.conds.length, 0);
    replace(advCount, n ? String(n) : '');
    replace(
      advPanel,
      h(
        'div',
        { class: 'adv-head' },
        h('span', null, 'Rows must match '),
        matchSelect(state.adv.match, (v) => (state.adv.match = v), 'Match all or any conditions'),
        h('span', null, ' of the conditions, including the one above.'),
      ),
      state.adv.conds.map((c, i) =>
        condRow(c, () => {
          state.adv.conds.splice(i, 1);
          renderAdv();
        }),
      ),
      state.adv.groups.map((g, gi) =>
        h(
          'fieldset',
          { class: 'adv-group' },
          h(
            'legend',
            null,
            'Group: ',
            matchSelect(g.match, (v) => (g.match = v), 'Match all or any in this group'),
            ' of',
          ),
          g.conds.map((c, i) =>
            condRow(c, () => {
              g.conds.splice(i, 1);
              if (!g.conds.length) state.adv.groups.splice(gi, 1);
              renderAdv();
            }),
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'ghost small',
              onclick: () => {
                g.conds.push(newCond());
                renderAdv();
              },
            },
            icon('plus'),
            'Condition in group',
          ),
        ),
      ),
      h(
        'div',
        { class: 'adv-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'secondary small',
            onclick: () => {
              state.adv.conds.push(newCond());
              renderAdv();
            },
          },
          icon('plus'),
          'Condition',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'secondary small',
            onclick: () => {
              state.adv.groups.push({ match: 'or', conds: [newCond(), newCond()] });
              renderAdv();
            },
          },
          icon('plus'),
          'Group',
        ),
        h('span', { class: 'spacer' }),
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small',
            onclick: () => {
              state.adv = { match: 'and', conds: [], groups: [] };
              renderAdv();
              state.page = 0;
              load();
            },
          },
          'Reset',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'small',
            onclick: () => {
              state.filter.value = valueInput.value;
              state.page = 0;
              load();
            },
          },
          'Apply filters',
        ),
      ),
    );
  }
  renderAdv();
  const advBtn = h(
    'button',
    {
      type: 'button',
      class: 'secondary',
      'aria-expanded': 'false',
      title: 'More conditions, AND/OR and groups',
      onclick: () => {
        advPanel.hidden = !advPanel.hidden;
        advBtn.setAttribute('aria-expanded', String(!advPanel.hidden));
      },
    },
    icon('plus'),
    'Conditions',
    advCount,
  );

  const toolbar = h(
    'div',
    { class: 'tw-toolbar' },
    h(
      'form',
      {
        class: 'filter-group',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          state.filter.value = valueInput.value;
          state.page = 0;
          load();
        },
      },
      icon('filter'),
      colSelect,
      opSelect,
      valueInput,
      h('button', { type: 'submit', class: 'secondary' }, 'Filter'),
      h(
        'button',
        {
          type: 'button',
          class: 'ghost icon-only',
          title: 'Clear the filter',
          'aria-label': 'Clear',
          onclick: () => {
            valueInput.value = '';
            state.filter.value = '';
            state.page = 0;
            load();
          },
        },
        icon('x'),
      ),
    ),
    advBtn,
    searchInput,
    h('span', { class: 'spacer' }),
    h('div', { class: 'menu-anchor' }, colsBtn, colsMenu),
    h(
      'button',
      {
        type: 'button',
        class: 'secondary icon-only',
        onclick: exportCsv,
        title: 'Export the rows matching the filter as CSV',
        'aria-label': 'Export CSV',
      },
      icon('download'),
    ),
  );
  void load();
  return h('div', { class: 'tw-data' }, toolbar, advPanel, bulk, gridHost, foot);
}

// ---------------------------------------------------------------------------- record inspector

/**
 * A row in a side drawer: every field with its type, the full value, copy buttons and links to
 * referenced rows; edit and delete from here without leaving the table.
 * @param {TableInfo} t @param {Record<string, unknown>} row @param {Column[]} _cols @param {() => void} reload
 */
function inspectRow(t, row, _cols, reload) {
  const dlg = /** @type {HTMLDialogElement} */ (h('dialog', { class: 'drawer', 'aria-label': `Row in ${t.name}` }));
  const close = () => {
    dlg.close();
    dlg.remove();
  };
  const pk = t.primary_key.map((k) => `${k} = ${row[k]}`).join(', ');
  /** @param {string} text @param {string} what */
  const copy = async (text, what) => {
    await copyText(text, `Copied ${what}`);
  };
  const fields = t.columns.map((c) => {
    const v = row[c.name];
    const text = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v);
    const fk = t.foreign_keys.find((f) => f.columns.length === 1 && f.columns[0] === c.name);
    return h(
      'div',
      { class: 'field' },
      h(
        'div',
        { class: 'field-head' },
        h('strong', null, c.name),
        t.primary_key.includes(c.name) ? h('span', { class: 'key-mark' }, 'PK') : null,
        fk ? h('span', { class: 'key-mark fk' }, 'FK') : null,
        h('code', { class: 'field-type' }, c.type),
        h('span', { class: 'spacer' }),
        v !== null && v !== undefined
          ? h(
              'button',
              {
                class: 'ghost icon-only small',
                title: `Copy ${c.name}`,
                'aria-label': `Copy ${c.name}`,
                onclick: () => copy(text, c.name),
              },
              icon('copy'),
            )
          : null,
      ),
      v === null || v === undefined
        ? h('div', { class: 'field-value' }, h('span', { class: 'null' }, 'NULL'))
        : typeof v === 'object'
          ? h('pre', { class: 'field-json' }, text)
          : h(
              'div',
              {
                class: [
                  'field-value',
                  (c.type === 'uuid' || /^timestamp|^date|^time/.test(c.type) || isNumeric(c)) && 'mono',
                ],
              },
              c.type === 'boolean' ? cell(v) : text,
            ),
      fk && v !== null && v !== undefined
        ? h(
            'a',
            {
              class: 'field-link',
              href: tableHref(
                fk.refTable,
                `col=${encodeURIComponent(fk.refColumns[0])}&op=eq&v=${encodeURIComponent(String(v))}`,
              ),
              onclick: () => close(),
            },
            icon('link'),
            `Open ${fk.refTable} where ${fk.refColumns[0]} = ${String(v)}`,
          )
        : null,
    );
  });
  const editable = t.kind === 'table' && t.primary_key.length > 0 && !S.read_only;
  dlg.append(
    h(
      'header',
      null,
      h('div', null, h('h2', null, t.name), h('p', { class: 'fine', style: { margin: '2px 0 0' } }, pk || 'Row')),
      h('button', { class: 'ghost icon-only', 'aria-label': 'Close', onclick: close }, icon('x')),
    ),
    h('div', { class: 'drawer-body' }, fields),
    h(
      'footer',
      { class: 'drawer-foot' },
      h(
        'button',
        { class: 'secondary', onclick: () => copy(JSON.stringify(row, null, 2), 'the row as JSON') },
        icon('copy'),
        'Copy JSON',
      ),
      h('span', { class: 'spacer' }),
      editable
        ? h(
            'button',
            {
              class: 'danger-ghost',
              onclick: async () => {
                if (await deleteRows(t, [row])) {
                  close();
                  reload();
                }
              },
            },
            icon('trash'),
            'Delete',
          )
        : null,
      editable
        ? h(
            'button',
            {
              onclick: async () => {
                if (await editRow(t, row)) {
                  close();
                  reload();
                }
              },
            },
            icon('edit'),
            'Edit row',
          )
        : null,
    ),
  );
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) close();
  });
  document.body.appendChild(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------------------- row forms

/** The message of what `fn` throws, if it throws. @param {() => unknown} fn @returns {string | undefined} */
function problemWith(fn) {
  try {
    fn();
    return undefined;
  } catch (e) {
    return /** @type {Error} */ (e).message;
  }
}

/**
 * Turn form strings into typed values. Blank means "default" on insert and NULL on update (for nullable columns).
 * @param {Column[]} columns @param {Record<string, any>} values @param {'insert' | 'update'} mode
 */
function toRow(columns, values, mode) {
  /** @type {Record<string, unknown>} */
  const row = {};
  for (const c of columns) {
    const v = values[c.name];
    if (v === '' || v === undefined) {
      if (mode === 'update' && v === '') {
        // Cleared while editing: NULL when allowed; an empty string for required text; otherwise
        // say what is wrong (sending nothing gave the server's cryptic "Empty update body").
        if (c.nullable) row[c.name] = null;
        else if (/^(text|character varying|varchar|character|char|citext|name)\b/.test(c.type)) row[c.name] = '';
        else throw new Error(`"${c.name}" is required`);
      }
      continue;
    }
    if (c.type === 'boolean') row[c.name] = v === 'null' ? null : v === 'true';
    else if (isJsonish(c)) {
      try {
        row[c.name] = JSON.parse(v);
      } catch {
        throw new Error(`"${c.name}" must be valid JSON`);
      }
    } else row[c.name] = v;
  }
  return row;
}

/** @param {Column} c @param {unknown} [current] */
function fieldFor(c, current) {
  const label = `${c.name} · ${c.type}${c.nullable ? '' : ' · required'}${c.hasDefault ? ' · has default' : ''}`;
  if (c.type === 'boolean') {
    return {
      name: c.name,
      label,
      type: 'select',
      options: c.nullable ? ['', 'true', 'false', 'null'] : ['', 'true', 'false'],
      value: current === undefined ? '' : String(current),
    };
  }
  const value =
    current === undefined || current === null
      ? ''
      : typeof current === 'object'
        ? JSON.stringify(current)
        : String(current);
  return {
    name: c.name,
    label,
    type: isJsonish(c) || (/text|char/.test(c.type) && value.length > 60) ? 'textarea' : 'text',
    value,
    placeholder: c.hasDefault ? 'default' : c.nullable ? 'NULL' : '',
  };
}

/**
 * Rows of the referenced table for each single-column foreign key, to pick from (DB-50): the key
 * and a readable label (the first text column). Read through the API, so RLS applies.
 * @param {TableInfo} t
 */
async function fkSuggestions(t) {
  /** @type {Record<string, { value: string; label: string }[]>} */
  const out = {};
  await Promise.all(
    t.foreign_keys
      .filter((f) => f.columns.length === 1 && f.refColumns.length === 1)
      .map(async (f) => {
        const ref = allTables.find((x) => x.name === f.refTable);
        const label = ref?.columns.find((c) => isTextual(c) && c.name !== f.refColumns[0]);
        try {
          const rows = await api.request('GET', `/rest/v1/${encodeURIComponent(f.refTable)}`, {
            query: {
              select: [f.refColumns[0], label?.name].filter(Boolean).join(','),
              limit: '200',
              order: `${f.refColumns[0]}.asc`,
            },
            headers: prof(false),
          });
          out[f.columns[0]] = rows.map((/** @type {Record<string, unknown>} */ r) => ({
            value: String(r[f.refColumns[0]]),
            label: label ? `${r[f.refColumns[0]]} · ${r[label.name] ?? ''}` : `${f.refTable} ${r[f.refColumns[0]]}`,
          }));
        } catch {
          /* no access to the referenced table: type the value instead */
        }
      }),
  );
  return out;
}

/** @param {TableInfo} t @param {Record<string, { value: string; label: string }[]>} sugg @param {Column} c @param {unknown} [current] */
function fieldWithFk(t, sugg, c, current) {
  const f = fieldFor(c, current);
  const fk = t.foreign_keys.find((x) => x.columns.length === 1 && x.columns[0] === c.name);
  if (!fk || f.type !== 'text') return f;
  return {
    ...f,
    suggestions: sugg[c.name],
    hint: `References ${fk.refTable}.${fk.refColumns[0]}${sugg[c.name]?.length ? ': pick a row or type a value' : ''}`,
  };
}

/** @param {TableInfo} t */
async function insertRow(t) {
  const sugg = await fkSuggestions(t);
  const values = await formDialog(
    `Insert into ${t.name}`,
    t.columns.map((c) => fieldWithFk(t, sugg, c)),
    'Insert',
    { validate: (v) => problemWith(() => toRow(t.columns, v, 'insert')) },
  );
  if (!values) return false;
  try {
    await api.request('POST', `/rest/v1/${encodeURIComponent(t.name)}`, {
      body: toRow(t.columns, values, 'insert'),
      headers: prof(true),
    });
    toast('Row inserted');
    return true;
  } catch (e) {
    reportError(e);
    return false;
  }
}

/** @param {TableInfo} t @param {Record<string, unknown>} row */
function pkQuery(t, row) {
  return Object.fromEntries(t.primary_key.map((k) => [k, `eq.${row[k]}`]));
}

/** @param {TableInfo} t @param {Record<string, unknown>} row */
async function editRow(t, row) {
  const sugg = await fkSuggestions(t);
  const fields = t.columns.map((c) => fieldWithFk(t, sugg, c, row[c.name]));
  const changedIn = (/** @type {Record<string, any>} */ v) => t.columns.filter((c, i) => v[c.name] !== fields[i].value);
  const values = await formDialog(`Edit ${t.name}`, fields, 'Save', {
    validate: (v) => problemWith(() => toRow(changedIn(v), v, 'update')),
  });
  if (!values) return false;
  // Send only what changed: identity and generated columns can't be written,
  // and untouched values shouldn't be rewritten.
  const changed = changedIn(values);
  if (changed.length === 0) return false;
  try {
    await api.request('PATCH', `/rest/v1/${encodeURIComponent(t.name)}`, {
      query: pkQuery(t, row),
      body: toRow(changed, values, 'update'),
      headers: prof(true),
    });
    toast('Row updated');
    return true;
  } catch (e) {
    reportError(e);
    return false;
  }
}

/** Delete rows by primary key, after confirmation. @param {TableInfo} t @param {Record<string, unknown>[]} rows */
async function deleteRows(t, rows) {
  const n = rows.length;
  if (
    !(await confirmDialog(
      n === 1 ? `Delete this row from ${t.name}?` : `Delete ${n} rows from ${t.name}? This cannot be undone.`,
    ))
  )
    return false;
  try {
    if (t.primary_key.length === 1 && n > 1) {
      const k = t.primary_key[0];
      const list = rows.map((r) => `"${String(r[k]).replace(/["\\]/g, '\\$&')}"`).join(',');
      await api.request('DELETE', `/rest/v1/${encodeURIComponent(t.name)}`, {
        query: { [k]: `in.(${list})` },
        headers: prof(true),
      });
    } else {
      for (const r of rows)
        await api.request('DELETE', `/rest/v1/${encodeURIComponent(t.name)}`, {
          query: pkQuery(t, r),
          headers: prof(true),
        });
    }
    toast(n === 1 ? 'Row deleted' : `${n} rows deleted`);
    return true;
  } catch (e) {
    reportError(e);
    return false;
  }
}

// ---------------------------------------------------------------------------- bulk import (DB-46)

/**
 * Parse CSV (RFC 4180: quoted fields, doubled quotes, newlines in quotes) or tab-separated text.
 * @param {string} text
 * @returns {string[][]}
 */
export function parseDelimited(text) {
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  const sep =
    first.includes('\t') && !first.includes(',') ? '\t' : first.includes(';') && !first.includes(',') ? ';' : ',';
  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.some((v) => v !== '')) rows.push(row);
  return rows;
}

const IMPORT_BATCH = 500;

/** Import rows into a table; resolves with how many were inserted (0 if cancelled). @param {TableInfo} t */
async function importRows(t) {
  return /** @type {Promise<number>} */ (
    dialog(`Import into ${t.name}`, (close) => {
      const area = /** @type {HTMLTextAreaElement} */ (
        h('textarea', {
          rows: 8,
          placeholder: `${t.columns.map((c) => c.name).join(',')}\n…`,
          'aria-label': 'CSV or tab-separated rows',
          oninput: () => preview(),
        })
      );
      const file = /** @type {HTMLInputElement} */ (
        h('input', {
          type: 'file',
          accept: '.csv,.tsv,.txt,text/csv,text/tab-separated-values',
          'aria-label': 'CSV file',
          onchange: async () => {
            const f = file.files?.[0];
            if (!f) return;
            if (f.size > 20 * 1024 * 1024)
              return reportError(
                new Error('Files up to 20 MB can be imported here; use the SQL editor or COPY for more'),
              );
            area.value = await f.text();
            preview();
          },
        })
      );
      const info = h('div', { class: 'import-preview' });
      const go = /** @type {HTMLButtonElement} */ (
        h('button', { type: 'button', disabled: true, onclick: () => run() }, 'Import')
      );
      /** @type {{ header: string[]; rows: string[][] } | null} */
      let parsed = null;

      function preview() {
        const rows = parseDelimited(area.value);
        if (rows.length < 2) {
          parsed = null;
          go.disabled = true;
          replace(info, h('p', { class: 'fine' }, 'The first line names the columns; each following line is a row.'));
          return;
        }
        const header = rows[0].map((x) => x.trim());
        const known = header.filter((x) => t.columns.some((c) => c.name === x));
        const unknown = header.filter((x) => x && !t.columns.some((c) => c.name === x));
        parsed = { header, rows: rows.slice(1) };
        go.disabled = known.length === 0;
        replace(
          info,
          h(
            'p',
            null,
            h('strong', null, `${parsed.rows.length.toLocaleString()} rows`),
            ` · columns: ${known.join(', ') || 'none that match'}`,
          ),
          unknown.length
            ? h('div', { class: 'callout warn' }, `Not in ${t.name}, ignored: ${unknown.join(', ')}`)
            : null,
          h(
            'div',
            { class: 'grid-wrap', style: { maxHeight: '180px' } },
            h(
              'table',
              { class: 'grid compact' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  header.map((x) => h('th', null, x)),
                ),
              ),
              h(
                'tbody',
                null,
                parsed.rows.slice(0, 5).map((r) =>
                  h(
                    'tr',
                    null,
                    header.map((_, i) => h('td', null, r[i] ?? '')),
                  ),
                ),
              ),
            ),
          ),
          h(
            'p',
            { class: 'fine' },
            'Empty cells use the column default. Rows are inserted in batches with your permissions; a failing batch stops the import and earlier batches stay.',
          ),
        );
      }

      async function run() {
        if (!parsed) return;
        const cols = parsed.header.map((name) => t.columns.find((c) => c.name === name) ?? null);
        go.disabled = true;
        let done = 0;
        try {
          for (let i = 0; i < parsed.rows.length; i += IMPORT_BATCH) {
            const batch = parsed.rows.slice(i, i + IMPORT_BATCH).map((r) => {
              /** @type {Record<string, any>} */
              const values = {};
              cols.forEach((c, j) => {
                if (c) values[c.name] = r[j] ?? '';
              });
              return toRow(
                cols.filter((c) => c !== null),
                values,
                'insert',
              );
            });
            await api.request('POST', `/rest/v1/${encodeURIComponent(t.name)}`, {
              body: batch,
              headers: prof(true, { prefer: 'return=minimal' }),
            });
            done += batch.length;
            replace(go, `Imported ${done.toLocaleString()}…`);
          }
          toast(`Imported ${done.toLocaleString()} rows into ${t.name}`);
          close(done);
        } catch (e) {
          reportError(new Error(`Stopped after ${done.toLocaleString()} rows: ${/** @type {Error} */ (e).message}`));
          replace(go, 'Import');
          go.disabled = false;
        }
      }

      preview();
      return h(
        'div',
        { class: 'stack import-dialog' },
        h('label', { class: 'stack' }, h('span', null, 'CSV or TSV file'), file),
        h('label', { class: 'stack' }, h('span', null, 'Or paste rows (from a spreadsheet, CSV or TSV)'), area),
        info,
        h('footer', null, h('button', { type: 'button', class: 'secondary', onclick: () => close(0) }, 'Cancel'), go),
      );
    })
  ).then((n) => n ?? 0);
}

// ---------------------------------------------------------------------------- structure, relationships, policies, indexes, triggers

const COLUMN_TYPES = [
  'text',
  'varchar(255)',
  'integer',
  'bigint',
  'numeric',
  'real',
  'boolean',
  'uuid',
  'date',
  'timestamptz',
  'jsonb',
  'text[]',
  'bytea',
];

/** Every schema change from the Structure tab is shown as SQL, risk-checked and previewed before it runs. */
async function reviewSchemaChange(/** @type {string} */ title, /** @type {string} */ sql) {
  const { reviewChange } = await import('./database.js');
  if (await reviewChange(title, sql)) {
    invalidatePaletteTables();
    await refresh();
  }
}

/** @param {TableInfo} t */
const tableRef = (t) => sref(t.name);

/** @param {TableInfo} t @param {string[]} tables */
async function addColumn(t, tables) {
  const v = await formDialog(
    `Add a column to ${t.name}`,
    [
      { name: 'name', label: 'Name', required: true, placeholder: 'created_by' },
      {
        name: 'type',
        label: 'Type',
        required: true,
        value: 'text',
        suggestions: COLUMN_TYPES.map((x) => ({ value: x, label: x })),
      },
      {
        name: 'default',
        label: 'Default (SQL expression, optional)',
        placeholder: "e.g. now(), 0, 'draft', gen_random_uuid()",
      },
      { name: 'notnull', label: 'Required (NOT NULL)', type: 'checkbox', value: false },
      { name: 'unique', label: 'Unique', type: 'checkbox', value: false },
      {
        name: 'references',
        label: 'References (table.column, optional)',
        placeholder: 'profiles.id',
        suggestions: tables.map((x) => ({ value: `${x}.id`, label: x })),
      },
      { name: 'check', label: 'Check (SQL condition, optional)', placeholder: 'e.g. price >= 0' },
    ],
    'Review SQL',
  );
  if (!v) return;
  let sql = `ALTER TABLE ${tableRef(t)} ADD COLUMN ${qi(v.name)} ${v.type.trim()}`;
  if (v.default.trim()) sql += ` DEFAULT ${v.default.trim()}`;
  if (v.notnull) sql += ' NOT NULL';
  if (v.unique) sql += ' UNIQUE';
  if (v.references.trim()) {
    const [rt, rc] = v.references.trim().split('.');
    sql += ` REFERENCES ${sref(rt)}(${qi(rc ?? 'id')})`;
  }
  if (v.check.trim()) sql += ` CHECK (${v.check.trim()})`;
  const note =
    v.notnull && !v.default.trim() && t.row_estimate > 0
      ? '\n-- NOT NULL without a default fails if the table has rows.'
      : '';
  await reviewSchemaChange(`Add column ${v.name}`, `${sql};${note}`);
}

/** @param {TableInfo} t @param {Column} c */
async function editColumn(t, c) {
  const v = await formDialog(
    `Edit ${t.name}.${c.name}`,
    [
      { name: 'name', label: 'Name', required: true, value: c.name },
      {
        name: 'type',
        label: 'Type',
        required: true,
        value: c.type,
        suggestions: COLUMN_TYPES.map((x) => ({ value: x, label: x })),
      },
      {
        name: 'default',
        label: c.hasDefault
          ? 'Default: leave empty to keep it, or "none" to remove it'
          : 'Default (SQL expression, optional)',
      },
      { name: 'notnull', label: 'Required (NOT NULL)', type: 'checkbox', value: !c.nullable },
    ],
    'Review SQL',
  );
  if (!v) return;
  const tbl = tableRef(t);
  const steps = [];
  let col = qi(c.name);
  if (v.type.trim() !== c.type)
    steps.push(`ALTER TABLE ${tbl} ALTER COLUMN ${col} TYPE ${v.type.trim()} USING ${col}::${v.type.trim()};`);
  if (v.default.trim().toLowerCase() === 'none') steps.push(`ALTER TABLE ${tbl} ALTER COLUMN ${col} DROP DEFAULT;`);
  else if (v.default.trim()) steps.push(`ALTER TABLE ${tbl} ALTER COLUMN ${col} SET DEFAULT ${v.default.trim()};`);
  if (v.notnull !== !c.nullable)
    steps.push(`ALTER TABLE ${tbl} ALTER COLUMN ${col} ${v.notnull ? 'SET' : 'DROP'} NOT NULL;`);
  if (v.name !== c.name) {
    steps.push(`ALTER TABLE ${tbl} RENAME COLUMN ${col} TO ${qi(v.name)};`);
    steps.push('-- Renaming breaks clients, views and functions that use the old name.');
    col = qi(v.name);
  }
  if (!steps.length) return toast('Nothing changed');
  await reviewSchemaChange(`Change column ${c.name}`, steps.join('\n'));
}

/** @param {TableInfo} t @param {Column} c */
async function dropColumn(t, c) {
  await reviewSchemaChange(
    `Drop column ${c.name}`,
    `-- Deletes the column and all its data. Views, indexes and policies that use it may need CASCADE.\nALTER TABLE ${tableRef(t)} DROP COLUMN ${qi(c.name)};`,
  );
}

/** @param {TableInfo} t @param {string[]} tables */
async function addConstraint(t, tables) {
  const v = await formDialog(
    `Add a constraint to ${t.name}`,
    [
      { name: 'kind', label: 'Kind', type: 'select', options: ['unique', 'check', 'foreign key'], value: 'unique' },
      {
        name: 'columns',
        label: 'Columns (comma-separated; unique and foreign key)',
        placeholder: t.columns[1]?.name ?? '',
      },
      { name: 'check', label: 'Condition (check)', placeholder: 'e.g. ends_at > starts_at' },
      {
        name: 'references',
        label: 'References table(columns) (foreign key)',
        placeholder: 'profiles(id)',
        suggestions: tables.map((x) => ({ value: `${x}(id)`, label: x })),
      },
      {
        name: 'ondelete',
        label: 'When the referenced row is deleted',
        type: 'select',
        options: ['no action', 'cascade', 'set null', 'restrict'],
        value: 'no action',
      },
      { name: 'name', label: 'Constraint name (optional)' },
    ],
    'Review SQL',
  );
  if (!v) return;
  const cols = v.columns
    .split(',')
    .map((/** @type {string} */ x) => x.trim())
    .filter(Boolean);
  const named = v.name.trim() ? `CONSTRAINT ${qi(v.name.trim())} ` : '';
  let body;
  if (v.kind === 'check') {
    if (!v.check.trim()) return reportError(new Error('Write the condition for the check constraint'));
    body = `CHECK (${v.check.trim()})`;
  } else {
    if (!cols.length) return reportError(new Error('Name at least one column'));
    const list = cols.map(qi).join(', ');
    if (v.kind === 'unique') body = `UNIQUE (${list})`;
    else {
      const m = /^\s*([\w.]+)\s*\(([^)]*)\)\s*$/.exec(v.references);
      if (!m) return reportError(new Error('References look like table(column)'));
      const refCols = m[2]
        .split(',')
        .map((x) => qi(x.trim()))
        .join(', ');
      body = `FOREIGN KEY (${list}) REFERENCES ${sref(m[1])}(${refCols})${v.ondelete === 'no action' ? '' : ` ON DELETE ${v.ondelete.toUpperCase()}`}`;
    }
  }
  await reviewSchemaChange(`Add ${v.kind} constraint`, `ALTER TABLE ${tableRef(t)} ADD ${named}${body};`);
}

/** Unique, check and foreign key constraints, listed from the catalog. @param {TableInfo} t @param {HTMLElement} el */
async function loadConstraints(t, el) {
  try {
    const r = await api.sql(
      `SELECT conname AS name, contype AS kind, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint WHERE conrelid = '${sref(t.name).replace(/'/g, "''")}'::regclass AND contype IN ('u','c','f','x')
        ORDER BY contype, conname`,
      true,
    );
    if (r.error) throw new Error(r.error.message);
    const res = r.results.at(-1);
    // The SQL API returns rows as arrays, in the order of its columns.
    const rows = (res?.rows ?? []).map((/** @type {unknown[]} */ row) =>
      Object.fromEntries(res.columns.map((/** @type {string} */ c, /** @type {number} */ i) => [c, row[i]])),
    );
    const kinds = /** @type {Record<string, string>} */ ({ u: 'unique', c: 'check', f: 'foreign key', x: 'exclusion' });
    el.className = '';
    replace(
      el,
      rows.length === 0
        ? h('p', { class: 'muted' }, 'No unique, check or foreign key constraints.')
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
                  ['Constraint', 'Kind', 'Definition', ''].map((x) => h('th', null, x)),
                ),
              ),
              h(
                'tbody',
                null,
                rows.map((/** @type {any} */ c) =>
                  h(
                    'tr',
                    null,
                    h('td', null, h('code', null, c.name)),
                    h('td', null, kinds[c.kind] ?? c.kind),
                    h('td', null, h('code', { class: 'fine' }, c.definition)),
                    h(
                      'td',
                      null,
                      api.can('sql:write') && !S.read_only
                        ? h(
                            'button',
                            {
                              class: 'danger-ghost small',
                              onclick: () =>
                                reviewSchemaChange(
                                  `Drop constraint ${c.name}`,
                                  `ALTER TABLE ${tableRef(t)} DROP CONSTRAINT ${qi(c.name)};`,
                                ),
                            },
                            'Drop',
                          )
                        : null,
                    ),
                  ),
                ),
              ),
            ),
          ),
    );
  } catch (e) {
    replace(el, h('p', { class: 'muted' }, /** @type {Error} */ (e).message));
  }
}

/** @param {TableInfo} t @param {string[]} [tables] */
function structureTab(t, tables = []) {
  const canChange = api.can('sql:write') && t.kind === 'table' && !S.read_only;
  const constraints = h('div', { class: 'loading' }, 'Loading constraints…');
  void loadConstraints(t, constraints);
  return h(
    'div',
    { class: 'tw-pad stack' },
    t.comment ? h('p', { class: 'muted', style: { margin: 0 } }, t.comment) : null,
    canChange
      ? h(
          'div',
          { class: 'row-actions' },
          h('button', { class: 'secondary small', onclick: () => addColumn(t, tables) }, icon('plus'), 'Add column'),
          h(
            'button',
            { class: 'secondary small', onclick: () => addConstraint(t, tables) },
            icon('plus'),
            'Add constraint',
          ),
        )
      : null,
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
            ['Column', 'Type', 'Nullable', 'Default', 'Key', ''].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          t.columns.map((c) => {
            const fk = t.foreign_keys.find((f) => f.columns.includes(c.name));
            return h(
              'tr',
              null,
              h('td', null, h('strong', null, c.name)),
              h('td', null, h('code', null, c.type)),
              h('td', null, c.nullable ? 'yes' : h('span', { class: 'muted' }, 'not null')),
              h('td', null, c.hasDefault ? 'yes' : '—'),
              h(
                'td',
                null,
                t.primary_key.includes(c.name) ? h('span', { class: 'badge' }, 'primary key') : null,
                fk
                  ? h(
                      'a',
                      { class: 'badge accent', href: tableHref(fk.refTable) },
                      `→ ${fk.refTable}.${fk.refColumns.join(',')}`,
                    )
                  : null,
              ),
              h(
                'td',
                { class: 'row-actions' },
                canChange
                  ? [
                      h(
                        'button',
                        {
                          class: 'ghost small',
                          'aria-label': `Edit column ${c.name}`,
                          onclick: () => editColumn(t, c),
                        },
                        'Edit',
                      ),
                      t.primary_key.includes(c.name)
                        ? null
                        : h(
                            'button',
                            {
                              class: 'danger-ghost small',
                              'aria-label': `Drop column ${c.name}`,
                              onclick: () => dropColumn(t, c),
                            },
                            'Drop',
                          ),
                    ]
                  : null,
              ),
            );
          }),
        ),
      ),
    ),
    h('h3', null, 'Constraints'),
    constraints,
    h(
      'p',
      { class: 'fine' },
      'Every change is shown as SQL and checked for risk; preview it on a copy before running. For changes to keep, write a ',
      h('a', { href: '#/database/~migrations' }, 'migration'),
      '.',
    ),
  );
}

/** @param {TableInfo} t @param {ForeignKey[]} incoming */
function relationshipsTab(t, incoming) {
  /** @param {ForeignKey} f @param {'out' | 'in'} dir */
  const rowFor = (f, dir) =>
    h(
      'tr',
      null,
      h('td', null, h('code', null, f.name)),
      h(
        'td',
        null,
        dir === 'out'
          ? h('span', null, t.name, '.', f.columns.join(', '))
          : h('a', { href: tableHref(f.table) }, `${f.table}.${f.columns.join(', ')}`),
      ),
      h('td', { class: 'muted', 'aria-hidden': 'true' }, '→'),
      h(
        'td',
        null,
        dir === 'out'
          ? h('a', { href: tableHref(f.refTable) }, `${f.refTable}.${f.refColumns.join(', ')}`)
          : h('span', null, t.name, '.', f.refColumns.join(', ')),
      ),
    );
  /** @param {string} title @param {ForeignKey[]} list @param {'out' | 'in'} dir @param {string} none */
  const section = (title, list, dir, none) =>
    h(
      'section',
      null,
      h('h2', null, title, ' ', h('span', { class: 'badge' }, String(list.length))),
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
                  h('th', null, 'Constraint'),
                  h('th', null, 'From'),
                  h('th', null, ''),
                  h('th', null, 'To'),
                ),
              ),
              h(
                'tbody',
                null,
                list.map((f) => rowFor(f, dir)),
              ),
            ),
          )
        : empty(none),
    );
  return h(
    'div',
    { class: 'tw-pad' },
    section(`${t.name} references`, t.foreign_keys, 'out', 'No foreign keys from this table.'),
    section(`Referenced by`, incoming, 'in', 'No table references this one.'),
    h(
      'p',
      { class: 'fine' },
      'Relationships can be embedded in one API request: ',
      h('code', null, `select=*,${t.foreign_keys[0]?.refTable ?? 'other_table'}(*)`),
    ),
  );
}

/** @param {TableInfo} t */
function policiesTab(t) {
  const addPolicy = async () => {
    const v = await formDialog(
      `New policy on ${t.name}`,
      [
        { name: 'name', label: 'Name', required: true, placeholder: 'Users can read their own rows' },
        {
          name: 'cmd',
          label: 'Command',
          type: 'select',
          options: ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'],
          value: 'SELECT',
        },
        {
          name: 'role',
          label: 'Role',
          type: 'select',
          options: ['authenticated', 'anon', 'public'],
          value: 'authenticated',
        },
        {
          name: 'using',
          label: 'USING (which existing rows)',
          type: 'textarea',
          placeholder: 'user_id = auth.uid()',
          hint: 'Leave empty for INSERT policies.',
        },
        {
          name: 'check',
          label: 'WITH CHECK (which new rows)',
          type: 'textarea',
          placeholder: 'user_id = auth.uid()',
          hint: 'For INSERT/UPDATE/ALL.',
        },
      ],
      'Create policy',
    );
    if (!v) return;
    const sql =
      `CREATE POLICY ${qi(v.name)} ON ${sref(t.name)} FOR ${v.cmd} TO ${v.role}` +
      (v.using.trim() ? ` USING (${v.using})` : '') +
      (v.check.trim() ? ` WITH CHECK (${v.check})` : '');
    await sqlAction(sql, 'Policy created');
  };
  return h(
    'div',
    { class: 'tw-pad stack' },
    !t.rls_enabled && t.kind === 'table'
      ? h(
          'div',
          { class: 'callout bad' },
          h('strong', null, 'Row level security is off. '),
          'Policies have no effect until RLS is enabled, and every role with table privileges can access all rows.',
        )
      : null,
    h(
      'div',
      { class: 'toolbar', style: { margin: 0 } },
      h(
        'span',
        { class: 'muted' },
        t.policies.length ? `${t.policies.length} ${t.policies.length === 1 ? 'policy' : 'policies'}` : '',
      ),
      h('span', { class: 'spacer' }),
      h('a', { class: 'button secondary', href: '#/assistant' }, icon('spark'), 'Build with the assistant'),
      t.kind === 'table' && !S.read_only ? h('button', { onclick: addPolicy }, icon('plus'), 'New policy') : null,
    ),
    t.policies.length === 0
      ? empty(t.rls_enabled ? 'No policies: only the service role can access this table.' : 'No policies.')
      : h(
          'div',
          { class: 'policy-list' },
          t.policies.map((p) =>
            h(
              'article',
              { class: 'policy' },
              h(
                'div',
                { class: 'row-between' },
                h('h3', null, p.name),
                h(
                  'div',
                  { class: 'actions' },
                  h('span', { class: 'badge accent' }, p.cmd),
                  h('span', { class: 'badge' }, p.roles.join(', ')),
                  S.read_only
                    ? null
                    : h(
                        'button',
                        {
                          class: 'ghost icon-only small',
                          title: 'Delete policy',
                          'aria-label': 'Delete policy',
                          onclick: async () => {
                            if (await confirmDialog(`Delete policy "${p.name}"?`))
                              await sqlAction(`DROP POLICY ${qi(p.name)} ON ${sref(t.name)}`, 'Policy deleted');
                          },
                        },
                        icon('trash'),
                      ),
                ),
              ),
              p.using ? h('p', null, h('span', { class: 'policy-k' }, 'USING'), h('code', null, p.using)) : null,
              p.with_check
                ? h('p', null, h('span', { class: 'policy-k' }, 'WITH CHECK'), h('code', null, p.with_check))
                : null,
            ),
          ),
        ),
  );
}

/** @param {TableInfo} t */
async function indexesTab(t) {
  const all = await api.get('/admin/v1/database/indexes');
  const rows = (Array.isArray(all) ? all : (all.rows ?? [])).filter(
    (/** @type {any} */ i) => i.schema === S.name && i.table === t.name,
  );
  return h(
    'div',
    { class: 'tw-pad' },
    rows.length === 0
      ? empty('No indexes.')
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
                ['Name', 'Definition', 'Kind', 'Size', 'Scans'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((/** @type {any} */ i) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('strong', null, i.name)),
                  h('td', { class: 'wrap' }, h('code', null, i.definition)),
                  h(
                    'td',
                    null,
                    i.primary
                      ? h('span', { class: 'badge' }, 'primary')
                      : i.unique
                        ? h('span', { class: 'badge' }, 'unique')
                        : h('span', { class: 'muted' }, i.method),
                    !i.valid ? h('span', { class: 'badge bad' }, 'invalid') : null,
                  ),
                  h('td', { class: 'num' }, bytesShort(Number(i.bytes))),
                  h('td', { class: 'num' }, Number(i.scans).toLocaleString()),
                ),
              ),
            ),
          ),
        ),
    h(
      'p',
      { class: 'fine' },
      'Unused and missing indexes are reported by the ',
      h('a', { href: '#/database/~advisor' }, 'database advisor'),
      '.',
    ),
  );
}

/** @param {TableInfo} t */
async function triggersTab(t) {
  const all = await api.get('/admin/v1/database/triggers');
  const rows = (Array.isArray(all) ? all : (all.rows ?? [])).filter(
    (/** @type {any} */ x) => x.schema === S.name && x.table === t.name,
  );
  return h(
    'div',
    { class: 'tw-pad' },
    rows.length === 0
      ? empty('No triggers.')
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
                ['Name', 'When', 'Function', 'State'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((/** @type {any} */ x) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('strong', null, x.name),
                    x.platform ? h('span', { class: 'badge', title: 'Managed by BautaBase' }, 'BautaBase') : null,
                  ),
                  h('td', null, `${x.timing} ${x.events.join(' or ')} · for each ${x.level.toLowerCase()}`),
                  h('td', null, h('code', null, x.function)),
                  h(
                    'td',
                    null,
                    x.enabled
                      ? h('span', { class: 'badge good' }, 'enabled')
                      : h('span', { class: 'badge warn' }, 'disabled'),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

/** @param {number} n */
function bytesShort(n) {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
}

// ---------------------------------------------------------------------------- new table

/** Types offered in the column grid: Postgres names, most used first. */
const GRID_TYPES = [
  'bigint',
  'integer',
  'smallint',
  'numeric',
  'real',
  'double precision',
  'text',
  'varchar(255)',
  'uuid',
  'boolean',
  'timestamptz',
  'timestamp',
  'date',
  'time',
  'interval',
  'jsonb',
  'json',
  'bytea',
  'inet',
];
/** Defaults that make sense for a type. @param {string} type */
function defaultsFor(type) {
  const t = type.replace(/\[\]$/, '');
  if (/^(bigint|integer|smallint)$/.test(t)) return ['identity', '0'];
  if (t === 'uuid') return ['gen_random_uuid()', 'auth.uid()'];
  if (/^timestamp/.test(t)) return ['now()'];
  if (t === 'date') return ['current_date'];
  if (t === 'boolean') return ['false', 'true'];
  if (/^jsonb?$/.test(t)) return [`'{}'::${t}`, `'[]'::${t}`];
  if (/^(text|varchar)/.test(t)) return ["''"];
  return [];
}
/** User-defined enum types of the current schema, offered as column types. @type {string[]} */
let enumTypes = [];

/**
 * @typedef {{ name: string; type: string; array: boolean; default: string; primary: boolean; required: boolean;
 *   unique: boolean; references: string; ondelete: string }} NewColumn
 */

/** The CREATE TABLE statements for the column grid. Throws with a readable message on a mistake. @param {{ name: string; comment: string; rls: boolean; realtime: boolean; owner: boolean; access?: 'authenticated' | 'public' | 'none'; columns: NewColumn[] }} v */
export function createTableSql(v) {
  const NAME = /^[a-z_][a-z0-9_]{0,62}$/;
  if (!NAME.test(v.name)) throw new Error('Table names: lowercase letters, digits and _, starting with a letter or _');
  if (!v.columns.length) throw new Error('Add at least one column');
  const seen = new Set();
  const defs = [];
  const pk = [];
  for (const c of v.columns) {
    if (!NAME.test(c.name)) throw new Error(`Column "${c.name}": lowercase letters, digits and _`);
    if (seen.has(c.name)) throw new Error(`Two columns are called ${c.name}`);
    seen.add(c.name);
    const base = c.type.trim();
    if (!SAFE_TYPE.test(base) && !enumTypes.includes(base))
      throw new Error(`Column ${c.name}: "${base}" is not a type name`);
    if (/[;]|--|\/\*/.test(c.default)) throw new Error(`Column ${c.name}: a default is one expression`);
    const type = `${enumTypes.includes(base) ? qi(base) : base}${c.array ? '[]' : ''}`;
    let def = `${qi(c.name)} ${type}`;
    const d = c.default.trim();
    if (d === 'identity') {
      if (c.array || !/^(bigint|integer|smallint)$/.test(base))
        throw new Error(`Column ${c.name}: identity needs bigint, integer or smallint`);
      def += ' GENERATED BY DEFAULT AS IDENTITY';
    } else if (d) def += ` DEFAULT ${d}`;
    if (c.required || c.primary) def += ' NOT NULL';
    if (c.unique && !c.primary) def += ' UNIQUE';
    if (c.references) {
      const dot = c.references.lastIndexOf('.');
      const table = c.references.slice(0, dot);
      const col = c.references.slice(dot + 1);
      const target = table.includes('.')
        ? table
            .split('.')
            .map((x) => qi(x))
            .join('.')
        : sref(table);
      def += ` REFERENCES ${target}(${qi(col)})`;
      if (c.ondelete && c.ondelete !== 'no action') def += ` ON DELETE ${c.ondelete.toUpperCase()}`;
    }
    if (c.primary) pk.push(qi(c.name));
    defs.push(def);
  }
  if (pk.length) defs.push(`PRIMARY KEY (${pk.join(', ')})`);
  const t = sref(v.name);
  const stmts = [`CREATE TABLE ${t} (\n  ${defs.join(',\n  ')}\n)`];
  if (v.comment.trim()) stmts.push(`COMMENT ON TABLE ${t} IS '${v.comment.trim().replace(/'/g, "''")}'`);
  if (v.rls) stmts.push(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
  const owned = v.columns.some((c) => c.name === 'user_id' && c.default.trim() === 'auth.uid()');
  // The Data API reaches a table only with grants: the roles a request runs as (as in Supabase,
  // where new tables are granted to anon and authenticated; row level security then decides rows).
  const access = v.access ?? 'authenticated';
  if (access !== 'none') {
    const warn = v.rls
      ? ''
      : `-- Row level security is off: every signed-in user can read and change every row${access === 'public' ? ', and anyone with the publishable key can read them' : ''}\n`;
    stmts.push(`${warn}GRANT SELECT, INSERT, UPDATE, DELETE ON ${t} TO authenticated`);
    if (access === 'public') stmts.push(`GRANT SELECT ON ${t} TO anon`);
  }
  stmts.push(`GRANT ALL ON ${t} TO service_role`);
  if (v.owner && owned) {
    if (access === 'none') stmts.push(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${t} TO authenticated`);
    if (v.rls)
      stmts.push(
        `CREATE POLICY "owner access" ON ${t} FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid())`,
      );
  }
  if (v.realtime) stmts.push(`SELECT realtime.enable('${t.replace(/'/g, "''")}')`);
  return stmts.join(';\n') + ';';
}

/** The new table form: a column grid with types, defaults, keys and references, and the SQL it runs. */
async function newTable() {
  if (!api.can('sql:write')) return reportError(new Error('Creating tables needs the sql:write permission'));
  /** @type {NewColumn[]} */
  const columns = [
    {
      name: 'id',
      type: 'bigint',
      array: false,
      default: 'identity',
      primary: true,
      required: true,
      unique: false,
      references: '',
      ondelete: 'no action',
    },
    {
      name: 'user_id',
      type: 'uuid',
      array: false,
      default: 'auth.uid()',
      primary: false,
      required: true,
      unique: false,
      references: 'auth.users.id',
      ondelete: 'cascade',
    },
    {
      name: 'created_at',
      type: 'timestamptz',
      array: false,
      default: 'now()',
      primary: false,
      required: true,
      unique: false,
      references: '',
      ondelete: 'no action',
    },
  ];
  // Columns another table can point at: single-column primary keys here, and auth.users.
  const targets = [
    ...allTables
      .filter((t) => t.kind === 'table' && t.primary_key.length === 1)
      .map((t) => `${t.name}.${t.primary_key[0]}`),
    'auth.users.id',
  ];
  const name = /** @type {HTMLInputElement} */ (
    h('input', { 'aria-label': 'Name', placeholder: 'todos', oninput: () => preview() })
  );
  const comment = /** @type {HTMLInputElement} */ (
    h('input', { 'aria-label': 'Description', placeholder: 'Optional', oninput: () => preview() })
  );
  /** @param {string} label @param {boolean} on */
  const check = (label, on) => {
    const box = /** @type {HTMLInputElement} */ (
      h('input', { type: 'checkbox', checked: on, onchange: () => preview() })
    );
    return { box, el: h('label', { class: 'check' }, box, h('span', null, label)) };
  };
  const rls = check('Enable row level security (recommended)', true);
  const realtime = check('Stream changes to realtime subscribers', false);
  const owner = check('Owners read and write their own rows (needs user_id)', true);
  const access = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'API access', 'data-field': 'api-access', onchange: () => preview() },
      h('option', { value: 'authenticated', selected: true }, 'Signed-in users (authenticated)'),
      h('option', { value: 'public' }, 'Signed-in users, and anyone can read (anon)'),
      h('option', { value: 'none' }, 'No API access (only the service role and SQL)'),
    )
  );
  const body = h('tbody');
  const sqlBox = h('pre', { class: 'sql-preview' });
  const problem = h('p', { class: 'error-text', role: 'alert' });
  const typeList = h(
    'datalist',
    { id: 'new-table-types' },
    [...GRID_TYPES, ...enumTypes].map((x) => h('option', { value: x })),
  );

  function preview() {
    try {
      replace(sqlBox, createTableSql(values()));
      replace(problem);
      return true;
    } catch (e) {
      replace(problem, /** @type {Error} */ (e).message);
      return false;
    }
  }
  function values() {
    return {
      name: name.value.trim(),
      comment: comment.value,
      rls: rls.box.checked,
      realtime: realtime.box.checked,
      owner: owner.box.checked,
      access: /** @type {'authenticated' | 'public' | 'none'} */ (access.value),
      columns,
    };
  }
  function render() {
    replace(
      body,
      columns.map((c, i) => {
        /** @param {keyof NewColumn} k @param {Record<string, unknown>} attrs */
        const input = (k, attrs) =>
          h('input', {
            value: /** @type {string} */ (c[k]),
            ...attrs,
            oninput: (/** @type {Event} */ e) => {
              /** @type {any} */ (c)[k] = /** @type {HTMLInputElement} */ (e.target).value;
              if (k === 'type') renderDefaults();
              preview();
            },
          });
        /** @param {keyof NewColumn} k @param {string} label */
        const flag = (k, label) =>
          h('input', {
            type: 'checkbox',
            checked: Boolean(c[k]),
            'aria-label': `${label}: ${c.name || `column ${i + 1}`}`,
            title: label,
            onchange: (/** @type {Event} */ e) => {
              /** @type {any} */ (c)[k] = /** @type {HTMLInputElement} */ (e.target).checked;
              preview();
            },
          });
        const defaults = h('datalist', { id: `new-table-def-${i}` });
        const renderDefaults = () =>
          replace(
            defaults,
            defaultsFor(c.type).map((x) => h('option', { value: x })),
          );
        renderDefaults();
        const refSelect = h(
          'select',
          {
            'aria-label': `References: ${c.name || `column ${i + 1}`}`,
            onchange: (/** @type {Event} */ e) => {
              c.references = /** @type {HTMLSelectElement} */ (e.target).value;
              ondelete.hidden = !c.references;
              preview();
            },
          },
          h('option', { value: '' }, '—'),
          targets.map((x) => h('option', { value: x, selected: x === c.references }, x)),
        );
        const ondelete = h(
          'select',
          {
            'aria-label': `On delete: ${c.name || `column ${i + 1}`}`,
            title: 'When the referenced row is deleted',
            hidden: !c.references,
            onchange: (/** @type {Event} */ e) => {
              c.ondelete = /** @type {HTMLSelectElement} */ (e.target).value;
              preview();
            },
          },
          ['no action', 'cascade', 'set null', 'restrict'].map((x) =>
            h('option', { value: x, selected: x === c.ondelete }, x === 'no action' ? 'keep' : x),
          ),
        );
        return h(
          'tr',
          null,
          h('td', null, input('name', { 'aria-label': `Column ${i + 1} name`, placeholder: 'name', class: 'mono' })),
          h(
            'td',
            null,
            input('type', { 'aria-label': `Column ${i + 1} type`, list: 'new-table-types', class: 'mono' }),
          ),
          h('td', null, flag('array', 'Array')),
          h(
            'td',
            null,
            input('default', {
              'aria-label': `Column ${i + 1} default`,
              list: `new-table-def-${i}`,
              placeholder: 'NULL',
              class: 'mono',
            }),
            defaults,
          ),
          h('td', null, flag('primary', 'Primary key')),
          h('td', null, flag('required', 'Required (not null)')),
          h('td', null, flag('unique', 'Unique')),
          h('td', { class: 'ct-ref' }, refSelect, ondelete),
          h(
            'td',
            null,
            h(
              'button',
              {
                type: 'button',
                class: 'ghost icon-only small',
                'aria-label': `Remove column ${c.name || i + 1}`,
                title: 'Remove',
                onclick: () => {
                  columns.splice(i, 1);
                  render();
                },
              },
              icon('x'),
            ),
          ),
        );
      }),
    );
    preview();
  }
  /** @param {Partial<NewColumn>} c */
  const add = (c) => {
    columns.push({
      name: '',
      type: 'text',
      array: false,
      default: '',
      primary: false,
      required: false,
      unique: false,
      references: '',
      ondelete: 'no action',
      ...c,
    });
    render();
    /** @type {HTMLInputElement | null} */ (body.querySelector('tr:last-child input'))?.focus();
  };
  render();

  const created = await dialog(`New table in ${S.name}`, (close) =>
    h(
      'div',
      { class: 'form wide create-table' },
      h(
        'div',
        { class: 'grid-2' },
        h('label', null, h('span', null, 'Name'), name),
        h('label', null, h('span', null, 'Description'), comment),
      ),
      h(
        'div',
        { class: 'table-scroll' },
        h(
          'table',
          { class: 'ct-grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Name', 'Type', 'Array', 'Default', 'Primary', 'Required', 'Unique', 'References', ''].map((x) =>
                h('th', null, x),
              ),
            ),
          ),
          body,
        ),
        typeList,
      ),
      h(
        'div',
        { class: 'row-actions' },
        h('button', { type: 'button', class: 'secondary small', onclick: () => add({}) }, icon('plus'), 'Add column'),
        h(
          'button',
          {
            type: 'button',
            class: 'secondary small',
            title: 'user_id uuid, the signed-in user by default, referencing auth.users',
            onclick: () => {
              if (columns.some((c) => c.name === 'user_id')) return;
              add({
                name: 'user_id',
                type: 'uuid',
                default: 'auth.uid()',
                required: true,
                references: 'auth.users.id',
                ondelete: 'cascade',
              });
            },
          },
          icon('plus'),
          'Add user_id',
        ),
      ),
      h(
        'div',
        { class: 'stack' },
        rls.el,
        owner.el,
        realtime.el,
        h('label', { class: 'field' }, h('span', null, 'API access'), access),
      ),
      problem,
      h('details', { open: true }, h('summary', null, 'SQL that will run'), sqlBox),
      h(
        'footer',
        null,
        h('button', { type: 'button', class: 'secondary', onclick: () => close(false) }, 'Cancel'),
        h(
          'button',
          {
            type: 'button',
            onclick: async () => {
              if (!preview()) return;
              try {
                const r = await api.sql(createTableSql(values()));
                if (r.error) throw new Error(r.error.message);
                close(true);
              } catch (e) {
                replace(problem, /** @type {Error} */ (e).message);
              }
            },
          },
          'Create table',
        ),
      ),
    ),
  );
  if (!created) return;
  toast(`Table ${name.value.trim()} created`);
  invalidatePaletteTables();
  location.hash = tableHref(name.value.trim());
}
