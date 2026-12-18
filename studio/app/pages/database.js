// @ts-check
import { api } from '../api.js';
import { replicasTab } from './replicas.js';
import { barChart } from '../charts.js';
import {
  bytes,
  cell,
  confirmDialog,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  pageHeader,
  qi,
  replace,
  stat,
  toast,
  when,
} from '../dom.js';
import { refresh, reportError } from '../main.js';
import {
  columnPrivileges,
  cronTab,
  dbSettingsTab,
  dropRole,
  editRole,
  eventTriggersTab,
  performanceTab,
  policiesTab,
  removeEnumValue,
  renameEnumValue,
  replicationTab,
  rolePassword,
} from './database-more.js';

/**
 * Database (design 08): the schema as a diagram and as objects, the managers for functions,
 * triggers, indexes, views, types, extensions and roles, where space goes, statistics,
 * connections, query plans, and migrations. Every change is shown as SQL, checked for risk and
 * previewed before it runs.
 */

const TABS = [
  ['schema', 'Schema'],
  ['advisor', 'Advisor'],
  ['policies', 'Policies'],
  ['functions', 'Functions'],
  ['triggers', 'Triggers'],
  ['event-triggers', 'Event triggers'],
  ['indexes', 'Indexes'],
  ['views', 'Views'],
  ['types', 'Types'],
  ['extensions', 'Extensions'],
  ['roles', 'Roles'],
  ['publications', 'Publications'],
  ['replication', 'Replication'],
  ['replicas', 'Read replicas'],
  ['storage', 'Size'],
  ['statistics', 'Statistics'],
  ['performance', 'Query performance'],
  ['connections', 'Connections'],
  ['explain', 'Explain'],
  ['migrations', 'Migrations'],
  ['branches', 'Branches'],
  ['vault', 'Vault'],
  ['queues', 'Queues'],
  ['cron', 'Cron'],
  ['settings', 'Settings'],
];

export const query = () => new URLSearchParams(location.hash.split('?')[1] ?? '');
export const tabLink = (/** @type {string} */ id, /** @type {Record<string, string>} */ q = {}) => {
  const n = new URLSearchParams(q);
  return `#/database/~${id}${n.toString() ? `?${n}` : ''}`;
};

function tabs(/** @type {string} */ active) {
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'Database sections' },
    TABS.map(([id, label]) =>
      h(
        'a',
        { href: tabLink(id), class: id === active ? 'active' : '', 'aria-current': id === active ? 'page' : undefined },
        label,
      ),
    ),
  );
}

/** @param {string[]} heads @param {any[][]} rows */
export function grid(heads, rows) {
  return h(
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
          heads.map((x) => h('th', null, x)),
        ),
      ),
      h(
        'tbody',
        null,
        rows.map((r) =>
          h(
            'tr',
            null,
            r.map((c) => h('td', null, c instanceof Node || Array.isArray(c) ? c : cell(c))),
          ),
        ),
      ),
    ),
  );
}

export const badge = (/** @type {string} */ text, tone = '') => h('span', { class: ['badge', tone] }, text);
export const code = (/** @type {string} */ s) => h('code', null, s);
export const sqlName = (/** @type {string} */ schema, /** @type {string} */ name) => `${qi(schema)}.${qi(name)}`;
/** A SQL string literal. @param {string} s */
export const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
const download = (/** @type {string} */ name, /** @type {BlobPart} */ data, type = 'text/plain') => {
  // h() refuses non-http links, so the blob: URL is set directly.
  const a = /** @type {HTMLAnchorElement} */ (h('a', { download: name }));
  a.href = URL.createObjectURL(new Blob([data], { type }));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
};

// ---------------------------------------------------------------------------- the change flow

/**
 * Show a change as SQL; check its risk (statically, then a preview on a scratch copy, or live in
 * a rolled-back transaction); run it only when asked.
 * @param {string} title @param {string} sql @returns {Promise<boolean>}
 */
export function reviewChange(title, sql) {
  return dialog(title, (close) => {
    const editor = /** @type {HTMLTextAreaElement} */ (
      h(
        'textarea',
        { class: 'code', rows: Math.min(18, sql.split('\n').length + 2), spellcheck: 'false', 'aria-label': 'SQL' },
        sql,
      )
    );
    const report = h('div', { class: 'risk-report', 'aria-live': 'polite' });
    /** @param {any} r */
    const showPreview = (r) => {
      const tone = r.risk === 'danger' ? 'bad' : r.risk === 'caution' ? 'warn' : 'good';
      replace(
        report,
        h(
          'p',
          null,
          badge(`Risk: ${r.risk}`, tone),
          ' ',
          r.mode
            ? h(
                'span',
                { class: 'muted' },
                r.mode === 'scratch' ? 'Previewed on a scratch copy' : 'Previewed live, then rolled back',
              )
            : null,
          r.duration_ms !== undefined ? h('span', { class: 'muted' }, ` · ${r.duration_ms} ms`) : null,
        ),
        r.error ? h('p', { class: 'error-text' }, `It fails: ${r.error}`) : null,
        h(
          'ul',
          { class: 'warnings' },
          (r.statements ?? []).flatMap((/** @type {any} */ s) =>
            s.warnings.map((/** @type {string} */ w) =>
              h('li', { class: s.risk === 'danger' ? 'error-text' : 'warn-text' }, `${s.kind}: ${w}`),
            ),
          ),
          (r.changes ?? []).map((/** @type {any} */ c) =>
            h(
              'li',
              null,
              badge(c.risk, c.risk === 'danger' ? 'bad' : c.risk === 'caution' ? 'warn' : ''),
              ` ${c.action} `,
              code(c.object),
            ),
          ),
          (r.locks ?? []).length
            ? h(
                'li',
                { class: 'muted' },
                `Locks taken: ${r.locks.map((/** @type {any} */ l) => `${l.mode} on ${l.relation}`).join(', ')}`,
              )
            : null,
        ),
      );
    };
    const preview = async (/** @type {'scratch' | 'live'} */ mode) => {
      replace(report, h('p', { class: 'muted' }, 'Checking…'));
      try {
        showPreview(await api.post('/admin/v1/database/preview', { sql: editor.value, mode }));
      } catch (e) {
        const err = /** @type {any} */ (e);
        if (mode === 'scratch' && (err.code === 'createdb_required' || err.code === 'tools_missing')) {
          replace(report, h('p', { class: 'muted' }, `${err.message}. Checking statically…`));
          try {
            showPreview(await api.post('/admin/v1/database/check', { sql: editor.value }));
          } catch (e2) {
            replace(report, h('p', { class: 'error-text' }, /** @type {Error} */ (e2).message));
          }
        } else replace(report, h('p', { class: 'error-text' }, err.message));
      }
    };
    void (async () => {
      try {
        showPreview(await api.post('/admin/v1/database/check', { sql }));
      } catch {
        /* checks are advice */
      }
    })();
    return h(
      'div',
      { class: 'review-change' },
      editor,
      report,
      h(
        'footer',
        null,
        h('button', { type: 'button', class: 'secondary', onclick: () => close(false) }, 'Cancel'),
        h('button', { type: 'button', class: 'secondary', onclick: () => preview('scratch') }, 'Preview on a copy'),
        h('button', { type: 'button', class: 'secondary', onclick: () => preview('live') }, 'Preview live'),
        h(
          'button',
          {
            type: 'button',
            onclick: async () => {
              try {
                const r = await api.sql(editor.value);
                if (r?.error) throw new Error(r.error.message);
                toast('Done');
                close(true);
              } catch (e) {
                replace(report, h('p', { class: 'error-text' }, /** @type {Error} */ (e).message));
              }
            },
          },
          'Run',
        ),
      ),
    );
  }).then((v) => Boolean(v));
}

/** Run a change, then re-render. @param {string} title @param {string} sql */
export async function change(title, sql) {
  if (await reviewChange(title, sql)) await refresh();
}

// ---------------------------------------------------------------------------- schema: diagram + explorer

const SVG = 'http://www.w3.org/2000/svg';
/** @param {string} tag @param {Record<string, string | number>} attrs @param {...(Node | string)} children */
function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children) el.append(c);
  return el;
}

/**
 * An entity-relationship diagram: tables in columns by how they reference each other (referenced
 * tables to the left), each with its columns, and a line per foreign key.
 * @param {any} snap
 */
