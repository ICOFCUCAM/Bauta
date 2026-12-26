// @ts-check
import { api } from '../api.js';
import { barChart } from '../charts.js';
import { bytes, h, icon, pageHeader, stat, when, copyText } from '../dom.js';
import { fmtMetric, forecastLine, statusBadge } from './command.js';
import { deploymentBadge } from './deployments.js';

export async function overviewPage() {
  const metrics = api.can('metrics:read');
  const [o, health, start, activity, traffic, topo, cap, fns, migrations, branches, kpis, deploys] = await Promise.all([
    api.get('/admin/v1/overview'),
    metrics ? api.get('/admin/v1/health').catch(() => null) : null,
    api.get('/admin/v1/getting-started').catch(() => null),
    api.can('audit:read') ? api.get('/sentinel/v1/audit-log', { limit: 12 }).catch(() => null) : null,
    metrics ? api.get('/admin/v1/observability/overview', { range: '24h' }).catch(() => null) : null,
    metrics ? api.get('/admin/v1/topology').catch(() => null) : null,
    metrics ? api.get('/admin/v1/capacity').catch(() => null) : null,
    api.can('functions:read') ? api.get('/admin/v1/functions').catch(() => null) : null,
    api.get('/admin/v1/migrations').catch(() => null),
    api.get('/admin/v1/branches').catch(() => null),
    metrics ? api.get('/admin/v1/observability/kpis', { range: '24h' }).catch(() => null) : null,
    api.get('/admin/v1/deployments', { limit: 5 }).catch(() => null),
  ]);
  const f = o.security?.findings ?? {};
  const postureTone = f.critical || f.high ? 'bad' : f.medium ? 'warn' : 'good';
  const postureText = f.critical
    ? `${f.critical} critical`
    : f.high
      ? `${f.high} high`
      : f.medium
        ? `${f.medium} medium`
        : 'No issues';

  const incomplete = start && start.done < start.total;
  return h(
    'div',
    { class: 'overview' },
    pageHeader('Overview', quickActions(), `BautaBase ${o.version} · ${o.env} · PostgreSQL ${o.database.version}`),
    // The order answers the questions in the order people ask them: is everything working, what
    // needs me, what is this project, what changed, and how it is run. Real telemetry only (M4.C5).
    zone(
      'Service health',
      traffic || topo ? commandCentre(traffic, topo, cap) : null,
      kpis ? serviceTiles(kpis) : null,
    ),
    zone(
      'Needs attention',
      h(
        'div',
        { class: ['grid-2', 'attention-row', !incomplete && 'single'] },
        attentionCard(health, f),
        incomplete ? checklist(start) : null,
      ),
    ),
    zone(
      'Project',
      h(
        'div',
        { class: 'project-row' },
        identityCard(o, branches),
        start ? infrastructure(start.infrastructure) : null,
      ),
      h(
        'section',
        { class: 'stats' },
        stat('Users', o.counts.users, ''),
        stat('New users (7 days)', o.counts.users_7d),
        stat('Active sessions', o.counts.sessions),
        stat('Tables', o.counts.tables),
        stat(`Files (${o.counts.objects.toLocaleString()})`, bytes(o.counts.storage_bytes)),
        stat('Database size', bytes(o.database.size)),
      ),
    ),
    zone(
      'Developer activity',
      developerCard(fns, migrations, branches, deploys),
      activity ? activityCard(activity) : null,
    ),
    zone(
      'Operational status',
      h(
        'section',
        { class: 'grid-2' },
        // Sentinel's figures only for people with Sentinel access; the server leaves them out otherwise.
        o.security &&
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
    ),
  );
}

/**
 * The command centre: traffic over 24 hours against the 24 hours before, every part of the
 * installation with its measured status, and resources heading for a limit. Only measured
 * numbers; a part without a measurement says so.
 * @param {any} traffic /admin/v1/observability/overview @param {any} topo @param {any} cap
 */
function commandCentre(traffic, topo, cap) {
  const t = traffic?.totals;
  const p = traffic?.previous;
  /** @param {number} now @param {number} before */
  const delta = (now, before) => {
    if (!before) return 'no traffic the 24 h before';
    const d = ((now - before) / before) * 100;
    return `${d >= 0 ? '+' : '−'}${Math.abs(Math.round(d))}% on the 24 h before`;
  };
  const p95 = t?.latency?.p95 ?? null;
  const parts = topo ? topo.nodes.filter((/** @type {any} */ n) => n.layer !== 'servers') : [];
  const warnings = cap ? cap.items.filter((/** @type {any} */ i) => i.status === 'warn' || i.status === 'fail') : [];
  const measured = cap ? cap.items.some((/** @type {any} */ i) => i.per_day !== null) : false;
  return h(
    'section',
    { class: 'card command-centre' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Command centre ', topo ? statusBadge(topo.status) : null),
      h('span', null, h('a', { href: '#/topology' }, 'Topology →'), ' ', h('a', { href: '#/capacity' }, 'Capacity →')),
    ),
    t
      ? h(
          'div',
          { class: 'stats compact' },
          stat(
            h(
              'span',
              null,
              'Requests (24 h)',
              h('br'),
              h('small', { class: 'muted' }, delta(t.requests, p?.requests ?? 0)),
            ),
            t.requests.toLocaleString(),
          ),
          stat(
            h(
              'span',
              null,
              'Server errors',
              h('br'),
              h('small', { class: 'muted' }, `${t.errors.toLocaleString()} responses with 5xx`),
            ),
            t.requests ? fmtMetric(t.error_rate * 100, 'percent') : '—',
            t.error_rate > 0.05 ? 'bad' : t.error_rate > 0.01 ? 'warn' : undefined,
          ),
          stat(
            h(
              'span',
              null,
              'Latency p95',
              h('br'),
              h(
                'small',
                { class: 'muted' },
                p?.latency?.p95 ? `${Math.round(p.latency.p95)} ms the 24 h before` : 'across all services',
              ),
            ),
            p95 === null ? '—' : fmtMetric(p95, 'ms'),
          ),
          stat(
            h(
              'span',
              null,
              'Client errors',
              h('br'),
              h('small', { class: 'muted' }, '4xx: refused or invalid requests'),
            ),
            t.requests ? fmtMetric(t.client_error_rate * 100, 'percent') : '—',
          ),
        )
      : null,
    traffic ? barChart('Requests per 15 minutes', everyStep(traffic), (n) => n.toLocaleString(), 'Time') : null,
    parts.length
      ? h(
          'div',
          { class: 'command-strip', 'aria-label': 'Parts of this installation' },
          parts.map((/** @type {any} */ n) =>
            h(
              'a',
              { class: ['topo-node', `is-${n.status}`], href: n.link ?? '#/topology', title: n.detail },
              h('strong', null, n.label),
              h('div', null, statusBadge(n.status)),
              n.metrics[0]
                ? h(
                    'small',
                    { class: 'muted' },
                    `${n.metrics[0].label}: ${fmtMetric(n.metrics[0].value, n.metrics[0].unit)}`,
                  )
                : null,
            ),
          ),
        )
      : null,
    cap
      ? h(
          'div',
          { class: 'command-capacity' },
          h('h3', null, 'Capacity'),
          warnings.length
            ? h(
                'ul',
                { class: 'checks' },
                warnings.map((/** @type {any} */ w) =>
                  h(
                    'li',
                    { class: w.status },
                    statusBadge(w.status),
                    ' ',
                    h('a', { href: '#/capacity' }, w.title),
                    ': ',
                    forecastLine(w),
                  ),
                ),
              )
            : h(
                'p',
                { class: 'muted' },
                measured
                  ? 'No resource is heading for its limit within 30 days.'
                  : 'Forecasts appear once BautaBase has 24 hours of metric history.',
              ),
        )
      : null,
  );
}

/**
 * One bar per step of the range, zero where nothing was counted (the series only has steps with traffic).
 * @param {any} traffic
 */
function everyStep(traffic) {
  const step = traffic.range.step * 1000;
  const from = Math.floor(new Date(traffic.range.from).getTime() / step) * step;
  const to = new Date(traffic.range.to).getTime();
  const counted = new Map(traffic.series.map((/** @type {any} */ x) => [new Date(x.t).getTime(), x.requests]));
  const out = [];
  for (let t = from; t < to; t += step)
    out.push({
      label: new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
      value: Number(counted.get(t) ?? 0),
    });
  return out;
}

/**
 * What needs someone now: the health checks that are not fine, open incidents and urgent security
 * findings, each linking to where it is fixed. Nothing to do says so plainly.
 * @param {any} health /admin/v1/health @param {any} f security findings by severity
 */
function attentionCard(health, f) {
  /** @type {{ tone: string; text: string; href?: string }[]} */
  const items = [];
  for (const i of health?.incidents ?? [])
    items.push({ tone: i.severity === 'critical' ? 'bad' : 'warn', text: i.message, href: '#/observability' });
  for (const c of (health?.checks ?? []).filter((/** @type {any} */ c) => c.status !== 'ok'))
    items.push({ tone: c.status === 'fail' ? 'bad' : 'warn', text: c.title, href: c.link });
  const urgent = (f.critical ?? 0) + (f.high ?? 0);
  if (urgent)
    items.push({
      tone: 'bad',
      text: `${urgent} critical or high security finding${urgent === 1 ? '' : 's'}`,
      href: '#/security',
    });
  return h(
    'section',
    { class: 'card health-card attention' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Needs attention'),
      health
        ? h(
            'span',
            { class: 'attention-score' },
            'Project health ',
            h(
              'span',
              { class: ['badge', health.score >= 90 ? 'good' : health.score >= 70 ? 'warn' : 'bad'] },
              `${health.score} / 100`,
            ),
          )
        : null,
    ),
    items.length
      ? h(
          'ul',
          { class: 'attention-list' },
          items.map((x) =>
            h(
              'li',
              { class: x.tone },
              h('span', { class: 'attention-dot', 'aria-hidden': 'true' }),
              x.href ? h('a', { href: x.href }, x.text) : h('span', null, x.text),
              x.href ? h('span', { class: 'attention-go', 'aria-hidden': 'true' }, icon('chevron')) : null,
            ),
          ),
        )
      : h(
          'div',
          { class: 'attention-clear' },
          h('span', { class: 'empty-icon' }, icon('check')),
          h('p', null, health ? 'Nothing needs attention. Every check passes.' : 'No health data for this key.'),
        ),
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
      h('a', { class: 'button secondary small', href: `#/${id}` }, icon(/** @type {any} */ (ic)), ` ${label}`),
    ),
  );
}

