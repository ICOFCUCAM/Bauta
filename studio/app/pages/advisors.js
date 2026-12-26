// @ts-check
/**
 * Advisors and Issues (gap batch 3): Security, Performance and Health advisors with error / warning
 * / info filters, the rule catalogue (turn a rule off, change its level), and an Issues inbox that
 * brings advisor findings, firing alerts and Sentinel together.
 */
import { api } from '../api.js';
import { empty, h, icon, linkify, pageHeader, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { reviewChange } from './database.js';

const TABS = /** @type {[string, string][]} */ ([
  ['security', 'Security'],
  ['performance', 'Performance'],
  ['indexes', 'Indexes'],
  ['health', 'Health'],
  ['rules', 'Rules'],
]);
const LEVELS = /** @type {[string, string][]} */ ([
  ['', 'All'],
  ['error', 'Errors'],
  ['warn', 'Warnings'],
  ['info', 'Info'],
]);
const LEVEL_LABEL = /** @type {Record<string, string>} */ ({ error: 'Error', warn: 'Warning', info: 'Info' });
const LEVEL_TONE = /** @type {Record<string, string>} */ ({ error: 'bad', warn: 'warn', info: '' });

const query = () => new URLSearchParams(location.hash.split('?')[1] ?? '');

/** #/advisors/~security, ~performance, ~indexes, ~health, ~rules. @param {string[]} params */
export async function advisorsPage(params) {
  const tab = TABS.some(([id]) => id === params[0]) ? params[0] : 'security';
  const tabs = h(
    'nav',
    { class: 'tabs', 'aria-label': 'Advisors' },
    TABS.map(([id, label]) =>
      h(
        'a',
        {
          href: `#/advisors/~${id}`,
          class: ['tab', id === tab && 'active'],
          'aria-current': id === tab ? 'page' : null,
        },
        label,
      ),
    ),
  );
  const body =
    tab === 'rules'
      ? await rulesView()
      : tab === 'indexes'
        ? await indexesView()
        : await findingsView(/** @type {any} */ (tab));
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Advisors',
      api.can('sql:write')
        ? h('button', { class: 'secondary', onclick: runNow }, icon('refresh'), ' Run checks now')
        : null,
      'Checks of your database, its security and its configuration, with the fix for each.',
    ),
    tabs,
    body,
  );
}

/** @param {any} s */
function suggestionCard(s) {
  const gain = s.measured
    ? h(
        'span',
        {
          class: ['badge', s.gain_percent >= 50 ? 'good' : ''],
          title:
            s.method === 'hypothetical' ? 'Measured with a hypothetical index (hypopg)' : 'Measured with a trial index',
        },
        `✓ ${s.gain_percent}% lower planner cost`,
      )
    : h('span', { class: 'badge' }, '? Gain not measured');
  const share = s.queries.reduce((/** @type {number} */ t, /** @type {any} */ q) => t + (q.share_percent ?? 0), 0);
  return h(
    'article',
    { class: 'card index-suggestion' },
    h(
      'header',
      { class: 'row' },
      h('h3', null, h('code', null, `${s.schema}.${s.table}`), ` (${s.columns.join(', ')})`),
      gain,
    ),
    h(
      'p',
      { class: 'muted' },
      `${s.rows.toLocaleString()} rows. `,
      share ? `The statements it helps take ${Math.round(share * 10) / 10}% of database time. ` : '',
      s.reason ?? '',
    ),
    h(
      'table',
      { class: 'grid' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, 'Statement'),
          h('th', null, 'Calls'),
          h('th', null, 'Cost now'),
          h('th', null, 'With the index'),
        ),
      ),
      h(
        'tbody',
        null,
        s.queries.map((/** @type {any} */ q) =>
          h(
            'tr',
            null,
            h('td', null, h('code', { class: 'fine' }, q.query)),
            h('td', null, q.calls ?? '—'),
            h('td', null, q.cost_before !== undefined ? Math.round(q.cost_before).toLocaleString() : '—'),
            h('td', null, q.cost_after !== undefined ? Math.round(q.cost_after).toLocaleString() : '—'),
          ),
        ),
      ),
    ),
    h('pre', { class: 'code' }, s.sql),
    h(
      'div',
      { class: 'row' },
      h(
        'button',
        {
          class: 'secondary small',
          onclick: () => navigator.clipboard?.writeText(s.sql).then(() => toast('Copied')),
        },
        'Copy',
      ),
      api.can('sql:write')
        ? h(
            'button',
            { class: 'small', onclick: () => reviewChange('Create the index', s.migration) },
            'Review and apply',
          )
        : null,
    ),
  );
}

