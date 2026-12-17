// @ts-check
import { api } from '../api.js';
import { barChart } from '../charts.js';
import { codeEditorKeys, confirmDialog, empty, formDialog, h, icon, pageHeader, toast } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * Observability, part two (gap batch 5): SQL over logs (templates, saved queries, the Postgres
 * server log's status) and custom reports (saved pages of charts).
 */

/**
 * The helpers this module shares with observability.js.
 * @typedef {{ tabs: (active: string) => HTMLElement, rangePicker: (tab: string, current: string, custom?: boolean) => HTMLElement, query: () => URLSearchParams }} Shell
 */

/**
 * `{range}` or `{from, to}` from the address.
 * @param {URLSearchParams} q
 * @returns {{ range?: string, from?: string, to?: string }}
 */
export function rangeOf(q) {
  const from = q.get('from');
  const to = q.get('to');
  if (from) return { from: new Date(from).toISOString(), ...(to && { to: new Date(to).toISOString() }) };
  return { range: q.get('range') ?? '24h' };
}

/** A cell's text. @param {unknown} v */
const cell = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

/** A results table. @param {string[]} columns @param {Record<string, unknown>[]} rows */
export function resultTable(columns, rows) {
  return h(
    'div',
    { class: 'grid-wrap' },
    h(
      'table',
      { class: 'grid compact' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          columns.map((c) => h('th', null, c)),
        ),
      ),
      h(
        'tbody',
        null,
        rows.map((r) =>
          h(
            'tr',
            null,
            columns.map((c) => h('td', { class: 'truncate' }, cell(r[c]))),
          ),
        ),
      ),
    ),
  );
}

/** A label for a time value. @param {string} v */
const shortLabel = (v) => {
  const d = /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : null;
  return d && Number.isFinite(d.getTime())
    ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : v;
};

/** A chart when the result is a label and a number, otherwise nothing. @param {string} title @param {string[]} columns @param {Record<string, unknown>[]} rows */
function resultChart(title, columns, rows) {
  if (columns.length < 2 || rows.length < 2 || rows.length > 200) return null;
  const [l, v] = columns;
  if (!rows.every((r) => r[v] === null || Number.isFinite(Number(r[v])))) return null;
  return barChart(
    title,
    rows.map((r) => ({ label: shortLabel(cell(r[l])), value: Number(r[v]) || 0 })),
    (n) => n.toLocaleString(),
  );
}

// ---------------------------------------------------------------------------- log queries