export function erd(snap) {
  const tables = /** @type {any[]} */ (snap.tables);
  if (!tables.length) return empty('No tables yet.');
  const key = (/** @type {any} */ t) => `${t.schema}.${t.name}`;
  const byKey = new Map(tables.map((t) => [key(t), t]));
  const refs = (/** @type {any} */ t) =>
    t.constraints
      .filter(
        (/** @type {any} */ c) =>
          c.type === 'f' && c.references && byKey.has(c.references.table) && c.references.table !== key(t),
      )
      .map((/** @type {any} */ c) => c.references.table);
  /** @type {Map<string, number>} */
  const depth = new Map();
  const depthOf = (/** @type {string} */ k, /** @type {Set<string>} */ seen = new Set()) => {
    if (depth.has(k)) return /** @type {number} */ (depth.get(k));
    if (seen.has(k)) return 0;
    seen.add(k);
    const d = Math.max(-1, ...refs(byKey.get(k)).map((/** @type {string} */ r) => depthOf(r, seen))) + 1;
    depth.set(k, d);
    return d;
  };
  for (const t of tables) depthOf(key(t));
  const W = 230;
  const ROW = 18;
  const HEAD = 26;
  const GAP_X = 90;
  const GAP_Y = 28;
  const MAX_COLS = 14;
  /** @type {Map<string, { x: number; y: number; h: number; t: any }>} */
  const pos = new Map();
  const columns = /** @type {any[][]} */ ([]);
  for (const t of tables) (columns[depth.get(key(t)) ?? 0] ??= []).push(t);
  let height = 0;
  columns.forEach((col, ci) => {
    let y = 10;
    for (const t of col ?? []) {
      const rows = Math.min(t.columns.length, MAX_COLS) + (t.columns.length > MAX_COLS ? 1 : 0);
      const hgt = HEAD + rows * ROW + 6;
      pos.set(key(t), { x: 10 + ci * (W + GAP_X), y, h: hgt, t });
      y += hgt + GAP_Y;
    }
    height = Math.max(height, y);
  });
  const width = 20 + columns.length * (W + GAP_X) - GAP_X;
  const svg = s('svg', {
    class: 'erd',
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    role: 'img',
    'aria-label': `Diagram of ${tables.length} tables and their relationships`,
  });
  const colY = (/** @type {any} */ p, /** @type {string} */ name) => {
    const i = p.t.columns.findIndex((/** @type {any} */ c) => c.name === name);
    return p.y + HEAD + Math.min(i < 0 ? 0 : i, MAX_COLS) * ROW + ROW / 2;
  };
  // Lines first, so the boxes draw over them.
  for (const t of tables)
    for (const c of t.constraints.filter((/** @type {any} */ x) => x.type === 'f' && x.references)) {
      const from = pos.get(key(t));
      const to = pos.get(c.references.table);
      if (!from || !to) continue;
      const y1 = colY(from, c.columns[0]);
      const y2 = colY(to, c.references.columns[0]);
      const self = from === to;
      const x1 = self ? from.x + W : to.x > from.x ? from.x + W : from.x;
      const x2 = self ? to.x + W : to.x > from.x ? to.x : to.x + W;
      const dx = self ? 40 : (x2 - x1) / 2;
      svg.append(
        s(
          'path',
          {
            class: 'erd-link',
            d: `M${x1},${y1} C${x1 + (self ? dx : dx)},${y1} ${x2 - (self ? -dx : dx)},${y2} ${x2},${y2}`,
          },
          s(
            'title',
            {},
            `${key(t)}(${c.columns.join(', ')}) → ${c.references.table}(${c.references.columns.join(', ')})`,
          ),
        ),
        s('circle', { class: 'erd-end', cx: x2, cy: y2, r: 3 }),
      );
    }
  for (const p of pos.values()) {
    const t = p.t;
    const pk = new Set(t.constraints.find((/** @type {any} */ c) => c.type === 'p')?.columns ?? []);
    const fk = new Set(
      t.constraints.filter((/** @type {any} */ c) => c.type === 'f').flatMap((/** @type {any} */ c) => c.columns),
    );
    const g = s('g', { class: 'erd-table', transform: `translate(${p.x},${p.y})` });
    const link = s('a', { href: tabLink('schema', { table: key(t) }) });
    link.append(
      s('rect', { class: 'erd-box', width: W, height: p.h, rx: 6 }),
      s('rect', { class: 'erd-head', width: W, height: HEAD, rx: 6 }),
      s(
        'text',
        { class: 'erd-title', x: 10, y: 17 },
        `${t.schema === 'public' ? '' : `${t.schema}.`}${t.name}${t.rls ? '' : ' ⚠'}`,
      ),
    );
    g.append(link);
    t.columns.slice(0, MAX_COLS).forEach((/** @type {any} */ c, /** @type {number} */ i) => {
      const y = HEAD + i * ROW + 13;
      g.append(
        s(
          'text',
          { class: ['erd-col', pk.has(c.name) ? 'pk' : '', fk.has(c.name) ? 'fk' : ''].join(' '), x: 10, y },
          `${pk.has(c.name) ? '🔑 ' : ''}${c.name}`,
        ),
        s(
          'text',
          { class: 'erd-type', x: W - 8, y, 'text-anchor': 'end' },
          `${c.type.length > 16 ? `${c.type.slice(0, 15)}…` : c.type}${c.nullable ? '' : ' !'}`,
        ),
      );
    });
    if (t.columns.length > MAX_COLS)
      g.append(
        s('text', { class: 'erd-type', x: 10, y: HEAD + MAX_COLS * ROW + 13 }, `+ ${t.columns.length - MAX_COLS} more`),
      );
    svg.append(g);
  }
  return h('div', { class: 'erd-wrap' }, svg);
}

/** One table in detail: columns, relationships both ways, indexes, policies, triggers, comments. */
function tableDetail(/** @type {any} */ snap, /** @type {string} */ k) {
  const t = snap.tables.find((/** @type {any} */ x) => `${x.schema}.${x.name}` === k);
  if (!t) return empty(`No table ${k}.`);
  const incoming = snap.tables.flatMap((/** @type {any} */ o) =>
    o.constraints
      .filter((/** @type {any} */ c) => c.type === 'f' && c.references?.table === k)
      .map((/** @type {any} */ c) => ({
        from: `${o.schema}.${o.name}`,
        columns: c.columns,
        to: c.references.columns,
        name: c.name,
      })),
  );
  const outgoing = t.constraints.filter((/** @type {any} */ c) => c.type === 'f' && c.references);
  const editComment =
    (/** @type {Record<string, string>} */ target, /** @type {string | null} */ current) => async () => {
      const r = await formDialog('Description', [
        { name: 'comment', label: 'Comment', type: 'textarea', value: current ?? '' },
      ]);
      if (!r) return;
      try {
        await api.put('/admin/v1/database/comment', { ...target, comment: r.comment });
        toast('Saved');
        await refresh();
      } catch (e) {
        reportError(e);
      }
    };
  return h(
    'section',
    { class: 'card table-detail' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, k),
      h(
        'div',
        { class: 'row-actions' },
        h(
          'a',
          { class: 'button secondary small', href: `#/tables/${encodeURIComponent(t.name)}` },
          'Open in table editor',
        ),
        h(
          'button',
          {
            class: 'secondary small',
            onclick: editComment({ kind: 'table', schema: t.schema, name: t.name }, t.comment),
          },
          'Edit description',
        ),
        h(
          'button',
          {
            class: 'secondary small',
            onclick: async () => {
              try {
                const r = await api.post('/admin/v1/database/maintenance', {
                  action: 'vacuum_analyze',
                  schema: t.schema,
                  table: t.name,
                });
                toast(`${r.done} (${r.duration_ms} ms)`);
              } catch (e) {
                reportError(e);
              }
            },
          },
          'Vacuum & analyze',
        ),
      ),
    ),
    t.comment ? h('p', null, t.comment) : h('p', { class: 'muted' }, 'No description.'),
    h(
      'p',
      null,
      t.rls ? badge('RLS on', 'good') : badge('RLS OFF', 'bad'),
      ' ',
      h('span', { class: 'muted' }, `About ${Number(t.rows).toLocaleString()} rows · ${t.policies.length} policies`),
    ),
    grid(
      ['Column', 'Type', 'Nullable', 'Default', 'Description', ''],
      t.columns.map((/** @type {any} */ c) => [
        c.name,
        code(c.type),
        c.nullable ? 'yes' : 'no',
        c.identity ? 'identity' : c.generated ? `generated: ${c.generated}` : (c.default ?? ''),
        c.comment ?? '',
        h(
          'button',
          {
            class: 'ghost small',
            'aria-label': `Describe ${c.name}`,
            onclick: editComment({ kind: 'column', schema: t.schema, name: t.name, column: c.name }, c.comment),
          },
          icon('edit'),
        ),
      ]),
    ),
    h('h3', null, 'Relationships'),
    outgoing.length || incoming.length
      ? h(
          'ul',
          { class: 'relations' },
          outgoing.map((/** @type {any} */ c) =>
            h(
              'li',
              null,
              `${c.columns.join(', ')} → `,
              h('a', { href: tabLink('schema', { table: c.references.table }) }, c.references.table),
              `(${c.references.columns.join(', ')})`,
              c.on_delete ? h('span', { class: 'muted' }, ` on delete ${c.on_delete}`) : null,
            ),
          ),
          incoming.map((/** @type {any} */ r) =>
            h(
              'li',
              null,
              h('a', { href: tabLink('schema', { table: r.from }) }, r.from),
              `(${r.columns.join(', ')}) → ${r.to.join(', ')}`,
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No foreign keys to or from this table.'),
    t.indexes.length
      ? [
          h('h3', null, 'Indexes'),
          grid(
            ['Name', 'Definition'],
            t.indexes.map((/** @type {any} */ i) => [i.name, code(i.definition)]),
          ),
        ]
      : null,
    t.policies.length
      ? [
          h('h3', null, 'Policies'),
          grid(
            ['Name', 'Command', 'Roles', 'Using', 'Check'],
            t.policies.map((/** @type {any} */ p) => [
              p.name,
              p.cmd,
              p.roles.join(', '),
              p.using ? code(p.using) : '',
              p.check ? code(p.check) : '',
            ]),
          ),
        ]
      : null,
    t.triggers.length
      ? [
          h('h3', null, 'Triggers'),
          grid(
            ['Name', 'Definition'],
            t.triggers.map((/** @type {any} */ x) => [x.name, code(x.definition)]),
          ),
        ]
      : null,
  );
}

async function schemaTab() {
  const snap = await api.get('/admin/v1/database/snapshot');
  const selected = query().get('table');
  const filter = query().get('q') ?? '';
  const exportAs = async (/** @type {string} */ format) => {
    try {
      const text = await api.request('GET', '/admin/v1/database/export', { query: { format }, as: 'text' });
      download(`schema.${{ markdown: 'md', mermaid: 'mmd', dbml: 'dbml', json: 'json' }[format]}`, text);
    } catch (e) {
      reportError(e);
    }
  };
  const list = snap.tables.filter(
    (/** @type {any} */ t) => !filter || `${t.schema}.${t.name}`.includes(filter.toLowerCase()),
  );
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar filters wrap' },
      h(
        'span',
        { class: 'muted' },
        `${snap.tables.length} tables · ${snap.views.length} views · ${snap.functions.length} functions · ${snap.enums.length} enums`,
      ),
      h('span', { class: 'spacer' }),
      ['markdown', 'mermaid', 'dbml', 'json'].map((f) =>
        h(
          'button',
          { class: 'secondary small', onclick: () => exportAs(f) },
          icon('download'),
          ` ${f === 'markdown' ? 'Markdown' : f === 'json' ? 'JSON' : f === 'dbml' ? 'DBML' : 'Mermaid'}`,
        ),
      ),
    ),
    selected ? tableDetail(snap, selected) : null,
    h('h2', null, 'Diagram'),
    erd(snap),
    h('h2', null, 'Tables'),
    h(
      'form',
      {
        class: 'toolbar',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          const v = /** @type {HTMLInputElement} */ (/** @type {HTMLFormElement} */ (e.target).elements.namedItem('q'))
            .value;
          location.hash = tabLink('schema', v ? { q: v } : {});
        },
      },
      h('input', {
        name: 'q',
        type: 'search',
        placeholder: 'Find a table',
        value: filter,
        'aria-label': 'Find a table',
      }),
    ),
    list.length
      ? grid(
          ['Table', 'Columns', 'Rows', 'RLS', 'References', 'Description'],
          list.map((/** @type {any} */ t) => [
            h('a', { href: tabLink('schema', { table: `${t.schema}.${t.name}` }) }, `${t.schema}.${t.name}`),
            t.columns.length,
            Number(t.rows).toLocaleString(),
            t.rls ? badge('on', 'good') : badge('OFF', 'bad'),
            t.constraints
              .filter((/** @type {any} */ c) => c.type === 'f')
              .map((/** @type {any} */ c) => c.references?.table)
              .join(', '),
            t.comment ?? '',
          ]),
        )
      : empty('No tables match.'),
  );
}