/** Measured index suggestions from the workload, and for one query. */
async function indexesView() {
  let r = await api.get('/admin/v1/advisors/indexes');
  const out = h('div', { class: 'index-results', 'aria-live': 'polite' });
  const workload = h('div', { class: 'index-workload' });
  // A GET never builds an index; without hypopg, measuring builds trial indexes, so it waits for a click.
  const measureWorkload = async () => {
    try {
      r = await api.post('/admin/v1/advisors/indexes', { measure: true });
      showWorkload();
    } catch (e) {
      reportError(e);
    }
  };
  const showWorkload = () =>
    workload.replaceChildren(
      ...(r.suggestions.length
        ? [
            r.measure === 'none' && api.can('sql:read')
              ? h(
                  'div',
                  { class: 'row' },
                  h(
                    'p',
                    { class: 'fine muted' },
                    'Gains are not measured yet: hypopg is not installed, so measuring builds each index in a transaction that is rolled back. It locks writes to the table while it builds.',
                  ),
                  h('button', { onclick: measureWorkload }, 'Measure with trial indexes'),
                )
              : null,
            ...r.suggestions.map(suggestionCard),
          ]
        : r.source === 'none'
          ? []
          : [empty('No index would help the current workload.')]),
    );
  showWorkload();
  const area = /** @type {HTMLTextAreaElement} */ (
    h('textarea', {
      class: 'code',
      rows: 4,
      spellcheck: 'false',
      'aria-label': 'Query to analyse',
      placeholder: 'SELECT … FROM … WHERE …',
    })
  );
  const analyse = async () => {
    try {
      const x = await api.post('/admin/v1/advisors/indexes', { query: area.value });
      out.replaceChildren(
        ...(x.suggestions.length
          ? x.suggestions.map(suggestionCard)
          : [
              empty(
                x.skipped[0]?.reason ??
                  'No index would help this query: it uses an index already, or reads too few rows to matter.',
              ),
            ]),
      );
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    h(
      'p',
      { class: 'muted' },
      'BautaBase plans your slowest statements and finds full scans of tables filtered on columns. The planner cost with each index is measured with a hypothetical index (hypopg) when it is installed, or, when you ask, with a trial index in a transaction that is rolled back. Nothing is changed until you apply it.',
    ),
    r.source === 'none'
      ? h('p', { class: 'callout' }, r.skipped[0]?.reason)
      : h('p', { class: 'fine muted' }, `${r.analysed} statements analysed from pg_stat_statements.`),
    workload,
    api.can('sql:read')
      ? h(
          'section',
          { class: 'card' },
          h('h2', null, 'Analyse a query'),
          area,
          h('div', { class: 'row' }, h('button', { onclick: analyse }, 'Analyse')),
          out,
        )
      : null,
  );
}

async function runNow() {
  try {
    const x = await api.post('/admin/v1/database/advisor/run');
    toast(`${x.findings} findings: ${x.new} new, ${x.resolved} resolved`);
    await refresh();
  } catch (e) {
    reportError(e);
  }
}

/** @param {'security' | 'performance' | 'health'} type */
async function findingsView(type) {
  const q = query();
  const level = q.get('level') ?? '';
  const focus = q.get('key');
  const [found, health] = await Promise.all([
    api
      .get(`/admin/v1/advisors?type=${type}`)
      .catch((/** @type {any} */ e) => (type === 'health' ? { failed: e } : Promise.reject(e))),
    type === 'health' && api.can('metrics:read') ? api.get('/admin/v1/health').catch(() => null) : null,
  ]);
  // Findings live in the database: when it doesn't answer, the Health tab says so instead of failing.
  if (found.failed) {
    const ready = await fetch('/health/ready')
      .then((x) => x.json())
      .catch(() => null);
    return h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'callout bad', role: 'alert', 'data-part': 'database-down' },
        h('strong', null, 'The database is not answering. '),
        ready?.checks
          ? `Readiness: ${Object.entries(ready.checks)
              .map(([k, v]) => `${k} ${v ? 'ok' : 'failing'}`)
              .join(', ')}. `
          : '',
        'Findings cannot be loaded until it is back. ',
        h('a', { href: '#/observability/~logs?service=postgres' }, 'Database logs'),
      ),
      health?.checks
        ? h(
            'ul',
            { class: 'findings' },
            health.checks.map((/** @type {any} */ c) =>
              h(
                'li',
                { class: ['finding', c.status === 'fail' ? 'error' : c.status === 'warn' ? 'warn' : 'ok'] },
                h('strong', null, c.title),
              ),
            ),
          )
        : null,
    );
  }
  const r = found;
  const counts = r.counts[type];
  const all = /** @type {any[]} */ (r.findings);
  const open = all.filter((f) => !f.resolved_at && !f.dismissed_at && (!level || f.level === level));
  const dismissed = all.filter((f) => !f.resolved_at && f.dismissed_at);
  const resolved = all.filter((f) => f.resolved_at);

  const act = (/** @type {string} */ action, /** @type {string} */ key) => async () => {
    try {
      await api.post(`/admin/v1/database/advisor/${action}`, { key });
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const card = (/** @type {any} */ f) =>
    h(
      'li',
      {
        class: ['finding', f.level, f.key === focus && 'focus'],
        'data-kind': f.kind,
        id: f.key === focus ? 'focused-finding' : null,
      },
      h(
        'div',
        { class: 'row-between' },
        h(
          'div',
          null,
          h('span', { class: ['badge', LEVEL_TONE[f.level]] }, LEVEL_LABEL[f.level] ?? f.level),
          ' ',
          h('span', { class: 'badge' }, f.rule_title),
          f.new ? [' ', h('span', { class: 'badge good' }, 'new')] : null,
          ' ',
          h('strong', null, f.title),
        ),
        h(
          'div',
          { class: 'row-actions' },
          f.sql && !f.resolved_at && api.can('sql:write')
            ? h(
                'button',
                {
                  class: 'small',
                  onclick: async () => {
                    if (await reviewChange(f.title, f.sql)) await refresh();
                  },
                },
                'Fix…',
              )
            : null,
          f.resolved_at
            ? h('small', { class: 'good-text' }, `resolved ${when(f.resolved_at)}`)
            : api.can('sql:write')
              ? h(
                  'button',
                  { class: 'ghost small', onclick: act(f.dismissed_at ? 'restore' : 'dismiss', f.key) },
                  f.dismissed_at ? 'Restore' : 'Dismiss',
                )
              : null,
        ),
      ),
      f.detail ? h('p', { class: 'muted' }, linkify(f.detail)) : null,
      f.rule_description
        ? h('details', null, h('summary', null, 'Why this matters'), h('p', null, f.rule_description))
        : null,
      f.sql ? h('pre', { class: 'code' }, f.sql) : null,
      h('small', { class: 'muted' }, `First seen ${when(f.first_seen)}${f.object ? ` · ${f.object}` : ''}`),
    );
  if (focus) setTimeout(() => document.getElementById('focused-finding')?.scrollIntoView({ block: 'center' }), 0);

  const filter = h(
    'div',
    { class: 'segmented', role: 'tablist', 'aria-label': 'Level' },
    LEVELS.map(([id, label]) => {
      const n = id ? counts[id] : counts.error + counts.warn + counts.info;
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': String(id === level),
          onclick: () => {
            location.hash = `#/advisors/~${type}${id ? `?level=${id}` : ''}`;
          },
        },
        `${label} (${n})`,
      );
    }),
  );

  const healthChecks =
    health && health.checks
      ? h(
          'div',
          { class: 'card' },
          h('h2', null, 'Service health'),
          h(
            'ul',
            { class: 'findings' },
            health.checks.map((/** @type {any} */ c) =>
              h(
                'li',
                { class: ['finding', c.status === 'fail' ? 'error' : c.status === 'warn' ? 'warn' : 'ok'] },
                h(
                  'div',
                  { class: 'row-between' },
                  h(
                    'div',
                    null,
                    h(
                      'span',
                      { class: ['badge', c.status === 'fail' ? 'bad' : c.status === 'warn' ? 'warn' : 'good'] },
                      c.status === 'ok' ? 'OK' : c.status === 'fail' ? 'Failing' : 'Warning',
                    ),
                    ' ',
                    h('strong', null, c.title),
                  ),
                  c.link ? h('a', { href: c.link, class: 'small' }, 'Open') : null,
                ),
                c.detail ? h('p', { class: 'muted' }, linkify(c.detail)) : null,
              ),
            ),
          ),
        )
      : null;

  return h(
    'div',
    null,
    h(
      'div',
      { class: 'stats' },
      stat('Errors', counts.error, counts.error ? 'bad' : undefined),
      stat('Warnings', counts.warn, counts.warn ? 'warn' : undefined),
      stat('Info', counts.info),
      stat('Last run', r.last_run ? when(r.last_run.at) : 'never'),
    ),
    healthChecks,
    h('div', { class: 'toolbar' }, filter),
    open.length
      ? h('ul', { class: 'findings' }, open.map(card))
      : empty(level ? `No ${LEVEL_LABEL[level].toLowerCase()} findings.` : 'No problems found.'),
    dismissed.length ? [h('h2', null, 'Dismissed'), h('ul', { class: 'findings' }, dismissed.map(card))] : null,
    resolved.length ? [h('h2', null, 'Resolved this week'), h('ul', { class: 'findings' }, resolved.map(card))] : null,
  );
}

