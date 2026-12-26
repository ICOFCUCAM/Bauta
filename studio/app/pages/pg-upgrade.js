// @ts-check
import { api } from '../api.js';
import { bytes, confirmDialog, dialog, h, replace, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * Settings → Database → Postgres version (theme 8I): the server's version, past and running
 * upgrades with their logs, and an upgrade to a newer server (Check, then Start), followed live.
 */

/** @typedef {{ id: string; level: 'ok' | 'info' | 'warn' | 'block'; title: string; detail?: string }} Check */
/**
 * @typedef {{ id: string; method: string; status: string; step: string; started_at: string; finished_at?: string;
 *   from_version: string | null; to_version: string | null; target: string | null; read_only: boolean;
 *   read_only_applied: boolean; checks: Check[]; databases: { name: string; tables: number; rows: number; mismatches: unknown[] }[];
 *   warnings: string[]; error?: string; next_steps: string[] }} Job
 */

const MARK = { ok: '✓', info: '·', warn: '!', block: '✗' };
const TONE = { succeeded: 'good', failed: 'bad', cancelled: '', running: 'accent' };

/** @param {Check[]} checks */
const checkList = (checks) =>
  h(
    'ul',
    { class: 'check-list', 'data-checks': '' },
    checks.map((c) =>
      h(
        'li',
        { class: `check-${c.level}` },
        h('span', { class: 'check-mark', 'aria-hidden': 'true' }, MARK[c.level]),
        h('div', null, h('strong', null, c.title), c.detail ? h('div', { class: 'fine muted' }, c.detail) : null),
      ),
    ),
  );

/** Follow a job: its state and its log, until it is no longer running. @param {string} id */
async function follow(id) {
  const log = h('pre', { class: 'upgrade-log', 'data-upgrade-log': '', 'aria-live': 'polite' });
  const state = h('div', { class: 'stack' });
  let from = 0;
  let stop = false;
  const cancel = /** @type {HTMLButtonElement} */ (
    h(
      'button',
      {
        type: 'button',
        class: 'ghost',
        onclick: async () => {
          try {
            await api.post(`/admin/v1/database/upgrade/${id}/cancel`);
            toast('Cancelling: the old database is made writable again');
          } catch (e) {
            reportError(e);
          }
        },
      },
      'Cancel upgrade',
    )
  );
  /** @param {Job} j */
  const render = (j) => {
    cancel.hidden = j.status !== 'running';
    replace(
      state,
      h(
        'p',
        null,
        h(
          'span',
          { class: `badge ${TONE[/** @type {keyof typeof TONE} */ (j.status)] ?? ''}`, 'data-status': j.status },
          j.status,
        ),
        ' ',
        `${j.from_version ?? ''} → ${j.to_version ?? ''}`,
        j.status === 'running' ? h('span', { class: 'muted' }, ` · ${j.step}`) : null,
      ),
      j.error ? h('p', { class: 'callout bad' }, j.error) : null,
      j.databases.length
        ? h(
            'ul',
            { class: 'plain-list' },
            j.databases.map((d) =>
              h(
                'li',
                null,
                h('code', null, d.name),
                ` ${d.tables} tables, ${d.rows.toLocaleString()} rows`,
                d.mismatches.length
                  ? h('span', { class: 'badge warn' }, ` ${d.mismatches.length} differ`)
                  : j.status === 'succeeded'
                    ? ' · all equal'
                    : '',
              ),
            ),
          )
        : null,
      j.warnings.map((w) => h('p', { class: 'callout warn' }, w)),
      j.next_steps.length
        ? h(
            'div',
            { class: 'callout good' },
            h('strong', null, 'Next'),
            h(
              'ol',
              null,
              j.next_steps.map((n) => h('li', null, n)),
            ),
          )
        : null,
    );
  };
  const tick = async () => {
    if (stop) return;
    try {
      /** @type {{ job: Job; log: { text: string; next: number } }} */
      const r = await api.get(`/admin/v1/database/upgrade/${id}?from=${from}`);
      if (r.log.text) {
        log.textContent += r.log.text;
        log.scrollTop = log.scrollHeight;
      }
      from = r.log.next;
      render(r.job);
      if (r.job.status === 'running' || r.log.text) setTimeout(tick, 1000);
    } catch (e) {
      reportError(e);
    }
  };
  void tick();
  await dialog('Postgres upgrade', (close) =>
    h(
      'div',
      { class: 'stack upgrade-follow' },
      state,
      log,
      h(
        'div',
        { class: 'actions' },
        cancel,
        h(
          'button',
          {
            type: 'button',
            onclick: () => {
              stop = true;
              close(true);
            },
          },
          'Done',
        ),
      ),
    ),
  );
  stop = true;
  refresh();
}

/** The two-step dialog: the new server, Check, then Start. */
async function startUpgrade() {
  const url = /** @type {HTMLInputElement} */ (
    h('input', {
      name: 'target_url',
      required: true,
      autocomplete: 'off',
      spellcheck: false,
      placeholder: 'postgres://postgres:…@db-17:5432/postgres',
    })
  );
  const readOnly = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', name: 'read_only', checked: true }));
  const result = h('div', { class: 'stack' });
  const start = /** @type {HTMLButtonElement} */ (h('button', { type: 'submit', disabled: true }, 'Start upgrade'));
  const check = h(
    'button',
    {
      type: 'button',
      class: 'secondary',
      onclick: async () => {
        start.disabled = true;
        replace(result, h('p', { class: 'muted' }, 'Checking…'));
        try {
          /** @type {{ checks: Check[]; ready: boolean }} */
          const r = await api.post('/admin/v1/database/upgrade/check', { target_url: url.value.trim() });
          replace(
            result,
            checkList(r.checks),
            r.ready ? null : h('p', { class: 'callout bad' }, 'Fix the ✗ items, then check again.'),
          );
          start.disabled = !r.ready;
        } catch (e) {
          replace(result);
          reportError(e);
        }
      },
    },
    'Check',
  );
  url.oninput = () => {
    start.disabled = true;
  };
  const go = await dialog('Upgrade to a newer Postgres', (close) =>
    h(
      'form',
      {
        class: 'form upgrade-form',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          close({ target_url: url.value.trim(), read_only: readOnly.checked });
        },
      },
      h(
        'p',
        null,
        'BautaBase copies roles, this database and every branch database to a new, empty server running the newer version, compares every table, and rebuilds statistics. This server is not changed, so you switch DATABASE_URL only when the copy is right.',
      ),
      h('label', null, h('span', null, 'New server'), url),
      h(
        'label',
        { class: 'check' },
        readOnly,
        h(
          'span',
          null,
          'Make this database read-only during the copy (recommended: nothing written meanwhile is lost)',
        ),
      ),
      h('div', { class: 'toolbar' }, check),
      result,
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', class: 'ghost', onclick: () => close(undefined) }, 'Cancel'),
        start,
      ),
    ),
  );
  if (!go) return;
  if (
    go.read_only &&
    !(await confirmDialog('Writes to this project fail until the copy ends. Start the upgrade?', 'Start upgrade'))
  )
    return;
  try {
    /** @type {Job} */
    const job = await api.post('/admin/v1/database/upgrade', go);
    await follow(job.id);
  } catch (e) {
    reportError(e);
  }
}

