// @ts-check
/**
 * Sentinel operations (design 12): rule stages and the simulator, false-positive exceptions,
 * incidents, posture-score history, rule-feed health and coverage.
 */
import { api } from '../api.js';
import { barChart } from '../charts.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, replace, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/** Tabs shared by the Security pages. @param {'overview' | 'rules' | 'incidents' | 'history'} active */
export function securityTabs(active) {
  /** @type {[string, string, string][]} */
  const tabs = [
    ['overview', 'Overview', '#/security'],
    ['rules', 'Rules', '#/security/~rules'],
    ['incidents', 'Incidents', '#/security/~incidents'],
    ['history', 'Posture history', '#/security/~history'],
  ];
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'Security' },
    tabs.map(([id, label, href]) =>
      h('a', { href, class: ['tab', id === active && 'active'], 'aria-current': id === active ? 'page' : null }, label),
    ),
  );
}

/** Download a server export with the signed-in credential. @param {string} path @param {Record<string, any>} query @param {string} name */
export async function download(path, query, name) {
  try {
    const blob = await api.request('GET', path, { query, as: 'blob' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (e) {
    reportError(e);
  }
}

/** Mark a rule event as a false positive, optionally with a narrow exception. @param {any} e */
export async function falsePositive(e) {
  const path = String(e.path ?? '/').split('?')[0];
  const v = await formDialog(
    `Not an attack: ${e.rule_id}`,
    [
      {
        name: 'note',
        label: 'Why is this legitimate?',
        required: true,
        placeholder: 'e.g. docs pages contain shell examples',
      },
      {
        name: 'exception',
        label: 'Stop this rule from firing',
        type: 'select',
        options: [`under ${path}`, `for ${e.ip}`, 'nowhere (just record it)'],
        value: `under ${path}`,
      },
      { name: 'days', label: 'Exception lasts (days, empty = until removed)', type: 'number', value: 90 },
      { name: 'unblock', label: `Lift the block on ${e.ip} if there is one`, type: 'checkbox', value: true },
    ],
    'Mark as false positive',
  );
  if (!v) return;
  try {
    const exception = v.exception.startsWith('under') ? 'path' : v.exception.startsWith('for') ? 'ip' : undefined;
    const r = await api.post(`/sentinel/v1/events/${e.id}/false-positive`, {
      note: v.note,
      exception,
      ...(exception && v.days && { expires_in_days: Number(v.days) }),
      unblock: v.unblock,
    });
    toast(
      r.exception
        ? `Exception added: ${r.rule_id} ${r.exception.path_prefix ? `under ${r.exception.path_prefix}` : `for ${r.exception.ip}`}`
        : 'Recorded as a false positive',
    );
    refresh();
  } catch (err) {
    reportError(err);
  }
}

/** @param {string[]} params */
export async function securityOpsPage(params) {
  const [tab, id] = params;
  if (tab === 'rules') return rulesPage();
  if (tab === 'incidents') return id ? incidentPage(id) : incidentsPage();
  return historyPage();
}

const MODE_TONE = { enforce: 'good', observe: 'warn', off: 'bad' };

async function rulesPage() {
  const [rules, exceptions, coverage] = await Promise.all([
    api.get('/sentinel/v1/rules'),
    api.get('/sentinel/v1/exceptions'),
    api.get('/sentinel/v1/coverage'),
  ]);
  const canWrite = api.can('sentinel:write');
  /** @param {string} id @param {string} mode */
  const setMode = async (id, mode) => {
    if (
      mode !== 'enforce' &&
      !(await confirmDialog(
        mode === 'off'
          ? `Switch ${id} off? It stops being evaluated.`
          : `Put ${id} in observe mode? Its matches are logged but never block.`,
        mode === 'off' ? 'Switch off' : 'Observe',
      ))
    )
      return;
    try {
      await api.put(`/sentinel/v1/rules/${id}/mode`, { mode });
      toast(`${id}: ${mode}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  /** @param {string} id */
  const rollback = async (id) => {
    try {
      const r = await api.post(`/sentinel/v1/rules/${id}/rollback`);
      toast(`${id} back to ${r.mode}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  /** @param {string} id */
  const simulateExisting = (id) => simulate({ rule_id: id }, id);

  const feed = rules.feed.health;
  return h(
    'div',
    null,
    pageHeader(
      'Security',
      canWrite ? h('button', { onclick: () => proposeRule() }, icon('plus'), 'Propose a rule') : null,
      'Rules move through stages: observe (log only), enforce, and back',
    ),
    securityTabs('rules'),
    h(
      'section',
      { class: 'stats compact' },
      h(
        'div',
        { class: ['stat', coverage.missed.length ? 'warn' : 'good'] },
        h('div', { class: 'stat-value' }, `${coverage.detection_rate}%`),
        h('div', { class: 'stat-label' }, `coverage · ${coverage.detected}/${coverage.attacks} known attacks`),
      ),
      h(
        'div',
        { class: ['stat', coverage.false_positives.length ? 'bad' : ''] },
        h('div', { class: 'stat-value' }, String(coverage.false_positives.length)),
        h('div', { class: 'stat-label' }, `of ${coverage.benign} known-good requests blocked`),
      ),
      h(
        'div',
        { class: ['stat', feed.status === 'ok' ? 'good' : feed.status === 'not_configured' ? '' : 'bad'] },
        h('div', { class: 'stat-value' }, feed.status.replace('_', ' ')),
        h(
          'div',
          { class: 'stat-label' },
          feed.status === 'not_configured'
            ? 'rule feed (bundled and custom rules only)'
            : `rule feed${feed.version ? ` ${feed.version}` : ''}${feed.last_success_at ? ` · checked ${when(feed.last_success_at)}` : ''}`,
        ),
      ),
    ),
    coverage.missed.length
      ? h(
          'div',
          { class: 'callout warn' },
          h('strong', null, 'Not detected: '),
          coverage.missed
            .map(
              (/** @type {any} */ m) => `${m.expected_rule ?? m.category}${m.observed_only ? ' (observe mode)' : ''}`,
            )
            .join(', '),
        )
      : null,
    feed.error ? h('div', { class: 'callout bad' }, h('strong', null, 'Rule feed: '), feed.error) : null,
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
            ['Rule', 'Category', 'Severity', 'Source', 'Stage', 'False positives', ''].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          rules.rules.map((/** @type {any} */ r) =>
            h(
              'tr',
              null,
              h('td', null, h('code', null, r.id), h('div', { class: 'muted fine' }, r.description)),
              h('td', null, r.category),
              h('td', { class: 'num' }, String(r.severity)),
              h('td', null, r.source),
              h(
                'td',
                null,
                h('span', { class: ['badge', /** @type {any} */ (MODE_TONE)[r.mode]] }, r.mode),
                r.mode_changed_at ? h('div', { class: 'muted fine' }, when(r.mode_changed_at)) : null,
              ),
              h(
                'td',
                null,
                r.false_positives ? `${r.false_positives}` : '—',
                r.exceptions
                  ? h('span', { class: 'muted' }, ` · ${r.exceptions} exception${r.exceptions === 1 ? '' : 's'}`)
                  : null,
              ),
              h(
                'td',
                { class: 'row-actions' },
                h('button', { class: 'ghost small', onclick: () => simulateExisting(r.id) }, 'Simulate'),
                canWrite
                  ? [
                      r.mode !== 'enforce'
                        ? h('button', { class: 'secondary small', onclick: () => setMode(r.id, 'enforce') }, 'Enforce')
                        : null,
                      r.mode !== 'observe'
                        ? h('button', { class: 'ghost small', onclick: () => setMode(r.id, 'observe') }, 'Observe')
                        : null,
                      r.mode !== 'off'
                        ? h('button', { class: 'danger-ghost small', onclick: () => setMode(r.id, 'off') }, 'Off')
                        : null,
                      r.previous_mode
                        ? h(
                            'button',
                            { class: 'ghost small', onclick: () => rollback(r.id) },
                            `Back to ${r.previous_mode}`,
                          )
                        : null,
                    ]
                  : null,
              ),
            ),
          ),
        ),
      ),
    ),
    h('h2', null, `False-positive exceptions (${exceptions.length})`),
    exceptions.length === 0
      ? empty('None. Mark an event as "Not an attack" on the Overview tab to add one for a single path or IP.')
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
                ['Rule', 'Scope', 'Why', 'By', 'Expires', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              exceptions.map((/** @type {any} */ x) =>
                h(
                  'tr',
                  { class: x.expired ? 'muted' : null },
                  h('td', null, h('code', null, x.rule_id)),
                  h(
                    'td',
                    null,
                    x.path_prefix ? ['under ', h('code', null, x.path_prefix)] : null,
                    x.ip ? ['from ', h('code', null, x.ip)] : null,
                  ),
                  h('td', null, x.note),
                  h('td', null, x.created_by ?? '—', h('div', { class: 'muted fine' }, when(x.created_at))),
                  h('td', null, x.expired ? 'expired' : x.expires_at ? when(x.expires_at) : 'never'),
                  h(
                    'td',
                    null,
                    canWrite
                      ? h(
                          'button',
                          {
                            class: 'danger-ghost small',
                            onclick: async () => {
                              if (
                                !(await confirmDialog(
                                  `Remove this exception? ${x.rule_id} fires again ${x.path_prefix ? `under ${x.path_prefix}` : `for ${x.ip}`}.`,
                                  'Remove',
                                ))
                              )
                                return;
                              try {
                                await api.del(`/sentinel/v1/exceptions/${x.id}`);
                                toast('Exception removed');
                                refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Remove',
                        )
                      : null,
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

/** Propose a custom rule: simulate it over recorded traffic, then add it in observe mode. */
async function proposeRule() {
  const v = await formDialog(
    'Propose a rule',
    [
      {
        name: 'id',
        label: 'Rule id',
        required: true,
        placeholder: 'block-legacy-param',
        hint: 'Same id as a bundled rule overrides it',
      },
      {
        name: 'pattern',
        label: 'Pattern (regular expression, case-insensitive)',
        required: true,
        placeholder: '\\blegacy\\b',
      },
      {
        name: 'targets',
        label: 'Look in',
        type: 'select',
        options: ['query', 'path', 'body', 'headers', 'ua', 'query,body', 'path,query'],
        value: 'query',
      },
      { name: 'severity', label: 'Severity (1–5; 5 blocks on its own)', type: 'number', value: 3 },
      { name: 'category', label: 'Category', value: 'custom' },
      { name: 'description', label: 'Description', placeholder: 'What this catches' },
    ],
    'Simulate',
  );
  if (!v) return;
  const rule = {
    id: v.id,
    pattern: v.pattern,
    targets: v.targets.split(','),
    severity: Number(v.severity),
    category: v.category,
    description: v.description,
  };
  await simulate({ rule }, v.id, rule);
}

/**
 * Run a rule over recorded traffic and show the result; for a proposed rule, offer to add it in
 * observe mode. @param {Record<string, unknown>} body @param {string} id @param {any} [proposed]
 */
async function simulate(body, id, proposed) {
  let r;
  try {
    r = await api.post('/sentinel/v1/rules/simulate', { ...body, hours: 24 * 7 });
  } catch (e) {
    return reportError(e);
  }
  await dialog(`Simulation: ${id}`, (close) =>
    h(
      'div',
      { class: 'stack' },
      h(
        'p',
        null,
        `Over the last ${r.hours / 24} days, ${r.matched} of ${r.requests_checked.toLocaleString()} recorded requests matched (${r.match_rate}%) from ${r.distinct_ips} address${r.distinct_ips === 1 ? '' : 'es'}. `,
        r.previously_allowed
          ? h('strong', null, `${r.previously_allowed} of them succeeded before: real users may be affected.`)
          : null,
      ),
      r.not_replayable.length
        ? h(
            'p',
            { class: 'muted fine' },
            `Request ${r.not_replayable.join(' and ')} aren't logged, so this rule's ${r.not_replayable.join('/')} matches can't be replayed. Use observe mode to see them.`,
          )
        : null,
      r.samples.length
        ? h(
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
                  ['When', 'Request', 'Status', 'IP'].map((x) => h('th', null, x)),
                ),
              ),
              h(
                'tbody',
                null,
                r.samples
                  .slice(0, 20)
                  .map((/** @type {any} */ s) =>
                    h(
                      'tr',
                      null,
                      h('td', null, when(s.at)),
                      h('td', null, h('code', null, `${s.method} ${s.path}`)),
                      h('td', null, String(s.status ?? '—')),
                      h('td', null, h('code', null, s.ip ?? '—')),
                    ),
                  ),
              ),
            ),
          )
        : empty('No recorded request matches.'),
      h(
        'footer',
        null,
        h('button', { type: 'button', class: 'secondary', onclick: () => close() }, 'Close'),
        proposed && api.can('sentinel:write')
          ? h(
              'button',
              {
                onclick: async () => {
                  try {
                    await api.post('/sentinel/v1/rules', proposed);
                    await api.put(`/sentinel/v1/rules/${proposed.id}/mode`, { mode: 'observe' });
                    toast(`${proposed.id} added in observe mode`);
                    close();
                    refresh();
                  } catch (e) {
                    reportError(e);
                  }
                },
              },
              'Add in observe mode',
            )
          : null,
      ),
    ),
  );
}

const STATUS_TONE = { open: 'bad', investigating: 'warn', contained: 'accent', resolved: 'good' };

async function incidentsPage() {
  const list = await api.get('/sentinel/v1/incidents');
  const open = async () => {
    const v = await formDialog(
      'Open an incident',
      [
        { name: 'title', label: 'Title', required: true, placeholder: 'Credential stuffing against sign-in' },
        { name: 'severity', label: 'Severity (1–5)', type: 'number', value: 3 },
        { name: 'ip', label: 'Attach recent events from IP (optional)' },
        { name: 'summary', label: 'Summary', type: 'textarea' },
      ],
      'Open incident',
    );
    if (!v) return;
    try {
      const inc = await api.post('/sentinel/v1/incidents', {
        ...v,
        severity: Number(v.severity),
        ip: v.ip || undefined,
      });
      location.hash = `#/security/~incidents/${inc.id}`;
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      'Security',
      api.can('sentinel:write') ? h('button', { onclick: open }, icon('plus'), 'Open incident') : null,
      'Investigate attacks: evidence, notes, containment and closure',
    ),
    securityTabs('incidents'),
    list.length === 0
      ? empty('No incidents. Open one from here or from an attacker on the Overview tab.')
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
                ['#', 'Title', 'Severity', 'Status', 'Events', 'Opened', 'Updated'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              list.map((/** @type {any} */ i) =>
                h(
                  'tr',
                  { class: 'clickable', onclick: () => (location.hash = `#/security/~incidents/${i.id}`) },
                  h('td', null, String(i.id)),
                  h('td', null, h('a', { href: `#/security/~incidents/${i.id}` }, i.title)),
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      { class: ['badge', i.severity >= 4 ? 'bad' : i.severity >= 3 ? 'warn' : ''] },
                      String(i.severity),
                    ),
                  ),
                  h('td', null, h('span', { class: ['badge', /** @type {any} */ (STATUS_TONE)[i.status]] }, i.status)),
                  h('td', { class: 'num' }, String(i.events)),
                  h('td', null, when(i.created_at)),
                  h('td', null, when(i.updated_at)),
                ),
              ),
            ),
          ),
        ),
  );
}

/** @param {string} id */
async function incidentPage(id) {
  const inc = await api.get(`/sentinel/v1/incidents/${id}`);
  const canWrite = api.can('sentinel:write');
  const setStatus = async (/** @type {string} */ status) => {
    try {
      await api.patch(`/sentinel/v1/incidents/${id}`, { status });
      toast(`Incident ${status}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const noteBox = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { rows: 3, placeholder: 'What did you find or do?', 'aria-label': 'Note' })
  );
  const ips = [
    ...new Set(inc.events.map((/** @type {any} */ e) => e.ip).filter((/** @type {string} */ ip) => ip && ip !== '-')),
  ];
  const next = { open: 'investigating', investigating: 'contained', contained: 'resolved' };
  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/security/~incidents' }, '← All incidents')),
    pageHeader(
      `#${inc.id} ${inc.title}`,
      [
        h(
          'button',
          {
            class: 'secondary',
            onclick: () => download(`/sentinel/v1/incidents/${id}/export`, {}, `incident-${id}.json`),
          },
          'Export',
        ),
        canWrite && /** @type {any} */ (next)[inc.status]
          ? h(
              'button',
              { onclick: () => setStatus(/** @type {any} */ (next)[inc.status]) },
              `Mark ${/** @type {any} */ (next)[inc.status]}`,
            )
          : null,
        canWrite && inc.status === 'resolved'
          ? h('button', { class: 'secondary', onclick: () => setStatus('investigating') }, 'Reopen')
          : null,
      ],
      h(
        'span',
        null,
        h('span', { class: ['badge', /** @type {any} */ (STATUS_TONE)[inc.status]] }, inc.status),
        ` · severity ${inc.severity} · opened by ${inc.created_by ?? '—'} ${when(inc.created_at)}`,
      ),
    ),
    inc.summary ? h('p', null, inc.summary) : null,
    h(
      'section',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Timeline'),
        h(
          'ul',
          { class: 'timeline' },
          inc.notes.map((/** @type {any} */ n) =>
            h(
              'li',
              { class: n.kind },
              h('div', { class: 'muted fine' }, `${when(n.at)} · ${n.author ?? '—'} · ${n.kind}`),
              h('div', null, n.body),
            ),
          ),
        ),
        canWrite
          ? h(
              'div',
              { class: 'stack' },
              noteBox,
              h(
                'button',
                {
                  class: 'secondary',
                  onclick: async () => {
                    if (!noteBox.value.trim()) return;
                    try {
                      await api.post(`/sentinel/v1/incidents/${id}/notes`, { body: noteBox.value });
                      refresh();
                    } catch (e) {
                      reportError(e);
                    }
                  },
                },
                'Add note',
              ),
            )
          : null,
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Containment'),
        ips.length === 0
          ? h('p', { class: 'muted' }, 'No addresses in the evidence yet.')
          : h(
              'ul',
              { class: 'plain' },
              ips.map((ip) =>
                h(
                  'li',
                  { class: 'row-between' },
                  h('code', null, ip),
                  canWrite
                    ? h(
                        'button',
                        {
                          class: 'warn small',
                          onclick: async () => {
                            if (!(await confirmDialog(`Block ${ip} for 24 hours? Recorded in this incident.`, 'Block')))
                              return;
                            try {
                              await api.post(`/sentinel/v1/incidents/${id}/actions`, {
                                action: 'block_ip',
                                ip,
                                seconds: 86400,
                              });
                              toast(`${ip} blocked`);
                              refresh();
                            } catch (e) {
                              reportError(e);
                            }
                          },
                        },
                        'Block 24h',
                      )
                    : null,
                ),
              ),
            ),
      ),
    ),
    h('h2', null, `Evidence (${inc.events.length} events)`),
    inc.events.length === 0
      ? empty('No events attached.')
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
                ['When', 'IP', 'Kind', 'Rule', 'Severity', 'Request'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              inc.events.map((/** @type {any} */ e) =>
                h(
                  'tr',
                  null,
                  h('td', null, when(e.at)),
                  h('td', null, h('code', null, e.ip)),
                  h('td', null, e.kind),
                  h('td', null, e.rule_id ?? '—'),
                  h('td', { class: 'num' }, String(e.severity)),
                  h('td', null, h('code', null, `${e.method ?? ''} ${e.path ?? ''}`)),
                ),
              ),
            ),
          ),
        ),
  );
}

async function historyPage() {
  const hist = await api.get('/sentinel/v1/audit/history', { days: 90 });
  const latest = hist.runs.at(-1);
  const body = h('div');
  const run = async () => {
    try {
      const r = await api.post('/sentinel/v1/audit/run');
      toast(`Audit recorded: score ${r.score}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  replace(
    body,
    hist.runs.length
      ? barChart(
          'Posture score',
          hist.runs.map((/** @type {any} */ r) => ({
            label: new Date(r.at).toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            }),
            value: r.score,
          })),
          (n) => `${n}/100`,
        )
      : empty('No recorded audits yet. They are recorded on schedule, or now with "Run audit".'),
  );
  /** @param {any[]} list @param {string} title @param {string} tone */
  const findingList = (list, title, tone) =>
    list.length
      ? h(
          'div',
          null,
          h('h3', null, title),
          h(
            'ul',
            { class: 'findings' },
            list.map((f) =>
              h('li', null, h('span', { class: ['badge', tone] }, f.level), ' ', h('strong', null, f.title)),
            ),
          ),
        )
      : null;
  return h(
    'div',
    null,
    pageHeader(
      'Security',
      api.can('sentinel:write') ? h('button', { onclick: run }, icon('refresh'), 'Run audit') : null,
      `The posture audit runs every ${Math.round(hist.interval_seconds / 60)} minutes; each run is kept`,
    ),
    securityTabs('history'),
    h(
      'section',
      { class: 'stats compact' },
      h(
        'div',
        { class: ['stat', latest ? (latest.score >= 90 ? 'good' : latest.score >= 70 ? 'warn' : 'bad') : ''] },
        h('div', { class: 'stat-value' }, latest ? `${latest.score}` : '—'),
        h('div', { class: 'stat-label' }, 'posture score (of 100)'),
      ),
      hist.changes
        ? h(
            'div',
            { class: ['stat', hist.changes.score_change < 0 ? 'bad' : hist.changes.score_change > 0 ? 'good' : ''] },
            h(
              'div',
              { class: 'stat-value' },
              `${hist.changes.score_change > 0 ? '+' : ''}${hist.changes.score_change}`,
            ),
            h('div', { class: 'stat-label' }, `since ${when(hist.changes.since)}`),
          )
        : null,
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'stat-value' }, String(hist.runs.length)),
        h('div', { class: 'stat-label' }, 'audits in 90 days'),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      body,
      h('p', { class: 'fine' }, 'Score: 100, minus 25 per critical, 10 per high, 4 per medium and 1 per low finding.'),
    ),
    hist.changes && (hist.changes.new.length || hist.changes.resolved.length)
      ? h(
          'section',
          { class: 'card' },
          h('h2', null, 'Since the previous audit'),
          findingList(hist.changes.new, 'New findings', 'bad'),
          findingList(hist.changes.resolved, 'Resolved', 'good'),
        )
      : null,
  );
}
