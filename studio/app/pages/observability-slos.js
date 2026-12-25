// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, linkify, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/** Bucket bounds latency SLOs can use (the request histogram's). */
const LATENCY_BOUNDS = ['25', '50', '100', '250', '500', '1000', '2500', '5000'];

const pct = (/** @type {number | null} */ v, digits = 3) =>
  v === null || v === undefined ? '—' : `${v.toFixed(digits)}%`;
const burn = (/** @type {number | null} */ v) => (v === null || v === undefined ? '—' : `${v}×`);

/** Budget left as a bar: green while most is left, amber under a quarter, red when spent. */
function budgetBar(/** @type {number | null} */ left) {
  if (left === null || left === undefined) return h('span', { class: 'muted' }, 'no requests yet');
  const shown = Math.max(0, Math.min(1, left));
  const tone = left <= 0 ? 'bad' : left < 0.25 ? 'warn' : 'ok';
  return h(
    'span',
    { class: 'budget', title: `${Math.round(left * 1000) / 10}% of the error budget left` },
    h(
      'span',
      {
        class: 'meter',
        role: 'meter',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(Math.round(shown * 100)),
      },
      h('span', { class: tone, style: `width:${Math.round(shown * 100)}%` }),
    ),
    ' ',
    left <= 0 ? h('strong', { class: 'bad-text' }, 'spent') : `${Math.round(left * 1000) / 10}% left`,
  );
}

async function sloForm(/** @type {any} */ cur) {
  const v = await formDialog(
    cur ? `Change ${cur.name}` : 'New SLO',
    [
      { name: 'name', label: 'Name', value: cur?.name ?? '', required: true, placeholder: 'REST API availability' },
      {
        name: 'kind',
        label: 'Kind',
        type: 'select',
        options: ['availability', 'latency'],
        value: cur?.kind ?? 'availability',
        hint: 'Availability: not a server error (5xx). Latency: answered within the bound below.',
      },
      {
        name: 'objective',
        label: 'Objective (% good)',
        type: 'number',
        step: '0.001',
        value: cur?.objective ?? 99.9,
        required: true,
      },
      {
        name: 'latency_ms',
        label: 'Latency bound (ms, latency SLOs)',
        type: 'select',
        options: LATENCY_BOUNDS,
        value: String(cur?.latency_ms ?? 500),
      },
      {
        name: 'service',
        label: 'Service (empty for all)',
        value: cur?.service ?? '',
        placeholder: 'rest, auth, storage, functions…',
      },
      {
        name: 'route_prefix',
        label: 'Routes starting with (optional)',
        value: cur?.route_prefix ?? '',
        placeholder: '/rest/v1/orders',
      },
      { name: 'window_days', label: 'Window (days)', type: 'number', value: cur?.window_days ?? 28 },
      {
        name: 'runbook_url',
        label: 'Runbook link (optional)',
        value: cur?.runbook_url ?? '',
        placeholder: 'https://…',
      },
      { name: 'description', label: 'Description', type: 'textarea', rows: 2, value: cur?.description ?? '' },
    ],
    cur ? 'Save' : 'Create',
  );
  if (!v) return;
  const body = {
    name: v.name,
    kind: v.kind,
    objective: Number(v.objective),
    ...(v.kind === 'latency' ? { latency_ms: Number(v.latency_ms) } : {}),
    service: v.service.trim() || null,
    route_prefix: v.route_prefix.trim() || null,
    window_days: Number(v.window_days),
    runbook_url: v.runbook_url.trim() || null,
    description: v.description,
  };
  try {
    if (cur) await api.patch(`/admin/v1/slos/${cur.id}`, body);
    else await api.post('/admin/v1/slos', body);
    refresh();
  } catch (e) {
    reportError(e);
  }
}

