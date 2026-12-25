// @ts-check
import { api } from '../api.js';
import { barChart, histogram as latencyHistogram, multiLineChart, stackedBarChart } from '../charts.js';
import {
  bytes,
  confirmDialog,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  linkify,
  pageHeader,
  stat,
  toast,
  when,
  copyText,
} from '../dom.js';
import { refresh, reportError } from '../main.js';
import { logQueries, rangeOf, reports } from './observability-more.js';
import { errorsSection, incidentDialog, silencesPanel, slosSection } from './observability-slos.js';

/** Observability (design 07): health, logs, traces, dashboards, alerts, drains and usage. */

const TABS = [
  ['overview', 'Overview'],
  ['logs', 'Logs'],
  ['query', 'Log queries'],
  ['reports', 'Reports'],
  ['api', 'API & services'],
  ['auth', 'Auth'],
  ['database', 'Database'],
  ['functions', 'Functions'],
  ['realtime', 'Realtime'],
  ['webhooks', 'Webhooks'],
  ['infrastructure', 'Servers'],
  ['alerts', 'Alerts'],
  ['slos', 'SLOs'],
  ['errors', 'Errors'],
  ['drains', 'Log drains'],
  ['diagnostics', 'Diagnostics'],
];
const RANGES = ['10m', '30m', '1h', '3h', '6h', '24h', '7d', '14d', '28d', '30d'];

const query = () => new URLSearchParams(location.hash.split('?')[1] ?? '');
const tabLink = (/** @type {string} */ id, /** @type {Record<string, string>} */ q = {}) => {
  const n = new URLSearchParams(q);
  return `#/observability/~${id}${n.toString() ? `?${n}` : ''}`;
};

function tabs(/** @type {string} */ active) {
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'Observability sections' },
    TABS.map(([id, label]) =>
      h(
        'a',
        { href: tabLink(id), class: id === active ? 'active' : '', 'aria-current': id === active ? 'page' : undefined },
        label,
      ),
    ),
  );
}

/** The time range picker (keeps the other query parameters); `custom` adds a from/to choice. */
function rangePicker(/** @type {string} */ tab, /** @type {string} */ current, custom = false) {
  const q = Object.fromEntries(query());
  const isCustom = custom && !!q.from;
  delete q.from;
  delete q.to;
  const pickCustom = async () => {
    const local = (/** @type {Date} */ d) =>
      new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
    const cur = query();
    const v = await formDialog(
      'Custom time range',
      [
        {
          name: 'from',
          label: 'From',
          type: 'datetime-local',
          required: true,
          value: local(cur.get('from') ? new Date(String(cur.get('from'))) : new Date(Date.now() - 864e5)),
        },
        {
          name: 'to',
          label: 'To',
          type: 'datetime-local',
          value: cur.get('to') ? local(new Date(String(cur.get('to')))) : '',
          hint: 'Leave empty for now.',
        },
      ],
      'Apply',
      {
        validate: (/** @type {any} */ x) =>
          x.to && new Date(x.to) <= new Date(x.from) ? 'From must be before to.' : undefined,
      },
    );
    if (!v) return;
    location.hash = tabLink(tab, {
      ...q,
      from: new Date(v.from).toISOString(),
      ...(v.to && { to: new Date(v.to).toISOString() }),
    });
  };
  return h(
    'div',
    { class: 'toolbar filters', role: 'group', 'aria-label': 'Time range' },
    RANGES.map((r) =>
      h(
        'a',
        {
          class: ['button', r === current && !isCustom ? '' : 'secondary', 'small'],
          href: tabLink(tab, { ...q, range: r }),
          'aria-pressed': r === current && !isCustom ? 'true' : 'false',
        },
        r,
      ),
    ),
    custom
      ? h(
          'button',
          {
            class: ['small', isCustom ? '' : 'secondary'],
            'aria-pressed': isCustom ? 'true' : 'false',
            onclick: pickCustom,
          },
          isCustom
            ? `${new Date(String(query().get('from'))).toLocaleString()} – ${query().get('to') ? new Date(String(query().get('to'))).toLocaleString() : 'now'}`
            : 'Custom…',
        )
      : null,
  );
}

/** The shared pieces observability-more.js builds on. */
const shell = { tabs, rangePicker, query };

const pct = (/** @type {number} */ v) => `${(v * 100).toFixed(v < 0.01 && v > 0 ? 2 : 1)}%`;
const ms = (/** @type {number | null} */ v) => (v === null || v === undefined ? '—' : `${v} ms`);
const time = (/** @type {string} */ t, /** @type {string} */ range) =>
  ['7d', '14d', '28d', '30d'].includes(range)
    ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit' })
    : new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/** "+12% vs previous period" (lower is better for errors and latency). */
function delta(/** @type {number} */ now, /** @type {number} */ before, lowerIsBetter = false) {
  if (!before) return null;
  const d = (now - before) / before;
  if (Math.abs(d) < 0.005) return h('small', { class: 'muted' }, 'same as the previous period');
  const better = lowerIsBetter ? d < 0 : d > 0;
  return h(
    'small',
    { class: better ? 'good-text' : 'warn-text' },
    `${d > 0 ? '+' : ''}${(d * 100).toFixed(0)}% vs the previous period`,
  );
}

function statDelta(
  /** @type {string} */ label,
  /** @type {string} */ value,
  /** @type {any} */ d,
  /** @type {string | undefined} */ tone = undefined,
) {
  const el = stat(label, value, tone);
  if (d) el.append(d);
  return el;
}

export async function observabilityPage(/** @type {string[]} */ params) {
  const section = params[0] ?? 'overview';
  const pages = /** @type {Record<string, () => Promise<HTMLElement>>} */ ({
    overview,
    logs,
    query: () => logQueries(shell),
    reports: () => reports(shell),
    api: services,
    auth,
    database,
    functions,
    realtime,
    webhooks,
    infrastructure,
    alerts,
    slos: () =>
      slosSection(pageHeader('Observability', [], 'Service level objectives and error budgets'), tabs('slos')),
    errors: () => errorsSection(pageHeader('Observability', [], 'Errors grouped by cause'), tabs('errors')),
    drains,
    usage: () => usage(false),
    diagnostics,
  });
  const page = pages[section];
  if (!page) return h('div', null, empty('Unknown section.'));
  return page();
}

// ---------------------------------------------------------------------------- diagnostics