// ---------------------------------------------------------------------------- object managers

const SCHEMA_FIELD = { name: 'schema', label: 'Schema', value: 'public', required: true };

async function functionsTab() {
  const rows = await api.get('/admin/v1/database/functions');
  const create = async () => {
    const r = await formDialog(
      'New function',
      [
        SCHEMA_FIELD,
        { name: 'name', label: 'Name', required: true },
        { name: 'args', label: 'Arguments', placeholder: 'user_id uuid, amount int' },
        { name: 'returns', label: 'Returns', value: 'void', hint: 'A type, setof <table>, table (...), or trigger' },
        { name: 'language', label: 'Language', type: 'select', options: ['plpgsql', 'sql'], value: 'plpgsql' },
        {
          name: 'volatility',
          label: 'Volatility',
          type: 'select',
          options: ['volatile', 'stable', 'immutable'],
          value: 'volatile',
        },
        { name: 'definer', label: 'Security definer (runs with the owner’s rights)', type: 'checkbox' },
        { name: 'body', label: 'Body', type: 'textarea', value: 'begin\n  \nend;' },
      ],
      'Review SQL',
    );
    if (!r) return;
    const sql = [
      `CREATE OR REPLACE FUNCTION ${sqlName(r.schema, r.name)}(${r.args})`,
      `RETURNS ${r.returns || 'void'}`,
      `LANGUAGE ${r.language} ${r.volatility.toUpperCase()}${r.definer ? "\nSECURITY DEFINER\nSET search_path = ''" : ''}`,
      `AS $fn$\n${r.body}\n$fn$;`,
      r.definer ? `REVOKE EXECUTE ON FUNCTION ${sqlName(r.schema, r.name)}(${r.args}) FROM PUBLIC, anon;` : '',
    ]
      .filter(Boolean)
      .join('\n');
    await change('New function', sql);
  };
  return h(
    'div',
    null,
    h('div', { class: 'toolbar' }, h('button', { onclick: create }, icon('plus'), ' New function')),
    rows.length
      ? grid(
          ['Function', 'Returns', 'Language', 'Security', 'Anon can run', 'Description', ''],
          rows.map((/** @type {any} */ f) => [
            h(
              'details',
              null,
              h('summary', null, `${f.schema}.${f.name}(${f.args})`),
              f.definition ? h('pre', { class: 'code' }, f.definition) : null,
            ),
            f.returns ? code(f.returns) : f.kind,
            f.language,
            f.security_definer
              ? f.unsafe_search_path
                ? badge('definer, no search_path', 'bad')
                : badge('definer', 'warn')
              : 'invoker',
            f.anon_can_execute ? badge('yes', f.security_definer ? 'bad' : 'warn') : 'no',
            f.comment ?? '',
            h(
              'div',
              { class: 'row-actions' },
              f.definition
                ? h(
                    'button',
                    {
                      class: 'ghost small',
                      'aria-label': `Edit ${f.name}`,
                      onclick: () => change(`Edit ${f.name}`, `${f.definition.trim()};`),
                    },
                    icon('edit'),
                  )
                : null,
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Drop ${f.name}`,
                  onclick: () =>
                    change(
                      `Drop ${f.name}`,
                      `DROP ${f.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION'} ${sqlName(f.schema, f.name)}(${f.args});`,
                    ),
                },
                icon('trash'),
              ),
            ),
          ]),
        )
      : empty('No functions yet.'),
  );
}

async function triggersTab() {
  const [rows, fns, snap] = await Promise.all([
    api.get('/admin/v1/database/triggers'),
    api.get('/admin/v1/database/functions'),
    api.get('/admin/v1/database/snapshot'),
  ]);
  const triggerFns = fns
    .filter((/** @type {any} */ f) => f.returns === 'trigger')
    .map((/** @type {any} */ f) => `${f.schema}.${f.name}`);
  const create = async () => {
    if (!triggerFns.length) return toast('Create a function that returns trigger first (Functions tab).', 'error');
    const r = await formDialog(
      'New trigger',
      [
        { name: 'name', label: 'Name', required: true },
        {
          name: 'table',
          label: 'Table',
          type: 'select',
          options: snap.tables.map((/** @type {any} */ t) => `${t.schema}.${t.name}`),
        },
        { name: 'timing', label: 'When', type: 'select', options: ['BEFORE', 'AFTER'], value: 'AFTER' },
        {
          name: 'events',
          label: 'Events',
          value: 'INSERT OR UPDATE',
          hint: 'INSERT, UPDATE, DELETE or TRUNCATE, joined with OR',
        },
        { name: 'level', label: 'For each', type: 'select', options: ['ROW', 'STATEMENT'], value: 'ROW' },
        { name: 'fn', label: 'Function', type: 'select', options: triggerFns },
        {
          name: 'columns',
          label: 'Only when these columns change',
          placeholder: 'status, total',
          hint: 'UPDATE OF: for update triggers',
        },
        {
          name: 'when',
          label: 'Condition (WHEN)',
          placeholder: 'OLD.status IS DISTINCT FROM NEW.status',
          hint: 'Row triggers only',
        },
      ],
      'Review SQL',
    );
    if (!r) return;
    const events = String(r.events)
      .toUpperCase()
      .split(/\s+OR\s+|,\s*/)
      .filter((e) => ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].includes(e.trim()))
      .join(' OR ');
    const [ts, tn] = r.table.split('.');
    const [fs, fn] = r.fn.split('.');
    const cols = String(r.columns ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    const ev = (events || 'INSERT').replace(
      /\bUPDATE\b/,
      cols.length ? `UPDATE OF ${cols.map(qi).join(', ')}` : 'UPDATE',
    );
    const cond = String(r.when ?? '').trim();
    await change(
      'New trigger',
      `CREATE TRIGGER ${qi(r.name)}\n${r.timing} ${ev} ON ${sqlName(ts, tn)}\nFOR EACH ${r.level}${cond && r.level === 'ROW' ? `\nWHEN (${cond})` : ''}\nEXECUTE FUNCTION ${sqlName(fs, fn)}();`,
    );
  };
  return h(
    'div',
    null,
    h('div', { class: 'toolbar' }, h('button', { onclick: create }, icon('plus'), ' New trigger')),
    rows.length
      ? grid(
          ['Trigger', 'Table', 'When', 'Function', 'Enabled', ''],
          rows.map((/** @type {any} */ t) => [
            h(
              'span',
              { title: t.definition },
              t.name,
              t.platform ? h('small', { class: 'muted' }, ' (platform)') : null,
            ),
            `${t.schema}.${t.table}`,
            `${t.timing} ${t.events.join(' OR ')} · ${t.level}`,
            t.function,
            t.enabled ? badge('on', 'good') : badge('off'),
            t.platform
              ? ''
              : h(
                  'div',
                  { class: 'row-actions' },
                  h(
                    'button',
                    {
                      class: 'ghost small',
                      onclick: () =>
                        change(
                          `${t.enabled ? 'Disable' : 'Enable'} ${t.name}`,
                          `ALTER TABLE ${sqlName(t.schema, t.table)} ${t.enabled ? 'DISABLE' : 'ENABLE'} TRIGGER ${qi(t.name)};`,
                        ),
                    },
                    t.enabled ? 'Disable' : 'Enable',
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost small',
                      'aria-label': `Drop ${t.name}`,
                      onclick: () =>
                        change(`Drop ${t.name}`, `DROP TRIGGER ${qi(t.name)} ON ${sqlName(t.schema, t.table)};`),
                    },
                    icon('trash'),
                  ),
                ),
          ]),
        )
      : empty('No triggers.'),
  );
}

