// @ts-check
import { api } from '../api.js';
import { trendChart } from '../charts.js';
import { bytes, empty, h, icon, pageHeader, when } from '../dom.js';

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

/** The map's columns, left to right: who calls, the entry, services, data, recovery. */
const COLUMNS = [
  ['clients', 'Clients'],
  [0, 'Entry'],
  [1, 'Services'],
  [2, 'Data'],
  [3, 'Recovery'],
];
/** Parts that sit beside the map, each in its own row. */
const ROWS = [
  ['jobs', 'Background jobs'],
  ['external', 'External services'],
  ['security', 'Security'],
  ['servers', 'Servers'],
];
const LAYERS = [...COLUMNS, ...ROWS];
/** Services whose 24-hour traffic the observability API can chart. */
const TRAFFIC = ['api', 'auth', 'storage', 'realtime', 'functions', 'admin', 'webhooks', 'system'];
/** Sampled metrics behind the trend of a data part. @type {Record<string, [string, string, string]>} */
const METRIC = {
  database: ['db_connections_total', 'Database connections', 'max'],
  pooler: ['pooler_clients', 'Pooler clients', 'max'],
  objects: ['storage_bytes', 'Bytes stored', 'max'],
};

/**
 * A node's last 24 hours, from what is recorded for it: traffic for the gateway and the services,
 * a sampled metric for the data parts. Parts with neither say so.
 * @param {any} n
 */
async function nodeTrend(n) {
  const at = (/** @type {any} */ x) => new Date(x.t).getTime();
  try {
    if (n.id === 'gateway' || TRAFFIC.includes(n.id)) {
      const d = await api.get(
        n.id === 'gateway' ? '/admin/v1/observability/overview' : `/admin/v1/observability/services/${n.id}`,
        { range: '24h' },
      );
      return trendChart(
        'Requests',
        d.series.map((/** @type {any} */ x) => ({ t: at(x), v: x.requests })),
        (v) => Math.round(v).toLocaleString(),
        { caption: 'Requests, last 24 hours' },
      );
    }
    const m = METRIC[n.id];
    if (m) {
      const d = await api.get('/admin/v1/observability/metrics', { name: m[0], range: '24h', agg: m[2] });
      if (d.points.length)
        return trendChart(
          m[1],
          d.points.map((/** @type {any} */ x) => ({ t: at(x), v: x.value })),
          m[0].endsWith('bytes') ? (v) => bytes(Math.max(0, v)) : (v) => Math.round(v).toLocaleString(),
          { caption: `${m[1]}, last 24 hours` },
        );
    }
  } catch {
    // A trend the key may not read is left out, like any other.
  }
  return h('p', { class: 'muted' }, 'No 24-hour history is recorded for this part.');
}

/**
 * The inspector: every metric of a part, its 24-hour trend, what it connects to, and a link to it.
 * @param {any} n @param {any} t the topology
 */
