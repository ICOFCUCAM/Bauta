// @ts-check
import { api } from '../api.js';
import { cell, confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, qi, replace, toast } from '../dom.js';
import { refresh, reportError } from '../main.js';

const PAGE_SIZE = 50;
const OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in'];
const SAFE_TYPE = /^[a-z][a-z0-9_ ]*(\(\d+(,\s*\d+)?\))?(\[\])?$/i;

/** @typedef {{ name: string; type: string; nullable: boolean; hasDefault: boolean }} Column */
/** @typedef {{ name: string; kind: string; primary_key: string[]; columns: Column[]; rls_enabled: boolean; realtime: boolean; row_estimate: number; foreign_keys: any[]; policies: any[] }} TableInfo */

/** @param {string[]} params */
export async function tablesPage(params) {
  const schema = await api.get('/admin/v1/schema');
  /** @type {TableInfo[]} */
  const tables = schema.tables;
  const selected = tables.find((t) => t.name === params[0]) ?? null;

  const list = h(
    'aside',
    { class: 'subnav' },
    h(
      'div',
      { class: 'subnav-head' },
      h('strong', null, 'Tables'),
      h(
        'button',
        { class: 'ghost icon-only', title: 'New table', 'aria-label': 'New table', onclick: newTable },
        icon('plus'),
      ),
    ),
    tables.length === 0
      ? h('p', { class: 'muted pad' }, 'No tables yet.')
      : h(
          'ul',
          null,
          tables.map((t) =>
            h(
              'li',
              null,
              h(
                'a',
                { href: `#/tables/${encodeURIComponent(t.name)}`, class: t === selected ? 'active' : '' },
                h('span', null, t.name),
                t.kind === 'view'
                  ? h('span', { class: 'badge' }, 'view')
                  : !t.rls_enabled
                    ? h('span', { class: 'badge bad', title: 'Row level security is off' }, 'no RLS')
                    : null,
              ),
            ),
          ),
        ),
  );

  const main = selected
    ? await tableView(selected)
    : h('div', { class: 'empty' }, tables.length ? 'Select a table.' : 'Create your first table with the + button.');
  return h('div', { class: 'split' }, list, h('div', { class: 'split-main' }, main));
}

