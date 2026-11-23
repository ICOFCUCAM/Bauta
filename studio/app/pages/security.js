// @ts-check
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, icon, pageHeader, replace, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

const LEVEL_TONE = { critical: 'bad', high: 'bad', medium: 'warn', low: '', info: '' };

export async function securityPage() {
  const [report, audit, events, rules] = await Promise.all([
    api.get('/sentinel/v1/report', { hours: 24 }),
    api.get('/sentinel/v1/audit'),
    api.get('/sentinel/v1/events', { limit: 50, min_severity: 2 }),
    api.get('/sentinel/v1/rules'),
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
        h('button', { class: 'secondary', onclick: refresh }, icon('refresh'), 'Re-run audit'),
        h('button', { class: 'warn', onclick: block }, 'Block IP'),
      ],
      'Sentinel: attack detection, automatic blocking and posture audit',
    ),
    h(
      'section',
      { class: 'stats' },
      stat('Events (24h)', report.totals.events),
      stat('Requests blocked by WAF', report.totals.waf_blocks, report.totals.waf_blocks ? 'warn' : ''),
      stat('IPs blocked', report.totals.ip_blocks, report.totals.ip_blocks ? 'warn' : ''),
      stat('Failed sign-ins', report.totals.login_failures),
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
                ['When', 'IP', 'Kind', 'Rule', 'Severity', 'Path'].map((x) => h('th', null, x)),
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
                ),
              ),
            ),
          ),
        ),
    tester,
    h('h2', null, `Rules (${rules.rules.length})`),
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
            ['Id', 'Category', 'Severity', 'Targets', 'Source', 'Description'].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          rules.rules.map((/** @type {any} */ r) =>
            h(
              'tr',
              null,
              h('td', null, h('code', null, r.id)),
              h('td', null, r.category),
              h('td', null, String(r.severity)),
              h('td', null, r.targets.join(', ')),
              h('td', null, r.source),
              h('td', null, r.description),
            ),
          ),
        ),
      ),
    ),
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