/** The installation checks `bauta doctor` runs (design 04), each with how to fix it. */
async function diagnostics() {
  const d = await api.get('/admin/v1/diagnostics');
  const order = { fail: 0, warn: 1, ok: 2 };
  const checks = [...d.checks].sort(
    (a, b) => order[/** @type {'ok'} */ (a.status)] - order[/** @type {'ok'} */ (b.status)],
  );
  const tone = { ok: 'good', warn: 'warn', fail: 'bad' };
  return h(
    'div',
    null,
    pageHeader(
      'Observability',
      h('button', { class: 'secondary', onclick: () => refresh() }, icon('refresh'), 'Run again'),
      'The installation checks `bauta doctor` runs: settings, database, migrations, security, files and tools',
    ),
    tabs('diagnostics'),
    h(
      'section',
      { class: 'stats' },
      stat('Failing', String(d.summary.fail), d.summary.fail ? 'bad' : undefined),
      stat('Warnings', String(d.summary.warn), d.summary.warn ? 'warn' : undefined),
      stat('Passing', String(d.summary.ok)),
      stat('Checked', when(d.checked_at)),
    ),
    h(
      'table',
      { class: 'grid' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, 'Status'),
          h('th', null, 'Area'),
          h('th', null, 'Check'),
          h('th', null, 'How to fix'),
        ),
      ),
      h(
        'tbody',
        null,
        checks.map((/** @type {any} */ c) =>
          h(
            'tr',
            { 'data-check': c.id },
            h('td', null, h('span', { class: ['badge', tone[/** @type {'ok'} */ (c.status)]] }, c.status)),
            h('td', null, c.area),
            h(
              'td',
              null,
              h('strong', null, c.title),
              c.detail ? h('div', { class: 'muted small' }, linkify(c.detail)) : null,
            ),
            h('td', null, c.fix ?? h('span', { class: 'muted' }, '—')),
          ),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- overview

async function overview() {
  const range = query().get('range') ?? '24h';
  const [health, ov] = await Promise.all([
    api.get('/admin/v1/health'),
    api.get('/admin/v1/observability/overview', { range }),
  ]);
  const t = ov.totals;
  const p = ov.previous;
  const icons = { ok: '✓', warn: '!', fail: '✗' };
  return h(
    'div',
    null,
    pageHeader('Observability', null, 'How every service is doing, and why'),
    tabs('overview'),
    h(
      'div',
      { class: 'split' },
      h(
        'div',
        { class: 'card' },
        h(
          'h2',
          null,
          'Health ',
          h(
            'span',
            { class: ['badge', health.score >= 90 ? 'good' : health.score >= 70 ? 'warn' : 'bad'] },
            `${health.score} / 100`,
          ),
        ),
        h(
          'ul',
          { class: 'checks' },
          health.checks.map((/** @type {any} */ c) =>
            h(
              'li',
              { class: c.status },
              h('span', { 'aria-hidden': 'true' }, icons[/** @type {'ok'} */ (c.status)], ' '),
              c.link ? h('a', { href: c.link }, c.title) : c.title,
              c.detail ? h('small', { class: 'muted' }, ' ', ...linkify(c.detail)) : null,
            ),
          ),
        ),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Alerts'),
        health.incidents.length
          ? h(
              'ul',
              null,
              health.incidents.map((/** @type {any} */ i) =>
                h(
                  'li',
                  null,
                  h('span', { class: ['badge', i.severity === 'critical' ? 'bad' : 'warn'] }, i.severity),
                  ' ',
                  i.message,
                  h('small', { class: 'muted' }, ` since ${when(i.started_at)}`),
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'No alerts firing.'),
        health.advice.length
          ? [
              h('h3', null, 'Unusual errors'),
              h(
                'ul',
                null,
                health.advice.map((/** @type {any} */ a) => h('li', null, a.message)),
              ),
            ]
          : null,
      ),
    ),
    rangePicker('overview', range),
    h(
      'div',
      { class: 'stats' },
      statDelta('Requests', t.requests.toLocaleString(), delta(t.requests, p.requests)),
      statDelta(
        'Server errors',
        pct(t.error_rate),
        delta(t.error_rate, p.error_rate, true),
        t.error_rate > 0.01 ? 'warn' : undefined,
      ),
      statDelta('p50 latency', ms(t.latency.p50), delta(t.latency.p50, p.latency.p50, true)),
      statDelta('p95 latency', ms(t.latency.p95), delta(t.latency.p95, p.latency.p95, true)),
      statDelta('p99 latency', ms(t.latency.p99), delta(t.latency.p99, p.latency.p99, true)),
      statDelta('Data out', bytes(t.bytes_out), delta(t.bytes_out, p.bytes_out)),
    ),
    h(
      'div',
      { class: 'chart-grid' },
      stackedBarChart(
        'Requests by status',
        ov.series.map((/** @type {any} */ x) => ({
          label: time(x.t, range),
          parts: [Math.max(0, x.requests - x.client_errors - x.errors), x.client_errors, x.errors],
        })),
        [
          { name: '1xx–3xx', cls: 'st-ok' },
          { name: '4xx', cls: 'st-warn' },
          { name: '5xx', cls: 'st-bad' },
        ],
        (n) => n.toLocaleString(),
      ),
      barChart(
        'Server errors',
        ov.series.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.errors })),
        (n) => n.toLocaleString(),
      ),
      multiLineChart(
        'Latency (ms)',
        /** @type {const} */ (['p50', 'p95', 'p99']).map((k) => ({
          name: k,
          points: ov.series.map((/** @type {any} */ x) => ({ t: new Date(x.t).getTime(), v: x[k] ?? null })),
        })),
        (n) => `${n} ms`,
      ),
      t.histogram && t.requests
        ? latencyHistogram(
            'Latency distribution',
            t.histogram.map((/** @type {any} */ b, /** @type {number} */ i, /** @type {any[]} */ all) => ({
              label: b.le_ms === null ? `> ${all[i - 1]?.le_ms ?? 0} ms` : `≤ ${b.le_ms} ms`,
              value: b.requests,
            })),
          )
        : null,
    ),
    h('h2', null, 'By service'),
    serviceTable(ov.services, range),
  );
}

function serviceTable(/** @type {any[]} */ rows, /** @type {string} */ range) {
  if (!rows.length) return empty('No requests in this period.');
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
          ['Service', 'Requests', 'Server errors', 'Client errors', 'p50', 'p95', 'p99', 'Data out'].map((x) =>
            h('th', null, x),
          ),
        ),
      ),
      h(
        'tbody',
        null,
        rows.map((s) =>
          h(
            'tr',
            null,
            h('td', null, h('a', { href: tabLink('api', { service: s.service, range }) }, s.service)),
            h('td', null, s.requests.toLocaleString()),
            h(
              'td',
              null,
              h(
                'span',
                { class: ['badge', s.error_rate > 0.05 ? 'bad' : s.error_rate > 0.01 ? 'warn' : 'good'] },
                pct(s.error_rate),
              ),
            ),
            h('td', null, pct(s.client_error_rate)),
            h('td', null, ms(s.latency.p50)),
            h('td', null, ms(s.latency.p95)),
            h('td', null, ms(s.latency.p99)),
            h('td', null, bytes(s.bytes_out)),
          ),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- logs

/**
 * A "Go to logs" link for a dashboard: the Logs tab filtered to one service, same time range.
 * @param {string} service
 * @param {string} range
 */
export function logsLink(service, range) {
  return h(
    'a',
    { class: 'button secondary small', href: tabLink('logs', { service, range }), 'data-logs-link': service },
    'Go to logs',
  );
}

const SERVICES = [
  'api',
  'auth',
  'storage',
  'realtime',
  'functions',
  'postgres',
  'admin',
  'security',
  'webhooks',
  'pipelines',
  'replicas',
  'pooler',
  'custom',
  'system',
];
/** Services that answer HTTP requests: the API & services dashboard charts their requests. */
const HTTP_SERVICES = ['api', 'auth', 'storage', 'realtime', 'functions', 'admin', 'security', 'webhooks', 'system'];
const TOP_BY = ['path', 'route', 'ip', 'user_id', 'status', 'event', 'service', 'user_agent', 'role', 'method'];

async function logs() {
  const q = query();
  const range = q.get('range') ?? '24h';
  const filters = Object.fromEntries(
    ['service', 'level', 'status', 'q', 'request_id', 'user_id', 'ip', 'event', 'min_duration_ms', 'sort'].map((k) => [
      k,
      q.get(k) ?? '',
    ]),
  );
  const rq = rangeOf(q);
  const sinceMs =
    /** @type {Record<string, number>} */ ({
      '10m': 6e5,
      '15m': 9e5,
      '30m': 18e5,
      '1h': 36e5,
      '3h': 108e5,
      '6h': 216e5,
      '24h': 864e5,
      '7d': 6048e5,
      '14d': 12096e5,
      '28d': 24192e5,
      '30d': 2592e6,
    })[range] ?? 864e5;
  const since = rq.from ?? new Date(Date.now() - sinceMs).toISOString();
  const until = rq.to;
  const by = q.get('by') ?? 'path';
  const [first, hist, top] = await Promise.all([
    api.get('/admin/v1/logs', { ...filters, since, ...(until && { until }), limit: 200 }),
    api.get('/admin/v1/logs/histogram', { ...filters, ...rq }),
    api.get('/admin/v1/logs/top', { ...filters, ...rq, by }),
  ]);
  let rows = first;

  /** @type {Record<string, HTMLInputElement | HTMLSelectElement>} */
  const inputs = {};
  const input = (/** @type {string} */ k, /** @type {string} */ label, /** @type {string} */ ph) =>
    (inputs[k] = /** @type {HTMLInputElement} */ (
      h('input', { name: k, placeholder: ph, value: filters[k], 'aria-label': label })
    ));
  const select = (/** @type {string} */ k, /** @type {string} */ label, /** @type {string[]} */ options) =>
    (inputs[k] = /** @type {HTMLSelectElement} */ (
      h(
        'select',
        { name: k, 'aria-label': label },
        h('option', { value: '' }, label),
        options.map((o) => h('option', { value: o, selected: o === filters[k] }, o)),
      )
    ));
  const apply = (/** @type {Event} */ e) => {
    e.preventDefault();
    const n = { range };
    for (const [k, el] of Object.entries(inputs)) if (el.value) Object.assign(n, { [k]: el.value });
    if (rq.from) Object.assign(n, { from: rq.from, ...(rq.to && { to: rq.to }) });
    if (by !== 'path') Object.assign(n, { by });
    location.hash = tabLink('logs', n);
  };

  const body = h('tbody');
  const levelTone = { error: 'bad', warn: 'warn', info: 'good', debug: '' };
  const row = (/** @type {any} */ r) =>
    h(
      'tr',
      {
        class: 'clickable',
        tabindex: 0,
        onclick: () => detail(r),
        onkeydown: (/** @type {KeyboardEvent} */ e) => e.key === 'Enter' && detail(r),
      },
      h('td', null, new Date(r.at).toLocaleString()),
      h('td', null, h('span', { class: ['badge', levelTone[/** @type {'info'} */ (r.level)]] }, r.level)),
      h('td', null, r.service),
      h('td', null, h('code', null, r.event)),
      h('td', { class: 'truncate' }, r.method ? `${r.method} ` : '', r.path ?? r.message ?? ''),
      h('td', null, r.status ?? ''),
      h('td', null, r.duration_ms === null ? '' : `${r.duration_ms} ms`),
      h('td', null, r.user_id ? h('code', null, r.user_id.slice(0, 8)) : (r.role ?? '')),
    );
  const render = () => body.replaceChildren(...rows.map(row));
  render();

  // Live tail: new entries every 2 seconds, while this page is open.
  let timer = /** @type {ReturnType<typeof setInterval> | undefined} */ (undefined);
  const live = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', 'aria-label': 'Live tail' }));
  live.onchange = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (!live.checked) return;
    timer = setInterval(async () => {
      if (!document.body.contains(body)) return clearInterval(timer);
      try {
        const newest = rows[0]?.id ?? 0;
        const fresh = await api.get('/admin/v1/logs', { ...filters, after_id: newest, limit: 200 });
        if (fresh.length) {
          rows = [...fresh.reverse(), ...rows].slice(0, 1000);
          render();
        }
      } catch {
        /* keep trying */
      }
    }, 2000);
  };
  const older = async () => {
    const last = rows[rows.length - 1];
    if (!last) return;
    const more = await api.get('/admin/v1/logs', {
      ...filters,
      since,
      ...(until && { until }),
      before_id: last.id,
      limit: 200,
    });
    rows = [...rows, ...more];
    render();
    if (more.length < 200) moreBtn.remove();
  };
  const moreBtn = h('button', { class: 'secondary', onclick: older }, 'Load older');
  const download = async (/** @type {'csv' | 'ndjson'} */ format) => {
    try {
      const blob = await api.request('GET', '/admin/v1/logs/export', {
        query: { ...filters, since, ...(until && { until }), format },
        as: 'blob',
      });
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: `bauta-logs.${format}` });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    pageHeader(
      'Observability',
      [
        h('button', { class: 'secondary', onclick: () => download('csv') }, icon('download'), 'CSV'),
        h('button', { class: 'secondary', onclick: () => download('ndjson') }, 'NDJSON'),
      ],
      'Every service’s log in one place',
    ),
    tabs('logs'),
    rangePicker('logs', range, true),
    h(
      'form',
      { class: 'toolbar filters wrap', onsubmit: apply },
      select('service', 'All services', SERVICES),
      select('level', 'Any level', ['info', 'warn', 'error']),
      input('status', 'Status', 'status: 500, 4xx'),
      input('q', 'Search', 'search path, message, data'),
      input('event', 'Event', 'event: auth.*'),
      input('request_id', 'Request id', 'request id'),
      input('user_id', 'User id', 'user id'),
      input('ip', 'IP address', 'IP'),
      input('min_duration_ms', 'Slower than (ms)', 'slower than, ms'),
      select('sort', 'Newest first', ['duration']),
      h('button', { type: 'submit' }, 'Filter'),
      h('label', { class: 'check' }, live, h('span', null, 'Live')),
    ),
    histogram(hist, range),
    topValues(top, by),
    rows.length === 0
      ? empty('Nothing matches in this period.')
      : [
          h(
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
                  ['Time', 'Level', 'Service', 'Event', 'Request', 'Status', 'Duration', 'Who'].map((x) =>
                    h('th', null, x),
                  ),
                ),
              ),
              body,
            ),
          ),
          rows.length >= 200 && filters.sort !== 'duration' ? moreBtn : null,
        ],
  );
}