async function rulesView() {
  const rules = /** @type {any[]} */ (await api.get('/admin/v1/advisors/rules'));
  const editable = api.can('security:write');
  const save = async (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ body) => {
    try {
      await api.put(`/admin/v1/advisors/rules/${kind}`, body);
      toast('Rule saved. It applies from the next run.');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const section = (/** @type {string} */ type, /** @type {string} */ title) =>
    h(
      'div',
      { class: 'card' },
      h('h2', null, title),
      h(
        'div',
        { class: 'grid-wrap' },
        h(
          'table',
          { class: 'grid rules-grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['On', 'Rule', 'Level', 'Open'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            rules
              .filter((r) => r.type === type)
              .map((r) =>
                h(
                  'tr',
                  { 'data-rule': r.kind, class: r.enabled ? null : 'muted-row' },
                  h(
                    'td',
                    null,
                    h('input', {
                      type: 'checkbox',
                      role: 'switch',
                      class: 'switch',
                      checked: r.enabled,
                      disabled: !editable,
                      'aria-label': `${r.title} on`,
                      onchange: (/** @type {Event} */ e) =>
                        save(r.kind, {
                          enabled: /** @type {HTMLInputElement} */ (e.target).checked,
                          level: r.level === r.default_level ? null : r.level,
                        }),
                    }),
                  ),
                  h(
                    'td',
                    null,
                    h('strong', null, r.title),
                    h('p', { class: 'fine' }, r.description),
                    h('code', { class: 'fine' }, r.kind),
                  ),
                  h(
                    'td',
                    null,
                    h(
                      'select',
                      {
                        disabled: !editable || !r.enabled,
                        'aria-label': `${r.title} level`,
                        onchange: (/** @type {Event} */ e) => {
                          const v = /** @type {HTMLSelectElement} */ (e.target).value;
                          void save(r.kind, {
                            enabled: true,
                            level: !v || (!r.scaled && v === r.default_level) ? null : v,
                          });
                        },
                      },
                      // A scaled rule's findings take their level from what was found (a table's
                      // size, production or not): that is its default, and a fixed level overrides it.
                      r.scaled ? h('option', { value: '', selected: !r.level_override }, 'By finding (default)') : null,
                      ['error', 'warn', 'info'].map((l) =>
                        h(
                          'option',
                          { value: l, selected: r.scaled ? l === r.level_override : l === r.level },
                          `${LEVEL_LABEL[l]}${!r.scaled && l === r.default_level ? ' (default)' : ''}`,
                        ),
                      ),
                    ),
                  ),
                  h(
                    'td',
                    null,
                    r.open_findings
                      ? h('a', { href: `#/advisors/~${r.type}` }, String(r.open_findings))
                      : h('span', { class: 'muted' }, '0'),
                  ),
                ),
              ),
          ),
        ),
      ),
    );
  return h(
    'div',
    null,
    h(
      'p',
      { class: 'fine' },
      'Turn off a rule that does not apply to your project, or change how serious it is. Findings of a rule turned off leave the list at once.',
    ),
    section('security', 'Security rules'),
    section('performance', 'Performance rules'),
    section('health', 'Health rules'),
  );
}

// ---------------------------------------------------------------------------- issues

const SOURCE_LABEL = /** @type {Record<string, string>} */ ({
  advisor: 'Advisor',
  alert: 'Alert',
  sentinel_audit: 'Sentinel audit',
  sentinel_incident: 'Security incident',
});
const SEV_TONE = /** @type {Record<string, string>} */ ({ critical: 'bad', high: 'bad', medium: 'warn', low: '' });

const CATEGORY_LABEL = /** @type {Record<string, string>} */ ({
  security: 'Security',
  performance: 'Performance',
  health: 'Health',
});

/** #/issues: everything that needs attention, by category and source. */
export async function issuesPage() {
  const category = query().get('category') ?? '';
  const source = query().get('source') ?? '';
  const r = await api.get('/admin/v1/issues', category ? { category } : undefined);
  const open = /** @type {any[]} */ (r.open).filter((i) => !source || i.source === source);
  /** @param {Record<string, string>} patch */
  const href = (patch) => {
    const next = new URLSearchParams({ category, source, ...patch });
    for (const [k, v] of [...next.entries()]) if (!v) next.delete(k);
    const qs = next.toString();
    return `#/issues${qs ? `?${qs}` : ''}`;
  };
  const row = (/** @type {any} */ i) =>
    h(
      'li',
      {
        class: [
          'finding',
          i.severity === 'critical' || i.severity === 'high' ? 'error' : i.severity === 'medium' ? 'warn' : 'info',
        ],
        'data-issue': i.id,
      },
      h(
        'div',
        { class: 'row-between' },
        h(
          'div',
          null,
          h('span', { class: ['badge', SEV_TONE[i.severity]] }, i.severity),
          ' ',
          h('span', { class: 'badge' }, CATEGORY_LABEL[i.category] ?? i.category),
          ' ',
          h('span', { class: 'badge' }, SOURCE_LABEL[i.source] ?? i.source),
          ' ',
          h('a', { class: 'issue-title', href: `#/issues/${encodeURIComponent(i.id)}` }, h('strong', null, i.title)),
        ),
        h(
          'div',
          { class: 'row-actions' },
          i.resolved_at ? h('small', { class: 'good-text' }, `resolved ${when(i.resolved_at)}`) : null,
          h('a', { class: 'button ghost small', href: i.link }, 'Open'),
        ),
      ),
      i.detail ? h('p', { class: 'muted' }, linkify(i.detail)) : null,
      i.fix && !i.resolved_at
        ? h('details', null, h('summary', null, 'How to fix'), h('pre', { class: 'code' }, i.fix))
        : null,
      i.since ? h('small', { class: 'muted' }, `Since ${when(i.since)}`) : null,
    );
  const sources = ['', 'advisor', 'alert', 'sentinel_audit', 'sentinel_incident'];
  const total = Object.values(/** @type {Record<string, number>} */ (r.by_category)).reduce((a, b) => a + b, 0);
  /** @param {string[]} items @param {string} current @param {string} label @param {(v: string) => string} name @param {(v: string) => string} link */
  const tabs = (items, current, label, name, link) =>
    h(
      'div',
      { class: 'segmented', role: 'tablist', 'aria-label': label },
      items.map((v) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': String(v === current),
            onclick: () => {
              location.hash = link(v);
            },
          },
          name(v),
        ),
      ),
    );
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Issues',
      null,
      'Advisor findings, firing alerts and security problems that need attention, in one place.',
    ),
    h(
      'div',
      { class: 'stats' },
      stat('Open', r.counts.open, r.counts.open ? 'warn' : undefined),
      stat('Critical', r.counts.critical, r.counts.critical ? 'bad' : undefined),
      stat('High', r.counts.high, r.counts.high ? 'bad' : undefined),
      stat('Medium', r.counts.medium),
    ),
    h(
      'div',
      { class: 'toolbar' },
      tabs(
        ['', 'security', 'performance', 'health'],
        category,
        'Category',
        (v) => (v ? `${CATEGORY_LABEL[v]} · ${r.by_category[v]}` : `All · ${total}`),
        (v) => href({ category: v }),
      ),
      tabs(
        sources,
        source,
        'Source',
        (v) => (v ? SOURCE_LABEL[v] : 'All sources'),
        (v) => href({ source: v }),
      ),
    ),
    open.length
      ? h('ul', { class: 'findings' }, open.map(row))
      : empty(category ? `No ${category} issues need attention.` : 'Nothing needs attention.'),
    r.resolved.length
      ? [h('h2', null, 'Resolved this week'), h('ul', { class: 'findings' }, r.resolved.map(row))]
      : null,
  );
}