async function indexesTab() {
  const [rows, snap] = await Promise.all([
    api.get('/admin/v1/database/indexes'),
    api.get('/admin/v1/database/snapshot'),
  ]);
  const create = async () => {
    const r = await formDialog(
      'New index',
      [
        {
          name: 'table',
          label: 'Table',
          type: 'select',
          options: snap.tables.map((/** @type {any} */ t) => `${t.schema}.${t.name}`),
        },
        { name: 'columns', label: 'Columns', required: true, placeholder: 'user_id, created_at desc' },
        {
          name: 'method',
          label: 'Method',
          type: 'select',
          options: ['btree', 'gin', 'gist', 'brin', 'hash'],
          value: 'btree',
        },
        { name: 'unique', label: 'Unique', type: 'checkbox' },
        { name: 'where', label: 'Only rows where (partial index)', placeholder: 'deleted_at is null' },
        { name: 'concurrently', label: 'Build without blocking writes (CONCURRENTLY)', type: 'checkbox', value: true },
      ],
      'Review SQL',
    );
    if (!r) return;
    const [sc, tn] = r.table.split('.');
    const cols = String(r.columns)
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    const name =
      `${tn}_${cols.map((c) => c.split(/\s+/)[0].replace(/\W/g, '')).join('_')}_${r.unique ? 'key' : 'idx'}`.slice(
        0,
        63,
      );
    const colSql = cols.map((c) => {
      const [n, ...rest] = c.split(/\s+/);
      return `${qi(n)}${
        rest.length
          ? ` ${rest
              .filter((x) => /^(asc|desc|nulls|first|last)$/i.test(x))
              .join(' ')
              .toUpperCase()}`
          : ''
      }`;
    });
    await change(
      'New index',
      `CREATE ${r.unique ? 'UNIQUE ' : ''}INDEX ${r.concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS ${qi(name)}\nON ${sqlName(sc, tn)} USING ${r.method} (${colSql.join(', ')})${r.where ? `\nWHERE ${r.where}` : ''};`,
    );
  };
  return h(
    'div',
    null,
    h('div', { class: 'toolbar' }, h('button', { onclick: create }, icon('plus'), ' New index')),
    rows.length
      ? grid(
          ['Index', 'Table', 'Definition', 'Size', 'Scans', ''],
          rows.map((/** @type {any} */ i) => [
            h(
              'span',
              null,
              i.name,
              ' ',
              i.primary ? badge('primary') : i.unique ? badge('unique') : null,
              i.valid ? null : badge('INVALID', 'bad'),
            ),
            `${i.schema}.${i.table}`,
            code(i.definition),
            bytes(i.bytes),
            Number(i.scans) === 0 && !i.unique ? badge('unused', 'warn') : Number(i.scans).toLocaleString(),
            i.constraint
              ? h('small', { class: 'muted' }, 'constraint')
              : h(
                  'button',
                  {
                    class: 'ghost small',
                    'aria-label': `Drop ${i.name}`,
                    onclick: () =>
                      change(`Drop ${i.name}`, `DROP INDEX CONCURRENTLY IF EXISTS ${sqlName(i.schema, i.name)};`),
                  },
                  icon('trash'),
                ),
          ]),
        )
      : empty('No indexes.'),
  );
}

async function viewsTab() {
  const [rows, snap] = await Promise.all([api.get('/admin/v1/database/views'), api.get('/admin/v1/database/snapshot')]);
  // security_invoker views exist from PostgreSQL 15.
  const invokerViews = Number(snap.server_version) >= 150000;
  const create = async () => {
    const r = await formDialog(
      'New view',
      [
        SCHEMA_FIELD,
        { name: 'name', label: 'Name', required: true },
        { name: 'materialized', label: 'Materialized (stores the result; refresh to update)', type: 'checkbox' },
        ...(invokerViews
          ? [
              {
                name: 'invoker',
                label: 'Respect the caller’s row level security (security_invoker)',
                type: 'checkbox',
                value: true,
              },
            ]
          : []),
        { name: 'query', label: 'Query', type: 'textarea', required: true, placeholder: 'select ... from ...' },
      ],
      'Review SQL',
    );
    if (!r) return;
    const q = String(r.query).trim().replace(/;$/, '');
    await change(
      'New view',
      r.materialized
        ? `CREATE MATERIALIZED VIEW ${sqlName(r.schema, r.name)} AS\n${q};`
        : `CREATE OR REPLACE VIEW ${sqlName(r.schema, r.name)}${r.invoker ? ' WITH (security_invoker = true)' : ''} AS\n${q};`,
    );
  };
  return h(
    'div',
    null,
    h('div', { class: 'toolbar' }, h('button', { onclick: create }, icon('plus'), ' New view')),
    rows.length
      ? grid(
          ['View', 'Kind', 'Row level security', 'Size', ''],
          rows.map((/** @type {any} */ v) => [
            h('details', null, h('summary', null, `${v.schema}.${v.name}`), h('pre', { class: 'code' }, v.definition)),
            v.materialized ? `materialized${v.populated === false ? ' (not populated)' : ''}` : 'view',
            v.materialized
              ? h('small', { class: 'muted' }, 'n/a (stored)')
              : v.security_invoker
                ? badge('caller’s', 'good')
                : badge('owner’s (bypasses RLS)', 'warn'),
            v.bytes === null ? '' : bytes(v.bytes),
            h(
              'div',
              { class: 'row-actions' },
              v.materialized
                ? h(
                    'button',
                    {
                      class: 'ghost small',
                      onclick: () =>
                        change(`Refresh ${v.name}`, `REFRESH MATERIALIZED VIEW ${sqlName(v.schema, v.name)};`),
                    },
                    icon('refresh'),
                  )
                : h(
                    'button',
                    {
                      class: 'ghost small',
                      'aria-label': `Edit ${v.name}`,
                      onclick: () =>
                        change(
                          `Edit ${v.name}`,
                          `CREATE OR REPLACE VIEW ${sqlName(v.schema, v.name)} AS\n${v.definition.trim()}`,
                        ),
                    },
                    icon('edit'),
                  ),
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Drop ${v.name}`,
                  onclick: () =>
                    change(
                      `Drop ${v.name}`,
                      `DROP ${v.materialized ? 'MATERIALIZED VIEW' : 'VIEW'} ${sqlName(v.schema, v.name)};`,
                    ),
                },
                icon('trash'),
              ),
            ),
          ]),
        )
      : empty('No views.'),
  );
}

async function typesTab() {
  const rows = await api.get('/admin/v1/database/types');
  const create = async () => {
    const r = await formDialog(
      'New enum',
      [
        SCHEMA_FIELD,
        { name: 'name', label: 'Name', required: true },
        { name: 'values', label: 'Values', required: true, placeholder: 'draft, published, archived' },
      ],
      'Review SQL',
    );
    if (!r) return;
    const values = String(r.values)
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
    await change('New enum', `CREATE TYPE ${sqlName(r.schema, r.name)} AS ENUM (${values.map(lit).join(', ')});`);
  };
  const addValue = (/** @type {any} */ t) => async () => {
    const r = await formDialog(
      `Add a value to ${t.name}`,
      [{ name: 'value', label: 'Value', required: true }],
      'Review SQL',
    );
    if (r)
      await change(
        `Add a value to ${t.name}`,
        `ALTER TYPE ${sqlName(t.schema, t.name)} ADD VALUE IF NOT EXISTS ${lit(r.value)};`,
      );
  };
  return h(
    'div',
    null,
    h('div', { class: 'toolbar' }, h('button', { onclick: create }, icon('plus'), ' New enum')),
    rows.length
      ? grid(
          ['Type', 'Kind', 'Definition', 'Used by columns', 'Description', ''],
          rows.map((/** @type {any} */ t) => [
            `${t.schema}.${t.name}`,
            t.kind,
            t.kind === 'enum'
              ? t.values.map((/** @type {string} */ v) => badge(v))
              : t.kind === 'domain'
                ? code(`${t.base_type} ${t.constraint ?? ''}`)
                : t.attributes
                  ? code(t.attributes.join(', '))
                  : '',
            t.used_by_columns,
            t.comment ?? '',
            h(
              'div',
              { class: 'row-actions' },
              t.kind === 'enum' ? h('button', { class: 'ghost small', onclick: addValue(t) }, 'Add value') : null,
              t.kind === 'enum'
                ? h('button', { class: 'ghost small', onclick: () => renameEnumValue(t) }, 'Rename value')
                : null,
              t.kind === 'enum' && t.values.length > 1
                ? h('button', { class: 'ghost small', onclick: () => removeEnumValue(t) }, 'Remove value')
                : null,
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Drop ${t.name}`,
                  onclick: () => change(`Drop ${t.name}`, `DROP TYPE ${sqlName(t.schema, t.name)};`),
                },
                icon('trash'),
              ),
            ),
          ]),
        )
      : empty('No custom types.'),
  );
}

async function extensionsTab() {
  const r = await api.get('/admin/v1/database/extensions');
  const filter = query().get('q') ?? '';
  const rows = r.extensions.filter(
    (/** @type {any} */ e) =>
      !filter || e.name.includes(filter) || (e.comment ?? '').toLowerCase().includes(filter.toLowerCase()),
  );
  return h(
    'div',
    null,
    h(
      'p',
      { class: 'muted' },
      `PostgreSQL ${Math.floor(r.server_version / 10000)}. ${r.superuser ? 'Connected as a superuser: every extension can be enabled.' : 'Not a superuser: only trusted extensions can be enabled here.'}`,
    ),
    h(
      'form',
      {
        class: 'toolbar',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          const v = /** @type {HTMLInputElement} */ (/** @type {HTMLFormElement} */ (e.target).elements.namedItem('q'))
            .value;
          location.hash = tabLink('extensions', v ? { q: v } : {});
        },
      },
      h('input', {
        name: 'q',
        type: 'search',
        placeholder: 'Find an extension',
        value: filter,
        'aria-label': 'Find an extension',
      }),
    ),
    grid(
      ['Extension', 'Version', 'Schema', 'Description', ''],
      rows.map((/** @type {any} */ e) => [
        h('strong', null, e.name),
        e.installed_version
          ? h(
              'span',
              null,
              e.installed_version,
              e.update_available ? [' ', badge(`${e.default_version} available`, 'warn')] : null,
            )
          : h('span', { class: 'muted' }, e.default_version),
        e.schema ?? '',
        e.comment ?? '',
        e.installed_version
          ? h(
              'div',
              { class: 'row-actions' },
              e.update_available
                ? h(
                    'button',
                    {
                      class: 'ghost small',
                      onclick: () => change(`Update ${e.name}`, `ALTER EXTENSION ${qi(e.name)} UPDATE;`),
                    },
                    'Update',
                  )
                : null,
              h(
                'button',
                { class: 'ghost small', onclick: () => change(`Disable ${e.name}`, `DROP EXTENSION ${qi(e.name)};`) },
                'Disable',
              ),
            )
          : e.can_install
            ? h(
                'button',
                {
                  class: 'secondary small',
                  onclick: () =>
                    change(
                      `Enable ${e.name}`,
                      `${e.relocatable ? 'CREATE SCHEMA IF NOT EXISTS extensions;\n' : ''}CREATE EXTENSION IF NOT EXISTS ${qi(e.name)}${e.relocatable ? ' WITH SCHEMA extensions' : ''} CASCADE;`,
                    ),
                },
                'Enable',
              )
            : h('small', { class: 'muted', title: 'Needs a superuser' }, 'superuser only'),
      ]),
    ),
  );
}

