// @ts-check
import { api } from '../api.js';
import { bytes, h, icon, pageHeader, stat, toast, when } from '../dom.js';

export async function overviewPage() {
  const [o, health, start, activity] = await Promise.all([
    api.get('/admin/v1/overview'),
    api.can('metrics:read') ? api.get('/admin/v1/health').catch(() => null) : null,
    api.get('/admin/v1/getting-started').catch(() => null),
    api.can('audit:read') ? api.get('/sentinel/v1/audit-log', { limit: 12 }).catch(() => null) : null,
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
    quickActions(),
    start && start.done < start.total ? checklist(start) : null,
    start ? infrastructure(start.infrastructure) : null,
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
    activity ? activityCard(activity) : null,
  );
}

/** Shortcuts to what people do first (each needs its own permission). */
function quickActions() {
  const actions = [
    ['tables', 'Create a table', 'table', 'data:write'],
    ['connect', 'Connect an app', 'plug', 'project:read'],
    ['functions', 'Deploy a function', 'bolt', 'functions:write'],
    ['auth', 'Set up sign-in', 'users', 'users:read'],
    ['sql', 'Run SQL', 'code', 'sql:read'],
  ].filter(([, , , p]) => api.can(p));
  return h(
    'nav',
    { class: 'quick-actions', 'aria-label': 'Quick actions' },
    actions.map(([id, label, ic]) =>
      h('a', { class: 'button secondary', href: `#/${id}` }, icon(/** @type {any} */ (ic)), ` ${label}`),
    ),
  );
}

/** The first-run checklist, computed from the project's real state. @param {any} start */
function checklist(start) {
  return h(
    'section',
    { class: 'card' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Get started'),
      h('span', { class: 'muted' }, `${start.done} of ${start.total} done`),
    ),
    h(
      'div',
      { class: 'progress', role: 'progressbar', 'aria-valuenow': start.done, 'aria-valuemax': start.total },
      h('div', { style: { width: `${(start.done / start.total) * 100}%` } }),
    ),
    h(
      'ul',
      { class: 'checklist' },
      start.steps.map((/** @type {any} */ x) =>
        h(
          'li',
          { class: x.done ? 'done' : '' },
          h('span', { 'aria-hidden': 'true' }, x.done ? '✓ ' : '○ '),
          h('a', { href: x.href }, x.title),
          x.optional ? h('small', { class: 'muted' }, ' (optional)') : null,
          !x.done && x.detail ? h('small', { class: 'muted' }, ` · ${x.detail}`) : null,
        ),
      ),
    ),
    h(
      'p',
      { class: 'fine' },
      'Guides: ',
      h('a', { href: '#/connect' }, 'connect an app'),
      ' · ',
      h('a', { href: '#/security' }, 'secure your tables'),
      ' · ',
      h('a', { href: '#/database/~migrations' }, 'migrations'),
      ' · ',
      h('a', { href: '#/backups' }, 'backups'),
    ),
  );
}

/** Server and database at a glance, with the project URL. @param {any} i */
function infrastructure(i) {
  const url = location.origin;
  const pct = (/** @type {number} */ used, /** @type {number} */ max) => (max ? Math.round((used / max) * 100) : 0);
  const disk = i.disks.length ? Math.min(...i.disks.map((/** @type {any} */ d) => d.free_percent)) : null;
  return h(
    'section',
    { class: 'card' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Infrastructure'),
      h(
        'button',
        {
          class: 'ghost small',
          onclick: () => navigator.clipboard?.writeText(url).then(() => toast('Copied')),
          'aria-label': 'Copy the project URL',
        },
        h('code', null, url),
        ' ',
        icon('download'),
      ),
    ),
    h(
      'div',
      { class: 'stats' },
      stat('CPU (this server)', i.cpu_percent === null ? '—' : `${Math.round(i.cpu_percent)}%`),
      stat('Memory', `${bytes(i.memory_bytes)} of ${bytes(i.system_memory_bytes)}`),
      stat('Disk free', disk === null ? '—' : `${disk}%`, disk !== null && disk < 15 ? 'warn' : undefined),
      stat(
        'Database connections',
        `${i.db_connections} / ${i.db_max_connections}`,
        pct(i.db_connections, i.db_max_connections) > 80 ? 'warn' : undefined,
      ),
      stat(
        'Last migration',
        i.last_migration ? h('span', { title: i.last_migration }, when(i.last_migration_at)) : 'none',
      ),
      stat('Last backup', i.last_backup_at ? when(i.last_backup_at) : 'none', i.last_backup_at ? undefined : 'warn'),
    ),
  );
}

/** What changed in the project recently, from the audit log (design 12). @param {any[]} rows */
function activityCard(rows) {
  /** @param {string} a */
  const describe = (a) => a.replace(/[._]/g, ' ');
  return h(
    'section',
    { class: 'card', id: 'activity' },
    h('div', { class: 'row-between' }, h('h2', null, 'Recent activity'), h('a', { href: '#/logs' }, 'Audit log →')),
    rows.length === 0
      ? h('p', { class: 'muted' }, 'Nothing yet. Administrative changes appear here.')
      : h(
          'ul',
          { class: 'timeline' },
          rows.map((/** @type {any} */ r) =>
            h(
              'li',
              null,
              h('div', { class: 'muted fine' }, `${when(r.at)} · ${r.actor}`),
              h(
                'div',
                null,
                h('strong', null, describe(r.action)),
                r.target ? [' ', h('code', null, String(r.target).slice(0, 60))] : null,
              ),
            ),
          ),
        ),
  );
}