/** @param {Job} j */
async function release(j) {
  if (
    !(await confirmDialog(
      'Make the old database writable again? Do this only if you are not switching to the new server.',
      'Make writable',
    ))
  )
    return;
  try {
    await api.post(`/admin/v1/database/upgrade/${j.id}/release`);
    toast('The old database is writable again');
    refresh();
  } catch (e) {
    reportError(e);
  }
}

/** The Postgres version card. */
export async function pgVersionCard() {
  /** @type {any} */
  const s = await api.get('/admin/v1/database/upgrade').catch(() => null);
  if (!s) return null;
  const can = api.can('backups:restore');
  /** @type {Job[]} */
  const jobs = s.jobs;
  const stuck = jobs.find((j) => j.read_only_applied && j.status !== 'running');
  return h(
    'section',
    { class: 'card stack', 'data-card': 'pg-version' },
    h(
      'div',
      { class: 'section-head' },
      h('h2', null, 'Postgres version'),
      can
        ? s.running
          ? h('button', { onclick: () => follow(s.running) }, 'Follow the running upgrade')
          : h('button', { onclick: startUpgrade }, 'Upgrade…')
        : null,
    ),
    s.server
      ? h(
          'p',
          null,
          h('strong', null, s.server.version),
          ` · ${bytes(s.server.size_bytes)} · ${s.server.extensions.length} extensions · ${s.databases.length} database${s.databases.length === 1 ? '' : 's'} (with branches)`,
        )
      : h('p', { class: 'muted' }, 'The server could not be reached.'),
    h(
      'p',
      { class: 'fine muted' },
      `Client tools: PostgreSQL ${s.client_tools_major ?? 'not found'}. `,
      s.installed_servers.length
        ? `Server binaries for in-place upgrades: ${s.installed_servers.map((/** @type {any} */ v) => v.major).join(', ')} (node dist/index.js pg-upgrade --data-dir …). `
        : '',
      h(
        'a',
        { href: '/docs/database#postgres-major-upgrades', target: '_blank', rel: 'noopener' },
        'How upgrades work',
      ),
    ),
    stuck
      ? h(
          'div',
          { class: 'callout warn' },
          'This database is read-only after the upgrade ',
          h('code', null, stuck.id),
          ', so nothing is written here by mistake. Switch DATABASE_URL to the new server, or ',
          can
            ? h('button', { class: 'ghost', onclick: () => release(stuck) }, 'make it writable again')
            : 'ask an owner to make it writable again',
          '.',
        )
      : null,
    jobs.length
      ? h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'data-upgrades': '' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Started', 'Method', 'Versions', 'Status', ''].map((c) => h('th', null, c)),
              ),
            ),
            h(
              'tbody',
              null,
              jobs.map((j) =>
                h(
                  'tr',
                  null,
                  h('td', { title: j.started_at }, when(j.started_at)),
                  h('td', null, j.method === 'copy' ? 'Copy to new server' : 'pg_upgrade in place'),
                  h(
                    'td',
                    null,
                    `${j.from_version?.replace(/ \(.*\)$/, '') ?? '?'} → ${j.to_version?.replace(/ \(.*\)$/, '') ?? '?'}`,
                  ),
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      {
                        class: `badge ${TONE[/** @type {keyof typeof TONE} */ (j.status)] ?? ''}`,
                        'data-status': j.status,
                      },
                      j.status,
                    ),
                  ),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h('button', { class: 'ghost', onclick: () => follow(j.id) }, 'Log'),
                  ),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No upgrades yet.'),
  );
}