/** The SLO tab: each objective with its SLI, budget left and burn rates. */
export async function slosSection(/** @type {Node} */ header, /** @type {Node} */ tabsNav) {
  const slos = await api.get('/admin/v1/slos');
  return h(
    'div',
    null,
    header,
    tabsNav,
    h(
      'div',
      { class: 'toolbar' },
      h(
        'p',
        { class: 'muted' },
        'Measured from the request counts every server records. The error budget is the share of requests allowed to fail over the window; a burn rate of 1× spends it exactly over the window.',
      ),
      h('button', { onclick: () => sloForm(null) }, icon('plus'), 'New SLO'),
    ),
    slos.length
      ? h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['SLO', 'Objective', 'Measured', 'Error budget', 'Burn 1h', 'Burn 6h', 'Burn 3d', ''].map((x) =>
                h('th', null, x),
              ),
            ),
          ),
          h(
            'tbody',
            null,
            slos.map((/** @type {any} */ s) =>
              h(
                'tr',
                null,
                h(
                  'td',
                  null,
                  h('strong', null, s.name),
                  h(
                    'small',
                    { class: 'muted' },
                    ` ${s.kind === 'latency' ? `≤ ${s.latency_ms} ms` : 'no 5xx'} · ${s.service ?? 'all services'}${s.route_prefix ? ` ${s.route_prefix}*` : ''} · ${s.window_days} d`,
                  ),
                  s.enabled ? null : h('span', { class: 'badge' }, 'off'),
                ),
                h('td', null, pct(s.objective)),
                h(
                  'td',
                  null,
                  h('span', { class: s.status.met === false ? 'bad-text' : '' }, pct(s.status.sli)),
                  h('small', { class: 'muted' }, ` of ${s.status.total}`),
                ),
                h('td', null, budgetBar(s.status.budget_remaining)),
                h('td', null, burn(s.status.burn['1h'])),
                h('td', null, burn(s.status.burn['6h'])),
                h('td', null, burn(s.status.burn['3d'])),
                h(
                  'td',
                  { class: 'actions' },
                  s.runbook_url ? h('a', { href: s.runbook_url, target: '_blank', rel: 'noopener' }, 'Runbook') : null,
                  h(
                    'button',
                    {
                      class: 'ghost',
                      title:
                        'Add the fast-burn (14.4× over 1 h, critical) and slow-burn (6× over 6 h, warning) alert rules',
                      onclick: async () => {
                        try {
                          const made = await api.post(`/admin/v1/slos/${s.id}/burn-alerts`, {});
                          toast(
                            made.length
                              ? `${made.length} alert rules added; pick their channels on the Alerts tab`
                              : 'The burn-rate rules exist already',
                          );
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    'Burn alerts',
                  ),
                  h('button', { class: 'ghost', onclick: () => sloForm(s) }, 'Edit'),
                  h(
                    'button',
                    {
                      class: 'ghost icon-only',
                      'aria-label': `Delete ${s.name}`,
                      onclick: async () => {
                        if (!(await confirmDialog(`Delete the SLO ${s.name} and its history?`))) return;
                        try {
                          await api.del(`/admin/v1/slos/${s.id}`);
                          refresh();
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    icon('trash'),
                  ),
                ),
              ),
            ),
          ),
        )
      : empty(
          'No SLOs yet. An SLO such as "99.9% of REST requests are not server errors over 28 days" gives you an error budget and burn-rate alerts.',
        ),
  );
}

/** An incident: acknowledge, assign, add notes, follow the runbook, resolve. */
export async function incidentDialog(/** @type {string | number} */ id) {
  let inc;
  try {
    inc = await api.get(`/admin/v1/alerts/incidents/${id}`);
  } catch (e) {
    reportError(e);
    return;
  }
  const act = async (/** @type {() => Promise<unknown>} */ f, /** @type {() => void} */ close) => {
    try {
      await f();
      close();
      refresh();
      void incidentDialog(id);
    } catch (e) {
      reportError(e);
    }
  };
  await dialog(`Incident #${inc.id}`, (close) =>
    h(
      'div',
      { class: 'incident' },
      h(
        'p',
        null,
        h('span', { class: ['badge', inc.severity === 'critical' ? 'bad' : 'warn'] }, inc.severity),
        ' ',
        inc.message,
      ),
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Started'),
        h('dd', null, when(inc.started_at)),
        h('dt', null, 'Resolved'),
        h(
          'dd',
          null,
          inc.resolved_at ? `${when(inc.resolved_at)}${inc.resolved_by ? ` by ${inc.resolved_by}` : ''}` : 'ongoing',
        ),
        h('dt', null, 'Acknowledged'),
        h('dd', null, inc.acknowledged_at ? `${when(inc.acknowledged_at)} by ${inc.acknowledged_by}` : 'not yet'),
        h('dt', null, 'Assignee'),
        h('dd', null, inc.assignee ?? 'nobody'),
        h('dt', null, 'Runbook'),
        h(
          'dd',
          null,
          inc.runbook_url
            ? h('a', { href: inc.runbook_url, target: '_blank', rel: 'noopener' }, inc.runbook_url)
            : 'none',
        ),
        h('dt', null, 'Peak'),
        h('dd', null, String(inc.peak_value ?? '—')),
      ),
      h('h3', null, 'Notes'),
      inc.notes.length
        ? h(
            'ul',
            { class: 'notes' },
            inc.notes.map((/** @type {any} */ n) =>
              h('li', null, h('small', { class: 'muted' }, `${when(n.at)} · ${n.by}`), h('p', null, linkify(n.text))),
            ),
          )
        : h('p', { class: 'muted' }, 'No notes.'),
      h(
        'footer',
        null,
        inc.acknowledged_at
          ? null
          : h(
              'button',
              { onclick: () => act(() => api.post(`/admin/v1/alerts/incidents/${id}/acknowledge`), close) },
              'Acknowledge',
            ),
        h(
          'button',
          {
            class: 'secondary',
            onclick: async () => {
              const v = await formDialog(
                'Add a note',
                [{ name: 'text', label: 'Note', type: 'textarea', required: true }],
                'Add',
              );
              if (v) await act(() => api.post(`/admin/v1/alerts/incidents/${id}/notes`, { text: v.text }), close);
            },
          },
          'Add note',
        ),
        h(
          'button',
          {
            class: 'secondary',
            onclick: async () => {
              const v = await formDialog(
                'Assign and link',
                [
                  { name: 'assignee', label: 'Assignee (empty for nobody)', value: inc.assignee ?? '' },
                  {
                    name: 'runbook_url',
                    label: 'Runbook link',
                    value: inc.runbook_url ?? '',
                    placeholder: 'https://…',
                  },
                ],
                'Save',
              );
              if (v)
                await act(
                  () =>
                    api.patch(`/admin/v1/alerts/incidents/${id}`, {
                      assignee: v.assignee.trim() || null,
                      runbook_url: v.runbook_url.trim() || null,
                    }),
                  close,
                );
            },
          },
          'Assign…',
        ),
        inc.resolved_at
          ? null
          : h(
              'button',
              {
                class: 'secondary',
                title: 'Close it now; if the rule still fires at the next check a new incident opens',
                onclick: () => act(() => api.post(`/admin/v1/alerts/incidents/${id}/resolve`), close),
              },
              'Resolve',
            ),
      ),
    ),
  );
}

/** Errors: unhandled server errors and failed functions, grouped by cause. */
export async function errorsSection(/** @type {Node} */ header, /** @type {Node} */ tabsNav) {
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const status = q.get('status') ?? 'open';
  const groups = await api.get(`/admin/v1/errors?status=${encodeURIComponent(status)}`);
  const setStatus = async (/** @type {string} */ fp, /** @type {string} */ to) => {
    try {
      await api.patch(`/admin/v1/errors/${fp}`, { status: to });
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    header,
    tabsNav,
    h(
      'nav',
      { class: 'segmented', 'aria-label': 'Error status' },
      ['open', 'resolved', 'ignored'].map((st) =>
        h('a', { href: `#/observability/errors?status=${st}`, class: st === status ? 'active' : '' }, st),
      ),
    ),
    groups.length
      ? h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Error', 'Where', 'Count', 'First seen', 'Last seen', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            groups.map((/** @type {any} */ g) =>
              h(
                'tr',
                null,
                h(
                  'td',
                  null,
                  h(
                    'a',
                    {
                      href: '#',
                      onclick: (/** @type {Event} */ e) => (e.preventDefault(), void errorDialog(g.fingerprint)),
                    },
                    g.title,
                  ),
                  g.regressions
                    ? h(
                        'span',
                        { class: 'badge warn', title: `Came back ${g.regressions} times after being resolved` },
                        'regressed',
                      )
                    : null,
                ),
                h(
                  'td',
                  null,
                  h('small', null, `${g.source}${g.service ? ` · ${g.service}` : ''}`),
                  h('br'),
                  h('code', null, g.culprit ?? ''),
                ),
                h('td', null, String(g.count)),
                h('td', null, when(g.first_seen)),
                h('td', null, when(g.last_seen)),
                h(
                  'td',
                  { class: 'actions' },
                  g.status === 'open'
                    ? [
                        h('button', { class: 'ghost', onclick: () => setStatus(g.fingerprint, 'resolved') }, 'Resolve'),
                        h('button', { class: 'ghost', onclick: () => setStatus(g.fingerprint, 'ignored') }, 'Ignore'),
                      ]
                    : h('button', { class: 'ghost', onclick: () => setStatus(g.fingerprint, 'open') }, 'Reopen'),
                ),
              ),
            ),
          ),
        )
      : empty(
          status === 'open'
            ? 'No open errors. Unhandled server errors and functions that throw are grouped here by cause.'
            : `No ${status} errors.`,
        ),
  );
}

