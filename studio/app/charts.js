// @ts-check
import { empty, h } from './dom.js';

/**
 * Charts for Studio (M4.3). Every chart has a y-axis with three to five labelled ticks and light
 * gridlines, a styled tooltip that opens on hover and on keyboard focus, and a table view of the
 * same numbers. Single series use the chart colour; several series use the first three slots of a
 * palette checked for colour-blind separation in both themes, with a legend and direct labels.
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
  const pad = { top: 8, right: 8, bottom: 22, left: 48 };
  const ticks = niceTicks(0, Math.max(1, ...points.map((p) => p.value)));
  const max = ticks[ticks.length - 1];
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
  yAxis(svg, ticks, (v) => pad.top + plotH - (v / max) * plotH, pad, W, shortNumber);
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
    bindTip(g, [p.label, format(p.value)]);
    g.append(hit, rect);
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
  const pad = { top: 12, right: 12, bottom: 22, left: 48 };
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
  const ticks = niceTicks(lo, Math.max(lo + 1, ...vs));
  const hi = ticks[ticks.length - 1];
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
  yAxis(/** @type {SVGSVGElement} */ (svg), ticks, y, pad, W, shortNumber);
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
    bindTip(end, [`Forecast for ${fmtT(proj.t)}`, format(proj.v)]);
    end.append(make('circle', { cx: x(proj.t), cy: y(proj.v), r: 5, class: 'forecast-end' }));
    svg.appendChild(end);
  }
  // Hover: a column per point, wider than the mark, with a dot and a tooltip.
  const slot = plotW / Math.max(points.length, 1);
  points.forEach((p) => {
    const g = make('g', { class: 'point', tabindex: 0 });
    bindTip(g, [fmtT(p.t), format(p.v)]);
    g.append(
      make('rect', { ...hitSpan(x(p.t), slot, pad.left, W - pad.right), y: pad.top, height: plotH, class: 'hit' }),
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

/**
 * Three to five round tick values covering lo..hi (steps of 1, 2 or 5 times a power of ten). The
 * last tick is at or above hi, so it can serve as the top of the scale.
 * @param {number} lo @param {number} hi @param {number} [count]
 * @returns {number[]}
 */
export function niceTicks(lo, hi, count = 4) {
  if (!(hi > lo)) hi = lo + 1;
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const start = Math.floor(lo / step) * step;
  const out = [];
  for (let v = start; v < hi + step * 0.999; v += step) out.push(Math.round(v / step) * step);
  // Floating-point safe: 0.30000000000000004 becomes 0.3.
  return out.map((v) => Number(v.toPrecision(12)));
}

const NS = 'http://www.w3.org/2000/svg';
/** @param {string} tag @param {Record<string, string | number>} a */
function svgEl(tag, a) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(a)) el.setAttribute(k, String(v));
  return el;
}

/** The one tooltip every chart shares: styled, and shown on keyboard focus as well as hover. */
function tipEl() {
  let tip = /** @type {HTMLElement | null} */ (document.querySelector('.chart-tip'));
  if (!tip) {
    tip = h('div', { class: 'chart-tip', role: 'tooltip', id: 'chart-tip', hidden: true });
    document.body.appendChild(tip);
    // A page replaced under the pointer never sends mouseleave: hide the tooltip on every move.
    const hide = () => {
      if (tip) tip.hidden = true;
    };
    window.addEventListener('hashchange', hide);
  }
  return tip;
}

/**
 * Show a tooltip for a mark on hover and on focus. The text is also the mark's accessible name.
 * @param {Element} mark @param {string | string[]} text one line, or several
 */
function bindTip(mark, text) {
  const lines = Array.isArray(text) ? text : [text];
  mark.setAttribute('aria-label', lines.join('; '));
  mark.setAttribute('role', 'img');
  const show = () => {
    const tip = tipEl();
    tip.replaceChildren(...lines.map((l, i) => h(i ? 'div' : 'strong', null, l)));
    tip.hidden = false;
    const r = mark.getBoundingClientRect();
    const w = tip.offsetWidth;
    const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
    const top = r.top - tip.offsetHeight - 8;
    tip.style.left = `${left + window.scrollX}px`;
    tip.style.top = `${(top < 8 ? r.bottom + 8 : top) + window.scrollY}px`;
  };
  const hide = () => {
    tipEl().hidden = true;
  };
  mark.addEventListener('pointerenter', show);
  mark.addEventListener('focus', show);
  mark.addEventListener('pointerleave', hide);
  mark.addEventListener('blur', hide);
}

/**
 * A y-axis: labelled ticks at the left and light gridlines across the plot.
 * @param {SVGSVGElement} svg @param {number[]} ticks @param {(v: number) => number} y
 * @param {{ left: number; right: number }} pad @param {number} W @param {(n: number) => string} format
 */
function yAxis(svg, ticks, y, pad, W, format) {
  for (const v of ticks) {
    svg.appendChild(svgEl('line', { x1: pad.left, x2: W - pad.right, y1: y(v), y2: y(v), class: 'gridline' }));
    const t = svgEl('text', { x: pad.left - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'tick' });
    t.textContent = format(v);
    svg.appendChild(t);
  }
}

/** A short label for an axis tick: 1.2k, 3.4M; units come from the format. */
function shortNumber(/** @type {number} */ v) {
  const a = Math.abs(v);
  if (a >= 1e9) return `${Number((v / 1e9).toPrecision(3))}G`;
  if (a >= 1e6) return `${Number((v / 1e6).toPrecision(3))}M`;
  if (a >= 1e4) return `${Number((v / 1e3).toPrecision(3))}k`;
  return Number(v.toPrecision(4)).toLocaleString();
}

/** A table view and its toggle, for every chart. @param {string[]} head @param {any[][]} rows */
function tableView(head, rows) {
  const table = h(
    'table',
    { class: 'grid compact', hidden: true },
    h(
      'thead',
      null,
      h(
        'tr',
        null,
        head.map((x) => h('th', null, x)),
      ),
    ),
    h(
      'tbody',
      null,
      rows.map((r) =>
        h(
          'tr',
          null,
          r.map((c) => h('td', null, c)),
        ),
      ),
    ),
  );
  const toggle = h(
    'button',
    {
      type: 'button',
      class: 'ghost small',
      'aria-expanded': 'false',
      onclick: () => {
        table.hidden = !table.hidden;
        toggle.textContent = table.hidden ? 'Show table' : 'Hide table';
        toggle.setAttribute('aria-expanded', String(!table.hidden));
      },
    },
    'Show table',
  );
  return { table, toggle };
}

/** A legend: a swatch and a name per series, in the series' fixed order. @param {{ name: string; cls: string }[]} keys */
function legend(keys) {
  return h(
    'ul',
    { class: 'chart-legend' },
    keys.map((k) => h('li', null, h('span', { class: ['swatch', k.cls], 'aria-hidden': 'true' }), k.name)),
  );
}

/**
 * Several lines over the same times (at most three: the palette's first three slots, which stay
 * apart for colour-blind readers), with a legend, a name at the end of each line, and one hover
 * column per time listing every series.
 * @param {string} title
 * @param {{ name: string; points: { t: number; v: number | null }[] }[]} series
 * @param {(n: number) => string} format
 */
export function multiLineChart(title, series, format) {
  const W = 640;
  const H = 180;
  const pad = { top: 12, right: 56, bottom: 22, left: 48 };
  const shown = series.slice(0, 3);
  const times = [...new Set(shown.flatMap((s) => s.points.map((p) => p.t)))].sort((a, b) => a - b);
  const values = shown.flatMap((s) => s.points.map((p) => p.v).filter((v) => v !== null));
  const keys = shown.map((s, i) => ({ name: s.name, cls: `s${i + 1}` }));
  const fmtT = (/** @type {number} */ t) =>
    new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const { table, toggle } = tableView(
    ['Time', ...shown.map((s) => s.name)],
    times.map((t) => [
      fmtT(t),
      ...shown.map((s) => {
        const p = s.points.find((x) => x.t === t);
        return p && p.v !== null ? format(p.v) : '—';
      }),
    ]),
  );
  const head = h('figcaption', { class: 'row-between' }, h('strong', null, title), toggle);
  if (!times.length || !values.length)
    return h('figure', { class: 'card chart-card' }, head, empty('No data yet.'), table);
  const ticks = niceTicks(0, Math.max(...values));
  const top = ticks[ticks.length - 1];
  const t0 = times[0];
  const t1 = Math.max(times[times.length - 1], t0 + 1);
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const x = (/** @type {number} */ t) => pad.left + ((t - t0) / (t1 - t0)) * plotW;
  const y = (/** @type {number} */ v) => pad.top + plotH - (v / top) * plotH;
  const svg = /** @type {SVGSVGElement} */ (
    // With a single time there is no line to draw, so its points stay visible.
    svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      class: times.length === 1 ? 'chart lines single' : 'chart lines',
      role: 'img',
    })
  );
  svg.setAttribute('aria-label', `${title}: ${shown.map((s) => s.name).join(', ')}; ${times.length} points`);
  yAxis(svg, ticks, y, pad, W, (v) => shortNumber(v));
  // Lines break where a series has no value rather than dropping to zero.
  shown.forEach((s, i) => {
    let d = '';
    let pen = false;
    for (const p of s.points) {
      if (p.v === null) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${x(p.t)},${y(p.v)}`;
      pen = true;
    }
    svg.appendChild(svgEl('path', { d, class: `line s${i + 1}` }));
  });
  // A name at the end of each line, nudged apart so they never overlap.
  const ends = shown
    .map((s, i) => {
      const last = [...s.points].reverse().find((p) => p.v !== null);
      return last ? { i, name: s.name, y: y(/** @type {number} */ (last.v)) } : null;
    })
    .filter((e) => e !== null)
    .sort((a, b) => a.y - b.y);
  for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 12) ends[k].y = ends[k - 1].y + 12;
  for (const e of ends) {
    const t = svgEl('text', { x: W - pad.right + 6, y: e.y + 4, class: 'end-label' });
    t.textContent = e.name;
    svg.appendChild(t);
  }
  // One hover column per time: a crosshair and every series' value.
  const slot = plotW / Math.max(times.length - 1, 1);
  for (const t of times) {
    const g = svgEl('g', { class: 'point', tabindex: 0 });
    g.appendChild(
      svgEl('rect', { ...hitSpan(x(t), slot, pad.left, W - pad.right), y: pad.top, height: plotH, class: 'hit' }),
    );
    g.appendChild(svgEl('line', { x1: x(t), x2: x(t), y1: pad.top, y2: pad.top + plotH, class: 'crosshair' }));
    shown.forEach((s, i) => {
      const p = s.points.find((q) => q.t === t);
      if (p && p.v !== null) g.appendChild(svgEl('circle', { cx: x(t), cy: y(p.v), r: 4, class: `dot s${i + 1}` }));
    });
    bindTip(g, [
      fmtT(t),
      ...shown.map((s) => {
        const p = s.points.find((q) => q.t === t);
        return `${s.name}: ${p && p.v !== null ? format(p.v) : '—'}`;
      }),
    ]);
    svg.appendChild(g);
  }
  for (const t of [t0, t1]) {
    const tick = svgEl('text', { x: x(t), y: H - 6, 'text-anchor': t === t0 ? 'start' : 'end', class: 'tick' });
    tick.textContent = new Date(t).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    svg.appendChild(tick);
  }
  return h('figure', { class: 'card chart-card' }, head, legend(keys), svg, table);
}

/**
 * Stacked bars, one stack per time, for parts of a whole such as requests by status class. Each
 * key names its part and its colour class; a 2px gap separates the segments.
 * @param {string} title
 * @param {{ label: string; parts: number[] }[]} points
 * @param {{ name: string; cls: string }[]} keys
 * @param {(n: number) => string} format
 * @param {string} [labelHeader]
 */
export function stackedBarChart(title, points, keys, format, labelHeader = 'Time') {
  const W = 640;
  const H = 170;
  const pad = { top: 10, right: 8, bottom: 22, left: 48 };
  const { table, toggle } = tableView(
    [labelHeader, ...keys.map((k) => k.name), 'Total'],
    points.map((p) => [p.label, ...p.parts.map((v) => format(v)), format(p.parts.reduce((a, b) => a + b, 0))]),
  );
  const head = h('figcaption', { class: 'row-between' }, h('strong', null, title), toggle);
  const totals = points.map((p) => p.parts.reduce((a, b) => a + b, 0));
  if (!points.length || !Math.max(0, ...totals))
    return h('figure', { class: 'card chart-card' }, head, empty('No data yet.'), table);
  const ticks = niceTicks(0, Math.max(...totals));
  const top = ticks[ticks.length - 1];
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const y = (/** @type {number} */ v) => pad.top + plotH - (v / top) * plotH;
  const svg = /** @type {SVGSVGElement} */ (
    svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart stacked', role: 'img' })
  );
  svg.setAttribute('aria-label', `${title}: ${keys.map((k) => k.name).join(', ')}; ${points.length} bars`);
  yAxis(svg, ticks, y, pad, W, (v) => shortNumber(v));
  const slot = plotW / points.length;
  const barW = Math.max(2, Math.min(28, slot - 2));
  points.forEach((p, i) => {
    const g = svgEl('g', { class: 'bar', tabindex: 0 });
    g.appendChild(svgEl('rect', { x: pad.left + i * slot, y: pad.top, width: slot, height: plotH, class: 'hit' }));
    const bx = pad.left + i * slot + (slot - barW) / 2;
    let acc = 0;
    p.parts.forEach((v, k) => {
      if (v <= 0) return;
      const y0 = y(acc);
      const y1 = y(acc + v);
      // A 2px surface gap above the segment below, when there is one.
      const gap = acc > 0 ? 2 : 0;
      acc += v;
      const hgt = Math.max(0.5, y0 - y1 - gap);
      g.appendChild(svgEl('rect', { x: bx, y: y1, width: barW, height: hgt, class: `seg ${keys[k].cls}` }));
    });
    bindTip(g, [p.label, ...keys.map((k, j) => `${k.name}: ${format(p.parts[j])}`)]);
    svg.appendChild(g);
    if (i === 0 || i === points.length - 1 || i === Math.floor(points.length / 2)) {
      const edge = i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';
      const tx = edge === 'start' ? pad.left : edge === 'end' ? W - pad.right : pad.left + i * slot + slot / 2;
      const t = svgEl('text', { x: tx, y: H - 6, 'text-anchor': edge, class: 'tick' });
      t.textContent = p.label;
      svg.appendChild(t);
    }
  });
  svg.appendChild(svgEl('line', { x1: pad.left, x2: W - pad.right, y1: y(0), y2: y(0), class: 'axis' }));
  return h('figure', { class: 'card chart-card' }, head, legend(keys), svg, table);
}

/**
 * A latency histogram: requests per latency bucket ("≤ 25 ms"), from the server's fixed buckets.
 * @param {string} title @param {{ label: string; value: number }[]} buckets
 */
export function histogram(title, buckets) {
  const fig = barChart(title, buckets, (n) => n.toLocaleString(), 'Latency');
  fig.classList.add('histogram');
  return fig;
}

/**
 * A hover column centred on a point, at least 4 wide, kept inside the plot: the first and last
 * points' columns would otherwise reach past the chart's edges (clipped, but still laid out).
 * @param {number} cx @param {number} slot @param {number} left @param {number} right
 */
function hitSpan(cx, slot, left, right) {
  const w = Math.max(slot, 4);
  const x0 = Math.max(left, cx - w / 2);
  return { x: x0, width: Math.max(1, Math.min(right, cx + w / 2) - x0) };
}
