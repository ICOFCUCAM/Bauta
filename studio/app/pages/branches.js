// @ts-check
/**
 * Branches (design 10, deepened in gap batch 8): separate copies of the database for feature
 * work, previews and AI agents. A top-level page with the list, merge requests, and each branch's
 * changes, connection details and actions (sync from main, reset, merge, delete).
 */
import { api } from '../api.js';
import {
  bytes,
  confirmDialog,
  copyText,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  pageHeader,
  stat,
  toast,
  when,
} from '../dom.js';
import { refresh, reportError } from '../main.js';
import { markdown } from './assistant.js';
import { badge, code, grid } from './database.js';

const link = (/** @type {string} */ name) => `#/branches/${encodeURIComponent(name)}`;
const go = (/** @type {string} */ hash) => {
  if (location.hash === hash) void refresh();
  else location.hash = hash;
};

/** @param {any} b */
function stateBadge(b) {
  if (b.review_state === 'open') return badge('review open', 'accent');
  if (b.merged_as) return badge(`merged as ${b.merged_as}`, 'good');
  return null;
}

function tabs(/** @type {'list' | 'reviews' | 'masking'} */ current, /** @type {number} */ open) {
  return h(
    'nav',
    { class: 'tabs' },
    h('a', { href: '#/branches', class: current === 'list' ? 'active' : '' }, 'Branches'),
    h(
      'a',
      { href: '#/branches/merge-requests', class: current === 'reviews' ? 'active' : '' },
      'Merge requests',
      open ? h('span', { class: 'badge accent' }, String(open)) : null,
    ),
    h('a', { href: '#/branches/masking', class: current === 'masking' ? 'active' : '' }, 'Data masking'),
  );
}

/**
 * Data masking (M6.7): the columns replaced in every branch made with data, before the branch
 * can be used. Kept on main; suggestions are columns whose names look personal or secret.
 */