/** #/issues/:id: one issue, its history and earlier occurrences. @param {string[]} params */
export async function issuePage(params) {
  const id = params[0] ?? '';
  const i = await api.get(`/admin/v1/issues/${encodeURIComponent(id)}`);
  const status = i.resolved_at ? 'resolved' : i.dismissed_at ? 'dismissed' : 'open';
  return h(
    'div',
    { class: 'page' },
    h('p', null, h('a', { href: `#/issues?category=${i.category}` }, '← Issues')),
    pageHeader(i.title, h('a', { class: 'button secondary', href: i.link }, 'Open where it comes from'), [
      h('span', { class: ['badge', SEV_TONE[i.severity]] }, i.severity),
      ' ',
      h('span', { class: 'badge' }, CATEGORY_LABEL[i.category] ?? i.category),
      ' ',
      h('span', { class: 'badge' }, SOURCE_LABEL[i.source] ?? i.source),
      ' ',
      h('span', { class: ['badge', status === 'open' ? 'warn' : 'good'] }, status),
    ]),
    h(
      'div',
      { class: 'stats' },
      stat('First seen', when(i.first_seen)),
      stat('Last seen', when(i.last_seen)),
      stat(i.source === 'sentinel_incident' ? 'Events' : 'Occurrences', i.occurrences),
      stat('Resolved', i.resolved_at ? when(i.resolved_at) : '—', i.resolved_at ? 'good' : undefined),
    ),
    h(
      'div',
      { class: 'grid-2' },
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'What it is'),
        i.detail ? h('p', null, linkify(i.detail)) : null,
        i.rule?.description ? h('p', { class: 'muted' }, i.rule.description) : null,
        i.object ? h('p', { class: 'fine' }, 'Object: ', h('code', null, i.object)) : null,
        i.fix ? [h('h3', null, 'How to fix'), h('pre', { class: 'code' }, i.fix)] : null,
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'History'),
        h(
          'ol',
          { class: 'timeline', 'aria-label': 'History' },
          /** @type {any[]} */ (i.history).map((e) =>
            h(
              'li',
              null,
              h('time', { datetime: e.at, title: new Date(e.at).toLocaleString() }, when(e.at)),
              ' ',
              h('strong', null, e.event),
              e.detail ? h('div', { class: 'muted' }, linkify(e.detail)) : null,
            ),
          ),
        ),
      ),
    ),
    i.related?.length
      ? h(
          'section',
          { class: 'card' },
          h('h2', null, 'Every time this alert fired'),
          h(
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
                  ['Started', 'Resolved', 'Peak', 'Message'].map((x) => h('th', null, x)),
                ),
              ),
              h(
                'tbody',
                null,
                /** @type {any[]} */ (i.related).map((x) =>
                  h(
                    'tr',
                    { class: x.id === i.id ? 'current' : '' },
                    h('td', null, h('a', { href: `#/issues/${encodeURIComponent(x.id)}` }, when(x.started_at))),
                    h('td', null, x.resolved_at ? when(x.resolved_at) : h('span', { class: 'badge warn' }, 'firing')),
                    h('td', null, x.peak_value === null ? '—' : String(Math.round(x.peak_value * 100) / 100)),
                    h('td', null, x.message),
                  ),
                ),
              ),
            ),
          ),
        )
      : null,
  );
}