/** @param {Shell} shell */
export async function logQueries(shell) {
  const q = shell.query();
  const range = q.get('range') ?? '24h';
  const [lib, saved, sources] = await Promise.all([
    api.get('/admin/v1/logs/templates'),
    api.get('/admin/v1/logs/queries'),
    api.get('/admin/v1/logs/sources'),
  ]);
  const editor = /** @type {HTMLTextAreaElement} */ (
    h(
      'textarea',
      { class: 'code', rows: 10, spellcheck: false, 'aria-label': 'SQL over logs' },
      q.get('sql') ?? lib.templates[0]?.sql ?? 'select * from logs order by at desc limit 50',
    )
  );
  codeEditorKeys(editor);
  const out = h('div', { class: 'stack' });
  /** @type {any} */
  let current = null;

  const run = async () => {
    out.replaceChildren(h('p', { class: 'muted' }, 'Running…'));
    try {
      const r = await api.post('/admin/v1/logs/sql', { sql: editor.value, ...rangeOf(q), limit: 1000 });
      const cols = r.columns.map((/** @type {any} */ c) => c.name);
      out.replaceChildren(
        h(
          'p',
          { class: 'muted' },
          `${r.rows.length.toLocaleString()} row${r.rows.length === 1 ? '' : 's'}${r.truncated ? ' (first 1,000)' : ''} in ${r.duration_ms} ms`,
          r.restricted ? ' · read with the log reader role' : ' · read with full SQL access',
        ),
        resultChart(current?.title ?? 'Result', cols, r.rows) ?? '',
        r.rows.length ? resultTable(cols, r.rows) : empty('The query returned no rows.'),
      );
    } catch (e) {
      out.replaceChildren(h('p', { class: 'callout bad', role: 'alert' }, /** @type {Error} */ (e).message));
    }
  };
  const saveBtn = h('button', { class: 'secondary', onclick: () => save() }, 'Save');
  const load = (/** @type {any} */ t) => {
    current = t;
    saveBtn.textContent = t.created_at ? 'Update' : 'Save';
    editor.value = t.sql;
    void run();
  };
  const save = async () => {
    const v = await formDialog(
      current?.created_at ? 'Update saved query' : 'Save query',
      [
        { name: 'name', label: 'Name', value: current?.name ?? '', required: true },
        { name: 'description', label: 'Description', value: current?.description ?? '' },
      ],
      'Save',
    );
    if (!v) return;
    try {
      const body = { ...v, sql: editor.value };
      if (current?.created_at) await api.put(`/admin/v1/logs/queries/${current.id}`, body);
      else await api.post('/admin/v1/logs/queries', body);
      toast('Query saved', 'ok');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const remove = async (/** @type {any} */ s) => {
    if (!(await confirmDialog(`Delete the saved query “${s.name}”?`, 'Delete'))) return;
    try {
      await api.del(`/admin/v1/logs/queries/${s.id}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const readNow = async () => {
    try {
      const r = await api.post('/admin/v1/logs/sources/postgres/read', {});
      toast(`${r.stored} Postgres log entr${r.stored === 1 ? 'y' : 'ies'} stored`, 'ok');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const pg = sources.postgres;
  const live = ['sql', 'dir'].includes(pg.mode);
  const sourceCard = h(
    'section',
    { class: 'card' },
    h('h3', null, 'Sources'),
    h(
      'p',
      { class: live ? '' : 'callout' },
      live
        ? `PostgreSQL’s server log is read ${pg.mode === 'dir' ? 'from POSTGRES_LOG_DIR' : 'through SQL'}${pg.last_read_at ? `, last at ${new Date(pg.last_read_at).toLocaleTimeString()}` : ''} (${pg.files ?? 0} file${pg.files === 1 ? '' : 's'}).`
        : `PostgreSQL’s server log is not read: ${pg.reason ?? pg.mode}.`,
    ),
    live ? h('button', { class: 'secondary small', onclick: readNow }, 'Read now') : null,
    h(
      'table',
      { class: 'grid compact' },
      h('thead', null, h('tr', null, h('th', null, 'Service'), h('th', null, 'Entries (24 h)'), h('th', null, 'Last'))),
      h(
        'tbody',
        null,
        sources.services.map((/** @type {any} */ s) =>
          h(
            'tr',
            null,
            h('td', null, s.service),
            h('td', null, s.entries.toLocaleString()),
            h('td', null, new Date(s.last).toLocaleString()),
          ),
        ),
      ),
    ),
    h(
      'details',
      null,
      h('summary', null, 'Views you can query'),
      h(
        'ul',
        { class: 'plain' },
        lib.views.map((/** @type {any} */ v) => h('li', null, h('code', null, v.name), ' — ', v.description)),
      ),
    ),
  );

  setTimeout(() => {
    if (q.get('sql') || q.get('run')) void run();
  }, 0);

  return h(
    'div',
    null,
    pageHeader('Observability', null, 'Ask the logs anything in SQL'),
    shell.tabs('query'),
    shell.rangePicker('query', range, true),
    h(
      'div',
      { class: 'log-query-layout' },
      h(
        'div',
        { class: 'stack' },
        h(
          'section',
          { class: 'card' },
          h(
            'p',
            { class: 'muted' },
            'Read-only SQL over the log views. ',
            h('code', null, ':since'),
            ' and ',
            h('code', null, ':until'),
            ' are the chosen time range.',
          ),
          editor,
          h('div', { class: 'toolbar' }, h('button', { onclick: run }, icon('play'), 'Run'), saveBtn),
        ),
        out,
      ),
      h(
        'div',
        { class: 'stack' },
        h(
          'section',
          { class: 'card' },
          h('h3', null, 'Saved queries'),
          saved.length
            ? h(
                'ul',
                { class: 'plain' },
                saved.map((/** @type {any} */ s) =>
                  h(
                    'li',
                    { class: 'row-between' },
                    h('a', { href: '#', onclick: (/** @type {Event} */ e) => (e.preventDefault(), load(s)) }, s.name),
                    h(
                      'button',
                      { class: 'ghost small', 'aria-label': `Delete ${s.name}`, onclick: () => remove(s) },
                      icon('trash'),
                    ),
                  ),
                ),
              )
            : h('p', { class: 'muted' }, 'Save a query to find it here.'),
        ),
        h(
          'section',
          { class: 'card' },
          h('h3', null, 'Templates'),
          h(
            'ul',
            { class: 'plain' },
            lib.templates.map((/** @type {any} */ t) =>
              h(
                'li',
                null,
                h(
                  'a',
                  {
                    href: '#',
                    title: t.description,
                    onclick: (/** @type {Event} */ e) => (e.preventDefault(), load(t)),
                  },
                  t.title,
                ),
              ),
            ),
          ),
        ),
        sourceCard,
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- reports

const MEASURES = ['requests', 'errors', 'error_rate', 'avg_ms', 'bytes_out'];
const REQUEST_SERVICES = ['', 'api', 'auth', 'storage', 'realtime', 'functions', 'admin'];

/** @param {Shell} shell */
export async function reports(shell) {
  const q = shell.query();
  const id = q.get('id');
  if (id) return reportView(shell, id);
  const list = await api.get('/admin/v1/reports');
  const create = async () => {
    const v = await formDialog(
      'New report',
      [
        { name: 'name', label: 'Name', required: true },
        { name: 'description', label: 'Description' },
        {
          name: 'start',
          label: 'Start with',
          type: 'select',
          options: ['Traffic (requests, errors, latency)', 'An empty report'],
        },
      ],
      'Create',
    );
    if (!v) return;
    const blocks = v.start.startsWith('Traffic')
      ? [
          { title: 'Requests', kind: 'requests', measure: 'requests' },
          { title: 'Server errors', kind: 'requests', measure: 'errors' },
          { title: 'Average response time (ms)', kind: 'requests', measure: 'avg_ms' },
          { title: 'Egress (bytes)', kind: 'requests', measure: 'bytes_out' },
        ]
      : [];
    try {
      const r = await api.post('/admin/v1/reports', { name: v.name, description: v.description, blocks });
      location.hash = `#/observability/~reports?id=${r.id}`;
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      'Observability',
      [h('button', { onclick: create }, icon('plus'), 'New report')],
      'Your own pages of charts',
    ),
    shell.tabs('reports'),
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
                ['Report', 'Blocks', 'Updated', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              list.map((/** @type {any} */ r) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('a', { href: `#/observability/~reports?id=${r.id}` }, r.name),
                    r.description ? h('div', { class: 'muted' }, r.description) : null,
                  ),
                  h('td', null, String(r.blocks)),
                  h('td', null, new Date(r.updated_at).toLocaleString()),
                  h(
                    'td',
                    null,
                    h(
                      'button',
                      {
                        class: 'ghost small',
                        'aria-label': `Delete ${r.name}`,
                        onclick: async () => {
                          if (!(await confirmDialog(`Delete the report “${r.name}”?`, 'Delete'))) return;
                          try {
                            await api.del(`/admin/v1/reports/${r.id}`);
                            refresh();
                          } catch (e) {
                            reportError(e);
                          }
                        },
                      },
                      icon('trash'),
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : empty('No reports yet. A report keeps the charts you look at together: metrics, traffic and log queries.'),
  );
}

/** @param {Shell} shell @param {string} id */
async function reportView(shell, id) {
  const q = shell.query();
  const range = q.get('range') ?? '24h';
  const [report, data, metrics] = await Promise.all([
    api.get(`/admin/v1/reports/${id}`),
    api.get(`/admin/v1/reports/${id}/data`, rangeOf(q)),
    api.get('/admin/v1/observability/metrics').catch(() => []),
  ]);
  const save = async (/** @type {any[]} */ blocks) => {
    try {
      await api.put(`/admin/v1/reports/${id}`, { blocks });
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const addBlock = async () => {
    const kind = await formDialog(
      'Add a chart',
      [
        {
          name: 'kind',
          label: 'From',
          type: 'select',
          options: ['Traffic (request statistics)', 'A metric', 'A SQL query over logs'],
        },
      ],
      'Next',
    );
    if (!kind) return;
    /** @type {any} */
    let block;
    if (kind.kind.startsWith('Traffic')) {
      const v = await formDialog(
        'Traffic chart',
        [
          { name: 'title', label: 'Title', required: true, value: 'Requests' },
          { name: 'measure', label: 'Measure', type: 'select', options: MEASURES },
          { name: 'service', label: 'Service (empty for all)', type: 'select', options: REQUEST_SERVICES },
        ],
        'Add',
      );
      if (!v) return;
      block = { title: v.title, kind: 'requests', measure: v.measure, ...(v.service && { service: v.service }) };
    } else if (kind.kind.startsWith('A metric')) {
      const names = /** @type {string[]} */ (metrics.map((/** @type {any} */ m) => m.name));
      const v = await formDialog(
        'Metric chart',
        [
          { name: 'title', label: 'Title', required: true },
          {
            name: 'metric',
            label: 'Metric',
            required: true,
            suggestions: names.map((n) => ({ value: n, label: n })),
            placeholder: 'db_connections',
          },
          { name: 'agg', label: 'Combine points with', type: 'select', options: ['avg', 'max', 'sum'] },
        ],
        'Add',
      );
      if (!v) return;
      block = { title: v.title, kind: 'metric', metric: v.metric, agg: v.agg };
    } else {
      const v = await formDialog(
        'Log query chart',
        [
          { name: 'title', label: 'Title', required: true },
          {
            name: 'sql',
            label: 'SQL',
            type: 'textarea',
            required: true,
            hint: 'The first column is the label, the second the value. :since and :until are the range.',
            value: `select date_trunc('hour', at) as hour, count(*) as errors\nfrom logs where level = 'error' and at >= :since and at < :until\ngroup by 1 order by 1`,
          },
          { name: 'chart', label: 'Show as', type: 'select', options: ['bar', 'table'] },
        ],
        'Add',
      );
      if (!v) return;
      block = { title: v.title, kind: 'sql', sql: v.sql, chart: v.chart };
    }
    await save([...report.blocks, block]);
  };
  const move = (/** @type {number} */ i, /** @type {number} */ d) => {
    const b = [...report.blocks];
    const j = i + d;
    if (j < 0 || j >= b.length) return;
    [b[i], b[j]] = [b[j], b[i]];
    void save(b);
  };
  const removeBlock = async (/** @type {number} */ i) => {
    if (!(await confirmDialog(`Remove “${report.blocks[i].title}” from this report?`, 'Remove'))) return;
    await save(report.blocks.filter((/** @type {any} */ _b, /** @type {number} */ k) => k !== i));
  };
  const rename = async () => {
    const v = await formDialog(
      'Rename report',
      [
        { name: 'name', label: 'Name', value: report.name, required: true },
        { name: 'description', label: 'Description', value: report.description ?? '' },
      ],
      'Save',
    );
    if (!v) return;
    try {
      await api.put(`/admin/v1/reports/${id}`, v);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const block = (/** @type {any} */ b, /** @type {number} */ i) =>
    h(
      'section',
      { class: 'card report-block' },
      h(
        'div',
        { class: 'row-between' },
        h('h3', null, b.title),
        h(
          'div',
          { class: 'toolbar' },
          h('button', { class: 'ghost small', 'aria-label': `Move ${b.title} up`, onclick: () => move(i, -1) }, '↑'),
          h('button', { class: 'ghost small', 'aria-label': `Move ${b.title} down`, onclick: () => move(i, 1) }, '↓'),
          h(
            'button',
            { class: 'ghost small', 'aria-label': `Remove ${b.title}`, onclick: () => removeBlock(i) },
            icon('trash'),
          ),
        ),
      ),
      b.error
        ? h('p', { class: 'callout bad' }, b.error)
        : b.chart === 'table' && b.columns
          ? resultTable(b.columns, b.rows)
          : (b.points ?? []).length
            ? barChart(
                b.title,
                b.points.map((/** @type {any} */ p) => ({ label: shortLabel(p.label), value: p.value })),
                (n) => n.toLocaleString(),
              )
            : h('p', { class: 'muted' }, 'No data in this period.'),
    );

  return h(
    'div',
    null,
    pageHeader(
      report.name,
      [
        h('a', { class: 'button secondary', href: '#/observability/~reports' }, 'All reports'),
        h('button', { class: 'secondary', onclick: rename }, 'Rename'),
        h('button', { onclick: addBlock }, icon('plus'), 'Add chart'),
      ],
      report.description ?? 'Custom report',
    ),
    shell.tabs('reports'),
    shell.rangePicker('reports', range, true),
    data.blocks.length
      ? h('div', { class: 'chart-grid' }, data.blocks.map(block))
      : empty('This report has no charts yet. Add one from traffic, a metric or a SQL query over logs.'),
  );
}