async function rolesTab() {
  const rows = await api.get('/admin/v1/database/roles');
  const selected = query().get('role');
  const detail = selected ? await api.get(`/admin/v1/database/roles/${encodeURIComponent(selected)}/privileges`) : null;
  const yes = (/** @type {boolean} */ v) => (v ? '✓' : '');
  const names = rows.map((/** @type {any} */ r) => r.name);
  const columns = query().get('columns');
  const pickColumns = async () => {
    const snap = await api.get('/admin/v1/database/snapshot');
    const r = await formDialog(
      'Column privileges',
      [
        {
          name: 'table',
          label: 'Table',
          type: 'select',
          options: snap.tables.map((/** @type {any} */ t) => `${t.schema}.${t.name}`),
        },
      ],
      'Show',
    );
    if (r) location.hash = tabLink('roles', { columns: r.table });
  };
  const newRole = async () => {
    const r = await formDialog(
      'New role',
      [
        { name: 'name', label: 'Name', required: true },
        { name: 'login', label: 'Can log in (a user, not a group)', type: 'checkbox' },
        { name: 'password', label: 'Password (when it can log in)', type: 'password' },
        {
          name: 'member_of',
          label: 'Member of',
          placeholder: 'authenticated',
          hint: 'Roles it inherits, comma separated',
        },
      ],
      'Review SQL',
    );
    if (!r) return;
    const parents = String(r.member_of)
      .split(',')
      .map((x) => x.trim())
      .filter((x) => names.includes(x));
    await change(
      'New role',
      [
        `CREATE ROLE ${qi(r.name)} ${r.login ? 'LOGIN' : 'NOLOGIN'}${r.login && r.password ? ` PASSWORD ${lit(r.password)}` : ''};`,
        ...parents.map((p) => `GRANT ${qi(p)} TO ${qi(r.name)};`),
      ].join('\n'),
    );
  };
  const grantDialog = async (/** @type {boolean} */ grant) => {
    const r = await formDialog(
      grant ? 'Grant privileges' : 'Revoke privileges',
      [
        { name: 'privileges', label: 'Privileges', value: 'SELECT', hint: 'SELECT, INSERT, UPDATE, DELETE or ALL' },
        {
          name: 'on',
          label: 'On (table, or ALL TABLES IN SCHEMA public)',
          required: true,
          placeholder: 'public.posts',
        },
        { name: 'role', label: 'Role', type: 'select', options: names, value: selected ?? undefined },
      ],
      'Review SQL',
    );
    if (!r) return;
    const privs = String(r.privileges)
      .toUpperCase()
      .split(/[\s,]+/)
      .filter((x) => ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'ALL'].includes(x));
    const on = /^all tables in schema /i.test(r.on)
      ? `ALL TABLES IN SCHEMA ${qi(r.on.replace(/^all tables in schema /i, '').trim())}`
      : `TABLE ${r.on
          .split('.')
          .map((/** @type {string} */ x) => qi(x.trim()))
          .join('.')}`;
    await change(
      grant ? 'Grant' : 'Revoke',
      `${grant ? 'GRANT' : 'REVOKE'} ${privs.join(', ') || 'SELECT'} ON ${on} ${grant ? 'TO' : 'FROM'} ${qi(r.role)};`,
    );
  };
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { onclick: newRole }, icon('plus'), ' New role'),
      h('button', { class: 'secondary', onclick: () => grantDialog(true) }, 'Grant'),
      h('button', { class: 'secondary', onclick: () => grantDialog(false) }, 'Revoke'),
      h('button', { class: 'secondary', onclick: pickColumns }, 'Column privileges'),
    ),
    columns ? await columnPrivileges(columns) : null,
    grid(
      ['Role', 'Can log in', 'Superuser', 'Bypasses RLS', 'Member of', ''],
      rows.map((/** @type {any} */ r) => [
        h('span', null, r.name, r.api_role ? [' ', badge('API')] : null),
        yes(r.login),
        r.superuser ? badge('superuser', 'warn') : '',
        r.bypassrls ? badge('bypasses RLS', 'warn') : '',
        r.member_of.join(', '),
        h(
          'div',
          { class: 'row-actions' },
          h('a', { href: tabLink('roles', { role: r.name }) }, 'Privileges'),
          r.api_role || r.superuser ? null : h('button', { class: 'ghost small', onclick: () => editRole(r) }, 'Edit'),
          r.login && !r.superuser
            ? h('button', { class: 'ghost small', onclick: () => rolePassword(r) }, 'Password')
            : null,
          r.api_role || r.superuser
            ? null
            : h(
                'button',
                { class: 'ghost small', 'aria-label': `Drop ${r.name}`, onclick: () => dropRole(r, names) },
                icon('trash'),
              ),
        ),
      ]),
    ),
    detail
      ? h(
          'section',
          { class: 'card' },
          h('h2', null, `What ${detail.role} can do`),
          h('h3', null, 'Schemas'),
          grid(
            ['Schema', 'Use', 'Create'],
            detail.schemas.map((/** @type {any} */ x) => [x.schema, yes(x.usage), yes(x.create)]),
          ),
          h('h3', null, 'Tables and views'),
          grid(
            ['Object', 'Kind', 'Select', 'Insert', 'Update', 'Delete', 'RLS'],
            detail.tables.map((/** @type {any} */ x) => [
              `${x.schema}.${x.name}`,
              x.kind,
              yes(x.select),
              yes(x.insert),
              yes(x.update),
              yes(x.delete),
              x.kind === 'table'
                ? x.rls
                  ? badge('on', 'good')
                  : (x.select || x.insert || x.update || x.delete) && ['anon', 'authenticated'].includes(detail.role)
                    ? badge('OFF', 'bad')
                    : 'off'
                : '',
            ]),
          ),
          h('h3', null, 'Functions it can run'),
          detail.functions.length
            ? h(
                'ul',
                null,
                detail.functions.map((/** @type {any} */ f) => h('li', null, code(`${f.schema}.${f.name}(${f.args})`))),
              )
            : h('p', { class: 'muted' }, 'None.'),
        )
      : null,
  );
}

