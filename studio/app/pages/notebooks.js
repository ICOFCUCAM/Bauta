// @ts-check
/**
 * Notebooks (gap batch 8): markdown and SQL cells in one document, each SQL cell keeping its
 * last result. Cells run through the SQL editor's endpoint (read-only unless switched), and the
 * notebook saves itself a moment after each change.
 */
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, icon, pageHeader, replace, toast, when } from '../dom.js';
import { reportError } from '../main.js';
import { matches, shortcutLabel } from '../shortcuts.js';
import { markdown } from './assistant.js';
import { badge } from './database.js';
import { confirmRisky, resultView, saveFile } from './sql.js';

const KEEP_ROWS = 500;
const newId = () => Math.random().toString(36).slice(2, 10);
const go = (/** @type {string} */ hash) => {
  location.hash = hash;
};

export async function notebooksPage() {
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '').get('q') ?? '';
  const list = await api.get('/admin/v1/notebooks', { query: { q: q || undefined } });
  const create = async () => {
    const v = await formDialog(
      'New notebook',
      [
        { name: 'name', label: 'Name', required: true, placeholder: 'Weekly signups' },
        { name: 'description', label: 'Description', type: 'textarea' },
      ],
      'Create notebook',
    );
    if (!v) return;
    try {
      const nb = await api.post('/admin/v1/notebooks', v);
      go(`#/notebooks/${nb.id}`);
    } catch (e) {
      reportError(e);
    }
  };
  const search = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'search',
      placeholder: 'Search notebooks and their cells',
      value: q,
      'aria-label': 'Search notebooks',
    })
  );
  search.addEventListener('change', () =>
    go(`#/notebooks${search.value ? `?q=${encodeURIComponent(search.value)}` : ''}`),
  );
  return h(
    'div',
    null,
    pageHeader(
      'Notebooks',
      h('button', { onclick: () => void create() }, icon('plus'), 'New notebook'),
      'Notes and SQL in one document, with each query’s answer kept beside it',
    ),
    h('div', { class: 'toolbar' }, search),
    list.length
      ? h(
          'div',
          { class: 'template-grid' },
          list.map((/** @type {any} */ n) =>
            h(
              'a',
              { class: 'template-card', href: `#/notebooks/${n.id}` },
              h('strong', null, n.name),
              n.description ? h('p', { class: 'muted' }, n.description) : null,
              h(
                'small',
                { class: 'muted' },
                `${n.cells} cell${n.cells === 1 ? '' : 's'} · ${n.sql_cells} SQL · edited ${when(n.updated_at)}`,
                n.updated_by && n.updated_by !== n.owner ? ` by ${n.updated_by}` : '',
              ),
              h(
                'div',
                null,
                n.shared ? badge('shared', 'accent') : badge('private'),
                ' ',
                h('small', { class: 'muted' }, n.owner),
              ),
            ),
          ),
        )
      : empty(
          q
            ? 'No notebooks match.'
            : 'No notebooks yet. Start one to keep a query, its answer and your notes together.',
        ),
  );
}