/**
 * The first-run checklist, computed from the project's real state: what is left first, what is
 * done folded away. It disappears from the Overview once every step is done.
 * @param {any} start
 */
function checklist(start) {
  /** @param {any} x */
  const step = (x) =>
    h(
      'li',
      { class: x.done ? 'done' : '' },
      h('span', { class: 'check-mark', 'aria-hidden': 'true' }, x.done ? icon('check') : null),
      h(
        'span',
        { class: 'check-text' },
        h('a', { href: x.href }, x.title),
        x.optional ? h('small', { class: 'muted' }, ' (optional)') : null,
        !x.done && x.detail ? h('small', { class: 'muted check-detail' }, x.detail) : null,
      ),
      x.done ? h('span', { class: 'sr-only' }, ' (done)') : null,
    );
  const left = start.steps.filter((/** @type {any} */ x) => !x.done);
  const done = start.steps.filter((/** @type {any} */ x) => x.done);
  return h(
    'section',
    { class: 'card get-started' },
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
    h('ul', { class: 'checklist steps' }, left.slice(0, 4).map(step)),
    left.length > 4 || done.length
      ? h(
          'details',
          { class: 'checklist-more' },
          h(
            'summary',
            null,
            [left.length > 4 ? `${left.length - 4} more to do` : '', done.length ? `${done.length} done` : '']
              .filter(Boolean)
              .join(' · '),
          ),
          h('ul', { class: 'checklist steps' }, [...left.slice(4), ...done].map(step)),
        )
      : null,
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
          onclick: () => void copyText(url),
          'aria-label': 'Copy the project URL',
        },
        h('code', null, url),
        ' ',
        icon('copy'),
      ),
    ),
    h(
      'div',
      { class: 'stats' },
      stat('CPU (this server)', i.cpu_percent === null ? '—' : `${Math.round(i.cpu_percent)}%`),
      stat(`Memory (of ${bytes(i.system_memory_bytes)})`, bytes(i.memory_bytes)),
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

/** One zone of the Overview: a heading and its cards. @param {string} title @param {...any} parts */
function zone(title, ...parts) {
  const kids = parts.filter(Boolean);
  if (!kids.length) return null;
  const id = title.toLowerCase().replace(/\s+/g, '-');
  return h(
    'section',
    { class: 'zone', 'aria-labelledby': `zone-${id}`, 'data-zone': id },
    h('h2', { class: 'zone-title', id: `zone-${id}` }, title),
    ...kids,
  );
}

/**
 * What this project is: its name, address, environment, versions and database, from the server.
 * @param {any} o /admin/v1/overview @param {any[] | null} branches
 */
function identityCard(o, branches) {
  const url = location.origin;
  const open = (branches ?? []).filter((b) => !b.merged_at).length;
  return h(
    'section',
    { class: 'card identity' },
    h(
      'div',
      { class: 'identity-head' },
      h('strong', { class: 'identity-name' }, o.project_name || location.host),
      h('span', { class: ['badge', o.env === 'production' ? 'warn' : ''] }, o.env),
      o.paused ? h('span', { class: 'badge bad' }, 'paused') : null,
    ),
    h(
      'dl',
      { class: 'kv identity-kv' },
      h('dt', null, 'Address'),
      h(
        'dd',
        null,
        h('code', null, url),
        ' ',
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small',
            onclick: () => void copyText(url),
            'aria-label': 'Copy the project URL',
          },
          icon('copy'),
        ),
      ),
      h('dt', null, 'BautaBase'),
      h('dd', null, o.version),
      h('dt', null, 'PostgreSQL'),
      h('dd', null, `${String(o.database.version).split(' ')[0]} · ${o.database.name} · ${bytes(o.database.size)}`),
      branches ? h('dt', null, 'Branches') : null,
      branches ? h('dd', null, open ? h('a', { href: '#/branches' }, `${open} open`) : 'main only') : null,
    ),
  );
}

