// @ts-check
import { api } from '../api.js';
import { cell, confirmDialog, empty, h, icon, pageHeader, replace } from '../dom.js';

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
    if (!readOnly.checked && !(await confirmRisky(query))) return;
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
        h(
          'a',
          {
            class: 'button secondary',
            href: '#/database/~explain',
            onclick: () => {
              location.hash = `#/database/~explain?${new URLSearchParams({ query: editor.value.trim().replace(/;\s*$/, '') })}`;
            },
          },
          'Explain',
        ),
        snippetSelect,
        h('span', { class: 'spacer' }),
        status,
      ),
    ),
    output,
  );
}

/**
 * Destructive or table-wide statements (DROP, TRUNCATE, DELETE/UPDATE without WHERE, ...) are
 * shown with their warnings and need a confirmation; the check itself is advice, never a blocker.
 * @param {string} query
 */
async function confirmRisky(query) {
  /** @type {{ risk: string; statements: { kind: string; risk: string; warnings: string[] }[] }} */
  let r;
  try {
    r = await api.post('/admin/v1/database/check', { sql: query });
  } catch {
    return true;
  }
  const risky = r.statements.filter((s) => s.risk !== 'safe' && s.warnings.length);
  if (!risky.length) return true;
  return confirmDialog(
    h(
      'div',
      null,
      h('p', null, r.risk === 'danger' ? 'This SQL can destroy data:' : 'This SQL needs care:'),
      h(
        'ul',
        null,
        risky.flatMap((s) =>
          s.warnings.map((w) =>
            h('li', { class: s.risk === 'danger' ? 'error-text' : 'warn-text' }, `${s.kind}: ${w}`),
          ),
        ),
      ),
      h('p', { class: 'muted' }, 'Tip: preview it first under Database → a change’s “Preview on a copy”.'),
    ),
    'Run anyway',
  );
}

/** A CSV cell; values that a spreadsheet would run as a formula are prefixed with '. @param {unknown} v */
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** @param {string} name @param {string} text @param {string} type */
function saveFile(name, text, type) {
  // h() refuses non-http links, so the blob: URL is set directly.
  const a = /** @type {HTMLAnchorElement} */ (h('a', { download: name }));
  a.href = URL.createObjectURL(new Blob([text], { type }));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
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
      ' ',
      h(
        'button',
        {
          class: 'ghost small',
          onclick: () =>
            saveFile(
              'results.csv',
              [r.columns, ...r.rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n',
              'text/csv',
            ),
        },
        icon('download'),
        ' CSV',
      ),
      h(
        'button',
        {
          class: 'ghost small',
          onclick: () =>
            saveFile(
              'results.json',
              JSON.stringify(
                r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
                null,
                2,
              ),
              'application/json',
            ),
        },
        icon('download'),
        ' JSON',
      ),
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