/** Log volume over the period, stacked by level into one total per bucket (errors called out). */
function histogram(/** @type {any[]} */ hist, /** @type {string} */ range) {
  /** @type {Map<string, { total: number, errors: number }>} */
  const buckets = new Map();
  for (const x of hist) {
    const b = buckets.get(x.t) ?? { total: 0, errors: 0 };
    b.total += x.n;
    if (x.level === 'error') b.errors += x.n;
    buckets.set(x.t, b);
  }
  if (!buckets.size) return null;
  const pts = [...buckets.entries()];
  const errors = pts.reduce((a, [, b]) => a + b.errors, 0);
  return h(
    'div',
    { class: 'chart-grid' },
    barChart(
      'Log entries',
      pts.map(([t, b]) => ({ label: time(t, range), value: b.total })),
      (n) => n.toLocaleString(),
    ),
    errors
      ? barChart(
          'Errors',
          pts.map(([t, b]) => ({ label: time(t, range), value: b.errors })),
          (n) => n.toLocaleString(),
        )
      : null,
  );
}

/** The most frequent values of one field among the filtered entries. */
function topValues(/** @type {any} */ top, /** @type {string} */ by) {
  if (!top.rows.length) return null;
  const pick = (/** @type {Event} */ e) => {
    const n = Object.fromEntries(query());
    n.by = /** @type {HTMLSelectElement} */ (e.target).value;
    location.hash = tabLink('logs', n);
  };
  const filterTo = (/** @type {string} */ v) => {
    const field = { path: 'q', route: 'q', user_agent: 'q', role: 'q', method: 'q' }[by] ?? by;
    location.hash = tabLink('logs', { ...Object.fromEntries(query()), [field]: v });
  };
  return h(
    'details',
    { class: 'card top-values' },
    h(
      'summary',
      null,
      'Top values of ',
      h(
        'select',
        { 'aria-label': 'Field', onchange: pick, onclick: (/** @type {Event} */ e) => e.stopPropagation() },
        TOP_BY.map((f) => h('option', { value: f, selected: f === by }, f)),
      ),
    ),
    h(
      'table',
      { class: 'grid compact' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          [by, 'Entries', 'Errors', 'Egress', 'Average'].map((x) => h('th', null, x)),
        ),
      ),
      h(
        'tbody',
        null,
        top.rows.map((/** @type {any} */ r) =>
          h(
            'tr',
            null,
            h(
              'td',
              { class: 'truncate' },
              h(
                'a',
                { href: '#', onclick: (/** @type {Event} */ e) => (e.preventDefault(), filterTo(String(r.value))) },
                String(r.value),
              ),
            ),
            h('td', null, r.count.toLocaleString()),
            h('td', { class: r.errors ? 'warn-text' : '' }, r.errors.toLocaleString()),
            h('td', null, bytes(Number(r.bytes_out))),
            h('td', null, r.avg_ms === null ? '—' : `${r.avg_ms} ms`),
          ),
        ),
      ),
    ),
  );
}

async function detail(/** @type {any} */ r) {
  await dialog(`${r.service} · ${r.event}`, (close) =>
    h(
      'div',
      { class: 'form' },
      h('pre', { class: 'json' }, JSON.stringify(r, null, 2)),
      h(
        'footer',
        null,
        r.request_id || r.trace_id
          ? h(
              'button',
              {
                onclick: () => {
                  close(undefined);
                  void traceDialog(r.trace_id ?? r.request_id);
                },
              },
              'Open trace',
            )
          : null,
        r.request_id
          ? h(
              'a',
              {
                class: 'button secondary',
                href: tabLink('logs', { request_id: r.request_id }),
                onclick: () => close(undefined),
              },
              'All entries of this request',
            )
          : null,
      ),
    ),
  );
}

