// @ts-check
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, icon, pageHeader, replace, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { download, falsePositive, securityTabs } from './security-ops.js';

const LEVEL_TONE = { critical: 'bad', high: 'bad', medium: 'warn', low: '', info: '' };

export async function securityPage() {
  const [report, audit, events, rules, config, retention] = await Promise.all([
    api.get('/sentinel/v1/report', { hours: 24 }),
    api.get('/sentinel/v1/audit'),
    api.get('/sentinel/v1/events', { limit: 50, min_severity: 2 }),
    api.get('/sentinel/v1/rules'),
    api.get('/admin/v1/security/configuration').catch(() => null),
    api.get('/admin/v1/retention').catch(() => null),
  ]);

  const block = async () => {
    const v = await formDialog(
      'Block an IP address',
      [
        { name: 'ip', label: 'IP address', required: true },
        { name: 'hours', label: 'Hours', type: 'number', value: 24 },
        { name: 'reason', label: 'Reason', value: 'manual block' },
      ],
      'Block',
    );
    if (!v) return;
    try {
      await api.post('/sentinel/v1/blocks', {
        ip: v.ip,
        seconds: Math.round(Number(v.hours) * 3600),
        reason: v.reason,
      });
      toast(`${v.ip} blocked`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const tester = testerCard();

  return h(
    'div',
    null,
    pageHeader(
      'Security',
      [
        h(
          'button',
          {
            class: 'secondary',
            onclick: () =>
              download(
                '/sentinel/v1/events/export',
                { format: 'csv', since: new Date(Date.now() - 7 * 86400e3).toISOString() },
                'security-events.csv',
              ),
          },
          'Export 7 days',
        ),
        h(
          'button',
          {
            class: 'secondary',
            onclick: async () => {
              try {
                const r = await api.post('/sentinel/v1/audit/run');
                toast(`Audit recorded: score ${r.score}/100`);
              } catch (e) {
                return reportError(e);
              }
              refresh();
            },
          },
          icon('refresh'),
          'Re-run audit',
        ),
        h('button', { class: 'warn', onclick: block }, 'Block IP'),
      ],
      'Sentinel: attack detection, automatic blocking and posture audit',
    ),
    securityTabs('overview'),
    h(
      'section',
      { class: 'stats' },
      stat('Events (24h)', report.totals.events),
      stat('Requests blocked by WAF', report.totals.waf_blocks, report.totals.waf_blocks ? 'warn' : ''),
      stat('IPs blocked', report.totals.ip_blocks, report.totals.ip_blocks ? 'warn' : ''),
      stat('Failed sign-ins', report.totals.login_failures),
      stat('Files refused', report.totals.uploads_refused ?? 0, report.totals.uploads_refused ? 'warn' : ''),
      stat(
        'Active rules',
        `${report.rules.total}${report.rules.feed_version ? ` · feed ${report.rules.feed_version}` : ''}`,
      ),
      report.coordination
        ? stat(
            'Servers sharing limits',
            `${report.coordination.servers.length} · ${report.coordination.store}`,
            report.coordination.sync_error ? 'bad' : '',
          )
        : null,
    ),
    report.coordination?.sync_error
      ? h(
          'div',
          { class: 'callout bad' },
          h('strong', null, 'Security counters are not being shared: '),
          `${report.coordination.sync_error}. Each server enforces only its own counts until this recovers.`,
        )
      : null,
    report.new_techniques.length
      ? h(
          'div',
          { class: 'callout warn' },
          h('strong', null, 'New attack techniques seen today: '),
          report.new_techniques.join(', '),
        )
      : null,
    h(
      'section',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, `Posture audit (${audit.findings.length})`),
        audit.findings.length === 0
          ? empty('No findings. 🎉')
          : h(
              'ul',
              { class: 'findings' },
              audit.findings.map((/** @type {any} */ f) =>
                h(
                  'li',
                  null,
                  h('span', { class: ['badge', /** @type {any} */ (LEVEL_TONE)[f.level]] }, f.level),
                  ' ',
                  h('strong', null, f.title),
                  h('p', { class: 'muted' }, f.detail),
                  h('p', null, 'Fix: ', h('code', null, f.fix)),
                ),
              ),
            ),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Recommendations'),
        report.recommendations.length === 0
          ? empty('Nothing to recommend from recent traffic.')
          : h(
              'ul',
              null,
              report.recommendations.map((/** @type {string} */ r) => h('li', null, r)),
            ),
        h('h2', null, 'Blocked IPs'),
        report.active_blocks.length === 0
          ? empty('No active blocks.')
          : h(
              'ul',
              { class: 'plain' },
              report.active_blocks.map((/** @type {any} */ b) =>
                h(
                  'li',
                  { class: 'row-between' },
                  h(
                    'span',
                    null,
                    h('code', null, b.ip),
                    h('span', { class: 'muted' }, ` · ${b.reason} · until ${new Date(b.expires_at).toLocaleString()}`),
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost',
                      onclick: async () => {
                        if (!(await confirmDialog(`Unblock ${b.ip}?`, 'Unblock'))) return;
                        try {
                          await api.del(`/sentinel/v1/blocks/${encodeURIComponent(b.ip)}`);
                          toast('Unblocked');
                          refresh();
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    'Unblock',
                  ),
                ),
              ),
            ),
        h('h2', null, 'Top attackers (24h)'),
        report.top_attackers.length === 0
          ? empty('None.')
          : h(
              'ul',
              { class: 'plain' },
              report.top_attackers
                .slice(0, 8)
                .map((/** @type {any} */ a) =>
                  h(
                    'li',
                    null,
                    h('code', null, a.ip),
                    h('span', { class: 'muted' }, ` · ${a.events} events · ${a.kinds.join(', ')}`),
                  ),
                ),
            ),
      ),
    ),
    h('h2', null, 'Recent security events'),
    events.length === 0
      ? empty('No notable events.')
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
                ['When', 'IP', 'Kind', 'Rule', 'Severity', 'Path', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              events.map((/** @type {any} */ e) =>
                h(
                  'tr',
                  null,
                  h('td', null, when(e.at)),
                  h('td', null, h('code', null, e.ip)),
                  h('td', null, e.kind),
                  h('td', null, e.rule_id ?? '—'),
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      { class: ['badge', e.severity >= 4 ? 'bad' : e.severity >= 3 ? 'warn' : ''] },
                      String(e.severity),
                    ),
                  ),
                  h('td', null, h('code', null, e.path ?? '')),
                  h(
                    'td',
                    { class: 'row-actions' },
                    e.false_positive
                      ? h('span', { class: 'badge' }, 'false positive')
                      : e.rule_id && api.can('sentinel:write')
                        ? h('button', { class: 'ghost small', onclick: () => falsePositive(e) }, 'Not an attack')
                        : null,
                  ),
                ),
              ),
            ),
          ),
        ),
    tester,
    h(
      'p',
      null,
      h('a', { href: '#/security/~rules' }, `${rules.rules.length} rules →`),
      h('span', { class: 'muted' }, ' stages, simulator, false-positive exceptions and coverage'),
    ),
    config ? configCard(config) : null,
    retention ? retentionCard(retention) : null,
  );
}

