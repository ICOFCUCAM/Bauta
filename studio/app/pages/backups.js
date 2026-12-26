// @ts-check
import { api } from '../api.js';
import { bytes, confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { pitrSection } from './pitr.js';

/** Backups whose details are open: kept across the automatic refreshes while a job runs. */
const openIds = new Set();

const OP_LABEL = { backup: 'Backing up', verify: 'Running a restore test on', restore: 'Restoring' };
const duration = (/** @type {number} */ ms) =>
  ms < 1000 ? `${ms} ms` : ms < 120_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;

/** @param {any} v */
function verificationBadge(v) {
  if (!v) return h('span', { class: 'badge' }, 'not tested');
  const tone = { passed: 'good', failed: 'bad', skipped: 'warn' }[
    /** @type {'passed'|'failed'|'skipped'} */ (v.status)
  ];
  return h(
    'span',
    { class: ['badge', tone] },
    v.status === 'passed' ? `restore test passed (${duration(v.duration_ms)})` : `restore test ${v.status}`,
  );
}

/**
 * Schedule and retention are runtime settings (Project settings → Backups): saved here, they apply
 * on every server at once. @param {any} settings
 */
async function editSchedule(settings) {
  const v = await formDialog(
    'Backup schedule',
    [
      {
        name: 'schedule',
        label: 'Schedule (UTC)',
        value: settings.schedule ?? 'off',
        hint: 'Cron (minute hour day month weekday), @hourly, @daily, @weekly, or off for manual backups only.',
        required: true,
      },
      { name: 'count', label: 'Backups to keep', type: 'number', value: settings.retention.count, required: true },
      { name: 'days', label: 'Keep for (days)', type: 'number', value: settings.retention.days, required: true },
    ],
    'Save',
  );
  if (!v) return;
  try {
    await api.patch('/admin/v1/settings', {
      values: {
        BACKUP_SCHEDULE: String(v.schedule).trim(),
        BACKUP_RETENTION_COUNT: Number(v.count),
        BACKUP_RETENTION_DAYS: Number(v.days),
      },
    });
    toast('Backup schedule saved');
  } catch (e) {
    reportError(e);
  }
  refresh();
}

export async function backupsPage() {
  const data = await api.get('/admin/v1/backups');
  const { settings, backups, current } = data;
  // While something runs, keep the page current.
  if (current) {
    setTimeout(() => {
      if (location.hash === '#/backups') refresh();
    }, 2000);
  }

  const act = (/** @type {() => Promise<unknown>} */ fn, /** @type {string} */ msg) => async () => {
    try {
      await fn();
      toast(msg);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const restore = async (/** @type {any} */ b) => {
    const mode = await dialog(`Restore ${b.id}`, (close) =>
      h(
        'div',
        { class: 'stack' },
        h('p', null, `Backup from ${new Date(b.started_at).toLocaleString()}. Choose how to restore it:`),
        h(
          'button',
          { class: 'secondary', onclick: () => close('new_database') },
          h('strong', null, 'Into a new database (recommended)'),
        ),
        h(
          'p',
          { class: 'muted' },
          'Creates a separate database and storage folder. Nothing running is touched; you switch over when ready.',
        ),
        h(
          'button',
          { class: 'danger', onclick: () => close('in_place') },
          h('strong', null, 'In place, replacing current data'),
        ),
        h(
          'p',
          { class: 'muted' },
          'Takes a safety backup first, pauses the API during the restore, and keeps the current files. Changes made after this backup are lost.',
        ),
      ),
    );
    if (!mode) return;
    if (mode === 'new_database') {
      const v = await formDialog(
        'Restore into a new database',
        [
          {
            name: 'database',
            label: 'New database name',
            placeholder: 'leave empty for an automatic name',
            hint: 'Lowercase letters, digits and _',
          },
        ],
        'Restore',
      );
      if (!v) return;
      await act(
        () => api.post(`/admin/v1/backups/${b.id}/restore`, { mode, database: v.database || undefined }),
        'Restore started',
      )();
    } else {
      const v = await formDialog(
        'Restore in place',
        [
          {
            name: 'confirm',
            label: `Type ${b.id} to confirm`,
            required: true,
            hint: 'This replaces the current database and files.',
          },
        ],
        'Replace current data',
      );
      if (!v) return;
      if (v.confirm !== b.id) return reportError(new Error('The confirmation did not match the backup id'));
      await act(() => api.post(`/admin/v1/backups/${b.id}/restore`, { mode, confirm: v.confirm }), 'Restore started')();
    }
  };

  const pitr = await pitrSection().catch((e) =>
    h('div', { class: 'callout bad' }, `Point-in-time recovery: ${e.message}`),
  );
  const latest = backups.find((/** @type {any} */ b) => b.state === 'completed');
  const verified = backups.find((/** @type {any} */ b) => b.verification);

  return h(
    'div',
    null,
    pageHeader(
      'Backups',
      h(
        'button',
        { disabled: Boolean(current), onclick: act(() => api.post('/admin/v1/backups', {}), 'Backup started') },
        icon('archive'),
        'Back up now',
      ),
      'Database and storage files, tested by restoring them',
    ),
    current
      ? h(
          'div',
          { class: 'callout warn', role: 'status' },
          `${OP_LABEL[/** @type {'backup'|'verify'|'restore'} */ (current.op)]} ${current.id}… started ${when(current.started_at)}`,
        )
      : null,
    data.maintenance
      ? h('div', { class: 'callout bad' }, 'A restore is replacing the live data: the API is paused.')
      : null,
    h(
      'section',
      { class: 'stats' },
      stat('Last backup', latest ? when(latest.started_at) : 'never', latest ? '' : 'bad'),
      stat(
        'Last restore test',
        verified ? verified.verification.status : 'none',
        verified
          ? { passed: 'good', failed: 'bad', skipped: 'warn' }[/** @type {'passed'} */ (verified.verification.status)]
          : 'warn',
      ),
      stat(
        'Measured restore time',
        verified?.verification?.status === 'passed' ? duration(verified.verification.duration_ms) : '—',
      ),
      stat('Size', latest ? bytes(latest.size_bytes) : '—'),
    ),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', null, 'Settings'),
        h('button', { class: 'secondary small', onclick: () => void editSchedule(settings) }, 'Change schedule'),
      ),
      h(
        'dl',
        { class: 'kv' },
        ...[
          [
            'Schedule (UTC)',
            settings.enabled && settings.schedule
              ? h('code', null, settings.schedule)
              : h('span', { class: 'badge warn' }, 'off: manual only'),
          ],
          ['Next backup', settings.next_run_at ? when(settings.next_run_at) : '—'],
          [
            'Keep',
            `the newest ${settings.retention.count}, at most ${settings.retention.days} days (the newest tested backup is always kept)`,
          ],
          ['Restore test after each backup', settings.verify ? 'On' : 'Off'],
          [
            'Encryption',
            settings.encrypted
              ? h('span', { class: 'badge good' }, 'AES-256-GCM')
              : h('span', { class: 'badge warn' }, 'off: set BACKUP_ENCRYPTION_KEY'),
          ],
          ['Location', h('code', null, settings.dir)],
        ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
      ),
    ),
    backups.length === 0
      ? empty('No backups yet. Take one now, then set a schedule (Change schedule) so they happen automatically.')
      : h(
          'div',
          { class: 'stack' },
          backups.map((/** @type {any} */ b) =>
            h(
              'details',
              {
                class: 'card log-entry',
                open: openIds.has(b.id),
                ontoggle: (/** @type {Event} */ e) => {
                  if (/** @type {HTMLDetailsElement} */ (e.target).open) openIds.add(b.id);
                  else openIds.delete(b.id);
                },
              },
              h(
                'summary',
                null,
                h(
                  'span',
                  { class: ['badge', b.state === 'completed' ? 'good' : b.state === 'failed' ? 'bad' : 'warn'] },
                  b.state,
                ),
                ' ',
                h('code', null, b.id),
                ` · ${b.kind} · ${when(b.started_at)} · ${bytes(b.size_bytes)} `,
                verificationBadge(b.verification),
              ),
              b.error ? h('p', { class: 'error' }, b.error) : null,
              b.manifest
                ? h(
                    'p',
                    { class: 'muted' },
                    `${Object.keys(b.manifest.row_counts).length} tables, ${Object.values(b.manifest.row_counts).reduce((/** @type {number} */ a, /** @type {number} */ n) => a + n, 0)} rows, ${b.manifest.storage.files} files · BautaBase ${b.manifest.bauta_version} · PostgreSQL ${b.manifest.postgres_version}${b.manifest.encryption ? ' · encrypted' : ''}`,
                  )
                : null,
              b.verification
                ? h(
                    'ul',
                    { class: 'plain' },
                    b.verification.details.map((/** @type {string} */ d) => h('li', null, d)),
                  )
                : null,
              b.restores.length
                ? h(
                    'p',
                    null,
                    'Restored: ',
                    b.restores
                      .map(
                        (/** @type {any} */ r) =>
                          `${when(r.at)} (${r.mode === 'in_place' ? 'in place' : `into ${r.database}`}, ${duration(r.duration_ms)})`,
                      )
                      .join('; '),
                  )
                : null,
              h(
                'div',
                { class: 'toolbar' },
                b.state === 'completed'
                  ? [
                      h(
                        'button',
                        {
                          class: 'secondary',
                          disabled: Boolean(current),
                          onclick: act(() => api.post(`/admin/v1/backups/${b.id}/verify`, {}), 'Restore test started'),
                        },
                        'Run restore test',
                      ),
                      h(
                        'button',
                        { class: 'secondary', disabled: Boolean(current), onclick: () => restore(b) },
                        'Restore…',
                      ),
                    ]
                  : null,
                h(
                  'button',
                  {
                    class: 'ghost',
                    'aria-label': `Delete backup ${b.id}`,
                    onclick: async () => {
                      if (await confirmDialog(`Delete backup ${b.id}? This cannot be undone.`)) {
                        await act(() => api.del(`/admin/v1/backups/${b.id}`), 'Backup deleted')();
                      }
                    },
                  },
                  icon('trash'),
                  'Delete',
                ),
              ),
            ),
          ),
        ),
    pitr,
  );
}
