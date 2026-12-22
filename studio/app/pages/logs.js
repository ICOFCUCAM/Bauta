// @ts-check
import { api } from '../api.js';
import { copyText, empty, h, icon, pageHeader, replace, when } from '../dom.js';
import { reportError } from '../main.js';

/** The filters live in the URL, so a filtered view can be shared or bookmarked. */
const FILTERS = ['q', 'action', 'actor', 'target', 'from', 'to'];
const PAGE = 100;

/** @param {any} e */
const row = (e) =>
  h(
    'tr',
    null,
    h('td', { title: e.at }, when(e.at)),
    h(
      'td',
      null,
      h(
        'a',
        { class: 'badge', href: `#/logs?action=${encodeURIComponent(e.action)}`, title: 'Only this action' },
        e.action,
      ),
    ),
    h('td', null, e.target ? h('code', null, e.target) : '—'),
    h('td', null, h('a', { href: `#/logs?actor=${encodeURIComponent(e.actor)}`, title: 'Only this actor' }, e.actor)),
    h('td', null, h('code', null, e.ip ?? '')),
    h(
      'td',
      null,
      Object.keys(e.detail ?? {}).length
        ? h('details', null, h('summary', null, 'View'), h('pre', null, JSON.stringify(e.detail, null, 2)))
        : '—',
    ),
  );

/** @param {Blob} blob @param {string} name */
function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * The hash chain's state: the newest entry's hash is an anchor to keep outside the database, and
 * Verify recomputes every hash on the server and names the first entry that doesn't fit.
 * @param {any} head
 */
function chainPanel(head) {
  const box = h('div', { class: 'callout audit-chain', 'data-part': 'audit-chain' });
  /** @param {any} head @param {any} [report] */
  const show = (head, report) => {
    const anchor = report?.last ?? (head && head.entries ? { id: head.last_id, hash: head.hash } : null);
    box.className = `callout audit-chain${report ? (report.ok ? ' good' : ' bad') : ''}`;
    replace(
      box,
      h(
        'div',
        { class: 'toolbar' },
        h('strong', null, 'Hash chain'),
        h(
          'span',
          null,
          report
            ? report.ok
              ? `Intact: ${report.checked} entries checked.`
              : `Broken at entry ${report.broken?.id ?? '?'}: ${report.broken?.reason ?? report.anchor?.reason ?? ''}`
            : `${head?.entries ?? 0} entries chained. Not verified on this page yet.`,
        ),
        h(
          'button',
          {
            class: 'secondary',
            onclick: async (/** @type {Event} */ e) => {
              const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
              b.disabled = true;
              try {
                const r = await api.get('/sentinel/v1/audit-log/verify');
                show(r.head, r);
              } catch (err) {
                reportError(err);
                b.disabled = false;
              }
            },
          },
          icon('check'),
          'Verify chain',
        ),
      ),
      anchor
        ? h(
            'p',
            { class: 'fine' },
            'Anchor (newest entry id and hash; keep a copy elsewhere to prove this history later): ',
            h('code', { class: 'audit-chain-hash' }, `${anchor.id}:${anchor.hash}`),
            ' ',
            h(
              'button',
              { class: 'ghost', onclick: () => copyText(`${anchor.id}:${anchor.hash}`, 'Anchor copied') },
              icon('copy'),
              'Copy',
            ),
          )
        : null,
    );
  };
  show(head);
  return box;
}