/** A trace as a waterfall: each span placed and sized by its start and duration. */
export async function traceDialog(/** @type {string} */ id) {
  let t;
  try {
    t = await api.get(`/admin/v1/traces/${encodeURIComponent(id)}`);
  } catch (e) {
    return reportError(e);
  }
  const spans = t.spans;
  const start = Math.min(...spans.map((/** @type {any} */ s) => Date.parse(s.start_at)));
  const end = Math.max(...spans.map((/** @type {any} */ s) => Date.parse(s.start_at) + s.duration_ms));
  const total = Math.max(1, end - start);
  /** @type {Map<string | null, any[]>} */
  const children = new Map();
  for (const s of spans) children.set(s.parent_id, [...(children.get(s.parent_id) ?? []), s]);
  /** @type {any[]} */
  const ordered = [];
  const walk = (/** @type {string | null} */ parent, /** @type {number} */ depth) => {
    for (const s of children.get(parent) ?? []) {
      ordered.push({ ...s, depth });
      walk(s.span_id, depth + 1);
    }
  };
  // Roots: spans without a parent, or whose parent is outside this trace (the caller's span, when
  // the request continued an outside trace; a function's), each with its children under it.
  const ids = new Set(spans.map((/** @type {any} */ s) => s.span_id));
  for (const s of spans)
    if (!s.parent_id || !ids.has(s.parent_id)) {
      ordered.push({ ...s, depth: 0 });
      walk(s.span_id, 1);
    }
  for (const s of spans) if (!ordered.some((o) => o.span_id === s.span_id)) ordered.push({ ...s, depth: 0 });
  await dialog(`Trace ${t.trace_id ?? id}`, () =>
    h(
      'div',
      { class: 'trace' },
      spans.length
        ? h(
            'ol',
            { class: 'waterfall' },
            ordered.map((s) =>
              h(
                'li',
                { title: JSON.stringify(s.attrs) },
                h(
                  'span',
                  { class: 'span-name', style: `padding-left:${s.depth * 14}px` },
                  s.name,
                  h('small', { class: 'muted' }, ` ${s.service}`),
                ),
                h(
                  'span',
                  { class: 'span-track' },
                  h('span', {
                    class: ['span-bar', s.status === 'error' ? 'bad' : ''],
                    style: `left:${(((Date.parse(s.start_at) - start) / total) * 100).toFixed(2)}%;width:${Math.max(0.5, (s.duration_ms / total) * 100).toFixed(2)}%`,
                  }),
                ),
                h('span', { class: 'span-ms' }, `${Math.round(s.duration_ms * 10) / 10} ms`),
              ),
            ),
          )
        : h(
            'p',
            { class: 'muted' },
            'No spans were recorded for this request (fast, successful requests are sampled). Its log entries:',
          ),
      h('h3', null, 'Log entries'),
      h(
        'ul',
        null,
        t.logs.map((/** @type {any} */ l) =>
          h('li', null, h('code', null, l.event), ' ', l.service, ' ', l.status ?? '', ' ', l.message ?? l.path ?? ''),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- services

async function services() {
  const q = query();
  const range = q.get('range') ?? '24h';
  const service = q.get('service') ?? 'api';
  const by = q.get('by') ?? 'table';
  const hours = Math.max(1, Math.round((RANGE_MS[range] ?? 864e5) / 36e5));
  const [d, st, bd] = await Promise.all([
    api.get(`/admin/v1/observability/services/${encodeURIComponent(service)}`, { range }),
    service === 'storage' ? api.get('/admin/v1/observability/storage', { range }) : null,
    api.get('/admin/v1/observability/breakdown', { by, hours, limit: 50 }),
  ]);
  const t = d.totals;
  return h(
    'div',
    null,
    pageHeader('Observability', logsLink(service, range), 'Traffic, errors and latency per route'),
    tabs('api'),
    h(
      'div',
      { class: 'toolbar filters' },
      h(
        'select',
        {
          'aria-label': 'Service',
          onchange: (/** @type {any} */ e) => (location.hash = tabLink('api', { range, service: e.target.value })),
        },
        HTTP_SERVICES.map((s) => h('option', { value: s, selected: s === service }, s)),
      ),
    ),
    rangePicker('api', range),
    h(
      'div',
      { class: 'stats' },
      statDelta('Requests', t.requests.toLocaleString(), delta(t.requests, d.previous.requests)),
      statDelta('Server errors', pct(t.error_rate), delta(t.error_rate, d.previous.error_rate, true)),
      stat('p50', ms(t.latency.p50)),
      stat('p90', ms(t.latency.p90)),
      stat('p95', ms(t.latency.p95)),
      stat('p99', ms(t.latency.p99)),
      stat('Data in', bytes(t.bytes_in)),
      stat('Data out', bytes(t.bytes_out)),
    ),
    h(
      'div',
      { class: 'chart-grid' },
      barChart(
        'Requests',
        d.series.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.requests })),
        (n) => n.toLocaleString(),
      ),
      barChart(
        'Server errors',
        d.series.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.errors })),
        (n) => n.toLocaleString(),
      ),
      barChart(
        'p95 latency (ms)',
        d.series.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.p95 ?? 0 })),
        (n) => `${n} ms`,
      ),
    ),
    st ? storageReport(st, range) : null,
    h('h2', null, 'Routes'),
    d.routes.length
      ? h(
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
                ['Route', 'Requests', 'Errors', 'p50', 'p90', 'p95', 'p99', 'Data out'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              d.routes.map((/** @type {any} */ r) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('code', null, `${r.method} ${r.route}`)),
                  h('td', null, r.requests.toLocaleString()),
                  h(
                    'td',
                    null,
                    r.errors ? h('span', { class: 'badge bad' }, `${r.errors} (${pct(r.error_rate)})`) : '0',
                  ),
                  h('td', null, ms(r.p50)),
                  h('td', null, ms(r.p90)),
                  h('td', null, ms(r.p95)),
                  h('td', null, ms(r.p99)),
                  h('td', null, bytes(r.bytes_out)),
                ),
              ),
            ),
          ),
        )
      : empty('No requests in this period.'),
    h(
      'p',
      null,
      d.statuses.map((/** @type {any} */ s) =>
        h('span', { class: 'badge' }, `${s.class}: ${s.requests.toLocaleString()}`),
      ),
    ),
    breakdownPanel(bd, by, range, service),
  );
}

/** Milliseconds in each range of the range picker. */
const RANGE_MS = /** @type {Record<string, number>} */ ({
  '10m': 6e5,
  '30m': 18e5,
  '1h': 36e5,
  '3h': 108e5,
  '6h': 216e5,
  '24h': 864e5,
  '7d': 6048e5,
  '14d': 12096e5,
  '28d': 24192e5,
  '30d': 2592e6,
});

/**
 * Requests of every service by table, credential or client (M3.5), counted per minute (so a
 * range shorter than an hour shows the last hour).
 * @param {any[]} rows @param {string} by @param {string} range @param {string} service
 */
function breakdownPanel(rows, by, range, service) {
  const KINDS = [
    ['table', 'Table'],
    ['key', 'Credential'],
    ['client', 'Client'],
  ];
  return h(
    'section',
    null,
    h('h2', null, 'Breakdown, all services'),
    h(
      'div',
      { class: 'segmented', role: 'group', 'aria-label': 'Break down by' },
      KINDS.map(([k, label]) =>
        h(
          'a',
          { href: tabLink('api', { range, service, by: k }), 'aria-current': k === by ? 'true' : undefined },
          label,
        ),
      ),
    ),
    rows.length
      ? h(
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
                [KINDS.find(([k]) => k === by)?.[1] ?? by, 'Requests', 'Server errors', 'Average', 'Data out'].map(
                  (x) => h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((/** @type {any} */ r) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('code', null, r.value),
                    r.label ? h('span', { class: 'muted' }, ` ${r.label}`) : null,
                  ),
                  h('td', null, r.requests.toLocaleString()),
                  h(
                    'td',
                    null,
                    r.errors ? h('span', { class: 'badge bad' }, `${r.errors} (${r.error_percent}%)`) : '0',
                  ),
                  h('td', null, ms(r.avg_ms)),
                  h('td', null, bytes(r.bytes_out)),
                ),
              ),
            ),
          ),
        )
      : empty('No requests counted in this period.'),
  );
}

/**
 * What only Storage records: objects and bytes per bucket, upload and download volume, the error
 * rate and the image transformation cache (from storage.access_log and the bucket statistics).
 * @param {any} st
 * @param {string} range
 */
function storageReport(st, range) {
  const t = st.totals;
  const tc = t.transform_cache;
  const at = (/** @type {any} */ x) => time(x.t, range);
  return h(
    'section',
    { class: 'stack', 'data-part': 'storage-report' },
    h('h2', null, 'Storage'),
    h(
      'div',
      { class: 'stats' },
      stat('Uploaded', bytes(t.bytes_uploaded)),
      stat('Downloaded', bytes(t.bytes_downloaded)),
      stat('Error rate', pct(t.error_rate), t.error_rate > 0.01 ? 'warn' : undefined),
      stat('Image cache hits', tc.hit_rate === null ? '—' : `${pct(tc.hit_rate)} of ${tc.renders.toLocaleString()}`),
    ),
    h(
      'div',
      { class: 'chart-grid' },
      barChart(
        'Bytes stored by bucket',
        st.buckets.map((/** @type {any} */ b) => ({ label: b.bucket, value: b.bytes })),
        (n) => bytes(n),
      ),
      barChart(
        'Objects by bucket',
        st.buckets.map((/** @type {any} */ b) => ({ label: b.bucket, value: b.objects })),
        (n) => n.toLocaleString(),
      ),
      barChart(
        'Uploaded',
        st.series.map((/** @type {any} */ x) => ({ label: at(x), value: x.bytes_in })),
        (n) => bytes(n),
      ),
      barChart(
        'Downloaded',
        st.series.map((/** @type {any} */ x) => ({ label: at(x), value: x.bytes_out })),
        (n) => bytes(n),
      ),
      barChart(
        'Storage server errors',
        st.series.map((/** @type {any} */ x) => ({ label: at(x), value: x.errors })),
        (n) => n.toLocaleString(),
      ),
      barChart(
        'Image transformation cache hits',
        st.series.map((/** @type {any} */ x) => ({ label: at(x), value: x.transform_hits })),
        (n) => n.toLocaleString(),
      ),
    ),
    st.operations.length
      ? h(
          'table',
          { class: 'grid compact', 'aria-label': 'Storage operations' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Operation', 'Requests', 'Server errors', 'p95'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            st.operations.map((/** @type {any} */ o) =>
              h(
                'tr',
                null,
                h('td', null, h('code', null, o.operation)),
                h('td', null, o.requests.toLocaleString()),
                h('td', null, o.errors ? h('span', { class: 'badge bad' }, String(o.errors)) : '0'),
                h('td', null, ms(o.p95_ms)),
              ),
            ),
          ),
        )
      : empty('No storage requests in this period.'),
  );
}

// ---------------------------------------------------------------------------- auth

