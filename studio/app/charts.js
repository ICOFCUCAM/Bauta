// @ts-check
import { empty, h } from './dom.js';

/**
 * Charts for Studio. Single-series bars in the chart token colour (validated for contrast in
 * both themes), a tooltip on every bar, sparse axis labels, and a table view of the same numbers.
 */

/**
 * A single-series bar chart (one hue, no legend: the title names the measure), with a tooltip on
 * each bar and a table view of the same numbers.
 * @param {string} title
 * @param {{ label: string; value: number }[]} points
 * @param {(n: number) => string} format
 * @param {string} [labelHeader] the table's first column (default "Day")
 */
export function barChart(title, points, format, labelHeader = 'Day') {
  const W = 640;
  const H = 160;
  const pad = { top: 8, right: 8, bottom: 22, left: 8 };
  const max = Math.max(1, ...points.map((p) => p.value));
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'chart');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${title}: ${points.map((p) => `${p.label} ${format(p.value)}`).join(', ')}`);
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const slot = plotW / Math.max(points.length, 1);
  const barW = Math.max(2, Math.min(28, slot - 2));
  // Recessive baseline.
  const base = document.createElementNS(ns, 'line');
  Object.entries({ x1: pad.left, x2: W - pad.right, y1: pad.top + plotH, y2: pad.top + plotH, class: 'axis' }).forEach(
    ([k, v]) => base.setAttribute(k, String(v)),
  );
  svg.appendChild(base);
  points.forEach((p, i) => {
    const hgt = (p.value / max) * plotH;
    const x = pad.left + i * slot + (slot - barW) / 2;
    // Hit target: the whole column, bigger than the bar.
    const g = document.createElementNS(ns, 'g');
    g.setAttribute('class', 'bar');
    g.setAttribute('tabindex', '0');
    const hit = document.createElementNS(ns, 'rect');
    Object.entries({ x: pad.left + i * slot, y: pad.top, width: slot, height: plotH, class: 'hit' }).forEach(([k, v]) =>
      hit.setAttribute(k, String(v)),
    );
    const rect = document.createElementNS(ns, 'path');
    const r = Math.min(4, barW / 2, hgt);
    const top = pad.top + plotH - hgt;
    // Rounded data end, square at the baseline.
    rect.setAttribute(
      'd',
      hgt <= 0
        ? ''
        : `M${x},${pad.top + plotH}V${top + r}Q${x},${top} ${x + r},${top}H${x + barW - r}Q${x + barW},${top} ${x + barW},${top + r}V${pad.top + plotH}Z`,
    );
    const tip = document.createElementNS(ns, 'title');
    tip.textContent = `${p.label}: ${format(p.value)}`;
    g.append(tip, hit, rect);
    svg.appendChild(g);
    // Sparse axis labels: first, middle, last.
    if (i === 0 || i === points.length - 1 || i === Math.floor(points.length / 2)) {
      const t = document.createElementNS(ns, 'text');
      const edge = i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';
      const tx = edge === 'start' ? pad.left : edge === 'end' ? W - pad.right : pad.left + i * slot + slot / 2;
      Object.entries({ x: tx, y: H - 6, 'text-anchor': edge, class: 'tick' }).forEach(([k, v]) =>
        t.setAttribute(k, String(v)),
      );
      t.textContent = p.label;
      svg.appendChild(t);
    }
  });
  const table = h(
    'table',
    { class: 'grid compact', hidden: true },
    h('thead', null, h('tr', null, h('th', null, labelHeader), h('th', null, title))),
    h(
      'tbody',
      null,
      points.map((p) => h('tr', null, h('td', null, p.label), h('td', null, format(p.value)))),
    ),
  );
  const toggle = h(
    'button',
    {
      class: 'ghost small',
      onclick: () => {
        table.hidden = !table.hidden;
        toggle.textContent = table.hidden ? 'Show table' : 'Hide table';
      },
    },
    'Show table',
  );
  return h(
    'figure',
    { class: 'card chart-card' },
    h('figcaption', { class: 'row-between' }, h('strong', null, title), toggle),
    points.length ? svg : empty('No data yet.'),
    table,
  );
}

/**
 * A single-series line over time (2px, the chart colour), with an optional dashed projection
 * (a forecast: labelled as one) and a dashed limit line. Each point has a hover target with a
 * tooltip; a table view lists the same numbers.
 * @param {string} title
 * @param {{ t: number; v: number }[]} points  t in milliseconds
 * @param {(n: number) => string} format
 * @param {{ projection?: { days: number; perDay: number } | null; limit?: number | null; limitLabel?: string | null; caption?: string }} [opts]
 */
export function trendChart(title, points, format, opts = {}) {
  const W = 640;
  const H = 170;
  const pad = { top: 12, right: 12, bottom: 22, left: 12 };
  const ns = 'http://www.w3.org/2000/svg';
  const make = (/** @type {string} */ tag, /** @type {Record<string, string | number>} */ a) => {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(a)) el.setAttribute(k, String(v));
    return el;
  };
  const day = 86400_000;
  const last = points[points.length - 1];
  // The forecast stops where it reaches the limit: past it the line means nothing.
  let projDays = opts.projection?.days ?? 0;
  const lim = opts.limit ?? null;
  if (opts.projection && last && lim !== null && opts.projection.perDay) {
    const toLimit = (lim - last.v) / opts.projection.perDay;
    if (toLimit >= 0 && toLimit < projDays) projDays = toLimit;
  }
  const proj =
    opts.projection && last ? { t: last.t + projDays * day, v: last.v + opts.projection.perDay * projDays } : null;
  const ts = points.map((p) => p.t).concat(proj ? [proj.t] : []);
  const vs = points
    .map((p) => p.v)
    .concat(proj ? [proj.v] : [], opts.limit !== null && opts.limit !== undefined ? [opts.limit] : []);
  const t0 = Math.min(...ts);
  const t1 = Math.max(...ts, t0 + 1);
  const lo = Math.min(0, ...vs);
  const hi = Math.max(lo + 1, ...vs) * 1.05;
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const x = (/** @type {number} */ t) => pad.left + ((t - t0) / (t1 - t0)) * plotW;
  const y = (/** @type {number} */ v) => pad.top + plotH - ((v - lo) / (hi - lo)) * plotH;
  const svg = make('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart trend', role: 'img' });
  const fmtT = (/** @type {number} */ t) =>
    new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  svg.setAttribute(
    'aria-label',
    `${title}: ${points.length} points, latest ${last ? format(last.v) : 'none'}` +
      (proj ? `; forecast ${format(proj.v)} on ${new Date(proj.t).toLocaleDateString()}` : ''),
  );
  svg.appendChild(make('line', { x1: pad.left, x2: W - pad.right, y1: y(lo), y2: y(lo), class: 'axis' }));
  if (opts.limit !== null && opts.limit !== undefined) {
    svg.appendChild(
      make('line', { x1: pad.left, x2: W - pad.right, y1: y(opts.limit), y2: y(opts.limit), class: 'limit' }),
    );
    const lt = make('text', { x: pad.left, y: y(opts.limit) - 4, 'text-anchor': 'start', class: 'tick' });
    lt.textContent = opts.limitLabel ?? `Limit ${format(opts.limit)}`;
    svg.appendChild(lt);
  }
  if (points.length)
    svg.appendChild(
      make('path', { d: points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t)},${y(p.v)}`).join(''), class: 'line' }),
    );
  if (proj && last) {
    svg.appendChild(
      make('path', { d: `M${x(last.t)},${y(last.v)}L${x(proj.t)},${y(proj.v)}`, class: 'line projection' }),
    );
    // The forecast's end, as a hollow marker; its value is in the tooltip and the table.
    const end = make('g', { class: 'point', tabindex: 0 });
    const tip = document.createElementNS(ns, 'title');
    tip.textContent = `Forecast for ${fmtT(proj.t)}: ${format(proj.v)}`;
    end.append(tip, make('circle', { cx: x(proj.t), cy: y(proj.v), r: 5, class: 'forecast-end' }));
    svg.appendChild(end);
  }
  // Hover: a column per point, wider than the mark, with a dot and a tooltip.
  const slot = plotW / Math.max(points.length, 1);
  points.forEach((p) => {
    const g = make('g', { class: 'point', tabindex: 0 });
    const tip = document.createElementNS(ns, 'title');
    tip.textContent = `${fmtT(p.t)}: ${format(p.v)}`;
    g.append(
      tip,
      make('rect', { x: x(p.t) - slot / 2, y: pad.top, width: Math.max(slot, 4), height: plotH, class: 'hit' }),
      make('circle', { cx: x(p.t), cy: y(p.v), r: 4, class: 'dot' }),
    );
    svg.appendChild(g);
  });
  for (const t of [t0, t1]) {
    const tick = make('text', {
      x: t === t0 ? pad.left : W - pad.right,
      y: H - 6,
      'text-anchor': t === t0 ? 'start' : 'end',
      class: 'tick',
    });
    tick.textContent = new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    svg.appendChild(tick);
  }
  const table = h(
    'table',
    { class: 'grid compact', hidden: true },
    h('thead', null, h('tr', null, h('th', null, 'Time'), h('th', null, title))),
    h(
      'tbody',
      null,
      points.map((p) => h('tr', null, h('td', null, fmtT(p.t)), h('td', null, format(p.v)))),
      proj ? h('tr', null, h('td', null, `${fmtT(proj.t)} (forecast)`), h('td', null, format(proj.v))) : null,
    ),
  );
  const toggle = h(
    'button',
    {
      class: 'ghost small',
      onclick: () => {
        table.hidden = !table.hidden;
        toggle.textContent = table.hidden ? 'Show table' : 'Hide table';
      },
    },
    'Show table',
  );
  return h(
    'figure',
    { class: 'chart-card' },
    h('figcaption', { class: 'row-between' }, h('strong', null, opts.caption ?? title), toggle),
    points.length ? svg : empty('No data yet.'),
    table,
  );
}