async function errorDialog(/** @type {string} */ fp) {
  let g;
  try {
    g = await api.get(`/admin/v1/errors/${fp}`);
  } catch (e) {
    reportError(e);
    return;
  }
  const { traceDialog } = await import('./observability.js');
  await dialog(g.title, () =>
    h(
      'div',
      { class: 'incident' },
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Status'),
        h('dd', null, `${g.status}${g.resolved_by ? ` (resolved by ${g.resolved_by})` : ''}`),
        h('dt', null, 'Seen'),
        h('dd', null, `${g.count} times, ${when(g.first_seen)} – ${when(g.last_seen)}`),
        h('dt', null, 'Releases'),
        h('dd', null, g.releases.map((/** @type {any} */ r) => `${r.release ?? '?'} (${r.n})`).join(', ') || '—'),
        g.regressed_at
          ? [h('dt', null, 'Regressed'), h('dd', null, `${when(g.regressed_at)} (${g.regressions}×)`)]
          : null,
      ),
      h('h3', null, 'Stack'),
      h('pre', { class: 'code' }, g.sample_stack ?? g.events[0]?.stack ?? 'No stack was captured.'),
      h('h3', null, `Latest occurrences (${g.events.length} kept)`),
      h(
        'ul',
        { class: 'notes' },
        g.events.slice(0, 20).map((/** @type {any} */ e) =>
          h(
            'li',
            null,
            h('small', { class: 'muted' }, `${when(e.at)} · ${e.route ?? ''} · ${e.release ?? ''}`),
            ' ',
            e.trace_id
              ? h(
                  'a',
                  {
                    href: '#',
                    onclick: (/** @type {Event} */ ev) => (ev.preventDefault(), void traceDialog(e.trace_id)),
                  },
                  'trace',
                )
              : null,
            h('p', null, e.message),
          ),
        ),
      ),
    ),
  );
}

