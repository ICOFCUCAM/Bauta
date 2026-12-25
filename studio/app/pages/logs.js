// @ts-check
// The audit log, on Studio's component engine (engine/): data from the shared cache, a
// virtualised list that loads older entries as you scroll, and edits shown before the server
// answers (deleting a saved search), rolled back if it refuses.
import { api } from '../api.js';
import { confirmDialog, copyText, formDialog, toast, when } from '../dom.js';
import { reportError } from '../main.js';
import { html, mount, useSignal } from '../engine/ui.js';
import { invalidate, mutate } from '../engine/query.js';
import { Empty, ErrorBoundary, Icon, PageHeader, VirtualList, useQuery } from '../engine/components.js';

/** The filters live in the URL, so a filtered view can be shared or bookmarked. */
const FILTERS = ['q', 'action', 'actor', 'target', 'ip', 'outcome', 'from', 'to'];
const PAGE = 100;
const ROW_HEIGHT = 40;
const KEY = 'audit-log';

/** @param {Blob} blob @param {string} name */
function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** @param {Record<string, string>} filters */
const qs = (filters) => new URLSearchParams(filters).toString();

/** A datetime-local value for an ISO time, in local time. @param {string | undefined} iso */
const local = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

/**
 * A button that runs an async action once at a time.
 * @param {{ run: () => Promise<unknown>, class?: string, children?: any }} props
 */
function Action({ run, children, class: cls = 'secondary' }) {
  const busy = useSignal(false);
  const click = async () => {
    busy.value = true;
    try {
      await run();
    } catch (e) {
      reportError(e);
    } finally {
      busy.value = false;
    }
  };
  return html`<button type="button" class=${cls} disabled=${busy.value} onClick=${click}>${children}</button>`;
}

/**
 * The hash chain's state: the newest entry's hash is an anchor to keep outside the database, and
 * Verify recomputes every hash on the server and names the first entry that doesn't fit.
 */
function ChainPanel() {
  const { data } = useQuery(`${KEY}/chain`, () => api.get('/sentinel/v1/audit-log/chain').catch(() => null));
  const report = useSignal(/** @type {any} */ (null));
  if (!data) return null;
  const r = report.value;
  const head = r?.head ?? data.head;
  const anchor = r?.last ?? (head && head.entries ? { id: head.last_id, hash: head.hash } : null);
  const state = r
    ? r.ok
      ? `Intact: ${r.checked} entries checked.`
      : `Broken at entry ${r.broken?.id ?? '?'}: ${r.broken?.reason ?? r.anchor?.reason ?? ''}`
    : `${head?.entries ?? 0} entries chained. Not verified on this page yet.`;
  return html`<div class=${`callout audit-chain${r ? (r.ok ? ' good' : ' bad') : ''}`} data-part="audit-chain">
    <div class="toolbar">
      <strong>Hash chain</strong>
      <span>${state}</span>
      <${Action} run=${async () => (report.value = await api.get('/sentinel/v1/audit-log/verify'))}>
        <${Icon} name="check" />Verify chain
      <//>
    </div>
    ${
      anchor
        ? html`<p class="fine">
            Anchor (newest entry id and hash; keep a copy elsewhere to prove this history later):${' '}
            <code class="audit-chain-hash">${anchor.id}:${anchor.hash}</code>${' '}
            <button
              type="button"
              class="ghost"
              onClick=${() => copyText(`${anchor.id}:${anchor.hash}`, 'Anchor copied')}
            >
              <${Icon} name="copy" />Copy
            </button>
          </p>`
        : null
    }
  </div>`;
}