/** @param {TableInfo} t */
async function tableView(t) {
  const body = h('div', { class: 'tab-body' });
  /** @type {Record<string, () => Promise<Node> | Node>} */
  const tabs = { Data: () => dataTab(t), Structure: () => structureTab(t), Policies: () => policiesTab(t) };
  const tabBar = h('div', { class: 'tabs', role: 'tablist' });
  /** @param {string} name */
  const show = async (name) => {
    for (const b of tabBar.children) b.classList.toggle('active', b.textContent === name);
    replace(body, h('div', { class: 'loading' }, 'Loading…'));
    try {
      replace(body, await tabs[name]());
    } catch (e) {
      replace(body, h('div', { class: 'card error-card' }, /** @type {Error} */ (e).message));
    }
  };
  for (const name of Object.keys(tabs))
    tabBar.appendChild(h('button', { role: 'tab', class: 'tab', onclick: () => show(name) }, name));

  const actions = [
    t.kind === 'table' && !t.rls_enabled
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
    t.kind === 'table'
      ? h(
          'button',
          {
            class: 'secondary',
            onclick: () =>
              sqlAction(
                t.realtime
                  ? `DROP TRIGGER stopalava_realtime ON public.${qi(t.name)}`
                  : `SELECT realtime.enable('public.${qi(t.name).replace(/'/g, "''")}')`,
                t.realtime ? 'Realtime disabled' : 'Realtime enabled',
              ),
          },
          t.realtime ? 'Disable realtime' : 'Enable realtime',
        )
      : null,
    t.kind === 'table'
      ? h(
          'button',
          {
            class: 'danger-ghost',
            onclick: async () => {
              if (
                await confirmDialog(`Drop table "${t.name}" and all its data? This cannot be undone.`, 'Drop table')
              ) {
                await sqlAction(`DROP TABLE public.${qi(t.name)}`, 'Table dropped');
                location.hash = '#/tables';
              }
            },
          },
          icon('trash'),
          'Drop',
        )
      : null,
  ];

  const root = h(
    'div',
    null,
    pageHeader(
      t.name,
      actions,
      h(
        'span',
        null,
        t.kind === 'view' ? 'View' : 'Table',
        t.row_estimate > 0 ? ` · ~${t.row_estimate} rows · ` : ' · ',
        t.rls_enabled ? h('span', { class: 'badge good' }, 'RLS on') : h('span', { class: 'badge bad' }, 'RLS off'),
        t.realtime ? h('span', { class: 'badge' }, 'realtime') : null,
      ),
    ),
    tabBar,
    body,
  );
  void show('Data');
  return root;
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

/** @param {TableInfo} t */
function dataTab(t) {
  const state = {
    page: 0,
    order: t.primary_key[0] ? `${t.primary_key[0]}.asc` : '',
    filter: { col: t.columns[0]?.name ?? '', op: 'eq', value: '' },
  };
  const grid = h('div', { class: 'grid-wrap' });
  const pager = h('div', { class: 'pager' });

  async function load() {
    /** @type {Record<string, string>} */
    const query = { select: '*', limit: String(PAGE_SIZE), offset: String(state.page * PAGE_SIZE) };
    if (state.order) query.order = state.order;
    if (state.filter.value !== '') query[state.filter.col] = `${state.filter.op}.${state.filter.value}`;
    replace(grid, h('div', { class: 'loading' }, 'Loading…'));
    try {
      const res = await api.request('GET', `/rest/v1/${encodeURIComponent(t.name)}`, {
        query,
        headers: { prefer: 'count=exact' },
        as: 'response',
      });
      if (!res.ok) throw new Error((await res.json()).message);
      const rows = await res.json();
      const total = Number((res.headers.get('content-range') ?? '*/0').split('/')[1]);
      renderGrid(rows);
      const from = rows.length ? state.page * PAGE_SIZE + 1 : 0;
      replace(
        pager,
        h('span', { class: 'muted' }, `${from}–${state.page * PAGE_SIZE + rows.length} of ${total}`),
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
            disabled: (state.page + 1) * PAGE_SIZE >= total,
            onclick: () => {
              state.page++;
              load();
            },
          },
          'Next',
        ),
      );
    } catch (e) {
      replace(grid, h('div', { class: 'card error-card' }, /** @type {Error} */ (e).message));
    }
  }

  /** @param {Record<string, unknown>[]} rows */
  function renderGrid(rows) {
    const editable = t.kind === 'table' && t.primary_key.length > 0;
    const headerCell = (/** @type {Column} */ c) => {
      const [col, dir] = state.order.split('.');
      const arrow = col === c.name ? (dir === 'desc' ? ' ↓' : ' ↑') : '';
      return h(
        'th',
        null,
        h(
          'button',
          {
            class: 'th-sort',
            title: c.type,
            onclick: () => {
              state.order = `${c.name}.${col === c.name && dir === 'asc' ? 'desc' : 'asc'}`;
              state.page = 0;
              load();
            },
          },
          c.name,
          arrow,
        ),
        h('small', null, c.type),
      );
    };
    replace(
      grid,
      rows.length === 0
        ? empty('No rows.')
        : h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h('tr', null, editable ? h('th', { class: 'row-actions' }) : null, t.columns.map(headerCell)),
            ),
            h(
              'tbody',
              null,
              rows.map((row) =>
                h(
                  'tr',
                  null,
                  editable
                    ? h(
                        'td',
                        { class: 'row-actions' },
                        h(
                          'button',
                          {
                            class: 'ghost icon-only',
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
                            class: 'ghost icon-only',
                            title: 'Delete row',
                            'aria-label': 'Delete row',
                            onclick: () =>
                              deleteRow(t, row).then((ok) => {
                                if (ok) void load();
                              }),
                          },
                          icon('trash'),
                        ),
                      )
                    : null,
                  t.columns.map((c) => h('td', null, cell(row[c.name]))),
                ),
              ),
            ),
          ),
    );
  }

  const colSelect = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        'aria-label': 'Filter column',
        onchange: (/** @type {Event} */ e) => (state.filter.col = /** @type {HTMLSelectElement} */ (e.target).value),
      },
      t.columns.map((c) => h('option', { value: c.name }, c.name)),
    )
  );
  const opSelect = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        'aria-label': 'Operator',
        onchange: (/** @type {Event} */ e) => (state.filter.op = /** @type {HTMLSelectElement} */ (e.target).value),
      },
      OPS.map((o) => h('option', { value: o }, o)),
    )
  );
  const valueInput = /** @type {HTMLInputElement} */ (
    h('input', { placeholder: 'value (in: (a,b); like: *x*)', 'aria-label': 'Filter value' })
  );
  const toolbar = h(
    'form',
    {
      class: 'toolbar',
      onsubmit: (/** @type {Event} */ e) => {
        e.preventDefault();
        state.filter.value = valueInput.value;
        state.page = 0;
        load();
      },
    },
    colSelect,
    opSelect,
    valueInput,
    h('button', { type: 'submit', class: 'secondary' }, 'Filter'),
    h(
      'button',
      {
        type: 'button',
        class: 'ghost',
        onclick: () => {
          valueInput.value = '';
          state.filter.value = '';
          state.page = 0;
          load();
        },
      },
      'Clear',
    ),
    h('span', { class: 'spacer' }),
    t.kind === 'table'
      ? h(
          'button',
          {
            type: 'button',
            onclick: () =>
              insertRow(t).then((ok) => {
                if (ok) void load();
              }),
          },
          icon('plus'),
          'Insert row',
        )
      : null,
  );
  void load();
  return h('div', null, toolbar, grid, pager);
}

