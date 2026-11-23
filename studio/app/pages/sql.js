// @ts-check
import { api } from '../api.js';
import { cell, empty, h, icon, pageHeader, replace } from '../dom.js';

const DRAFT = 'stopalava.studio.sql';
const HISTORY = 'stopalava.studio.sql.history';

const SNIPPETS = {
  'List tables': `SELECT table_name, (xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::int AS rows
FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1;`,
  'Tables without RLS': `SELECT relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity;`,
  'Recent sign-ups': `SELECT email, created_at, email_confirmed_at, last_sign_in_at FROM auth.users ORDER BY created_at DESC LIMIT 20;`,
  'Largest tables': `SELECT relname AS table, pg_size_pretty(pg_total_relation_size(c.oid)) AS size
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY pg_total_relation_size(c.oid) DESC;`,
};

/** @param {string} key @param {string} [fallback] */
function load(key, fallback = '') {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
/** @param {string} key @param {string} value */
function save(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

export async function sqlPage() {
  const editor = /** @type {HTMLTextAreaElement} */ (
    h(
      'textarea',
      {
        class: 'sql-editor',
        spellcheck: 'false',
        'aria-label': 'SQL',
        placeholder: 'SELECT * FROM public.todos LIMIT 10;',
      },
      load(DRAFT, 'SELECT now();'),
    )
  );
  const readOnly = /** @type {HTMLInputElement} */ (
    h('input', { type: 'checkbox', checked: load('stopalava.studio.sql.ro') === '1' })
  );
  const output = h('div', { class: 'sql-output' }, empty('Run a query to see results. Ctrl/⌘ + Enter runs.'));
  const status = h('span', { class: 'muted' });

  /** @returns {string[]} */
  const history = () => {
    try {
      return JSON.parse(load(HISTORY, '[]'));
    } catch {
      return [];
    }
  };

  async function run() {
    const query = editor.value;
    if (!query.trim()) return;
    save(DRAFT, query);
    save('stopalava.studio.sql.ro', readOnly.checked ? '1' : '0');
    save(HISTORY, JSON.stringify([query, ...history().filter((q) => q !== query)].slice(0, 20)));
    replace(status, 'Running…');
    replace(output, h('div', { class: 'loading' }, 'Running…'));
    try {
      const r = await api.sql(query, readOnly.checked);
      replace(status, `${r.duration_ms} ms`);
      if (r.error) {
        const pos = Number(r.error.position);
        const line = pos ? query.slice(0, pos).split('\n').length : null;
        replace(
          output,
          h(
            'div',
            { class: 'callout bad' },
            h('strong', null, 'Error'),
            r.error.code ? h('code', null, ` ${r.error.code}`) : null,
            line ? ` (line ${line})` : '',
            h('p', null, r.error.message),
            r.error.detail ? h('p', { class: 'muted' }, r.error.detail) : null,
            r.error.hint ? h('p', { class: 'muted' }, `Hint: ${r.error.hint}`) : null,
          ),
        );
        if (pos) {
          editor.focus();
          editor.setSelectionRange(pos - 1, pos);
        }
        return;
      }
      replace(output, r.results.map(resultView));
    } catch (e) {
      replace(status, '');
      replace(output, h('div', { class: 'callout bad' }, /** @type {Error} */ (e).message));
    }
  }

  editor.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      run();
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
    }
  });

  const snippetSelect = h(
    'select',
    {
      'aria-label': 'Snippets and history',
      onchange: (/** @type {Event} */ e) => {
        const sel = /** @type {HTMLSelectElement} */ (e.target);
        if (sel.value) editor.value = sel.value;
        sel.selectedIndex = 0;
      },
    },
    h('option', { value: '' }, 'Snippets & history…'),
    h(
      'optgroup',
      { label: 'Snippets' },
      Object.entries(SNIPPETS).map(([name, q]) => h('option', { value: q }, name)),
    ),
    h(
      'optgroup',
      { label: 'History' },
      history().map((q) => h('option', { value: q }, q.replace(/\s+/g, ' ').slice(0, 80))),
    ),
  );

  return h(
    'div',
    null,
    pageHeader('SQL editor', null, 'Runs as the database owner. Every query is recorded in the audit log.'),
    h(
      'div',
      { class: 'card sql-card' },
      editor,
      h(
        'div',
        { class: 'toolbar' },
        h('button', { onclick: run }, icon('play'), 'Run'),
        h('label', { class: 'check' }, readOnly, h('span', null, 'Read-only (one statement)')),
        snippetSelect,
        h('span', { class: 'spacer' }),
        status,
      ),
    ),
    output,
  );
}

/** @param {{ command: string; row_count: number | null; columns: string[]; rows: unknown[][]; truncated: boolean }} r */
function resultView(r) {
  if (!r.columns.length) {
    return h(
      'div',
      { class: 'callout good' },
      `${r.command} completed`,
      r.row_count !== null ? ` · ${r.row_count} row${r.row_count === 1 ? '' : 's'}` : '',
    );
  }
  return h(
    'div',
    { class: 'result' },
    h(
      'p',
      { class: 'muted' },
      `${r.rows.length} row${r.rows.length === 1 ? '' : 's'}`,
      r.truncated ? ' (first 1000 shown)' : '',
    ),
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
            r.columns.map((c) => h('th', null, c)),
          ),
        ),
        h(
          'tbody',
          null,
          r.rows.map((row) =>
            h(
              'tr',
              null,
              row.map((v) => h('td', null, cell(v))),
            ),
          ),
        ),
      ),
    ),
  );
}
