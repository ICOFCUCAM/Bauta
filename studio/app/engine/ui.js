// @ts-check
/**
 * Studio's component engine: Preact with Signals, written with htm tagged templates (no build
 * step). Pages built on it are mounted by the existing router, behind the same addresses.
 *
 *   import { html, mount, useSignal } from '../engine/ui.js';
 *   export async function examplePage() {
 *     return mount(html`<${Example} />`);
 *   }
 *
 * A mounted page is unmounted when the router replaces it (see `unmountDetached`), so its effects,
 * timers and subscriptions end with it.
 */
import { Component, Fragment, createContext, h as createElement, render } from '../vendor/preact.js';
import htm from '../vendor/htm.js';

export { Component, Fragment, createContext, render };
export {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from '../vendor/hooks.js';
export {
  batch,
  computed,
  effect,
  signal,
  untracked,
  useComputed,
  useSignal,
  useSignalEffect,
} from '../vendor/signals.js';

/** JSX-like templates: html`<div class="card">${child}</div>`. */
export const html = htm.bind(createElement);

/** @type {Set<HTMLElement>} */
const roots = new Set();

/**
 * Render a Preact tree into a new element, for the router to place on the page.
 * @param {import('../vendor/preact.js').ComponentChild} vnode
 * @param {string} [className]
 * @returns {HTMLElement}
 */
export function mount(vnode, className = 'engine-root') {
  const el = document.createElement('div');
  el.className = className;
  render(vnode, el);
  roots.add(el);
  return el;
}

/** Unmount the trees no longer in the document (the router calls this after each page change). */
export function unmountDetached() {
  for (const el of roots) {
    if (el.isConnected) continue;
    render(null, el);
    roots.delete(el);
  }
}

/** How many trees are mounted (for tests). */
export const mountedCount = () => roots.size;