async function auth() {
  const range = query().get('range') ?? '7d';
  const a = await api.get('/admin/v1/observability/auth', { range });
  return h(
    'div',
    null,
    pageHeader('Observability', logsLink('auth', range), 'Sign-ups, sign-ins and failures'),
    tabs('auth'),
    rangePicker('auth', range),
    h(
      'div',
      { class: 'stats' },
      stat('Sign-ups', a.signups.succeeded.toLocaleString()),
      stat('Failed sign-ins', a.failed_logins.toLocaleString(), a.failed_logins ? 'warn' : undefined),
      stat('Token refreshes', a.refreshes.toLocaleString()),
      stat('MFA verified', a.mfa.verified.toLocaleString()),
      stat('Daily active', a.active.dau.toLocaleString()),
      stat('Monthly active', a.active.mau.toLocaleString()),
    ),
    barChart(
      'Sign-ups',
      a.series.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.signups })),
      (n) => n.toLocaleString(),
    ),
    h(
      'div',
      { class: 'split' },
      h(
        'div',
        null,
        h('h2', null, 'Sign-ins by method'),
        a.logins.length
          ? h(
              'table',
              { class: 'grid compact' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  ['Method', 'Succeeded', 'Failed'].map((x) => h('th', null, x)),
                ),
              ),
              h(
                'tbody',
                null,
                a.logins.map((/** @type {any} */ l) =>
                  h(
                    'tr',
                    null,
                    h('td', null, l.method),
                    h('td', null, l.succeeded),
                    h('td', null, l.failed ? h('span', { class: 'badge warn' }, l.failed) : '0'),
                  ),
                ),
              ),
            )
          : empty('No sign-ins in this period.'),
      ),
      h(
        'div',
        null,
        h('h2', null, 'New accounts in this period'),
        h(
          'table',
          { class: 'kv' },
          h(
            'tbody',
            null,
            [
              ['Signed up', a.funnel.signed_up],
              ['Confirmed', a.funnel.confirmed],
              ['Signed in', a.funnel.signed_in],
              ['Set up MFA', a.funnel.with_mfa],
            ].map(([k, v]) => h('tr', null, h('th', null, k), h('td', null, String(v)))),
          ),
        ),
        h('h2', null, 'Users by provider'),
        h(
          'table',
          { class: 'kv' },
          h(
            'tbody',
            null,
            a.providers.map((/** @type {any} */ p) =>
              h('tr', null, h('th', null, p.provider), h('td', null, String(p.users))),
            ),
          ),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- database

/**
 * Who holds the database connections: by role and application, the latest sample and the peak in
 * the range (sampled every minute; the 15 largest pairs, the rest as "(other)").
 * @param {{ t: string; labels: { role?: string; app?: string }; value: number }[]} points
 */
function connectionsByClient(points) {
  /** @type {Map<string, { role: string; app: string; latest: number; at: string; peak: number }>} */
  const by = new Map();
  const last = points.reduce((m, p) => (p.t > m ? p.t : m), '');
  for (const p of points) {
    const key = `${p.labels.role}\u0000${p.labels.app}`;
    const row = by.get(key) ?? { role: p.labels.role ?? '', app: p.labels.app ?? '', latest: 0, at: '', peak: 0 };
    row.peak = Math.max(row.peak, p.value);
    if (p.t === last) row.latest = p.value;
    by.set(key, row);
  }
  const rows = [...by.values()].sort((a, b) => b.latest - a.latest || b.peak - a.peak);
  return h(
    'section',
    { class: 'card', 'data-card': 'connections-by-client' },
    h('h2', null, 'Connections by role and application'),
    rows.length
      ? h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'aria-label': 'Connections by role and application' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Role', 'Application', 'Now', 'Peak'].map((c) => h('th', { scope: 'col' }, c)),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((r) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('code', null, r.role)),
                  h('td', null, r.app),
                  h('td', null, String(Math.round(r.latest))),
                  h('td', null, String(Math.round(r.peak))),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No samples in this range yet: they are taken every minute.'),
  );
}

async function database() {
  const range = query().get('range') ?? '24h';
  const [d, perf] = await Promise.all([
    api.get('/admin/v1/observability/database', { range }),
    api.get('/admin/v1/observability/performance'),
  ]);
  const series = (/** @type {string} */ name, /** @type {string} */ title, /** @type {(n: number) => string} */ fmt) =>
    barChart(
      title,
      (d.series[name] ?? []).map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.value })),
      fmt,
    );
  return h(
    'div',
    null,
    pageHeader('Observability', logsLink('postgres', range), 'Connections, throughput, locks and slow queries'),
    tabs('database'),
    rangePicker('database', range),
    h(
      'div',
      { class: 'chart-grid' },
      series('db_connections_total', 'Connections', (n) => String(Math.round(n))),
      series('db_commits_per_min', 'Commits per minute', (n) => String(Math.round(n))),
      series('db_cache_hit_percent', 'Cache hit rate (%)', (n) => `${n}%`),
      series('db_lock_waits', 'Queries waiting for locks', (n) => String(Math.round(n))),
      series('db_longest_query_seconds', 'Longest running query (s)', (n) => `${n} s`),
      series('db_size_bytes', 'Database size', bytes),
      series('db_wal_bytes_per_min', 'WAL written per minute', bytes),
      series('db_checkpoints_requested_per_min', 'Checkpoints forced by WAL volume per minute', (n) => n.toFixed(2)),
      series('db_io_read_bytes_per_min', 'Disk reads per minute', bytes),
      series('db_io_write_bytes_per_min', 'Disk writes per minute', bytes),
      series('db_temp_bytes_per_min', 'Temporary files per minute (queries spilling to disk)', bytes),
      series('db_dead_rows_percent', 'Dead rows awaiting vacuum (%)', (n) => `${n}%`),
      series('db_xid_wraparound_percent', 'Transaction ID age (% of wraparound)', (n) => `${n}%`),
      ...((d.series.pooler_clients ?? []).length
        ? [
            series('pooler_clients', 'Pooler clients', (n) => String(Math.round(n))),
            series('pooler_server_connections', 'Pooler server connections', (n) => String(Math.round(n))),
            series('pooler_clients_waiting', 'Pooler clients waiting', (n) => String(Math.round(n))),
            series('pooler_transactions_per_min', 'Pooler transactions per minute', (n) => String(Math.round(n))),
          ]
        : []),
    ),
    connectionsByClient(d.series.db_connections_by_client ?? []),
    h('h2', null, 'Advice'),
    perf.items.length
      ? h(
          'ul',
          { class: 'advice' },
          perf.items.map((/** @type {any} */ i) =>
            h(
              'li',
              { class: i.level },
              h('strong', null, i.title),
              i.detail ? h('p', { class: 'muted' }, linkify(i.detail)) : null,
              i.sql
                ? h(
                    'div',
                    { class: 'row-between' },
                    h('code', null, i.sql),
                    h(
                      'button',
                      {
                        class: 'ghost small',
                        onclick: () => void copyText(i.sql),
                      },
                      'Copy',
                    ),
                  )
                : null,
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'Nothing to improve right now.'),
    h('h2', null, 'Running now'),
    d.active.length
      ? h(
          'table',
          { class: 'grid compact' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['PID', 'State', 'Waiting on', 'Seconds', 'Query'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            d.active.map((/** @type {any} */ a) =>
              h(
                'tr',
                null,
                h('td', null, a.pid),
                h('td', null, a.state),
                h('td', null, a.wait_event_type ? `${a.wait_event_type}: ${a.wait_event}` : ''),
                h('td', null, a.seconds),
                h('td', { class: 'truncate' }, h('code', null, a.query)),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No other queries running.'),
    d.blocking.length
      ? [
          h('h2', null, 'Blocked queries'),
          h(
            'table',
            { class: 'grid compact' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Blocked', 'Waiting', 'Blocked by'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              d.blocking.map((/** @type {any} */ b) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('code', null, b.blocked_query)),
                  h('td', null, `${b.waiting_seconds} s`),
                  h('td', null, h('code', null, b.blocking_query)),
                ),
              ),
            ),
          ),
        ]
      : null,
    h('h2', null, 'Top statements'),
    d.statements.available
      ? h(
          'table',
          { class: 'grid compact' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Query', 'Calls', 'Mean', 'Total', 'Cache hit'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            d.statements.rows.map((/** @type {any} */ s) =>
              h(
                'tr',
                null,
                h('td', { class: 'truncate' }, h('code', null, s.query)),
                h('td', null, s.calls),
                h('td', null, `${s.mean_ms} ms`),
                h('td', null, `${s.total_ms} ms`),
                h('td', null, s.cache_hit_percent === null ? '—' : `${s.cache_hit_percent}%`),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'Install the pg_stat_statements extension to see them.'),
  );
}

// ---------------------------------------------------------------------------- functions, realtime, webhooks, servers

async function functions() {
  const range = query().get('range') ?? '24h';
  const f = await api.get('/admin/v1/observability/functions', { range });
  return h(
    'div',
    null,
    pageHeader('Observability', logsLink('functions', range), 'Invocations, errors, durations and cold starts'),
    tabs('functions'),
    rangePicker('functions', range),
    h(
      'div',
      { class: 'chart-grid' },
      barChart(
        'Invocations',
        f.series.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.invocations })),
        (n) => n.toLocaleString(),
      ),
      barChart(
        'Errors',
        f.series.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.errors })),
        (n) => n.toLocaleString(),
      ),
      barChart(
        'Running instances (max)',
        f.concurrency.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.value })),
        (n) => String(n),
      ),
    ),
    f.functions.length
      ? h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Function', 'Invocations', 'Errors', 'Cold starts', 'p50', 'p95', 'Slowest', 'Memory limit'].map((x) =>
                h('th', null, x),
              ),
            ),
          ),
          h(
            'tbody',
            null,
            f.functions.map((/** @type {any} */ x) =>
              h(
                'tr',
                null,
                h('td', null, h('a', { href: `#/functions/${encodeURIComponent(x.function)}` }, x.function)),
                h('td', null, x.invocations),
                h('td', null, x.errors ? h('span', { class: 'badge bad' }, x.errors) : '0'),
                h('td', null, x.cold_starts),
                h('td', null, ms(x.p50_ms)),
                h('td', null, ms(x.p95_ms)),
                h('td', null, ms(x.max_ms)),
                h('td', null, `${x.memory_mb} MB`),
              ),
            ),
          ),
        )
      : empty('No functions yet.'),
  );
}

