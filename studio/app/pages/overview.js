// @ts-check
import { api } from '../api.js';
import { bytes, h, pageHeader, stat, when } from '../dom.js';

export async function overviewPage() {
  const [o, health] = await Promise.all([
    api.get('/admin/v1/overview'),
    api.can('metrics:read') ? api.get('/admin/v1/health').catch(() => null) : null,
  ]);
  const f = o.security.findings;
  const postureTone = f.critical || f.high ? 'bad' : f.medium ? 'warn' : 'good';
  const postureText = f.critical
    ? `${f.critical} critical`
    : f.high
      ? `${f.high} high`
      : f.medium
        ? `${f.medium} medium`
        : 'No issues';

  return h(
    'div',
    null,
    pageHeader('Overview', null, `Stopalava ${o.version} · ${o.env} · PostgreSQL ${o.database.version}`),
    health
      ? h(
          'section',
          { class: 'card health-card' },
          h(
            'div',
            { class: 'row-between' },
            h(
              'h2',
              null,
              'Project health ',
              h(
                'span',
                { class: ['badge', health.score >= 90 ? 'good' : health.score >= 70 ? 'warn' : 'bad'] },
                `${health.score} / 100`,
              ),
            ),
            h('a', { href: '#/observability' }, 'Observability →'),
          ),
          health.incidents.length
            ? h(
                'ul',
                null,
                health.incidents.map((/** @type {any} */ i) =>
                  h(
                    'li',
                    null,
                    h('span', { class: ['badge', i.severity === 'critical' ? 'bad' : 'warn'] }, i.severity),
                    ' ',
                    i.message,
                  ),
                ),
              )
            : null,
          h(
            'ul',
            { class: 'checks' },
            health.checks
              .filter((/** @type {any} */ c) => c.status !== 'ok')
              .map((/** @type {any} */ c) =>
                h(
                  'li',
                  { class: c.status },
                  h('span', { 'aria-hidden': 'true' }, c.status === 'fail' ? '✗ ' : '! '),
                  c.link ? h('a', { href: c.link }, c.title) : c.title,
                ),
              ),
          ),
          health.checks.every((/** @type {any} */ c) => c.status === 'ok')
            ? h('p', { class: 'muted' }, 'Everything checks out.')
            : null,
        )
      : null,
    h(
      'section',
      { class: 'stats' },
      stat('Users', o.counts.users, ''),
      stat('New users (7 days)', o.counts.users_7d),
      stat('Active sessions', o.counts.sessions),
      stat('Tables', o.counts.tables),
      stat('Files', `${o.counts.objects} · ${bytes(o.counts.storage_bytes)}`),
      stat('Database size', bytes(o.database.size)),
    ),
    h(
      'section',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Security'),
        h(
          'div',
          { class: 'stats compact' },
          stat('Posture', postureText, postureTone),
          stat('Security events (24h)', o.security.events_24h, o.security.serious_events_24h ? 'warn' : ''),
          stat('Blocked IPs', o.security.active_blocks, o.security.active_blocks ? 'warn' : ''),
        ),
        h('p', { class: 'muted' }, `Last audit: ${when(o.security.last_audit)}`),
        h('a', { class: 'button secondary', href: '#/security' }, 'Open security center'),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Configuration'),
        h(
          'dl',
          { class: 'kv' },
          h('dt', null, 'Email confirmation'),
          h('dd', null, o.auth.email_confirm ? 'Required' : 'Off'),
          h('dt', null, 'Email delivery'),
          h(
            'dd',
            null,
            o.auth.mail === 'smtp' ? 'SMTP' : o.auth.mail === 'log' ? 'Log only (no SMTP_URL)' : o.auth.mail,
          ),
          h('dt', null, 'Anonymous sign-in'),
          h('dd', null, o.auth.anonymous ? 'On' : 'Off'),
          h('dt', null, 'OAuth providers'),
          h('dd', null, o.auth.oauth.length ? o.auth.oauth.join(', ') : 'None'),
          h('dt', null, 'Webhooks'),
          h(
            'dd',
            null,
            `${o.webhooks.hooks} configured`,
            o.webhooks.dead_deliveries ? ` · ${o.webhooks.dead_deliveries} failed deliveries` : '',
          ),
          h('dt', null, 'Database'),
          h('dd', null, o.database.name),
          h('dt', null, 'Last backup'),
          h(
            'dd',
            null,
            o.backups.last_success_at
              ? [
                  when(o.backups.last_success_at),
                  ' ',
                  h(
                    'span',
                    {
                      class: [
                        'badge',
                        o.backups.last_verify === 'passed'
                          ? 'good'
                          : o.backups.last_verify === 'failed'
                            ? 'bad'
                            : 'warn',
                      ],
                    },
                    o.backups.last_verify === 'passed'
                      ? 'restore tested'
                      : o.backups.last_verify
                        ? `restore test ${o.backups.last_verify}`
                        : 'not tested',
                  ),
                ]
              : h('span', { class: 'badge bad' }, 'never'),
            ' ',
            h('a', { href: '#/backups' }, 'Backups'),
          ),
        ),
      ),
    ),
  );
}