async function publicationsTab() {
  const [rows, snap] = await Promise.all([
    api.get('/admin/v1/database/publications'),
    api.get('/admin/v1/database/snapshot'),
  ]);
  const tables = snap.tables.map((/** @type {any} */ t) => `${t.schema}.${t.name}`);
  const tableSql = (/** @type {string} */ k) => {
    const [sc, n] = k.split('.');
    return sqlName(sc, n);
  };
  const create = async () => {
    const r = await formDialog(
      'New publication',
      [
        { name: 'name', label: 'Name', required: true },
        { name: 'tables', label: 'Tables', placeholder: 'public.orders, public.items', hint: 'Empty: all tables' },
        { name: 'ops', label: 'Changes to send', value: 'insert, update, delete' },
      ],
      'Review SQL',
    );
    if (!r) return;
    const list = String(r.tables)
      .split(',')
      .map((x) => x.trim())
      .filter((x) => tables.includes(x));
    const ops = String(r.ops)
      .toLowerCase()
      .split(/[\s,]+/)
      .filter((x) => ['insert', 'update', 'delete', 'truncate'].includes(x));
    await change(
      'New publication',
      `CREATE PUBLICATION ${qi(r.name)} ${list.length ? `FOR TABLE ${list.map(tableSql).join(', ')}` : 'FOR ALL TABLES'}${ops.length ? ` WITH (publish = ${lit(ops.join(', '))})` : ''};`,
    );
  };
  const addTable = (/** @type {any} */ p) => async () => {
    const r = await formDialog(
      `Add a table to ${p.name}`,
      [{ name: 'table', label: 'Table', type: 'select', options: tables.filter((t) => !p.tables.includes(t)) }],
      'Review SQL',
    );
    if (r) await change(`Add to ${p.name}`, `ALTER PUBLICATION ${qi(p.name)} ADD TABLE ${tableSql(r.table)};`);
  };
  const editOps = (/** @type {any} */ p) => async () => {
    const r = await formDialog(
      `Changes ${p.name} sends`,
      ['insert', 'update', 'delete', 'truncate'].map((o) => ({ name: o, label: o, type: 'checkbox', value: p[o] })),
      'Review SQL',
    );
    if (!r) return;
    const ops = ['insert', 'update', 'delete', 'truncate'].filter((o) => r[o]);
    await change(`Changes ${p.name} sends`, `ALTER PUBLICATION ${qi(p.name)} SET (publish = ${lit(ops.join(', '))});`);
  };
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { onclick: create }, icon('plus'), ' New publication'),
      h('small', { class: 'muted' }, 'Publications send row changes to logical replication subscribers.'),
    ),
    rows.length
      ? grid(
          ['Publication', 'Tables', 'Sends', ''],
          rows.map((/** @type {any} */ p) => [
            p.name,
            p.all_tables
              ? 'all tables'
              : p.tables.length
                ? p.tables.map((/** @type {string} */ t) =>
                    h(
                      'span',
                      { class: 'badge' },
                      t,
                      ' ',
                      h(
                        'button',
                        {
                          class: 'ghost icon-only',
                          'aria-label': `Remove ${t} from ${p.name}`,
                          onclick: () =>
                            change(
                              `Remove from ${p.name}`,
                              `ALTER PUBLICATION ${qi(p.name)} DROP TABLE ${tableSql(t)};`,
                            ),
                        },
                        '×',
                      ),
                    ),
                  )
                : '—',
            ['insert', 'update', 'delete', 'truncate'].filter((o) => p[o]).join(', '),
            h(
              'div',
              { class: 'row-actions' },
              p.all_tables ? null : h('button', { class: 'ghost small', onclick: addTable(p) }, 'Add table'),
              h('button', { class: 'ghost small', onclick: editOps(p) }, 'Changes sent'),
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Drop ${p.name}`,
                  onclick: () => change(`Drop ${p.name}`, `DROP PUBLICATION ${qi(p.name)};`),
                },
                icon('trash'),
              ),
            ),
          ]),
        )
      : empty('No publications yet.'),
  );
}

// ---------------------------------------------------------------------------- insight

async function storageTab() {
  const r = await api.get('/admin/v1/database/storage');
  const t = r.totals;
  const top = r.tables.slice(0, 12);
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'stats' },
      stat('Database', bytes(t.database_bytes)),
      stat('Table data', bytes(t.table_bytes)),
      stat('Indexes', bytes(t.index_bytes)),
      stat('TOAST (large values)', bytes(t.toast_bytes)),
    ),
    top.length
      ? barChart(
          'Largest tables',
          top.map((/** @type {any} */ x) => ({ label: `${x.schema}.${x.name}`, value: Number(x.total_bytes) })),
          (v) => bytes(v),
        )
      : null,
    grid(
      ['Table', 'Rows', 'Data', 'Indexes', 'TOAST', 'Total'],
      r.tables.map((/** @type {any} */ x) => [
        h('span', null, `${x.schema}.${x.name}`, x.platform ? h('small', { class: 'muted' }, ' (platform)') : null),
        Number(x.rows).toLocaleString(),
        bytes(x.table_bytes),
        bytes(x.index_bytes),
        bytes(x.toast_bytes),
        h('strong', null, bytes(x.total_bytes)),
      ]),
    ),
  );
}

async function statisticsTab() {
  const rows = await api.get('/admin/v1/database/statistics');
  return rows.length
    ? grid(
        ['Table', 'Live rows', 'Dead rows', 'Index use', 'Cache hits', 'Last vacuum', 'Last analyze', ''],
        rows.map((/** @type {any} */ s) => {
          const deadRatio = Number(s.dead_rows) / Math.max(1, Number(s.live_rows));
          return [
            `${s.schema}.${s.name}`,
            Number(s.live_rows).toLocaleString(),
            deadRatio > 0.2 && Number(s.dead_rows) > 1000
              ? badge(Number(s.dead_rows).toLocaleString(), 'warn')
              : Number(s.dead_rows).toLocaleString(),
            s.index_use_percent === null
              ? '—'
              : Number(s.index_use_percent) < 50 && Number(s.live_rows) > 10000
                ? badge(`${s.index_use_percent}%`, 'warn')
                : `${s.index_use_percent}%`,
            s.cache_hit_percent === null ? '—' : `${s.cache_hit_percent}%`,
            when(s.last_vacuum ?? s.last_autovacuum),
            when(s.last_analyze ?? s.last_autoanalyze),
            h(
              'div',
              { class: 'row-actions' },
              ['vacuum', 'analyze'].map((action) =>
                h(
                  'button',
                  {
                    class: 'ghost small',
                    onclick: async () => {
                      try {
                        const r = await api.post('/admin/v1/database/maintenance', {
                          action,
                          schema: s.schema,
                          table: s.name,
                        });
                        toast(`${r.done} (${r.duration_ms} ms)`);
                        await refresh();
                      } catch (e) {
                        reportError(e);
                      }
                    },
                  },
                  action === 'vacuum' ? 'Vacuum' : 'Analyze',
                ),
              ),
            ),
          ];
        }),
      )
    : empty('No statistics yet.');
}

async function connectionsTab() {
  const [rows, tls] = await Promise.all([
    api.get('/admin/v1/database/connections'),
    api.get('/admin/v1/database/tls').catch(() => null),
  ]);
  const act = (/** @type {any} */ c, /** @type {'cancel' | 'terminate'} */ action) => async () => {
    if (
      action === 'terminate' &&
      !(await confirmDialog(
        `Close connection ${c.pid} (${c.user ?? ''})? Its open transaction is rolled back.`,
        'Terminate',
      ))
    )
      return;
    try {
      const r = await api.post(`/admin/v1/database/connections/${c.pid}/${action}`);
      toast(
        r.done ? `${action === 'cancel' ? 'Cancelled' : 'Terminated'} ${c.pid}` : 'Nothing to do',
        r.done ? 'ok' : 'error',
      );
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const active = rows.filter((/** @type {any} */ c) => c.state === 'active').length;
  const blocked = rows.filter((/** @type {any} */ c) => c.blocked_by?.length).length;
  return h(
    'div',
    null,
    tls ? tlsCard(tls) : null,
    h(
      'div',
      { class: 'stats' },
      stat('Connections', rows.length),
      stat('Running a query', active),
      stat('Waiting on a lock', blocked, blocked ? 'warn' : undefined),
      stat('Idle in a transaction', rows.filter((/** @type {any} */ c) => c.state === 'idle in transaction').length),
    ),
    h(
      'div',
      { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => refresh() }, icon('refresh'), ' Refresh'),
    ),
    grid(
      ['PID', 'User', 'Application', 'State', 'For', 'Query', ''],
      rows.map((/** @type {any} */ c) => [
        c.pid,
        c.user ?? h('span', { class: 'muted' }, c.backend_type),
        c.application ?? '',
        h(
          'span',
          null,
          c.state,
          c.wait_event ? h('small', { class: 'muted' }, ` (${c.wait_event_type}: ${c.wait_event})`) : null,
          c.blocked_by?.length ? [' ', badge(`blocked by ${c.blocked_by.join(', ')}`, 'warn')] : null,
        ),
        c.query_seconds === null ? '' : `${c.query_seconds}s`,
        c.query ? h('code', { class: 'truncate', title: c.query }, c.query) : '',
        c.this_connection || c.backend_type !== 'client backend'
          ? h('small', { class: 'muted' }, c.this_connection ? 'this request' : '')
          : h(
              'div',
              { class: 'row-actions' },
              c.state === 'active'
                ? h('button', { class: 'ghost small', onclick: act(c, 'cancel') }, 'Cancel query')
                : null,
              h('button', { class: 'ghost small', onclick: act(c, 'terminate') }, 'Terminate'),
            ),
      ]),
    ),
  );
}

// ---------------------------------------------------------------------------- explain

/** A plan as a tree: each node with its share of the time (or cost), widest first. @param {any} plan @param {boolean} analyzed */
export function planTree(plan, analyzed) {
  const total = analyzed
    ? Number(plan['Execution Time'] ?? plan.Plan['Actual Total Time'])
    : Number(plan.Plan['Total Cost']);
  const own = (/** @type {any} */ n) => {
    if (!analyzed) return Number(n['Total Cost']);
    const t = Number(n['Actual Total Time']) * Number(n['Actual Loops'] ?? 1);
    const kids = (n.Plans ?? []).reduce(
      (/** @type {number} */ s, /** @type {any} */ c) =>
        s + Number(c['Actual Total Time']) * Number(c['Actual Loops'] ?? 1),
      0,
    );
    return Math.max(0, t - kids);
  };
  /** @param {any} n @returns {HTMLElement} */
  const node = (n) => {
    const share = total > 0 ? Math.min(1, own(n) / total) : 0;
    const label = [
      n['Node Type'],
      n['Relation Name'] ? `on ${n['Relation Name']}` : '',
      n['Index Name'] ? `using ${n['Index Name']}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const facts = [
      analyzed
        ? `${Number(n['Actual Rows']).toLocaleString()} rows × ${n['Actual Loops']} (est. ${Number(n['Plan Rows']).toLocaleString()})`
        : `est. ${Number(n['Plan Rows']).toLocaleString()} rows`,
      analyzed
        ? `${(Number(n['Actual Total Time']) * Number(n['Actual Loops'] ?? 1)).toFixed(2)} ms`
        : `cost ${n['Total Cost']}`,
      n.Filter ? `filter ${n.Filter}` : '',
      n['Index Cond'] ? `index ${n['Index Cond']}` : '',
      n['Hash Cond'] ? `hash ${n['Hash Cond']}` : '',
      n['Rows Removed by Filter'] ? `${Number(n['Rows Removed by Filter']).toLocaleString()} removed` : '',
      n['Sort Key'] ? `sort ${n['Sort Key'].join(', ')}` : '',
    ].filter(Boolean);
    return h(
      'li',
      null,
      h(
        'div',
        { class: 'plan-node' },
        h('div', { class: 'plan-bar', style: { width: `${Math.max(1, share * 100)}%` }, 'aria-hidden': 'true' }),
        h('strong', null, label),
        h('span', { class: 'muted' }, ` ${(share * 100).toFixed(0)}%`),
        h('div', { class: 'fine' }, facts.join(' · ')),
      ),
      n.Plans?.length ? h('ul', null, n.Plans.map(node)) : null,
    );
  };
  return h('ul', { class: 'plan-tree' }, node(plan.Plan));
}

async function explainTab() {
  const initial = query().get('query') ?? '';
  const out = h('div', { 'aria-live': 'polite' });
  const editor = /** @type {HTMLTextAreaElement} */ (
    h(
      'textarea',
      {
        class: 'code',
        rows: 8,
        spellcheck: 'false',
        'aria-label': 'Query to explain',
        placeholder: 'select * from orders where customer_id = 42',
      },
      initial,
    )
  );
  const run = async (/** @type {boolean} */ analyze) => {
    replace(out, h('p', { class: 'muted' }, analyze ? 'Running the query (rolled back afterwards)…' : 'Planning…'));
    try {
      const r = await api.post('/admin/v1/database/explain', { query: editor.value, analyze });
      replace(
        out,
        r.insights.length
          ? h(
              'ul',
              { class: 'insights' },
              r.insights.map((/** @type {any} */ i) =>
                h('li', { class: i.level === 'warn' ? 'warn-text' : '' }, h('strong', null, i.node), `: ${i.message}`),
              ),
            )
          : h('p', { class: 'good-text' }, 'Nothing stands out in this plan.'),
        r.analyze
          ? h(
              'p',
              { class: 'muted' },
              `Planning ${r.plan['Planning Time']} ms · execution ${r.plan['Execution Time']} ms`,
            )
          : null,
        planTree(r.plan, r.analyze),
        h(
          'details',
          null,
          h('summary', null, 'Raw plan (JSON)'),
          h('pre', { class: 'code' }, JSON.stringify(r.plan, null, 2)),
        ),
      );
    } catch (e) {
      replace(out, h('p', { class: 'error-text' }, /** @type {Error} */ (e).message));
    }
  };
  return h(
    'div',
    null,
    editor,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { onclick: () => run(false) }, 'Explain'),
      api.can('sql:write') ? h('button', { class: 'secondary', onclick: () => run(true) }, 'Explain analyze') : null,
      h(
        'small',
        { class: 'muted' },
        'Explain analyze runs the query in a transaction that is rolled back, so writes are undone.',
      ),
    ),
    out,
  );
}

