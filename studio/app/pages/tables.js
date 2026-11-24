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
import { cell, confirmDialog, dialog, empty, formDialog, h, icon, qi, replace, toast } from '../dom.js';
import { refresh, reportError } from '../main.js';

const OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in'];
const SAFE_TYPE = /^[a-z][a-z0-9_ ]*(\(\d+(,\s*\d+)?\))?(\[\])?$/i;
const PAGE_SIZES = [25, 50, 100, 200];
const PREFS = 'stopalava.studio.tables';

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
  const schema = await api.get('/admin/v1/schema');
  /** @type {TableInfo[]} */
  const tables = schema.tables;
  const selected = tables.find((t) => t.name === params[0]) ?? null;
  const root = h('div', {
    class: ['tw', prefs().explorer === false && 'explorer-closed', !selected && 'nothing-selected'],
  });

  const explorer = explorerPanel(tables, selected, root);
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
            h('h2', null, tables.length ? 'Choose a table' : 'No tables yet'),
            h(
              'p',
              null,
              tables.length
                ? 'Pick a table or view in the explorer to browse and edit its rows, structure and policies.'
                : 'Create a table here, or with SQL. Row level security is on by default.',
            ),
            h(
              'div',
              { class: 'actions', style: { justifyContent: 'center' } },
              h('button', { onclick: newTable }, icon('plus'), 'Create a table'),
              h('a', { class: 'button secondary', href: '#/sql' }, icon('code'), 'Open the SQL editor'),
            ),
          ),
        ),
  );
  replace(root, explorer, main);
  return root;
}

/** @param {TableInfo[]} tables @param {TableInfo | null} selected @param {HTMLElement} root */
function explorerPanel(tables, selected, root) {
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
                          href: `#/tables/${encodeURIComponent(t.name)}`,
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
      h(
        'div',
        null,
        h('strong', null, 'Tables'),
        h('span', { class: 'tx-schema', title: 'The schema the REST API exposes' }, 'public'),
      ),
      h(
        'div',
        { class: 'actions' },
        h(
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
      'Other schemas, functions and types are in ',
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
    ['Structure', () => structureTab(t), t.columns.length],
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
    isTable && !t.rls_enabled
      ? h(
          'button',
          {
            class: 'warn',
            title: 'Anyone with table privileges can read and change every row',
            onclick: () =>
              sqlAction(`ALTER TABLE public.${qi(t.name)} ENABLE ROW LEVEL SECURITY`, 'Row level security enabled'),
          },
          icon('lock'),
          'Enable RLS',
        )
      : null,
    isTable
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
                  ? `DROP TRIGGER stopalava_realtime ON public.${qi(t.name)}`
                  : `SELECT realtime.enable('public.${qi(t.name).replace(/'/g, "''")}')`,
                t.realtime ? 'Realtime disabled' : 'Realtime enabled',
              ),
          },
          icon('radio'),
          t.realtime ? 'Disable realtime' : 'Enable realtime',
        )
      : null,
    isTable
      ? h(
          'button',
          {
            class: 'danger-ghost',
            onclick: async () => {
              if (
                await confirmDialog(`Drop table "${t.name}" and all its data? This cannot be undone.`, 'Drop table')
              ) {
                await sqlAction(`DROP TABLE public.${qi(t.name)}`, 'Table dropped');
                invalidatePaletteTables();
                location.hash = '#/tables';
              }
            },
          },
          icon('trash'),
          'Drop',
        )
      : null,
    isTable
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
      h('div', { class: 'tw-eyebrow' }, 'public', h('span', null, '·'), isTable ? 'table' : 'view'),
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
    search: '',
    total: 0,
    /** @type {Record<string, unknown>[]} */
    rows: [],
    /** @type {Map<string, Record<string, unknown>>} */
    selected: new Map(),
    /** @type {Record<string, number>} */
    widths: {},
  };
  const editable = t.kind === 'table' && t.primary_key.length > 0;
  const textCols = t.columns.filter(isTextual);
  const gridHost = h('div', { class: 'grid-wrap data-wrap' });
  const foot = h('div', { class: 'tw-foot' });
  const bulk = h('div', { class: 'toolbar bulk tw-bulk', hidden: true });

  /** @param {Record<string, unknown>} row */
  const keyOf = (row) => JSON.stringify(t.primary_key.map((k) => row[k]));

  function query(withPaging = true) {
    /** @type {Record<string, string>} */
    const q = { select: '*' };
    if (withPaging) {
      q.limit = String(state.pageSize);
      q.offset = String(state.page * state.pageSize);
    }
    if (state.order) q.order = state.order;
    if (state.filter.value !== '') q[state.filter.col] = `${state.filter.op}.${state.filter.value}`;
    const s = state.search.replace(/[,()"\\]/g, ' ').trim();
    if (s && textCols.length) q.or = `(${textCols.map((c) => `${c.name}.ilike.*${s}*`).join(',')})`;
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
        headers: { prefer: 'count=exact' },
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
      const filtered = state.filter.value !== '' || state.search;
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
            await navigator.clipboard.writeText(JSON.stringify([...state.selected.values()], null, 2));
            toast(`Copied ${n} ${n === 1 ? 'row' : 'rows'} as JSON`);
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
        headers: { accept: 'text/csv' },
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
  return h('div', { class: 'tw-data' }, toolbar, bulk, gridHost, foot);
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
    await navigator.clipboard.writeText(text);
    toast(`Copied ${what}`);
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
              href: `#/tables/${encodeURIComponent(fk.refTable)}?col=${encodeURIComponent(fk.refColumns[0])}&op=eq&v=${encodeURIComponent(String(v))}`,
              onclick: () => close(),
            },
            icon('link'),
            `Open ${fk.refTable} where ${fk.refColumns[0]} = ${String(v)}`,
          )
        : null,
    );
  });
  const editable = t.kind === 'table' && t.primary_key.length > 0;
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
      if (mode === 'update' && c.nullable) row[c.name] = null;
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

