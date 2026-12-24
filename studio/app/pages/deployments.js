// @ts-check
import { api } from '../api.js';
import { highlight } from '../highlight.js';
import { copyText, empty, h, icon, pageHeader, stat, when } from '../dom.js';

/**
 * Deployments (M4.6): what was deployed, when, by what, and how it went. Each row is something
 * that happened: a server starting on a new version, `bauta upgrade`, a deployer reporting in, or a
 * GitHub deploy run. Nothing here is estimated.
 */

/** @type {Record<string, [string, string]>} status → [badge class, words] */
const STATUS = {
  succeeded: ['good', '✓ Succeeded'],
  failed: ['bad', '✗ Failed'],
  rolled_back: ['warn', '↺ Rolled back'],
  aborted: ['', '– Aborted'],
  running: ['info', '… Running'],
};
/** @type {Record<string, string>} */
const SOURCE = {
  startup: 'Server start',
  upgrade: 'bauta upgrade',
  external: 'Deployer',
  github: 'GitHub',
};

/** @param {string | null} a @param {string | null} b */
function duration(a, b) {
  if (!a || !b) return '—';
  const s = Math.max(0, (new Date(b).getTime() - new Date(a).getTime()) / 1000);
  return s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}

/** A deployment's status as a badge: a symbol and words, never colour alone. @param {string} s */
export function deploymentBadge(s) {
  const [cls, words] = STATUS[s] ?? ['', s];
  return h('span', { class: ['badge', cls] }, words);
}

export async function deploymentsPage() {
  const d = await api.get('/admin/v1/deployments', { limit: 200 });
  const rows = /** @type {any[]} */ (d.deployments);
  const last = rows.find((r) => r.status !== 'running');
  const failed30 = rows.filter(
    (r) => r.status === 'failed' && Date.now() - new Date(r.started_at).getTime() < 30 * 86400_000,
  ).length;
  const curl = `curl -X POST "${location.origin}/admin/v1/deployments" \\
  -H "apikey: $BAUTA_DEPLOY_TOKEN" -H "content-type: application/json" \\
  -d '{"version":"1.2.3","status":"succeeded","detail":{"build":"https://ci.example.com/123"}}'`;
  return h(
    'div',
    null,
    pageHeader(
      'Deployments',
      null,
      'What was deployed, when, by what, and how it went: server starts on a new version, upgrades, deployers that report in, and GitHub deploy runs.',
    ),
    h(
      'section',
      { class: 'stats compact' },
      stat('Running now', `v${d.current.version}`),
      stat('Release', d.current.release),
      stat('Last deployment', last ? when(last.started_at) : '—'),
      stat('Failed (30 days)', String(failed30), failed30 ? 'warn' : undefined),
    ),
    rows.length
      ? h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid deployments' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Version', 'Status', 'Source', 'Started', 'Took', 'By', 'Details'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((r) =>
                h(
                  'tr',
                  { 'data-deployment': r.id },
                  h(
                    'td',
                    null,
                    h('code', null, r.version),
                    r.previous_version && r.previous_version !== r.version
                      ? h('div', { class: 'muted fine' }, `from ${r.previous_version}`)
                      : null,
                  ),
                  h('td', null, deploymentBadge(r.status)),
                  h('td', null, SOURCE[r.source] ?? r.source),
                  h('td', null, when(r.started_at)),
                  h('td', null, r.source === 'startup' ? '—' : duration(r.started_at, r.finished_at)),
                  h('td', null, r.actor ?? r.node ?? '—'),
                  h(
                    'td',
                    null,
                    r.detail && Object.keys(r.detail).length
                      ? h(
                          'details',
                          null,
                          h('summary', null, 'Show'),
                          highlight(JSON.stringify(r.detail, null, 2), 'json'),
                        )
                      : '—',
                  ),
                ),
              ),
            ),
          ),
        )
      : empty('No deployment recorded yet.'),
    h(
      'section',
      { class: 'card deploy-report' },
      h('h2', null, 'Report a deployment from your deployer'),
      h(
        'p',
        null,
        'A deployer (for example DeployPro) records each deployment with one request, using an access token with the ',
        h('code', null, 'sql:owner'),
        ' scope. Post ',
        h('code', null, '"status": "running"'),
        ' first and the same request with the returned ',
        h('code', null, 'id'),
        ' to finish it. ',
        h('code', null, 'bauta upgrade'),
        ' records its own.',
      ),
      highlight(curl, 'bash'),
      h(
        'button',
        { class: 'secondary', onclick: () => void copyText(curl, 'Copied the command') },
        icon('copy'),
        'Copy',
      ),
    ),
  );
}