async function realtime() {
  const range = query().get('range') ?? '24h';
  const r = await api.get('/admin/v1/observability/realtime', { range });
  const c = (/** @type {string} */ name, /** @type {string} */ title) =>
    barChart(
      title,
      (r.series[name] ?? []).map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.value })),
      (n) => String(n),
    );
  // A sharp rise in Postgres Changes (gap batch 9): the latest point against the range's average.
  const changes = /** @type {{ value: number }[]} */ (r.series.realtime_changes_per_min ?? []);
  const latest = changes.at(-1)?.value ?? 0;
  const usual = changes.length > 1 ? changes.slice(0, -1).reduce((a, x) => a + x.value, 0) / (changes.length - 1) : 0;
  const spike = latest >= 100 && latest >= Math.max(usual, 1) * 5;
  return h(
    'div',
    null,
    pageHeader('Observability', logsLink('realtime', range), 'Connections, channels and message rates'),
    tabs('realtime'),
    rangePicker('realtime', range),
    spike
      ? h(
          'div',
          { class: 'callout warn', role: 'status' },
          h('strong', null, 'Postgres Changes volume increased sharply. '),
          `${Math.round(latest)} database changes a minute, ${Math.round(latest / Math.max(usual, 1))}× the average over this range. Each change is checked against every subscriber’s policies.`,
        )
      : null,
    h(
      'div',
      { class: 'chart-grid' },
      c('realtime_connections', 'Connections'),
      c('realtime_subscriptions', 'Table subscriptions'),
      c('realtime_changes_per_min', 'Postgres Changes per minute'),
      c('realtime_messages_in_per_min', 'Messages received per minute'),
      c('realtime_messages_out_per_min', 'Messages sent per minute'),
      c('realtime_joins_per_min', 'Channel joins per minute'),
      c('realtime_errors_per_min', 'Errors per minute'),
      c('realtime_connections_percent', 'Connections, % of the limit'),
      c('realtime_authz_per_min', 'Channel authorization checks per minute'),
      c('realtime_authz_p95_ms', 'Channel authorization time, p95 (ms)'),
      c('realtime_authz_denied_per_min', 'Channel joins refused per minute'),
    ),
  );
}

async function webhooks() {
  const range = query().get('range') ?? '24h';
  const w = await api.get('/admin/v1/observability/webhooks', { range });
  return h(
    'div',
    null,
    pageHeader('Observability', logsLink('webhooks', range), 'Delivery success, latency and the queue'),
    tabs('webhooks'),
    rangePicker('webhooks', range),
    h(
      'div',
      { class: 'stats' },
      stat('Waiting', String(w.queue.waiting)),
      stat('Retrying', String(w.queue.retrying), w.queue.retrying ? 'warn' : undefined),
      stat('Delayed', String(w.queue.delayed)),
      stat('Given up', String(w.queue.dead), w.queue.dead ? 'bad' : undefined),
      stat('Oldest pending', w.queue.oldest_pending ? when(w.queue.oldest_pending) : '—'),
    ),
    barChart(
      'Deliveries',
      w.series.map((/** @type {any} */ x) => ({ label: time(x.t, range), value: x.deliveries })),
      (n) => n.toLocaleString(),
    ),
    h('h2', null, 'Destinations'),
    w.destinations.length
      ? h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Webhook', 'Host', 'Deliveries', 'Success', 'Retried', 'p50', 'p95', 'Last success', 'Last error'].map(
                (x) => h('th', null, x),
              ),
            ),
          ),
          h(
            'tbody',
            null,
            w.destinations.map((/** @type {any} */ d) =>
              h(
                'tr',
                null,
                h('td', null, d.name),
                h('td', null, h('code', null, d.host ?? '')),
                h('td', null, d.deliveries),
                h(
                  'td',
                  null,
                  d.success_rate === null
                    ? '—'
                    : h(
                        'span',
                        { class: ['badge', d.success_rate < 0.9 ? 'bad' : d.success_rate < 0.99 ? 'warn' : 'good'] },
                        pct(d.success_rate),
                      ),
                ),
                h('td', null, d.retried),
                h('td', null, ms(d.p50_ms)),
                h('td', null, ms(d.p95_ms)),
                h('td', null, d.last_success_at ? when(d.last_success_at) : '—'),
                h('td', { class: 'truncate' }, d.last_error ?? ''),
              ),
            ),
          ),
        )
      : empty('No webhooks.'),
    w.error_codes.length
      ? [
          h('h2', null, 'Errors'),
          h(
            'p',
            null,
            w.error_codes.map((/** @type {any} */ c) =>
              h('span', { class: 'badge warn' }, `${c.code}: ${c.deliveries}`),
            ),
          ),
        ]
      : null,
  );
}

async function infrastructure() {
  const range = query().get('range') ?? '24h';
  const d = await api.get('/admin/v1/observability/infrastructure', { range });
  /** @type {Map<string, Record<string, number>>} */
  const latest = new Map();
  for (const p of d.latest) {
    const key = p.labels?.dir ? `${p.name}:${p.labels.dir}` : p.name;
    latest.set(p.node, { ...(latest.get(p.node) ?? {}), [key]: p.value });
  }
  const c = (/** @type {string} */ name, /** @type {string} */ title, /** @type {(n: number) => string} */ fmt) => {
    // Highest value across servers at each point (the busiest server).
    /** @type {Map<string, number>} */
    const by = new Map();
    for (const x of d.series[name] ?? []) by.set(x.t, Math.max(by.get(x.t) ?? -Infinity, x.value));
    return barChart(
      title,
      [...by].map(([t, v]) => ({ label: time(t, range), value: v })),
      fmt,
    );
  };
  return h(
    'div',
    null,
    pageHeader('Observability', null, 'Each server’s load, memory and disks'),
    tabs('infrastructure'),
    h(
      'table',
      { class: 'grid' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          [
            'Server',
            'Version',
            'Up since',
            'Last seen',
            'CPU',
            'Memory',
            'Event loop p99',
            'Disk free (files)',
            'Pool waiting',
          ].map((x) => h('th', null, x)),
        ),
      ),
      h(
        'tbody',
        null,
        d.nodes.map((/** @type {any} */ n) => {
          const m = latest.get(n.id) ?? {};
          return h(
            'tr',
            null,
            h(
              'td',
              null,
              h('span', { class: ['badge', n.alive ? 'good' : 'bad'] }, n.alive ? 'up' : 'down'),
              ' ',
              n.hostname,
            ),
            h('td', null, n.version),
            h('td', null, when(n.started_at)),
            h('td', null, when(n.last_seen)),
            h('td', null, m.process_cpu_percent === undefined ? '—' : `${Math.round(m.process_cpu_percent)}%`),
            h('td', null, m.process_memory_rss_bytes === undefined ? '—' : bytes(m.process_memory_rss_bytes)),
            h(
              'td',
              null,
              m.event_loop_delay_p99_ms === undefined ? '—' : `${Math.round(m.event_loop_delay_p99_ms)} ms`,
            ),
            h(
              'td',
              null,
              m['disk_free_percent:storage'] === undefined ? '—' : `${Math.round(m['disk_free_percent:storage'])}%`,
            ),
            h('td', null, m.db_pool_waiting === undefined ? '—' : String(m.db_pool_waiting)),
          );
        }),
      ),
    ),
    rangePicker('infrastructure', range),
    h(
      'div',
      { class: 'chart-grid' },
      c('process_cpu_percent', 'CPU (busiest server, %)', (n) => `${Math.round(n)}%`),
      c('process_memory_rss_bytes', 'Memory (largest server)', bytes),
      c('event_loop_delay_p99_ms', 'Event loop delay p99 (ms)', (n) => `${n} ms`),
    ),
  );
}