/** Dry-run the WAF against a sample to tune false positives. */
function testerCard() {
  const input = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { rows: 3, placeholder: "e.g. ' OR '1'='1", 'aria-label': 'Sample request content' })
  );
  const target = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Where the sample appears' },
      ['query', 'body', 'path', 'headers', 'ua', 'auth'].map((t) => h('option', { value: t }, t)),
    )
  );
  const out = h('div');
  return h(
    'div',
    { class: 'card' },
    h('h2', null, 'Test the firewall'),
    h('p', { class: 'muted' }, 'See which rules a sample would trigger. A score of 5 or more is blocked.'),
    h(
      'form',
      {
        class: 'stack',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          try {
            const r = await api.post('/sentinel/v1/test', { [target.value]: input.value });
            replace(
              out,
              r.matches.length === 0
                ? h('div', { class: 'callout good' }, 'No rules matched.')
                : h(
                    'div',
                    { class: ['callout', r.score >= 5 ? 'bad' : 'warn'] },
                    h('strong', null, `Score ${r.score}: ${r.score >= 5 ? 'would be blocked' : 'logged, not blocked'}`),
                    h(
                      'ul',
                      null,
                      r.matches.map((/** @type {any} */ m) =>
                        h('li', null, `${m.ruleId} (${m.category}, severity ${m.severity})`),
                      ),
                    ),
                  ),
            );
          } catch (x) {
            reportError(x);
          }
        },
      },
      input,
      h('div', { class: 'toolbar' }, target, h('button', { type: 'submit', class: 'secondary' }, 'Test')),
      out,
    ),
  );
}

