// @ts-check
import { api } from '../api.js';
import { empty, h, pageHeader, when } from '../dom.js';

/**
 * Behavioural baselines (transformation plan, phase C2): what is normal for each route and
 * credential, learned from the last 7 days, and what left that norm.
 */

/** @type {Record<string, [string, string, string]>} */
const STATE = {
  unusual: ['bad', '!', 'Unusual'],
  learning: ['', '…', 'Learning'],
  normal: ['good', '✓', 'Normal'],
};

/** @param {any} a */
function describe(a) {
  if (a.metric === 'requests')
    return `${Math.round(a.current)} requests in 15 minutes (usually ${Math.round(a.expected)})`;
  if (a.metric === 'errors')
    return `${Math.round(a.current * 100)}% failing (usually ${Math.round(a.expected * 1000) / 10}%)`;
  return `New credential: ${a.current} requests in 15 minutes`;
}

export async function baselinesPage() {
  const r = await api.get('/sentinel/v1/baselines');
  /** @param {'route' | 'credential'} subject @param {string} title */
  const table = (subject, title) => {
    const rows = r.norms.filter((/** @type {any} */ n) => n.subject === subject);
    return h(
      'section',
      { class: 'card' },
      h('h2', null, title),
      rows.length
        ? h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                [
                  subject === 'route' ? 'Route' : 'Credential',
                  'State',
                  'Usual per 15 min',
                  'Spread',
                  'Usual errors',
                  'Last 15 min',
                  'Why',
                ].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((/** @type {any} */ n) => {
                const [tone, sym, word] = STATE[n.state];
                return h(
                  'tr',
                  null,
                  h('td', null, subject === 'route' ? h('code', null, n.label) : n.label),
                  h(
                    'td',
                    null,
                    h('span', { class: ['badge', tone] }, `${sym} ${word}`),
                    n.state === 'learning'
                      ? h(
                          'div',
                          { class: 'fine muted' },
                          `${Math.round((n.windows * r.window_minutes) / 60)} of ${r.min_history_hours} h`,
                        )
                      : null,
                  ),
                  h('td', null, String(n.mean)),
                  h('td', null, `± ${n.sd}`),
                  h('td', null, `${Math.round(n.error_rate * 1000) / 10}%`),
                  h('td', null, `${n.current.n}${n.current.err ? ` (${n.current.err} failed)` : ''}`),
                  h(
                    'td',
                    null,
                    n.anomalies.map((/** @type {any} */ a) => h('div', null, describe(a))),
                  ),
                );
              }),
            ),
          )
        : empty('No traffic recorded yet.'),
    );
  };
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Behavioural baselines',
      null,
      `What is normal for each route and credential, learned from 7 days of traffic in ${r.window_minutes}-minute windows; the last ${r.window_minutes} minutes are compared with it. Sentinel's fixed limits still apply; these catch what is unusual for this project. Judging starts after ${r.min_history_hours} hours of history.`,
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Recent deviations'),
      r.recent.length
        ? h(
            'ul',
            { class: 'plain-list' },
            r.recent.map((/** @type {any} */ a) =>
              h(
                'li',
                null,
                h(
                  'span',
                  { class: ['badge', a.level === 'error' ? 'bad' : 'warn'] },
                  a.level === 'error' ? '‼ Error' : '! Warning',
                ),
                ' ',
                h('strong', null, a.subject === 'route' ? h('code', null, a.label) : a.label),
                ` — ${describe(a)} · ${when(a.detected_at)}`,
              ),
            ),
          )
        : empty('Nothing unusual has been recorded.'),
    ),
    table('route', 'Routes'),
    table('credential', 'Credentials'),
  );
}