/** Silences on the Alerts tab: while one covers a rule, its incidents are recorded but nobody is told. */
export async function silencesPanel(/** @type {any[]} */ rules) {
  const silences = await api.get('/admin/v1/alerts/silences');
  const create = async () => {
    const every = 'every rule';
    const v = await formDialog(
      'Silence alerts',
      [
        { name: 'rule', label: 'Rule', type: 'select', options: [every, ...rules.map((r) => r.name)], value: every },
        {
          name: 'severity',
          label: 'Only this severity',
          type: 'select',
          options: ['any', 'critical', 'warning', 'info'],
          value: 'any',
        },
        { name: 'duration_minutes', label: 'For (minutes)', type: 'number', value: 60, required: true },
        { name: 'reason', label: 'Reason', required: true, placeholder: 'Database upgrade, 22:00–23:00' },
      ],
      'Silence',
      {
        intro:
          'Incidents still open and are recorded; channels are not told. If a rule still fires when the silence ends, its channels are told then.',
      },
    );
    if (!v) return;
    try {
      await api.post('/admin/v1/alerts/silences', {
        rule_id: v.rule === every ? null : (rules.find((r) => r.name === v.rule)?.id ?? null),
        severity: v.severity === 'any' ? null : v.severity,
        duration_minutes: Number(v.duration_minutes),
        reason: v.reason,
      });
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    null,
    h(
      'div',
      { class: 'toolbar' },
      h('h2', null, `Silences (${silences.length})`),
      h('button', { class: 'secondary', onclick: create }, 'New silence'),
    ),
    silences.length
      ? h(
          'ul',
          null,
          silences.map((/** @type {any} */ x) =>
            h(
              'li',
              null,
              h('span', { class: ['badge', x.active ? 'warn' : ''] }, x.active ? 'active' : 'scheduled'),
              ' ',
              h('strong', null, x.rule_name ?? 'Every rule'),
              x.severity ? ` (${x.severity})` : '',
              ` until ${when(x.ends_at)}: ${x.reason}`,
              h('small', { class: 'muted' }, ` · ${x.created_by ?? ''}`),
              ' ',
              h(
                'button',
                {
                  class: 'ghost',
                  onclick: async () => {
                    try {
                      await api.del(`/admin/v1/alerts/silences/${x.id}`);
                      refresh();
                    } catch (e) {
                      reportError(e);
                    }
                  },
                },
                'End now',
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No silences. Silence alerts during planned maintenance so nobody is paged for it.'),
  );
}