/** Security configuration and drift from the approved baseline (design 11). @param {any} c */
function configCard(c) {
  const approve = async () => {
    try {
      await api.post('/admin/v1/security/configuration/approve');
      toast('Security configuration approved as the baseline');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const drifted = new Set((c.drift ?? []).map((/** @type {any} */ d) => d.setting));
  return h(
    'section',
    { class: 'card', id: 'configuration' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Configuration ', h('span', { class: 'badge accent' }, `profile: ${c.profile}`)),
      h(
        'button',
        { class: 'secondary small', onclick: approve },
        c.baseline ? 'Approve current settings' : 'Approve as baseline',
      ),
    ),
    c.drift === null
      ? h(
          'div',
          { class: 'callout' },
          'No baseline yet. Approve the settings below to be alerted when any of them changes.',
        )
      : c.drift.length
        ? h(
            'div',
            { class: 'callout bad' },
            h(
              'strong',
              null,
              `${c.drift.length} setting${c.drift.length === 1 ? '' : 's'} changed since ${c.baseline.approved_by} approved them (${when(c.baseline.approved_at)}).`,
            ),
            h(
              'ul',
              null,
              c.drift.map((/** @type {any} */ d) =>
                h(
                  'li',
                  null,
                  h('code', null, d.setting),
                  ': ',
                  JSON.stringify(d.approved ?? null),
                  ' → ',
                  h('strong', null, JSON.stringify(d.current ?? null)),
                ),
              ),
            ),
          )
        : h(
            'div',
            { class: 'callout good' },
            `Matches the baseline approved by ${c.baseline.approved_by} ${when(c.baseline.approved_at)}.`,
          ),
    h(
      'details',
      null,
      h('summary', null, 'All security settings'),
      h(
        'table',
        { class: 'kv' },
        Object.entries(c.settings).map(([k, v]) =>
          h(
            'tr',
            { class: drifted.has(k) ? 'bad-text' : null },
            h('th', null, k),
            h('td', null, h('code', null, v === null ? '—' : String(v))),
          ),
        ),
      ),
    ),
  );
}

/**
 * Retention of the audit streams and webhook history (design 11, BEFORE-STRIPE P5): how long each is
 * kept and whether it is archived first, the legal hold, and the archives written.
 * @param {any} r
 */
function retentionCard(r) {
  const canWrite = api.can('sentinel:write');
  const run = async () => {
    if (
      !(await confirmDialog(
        'Delete the rows older than the retention periods now? Archived streams are written to their archive first. This cannot be undone.',
        'Delete now',
      ))
    )
      return;
    try {
      const out = await api.post('/admin/v1/retention/run');
      toast(
        out.held
          ? 'A legal hold is on: nothing was deleted from the audit streams'
          : `Retention applied: ${
              Object.entries(out.deleted)
                .map(([k, n]) => `${n} ${k.replaceAll('_', ' ')}`)
                .join(', ') || 'nothing to delete'
            }`,
      );
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const edit = async (/** @type {any} */ p) => {
    const fields = [
      {
        name: 'keep_days',
        label: 'Keep for (days; 0 keeps forever; empty uses the environment)',
        type: 'number',
        value: p.source === 'studio' ? (p.keep_days ?? 0) : '',
      },
    ];
    if (p.name !== 'admin_audit')
      fields.push({
        name: 'archive',
        label: 'Archive before deleting',
        type: 'select',
        options: ['environment', 'yes', 'no'],
        value: p.source === 'studio' ? (p.archive ? 'yes' : 'no') : 'environment',
      });
    const v = await formDialog(`Retention: ${p.label}`, fields, 'Save', {
      intro:
        p.name === 'admin_audit'
          ? 'Pruned entries are always written to a signed archive first, so the hash chain still verifies.'
          : undefined,
    });
    if (!v) return;
    /** @type {Record<string, any>} */
    const body = { keep_days: v.keep_days === '' ? null : Number(v.keep_days) };
    if (p.name !== 'admin_audit') body.archive = v.archive === 'environment' ? null : v.archive === 'yes';
    try {
      await api.put(`/admin/v1/retention/policies/${p.name}`, body);
      toast('Retention saved');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const hold = async () => {
    const on = r.legal_hold?.active;
    if (on) {
      if (!(await confirmDialog('Release the legal hold? Retention deletes old audit records again.', 'Release')))
        return;
    }
    const v = on
      ? { reason: '' }
      : await formDialog('Place a legal hold', [
          { name: 'reason', label: 'Reason (the matter it is for)', required: true },
        ]);
    if (!v) return;
    try {
      await api.put('/admin/v1/retention/legal-hold', { active: !on, reason: v.reason || null });
      toast(on ? 'Legal hold released' : 'Legal hold placed: nothing is deleted from the audit streams');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    { class: 'card', id: 'retention' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Retention'),
      h(
        'div',
        { class: 'toolbar' },
        canWrite
          ? h(
              'button',
              { class: 'secondary small', onclick: hold },
              r.legal_hold?.active ? 'Release legal hold' : 'Place legal hold',
            )
          : null,
        canWrite ? h('button', { class: 'secondary small', onclick: run }, 'Apply now') : null,
      ),
    ),
    r.legal_hold?.active
      ? h(
          'p',
          { class: 'callout warn' },
          h('strong', null, 'Legal hold. '),
          `Nothing is deleted from the audit streams. ${r.legal_hold.reason ?? ''} (placed by ${r.legal_hold.set_by ?? '?'}, ${when(r.legal_hold.set_at)})`,
        )
      : null,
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
            ['Data', 'Kept for', 'Archived first', 'Set in', 'Rows', 'Oldest', 'Due for deletion', ''].map((x) =>
              h('th', null, x),
            ),
          ),
        ),
        h(
          'tbody',
          null,
          r.policies.map((/** @type {any} */ p) =>
            h(
              'tr',
              null,
              h('td', null, p.label ?? p.name),
              h('td', null, p.keep_days ? `${p.keep_days} days` : 'forever'),
              h('td', null, p.archive ? h('span', { class: 'badge good' }, 'yes') : 'no'),
              h('td', null, p.source === 'studio' ? 'Studio' : 'environment'),
              h('td', { class: 'num' }, p.rows.toLocaleString()),
              h('td', null, p.oldest ? when(p.oldest) : '—'),
              h(
                'td',
                { class: 'num' },
                p.held ? h('span', { class: 'badge warn' }, 'on hold') : p.due_for_deletion.toLocaleString(),
              ),
              h(
                'td',
                null,
                canWrite && p.audit_stream
                  ? h('button', { class: 'ghost small', onclick: () => edit(p) }, 'Change')
                  : null,
              ),
            ),
          ),
        ),
      ),
    ),
    r.archives?.length
      ? h(
          'details',
          null,
          h('summary', null, `Archives (${r.archives.length} newest)`),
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
                  ['Written', 'Stream', 'Entries', 'Range', 'Off-site', ''].map((x) => h('th', null, x)),
                ),
              ),
              h(
                'tbody',
                null,
                r.archives.map((/** @type {any} */ a) =>
                  h(
                    'tr',
                    null,
                    h('td', null, when(a.created_at)),
                    h('td', null, a.stream.replaceAll('_', ' ')),
                    h('td', { class: 'num' }, a.entries.toLocaleString()),
                    h('td', null, a.first_id ? h('code', null, `${a.first_id}–${a.last_id}`) : '—'),
                    h('td', null, a.offsite ? h('code', null, a.offsite) : 'no'),
                    h(
                      'td',
                      null,
                      api.can('audit:export')
                        ? h(
                            'button',
                            {
                              class: 'ghost small',
                              onclick: () => download(`/admin/v1/retention/archives/${a.id}/download`, {}, a.file),
                            },
                            icon('download'),
                            'Download',
                          )
                        : null,
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : null,
    h(
      'p',
      { class: 'fine' },
      'Applied hourly. Archives are gzip JSON lines in ',
      h('code', null, r.archive_dir),
      r.offsite ? `, copied to ${r.offsite}` : '',
      '. The admin audit log is pruned only through signed, hash-linked archives, so bauta audit verify still covers it; check an archive offline with bauta audit verify --export <file>.',
      r.last_run ? ` Last run ${when(r.last_run.at)}${r.last_run.error ? `: ${r.last_run.error}` : ''}.` : '',
    ),
  );
}
