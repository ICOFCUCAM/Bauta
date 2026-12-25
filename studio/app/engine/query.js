// @ts-check
/**
 * One data cache for Studio's admin API calls.
 *
 * - Requests for the same key share one fetch (no duplicate calls when two widgets ask at once).
 * - Data is shown at once from the cache and refreshed in the background once it is stale.
 * - Data in use is refreshed when the tab is focused again or the network comes back.
 * - Edits can update the screen first and roll back if the server refuses (`mutate`).
 * - Keys no page uses any more are dropped after a while; everything is dropped at sign-out.
 *
 * State lives in signals, so components that read `entry.data.value` re-render when it changes.
 */
import { batch, signal } from '../vendor/signals-core.js';

/**
 * @template T
 * @typedef {object} Entry
 * @property {string} key
 * @property {import('../vendor/signals-core.js').Signal<T | undefined>} data
 * @property {import('../vendor/signals-core.js').Signal<Error | null>} error
 * @property {import('../vendor/signals-core.js').Signal<boolean>} loading true while there is no data yet and a fetch runs
 * @property {import('../vendor/signals-core.js').Signal<boolean>} fetching true while any fetch runs
 * @property {() => Promise<T>} fetcher
 * @property {number} updatedAt 0 = stale
 * @property {number} staleMs
 * @property {Promise<T> | null} inflight
 * @property {number} seq the latest fetch's number: an older fetch that ends later is ignored
 * @property {number} users
 * @property {ReturnType<typeof setTimeout> | null} gc
 */

/** @typedef {{ staleMs?: number }} QueryOptions */

const DEFAULT_STALE_MS = 15_000;
/** How long a key nobody uses stays cached (going back to a page shows it at once). */
export const GC_MS = 5 * 60_000;

/** @type {Map<string, Entry<any>>} */
const entries = new Map();
let clock = () => Date.now();

/** For tests: replace the clock. @param {() => number} fn */
export function setClock(fn) {
  clock = fn;
}

/**
 * The cache entry for a key, created on first use. The fetcher is updated to the latest one given.
 * @template T
 * @param {string} key @param {() => Promise<T>} fetcher @param {QueryOptions} [opts]
 * @returns {Entry<T>}
 */
export function entryFor(key, fetcher, opts = {}) {
  let e = entries.get(key);
  if (!e) {
    e = {
      key,
      data: signal(undefined),
      error: signal(null),
      loading: signal(false),
      fetching: signal(false),
      fetcher,
      updatedAt: 0,
      staleMs: opts.staleMs ?? DEFAULT_STALE_MS,
      inflight: null,
      seq: 0,
      users: 0,
      gc: null,
    };
    entries.set(key, e);
  } else {
    e.fetcher = fetcher;
    if (opts.staleMs !== undefined) e.staleMs = opts.staleMs;
  }
  return e;
}

/** @param {Entry<any>} e */
export const isStale = (e) => !e.updatedAt || clock() - e.updatedAt >= e.staleMs;

/**
 * Fetch an entry's data: joins a fetch already running, and returns cached data that is still
 * fresh unless `force` is set. A failed fetch keeps the data already shown and sets `error`.
 * @template T
 * @param {Entry<T>} e @param {{ force?: boolean }} [opts]
 * @returns {Promise<T | undefined>}
 */
export function fetchEntry(e, opts = {}) {
  if (e.inflight && !opts.force) return e.inflight;
  if (!opts.force && !isStale(e)) return Promise.resolve(e.data.value);
  const seq = ++e.seq;
  batch(() => {
    e.fetching.value = true;
    e.loading.value = e.data.value === undefined;
  });
  const p = e.fetcher().then(
    (data) => {
      if (seq === e.seq)
        batch(() => {
          e.data.value = data;
          e.error.value = null;
          e.updatedAt = clock();
        });
      return data;
    },
    (err) => {
      if (seq === e.seq) e.error.value = err instanceof Error ? err : new Error(String(err));
      throw err;
    },
  );
  e.inflight = p;
  const done = () => {
    if (seq !== e.seq) return;
    e.inflight = null;
    batch(() => {
      e.fetching.value = false;
      e.loading.value = false;
    });
  };
  p.then(done, done);
  return p;
}

/**
 * The cached data for a key, fetching it if missing or stale (outside components).
 * @template T
 * @param {string} key @param {() => Promise<T>} fetcher @param {QueryOptions} [opts]
 */
export function query(key, fetcher, opts) {
  return fetchEntry(entryFor(key, fetcher, opts));
}

/**
 * Mark an entry as used; the returned function releases it. Entries nobody uses are dropped
 * after GC_MS.
 * @param {Entry<any>} e
 */
export function retain(e) {
  e.users++;
  if (e.gc) clearTimeout(e.gc);
  e.gc = null;
  return () => {
    e.users = Math.max(0, e.users - 1);
    if (e.users || e.gc) return;
    e.gc = setTimeout(() => {
      if (!e.users && entries.get(e.key) === e) entries.delete(e.key);
    }, GC_MS);
    // Don't keep a Node test process alive for the timer.
    /** @type {any} */ (e.gc).unref?.();
  };
}

/**
 * Mark keys as stale (all, or those starting with a prefix); the ones in use are fetched again.
 * @param {string} [prefix]
 */
export function invalidate(prefix = '') {
  /** @type {Promise<unknown>[]} */
  const runs = [];
  for (const e of entries.values()) {
    if (!e.key.startsWith(prefix)) continue;
    e.updatedAt = 0;
    if (e.users) runs.push(fetchEntry(e, { force: true }).catch(() => {}));
  }
  return Promise.all(runs);
}

/**
 * Set a key's data directly (after a save that returned the new value).
 * @template T
 * @param {string} key @param {(old: T | undefined) => T} update
 */
export function setData(key, update) {
  const e = entries.get(key);
  if (!e) return;
  e.data.value = update(e.data.value);
  e.updatedAt = clock();
}

/**
 * An edit shown on screen before the server answers. If the call fails, the data goes back to
 * what it was and the error is thrown; if it succeeds, the given keys are fetched again.
 * @template T, R
 * @param {{ key: string, optimistic?: (old: T | undefined) => T, run: () => Promise<R>, invalidates?: string[] }} m
 * @returns {Promise<R>}
 */
export async function mutate(m) {
  const e = entries.get(m.key);
  const before = e?.data.value;
  if (e && m.optimistic) {
    // A fetch that started before the edit would overwrite it with old data: drop its result.
    e.seq++;
    e.inflight = null;
    batch(() => {
      e.fetching.value = false;
      e.loading.value = false;
      e.data.value = m.optimistic?.(before);
    });
  }
  try {
    const r = await m.run();
    await invalidate(m.key);
    for (const k of m.invalidates ?? []) await invalidate(k);
    return r;
  } catch (err) {
    if (e && m.optimistic) e.data.value = before;
    throw err;
  }
}

/** Fetch again the entries in use that have gone stale (on focus, or when back online). */
export function refetchActive() {
  for (const e of entries.values()) if (e.users && isStale(e)) void fetchEntry(e).catch(() => {});
}

/** Forget everything (at sign-out: one person's admin data must not be shown to the next). */
export function clearCache() {
  for (const e of entries.values()) {
    if (e.gc) clearTimeout(e.gc);
    e.seq++;
  }
  entries.clear();
}

/** For tests and diagnostics. */
export const cacheSize = () => entries.size;

if (typeof window !== 'undefined') {
  window.addEventListener('focus', refetchActive);
  window.addEventListener('online', refetchActive);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refetchActive();
  });
}