/** @param {TableInfo} t */
async function insertRow(t) {
  const values = await formDialog(
    `Insert into ${t.name}`,
    t.columns.map((c) => fieldFor(c)),
    'Insert',
  );
  if (!values) return false;
  try {
    await api.post(`/rest/v1/${encodeURIComponent(t.name)}`, toRow(t.columns, values, 'insert'));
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
  const fields = t.columns.map((c) => fieldFor(c, row[c.name]));
  const values = await formDialog(`Edit ${t.name}`, fields, 'Save');
  if (!values) return false;
  // Send only what changed: identity and generated columns can't be written,
  // and untouched values shouldn't be rewritten.
  const changed = t.columns.filter((c, i) => values[c.name] !== fields[i].value);
  if (changed.length === 0) return false;
  try {
    await api.request('PATCH', `/rest/v1/${encodeURIComponent(t.name)}`, {
      query: pkQuery(t, row),
      body: toRow(changed, values, 'update'),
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
      await api.request('DELETE', `/rest/v1/${encodeURIComponent(t.name)}`, { query: { [k]: `in.(${list})` } });
    } else {
      for (const r of rows)
        await api.request('DELETE', `/rest/v1/${encodeURIComponent(t.name)}`, { query: pkQuery(t, r) });
    }
    toast(n === 1 ? 'Row deleted' : `${n} rows deleted`);
    return true;
  } catch (e) {
    reportError(e);
    return false;
  }
}

// ---------------------------------------------------------------------------- structure, relationships, policies, indexes, triggers

/** @param {TableInfo} t */
function structureTab(t) {
  return h(
    'div',
    { class: 'tw-pad stack' },
    t.comment ? h('p', { class: 'muted', style: { margin: 0 } }, t.comment) : null,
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
            ['Column', 'Type', 'Nullable', 'Default', 'Key'].map((x) => h('th', null, x)),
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
                      { class: 'badge accent', href: `#/tables/${encodeURIComponent(fk.refTable)}` },
                      `→ ${fk.refTable}.${fk.refColumns.join(',')}`,
                    )
                  : null,
              ),
            );
          }),
        ),
      ),
    ),
    h(
      'p',
      { class: 'fine' },
      'Change columns with a migration or in the ',
      h('a', { href: '#/sql' }, 'SQL editor'),
      '; every change is reviewed for risk first in ',
      h('a', { href: '#/database' }, 'Database'),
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
          : h('a', { href: `#/tables/${encodeURIComponent(f.table)}` }, `${f.table}.${f.columns.join(', ')}`),
      ),
      h('td', { class: 'muted', 'aria-hidden': 'true' }, '→'),
      h(
        'td',
        null,
        dir === 'out'
          ? h('a', { href: `#/tables/${encodeURIComponent(f.refTable)}` }, `${f.refTable}.${f.refColumns.join(', ')}`)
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
      `CREATE POLICY ${qi(v.name)} ON public.${qi(t.name)} FOR ${v.cmd} TO ${v.role}` +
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
      t.kind === 'table' ? h('button', { onclick: addPolicy }, icon('plus'), 'New policy') : null,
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
                  h(
                    'button',
                    {
                      class: 'ghost icon-only small',
                      title: 'Delete policy',
                      'aria-label': 'Delete policy',
                      onclick: async () => {
                        if (await confirmDialog(`Delete policy "${p.name}"?`))
                          await sqlAction(`DROP POLICY ${qi(p.name)} ON public.${qi(t.name)}`, 'Policy deleted');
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
    (/** @type {any} */ i) => i.schema === 'public' && i.table === t.name,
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
    (/** @type {any} */ x) => x.schema === 'public' && x.table === t.name,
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
                    x.platform ? h('span', { class: 'badge', title: 'Managed by Stopalava' }, 'Stopalava') : null,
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

async function newTable() {
  const v = await formDialog(
    'New table',
    [
      { name: 'name', label: 'Name', required: true, placeholder: 'todos' },
      {
        name: 'columns',
        label: 'Columns (one per line: name type)',
        type: 'textarea',
        value: 'title text not null\ndone boolean default false',
        hint: 'An id (identity primary key) and created_at are added automatically.',
      },
      { name: 'owned', label: 'Add user_id (defaults to the signed-in user)', type: 'checkbox', value: true },
      { name: 'rls', label: 'Enable row level security (recommended)', type: 'checkbox', value: true },
    ],
    'Create table',
  );
  if (!v) return;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(v.name))
    return reportError(new Error('Table names: lowercase letters, digits and _'));
  const cols = ['id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY'];
  if (v.owned) cols.push('user_id uuid NOT NULL DEFAULT auth.uid()');
  for (const line of String(v.columns)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    const m = /^([a-z_][a-z0-9_]*)\s+(.+?)(\s+not null)?(\s+default\s+(.+))?$/i.exec(line);
    if (!m || !SAFE_TYPE.test(m[2].trim())) return reportError(new Error(`Can't parse column "${line}"`));
    const def = m[5] ? ` DEFAULT ${m[5]}` : '';
    cols.push(`${qi(m[1])} ${m[2]}${m[3] ? ' NOT NULL' : ''}${def}`);
  }
  cols.push('created_at timestamptz NOT NULL DEFAULT now()');
  const t = `public.${qi(v.name)}`;
  const stmts = [`CREATE TABLE ${t} (\n  ${cols.join(',\n  ')}\n)`];
  if (v.rls) stmts.push(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
  if (v.owned) {
    stmts.push(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${t} TO authenticated`);
    if (v.rls)
      stmts.push(
        `CREATE POLICY "owner access" ON ${t} FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid())`,
      );
  }
  const sql = stmts.join(';\n') + ';';
  const ok = await dialog('Create table', (close) =>
    h(
      'div',
      null,
      h('p', null, 'This SQL will run:'),
      h('pre', { class: 'sql-preview' }, sql),
      h(
        'footer',
        null,
        h('button', { class: 'secondary', onclick: () => close(false) }, 'Cancel'),
        h('button', { onclick: () => close(true) }, 'Run'),
      ),
    ),
  );
  if (!ok) return;
  try {
    const r = await api.sql(sql);
    if (r.error) throw new Error(r.error.message);
    toast(`Table ${v.name} created`);
    invalidatePaletteTables();
    location.hash = `#/tables/${encodeURIComponent(v.name)}`;
  } catch (e) {
    reportError(e);
  }
}