export async function maskingPage() {
  const [m, rows] = await Promise.all([api.get('/admin/v1/branches/masking'), api.get('/admin/v1/branches')]);
  const write = api.can('sql:owner');
  const open = rows.filter((/** @type {any} */ b) => b.review_state === 'open').length;
  /** @type {any[]} */
  const rules = m.rules;
  const key = (/** @type {any} */ r) => `${r.schema}.${r.table}.${r.column}`;
  const save = async (/** @type {any[]} */ next, /** @type {string} */ done) => {
    try {
      await api.put('/admin/v1/branches/masking', { rules: next });
      toast(done);
      void refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const add = async () => {
    const r = await formDialog(
      'Mask a column',
      [
        {
          name: 'column',
          label: 'Column',
          required: true,
          placeholder: 'public.customers.email',
          hint: 'schema.table.column',
        },
        {
          name: 'strategy',
          label: 'Replace with',
          type: 'select',
          options: Object.keys(m.strategies),
          value: 'redact',
        },
      ],
      'Add rule',
    );
    if (!r) return;
    const parts = String(r.column).split('.');
    const [schema, table, column] = parts.length === 2 ? ['public', ...parts] : parts;
    await save([...rules, { schema, table, column, strategy: r.strategy }], `${r.column} is masked in new branches`);
  };
  return h(
    'div',
    null,
    pageHeader(
      'Branches',
      write ? h('button', { onclick: () => void add() }, icon('plus'), 'Mask a column') : null,
      'Separate copies of the database for feature work, previews and AI agents; merged into main as migrations',
    ),
    tabs('masking', open),
    h(
      'p',
      { class: 'muted' },
      'A branch made with data gets a copy of the app tables. These columns are replaced in the copy before anyone can use the branch; main keeps its data. Users, keys, sessions and audit are never copied. If a rule cannot be applied, the branch is not created.',
    ),
    rules.length
      ? grid(
          ['Column', 'Replaced with', ''],
          rules.map((r) => [
            code(key(r)),
            h('span', { title: m.strategies[r.strategy] }, r.strategy),
            write
              ? h(
                  'button',
                  {
                    class: 'ghost',
                    onclick: () =>
                      void save(
                        rules.filter((x) => key(x) !== key(r)),
                        `${key(r)} is no longer masked`,
                      ),
                  },
                  'Remove',
                )
              : null,
          ]),
        )
      : empty('No masking rules. Branches made with data copy every app column as it is.'),
    m.suggestions.length
      ? h(
          'section',
          { 'aria-label': 'Suggested columns' },
          h('h3', null, 'Columns that look personal or secret'),
          grid(
            ['Column', 'Type', 'Suggested', ''],
            m.suggestions.map((/** @type {any} */ x) => [
              code(key(x)),
              x.type,
              h('span', { title: m.strategies[x.strategy] }, x.strategy),
              write
                ? h(
                    'button',
                    {
                      onclick: () =>
                        void save(
                          [...rules, { schema: x.schema, table: x.table, column: x.column, strategy: x.strategy }],
                          `${key(x)} is masked in new branches`,
                        ),
                    },
                    'Mask',
                  )
                : null,
            ]),
          ),
        )
      : null,
    h('h3', null, 'Replacements'),
    h(
      'dl',
      { class: 'fine' },
      Object.entries(m.strategies).flatMap(([k, v]) => [h('dt', null, k), h('dd', null, String(v))]),
    ),
  );
}

async function create() {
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
    'Create branch',
  );
  if (!r) return;
  try {
    toast('Copying the database…');
    await api.post('/admin/v1/branches', { name: r.name, with_data: r.with_data, hours: Number(r.hours) });
    go(link(r.name));
  } catch (e) {
    reportError(e);
  }
}

export async function branchesPage() {
  const rows = await api.get('/admin/v1/branches');
  const write = api.can('sql:write');
  const open = rows.filter((/** @type {any} */ b) => b.review_state === 'open').length;
  return h(
    'div',
    null,
    pageHeader(
      'Branches',
      write ? h('button', { onclick: () => void create() }, icon('plus'), 'New branch') : null,
      'Separate copies of the database for feature work, previews and AI agents; merged into main as migrations',
    ),
    tabs('list', open),
    rows.length
      ? grid(
          ['Branch', '', 'Copy', 'Size', 'Created', 'Expires'],
          rows.map((/** @type {any} */ b) => [
            h('a', { href: link(b.name) }, h('strong', null, b.name)),
            stateBadge(b),
            b.with_data ? (b.masked?.length ? 'schema + masked data' : 'schema + data') : 'schema',
            b.bytes === null ? '' : bytes(b.bytes),
            h('span', { title: new Date(b.created_at).toLocaleString() }, `${when(b.created_at)} by ${b.created_by}`),
            b.expires_at ? when(b.expires_at) : 'never',
          ]),
        )
      : empty('No branches yet. A branch copies the schema (and optionally the app data) into its own database.'),
    h(
      'p',
      { class: 'fine' },
      'From the command line: bauta branch create | list | diff | merge | delete. Each branch is a database on the same server; connect to it like any other.',
    ),
  );
}

export async function mergeRequestsPage() {
  const rows = await api.get('/admin/v1/branches');
  const reviews = rows
    .filter((/** @type {any} */ b) => b.review_state)
    .sort((/** @type {any} */ a, /** @type {any} */ b) =>
      a.review_state === b.review_state
        ? String(b.review_opened_at).localeCompare(String(a.review_opened_at))
        : a.review_state === 'open'
          ? -1
          : 1,
    );
  const open = reviews.filter((/** @type {any} */ b) => b.review_state === 'open').length;
  return h(
    'div',
    null,
    pageHeader('Branches', null, 'Branches put up for review before they are merged into main'),
    tabs('reviews', open),
    reviews.length
      ? grid(
          ['Merge request', 'Branch', 'State', 'Opened'],
          reviews.map((/** @type {any} */ b) => [
            h('a', { href: link(b.name) }, h('strong', null, b.review_title)),
            code(b.name),
            badge(
              b.review_state === 'merged' ? `merged as ${b.merged_as}` : b.review_state,
              b.review_state === 'open' ? 'accent' : b.review_state === 'merged' ? 'good' : '',
            ),
            `${when(b.review_opened_at)} by ${b.review_opened_by}`,
          ]),
        )
      : empty('No merge requests. Open one from a branch to ask for review before merging.'),
  );
}

/**
 * Lines removed and added between two texts (a longest-common-subsequence diff), for showing how
 * a function differs between main and a branch. Long sources fall back to "everything changed".
 * @param {string} a @param {string} b
 * @returns {{ op: ' ' | '-' | '+', line: string }[]}
 */
export function lineDiff(a, b) {
  const x = a.split('\n');
  const y = b.split('\n');
  if (x.length * y.length > 4_000_000)
    return [
      ...x.map((line) => ({ op: /** @type {'-'} */ ('-'), line })),
      ...y.map((line) => ({ op: /** @type {'+'} */ ('+'), line })),
    ];
  const n = x.length;
  const m = y.length;
  const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  /** @type {{ op: ' ' | '-' | '+', line: string }[]} */
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ op: ' ', line: x[i] });
      i++;
      j++;
    } else if (t[i + 1][j] >= t[i][j + 1]) out.push({ op: '-', line: x[i++] });
    else out.push({ op: '+', line: y[j++] });
  }
  while (i < n) out.push({ op: '-', line: x[i++] });
  while (j < m) out.push({ op: '+', line: y[j++] });
  return out;
}

