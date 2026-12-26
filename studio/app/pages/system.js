// @ts-check
import { api } from '../api.js';
import { bytes, empty, h, linkify, pageHeader, stat, toast, when } from '../dom.js';

/**
 * Studio's master-mandate pages (M4.1): System health in Command, and the CLI in the developer
 * workspace. Both show what the server reports; nothing is estimated here.
 */

/** @type {Record<string, [string, string, string]>} check status → [class, symbol, words] */
const CHECK = {
  ok: ['good', '✓', 'OK'],
  warn: ['warn', '!', 'Attention'],
  fail: ['bad', '✗', 'Failing'],
};

/** System health: the health checks behind the score, firing alerts, and every server's state. */
export async function systemHealthPage() {
  const [health, infra] = await Promise.all([
    api.get('/admin/v1/health'),
    api.get('/admin/v1/observability/infrastructure', { range: '1h' }).catch(() => null),
  ]);
  /** @type {Map<string, Record<string, number>>} */
  const latest = new Map();
  for (const p of infra?.latest ?? []) {
    const key = p.labels?.dir ? `${p.name}:${p.labels.dir}` : p.name;
    latest.set(p.node, { ...(latest.get(p.node) ?? {}), [key]: p.value });
  }
  const grade = /** @type {Record<string, string>} */ ({ healthy: 'good', attention: 'warn', unhealthy: 'bad' });
  const nodes = infra?.nodes ?? [];
  return h(
    'div',
    null,
    pageHeader('System health', null, 'The checks behind the health score, alerts firing now, and every server'),
    h(
      'div',
      { class: 'stats' },
      stat('Health score', `${health.score} / 100`, grade[health.grade]),
      stat(
        'Checks failing',
        String(health.checks.filter((/** @type {any} */ c) => c.status === 'fail').length),
        health.checks.some((/** @type {any} */ c) => c.status === 'fail') ? 'bad' : undefined,
      ),
      stat('Alerts firing', String(health.incidents.length), health.incidents.length ? 'warn' : undefined),
      stat('Servers up', infra ? `${nodes.filter((/** @type {any} */ n) => n.alive).length} of ${nodes.length}` : '—'),
    ),
    h('h2', null, 'Checks'),
    h(
      'table',
      { class: 'grid' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          ['Status', 'Check', 'Detail'].map((x) => h('th', null, x)),
        ),
      ),
      h(
        'tbody',
        null,
        health.checks.map((/** @type {any} */ c) => {
          const [cls, sym, words] = CHECK[c.status] ?? CHECK.warn;
          return h(
            'tr',
            null,
            h('td', null, h('span', { class: ['badge', cls] }, h('span', { 'aria-hidden': 'true' }, `${sym} `), words)),
            h('td', null, c.link ? h('a', { href: c.link }, c.title) : c.title),
            h('td', { class: 'muted' }, c.detail ? linkify(c.detail) : '—'),
          );
        }),
      ),
    ),
    h('h2', null, 'Alerts firing'),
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
              h('small', { class: 'muted' }, ` since ${when(i.started_at)}`),
            ),
          ),
        )
      : empty('No alerts firing.'),
    health.advice.length
      ? [
          h('h2', null, 'Unusual error rates'),
          h(
            'ul',
            null,
            health.advice.map((/** @type {any} */ a) => h('li', null, a.title ?? a.message ?? JSON.stringify(a))),
          ),
        ]
      : null,
    h('h2', null, 'Servers'),
    !infra
      ? empty('Server metrics need metrics:read.')
      : nodes.length
        ? h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Server', 'Version', 'Up since', 'Last seen', 'CPU', 'Memory', 'Disk free (files)'].map((x) =>
                  h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              nodes.map((/** @type {any} */ n) => {
                const m = latest.get(n.id) ?? {};
                return h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      { class: ['badge', n.alive ? 'good' : 'bad'] },
                      h('span', { 'aria-hidden': 'true' }, n.alive ? '✓ ' : '✗ '),
                      n.alive ? 'up' : 'down',
                    ),
                    ' ',
                    n.hostname,
                  ),
                  h('td', null, n.version),
                  h('td', null, when(n.started_at)),
                  h('td', null, when(n.last_seen)),
                  h('td', null, m.process_cpu_percent === undefined ? '—' : `${Math.round(m.process_cpu_percent)}%`),
                  h('td', null, m.process_memory_rss_bytes === undefined ? '—' : bytes(m.process_memory_rss_bytes)),
                  h(
                    'td',
                    null,
                    m['disk_free_percent:storage'] === undefined
                      ? '—'
                      : `${Math.round(m['disk_free_percent:storage'])}%`,
                  ),
                );
              }),
            ),
          )
        : empty('No server has reported yet.'),
    h(
      'p',
      { class: 'muted' },
      'More: ',
      h('a', { href: '#/observability' }, 'Observability'),
      ' · ',
      h('a', { href: '#/topology' }, 'Topology'),
      ' · ',
      h('a', { href: '#/observability/~diagnostics' }, 'Diagnostics'),
    ),
  );
}

/** Copy text, with a toast. @param {string} text */
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied');
  } catch {
    toast('Could not copy: select the text instead', 'error');
  }
}

/** A command with a copy button. @param {string} cmd */
function commandLine(cmd) {
  return h(
    'div',
    { class: 'cli-line' },
    h('pre', null, h('code', null, cmd)),
    h('button', { class: 'ghost', type: 'button', onclick: () => copy(cmd), 'aria-label': `Copy ${cmd}` }, 'Copy'),
  );
}

/** The CLI: how to install it and sign in, and every command, from the same text as `bauta help`. */
export async function cliPage() {
  const ref = await api.get('/admin/v1/cli');
  const url = location.origin;
  return h(
    'div',
    null,
    pageHeader('CLI', null, ref.summary),
    h('h2', null, 'Install'),
    h('p', null, 'The CLI comes with BautaBase. Run it with npx in a project, or install it once:'),
    commandLine('npx bauta init'),
    commandLine('npm install -g bauta'),
    h('h2', null, 'Sign in to this project'),
    h(
      'p',
      null,
      'The CLI shows a code and a link to Studio. Check the code, choose what the CLI may do (never more than your role) and for how long, and approve. You can revoke the token under ',
      h('a', { href: '#/account/~tokens' }, 'Your account → Access tokens'),
      '.',
    ),
    commandLine(`bauta login ${url}`),
    h('p', { class: 'muted' }, 'For scripts and CI, create an access token and set BAUTA_URL and BAUTA_TOKEN.'),
    h('h2', null, `Commands (version ${ref.version})`),
    ...ref.sections.map((/** @type {any} */ s) =>
      h(
        'section',
        { class: 'cli-section' },
        h('h3', null, s.title, s.note ? h('small', { class: 'muted' }, ` ${s.note}`) : null),
        h(
          'table',
          { class: 'grid compact' },
          h(
            'tbody',
            null,
            s.commands.map((/** @type {any} */ c) =>
              h('tr', null, h('td', null, h('code', null, `bauta ${c.usage}`)), h('td', null, c.description)),
            ),
          ),
        ),
      ),
    ),
    ref.footer.map((/** @type {string} */ f) => h('p', { class: 'muted' }, f)),
  );
}
