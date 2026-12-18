// @ts-check
/**
 * Branches (design 10, deepened in gap batch 8): separate copies of the database for feature
 * work, previews and AI agents. A top-level page with the list, merge requests, and each branch's
 * changes, connection details and actions (sync from main, reset, merge, delete).
 */
import { api } from '../api.js';
import { bytes, confirmDialog, copyText, empty, formDialog, h, icon, pageHeader, stat, toast, when } from '../dom.js';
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

function tabs(/** @type {'list' | 'reviews'} */ current, /** @type {number} */ open) {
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
            b.with_data ? 'schema + data' : 'schema',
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

/** @param {string[]} params */
export async function branchPage(params) {
  const name = params[0];
  const base = `/admin/v1/branches/${encodeURIComponent(name)}`;
  const [all, diff, conn] = await Promise.all([
    api.get('/admin/v1/branches'),
    api.get(`${base}/diff`),
    api.get(`${base}/connect`),
  ]);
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
        {
          name: 'migration_name',
          label: 'Migration file',
          required: true,
          value: `${String(Date.now()).slice(-4)}_merge_${name.replace(/-/g, '_')}.sql`,
          hint: 'NNNN_description.sql; add it to bauta/migrations too',
        },
        ...(diff.risk === 'danger'
          ? [{ name: 'allow_danger', label: 'Allow changes that drop data or weaken security', type: 'checkbox' }]
          : []),
      ],
      'Merge',
    );
    if (!r) return;
    await act(async () => {
      const m = await api.post(`${base}/merge`, r);
      toast(`Merged ${m.changes} change(s) as ${m.migration}`);
    });
  };
  const remove = async () => {
    if (!(await confirmDialog(`Delete the branch ${name} and its database?`))) return;
    try {
      await api.del(base);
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
              { onclick: () => void merge(), disabled: !diff.migration || diff.conflicts.length > 0 },
              'Merge into main',
            ),
            h('button', { class: 'ghost', onclick: () => void reset() }, 'Reset'),
            h(
              'button',
              { class: 'danger-ghost', 'aria-label': `Delete ${name}`, onclick: () => void remove() },
              icon('trash'),
            ),
          ]
        : null,
      `${b.with_data ? 'Schema and app data' : 'Schema'} copied ${when(b.reset_at ?? b.created_at)}${b.expires_at ? ` · expires ${when(b.expires_at)}` : ''}`,
    ),
    h(
      'section',
      { class: 'stats' },
      stat('Changes on the branch', String(diff.branch_changes.length)),
      stat(
        'Behind main by',
        `${diff.main_changes.length} change${diff.main_changes.length === 1 ? '' : 's'}`,
        diff.main_changes.length ? 'warn' : '',
      ),
      stat('Conflicts', String(diff.conflicts.length), diff.conflicts.length ? 'bad' : ''),
      stat('Merge risk', diff.branch_changes.length ? diff.risk : '—', diff.branch_changes.length ? riskTone : ''),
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
        diff.branch_changes.length
          ? h(
              'ul',
              { class: 'change-list' },
              diff.branch_changes.map((/** @type {any} */ c) =>
                h(
                  'li',
                  null,
                  badge(c.risk, c.risk === 'danger' ? 'bad' : c.risk === 'caution' ? 'warn' : ''),
                  ` ${c.action} `,
                  code(c.object),
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'No changes yet. Change the schema on the branch’s database, then come back.'),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Changed on main since'),
        diff.main_changes.length
          ? [
              h(
                'ul',
                { class: 'change-list' },
                diff.main_changes.map((/** @type {any} */ c) => h('li', null, `${c.action} `, code(c.object))),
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