/** Audit anchors (M2.9): the chain heads kept in a locked bucket, and the last check against them. */
function AnchorsPanel() {
  const { data: a } = useQuery(`${KEY}/anchors`, () =>
    api.get('/sentinel/v1/audit-log/anchors', { limit: 1 }).catch(() => null),
  );
  if (!a) return null;
  if (!a.configured)
    return html`<p class="fine" data-part="audit-anchors">
      Audit anchors are off: set AUDIT_ANCHOR_S3_BUCKET to a bucket with S3 Object Lock to keep the chain heads where
      the database cannot change them (docs/security.md, "Audit anchors").
    </p>`;
  const w = a.writes?.[0];
  const c = a.checks?.[0];
  const bad = c?.ok === false || (w && !w.ok);
  const at = (/** @type {string | null | undefined} */ t) => (t ? new Date(t).toLocaleString() : 'never');
  /** @param {string} path @param {string} done */
  const run = (path, done) => async () => {
    const r = await api.post(path);
    toast(r.ok ? done : (r.error ?? 'Problems found: see the list'));
    await invalidate(`${KEY}/anchors`);
  };
  /** @type {{ what: string, detail: string }[]} */
  const problems = c?.detail?.problems ?? [];
  const checked = c ? (c.ok ? ': matches' : c.ok === false ? ': does not match' : `: ${c.error ?? 'not checked'}`) : '';
  return html`<div class=${`callout${bad ? ' bad' : c?.ok ? ' good' : ''}`} data-part="audit-anchors">
    <div class="toolbar">
      <strong>Audit anchors</strong>
      <span
        >${a.location}, ${a.lock_mode} lock for ${a.retain_days} days. Last written
        ${at(w?.created_at)}${w && !w.ok ? ` (failed: ${w.error})` : ''}; last checked
        ${at(c?.created_at)}${checked}.</span
      >
      ${
        api.can('security:write')
          ? html`<${Action} run=${run('/sentinel/v1/audit-log/anchors/check', 'Both chains match the anchor')}>
                <${Icon} name="check" />Check now
              <//>
              <${Action} class="ghost" run=${run('/sentinel/v1/audit-log/anchors', 'Anchor written')}>Write anchor<//>`
          : null
      }
    </div>
    ${
      problems.length
        ? html`<ul>
            ${problems.map((p) => html`<li>${p.what}: ${p.detail}</li>`)}
          </ul>`
        : null
    }
  </div>`;
}

function SavedSearches() {
  const key = `${KEY}/filters`;
  const { data } = useQuery(key, () => api.get('/sentinel/v1/audit-log/filters').catch(() => []));
  const saved = /** @type {any[]} */ (data ?? []);
  const remove = async (/** @type {any} */ s) => {
    if (!(await confirmDialog(`Delete the saved search ${s.name}?`))) return;
    try {
      // Gone from the list at once; back if the server refuses.
      await mutate({
        key,
        optimistic: (/** @type {any[] | undefined} */ old) => (old ?? []).filter((x) => x.id !== s.id),
        run: () => api.del(`/sentinel/v1/audit-log/filters/${s.id}`),
      });
      toast('Saved search deleted');
    } catch (e) {
      reportError(e);
    }
  };
  if (!saved.length) return null;
  return html`<div class="chips" role="group" aria-label="Saved searches">
    <span class="fine">Saved searches:</span>
    ${saved.map(
      (s) =>
        html`<span class="saved-search" key=${s.id}>
          <a href=${`#/logs?${qs(s.filters)}`} title=${qs(s.filters)}>${s.name}</a>
          <button type="button" class="ghost small" aria-label=${`Delete ${s.name}`} onClick=${() => remove(s)}>
            <${Icon} name="x" />
          </button>
        </span>`,
    )}
  </div>`;
}

/** @param {{ filters: Record<string, string> }} props */
function Filters({ filters: f }) {
  const { data: facets } = useQuery(`${KEY}/facets`, () =>
    api.get('/sentinel/v1/audit-log/facets').catch(() => ({ actions: [], actors: [] })),
  );
  const apply = (/** @type {Event} */ e) => {
    e.preventDefault();
    const form = /** @type {HTMLFormElement} */ (e.currentTarget);
    const q = new URLSearchParams();
    for (const k of FILTERS) {
      const v = /** @type {HTMLInputElement | null} */ (form.elements.namedItem(k))?.value.trim();
      if (v) q.set(k, k === 'from' || k === 'to' ? new Date(v).toISOString() : v);
    }
    const s = q.toString();
    location.hash = `#/logs${s ? `?${s}` : ''}`;
  };
  const saveSearch = async () => {
    const v = await formDialog('Save this search', [
      { name: 'name', label: 'Name', required: true, placeholder: 'Role changes from outside the office' },
    ]);
    if (!v) return;
    try {
      await mutate({
        key: `${KEY}/filters`,
        run: () => api.post('/sentinel/v1/audit-log/filters', { name: v.name, filters: f }),
      });
      toast('Search saved');
    } catch (e) {
      reportError(e);
    }
  };
  /** @param {string} name @param {string} label @param {Record<string, any>} [attrs] */
  const input = (name, label, attrs = {}) =>
    html`<input
      name=${name}
      aria-label=${label}
      placeholder=${label}
      defaultValue=${name === 'from' || name === 'to' ? local(f[name]) : (f[name] ?? '')}
      ...${attrs}
    />`;
  const filtered = Object.keys(f).length > 0;
  return html`<form class="toolbar filters" role="search" aria-label="Search the audit log" onSubmit=${apply}>
    ${input('q', 'Search text', { type: 'search' })}
    ${input('action', 'Action (member.* for a group)', { list: 'audit-actions' })}
    ${input('actor', 'Actor', { list: 'audit-actors' })} ${input('target', 'Target')}
    ${input('ip', 'IP or range (203.0.113.0/24)')}
    <select name="outcome" aria-label="Outcome" defaultValue=${f.outcome ?? ''}>
      <option value="">Any outcome</option>
      <option value="success">Successes</option>
      <option value="failure">Failures</option>
    </select>
    ${input('from', 'From', { type: 'datetime-local' })} ${input('to', 'To', { type: 'datetime-local' })}
    <datalist id="audit-actions">
      ${(facets?.actions ?? []).map((/** @type {any} */ a) => html`<option value=${a.action} />`)}
    </datalist>
    <datalist id="audit-actors">
      ${(facets?.actors ?? []).map((/** @type {any} */ a) => html`<option value=${a.actor} />`)}
    </datalist>
    <button type="submit">Search</button>
    ${filtered ? html`<a class="button ghost" href="#/logs">Clear</a>` : null}
    ${filtered ? html`<button type="button" class="ghost" onClick=${saveSearch}>Save search</button>` : null}
  </form>`;
}

/** @param {{ e: any, onOpen: (e: any) => void, open: boolean }} props */
function EntryRow({ e, onOpen, open }) {
  const hasDetail = Object.keys(e.detail ?? {}).length > 0;
  return html`<div class=${`audit-row${open ? ' open' : ''}`}>
    <span title=${e.at}>${when(e.at)}</span>
    <span
      ><a class="badge" href=${`#/logs?action=${encodeURIComponent(e.action)}`} title="Only this action"
        >${e.action}</a
      ></span
    >
    <span class="audit-target">${e.target ? html`<code>${e.target}</code>` : '—'}</span>
    <span class="audit-actor"
      ><a href=${`#/logs?actor=${encodeURIComponent(e.actor)}`} title="Only this actor">${e.actor}</a></span
    >
    <span
      >${
        e.ip ? html`<a href=${`#/logs?ip=${encodeURIComponent(e.ip)}`} title="Only this address">${e.ip}</a>` : ''
      }</span
    >
    <span>${e.outcome === 'failure' ? html`<span class="badge bad">failure</span>` : 'success'}</span>
    <span
      >${
        hasDetail
          ? html`<button
              type="button"
              class="ghost small"
              aria-expanded=${open}
              aria-controls="audit-detail"
              onClick=${() => onOpen(e)}
            >
              View
            </button>`
          : '—'
      }</span
    >
  </div>`;
}

/** @param {{ filters: Record<string, string> }} props */
function Entries({ filters: f }) {
  const key = `${KEY}/entries?${qs(f)}`;
  const { data, loading, error, refetch } = useQuery(key, () =>
    api.get('/sentinel/v1/audit-log', { limit: PAGE, ...f }),
  );
  const older = useSignal(/** @type {any[]} */ ([]));
  const end = useSignal(false);
  const busy = useSignal(false);
  const selected = useSignal(/** @type {any} */ (null));
  if (loading) return html`<div class="sk sk-card" aria-busy="true"><span class="sr-only">Loading…</span></div>`;
  if (error && !data)
    return html`<div class="card error-card" role="alert">
      <h2>The audit log did not load</h2>
      <p>${error.message}</p>
      <button type="button" class="secondary" onClick=${refetch}>Retry</button>
    </div>`;
  const first = /** @type {any[]} */ (data ?? []);
  const items = [...first, ...older.value];
  const done = end.value || first.length < PAGE;
  const loadOlder = async () => {
    if (busy.value || done || !items.length) return;
    busy.value = true;
    try {
      const next = await api.get('/sentinel/v1/audit-log', { limit: PAGE, ...f, before: items[items.length - 1].id });
      older.value = [...older.value, ...next];
      if (next.length < PAGE) end.value = true;
    } catch (e) {
      reportError(e);
    } finally {
      busy.value = false;
    }
  };
  if (!items.length)
    return html`<${Empty}>${Object.keys(f).length ? 'No entries match these filters.' : 'No entries.'}<//>`;
  const sel = selected.value;
  return html`<div class="audit-list">
      <div class="audit-row audit-head" aria-hidden="true">
        ${['When', 'Action', 'Target', 'Actor', 'IP', 'Outcome', 'Details'].map((x) => html`<span>${x}</span>`)}
      </div>
      <${VirtualList}
        items=${items}
        rowHeight=${ROW_HEIGHT}
        height="min(62vh, 720px)"
        label="Audit log entries"
        onEnd=${loadOlder}
        row=${(/** @type {any} */ e) =>
          html`<${EntryRow}
            e=${e}
            open=${sel?.id === e.id}
            onOpen=${(x) => (selected.value = sel?.id === x.id ? null : x)}
          />`}
      />
    </div>
    <div class="toolbar audit-foot">
      <span class="fine" aria-live="polite"
        >${items.length.toLocaleString()} entries
        shown${
          done
            ? '. End of the log for these filters.'
            : busy.value
              ? '. Loading older entries…'
              : '. Scroll down for older entries.'
        }</span
      >
      ${done ? null : html`<${Action} run=${loadOlder}>Load older entries<//>`}
    </div>
    ${
      sel
        ? html`<section class="card audit-detail" id="audit-detail" aria-label="Entry details">
            <div class="row-between">
              <h2>${sel.action} <span class="muted">${when(sel.at)}</span></h2>
              <button type="button" class="ghost" onClick=${() => (selected.value = null)}>
                <${Icon} name="x" />Close
              </button>
            </div>
            <pre>${JSON.stringify(sel.detail, null, 2)}</pre>
          </section>`
        : null
    }`;
}

/** @param {{ filters: Record<string, string> }} props */
function AuditLog({ filters }) {
  const canExport = api.can('audit:export');
  const download = async (/** @type {'csv' | 'json'} */ format) => {
    const blob = await api.request('GET', '/sentinel/v1/audit-log/export', {
      query: { ...filters, format },
      as: 'blob',
    });
    save(blob, `audit-log.${format === 'csv' ? 'csv' : 'jsonl'}`);
  };
  return html`<div>
    <${PageHeader}
      title="Audit log"
      subtitle="Every administrative action. Entries cannot be edited, each one is hash-chained to the one before it, and old entries leave only through signed archives. Exports carry a signed proof (check one with bauta audit verify --export) and are recorded too."
    >
      <div class="toolbar">
        ${
          canExport
            ? html`<${Action} run=${() => download('csv')}><${Icon} name="download" />Export CSV<//>
                <${Action} run=${() => download('json')}><${Icon} name="download" />Export JSON<//>`
            : null
        }
        <a class="button ghost" href="#/security">Retention and legal hold</a>
      </div>
    <//>
    <${ErrorBoundary} title="The hash chain panel failed"><${ChainPanel} /><//>
    <${ErrorBoundary} title="The audit anchors panel failed"><${AnchorsPanel} /><//>
    <${Filters} filters=${filters} />
    <${SavedSearches} />
    <${ErrorBoundary} title="The audit log failed"><${Entries} filters=${filters} /><//>
  </div>`;
}

export async function logsPage() {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  /** @type {Record<string, string>} */
  const filters = {};
  for (const k of FILTERS) if (params.get(k)) filters[k] = /** @type {string} */ (params.get(k));
  return mount(html`<${AuditLog} filters=${filters} />`);
}
