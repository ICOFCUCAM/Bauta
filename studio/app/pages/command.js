// @ts-check
import { api } from '../api.js';
import { trendChart } from '../charts.js';
import { bytes, empty, h, pageHeader, when } from '../dom.js';
import { refresh } from '../main.js';

/**
 * The command centre (transformation plan, phase A): the topology map and capacity forecasts.
 * Every status comes from the server's measurements; a part without one says "Not measured".
 */

/** @type {Record<string, [string, string, string]>} status → [badge class, symbol, words] */
const STATUS = {
  ok: ['good', '✓', 'Healthy'],
  warn: ['warn', '!', 'Attention'],
  fail: ['bad', '✗', 'Failing'],
  idle: ['', '–', 'Idle'],
  off: ['', '○', 'Off'],
  unknown: ['', '?', 'Not measured'],
};

/** A status as a badge: symbol and words, never colour alone. @param {string} s */
export function statusBadge(s) {
  const [cls, sym, words] = STATUS[s] ?? STATUS.unknown;
  return h('span', { class: ['badge', cls] }, h('span', { 'aria-hidden': 'true' }, `${sym} `), words);
}

/** @param {number | string | null} v @param {string} [unit] */
export function fmtMetric(v, unit) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return v;
  if (unit === 'bytes') return bytes(v);
  if (unit === 'percent') return `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;
  if (unit === 'ms') return `${Math.round(v)} ms`;
  if (unit === 'per_min') return `${v < 10 ? v.toFixed(1) : Math.round(v)}/min`;
  if (unit === 's') return `${v < 10 ? v.toFixed(1) : Math.round(v)} s`;
  return Number.isInteger(v) ? v.toLocaleString() : v.toFixed(1);
}

/** @param {any} n a topology node */
export function nodeCard(n) {
  return h(
    'a',
    { class: ['topo-node', `is-${n.status}`], href: n.link ?? '#/topology', 'data-node': n.id },
    h('div', { class: 'row-between' }, h('strong', null, n.label), statusBadge(n.status)),
    h('p', { class: 'muted fine' }, n.detail),
    n.metrics.length
      ? h(
          'dl',
          { class: 'topo-metrics' },
          n.metrics.map((/** @type {any} */ m) => [h('dt', null, m.label), h('dd', null, fmtMetric(m.value, m.unit))]),
        )
      : null,
  );
}

const COLUMNS = [
  [0, 'Entry'],
  [1, 'Services'],
  [2, 'Data'],
  [3, 'Recovery'],
];

export async function topologyPage() {
  const t = await api.get('/admin/v1/topology');
  const byLayer = (/** @type {any} */ l) => t.nodes.filter((/** @type {any} */ n) => n.layer === l);
  const map = h(
    'div',
    { class: 'topo-map' },
    COLUMNS.map(([l, label]) =>
      h('section', { class: 'topo-col', 'aria-label': String(label) }, h('h3', null, label), byLayer(l).map(nodeCard)),
    ),
  );
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'topo-links');
  svg.setAttribute('aria-hidden', 'true');
  map.prepend(svg);
  const draw = () => drawLinks(map, svg, t.edges);
  window.requestAnimationFrame(draw);
  new window.ResizeObserver(draw).observe(map);

  const security = byLayer('security');
  const servers = byLayer('servers');
  return h(
    'div',
    null,
    pageHeader(
      'Infrastructure topology',
      h('button', { class: 'secondary', onclick: () => void refresh() }, 'Refresh'),
      `What this installation is made of and how each part is doing. Traffic covers the last ${t.window_minutes} minutes; measured ${when(t.generated_at)}.`,
    ),
    h(
      'section',
      { class: 'stats compact topo-summary' },
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'stat-value' }, statusBadge(t.status)),
        h('div', { class: 'stat-label' }, 'Overall'),
      ),
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'stat-value' }, String(t.summary.ok)),
        h('div', { class: 'stat-label' }, 'Healthy'),
      ),
      h(
        'div',
        { class: ['stat', t.summary.warn ? 'warn' : ''] },
        h('div', { class: 'stat-value' }, String(t.summary.warn)),
        h('div', { class: 'stat-label' }, 'Need attention'),
      ),
      h(
        'div',
        { class: ['stat', t.summary.fail ? 'bad' : ''] },
        h('div', { class: 'stat-value' }, String(t.summary.fail)),
        h('div', { class: 'stat-label' }, 'Failing'),
      ),
    ),
    map,
    h(
      'section',
      { class: 'grid-2' },
      h('div', null, h('h2', null, 'Security'), h('div', { class: 'topo-row' }, security.map(nodeCard))),
      h(
        'div',
        null,
        h('h2', null, `Servers (${servers.length})`),
        servers.length
          ? h('div', { class: 'topo-row' }, servers.map(nodeCard))
          : empty('No server has reported in the last hour.'),
      ),
    ),
    h(
      'p',
      { class: 'fine muted' },
      'Requests: per minute, averaged over the window. Server errors: share of 5xx responses (over 1% needs attention, over 5% is failing). ',
      'A part Bauta cannot measure (for example the free space of an S3 bucket) is shown as Not measured.',
    ),
  );
}

/**
 * Lines between the cards, behind them. Drawn from the cards' real positions, so they follow the
 * layout; hidden on narrow screens where the columns stack.
 * @param {HTMLElement} map @param {SVGSVGElement} svg @param {any[]} edges
 */
function drawLinks(map, svg, edges) {
  const box = map.getBoundingClientRect();
  svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
  svg.replaceChildren();
  /** @param {string} id */
  const at = (id) => /** @type {HTMLElement | null} */ (map.querySelector(`[data-node="${window.CSS.escape(id)}"]`));
  for (const e of edges) {
    const a = at(e.from);
    const b = at(e.to);
    if (!a || !b) continue;
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    const sameCol = Math.abs(ra.left - rb.left) < 8;
    const x1 = (sameCol ? ra.left + ra.width / 2 : ra.right) - box.left;
    const y1 = (sameCol ? ra.bottom : ra.top + ra.height / 2) - box.top;
    const x2 = (sameCol ? rb.left + rb.width / 2 : rb.left) - box.left;
    const y2 = (sameCol ? rb.top : rb.top + rb.height / 2) - box.top;
    const mid = (x1 + x2) / 2;
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', sameCol ? `M${x1},${y1}L${x2},${y2}` : `M${x1},${y1}C${mid},${y1} ${mid},${y2} ${x2},${y2}`);
    p.setAttribute('class', e.per_min ? 'busy' : '');
    svg.appendChild(p);
  }
}

/** @param {string} unit */
const formatter = (unit) => (/** @type {number} */ v) =>
  unit === 'bytes' ? bytes(Math.max(0, v)) : Math.round(v).toLocaleString();

/** @param {any} it a forecast */
export function forecastLine(it) {
  if (it.per_day === null) return it.reason;
  const f = formatter(it.unit);
  const rate = `${it.per_day >= 0 ? '+' : '−'}${f(Math.abs(it.per_day))} a day`;
  if (it.limit !== null && it.days_left !== null)
    return it.days_left < 1
      ? `${rate}: at the limit within a day`
      : `${rate}: reaches ${it.limit_label} in about ${Math.round(it.days_left)} days`;
  if (it.limit !== null) return `${rate}: ${it.reason ?? 'not heading for the limit'}`;
  return `${rate}: about ${f(it.projected_30d)} in 30 days`;
}

export async function capacityPage() {
  const c = await api.get('/admin/v1/capacity');
  const order = { fail: 0, warn: 1, ok: 2, unknown: 3 };
  const items = [...c.items].sort(
    (a, b) =>
      (order[/** @type {keyof typeof order} */ (a.status)] ?? 4) -
      (order[/** @type {keyof typeof order} */ (b.status)] ?? 4),
  );
  return h(
    'div',
    null,
    pageHeader('Capacity', null, 'Where each resource is heading, from the metrics Bauta samples every minute.'),
    h('p', { class: 'muted' }, c.method),
    items.length
      ? h(
          'div',
          { class: 'capacity-list' },
          items.map((it) =>
            h(
              'section',
              { class: 'card' },
              h('div', { class: 'row-between' }, h('h2', null, it.title), statusBadge(it.status)),
              h(
                'p',
                null,
                h('strong', null, it.current === null ? '—' : formatter(it.unit)(it.current)),
                ' now · ',
                forecastLine(it),
                h('span', { class: 'muted' }, ` · ${it.history_hours} hours of history`),
              ),
              trendChart(it.title, it.series, formatter(it.unit), {
                projection: it.per_day === null ? null : { days: 30, perDay: it.per_day },
                limit: it.limit,
                limitLabel: it.limit_label,
                caption: it.per_day === null ? 'History' : 'History and 30-day forecast (dashed)',
              }),
            ),
          ),
        )
      : empty('No metrics yet. Bauta samples every minute; forecasts appear after a day of history.'),
  );
}