const KIND_LABEL = { function: 'function', secret: 'secret', setting: 'setting' };

/** @param {any} a an asset change */
function assetItem(a) {
  const detail =
    a.kind === 'function' && a.fields?.length
      ? ` (${a.fields.join(' and ')})`
      : a.kind === 'setting' && !a.secret && a.action !== 'delete'
        ? ` = ${JSON.stringify(a.branch_value ?? a.main_value)}`
        : '';
  return [
    badge(
      KIND_LABEL[/** @type {'function'} */ (a.kind)] ?? a.kind,
      a.action === 'delete' && a.kind !== 'setting' ? 'bad' : '',
    ),
    ` ${a.action} `,
    code(a.name),
    detail,
  ];
}

/** @param {string[]} params */
export async function branchPage(params) {
  const name = params[0];
  const base = `/admin/v1/branches/${encodeURIComponent(name)}`;
  const [all, diff, conn, fns, secrets, settings] = await Promise.all([
    api.get('/admin/v1/branches'),
    api.get(`${base}/diff`),
    api.get(`${base}/connect`),
    api.get(`${base}/functions`).catch(() => []),
    api.get(`${base}/secrets`).catch(() => []),
    api.get(`${base}/settings`).catch(() => []),
  ]);
  const assets = diff.assets ?? { branch_changes: [], main_changes: [], conflicts: [] };
  const changed = (/** @type {string} */ kind, /** @type {string} */ n) =>
    assets.branch_changes.some((/** @type {any} */ a) => a.kind === kind && a.name === n);
  const b = all.find((/** @type {any} */ x) => x.name === name);
  if (!b) return empty(`No branch ${name}.`);
  const write = api.can('sql:write');
  /** @param {() => Promise<unknown>} fn @param {string} [done] */
  const act = async (fn, done) => {
    try {
      await fn();
      if (done) toast(done);
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const sync = () =>
    act(async () => {
      const r = await api.post(`${base}/sync`, {});
      toast(r.applied.length ? `Brought in ${r.applied.length} change(s) from main` : 'Already up to date with main');
    });
  const reset = async () => {
    if (
      !(await confirmDialog(
        `Reset ${name}? Its database is made again from main as it is now; every change on the branch is lost.`,
        'Reset',
      ))
    )
      return;
    toast('Copying the database…');
    await act(() => api.post(`${base}/reset`, {}), `${name} is a fresh copy of main`);
  };
  const review = async () => {
    const v = await formDialog(
      b.review_state === 'open' ? 'Edit merge request' : 'Open a merge request',
      [
        { name: 'title', label: 'Title', required: true, value: b.review_state === 'open' ? b.review_title : '' },
        {
          name: 'notes',
          label: 'Notes (Markdown)',
          type: 'textarea',
          value: b.review_state === 'open' ? (b.review_notes ?? '') : '',
        },
      ],
      b.review_state === 'open' ? 'Save' : 'Open merge request',
    );
    if (v) await act(() => api.put(`${base}/review`, v), 'Merge request saved');
  };
  const closeReview = () => act(() => api.del(`${base}/review`), 'Merge request closed');
  const merge = async () => {
    const r = await formDialog(
      `Merge ${name} into main`,
      [
        ...(diff.migration
          ? [
              {
                name: 'migration_name',
                label: 'Migration file',
                required: true,
                value: `${String(Date.now()).slice(-4)}_merge_${name.replace(/-/g, '_')}.sql`,
                hint: 'NNNN_description.sql; add it to bauta/migrations too',
              },
            ]
          : []),
        ...(diff.risk === 'danger'
          ? [
              {
                name: 'allow_danger',
                label: 'Allow changes that drop data, delete functions or secrets, or weaken security',
                type: 'checkbox',
              },
            ]
          : []),
      ],
      'Merge',
      assets.branch_changes.length
        ? {
            intro: `Also merged: ${assets.branch_changes
              .map((/** @type {any} */ a) => `${a.action} ${a.kind} ${a.name}`)
              .join(', ')}.`,
          }
        : {},
    );
    if (!r) return;
    await act(async () => {
      const m = await api.post(`${base}/merge`, r);
      const parts = [
        m.migration ? `${m.changes} schema change(s) as ${m.migration}` : null,
        m.asset_changes.length ? `${m.asset_changes.length} function, secret or setting change(s)` : null,
      ].filter(Boolean);
      toast(`Merged ${parts.join(' and ')}`);
    });
  };
  const showFunctionDiff = async (/** @type {string} */ fn) => {
    try {
      const d = await api.get(`${base}/functions/${encodeURIComponent(fn)}/diff`);
      const lines = lineDiff((d.main?.source ?? '').replace(/\n$/, ''), (d.branch?.source ?? '').replace(/\n$/, ''));
      const settingKeys = [
        'verify_jwt',
        'timeout_ms',
        'memory_mb',
        'allowed_hosts',
        'service_key',
        'warm_instances',
        'cpu_ms',
        'cpu_ms_per_minute',
      ];
      const settingRows = settingKeys
        .filter((k) => JSON.stringify(d.main?.[k]) !== JSON.stringify(d.branch?.[k]))
        .map((k) => [code(k), JSON.stringify(d.main?.[k] ?? null), JSON.stringify(d.branch?.[k] ?? null)]);
      await dialog(`${fn}: main → ${name}`, () =>
        h(
          'div',
          { 'data-function-diff': fn },
          !d.main ? h('p', { class: 'muted' }, 'New on the branch.') : null,
          !d.branch ? h('p', { class: 'muted' }, 'Deleted on the branch.') : null,
          d.main && d.branch && settingRows.length ? grid(['Setting', 'Main', 'Branch'], settingRows) : null,
          h(
            'pre',
            { class: 'code diff' },
            lines.map((l) =>
              h('div', { class: l.op === '+' ? 'add' : l.op === '-' ? 'del' : '' }, `${l.op} ${l.line}`),
            ),
          ),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };
  const editFunction = async (/** @type {string | null} */ fn) => {
    const current = fn ? await api.get(`${base}/functions/${encodeURIComponent(fn)}`) : null;
    const v = await formDialog(
      fn ? `Deploy ${fn} to ${name}` : `New function on ${name}`,
      [
        ...(fn ? [] : [{ name: 'fn', label: 'Name', required: true, placeholder: 'hello-world' }]),
        {
          name: 'source',
          label: 'Source (TypeScript)',
          type: 'textarea',
          rows: 14,
          required: true,
          value: current?.source ?? "Deno.serve(async (req) => {\n  return Response.json({ hello: 'branch' });\n});\n",
        },
        {
          name: 'verify_jwt',
          label: 'Require a valid JWT',
          type: 'checkbox',
          value: current ? current.verify_jwt : true,
        },
      ],
      'Deploy to branch',
    );
    if (!v) return;
    const target = fn ?? v.fn;
    await act(
      () => api.put(`${base}/functions/${encodeURIComponent(target)}`, { source: v.source, verify_jwt: v.verify_jwt }),
      `${target} deployed to ${name}`,
    );
  };
  const removeFunction = async (/** @type {string} */ fn) => {
    if (!(await confirmDialog(`Delete ${fn} from ${name}? Merging then deletes it from main too.`))) return;
    await act(() => api.del(`${base}/functions/${encodeURIComponent(fn)}`), `${fn} deleted from ${name}`);
  };
  const editSecret = async (/** @type {any} */ sec) => {
    const v = await formDialog(
      sec ? `Change ${sec.name} on ${name}` : `New secret on ${name}`,
      [
        ...(sec
          ? []
          : [{ name: 'name', label: 'Name', required: true, placeholder: 'STRIPE_KEY', hint: 'A-Z, 0-9 and _' }]),
        {
          name: 'value',
          label: 'Value',
          type: 'password',
          required: !sec,
          hint: sec ? 'Leave empty to keep the current value' : undefined,
        },
        { name: 'description', label: 'Description', value: sec?.description ?? '' },
      ],
      'Save',
    );
    if (!v) return;
    const key = sec?.name ?? v.name;
    await act(
      () =>
        api.put(`${base}/secrets/${encodeURIComponent(key)}`, {
          ...(v.value ? { value: v.value } : {}),
          description: v.description,
        }),
      `${key} saved on ${name}`,
    );
  };
  const removeSecret = async (/** @type {string} */ key) => {
    if (!(await confirmDialog(`Remove the secret ${key} from ${name}?`))) return;
    await act(() => api.del(`${base}/secrets/${encodeURIComponent(key)}`), `${key} removed from ${name}`);
  };
  const editSetting = async (/** @type {any} */ st) => {
    const v = await formDialog(
      st ? `Change ${st.key} on ${name}` : `Set a setting on ${name}`,
      [
        ...(st
          ? []
          : [
              {
                name: 'key',
                label: 'Setting',
                required: true,
                placeholder: 'SITE_URL',
                hint: 'Its environment variable name, as listed in Settings',
              },
            ]),
        {
          name: 'value',
          label: 'Value',
          type: st?.secret ? 'password' : 'text',
          required: true,
          value:
            st && !st.secret && st.value !== null
              ? Array.isArray(st.value)
                ? st.value.join(',')
                : String(st.value)
              : '',
        },
      ],
      'Save',
    );
    if (!v) return;
    const key = st?.key ?? v.key;
    await act(() => api.patch(`${base}/settings`, { values: { [key]: v.value } }), `${key} saved on ${name}`);
  };
  const removeSetting = (/** @type {string} */ key) =>
    act(() => api.patch(`${base}/settings`, { values: { [key]: null } }), `${key} back to the environment on ${name}`);
  const remove = async () => {
    if (!(await confirmDialog(`Delete the branch ${name} and its database?`))) return;
    try {
      await api.del(base);
      if (api.branch === name) api.setBranch(null);
      toast(`${name} deleted`);
      go('#/branches');
    } catch (e) {
      reportError(e);
    }
  };
  const riskTone = diff.risk === 'danger' ? 'bad' : diff.risk === 'caution' ? 'warn' : 'good';
  const copyRow = (/** @type {string} */ label, /** @type {string} */ value) =>
    h(
      'div',
      { class: 'copy-row' },
      h('span', { class: 'muted' }, label),
      h('code', { class: value.includes('\n') ? 'multiline' : 'truncate', title: value }, value),
      h(
        'button',
        { class: 'ghost small', 'aria-label': `Copy ${label}`, onclick: () => void copyText(value) },
        icon('copy'),
      ),
    );
  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/branches' }, '← Branches')),
    pageHeader(
      name,
      [
        b.merged_at
          ? null
          : api.branch === name
            ? h('button', { class: 'secondary', onclick: () => api.setBranch(null) }, 'Back to main')
            : h(
                'button',
                {
                  class: 'secondary',
                  title: 'Switch the SQL editor, Table editor and Database pages to this branch',
                  onclick: () => {
                    api.setBranch(name);
                    location.hash = '#/tables';
                  },
                },
                icon('branch'),
                'Work on this branch',
              ),
      ].concat(
        write
          ? [
              h('button', { class: 'secondary', onclick: () => void sync() }, icon('refresh'), 'Sync from main'),
              h(
                'button',
                { class: 'secondary', onclick: () => void review() },
                b.review_state === 'open' ? 'Edit merge request' : 'Open merge request',
              ),
              h(
                'button',
                {
                  onclick: () => void merge(),
                  disabled: (!diff.migration && !assets.branch_changes.length) || diff.conflicts.length > 0,
                },
                'Merge into main',
              ),
              h('button', { class: 'ghost', onclick: () => void reset() }, 'Reset'),
              h(
                'button',
                { class: 'danger-ghost', 'aria-label': `Delete ${name}`, onclick: () => void remove() },
                icon('trash'),
              ),
            ]
          : [],
      ),
      `${b.with_data ? 'Schema and app data' : 'Schema'} copied ${when(b.reset_at ?? b.created_at)}${b.expires_at ? ` · expires ${when(b.expires_at)}` : ''}`,
    ),
    h(
      'section',
      { class: 'stats' },
      stat('Changes on the branch', String(diff.branch_changes.length + assets.branch_changes.length)),
      stat(
        'Behind main by',
        `${diff.main_changes.length + assets.main_changes.length} change${diff.main_changes.length + assets.main_changes.length === 1 ? '' : 's'}`,
        diff.main_changes.length + assets.main_changes.length ? 'warn' : '',
      ),
      stat('Conflicts', String(diff.conflicts.length), diff.conflicts.length ? 'bad' : ''),
      stat(
        'Merge risk',
        diff.branch_changes.length || assets.branch_changes.length ? diff.risk : '—',
        diff.branch_changes.length || assets.branch_changes.length ? riskTone : '',
      ),
    ),
    b.review_state
      ? h(
          'section',
          { class: 'card' },
          h(
            'div',
            { class: 'card-head' },
            h('h2', null, b.review_title),
            stateBadge(b) ?? badge(b.review_state),
            b.review_state === 'open' && write
              ? h('button', { class: 'ghost small', onclick: () => void closeReview() }, 'Close without merging')
              : null,
          ),
          h('p', { class: 'muted' }, `Opened ${when(b.review_opened_at)} by ${b.review_opened_by}`),
          b.review_notes ? markdown(b.review_notes) : null,
        )
      : null,
    diff.conflicts.length
      ? h(
          'div',
          { class: 'callout bad' },
          h('strong', null, 'Changed on both the branch and main: '),
          diff.conflicts.map((/** @type {any} */ c) => `${c.object} (${c.branch} here, ${c.main} on main)`).join(', '),
          '. Undo the change on the branch, or reset it, before syncing or merging.',
        )
      : null,
    h(
      'div',
      { class: 'grid-2' },
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Changes on this branch'),
        diff.branch_changes.length || assets.branch_changes.length
          ? h(
              'ul',
              { class: 'change-list', 'data-branch-changes': '' },
              diff.branch_changes.map((/** @type {any} */ c) =>
                h(
                  'li',
                  null,
                  badge(c.risk, c.risk === 'danger' ? 'bad' : c.risk === 'caution' ? 'warn' : ''),
                  ` ${c.action} `,
                  code(c.object),
                ),
              ),
              assets.branch_changes.map((/** @type {any} */ a) =>
                h(
                  'li',
                  { 'data-asset': `${a.kind}:${a.name}` },
                  assetItem(a),
                  a.kind === 'function'
                    ? h('button', { class: 'ghost small', onclick: () => void showFunctionDiff(a.name) }, 'Compare')
                    : null,
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'No changes yet. Change the schema on the branch’s database, then come back.'),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Changed on main since'),
        diff.main_changes.length || assets.main_changes.length
          ? [
              h(
                'ul',
                { class: 'change-list' },
                diff.main_changes.map((/** @type {any} */ c) => h('li', null, `${c.action} `, code(c.object))),
                assets.main_changes.map((/** @type {any} */ a) => h('li', null, assetItem(a))),
              ),
              h('p', { class: 'fine' }, 'Sync from main brings these into the branch and keeps its own changes.'),
            ]
          : h(
              'p',
              { class: 'muted' },
              b.synced_at
                ? `Up to date; last synced ${when(b.synced_at)}.`
                : 'Nothing: the branch is up to date with main.',
            ),
      ),
    ),
    h(
      'section',
      { class: 'card', 'data-section': 'branch-assets' },
      h('h2', null, 'Functions, secrets and settings'),
      h(
        'p',
        { class: 'muted' },
        'The branch’s own copies, made from main when it was created. Change them here without touching main; merging brings the changes to main.',
      ),
      h(
        'div',
        { class: 'card-head' },
        h('h3', null, 'Edge Functions'),
        write
          ? h(
              'button',
              { class: 'secondary small', onclick: () => void editFunction(null) },
              icon('plus'),
              'New function',
            )
          : null,
      ),
      fns.length
        ? grid(
            ['Function', 'Version', 'Size', 'Updated', ''],
            fns.map((/** @type {any} */ f) => [
              h(
                'span',
                { 'data-branch-function': f.name },
                code(f.name),
                changed('function', f.name) ? [' ', badge('changed', 'accent')] : null,
              ),
              `v${f.version}`,
              bytes(Number(f.size)),
              when(f.updated_at),
              write
                ? h(
                    'span',
                    { class: 'row-actions' },
                    h('button', { class: 'ghost small', onclick: () => void editFunction(f.name) }, 'Deploy'),
                    h('button', { class: 'ghost small', onclick: () => void showFunctionDiff(f.name) }, 'Compare'),
                    h(
                      'button',
                      {
                        class: 'danger-ghost small',
                        'aria-label': `Delete ${f.name}`,
                        onclick: () => void removeFunction(f.name),
                      },
                      icon('trash'),
                    ),
                  )
                : null,
            ]),
          )
        : h('p', { class: 'muted' }, 'No functions on this branch.'),
      h(
        'div',
        { class: 'card-head' },
        h('h3', null, 'Function secrets'),
        write
          ? h('button', { class: 'secondary small', onclick: () => void editSecret(null) }, icon('plus'), 'New secret')
          : null,
      ),
      secrets.length
        ? grid(
            ['Secret', 'Description', 'Updated', ''],
            secrets.map((/** @type {any} */ x) => [
              h(
                'span',
                { 'data-branch-secret': x.name },
                code(x.name),
                changed('secret', x.name) ? [' ', badge('changed', 'accent')] : null,
              ),
              x.description || '',
              when(x.updated_at),
              write
                ? h(
                    'span',
                    { class: 'row-actions' },
                    h('button', { class: 'ghost small', onclick: () => void editSecret(x) }, 'Change'),
                    h(
                      'button',
                      {
                        class: 'danger-ghost small',
                        'aria-label': `Remove ${x.name}`,
                        onclick: () => void removeSecret(x.name),
                      },
                      icon('trash'),
                    ),
                  )
                : null,
            ]),
          )
        : h('p', { class: 'muted' }, 'No function secrets on this branch.'),
      h(
        'div',
        { class: 'card-head' },
        h('h3', null, 'Settings'),
        write
          ? h(
              'button',
              { class: 'secondary small', onclick: () => void editSetting(null) },
              icon('plus'),
              'Set a setting',
            )
          : null,
      ),
      settings.length
        ? grid(
            ['Setting', 'On the branch', 'On main', ''],
            settings.map((/** @type {any} */ st) => [
              h(
                'span',
                { 'data-branch-setting': st.key, title: st.label },
                code(st.key),
                st.differs ? [' ', badge('differs', 'accent')] : null,
              ),
              st.on_branch === false
                ? h('span', { class: 'muted' }, 'environment')
                : st.secret
                  ? '••••••'
                  : JSON.stringify(st.value),
              st.on_main
                ? st.secret
                  ? '••••••'
                  : JSON.stringify(st.main_value)
                : h('span', { class: 'muted' }, 'environment'),
              write && st.on_branch !== false
                ? h(
                    'span',
                    { class: 'row-actions' },
                    h('button', { class: 'ghost small', onclick: () => void editSetting(st) }, 'Change'),
                    h('button', { class: 'ghost small', onclick: () => void removeSetting(st.key) }, 'Use environment'),
                  )
                : null,
            ]),
          )
        : h('p', { class: 'muted' }, 'No stored settings on main or this branch: both use the environment.'),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Connect'),
      h('p', { class: 'muted' }, 'The branch is its own database on the same server, with the same login as main.'),
      copyRow('URI', conn.uri),
      copyRow('psql', conn.psql),
      copyRow(
        '.env',
        Object.entries(conn.env)
          .map(([k, v]) => `${k}=${v}`)
          .join('\n'),
      ),
    ),
    diff.migration
      ? h(
          'section',
          { class: 'card' },
          h('h2', null, 'Merge migration'),
          h('pre', { class: 'code' }, diff.migration.up),
        )
      : null,
  );
}
