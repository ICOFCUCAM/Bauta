// @ts-check
/**
 * The GitHub connection (batch 9 theme 8): a repository linked to the project, with a preview
 * branch per pull request, migrations deployed when the production branch changes, and commit
 * statuses back in GitHub.
 */
import { api } from '../api.js';
import { confirmDialog, copyText, dialog, empty, formDialog, h, icon, pageHeader, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { badge, code, grid } from './database.js';

/** @param {() => Promise<unknown>} fn @param {string} [done] */
async function act(fn, done) {
  try {
    await fn();
    if (done) toast(done);
    await refresh();
  } catch (e) {
    reportError(e);
  }
}

/** Show the webhook URL and secret to paste into GitHub. @param {{ webhook_url: string; secret: string }} w */
function showSecret(w, title = 'Add the webhook in GitHub') {
  const row = (/** @type {string} */ label, /** @type {string} */ value) =>
    h(
      'div',
      { class: 'copy-row' },
      h('span', { class: 'muted' }, label),
      h('code', { class: 'truncate', title: value, 'data-copy': label }, value),
      h(
        'button',
        { class: 'ghost small', 'aria-label': `Copy ${label}`, onclick: () => void copyText(value) },
        icon('copy'),
      ),
    );
  return dialog(title, () =>
    h(
      'div',
      { 'data-webhook-secret': '' },
      h(
        'p',
        null,
        'In the repository: Settings → Webhooks → Add webhook. Content type application/json; events: pull requests and pushes.',
      ),
      row('Payload URL', w.webhook_url),
      row('Secret', w.secret),
    ),
  );
}

async function connect() {
  const v = await formDialog(
    'Connect a GitHub repository',
    [
      { name: 'repo', label: 'Repository', required: true, placeholder: 'acme/shop' },
      {
        name: 'token',
        label: 'GitHub token',
        type: 'password',
        required: true,
        hint: 'A fine-grained token for this repository: Contents read, Commit statuses write, and Webhooks write to add the webhook for you. Kept sealed on the server.',
      },
      { name: 'production_branch', label: 'Production branch', placeholder: 'the repository’s default branch' },
      { name: 'migrations_dir', label: 'Migrations folder', value: 'bauta/migrations' },
      { name: 'preview_branches', label: 'A preview branch for every pull request', type: 'checkbox', value: true },
      {
        name: 'deploy_on_merge',
        label: 'Apply new migrations when the production branch changes',
        type: 'checkbox',
        value: true,
      },
      { name: 'status_checks', label: 'Report results as commit statuses in GitHub', type: 'checkbox', value: true },
      { name: 'create_webhook', label: 'Add the webhook in GitHub for me', type: 'checkbox', value: true },
    ],
    'Connect',
  );
  if (!v) return;
  try {
    const body = { ...v };
    if (!body.production_branch) delete body.production_branch;
    const r = await api.post('/admin/v1/integrations/github', body);
    toast(`Connected ${r.repo}`);
    if (r.webhook_secret) await showSecret({ webhook_url: r.webhook_url, secret: r.webhook_secret });
    await refresh();
  } catch (e) {
    reportError(e);
  }
}

const RUN_LABEL = { preview: 'Preview', deploy: 'Deploy', cleanup: 'Clean-up', ping: 'Webhook' };

/** @param {any} r a run */
function runSummary(r) {
  const d = r.detail ?? {};
  if (r.status === 'failure') return h('span', { class: 'run-error' }, d.error ?? 'failed');
  if (r.kind === 'preview')
    return `${d.branch ?? ''}: ${d.applied?.length ? `applied ${d.applied.join(', ')}` : 'migrations up to date'}`;
  if (r.kind === 'deploy') return d.applied?.length ? `applied ${d.applied.join(', ')}` : 'already up to date';
  if (r.kind === 'cleanup') return d.deleted ? `deleted ${d.branch}` : (d.reason ?? '');
  return d.zen ?? '';
}

export async function githubPage() {
  const st = await api.get('/admin/v1/integrations/github');
  const write = api.can('sql:write');
  const back = h('p', null, h('a', { href: '#/integrations' }, '← Integrations'));
  if (!st.connected)
    return h(
      'div',
      null,
      back,
      pageHeader(
        'GitHub',
        write ? h('button', { onclick: () => void connect() }, icon('plus'), 'Connect repository') : null,
        'Preview branches for pull requests and migrations deployed on merge, reported back in GitHub',
      ),
      h(
        'section',
        { class: 'card', 'data-section': 'github-intro' },
        h('h2', null, 'How it works'),
        h(
          'ol',
          null,
          h(
            'li',
            null,
            'Connect a repository whose migrations live in a folder (',
            code('bauta/migrations'),
            ' by default).',
          ),
          h(
            'li',
            null,
            'Each pull request gets a database branch, ',
            code('pr-<number>'),
            ', with its migrations applied; every push to the pull request applies the new ones, and closing it deletes the branch.',
          ),
          h('li', null, 'When the production branch changes, its new migrations are applied to the database.'),
          h(
            'li',
            null,
            'Results appear on the commit in GitHub as the checks ',
            code('bauta/preview'),
            ' and ',
            code('bauta/deploy'),
            '.',
          ),
        ),
        h(
          'p',
          { class: 'fine' },
          'Prefer your own CI? bauta ci github --preview-branches writes a GitHub Actions workflow that does the same.',
        ),
      ),
    );
  const busy = st.runs.some((/** @type {any} */ r) => r.status === 'queued' || r.status === 'running');
  if (busy)
    setTimeout(() => {
      if (location.hash.startsWith('#/integrations/github')) void refresh();
    }, 2000);
  const settings = async () => {
    const v = await formDialog(
      'Connection settings',
      [
        { name: 'production_branch', label: 'Production branch', required: true, value: st.production_branch },
        { name: 'migrations_dir', label: 'Migrations folder', required: true, value: st.migrations_dir },
        {
          name: 'preview_branches',
          label: 'A preview branch for every pull request',
          type: 'checkbox',
          value: st.preview_branches,
        },
        {
          name: 'deploy_on_merge',
          label: 'Apply new migrations when the production branch changes',
          type: 'checkbox',
          value: st.deploy_on_merge,
        },
        {
          name: 'status_checks',
          label: 'Report results as commit statuses in GitHub',
          type: 'checkbox',
          value: st.status_checks,
        },
        { name: 'token', label: 'New GitHub token', type: 'password', hint: 'Leave empty to keep the current one' },
      ],
      'Save',
    );
    if (!v) return;
    const body = { ...v };
    if (!body.token) delete body.token;
    await act(() => api.patch('/admin/v1/integrations/github', body), 'Settings saved');
  };
  const secret = async () => {
    try {
      await showSecret(await api.get('/admin/v1/integrations/github/webhook-secret'), 'Webhook');
    } catch (e) {
      reportError(e);
    }
  };
  const rotate = async () => {
    if (
      !(await confirmDialog('Make a new webhook secret? Deliveries signed with the old one are refused.', 'New secret'))
    )
      return;
    try {
      const r = await api.post('/admin/v1/integrations/github/webhook-secret', {});
      if (r.updated_in_github) toast('New secret saved here and in GitHub');
      else await showSecret(r, 'Paste the new secret into the webhook in GitHub');
    } catch (e) {
      reportError(e);
    }
  };
  const disconnect = async () => {
    if (
      !(await confirmDialog(
        `Disconnect ${st.repo}? Preview branches stay until they expire or you delete them.`,
        'Disconnect',
      ))
    )
      return;
    await act(() => api.del('/admin/v1/integrations/github'), 'Disconnected');
  };
  const last = st.runs.find((/** @type {any} */ r) => r.kind === 'deploy');
  return h(
    'div',
    null,
    back,
    pageHeader(
      'GitHub',
      write
        ? [
            h(
              'button',
              {
                class: 'secondary',
                disabled: busy,
                onclick: () => void act(() => api.post('/admin/v1/integrations/github/deploy', {}), 'Deploy queued'),
              },
              icon('refresh'),
              'Deploy now',
            ),
            h('button', { class: 'ghost', onclick: () => void settings() }, 'Settings'),
            h('button', { class: 'danger-ghost', onclick: () => void disconnect() }, 'Disconnect'),
          ]
        : null,
      h(
        'span',
        null,
        h('a', { href: st.repo_url, target: '_blank', rel: 'noopener' }, st.repo),
        ` · ${st.private ? 'private' : 'public'} · production branch ${st.production_branch} · migrations in ${st.migrations_dir}`,
      ),
    ),
    h(
      'section',
      { class: 'stats' },
      stat('Preview branches', String(st.previews.length)),
      stat(
        'Last deploy',
        last ? `${last.status} ${when(last.started_at)}` : 'none yet',
        last?.status === 'failure' ? 'bad' : '',
      ),
      stat('Last event', st.last_event_at ? when(st.last_event_at) : 'none yet', st.last_event_at ? '' : 'warn'),
      stat('Token', st.token_hint),
    ),
    !st.last_event_at
      ? h(
          'div',
          { class: 'callout warn', 'data-no-events': '' },
          h('strong', null, 'No events from GitHub yet. '),
          st.webhook_created
            ? 'The webhook was added in GitHub; its first delivery appears here.'
            : 'Add the webhook in the repository settings with the URL and secret from Webhook.',
        )
      : null,
    h(
      'section',
      { class: 'card', 'data-section': 'github-options' },
      h('h2', null, 'What runs'),
      h(
        'ul',
        { class: 'change-list' },
        h(
          'li',
          null,
          badge(st.preview_branches ? 'on' : 'off', st.preview_branches ? 'good' : ''),
          ' A preview branch for every pull request from this repository (not from forks)',
        ),
        h(
          'li',
          null,
          badge(st.deploy_on_merge ? 'on' : 'off', st.deploy_on_merge ? 'good' : ''),
          ` New migrations applied when ${st.production_branch} changes`,
        ),
        h(
          'li',
          null,
          badge(st.status_checks ? 'on' : 'off', st.status_checks ? 'good' : ''),
          ' Results as commit statuses: bauta/preview and bauta/deploy',
        ),
      ),
      h(
        'div',
        { class: 'copy-row' },
        h('span', { class: 'muted' }, 'Webhook'),
        h('code', { class: 'truncate', title: st.webhook_url }, st.webhook_url),
        write ? h('button', { class: 'ghost small', onclick: () => void secret() }, 'Show secret') : null,
        write ? h('button', { class: 'ghost small', onclick: () => void rotate() }, 'New secret') : null,
      ),
    ),
    st.previews.length
      ? h(
          'section',
          { class: 'card', 'data-section': 'github-previews' },
          h('h2', null, 'Preview branches'),
          grid(
            ['Branch', 'Pull request', 'Created'],
            st.previews.map((/** @type {any} */ p) => [
              h('a', { href: `#/branches/${encodeURIComponent(p.name)}` }, code(p.name)),
              h(
                'a',
                { href: `${st.repo_url}/pull/${p.pull_request}`, target: '_blank', rel: 'noopener' },
                `#${p.pull_request}`,
              ),
              when(p.created_at),
            ]),
          ),
        )
      : null,
    h(
      'section',
      { class: 'card', 'data-section': 'github-runs' },
      h('h2', null, 'Activity'),
      st.runs.length
        ? grid(
            ['', 'What', 'Commit', 'Result', 'When'],
            st.runs.map((/** @type {any} */ r) => [
              badge(
                r.status,
                r.status === 'failure'
                  ? 'bad'
                  : r.status === 'success'
                    ? 'good'
                    : r.status === 'skipped'
                      ? ''
                      : 'accent',
              ),
              h(
                'span',
                { 'data-run': r.kind },
                h('strong', null, RUN_LABEL[/** @type {'preview'} */ (r.kind)] ?? r.kind),
                r.pull_request
                  ? [
                      ' ',
                      h(
                        'a',
                        { href: `${st.repo_url}/pull/${r.pull_request}`, target: '_blank', rel: 'noopener' },
                        `#${r.pull_request}`,
                      ),
                    ]
                  : null,
                r.title ? h('small', { class: 'muted' }, ` ${r.title}`) : null,
              ),
              r.sha
                ? h(
                    'a',
                    { href: `${st.repo_url}/commit/${r.sha}`, target: '_blank', rel: 'noopener' },
                    code(r.sha.slice(0, 7)),
                  )
                : '',
              runSummary(r),
              when(r.started_at),
            ]),
          )
        : empty('Nothing yet. Open a pull request or push to the production branch.'),
    ),
  );
}