// ---------------------------------------------------------------------------- migrations

async function migrationsTab() {
  const rows = await api.get('/admin/v1/migrations');
  const app = rows.filter((/** @type {any} */ m) => m.source === 'app');
  const last = [...app].sort((a, b) => (a.name < b.name ? 1 : -1))[0];
  const rollback = async () => {
    if (
      !(await confirmDialog(`Roll back ${last.name} with its down migration? It runs in one transaction.`, 'Roll back'))
    )
      return;
    try {
      const r = await api.post('/admin/v1/migrations/rollback', { name: last.name, confirm: last.name });
      toast(`Rolled back ${r.rolled_back}`);
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const fromFile = async () => {
    const r = await formDialog(
      'Apply a migration',
      [
        { name: 'name', label: 'File name', required: true, placeholder: '0001_add_profiles.sql' },
        { name: 'sql', label: 'SQL', type: 'textarea', required: true },
        { name: 'down', label: 'Down migration (optional, enables rollback)', type: 'textarea' },
      ],
      'Check',
    );
    if (!r) return;
    const migrations = [{ name: r.name, sql: r.sql, ...(r.down ? { down: r.down } : {}) }];
    try {
      const dry = await api.post('/admin/v1/migrations', { migrations, dry_run: true, allow_danger: true });
      const risky = (dry.pending ?? []).filter((/** @type {any} */ p) => p.risk !== 'safe');
      const ok = await confirmDialog(
        `${r.name} applies cleanly (checked, then rolled back).${risky.length ? ` Warnings: ${risky.flatMap((/** @type {any} */ p) => p.warnings).join('; ')}` : ''} Apply it now?`,
        'Apply',
      );
      if (!ok) return;
      await api.post('/admin/v1/migrations', { migrations, allow_danger: true });
      toast(`Applied ${r.name}`);
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar' },
      api.can('sql:write') ? h('button', { onclick: fromFile }, icon('plus'), ' Apply a migration') : null,
      last && last.has_down && api.can('sql:write')
        ? h('button', { class: 'secondary', onclick: rollback }, `Roll back ${last.name}`)
        : null,
      h('small', { class: 'muted' }, 'From the CLI: bauta migration up | down | pull | generate'),
    ),
    grid(
      ['Migration', 'Source', 'Applied', 'By', 'Duration', 'Checksum', 'Rollback'],
      [...rows]
        .sort((a, b) => (a.applied_at < b.applied_at ? 1 : -1))
        .map((/** @type {any} */ m) => [
          m.name,
          m.source === 'core' ? h('span', { class: 'muted' }, 'Bauta') : 'app',
          when(m.applied_at),
          m.applied_by ?? '',
          m.duration_ms === null || m.duration_ms === undefined ? '' : `${m.duration_ms} ms`,
          h('code', { title: m.checksum }, String(m.checksum ?? '').slice(0, 10)),
          m.has_down ? badge('down', 'good') : '',
        ]),
    ),
  );
}

// ---------------------------------------------------------------------------- advisor

async function advisorTab() {
  const r = await api.get('/admin/v1/database/advisor');
  const act = (/** @type {string} */ action, /** @type {string} */ key) => async () => {
    try {
      await api.post(`/admin/v1/database/advisor/${action}`, { key });
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const runNow = async () => {
    try {
      const x = await api.post('/admin/v1/database/advisor/run');
      toast(`${x.findings} findings: ${x.new} new, ${x.resolved} resolved`);
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const open = r.findings.filter((/** @type {any} */ f) => !f.resolved_at && !f.dismissed_at);
  const dismissed = r.findings.filter((/** @type {any} */ f) => !f.resolved_at && f.dismissed_at);
  const resolved = r.findings.filter((/** @type {any} */ f) => f.resolved_at);
  const card = (/** @type {any} */ f) =>
    h(
      'li',
      { class: ['finding', f.level] },
      h(
        'div',
        { class: 'row-between' },
        h(
          'div',
          null,
          badge(f.category),
          ' ',
          f.level === 'warn' ? badge('warning', 'warn') : null,
          f.new ? [' ', badge('new', 'good')] : null,
          ' ',
          h('strong', null, f.title),
        ),
        h(
          'div',
          { class: 'row-actions' },
          f.sql && !f.resolved_at && api.can('sql:write')
            ? h('button', { class: 'small', onclick: () => change(f.title, f.sql) }, 'Fix…')
            : null,
          f.resolved_at
            ? h('small', { class: 'good-text' }, `resolved ${when(f.resolved_at)}`)
            : api.can('sql:write')
              ? h(
                  'button',
                  { class: 'ghost small', onclick: act(f.dismissed_at ? 'restore' : 'dismiss', f.key) },
                  f.dismissed_at ? 'Restore' : 'Dismiss',
                )
              : null,
        ),
      ),
      f.detail ? h('p', { class: 'muted' }, f.detail) : null,
      f.sql ? h('pre', { class: 'code' }, f.sql) : null,
      h('small', { class: 'muted' }, `First seen ${when(f.first_seen)}`),
    );
  const warn = open.filter((/** @type {any} */ f) => f.level === 'warn').length;
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'stats' },
      stat('Warnings', warn, warn ? 'warn' : undefined),
      stat('Suggestions', open.length - warn),
      stat('Resolved this week', resolved.length),
      stat('Last run', r.last_run ? when(r.last_run.at) : 'never'),
    ),
    h(
      'div',
      { class: 'toolbar' },
      api.can('sql:write') ? h('button', { class: 'secondary', onclick: runNow }, icon('refresh'), ' Run now') : null,
      h('a', { class: 'button ghost', href: '#/advisors/~security' }, 'All advisors and rules'),
      h(
        'small',
        { class: 'muted' },
        r.interval_minutes
          ? `The autopilot checks every ${r.interval_minutes} min${r.auto_analyze ? ' and collects missing statistics itself' : ''}. New warnings are logged as advisor.finding, so alert rules can notify you.`
          : 'The autopilot is off (ADVISOR_INTERVAL_MINUTES=0).',
      ),
    ),
    open.length ? h('ul', { class: 'findings' }, open.map(card)) : empty('Nothing to improve right now.'),
    dismissed.length ? [h('h2', null, 'Dismissed'), h('ul', { class: 'findings' }, dismissed.map(card))] : null,
    resolved.length ? [h('h2', null, 'Resolved this week'), h('ul', { class: 'findings' }, resolved.map(card))] : null,
  );
}

// ---------------------------------------------------------------------------- branches

async function branchesTab() {
  const rows = await api.get('/admin/v1/branches');
  const selected = query().get('branch');
  const detail = selected ? await api.get(`/admin/v1/branches/${encodeURIComponent(selected)}/diff`) : null;
  const create = async () => {
    const r = await formDialog(
      'New branch',
      [
        {
          name: 'name',
          label: 'Name',
          required: true,
          placeholder: 'feature-tags',
          hint: 'lowercase letters, digits and -',
        },
        { name: 'with_data', label: 'Copy app data too (never users, keys or audit)', type: 'checkbox' },
        { name: 'hours', label: 'Delete after (hours, 0 = never)', type: 'number', value: '72' },
      ],
      'Create',
    );
    if (!r) return;
    try {
      toast('Copying the database…');
      await api.post('/admin/v1/branches', { name: r.name, with_data: r.with_data, hours: Number(r.hours) });
      location.hash = tabLink('branches', { branch: r.name });
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const merge = async (/** @type {string} */ name) => {
    const r = await formDialog(
      `Merge ${name} into main`,
      [
        {
          name: 'migration_name',
          label: 'Migration file',
          required: true,
          value: `${String(Date.now()).slice(-4)}_merge_${name.replace(/-/g, '_')}.sql`,
          hint: 'NNNN_description.sql; add it to bauta/migrations too',
        },
        { name: 'allow_danger', label: 'Allow changes that drop data', type: 'checkbox' },
      ],
      'Merge',
    );
    if (!r) return;
    try {
      const m = await api.post(`/admin/v1/branches/${encodeURIComponent(name)}/merge`, r);
      toast(`Merged ${m.changes} changes as ${m.migration}`);
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const remove = async (/** @type {string} */ name) => {
    if (!(await confirmDialog(`Delete the branch ${name} and its database?`))) return;
    try {
      await api.del(`/admin/v1/branches/${encodeURIComponent(name)}`);
      location.hash = tabLink('branches');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const canWrite = api.can('sql:write');
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar' },
      canWrite ? h('button', { onclick: create }, icon('plus'), ' New branch') : null,
      h(
        'small',
        { class: 'muted' },
        'A branch is a separate copy of the database for feature work, previews and AI agents. Merge brings its schema changes to main as a migration. CLI: bauta branch.',
      ),
    ),
    rows.length
      ? grid(
          ['Branch', 'Copy', 'Size', 'Expires', 'Connection', ''],
          rows.map((/** @type {any} */ b) => [
            h('a', { href: tabLink('branches', { branch: b.name }) }, b.name),
            b.merged_as ? badge(`merged as ${b.merged_as}`, 'good') : b.with_data ? 'schema + data' : 'schema',
            b.bytes === null ? '' : bytes(b.bytes),
            b.expires_at ? when(b.expires_at) : 'never',
            h('code', { class: 'truncate', title: b.connection }, b.connection),
            canWrite
              ? h(
                  'div',
                  { class: 'row-actions' },
                  h('button', { class: 'ghost small', onclick: () => merge(b.name) }, 'Merge…'),
                  h(
                    'button',
                    { class: 'ghost small', 'aria-label': `Delete ${b.name}`, onclick: () => remove(b.name) },
                    icon('trash'),
                  ),
                )
              : null,
          ]),
        )
      : empty('No branches yet.'),
    detail
      ? h(
          'section',
          { class: 'card' },
          h('h2', null, `${selected}: changes since it was created`),
          detail.conflicts.length
            ? h(
                'p',
                { class: 'error-text' },
                `Conflicts (changed on both): ${detail.conflicts.map((/** @type {any} */ c) => c.object).join(', ')}`,
              )
            : null,
          detail.branch_changes.length
            ? h(
                'ul',
                null,
                detail.branch_changes.map((/** @type {any} */ c) =>
                  h(
                    'li',
                    null,
                    badge(c.risk, c.risk === 'danger' ? 'bad' : c.risk === 'caution' ? 'warn' : ''),
                    ` ${c.action} `,
                    code(c.object),
                  ),
                ),
              )
            : h('p', { class: 'muted' }, 'No changes on the branch yet.'),
          detail.main_changes.length
            ? h(
                'p',
                { class: 'muted' },
                `Main changed meanwhile: ${detail.main_changes.map((/** @type {any} */ c) => c.object).join(', ')}`,
              )
            : null,
          detail.migration
            ? [h('h3', null, 'Merge migration'), h('pre', { class: 'code' }, detail.migration.up)]
            : null,
        )
      : null,
  );
}

// ---------------------------------------------------------------------------- vault and queues

async function vaultTab() {
  /** @type {any[] | null} */
  let rows = null;
  let unavailable = '';
  try {
    rows = await api.get('/admin/v1/vault');
  } catch (e) {
    unavailable = /** @type {Error} */ (e).message;
  }
  if (!rows) return empty(unavailable);
  const save = async (/** @type {any} */ existing) => {
    const r = await formDialog(
      existing ? `Change ${existing.name}` : 'New secret',
      [
        ...(existing ? [] : [{ name: 'name', label: 'Name', required: true, placeholder: 'stripe_api_key' }]),
        {
          name: 'secret',
          label: existing ? 'New value (empty: keep)' : 'Value',
          type: 'password',
          required: !existing,
        },
        { name: 'description', label: 'Description', value: existing?.description ?? '' },
      ],
      'Save',
    );
    if (!r) return;
    try {
      if (existing)
        await api.patch(`/admin/v1/vault/${existing.id}`, {
          ...(r.secret ? { secret: r.secret } : {}),
          description: r.description,
        });
      else await api.post('/admin/v1/vault', r);
      toast('Saved');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { onclick: () => save(null) }, icon('plus'), ' New secret'),
      h(
        'small',
        { class: 'muted' },
        'Encrypted in the database; SQL reads them from vault.decrypted_secrets on Bauta’s connections. Values are never shown again.',
      ),
    ),
    rows.length
      ? grid(
          ['Name', 'Description', 'Updated', ''],
          rows.map((/** @type {any} */ x) => [
            code(x.name),
            x.description ?? '',
            when(x.updated_at),
            h(
              'div',
              { class: 'row-actions' },
              h('button', { class: 'ghost small', onclick: () => save(x) }, 'Change'),
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Delete ${x.name}`,
                  onclick: async () => {
                    if (!(await confirmDialog(`Delete the secret ${x.name}? Code that reads it will fail.`))) return;
                    await api.del(`/admin/v1/vault/${x.id}`).catch(reportError);
                    await refresh();
                  },
                },
                icon('trash'),
              ),
            ),
          ]),
        )
      : empty('No secrets yet.'),
  );
}

async function queuesTab() {
  /** @type {any[] | null} */
  let rows = null;
  let unavailable = '';
  try {
    rows = await api.get('/admin/v1/queues');
  } catch (e) {
    unavailable = /** @type {Error} */ (e).message;
  }
  if (!rows) return empty(unavailable);
  const selected = query().get('queue');
  const msgs = selected ? await api.get(`/admin/v1/queues/${encodeURIComponent(selected)}/messages`) : null;
  const act = (/** @type {() => Promise<any>} */ fn) => async () => {
    try {
      await fn();
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const create = act(async () => {
    const r = await formDialog(
      'New queue',
      [{ name: 'name', label: 'Name', required: true, placeholder: 'emails' }],
      'Create',
    );
    if (r) await api.post('/admin/v1/queues', r);
  });
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { onclick: create }, icon('plus'), ' New queue'),
      h(
        'small',
        { class: 'muted' },
        'Durable queues in PostgreSQL with pgmq’s API: pgmq.send, pgmq.read (with a visibility timeout), pgmq.pop, pgmq.archive, pgmq.delete.',
      ),
    ),
    rows.length
      ? grid(
          ['Queue', 'Waiting', 'Oldest', 'Total', ''],
          rows.map((/** @type {any} */ q) => [
            h('a', { href: tabLink('queues', { queue: q.queue_name }) }, q.queue_name),
            Number(q.queue_length).toLocaleString(),
            q.oldest_msg_age_sec === null ? '—' : `${q.oldest_msg_age_sec}s`,
            Number(q.total_messages).toLocaleString(),
            h(
              'div',
              { class: 'row-actions' },
              h(
                'button',
                {
                  class: 'ghost small',
                  onclick: act(async () => {
                    const r = await formDialog(
                      `Send to ${q.queue_name}`,
                      [{ name: 'message', label: 'Message (JSON)', type: 'textarea', value: '{}' }],
                      'Send',
                    );
                    if (r) await api.post(`/admin/v1/queues/${q.queue_name}/send`, { message: JSON.parse(r.message) });
                  }),
                },
                'Send',
              ),
              h(
                'button',
                {
                  class: 'ghost small',
                  onclick: act(async () => {
                    if (await confirmDialog(`Delete every waiting message in ${q.queue_name}?`, 'Purge'))
                      await api.post(`/admin/v1/queues/${q.queue_name}/purge`);
                  }),
                },
                'Purge',
              ),
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Drop ${q.queue_name}`,
                  onclick: act(async () => {
                    if (await confirmDialog(`Drop the queue ${q.queue_name} and its messages?`))
                      await api.del(`/admin/v1/queues/${q.queue_name}`);
                  }),
                },
                icon('trash'),
              ),
            ),
          ]),
        )
      : empty('No queues yet.'),
    msgs
      ? h(
          'section',
          { class: 'card' },
          h('h2', null, `${selected}: waiting messages`),
          msgs.length
            ? grid(
                ['Id', 'Visible', 'Reads', 'Enqueued', 'Message'],
                msgs.map((/** @type {any} */ m) => [
                  m.msg_id,
                  m.visible ? 'yes' : badge('hidden'),
                  m.read_ct,
                  when(m.enqueued_at),
                  cell(m.message),
                ]),
              )
            : empty('The queue is empty.'),
        )
      : null,
  );
}

// ---------------------------------------------------------------------------- page

const RENDER = /** @type {Record<string, () => Promise<HTMLElement>>} */ ({
  schema: schemaTab,
  advisor: advisorTab,
  policies: policiesTab,
  'event-triggers': eventTriggersTab,
  replication: replicationTab,
  replicas: replicasTab,
  performance: performanceTab,
  cron: cronTab,
  settings: dbSettingsTab,
  functions: functionsTab,
  triggers: triggersTab,
  indexes: indexesTab,
  views: viewsTab,
  types: typesTab,
  extensions: extensionsTab,
  roles: rolesTab,
  publications: publicationsTab,
  storage: storageTab,
  statistics: statisticsTab,
  connections: connectionsTab,
  explain: explainTab,
  migrations: migrationsTab,
  branches: branchesTab,
  vault: vaultTab,
  queues: queuesTab,
});

/** @param {string[]} params */
export async function databasePage([tab = 'schema']) {
  const active = RENDER[tab] ? tab : 'schema';
  const body = await RENDER[active]();
  return h(
    'div',
    null,
    pageHeader('Database', null, 'Schema, objects, performance and migrations'),
    tabs(active),
    body,
  );
}

/** Connection encryption (design 12). @param {any} t */
export function tlsCard(t) {
  const c = t.connection;
  const tone = c.encrypted ? 'good' : c.local ? 'warn' : 'bad';
  return h(
    'section',
    { class: ['callout', tone] },
    h(
      'strong',
      null,
      c.encrypted
        ? `Bauta's database connection is encrypted (${c.protocol}, ${c.cipher}).`
        : c.local
          ? 'The database connection is not encrypted; it stays on this machine.'
          : `The database connection to ${c.host} is not encrypted.`,
    ),
    h(
      'p',
      null,
      `Server ssl: ${t.server.ssl ? 'on' : 'off'}${t.server.min_protocol ? ` (minimum ${t.server.min_protocol})` : ''}. `,
      `DATABASE_URL sslmode: ${c.sslmode ?? 'not set'}. `,
      t.required ? 'DATABASE_REQUIRE_TLS is on. ' : '',
      t.unencrypted_clients
        ? `${t.unencrypted_clients} client connection${t.unencrypted_clients === 1 ? '' : 's'} without TLS.`
        : 'Every client connection uses TLS.',
    ),
    c.encrypted || c.local
      ? null
      : h(
          'p',
          { class: 'fine' },
          'Enable ssl on the server, add sslmode=verify-full and sslrootcert to DATABASE_URL, and set DATABASE_REQUIRE_TLS=true.',
        ),
  );
}