/**
 * What developers changed lately: function deploys, migrations and branches, each from its own
 * list (none of it is estimated). A section the key may not read is left out.
 * @param {any} fns /admin/v1/functions @param {any[] | null} migrations @param {any[] | null} branches
 * @param {any} [releases] /admin/v1/deployments
 */
function developerCard(fns, migrations, branches, releases) {
  /** @param {string | null | undefined} t */
  const ts = (t) => (t ? new Date(t).getTime() : 0);
  const deploys = (fns?.functions ?? [])
    .slice()
    .sort((/** @type {any} */ a, /** @type {any} */ b) => ts(b.updated_at) - ts(a.updated_at))
    .slice(0, 5);
  const applied = (migrations ?? [])
    .filter((/** @type {any} */ m) => m.applied_at)
    .sort((/** @type {any} */ a, /** @type {any} */ b) => ts(b.applied_at) - ts(a.applied_at))
    .slice(0, 5);
  const recentBranches = (branches ?? [])
    .slice()
    .sort((/** @type {any} */ a, /** @type {any} */ b) => ts(b.created_at) - ts(a.created_at))
    .slice(0, 5);
  /** @param {string} title @param {string} href @param {any[]} rows @param {(r: any) => any} line @param {string} none */
  const list = (title, href, rows, line, none) =>
    h(
      'div',
      { class: 'dev-list', 'data-dev': title.toLowerCase().replace(/\s+/g, '-') },
      h('div', { class: 'row-between' }, h('h3', null, title), h('a', { href }, 'All →')),
      rows.length
        ? h(
            'ul',
            { class: 'timeline' },
            rows.map((r) => h('li', null, line(r))),
          )
        : h('p', { class: 'muted' }, none),
    );
  return h(
    'section',
    { class: 'card dev-activity' },
    h(
      'div',
      { class: 'grid-3' },
      fns
        ? list(
            'Function deploys',
            '#/functions',
            deploys,
            (f) => [
              h('a', { href: `#/functions/${encodeURIComponent(f.name)}` }, f.name),
              ` v${f.version}`,
              h('div', { class: 'muted fine' }, when(f.updated_at)),
            ],
            'No functions deployed yet.',
          )
        : null,
      migrations
        ? list(
            'Migrations',
            '#/migrations',
            applied,
            (m) => [h('code', null, m.name), h('div', { class: 'muted fine' }, `${m.source} · ${when(m.applied_at)}`)],
            'No migrations applied yet.',
          )
        : null,
      branches
        ? list(
            'Branches',
            '#/branches',
            recentBranches,
            (b) => [
              h('a', { href: `#/branches/${encodeURIComponent(b.name)}` }, b.name),
              b.merged_at ? ' merged' : '',
              h('div', { class: 'muted fine' }, when(b.created_at)),
            ],
            'No branches yet.',
          )
        : null,
      releases
        ? list(
            'Deployments',
            '#/deployments',
            releases.deployments.slice(0, 5),
            (d) => [
              h('code', null, d.version),
              ' ',
              deploymentBadge(d.status),
              h('div', { class: 'muted fine' }, when(d.started_at)),
            ],
            'No deployment recorded yet.',
          )
        : null,
    ),
  );
}