export async function logsPage() {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  /** @type {Record<string, string>} */
  const f = {};
  for (const k of FILTERS) if (params.get(k)) f[k] = /** @type {string} */ (params.get(k));
  const [entries, facets, chain] = await Promise.all([
    api.get('/sentinel/v1/audit-log', { limit: PAGE, ...f }),
    api.get('/sentinel/v1/audit-log/facets').catch(() => ({ actions: [], actors: [] })),
    api.get('/sentinel/v1/audit-log/chain').catch(() => null),
  ]);

  const local = (/** @type {string | undefined} */ iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  };
  /** @param {string} name @param {string} label @param {Record<string, any>} [attrs] */
  const input = (name, label, attrs = {}) =>
    h('input', {
      name,
      'aria-label': label,
      placeholder: label,
      value: name === 'from' || name === 'to' ? local(f[name]) : (f[name] ?? ''),
      ...attrs,
    });

  const apply = (/** @type {Event} */ e) => {
    e.preventDefault();
    const form = /** @type {HTMLFormElement} */ (e.currentTarget);
    const q = new URLSearchParams();
    for (const k of FILTERS) {
      const v = /** @type {HTMLInputElement | null} */ (form.elements.namedItem(k))?.value.trim();
      if (v) q.set(k, k === 'from' || k === 'to' ? new Date(v).toISOString() : v);
    }
    const qs = q.toString();
    location.hash = `#/logs${qs ? `?${qs}` : ''}`;
  };

  const download = async (/** @type {'csv' | 'json'} */ format) => {
    try {
      const blob = await api.request('GET', '/sentinel/v1/audit-log/export', { query: { ...f, format }, as: 'blob' });
      save(blob, `audit-log.${format === 'csv' ? 'csv' : 'jsonl'}`);
    } catch (e) {
      reportError(e);
    }
  };

  const tbody = h('tbody', null, entries.map(row));
  const more = h('div', { class: 'toolbar' });
  /** @param {any[]} page */
  const pager = (page) =>
    replace(
      more,
      page.length === PAGE
        ? h(
            'button',
            {
              class: 'secondary',
              onclick: async () => {
                try {
                  const next = await api.get('/sentinel/v1/audit-log', {
                    limit: PAGE,
                    ...f,
                    before: page[page.length - 1].id,
                  });
                  for (const e of next) tbody.append(row(e));
                  pager(next);
                } catch (e) {
                  reportError(e);
                }
              },
            },
            'Load older entries',
          )
        : entries.length
          ? h('span', { class: 'fine' }, 'End of the log for these filters.')
          : null,
    );
  pager(entries);

  return h(
    'div',
    null,
    pageHeader(
      'Audit log',
      h(
        'div',
        { class: 'toolbar' },
        h('button', { class: 'secondary', onclick: () => download('csv') }, icon('download'), 'Export CSV'),
        h('button', { class: 'secondary', onclick: () => download('json') }, icon('download'), 'Export JSON'),
      ),
      'Every administrative action. Entries cannot be edited or deleted, and each one is hash-chained to the one before it; exports are recorded too.',
    ),
    chain ? chainPanel(chain.head) : null,
    h(
      'form',
      { class: 'toolbar filters', role: 'search', 'aria-label': 'Search the audit log', onsubmit: apply },
      input('q', 'Search text', { type: 'search' }),
      input('action', 'Action (member.* for a group)', { list: 'audit-actions' }),
      input('actor', 'Actor', { list: 'audit-actors' }),
      input('target', 'Target'),
      input('from', 'From', { type: 'datetime-local' }),
      input('to', 'To', { type: 'datetime-local' }),
      h(
        'datalist',
        { id: 'audit-actions' },
        facets.actions.map((/** @type {any} */ a) => h('option', { value: a.action })),
      ),
      h(
        'datalist',
        { id: 'audit-actors' },
        facets.actors.map((/** @type {any} */ a) => h('option', { value: a.actor })),
      ),
      h('button', { type: 'submit' }, 'Search'),
      Object.keys(f).length ? h('a', { class: 'button ghost', href: '#/logs' }, 'Clear') : null,
    ),
    entries.length === 0
      ? empty(Object.keys(f).length ? 'No entries match these filters.' : 'No entries.')
      : h(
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
                ['When', 'Action', 'Target', 'Actor', 'IP', 'Details'].map((x) => h('th', null, x)),
              ),
            ),
            tbody,
          ),
        ),
    more,
  );
}
