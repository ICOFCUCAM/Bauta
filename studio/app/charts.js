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
 */
export function barChart(title, points, format) {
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
      Object.entries({ x: pad.left + i * slot + slot / 2, y: H - 6, 'text-anchor': 'middle', class: 'tick' }).forEach(
        ([k, v]) => t.setAttribute(k, String(v)),
      );
      t.textContent = p.label;
      svg.appendChild(t);
    }
  });
  const table = h(
    'table',
    { class: 'grid compact', hidden: true },
    h('thead', null, h('tr', null, h('th', null, 'Day'), h('th', null, title))),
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