function inspect(n, t) {
  const dlg = /** @type {HTMLDialogElement} */ (
    h('dialog', { class: 'drawer topo-inspector', 'aria-label': `${n.label}: details` })
  );
  const back = /** @type {HTMLElement | null} */ (document.activeElement);
  const close = () => {
    dlg.close();
    dlg.remove();
    back?.focus();
  };
  dlg.addEventListener('close', () => dlg.remove());
  const label = (/** @type {string} */ id) => t.nodes.find((/** @type {any} */ x) => x.id === id)?.label ?? id;
  const links = t.edges.filter((/** @type {any} */ e) => e.from === n.id || e.to === n.id);
  const trend = h('div', { class: 'topo-trend' }, h('p', { class: 'muted' }, 'Loading the last 24 hours…'));
  void nodeTrend(n).then((el) => trend.replaceChildren(el));
  dlg.append(
    h(
      'header',
      null,
      h('div', null, h('h2', null, n.label), h('p', { class: 'fine', style: { margin: '2px 0 0' } }, n.detail)),
      h('button', { class: 'ghost icon-only', 'aria-label': 'Close', onclick: close }, icon('x')),
    ),
    h(
      'div',
      { class: 'drawer-body' },
      h('div', null, statusBadge(n.status)),
      n.metrics.length
        ? h(
            'dl',
            { class: 'kv' },
            n.metrics.map((/** @type {any} */ m) => [
              h('dt', null, m.label),
              h('dd', null, fmtMetric(m.value, m.unit)),
            ]),
          )
        : h('p', { class: 'muted' }, 'BautaBase records no figures for this part.'),
      trend,
      links.length
        ? h(
            'div',
            null,
            h('h3', null, 'Connections'),
            h(
              'ul',
              { class: 'plain' },
              links.map((/** @type {any} */ e) =>
                h(
                  'li',
                  null,
                  e.from === n.id ? `To ${label(e.to)}` : `From ${label(e.from)}`,
                  e.per_min !== undefined
                    ? h('span', { class: 'muted' }, ` · ${fmtMetric(e.per_min, 'per_min')}`)
                    : null,
                ),
              ),
            ),
          )
        : null,
    ),
    h(
      'footer',
      { class: 'drawer-foot' },
      n.link ? h('a', { class: 'button', href: n.link, onclick: close }, `Open ${n.label}`) : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'secondary', onclick: close }, 'Close'),
    ),
  );
  document.body.appendChild(dlg);
  dlg.showModal();
}

/**
 * Arrow keys move between the parts: up and down within a column or row, left and right to the
 * nearest part in the next one.
 * @param {HTMLElement} root @param {KeyboardEvent} ev
 */