/**
 * Each service in one tile (M4.4), from /admin/v1/observability/kpis: measured over 24 hours, or
 * read live. A figure with nothing behind it says so instead of showing zero.
 * @param {any} k
 */
function serviceTiles(k) {
  /** @param {string} title @param {string} sub */
  const label = (title, sub) => h('span', null, title, h('br'), h('small', { class: 'muted' }, sub));
  const n = (/** @type {number} */ v) => v.toLocaleString();
  const f = k.functions;
  const e = k.events;
  const d = k.database;
  return h(
    'section',
    { class: 'card service-tiles', 'aria-label': 'Services, last 24 hours' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Services (24 h)'),
      h('a', { href: '#/observability' }, 'Monitoring →'),
    ),
    h(
      'div',
      { class: 'stats compact' },
      stat(
        label(
          'Edge Functions',
          f.invocations ? `${n(f.errors)} errors · p95 ${fmtMetric(f.p95_ms, 'ms')}` : 'no invocations',
        ),
        n(f.invocations),
        f.invocations && f.errors / f.invocations > 0.05 ? 'bad' : undefined,
      ),
      stat(
        label(
          'Realtime connections',
          k.realtime.connections_peak === null ? 'not sampled yet' : `peak ${n(k.realtime.connections_peak)}`,
        ),
        k.realtime.connections_now === null ? '—' : n(k.realtime.connections_now),
      ),
      stat(
        label(
          'Webhook deliveries',
          `${e.deliveries_per_minute} a minute · ${n(e.queue_waiting)} waiting${e.failed_deliveries ? ` · ${n(e.failed_deliveries)} failed` : ''}`,
        ),
        n(e.deliveries),
        e.failed_deliveries ? 'warn' : undefined,
      ),
      stat(
        label('Workflow runs', e.workflow_failed ? `${n(e.workflow_failed)} failed` : 'none failed'),
        n(e.workflow_runs),
        e.workflow_failed ? 'warn' : undefined,
      ),
      stat(
        label('Sign-ins', `${n(k.auth.failed_sign_ins)} failed`),
        n(k.auth.sign_ins),
        k.auth.failed_sign_ins > k.auth.sign_ins && k.auth.failed_sign_ins > 10 ? 'warn' : undefined,
      ),
      stat(
        label(
          'Database cache hit',
          `${d.wraparound_percent === null ? '' : `wraparound ${d.wraparound_percent}%`}${
            d.replicas ? ` · replica lag ${bytes(d.replica_lag_bytes ?? 0)}` : ' · no replicas'
          }`,
        ),
        d.cache_hit_percent === null ? '—' : `${d.cache_hit_percent}%`,
        d.cache_hit_percent !== null && d.cache_hit_percent < 95 ? 'warn' : undefined,
      ),
    ),
  );
}