/** @param {string[]} params */
export async function notebookPage(params) {
  const id = params[0];
  const base = `/admin/v1/notebooks/${encodeURIComponent(id)}`;
  /** @type {any} */
  let nb = await api.get(base);
  const mine = Boolean(nb.mine);
  const canWrite = api.can('sql:write');
  const status = h('small', { class: 'muted', 'aria-live': 'polite' }, `Saved ${when(nb.updated_at)}`);
  /** @type {string | null} */
  let editing = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let saving = Promise.resolve();
  // Edits not yet sent: an earlier save that finishes meanwhile must not say "Saved".
  let dirty = false;

  const save = () => {
    clearTimeout(timer);
    dirty = false;
    status.textContent = 'Saving…';
    saving = saving.then(async () => {
      try {
        nb = await api.put(base, { cells: nb.cells, version: nb.updated_at });
        if (!dirty) status.textContent = 'Saved';
      } catch (e) {
        status.textContent = 'Not saved';
        reportError(e);
      }
    });
    return saving;
  };
  const later = () => {
    dirty = true;
    status.textContent = 'Editing…';
    clearTimeout(timer);
    timer = setTimeout(() => void save(), 800);
  };

  /** @param {any} cell */
  const run = async (cell) => {
    if (!cell.read_only && !(await confirmRisky(cell.source))) return false;
    const started = new Date().toISOString();
    try {
      const r = await api.post('/admin/v1/sql', { query: cell.source, read_only: cell.read_only !== false });
      cell.result = {
        ran_at: started,
        duration_ms: r.duration_ms ?? 0,
        ...(r.error
          ? { error: r.error }
          : {
              results: r.results.map((/** @type {any} */ x) => ({
                ...x,
                rows: x.rows.slice(0, KEEP_ROWS),
                truncated: x.truncated || x.rows.length > KEEP_ROWS,
              })),
            }),
      };
    } catch (e) {
      cell.result = { ran_at: started, duration_ms: 0, error: { message: /** @type {Error} */ (e).message } };
    }
    return !cell.result.error;
  };

  const body = h('div', { class: 'notebook' });
  const render = () =>
    replace(
      body,
      ...nb.cells.map((/** @type {any} */ c, /** @type {number} */ i) => cellView(c, i)),
      adder(nb.cells.length),
    );

  /** @param {number} at */
  const adder = (at) =>
    h(
      'div',
      { class: 'notebook-add' },
      h('button', { class: 'ghost small', onclick: () => insert(at, 'sql') }, icon('plus'), 'SQL'),
      h('button', { class: 'ghost small', onclick: () => insert(at, 'markdown') }, icon('plus'), 'Text'),
    );
  /** @param {number} at @param {'sql' | 'markdown'} type */
  const insert = (at, type) => {
    const cell =
      type === 'sql'
        ? { id: newId(), type, source: '', read_only: true, result: null }
        : { id: newId(), type, source: '' };
    nb.cells.splice(at, 0, cell);
    editing = cell.id;
    render();
    later();
    /** @type {HTMLElement | null} */ (body.querySelector(`[data-cell="${cell.id}"] textarea`))?.focus();
  };

  /** @param {any} c @param {number} i */
  const cellView = (c, i) => {
    const move = (/** @type {number} */ d) => {
      const j = i + d;
      if (j < 0 || j >= nb.cells.length) return;
      [nb.cells[i], nb.cells[j]] = [nb.cells[j], nb.cells[i]];
      render();
      later();
    };
    const remove = () => {
      nb.cells.splice(i, 1);
      render();
      later();
    };
    const editor = /** @type {HTMLTextAreaElement} */ (
      h('textarea', {
        class: c.type === 'sql' ? 'code' : '',
        rows: String(Math.max(3, Math.min(20, c.source.split('\n').length + 1))),
        'aria-label': c.type === 'sql' ? `SQL cell ${i + 1}` : `Text cell ${i + 1}`,
        spellcheck: c.type === 'sql' ? 'false' : 'true',
      })
    );
    editor.value = c.source;
    editor.addEventListener('input', () => {
      c.source = editor.value;
      later();
    });
    const runOne = async () => {
      c.source = editor.value;
      if (!c.source.trim()) return;
      runBtn.setAttribute('disabled', '');
      await run(c);
      render();
      await save();
    };
    editor.addEventListener('keydown', (e) => {
      if (c.type === 'sql' && matches('run', e)) {
        e.preventDefault();
        void runOne();
      }
      if (c.type === 'markdown' && e.key === 'Escape') {
        editing = null;
        render();
      }
    });
    const runBtn = h(
      'button',
      { class: 'small', onclick: () => void runOne(), title: `Run (${shortcutLabel('run')})` },
      icon('play'),
      'Run',
    );
    const writes = /** @type {HTMLInputElement} */ (
      h('input', { type: 'checkbox', checked: c.read_only === false, disabled: !canWrite && c.read_only !== false })
    );
    writes.addEventListener('change', () => {
      c.read_only = !writes.checked;
      later();
    });
    const tools = h(
      'div',
      { class: 'notebook-tools' },
      h('span', { class: 'muted' }, c.type === 'sql' ? 'SQL' : 'Text'),
      c.type === 'sql'
        ? [
            runBtn,
            h(
              'label',
              { class: 'check', title: 'Otherwise the cell runs in a read-only transaction' },
              writes,
              ' Allow writes',
            ),
          ]
        : editing === c.id
          ? h('button', { class: 'ghost small', onclick: () => ((editing = null), render(), void save()) }, 'Done')
          : h('button', { class: 'ghost small', onclick: () => ((editing = c.id), render()) }, icon('edit'), 'Edit'),
      h('span', { class: 'spacer' }),
      h(
        'button',
        { class: 'ghost small', 'aria-label': `Move cell ${i + 1} up`, disabled: i === 0, onclick: () => move(-1) },
        '↑',
      ),
      h(
        'button',
        {
          class: 'ghost small',
          'aria-label': `Move cell ${i + 1} down`,
          disabled: i === nb.cells.length - 1,
          onclick: () => move(1),
        },
        '↓',
      ),
      h('button', { class: 'ghost small', 'aria-label': `Delete cell ${i + 1}`, onclick: remove }, icon('trash')),
    );
    /** @type {any} */
    const r = c.result;
    const output =
      c.type !== 'sql' || !r
        ? null
        : h(
            'div',
            { class: 'notebook-output' },
            r.error
              ? h(
                  'div',
                  { class: 'callout bad' },
                  h('strong', null, r.error.code ? `${r.error.code}: ` : ''),
                  r.error.message,
                  r.error.hint ? h('div', { class: 'fine' }, r.error.hint) : null,
                )
              : (r.results ?? []).map((/** @type {any} */ x) => resultView(x, KEEP_ROWS)),
            h('small', { class: 'muted' }, `Ran ${when(r.ran_at)} in ${r.duration_ms} ms`),
          );
    return h(
      'section',
      { class: ['card', 'notebook-cell', `cell-${c.type}`], 'data-cell': c.id },
      tools,
      c.type === 'markdown' && editing !== c.id
        ? h(
            'div',
            { class: 'notebook-md', ondblclick: () => ((editing = c.id), render()) },
            c.source.trim()
              ? markdown(c.source, 1)
              : h('p', { class: 'muted' }, 'Empty text cell. Double-click to write.'),
          )
        : editor,
      output,
    );
  };

  const runAll = async () => {
    for (const c of nb.cells) {
      if (c.type !== 'sql' || !c.source.trim()) continue;
      const ok = await run(c);
      render();
      if (!ok) {
        toast('Stopped at a cell that failed');
        break;
      }
    }
    await save();
  };
  const clearResults = async () => {
    for (const c of nb.cells) if (c.type === 'sql') c.result = null;
    render();
    await save();
  };
  const rename = async () => {
    const v = await formDialog(
      'Notebook details',
      [
        { name: 'name', label: 'Name', required: true, value: nb.name },
        { name: 'description', label: 'Description', type: 'textarea', value: nb.description ?? '' },
      ],
      'Save',
    );
    if (!v) return;
    try {
      await saving;
      nb = await api.put(base, { ...v, version: nb.updated_at });
      title.textContent = nb.name;
    } catch (e) {
      reportError(e);
    }
  };
  const share = async () => {
    try {
      await saving;
      nb = await api.put(base, { shared: !nb.shared, version: nb.updated_at });
      shareBtn.textContent = nb.shared ? 'Make private' : 'Share with team';
      toast(nb.shared ? 'Shared: everyone who can read SQL can open and edit it' : 'Private again');
    } catch (e) {
      reportError(e);
    }
  };
  const exportMd = async () => {
    try {
      await saving;
      const text = await api.request('GET', `${base}/markdown`, { as: 'text' });
      saveFile(`${nb.name.replace(/[^A-Za-z0-9._-]+/g, '-') || 'notebook'}.md`, text, 'text/markdown');
    } catch (e) {
      reportError(e);
    }
  };
  const duplicate = async () => {
    try {
      const copy = await api.post(`${base}/duplicate`, {});
      go(`#/notebooks/${copy.id}`);
    } catch (e) {
      reportError(e);
    }
  };
  const remove = async () => {
    if (!(await confirmDialog(`Delete the notebook ${nb.name}?`))) return;
    try {
      clearTimeout(timer);
      await api.del(base);
      go('#/notebooks');
    } catch (e) {
      reportError(e);
    }
  };
  const shareBtn = h(
    'button',
    { class: 'secondary', onclick: () => void share() },
    nb.shared ? 'Make private' : 'Share with team',
  );
  const title = document.createTextNode(nb.name);
  render();
  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/notebooks' }, '← Notebooks')),
    pageHeader(
      title,
      [
        h('button', { onclick: () => void runAll() }, icon('play'), 'Run all'),
        mine ? shareBtn : null,
        h('button', { class: 'ghost', onclick: () => void exportMd() }, icon('download'), 'Markdown'),
        h('button', { class: 'ghost', onclick: () => void rename() }, icon('edit'), 'Details'),
        h('button', { class: 'ghost', onclick: () => void duplicate() }, icon('copy'), 'Duplicate'),
        h('button', { class: 'ghost', onclick: () => void clearResults() }, 'Clear results'),
        mine
          ? h(
              'button',
              { class: 'danger-ghost', 'aria-label': 'Delete notebook', onclick: () => void remove() },
              icon('trash'),
            )
          : null,
      ],
      nb.description ?? '',
    ),
    h(
      'div',
      { class: 'toolbar' },
      nb.shared ? badge('shared', 'accent') : badge('private'),
      h('small', { class: 'muted' }, `by ${nb.owner}`),
      status,
    ),
    body,
  );
}