function moveFocus(root, ev) {
  const cur = /** @type {HTMLElement | null} */ (
    ev.target instanceof HTMLElement ? ev.target.closest('.topo-node') : null
  );
  if (!cur || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
  const groups = [...root.querySelectorAll('[data-layer]:not([hidden])')]
    .map((g) => /** @type {HTMLElement[]} */ ([...g.querySelectorAll('.topo-node')]))
    .filter((g) => g.length);
  const gi = groups.findIndex((g) => g.includes(cur));
  if (gi < 0) return;
  const ni = groups[gi].indexOf(cur);
  let next;
  if (ev.key === 'ArrowDown') next = groups[gi][ni + 1];
  else if (ev.key === 'ArrowUp') next = groups[gi][ni - 1];
  else {
    const g = groups[gi + (ev.key === 'ArrowRight' ? 1 : -1)];
    next = g?.[Math.min(ni, g.length - 1)];
  }
  if (next) {
    ev.preventDefault();
    next.focus();
  }
}

export async function topologyPage() {
  let t = await api.get('/admin/v1/topology');
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  let layer = params.get('layer') ?? 'all';
  const root = h('div', null);
  /** @type {number | undefined} */
  let timer;

  const render = () => {
    const focused = /** @type {HTMLElement | null} */ (document.activeElement)?.dataset?.node;
    const byLayer = (/** @type {any} */ l) => t.nodes.filter((/** @type {any} */ n) => n.layer === l);
    const show = (/** @type {any} */ l) => layer === 'all' || layer === String(l);
    /** @param {any} n */
    const card = (n) => {
      const c = nodeCard(n);
      c.addEventListener('click', (ev) => {
        ev.preventDefault();
        inspect(n, t);
      });
      c.setAttribute('aria-haspopup', 'dialog');
      return c;
    };
    const cols = COLUMNS.filter(([l]) => byLayer(l).length);
    const map = h(
      'div',
      { class: 'topo-map', 'data-cols': String(cols.length) },
      cols.map(([l, label]) =>
        h(
          'section',
          { class: 'topo-col', 'aria-label': String(label), 'data-layer': String(l), hidden: !show(l) },
          h('h3', null, label),
          byLayer(l).map(card),
        ),
      ),
    );
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'topo-links');
    svg.setAttribute('aria-hidden', 'true');
    map.prepend(svg);
    const draw = () => drawLinks(map, svg, t.edges);
    window.requestAnimationFrame(draw);
    new window.ResizeObserver(draw).observe(map);

    const filter = h(
      'select',
      {
        'aria-label': 'Show layer',
        onchange: (/** @type {Event} */ ev) => {
          layer = /** @type {HTMLSelectElement} */ (ev.target).value;
          window.history.replaceState(null, '', layer === 'all' ? '#/topology' : `#/topology?layer=${layer}`);
          render();
        },
      },
      h('option', { value: 'all' }, 'All layers'),
      LAYERS.filter(([l]) => byLayer(l).length).map(([l, label]) =>
        h('option', { value: String(l), selected: layer === String(l) }, label),
      ),
    );
    const content = h(
      'div',
      { onkeydown: (/** @type {KeyboardEvent} */ ev) => moveFocus(content, ev) },
      pageHeader(
        'Infrastructure topology',
        h(
          'div',
          { class: 'row' },
          filter,
          h('button', { class: 'secondary', onclick: () => void reload() }, icon('refresh'), 'Refresh'),
        ),
        `What this installation is made of and how each part is doing. Traffic covers the last ${t.window_minutes} minutes; measured ${when(t.generated_at)}, refreshed every 30 seconds. Select a part for its details; arrow keys move between parts.`,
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
      cols.some(([l]) => show(l)) ? map : null,
      ROWS.map(([l, label]) => {
        const ns = byLayer(l);
        if (l !== 'servers' && !ns.length) return null;
        return h(
          'section',
          { 'data-layer': String(l), hidden: !show(l), class: 'topo-section' },
          h('h2', null, l === 'servers' ? `${label} (${ns.length})` : label),
          ns.length ? h('div', { class: 'topo-row' }, ns.map(card)) : empty('No server has reported in the last hour.'),
        );
      }),
      h(
        'p',
        { class: 'fine muted' },
        'Requests: per minute, averaged over the window; a busy link is labelled with its rate. Server errors: share of 5xx responses (over 1% needs attention, over 5% is failing). ',
        'A part BautaBase cannot measure (for example the free space of an S3 bucket, or whether an SMTP server accepts mail) is shown as Not measured.',
      ),
    );
    root.replaceChildren(content);
    if (focused)
      /** @type {HTMLElement | null} */ (root.querySelector(`[data-node="${window.CSS.escape(focused)}"]`))?.focus();
  };

  const reload = async () => {
    try {
      t = await api.get('/admin/v1/topology');
      render();
    } catch {
      // Keep the last map; the connection indicator in the header shows the outage.
    }
  };
  // Every 30 seconds while the page is open and visible; stops once the page is left.
  timer = window.setInterval(() => {
    if (!root.isConnected) return window.clearInterval(timer);
    if (!document.hidden && !document.querySelector('dialog[open]')) void reload();
  }, 30_000);
  render();
  return root;
}

/**
 * Lines between the cards, behind them. Drawn from the cards' real positions, so they follow the
 * layout; hidden on narrow screens where the columns stack. A busy link carries its rate.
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
    if (!a || !b || a.closest('[hidden]') || b.closest('[hidden]')) continue;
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
    if (e.per_min) {
      const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t.setAttribute('x', String(mid));
      t.setAttribute('y', String((y1 + y2) / 2 - 4));
      t.setAttribute('text-anchor', 'middle');
      t.setAttribute('class', 'rate');
      t.textContent = fmtMetric(e.per_min, 'per_min');
      svg.appendChild(t);
    }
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
    pageHeader('Capacity', null, 'Where each resource is heading, from the metrics BautaBase samples every minute.'),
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
      : empty('No metrics yet. BautaBase samples every minute; forecasts appear after a day of history.'),
  );
}
