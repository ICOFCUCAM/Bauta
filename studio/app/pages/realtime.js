// @ts-check
/**
 * Realtime inspector (design 12): this server's connections, channels and a live log of joins,
 * denials, subscriptions, broadcasts and errors, with the quotas in force.
 */
import { api } from '../api.js';
import { confirmDialog, empty, h, icon, pageHeader, replace, stat, toast, when, emptyArt } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { realtimeTabs } from './realtime-inspector.js';

const KIND_TONE = { join_denied: 'bad', error: 'bad', quota: 'warn', slow_consumer: 'bad', broadcast: 'accent' };

export async function realtimePage() {
  const [summary, conns, channels] = await Promise.all([
    api.get('/admin/v1/realtime'),
    api.get('/admin/v1/realtime/connections'),
    api.get('/admin/v1/realtime/channels'),
  ]);
  const topic = /** @type {HTMLInputElement} */ (
    h('input', { placeholder: 'Filter by channel', 'aria-label': 'Channel' })
  );
  const kind = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Kind' },
      [
        '',
        'connect',
        'disconnect',
        'join',
        'join_denied',
        'leave',
        'subscribe',
        'broadcast',
        'presence',
        'error',
        'quota',
        'slow_consumer',
      ].map((k) => h('option', { value: k }, k || 'All events')),
    )
  );
  const logBody = h('div', { class: 'loading' }, 'Loading…');
  let timer = 0;
  const loadLog = async () => {
    try {
      const rows = await api.get('/admin/v1/realtime/log', { topic: topic.value, kind: kind.value, limit: 200 });
      replace(
        logBody,
        rows.length === 0
          ? empty('Nothing yet. Events appear here as clients connect, join and send.')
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
                    ['When', 'Event', 'Channel', 'Connection', 'Details'].map((x) => h('th', null, x)),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  rows
                    .slice()
                    .reverse()
                    .map((/** @type {any} */ e) =>
                      h(
                        'tr',
                        null,
                        h('td', null, new Date(e.at).toLocaleTimeString()),
                        h('td', null, h('span', { class: ['badge', /** @type {any} */ (KIND_TONE)[e.kind]] }, e.kind)),
                        h('td', null, e.topic ? h('code', null, e.topic) : '—'),
                        h('td', null, h('code', null, String(e.conn).slice(0, 8))),
                        h('td', null, h('code', { class: 'fine' }, e.detail ? JSON.stringify(e.detail) : '')),
                      ),
                    ),
                ),
              ),
            ),
      );
    } catch (e) {
      replace(logBody, h('p', { class: 'muted' }, /** @type {Error} */ (e).message));
    }
  };
  const live = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'checkbox',
      onchange: () => {
        clearInterval(timer);
        if (live.checked)
          timer = window.setInterval(
            () => (document.body.contains(logBody) ? void loadLog() : clearInterval(timer)),
            2000,
          );
      },
    })
  );
  topic.addEventListener('input', () => void loadLog());
  kind.addEventListener('change', () => void loadLog());
  void loadLog();

  const lim = summary.limits;
  return h(
    'div',
    null,
    pageHeader(
      'Realtime',
      h('button', { class: 'secondary', onclick: refresh }, icon('refresh'), 'Refresh'),
      'Live connections, channels and messages on this server',
    ),
    realtimeTabs('overview'),
    h(
      'section',
      { class: 'stats' },
      stat('Connections', `${summary.connections} / ${lim.maxConnections.toLocaleString()}`),
      stat('Channels', summary.channels),
      stat('Table subscriptions', summary.subscriptions),
      stat('Dropped messages', summary.stats.dropped, summary.stats.dropped ? 'warn' : ''),
      stat('Slow clients disconnected', summary.stats.slowDisconnects, summary.stats.slowDisconnects ? 'warn' : ''),
      stat('Refused by quota', summary.stats.quotaRejections, summary.stats.quotaRejections ? 'warn' : ''),
    ),
    summary.listening
      ? null
      : h(
          'div',
          { class: 'callout bad' },
          'The change feed is not listening to the database; it reconnects automatically.',
        ),
    h(
      'p',
      { class: 'fine' },
      `Quotas: ${lim.maxConnectionsPerIp} connections per IP, ${lim.maxConnectionsPerUser} per user, ${lim.maxChannelsPerConnection} channels and ${lim.maxSubscriptionsPerConnection} table subscriptions per connection; clients more than ${Math.round(lim.maxBufferBytes / 1048576)} MB behind are skipped, and disconnected at twice that. With several servers, each shows its own clients.`,
    ),
    h('h2', null, `Connections (${conns.length})`),
    conns.length === 0
      ? empty('No clients connected to this server.')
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
                ['Connection', 'Who', 'Protocol', 'Since', 'Channels', 'Tables', 'In', 'Dropped', ''].map((x) =>
                  h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              conns.map((/** @type {any} */ c) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('code', null, c.id.slice(0, 8)), h('div', { class: 'muted fine' }, c.ip)),
                  h('td', null, c.user_id ? h('a', { href: `#/auth/${c.user_id}` }, c.user_id.slice(0, 8)) : c.role),
                  h('td', null, c.protocol),
                  h('td', null, when(c.connected_at)),
                  h(
                    'td',
                    null,
                    c.channels.map((/** @type {any} */ ch) =>
                      h('span', { class: ['badge', ch.private ? 'accent' : ''] }, ch.topic),
                    ),
                  ),
                  h(
                    'td',
                    null,
                    c.subscriptions.map((/** @type {any} */ s) => h('span', { class: 'badge' }, s.table)),
                  ),
                  h('td', { class: 'num' }, String(c.messages_in)),
                  h('td', { class: 'num' }, String(c.dropped)),
                  h(
                    'td',
                    null,
                    api.can('security:write')
                      ? h(
                          'button',
                          {
                            class: 'danger-ghost small',
                            onclick: async () => {
                              if (!(await confirmDialog('Disconnect this client? It may reconnect.', 'Disconnect')))
                                return;
                              try {
                                await api.del(`/admin/v1/realtime/connections/${c.id}`);
                                toast('Disconnected');
                                refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Disconnect',
                        )
                      : null,
                  ),
                ),
              ),
            ),
          ),
        ),
    h('h2', null, `Channels (${channels.length})`),
    channels.length === 0
      ? emptyArt(
          'realtime',
          'No channels joined on this server. Clients join channels for row changes, broadcast and presence.',
        )
      : h(
          'ul',
          { class: 'plain' },
          channels.map((/** @type {any} */ c) =>
            h(
              'li',
              null,
              h(
                'a',
                {
                  href: '#',
                  onclick: (/** @type {Event} */ e) => (e.preventDefault(), (topic.value = c.topic), void loadLog()),
                },
                h('code', null, c.topic),
              ),
              h(
                'span',
                { class: 'muted' },
                ` · ${c.private ? 'private' : 'public'} · ${c.members} member${c.members === 1 ? '' : 's'} · ${c.presence} present`,
              ),
            ),
          ),
        ),
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Event log'),
      h('div', { class: 'toolbar' }, topic, kind, h('label', { class: 'check' }, live, h('span', null, 'Live'))),
    ),
    h('p', { class: 'fine' }, 'Payloads of private channels are never shown; public ones are truncated.'),
    logBody,
  );
}
