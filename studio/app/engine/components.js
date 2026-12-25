// @ts-check
/**
 * Building blocks for engine pages: data from the shared cache, a virtualised list, and an error
 * boundary so one failed widget shows a retry instead of breaking the page.
 */
import { Component, html, useEffect, useMemo, useRef, useState } from './ui.js';
import { entryFor, fetchEntry, retain } from './query.js';
import { ICONS } from '../dom.js';

/**
 * Data from the shared cache for this key. Shows cached data at once, fetches when missing or
 * stale, and re-renders when the data changes (from here or from any other user of the key).
 * @template T
 * @param {string} key @param {() => Promise<T>} fetcher @param {import('./query.js').QueryOptions} [opts]
 */
export function useQuery(key, fetcher, opts) {
  const entry = useMemo(() => entryFor(key, fetcher, opts), [key]);
  entry.fetcher = fetcher;
  useEffect(() => {
    const release = retain(entry);
    void fetchEntry(entry).catch(() => {});
    return release;
  }, [entry]);
  return {
    data: entry.data.value,
    error: entry.error.value,
    loading: entry.loading.value,
    fetching: entry.fetching.value,
    refetch: () => fetchEntry(entry, { force: true }).catch(() => undefined),
  };
}

/**
 * The window of rows to draw: those visible plus `overscan` on each side.
 * @param {{ count: number, rowHeight: number, scrollTop: number, viewport: number, overscan?: number }} a
 */
export function visibleRange({ count, rowHeight, scrollTop, viewport, overscan = 8 }) {
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const last = Math.min(count, Math.ceil((scrollTop + viewport) / rowHeight) + overscan);
  return { first, last };
}

/**
 * A list that draws only the rows in view, so a list of a million rows scrolls as fast as ten.
 * Rows have a fixed height. The list scrolls inside its own box (`height`, default 60vh).
 * @template T
 * @param {{
 *   items: T[], rowHeight: number, height?: string, overscan?: number, label?: string,
 *   row: (item: T, index: number) => import('../vendor/preact.js').ComponentChild,
 *   onEnd?: () => void,
 * }} props
 */
export function VirtualList({ items, rowHeight, height = '60vh', overscan = 8, label, row, onEnd }) {
  const box = useRef(/** @type {HTMLDivElement | null} */ (null));
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(600);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    setViewport(el.clientHeight);
    const ro = new window.ResizeObserver(() => setViewport(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const { first, last } = visibleRange({ count: items.length, rowHeight, scrollTop, viewport, overscan });
  useEffect(() => {
    if (onEnd && last >= items.length && items.length) onEnd();
  }, [last, items.length]);
  /** @param {Event} e */
  const onScroll = (e) => setScrollTop(/** @type {HTMLDivElement} */ (e.currentTarget).scrollTop);
  return html`<div
    ref=${box}
    class="vlist"
    style=${{ height }}
    onScroll=${onScroll}
    role="list"
    aria-label=${label}
    tabindex="0"
  >
    <div class="vlist-space" style=${{ height: `${items.length * rowHeight}px` }}>
      ${items
        .slice(first, last)
        .map(
          (item, i) =>
            html`<div
              class="vlist-row"
              role="listitem"
              aria-setsize=${items.length}
              aria-posinset=${first + i + 1}
              style=${{ transform: `translateY(${(first + i) * rowHeight}px)`, height: `${rowHeight}px` }}
            >
              ${row(item, first + i)}
            </div>`,
        )}
    </div>
  </div>`;
}

/**
 * Catches an error while drawing its children and shows it with a retry button.
 * @extends {Component<{ title?: string, children?: any }, { error: Error | null }>}
 */
export class ErrorBoundary extends Component {
  constructor() {
    super();
    this.state = { error: null };
  }
  /** @param {Error} error */
  static getDerivedStateFromError(error) {
    return { error };
  }
  render() {
    const error = /** @type {Error | null} */ (this.state.error);
    if (!error) return this.props.children;
    return html`<div class="card error-card" role="alert">
      <h2>${this.props.title ?? 'This part of the page failed'}</h2>
      <p>${error.message}</p>
      <button type="button" class="secondary" onClick=${() => this.setState({ error: null })}>Retry</button>
    </div>`;
  }
}

/**
 * One of Studio's icons (the same set as dom.js `icon`).
 * @param {{ name: keyof typeof ICONS }} props
 */
export function Icon({ name }) {
  return html`<svg viewBox="0 0 24 24" class="icon" aria-hidden="true"><path d=${ICONS[name]} /></svg>`;
}

/**
 * The page title row (the same markup as dom.js `pageHeader`).
 * @param {{ title: string, subtitle?: string, children?: any }} props
 */
export function PageHeader({ title, subtitle, children }) {
  return html`<header class="page-header">
    <div>
      <h1>${title}</h1>
      ${subtitle ? html`<p class="muted">${subtitle}</p>` : null}
    </div>
    <div class="actions">${children}</div>
  </header>`;
}

/** @param {{ children?: any }} props */
export const Empty = ({ children }) => html`<div class="empty">${children}</div>`;