// ---------------------------------------------------------------------------- alerts

async function alerts() {
  const [rules, channels, incidents, kinds] = await Promise.all([
    api.get('/admin/v1/alerts/rules'),
    api.get('/admin/v1/alerts/channels'),
    api.get('/admin/v1/alerts/incidents'),
    api.get('/admin/v1/alerts/kinds'),
  ]);
  const channelNames = new Map(channels.map((/** @type {any} */ c) => [c.id, c.name]));
  const silences = await silencesPanel(rules);
  const ruleForm = async (/** @type {any} */ r) => {
    const kindOptions = Object.keys(kinds.rules);
    const v = await formDialog(
      r ? `Rule ${r.name}` : 'New alert rule',
      [
        { name: 'name', label: 'Name', required: true, value: r?.name ?? '', placeholder: 'API errors' },
        { name: 'kind', label: 'Measure', type: 'select', options: kindOptions, value: r?.kind ?? 'error_rate' },
        {
          name: 'threshold',
          label: 'Alert when it crosses (above, or below for free disk space)',
          type: 'number',
          required: true,
          value: r?.threshold ?? 5,
          step: 'any',
        },
        { name: 'window_min', label: 'Over the last … minutes', type: 'number', value: r?.window_min ?? 5 },
        {
          name: 'service',
          label: 'Only this service (error rate, latency, log count)',
          value: r?.params?.service ?? '',
        },
        {
          name: 'action',
          label: 'Audit log action (audit log entries: e.g. api_key.rotate, or member.* for a group)',
          value: r?.params?.action ?? '',
        },
        {
          name: 'severity',
          label: 'Severity',
          type: 'select',
          options: ['warning', 'critical', 'info'],
          value: r?.severity ?? 'warning',
        },
        {
          name: 'channels',
          label: `Send to (comma-separated channel names: ${channels.map((/** @type {any} */ c) => c.name).join(', ') || 'create one first'})`,
          value: (r?.channels ?? [])
            .map((/** @type {string} */ id) => channelNames.get(id))
            .filter(Boolean)
            .join(', '),
        },
        {
          name: 'public',
          label: 'Show on the public status page while it fires',
          type: 'checkbox',
          value: r?.public ?? false,
        },
        { name: 'runbook_url', label: 'Runbook link (copied onto its incidents)', value: r?.runbook_url ?? '' },
        { name: 'enabled', label: 'Enabled', type: 'checkbox', value: r?.enabled ?? true },
      ],
      r ? 'Save' : 'Create',
    );
    if (!v) return;
    const ids = v.channels
      .split(',')
      .map((/** @type {string} */ x) => x.trim())
      .filter(Boolean)
      .map((/** @type {string} */ name) => channels.find((/** @type {any} */ c) => c.name === name)?.id)
      .filter(Boolean);
    const body = {
      name: v.name,
      kind: v.kind,
      threshold: Number(v.threshold),
      window_min: Number(v.window_min) || 5,
      severity: v.severity,
      channels: ids,
      public: v.public,
      enabled: v.enabled,
      runbook_url: v.runbook_url.trim() || null,
      params:
        // SLO burn-rate rules are made from the SLOs tab and keep their SLO.
        v.kind === 'slo_burn_rate'
          ? { slo: r?.params?.slo ?? '' }
          : v.kind === 'audit_actions'
            ? v.action
              ? { action: v.action }
              : {}
            : v.service
              ? { service: v.service }
              : {},
    };
    try {
      if (r) await api.put(`/admin/v1/alerts/rules/${r.id}`, body);
      else await api.post('/admin/v1/alerts/rules', body);
      toast('Rule saved');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const channelForm = async () => {
    const v = await formDialog(
      'New alert channel',
      [
        { name: 'name', label: 'Name', required: true, placeholder: 'on-call' },
        { name: 'kind', label: 'Kind', type: 'select', options: kinds.channels, value: 'email' },
        { name: 'target', label: 'E-mail addresses, webhook URL, or PagerDuty integration key', required: true },
      ],
      'Create',
    );
    if (!v) return;
    try {
      const c = await api.post('/admin/v1/alerts/channels', v);
      if (c.signing_secret)
        await dialog('Webhook signing secret', () =>
          h(
            'div',
            { class: 'form' },
            h('p', null, 'Messages are signed with this secret (X-Bauta-Signature). It is shown once.'),
            h('pre', { class: 'secret' }, c.signing_secret),
          ),
        );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const open = incidents.filter((/** @type {any} */ i) => !i.resolved_at);
  return h(
    'div',
    null,
    pageHeader(
      'Observability',
      [
        h(
          'button',
          {
            class: 'secondary',
            onclick: async () => {
              try {
                const r = await api.post('/admin/v1/alerts/evaluate');
                toast(`${r.opened.length} opened, ${r.resolved.length} resolved`);
                refresh();
              } catch (e) {
                reportError(e);
              }
            },
          },
          icon('refresh'),
          'Check now',
        ),
        h('button', { class: 'secondary', onclick: channelForm }, 'New channel'),
        h('button', { onclick: () => ruleForm(null) }, icon('plus'), 'New rule'),
      ],
      'Rules are checked every minute; incidents are sent to their channels',
    ),
    tabs('alerts'),
    h('h2', null, `Firing (${open.length})`),
    open.length
      ? h(
          'ul',
          null,
          open.map((/** @type {any} */ i) =>
            h(
              'li',
              null,
              h('span', { class: ['badge', i.severity === 'critical' ? 'bad' : 'warn'] }, i.severity),
              ' ',
              h(
                'a',
                { href: '#', onclick: (/** @type {Event} */ e) => (e.preventDefault(), void incidentDialog(i.id)) },
                i.message,
              ),
              h(
                'small',
                { class: 'muted' },
                ` since ${when(i.started_at)}${i.acknowledged_at ? ` · acknowledged by ${i.acknowledged_by}` : ' · not acknowledged'}${i.assignee ? ` · ${i.assignee}` : ''}`,
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'Nothing is firing.'),
    h('h2', null, 'Rules'),
    rules.length
      ? h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Rule', 'Measure', 'Threshold', 'Now', 'Channels', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            rules.map((/** @type {any} */ r) =>
              h(
                'tr',
                null,
                h(
                  'td',
                  null,
                  r.incident
                    ? h('span', { class: 'badge bad' }, 'firing')
                    : r.enabled
                      ? h('span', { class: 'badge good' }, 'ok')
                      : h('span', { class: 'badge' }, 'off'),
                  ' ',
                  r.name,
                ),
                h(
                  'td',
                  null,
                  kinds.rules[r.kind]?.label ?? r.kind,
                  h('small', { class: 'muted' }, ` over ${r.window_min} min`),
                ),
                h('td', null, `${kinds.rules[r.kind]?.direction === 'below' ? '<' : '>'} ${r.threshold}`),
                h('td', null, r.last_value === null ? '—' : String(Math.round(r.last_value * 100) / 100)),
                h(
                  'td',
                  null,
                  r.channels
                    .map((/** @type {string} */ id) => channelNames.get(id))
                    .filter(Boolean)
                    .join(', ') || '—',
                ),
                h(
                  'td',
                  { class: 'row-actions' },
                  h('button', { class: 'ghost', onclick: () => ruleForm(r) }, icon('edit'), 'Edit'),
                  h(
                    'button',
                    {
                      class: 'ghost icon-only',
                      title: 'Delete',
                      'aria-label': `Delete rule ${r.name}`,
                      onclick: async () => {
                        if (!(await confirmDialog(`Delete rule "${r.name}"?`))) return;
                        try {
                          await api.del(`/admin/v1/alerts/rules/${r.id}`);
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
        )
      : empty('No rules. Start with server errors above 5%, free disk space below 10%, or failed sign-ins.'),
    h('h2', null, 'Channels'),
    channels.length
      ? h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Channel', 'Kind', 'Last sent', 'Last error', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            channels.map((/** @type {any} */ c) =>
              h(
                'tr',
                null,
                h('td', null, c.name),
                h('td', null, c.kind),
                h('td', null, c.last_sent_at ? when(c.last_sent_at) : 'never'),
                h('td', { class: 'truncate' }, c.last_error ?? ''),
                h(
                  'td',
                  { class: 'row-actions' },
                  h(
                    'button',
                    {
                      class: 'ghost',
                      onclick: async () => {
                        try {
                          await api.post(`/admin/v1/alerts/channels/${c.id}/test`);
                          toast('Test sent');
                          refresh();
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    'Send a test',
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost icon-only',
                      title: 'Delete',
                      'aria-label': `Delete channel ${c.name}`,
                      onclick: async () => {
                        if (!(await confirmDialog(`Delete channel "${c.name}"?`))) return;
                        try {
                          await api.del(`/admin/v1/alerts/channels/${c.id}`);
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
        )
      : empty('No channels. Alerts can go to e-mail, a signed webhook, Slack, Discord, Microsoft Teams or PagerDuty.'),
    silences,
    h('h2', null, 'History'),
    incidents.length
      ? h(
          'table',
          { class: 'grid compact' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Started', 'Resolved', 'Severity', 'What', 'Assignee'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            incidents.slice(0, 50).map((/** @type {any} */ i) =>
              h(
                'tr',
                null,
                h('td', null, when(i.started_at)),
                h('td', null, i.resolved_at ? when(i.resolved_at) : 'ongoing'),
                h('td', null, i.severity),
                h(
                  'td',
                  null,
                  h(
                    'a',
                    {
                      href: '#',
                      onclick: (/** @type {Event} */ e) => (e.preventDefault(), void incidentDialog(i.id)),
                    },
                    i.message,
                  ),
                  i.notes?.length ? h('small', { class: 'muted' }, ` · ${i.notes.length} notes`) : null,
                ),
                h('td', null, i.assignee ?? ''),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No incidents yet.'),
  );
}

// ---------------------------------------------------------------------------- drains

async function drains() {
  const list = await api.get('/admin/v1/log-drains');
  const create = async () => {
    const v = await formDialog(
      'New log drain',
      [
        { name: 'name', label: 'Name', required: true, placeholder: 'grafana' },
        {
          name: 'source',
          label: 'What it ships',
          type: 'select',
          options: ['The log (requests, functions, auth, …)', 'The audit log (who changed what)'],
          value: 'The log (requests, functions, auth, …)',
          hint: 'Shipping the audit log also needs the audit:read permission.',
        },
        {
          name: 'kind',
          label: 'Destination',
          type: 'select',
          options: ['http', 'datadog', 'loki', 'otlp', 's3'],
          value: 'http',
        },
        {
          name: 'url',
          label: 'URL (HTTP endpoint, Loki or OTLP base URL; S3 endpoint)',
          placeholder: 'https://logs.example.com/ingest',
        },
        { name: 'site', label: 'Datadog site', placeholder: 'datadoghq.com' },
        { name: 'bucket', label: 'S3 bucket' },
        { name: 'access_key_id', label: 'S3 access key id / Loki username' },
        { name: 'secret', label: 'Secret (token, API key, or S3 secret key)', type: 'password' },
        { name: 'services', label: 'Only these services, comma-separated (empty = all)', placeholder: 'api, auth' },
        {
          name: 'actions',
          label: 'Audit log: only actions starting with, comma-separated (empty = all)',
          placeholder: 'member., settings., access_token.',
        },
        {
          name: 'min_level',
          label: 'Minimum level',
          type: 'select',
          options: ['info', 'warn', 'error', 'debug'],
          value: 'info',
        },
      ],
      'Create',
    );
    if (!v) return;
    /** @type {Record<string, string>} */
    const config = {};
    if (v.kind === 's3') Object.assign(config, { endpoint: v.url, bucket: v.bucket, access_key_id: v.access_key_id });
    else if (v.kind === 'datadog') Object.assign(config, v.site ? { site: v.site } : {}, v.url ? { url: v.url } : {});
    else
      Object.assign(config, { url: v.url }, v.kind === 'loki' && v.access_key_id ? { username: v.access_key_id } : {});
    try {
      await api.post('/admin/v1/log-drains', {
        name: v.name,
        kind: v.kind,
        config,
        secret: v.secret || undefined,
        min_level: v.min_level,
        services: v.services.trim() ? v.services.split(',').map((/** @type {string} */ s) => s.trim()) : null,
        source: v.source.startsWith('The audit') ? 'audit' : 'logs',
        actions: v.actions.trim()
          ? v.actions
              .split(',')
              .map((/** @type {string} */ s) => s.trim())
              .filter(Boolean)
          : null,
      });
      toast('Drain created; it ships entries from now on');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      'Observability',
      h('button', { onclick: create }, icon('plus'), 'New drain'),
      'Ship the log or the audit log to Datadog, Grafana Loki, an OpenTelemetry collector, S3 or any HTTP endpoint',
    ),
    tabs('drains'),
    list.length
      ? h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Drain', 'Destination', 'Sends', 'Shipped', 'Behind', 'Last shipped', 'Last error', ''].map((x) =>
                h('th', null, x),
              ),
            ),
          ),
          h(
            'tbody',
            null,
            list.map((/** @type {any} */ d) =>
              h(
                'tr',
                null,
                h('td', null, d.enabled ? '' : h('span', { class: 'badge' }, 'off '), d.name),
                h(
                  'td',
                  null,
                  d.kind,
                  h('small', { class: 'muted' }, ` ${d.config.url ?? d.config.endpoint ?? d.config.site ?? ''}`),
                ),
                h(
                  'td',
                  null,
                  d.source === 'audit'
                    ? h(
                        'span',
                        null,
                        h('span', { class: 'badge' }, 'audit log'),
                        ` ${d.actions ? d.actions.join(', ') : 'every action'}`,
                      )
                    : `${d.services ? d.services.join(', ') : 'all services'}, ${d.min_level}+`,
                ),
                h('td', null, Number(d.shipped).toLocaleString()),
                h('td', null, d.behind ? h('span', { class: 'badge warn' }, String(d.behind)) : '0'),
                h('td', null, d.last_shipped_at ? when(d.last_shipped_at) : 'never'),
                h('td', { class: 'truncate' }, d.last_error ?? ''),
                h(
                  'td',
                  { class: 'row-actions' },
                  h(
                    'button',
                    {
                      class: 'ghost',
                      onclick: async () => {
                        try {
                          await api.post(`/admin/v1/log-drains/${d.id}/test`);
                          toast('Test entry sent');
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    'Send a test',
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost',
                      onclick: async () => {
                        try {
                          await api.put(`/admin/v1/log-drains/${d.id}`, { enabled: !d.enabled });
                          refresh();
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    d.enabled ? 'Pause' : 'Resume',
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost icon-only',
                      title: 'Delete',
                      'aria-label': `Delete drain ${d.name}`,
                      onclick: async () => {
                        if (!(await confirmDialog(`Delete drain "${d.name}"?`))) return;
                        try {
                          await api.del(`/admin/v1/log-drains/${d.id}`);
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
        )
      : empty(
          'No drains. Entries are kept here for LOG_RETENTION_DAYS (7 by default); a drain keeps them as long as you like elsewhere.',
        ),
  );
}

// ---------------------------------------------------------------------------- usage

/**
 * Usage (M4.1): its own page under Administration. The old address, #/observability/~usage, still
 * opens it, inside Observability. @param {boolean} [standalone]
 */
export async function usagePage(standalone = true) {
  return usage(standalone);
}

async function usage(standalone = false) {
  const month = query().get('month') ?? new Date().toISOString().slice(0, 7);
  const u = await api.get('/admin/v1/usage', { month });
  const bundle = async () => {
    try {
      const blob = await api.request('GET', '/admin/v1/support-bundle', { as: 'blob' });
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: `bauta-support-${new Date().toISOString().slice(0, 10)}.tar.gz` });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      reportError(e);
    }
  };
  const months = Array.from({ length: 12 }, (_, i) => {
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - i);
    return d.toISOString().slice(0, 7);
  });
  return h(
    'div',
    null,
    pageHeader(
      standalone ? 'Usage' : 'Observability',
      api.can('security:read')
        ? h('button', { class: 'secondary', onclick: bundle }, icon('download'), 'Support bundle')
        : null,
      'What the project used this month',
    ),
    standalone ? null : tabs('usage'),
    h(
      'div',
      { class: 'toolbar filters' },
      h(
        'select',
        {
          'aria-label': 'Month',
          onchange: (/** @type {any} */ e) =>
            (location.hash = standalone
              ? `#/usage?${new URLSearchParams({ month: e.target.value })}`
              : tabLink('usage', { month: e.target.value })),
        },
        months.map((m) => h('option', { value: m, selected: m === month }, m)),
      ),
    ),
    h(
      'div',
      { class: 'stats' },
      stat('Requests', u.requests.toLocaleString()),
      stat('Data out', bytes(u.egress_bytes)),
      stat('Data in', bytes(u.ingress_bytes)),
      stat('Monthly active users', u.monthly_active_users.toLocaleString()),
      stat('New users', u.new_users.toLocaleString()),
      stat('Database', bytes(u.database_bytes)),
      stat('Stored files', `${bytes(u.storage_bytes)} (${Number(u.storage_objects).toLocaleString()})`),
      stat('Function invocations', u.function_invocations.toLocaleString()),
      stat('Function time', `${u.function_seconds.toLocaleString()} s`),
      stat('Webhook deliveries', u.webhook_deliveries.toLocaleString()),
      stat('Peak realtime connections', String(u.realtime_peak_connections)),
    ),
    h(
      'p',
      { class: 'muted' },
      'To be told when usage passes a limit, create an alert rule on database size, stored files, monthly active users or data out.',
    ),
  );
}
