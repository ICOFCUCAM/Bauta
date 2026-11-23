// @ts-check
import { api } from '../api.js';
import { empty, h, pageHeader, when } from '../dom.js';

export async function logsPage() {
  const action = new URLSearchParams(location.hash.split('?')[1] ?? '').get('action') ?? '';
  const entries = await api.get('/sentinel/v1/audit-log', { limit: 200, action: action || undefined });
  const actions = [...new Set(entries.map((/** @type {any} */ e) => e.action))].sort();

  return h(
    'div',
    null,
    pageHeader('Audit log', null, 'Every administrative action. Entries cannot be edited or deleted.'),
    h(
      'div',
      { class: 'toolbar' },
      h(
        'select',
        {
          'aria-label': 'Filter by action',
          onchange: (/** @type {Event} */ e) =>
            (location.hash = `#/logs?action=${encodeURIComponent(/** @type {HTMLSelectElement} */ (e.target).value)}`),
        },
        h('option', { value: '' }, 'All actions'),
        [...new Set([action, ...actions].filter(Boolean))].map((a) =>
          h('option', { value: a, selected: a === action }, a),
        ),
      ),
    ),
    entries.length === 0
      ? empty('No entries.')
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
            h(
              'tbody',
              null,
              entries.map((/** @type {any} */ e) =>
                h(
                  'tr',
                  null,
                  h('td', { title: e.at }, when(e.at)),
                  h('td', null, h('span', { class: 'badge' }, e.action)),
                  h('td', null, e.target ? h('code', null, e.target) : '—'),
                  h('td', null, e.actor),
                  h('td', null, h('code', null, e.ip ?? '')),
                  h(
                    'td',
                    null,
                    Object.keys(e.detail ?? {}).length
                      ? h(
                          'details',
                          null,
                          h('summary', null, 'View'),
                          h('pre', null, JSON.stringify(e.detail, null, 2)),
                        )
                      : '—',
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}