/** @param {Column} c */
function isJsonish(c) {
  return /^(json|jsonb)$/.test(c.type) || c.type.endsWith('[]');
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

/** @param {TableInfo} t @param {Record<string, unknown>} row */
async function deleteRow(t, row) {
  if (!(await confirmDialog(`Delete this row from ${t.name}?`))) return false;
  try {
    await api.request('DELETE', `/rest/v1/${encodeURIComponent(t.name)}`, { query: pkQuery(t, row) });
    toast('Row deleted');
    return true;
  } catch (e) {
    reportError(e);
    return false;
  }
}

// ---------------------------------------------------------------------------- structure & policies

/** @param {TableInfo} t */
function structureTab(t) {
  return h(
    'div',
    { class: 'stack' },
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
            h('td', null, c.nullable ? 'yes' : 'no'),
            h('td', null, c.hasDefault ? 'yes' : '—'),
            h(
              'td',
              null,
              t.primary_key.includes(c.name) ? h('span', { class: 'badge' }, 'primary key') : null,
              fk
                ? h(
                    'a',
                    { class: 'badge', href: `#/tables/${encodeURIComponent(fk.refTable)}` },
                    `→ ${fk.refTable}.${fk.refColumns.join(',')}`,
                  )
                : null,
            ),
          );
        }),
      ),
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
    { class: 'stack' },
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
      { class: 'toolbar' },
      h('span', { class: 'spacer' }),
      t.kind === 'table' ? h('button', { onclick: addPolicy }, icon('plus'), 'New policy') : null,
    ),
    t.policies.length === 0
      ? empty(t.rls_enabled ? 'No policies: only the service role can access this table.' : 'No policies.')
      : h(
          'div',
          { class: 'stack' },
          t.policies.map((p) =>
            h(
              'div',
              { class: 'card policy' },
              h(
                'div',
                { class: 'row-between' },
                h('h3', null, p.name),
                h(
                  'button',
                  {
                    class: 'ghost icon-only',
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
              h('p', null, h('span', { class: 'badge' }, p.cmd), ' for ', p.roles.join(', ')),
              p.using ? h('p', null, 'USING ', h('code', null, p.using)) : null,
              p.with_check ? h('p', null, 'WITH CHECK ', h('code', null, p.with_check)) : null,
            ),
          ),
        ),
  );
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
    location.hash = `#/tables/${encodeURIComponent(v.name)}`;
  } catch (e) {
    reportError(e);
  }
}
