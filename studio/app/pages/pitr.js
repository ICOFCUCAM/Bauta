// @ts-check
import { api } from '../api.js';
import { bytes, confirmDialog, empty, formDialog, h, icon, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

const OP_LABEL = { base: 'Taking a base backup', recover: 'Recovering', drill: 'Running a recovery drill' };
const duration = (/** @type {number} */ ms) =>
  ms < 1000 ? `${ms} ms` : ms < 120_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
const localTime = (/** @type {string} */ iso) => new Date(iso).toLocaleString(undefined, { timeZoneName: 'short' });
const tone = (/** @type {string} */ state) =>
  ({ completed: 'good', failed: 'bad', skipped: 'warn', running: 'warn' })[state] ?? '';

/**
 * Point-in-time recovery: WAL streaming status, the recoverable window, restore points, base
 * backups, recoveries and drills. Shown on the Backups page.
 * @returns {Promise<HTMLElement>}
 */
export async function pitrSection() {
  const d = await api.get('/admin/v1/backups/pitr');
  const { settings, stream, slot, window: win, current, bases, recoveries, points, objectives } = d;
  if (current || recoveries.some((/** @type {any} */ r) => r.state === 'running')) {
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

  if (!settings.enabled) {
    return h(
      'section',
      { class: 'card', 'aria-labelledby': 'pitr-title' },
      h('h2', { id: 'pitr-title' }, 'Point-in-time recovery'),
      h(
        'p',
        { class: 'muted' },
        'Off. Daily backups can lose up to a day of changes; point-in-time recovery can go back to any second. It is turned on in the environment, not here: it streams WAL from a replication slot, which needs database changes (some need a PostgreSQL restart), and a slot left behind keeps WAL on the database server.',
      ),
      d.readiness
        ? h(
            'div',
            { 'data-part': 'pitr-readiness' },
            h(
              'ul',
              { class: 'checklist' },
              d.readiness.checks.map((/** @type {any} */ c) =>
                h(
                  'li',
                  null,
                  h('span', { class: ['badge', c.ok ? 'good' : 'warn'] }, c.ok ? 'ready' : 'to do'),
                  ' ',
                  c.label,
                ),
              ),
            ),
            h('h3', null, 'To turn it on'),
            h(
              'ol',
              null,
              d.readiness.steps.map((/** @type {string} */ s) => h('li', null, s)),
            ),
            h('p', { class: 'fine' }, 'See docs/backups.md for the details.'),
          )
        : null,
      slot.exists && !slot.active
        ? h(
            'div',
            { class: 'callout bad' },
            `Replication slot ${settings.slot} is left over and makes the database server keep WAL (${bytes(slot.retained_bytes)} so far). `,
            h(
              'button',
              {
                class: 'danger',
                onclick: async () => {
                  if (await confirmDialog(`Drop replication slot ${settings.slot}?`, 'Drop slot'))
                    await act(() => api.del('/admin/v1/backups/pitr/slot'), 'Slot dropped')();
                },
              },
              'Drop slot',
            ),
          )
        : null,
    );
  }

  // What a recovery produces (gap batch 9: restoring without switching over by hand).
  const ACTIONS = {
    new: 'Restore into a new database',
    inplace: 'Restore in place (replaces the current data)',
    folder: 'Prepare a folder and switch over by hand',
  };
  const recover = async (/** @type {any} */ point) => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const v = await formDialog(
      point ? `Recover to "${point.name}"` : 'Recover to a moment',
      [
        ...(point
          ? []
          : [
              {
                name: 'time',
                label: `Time (${zone})`,
                type: 'datetime-local',
                step: '1',
                required: true,
                hint: win.from ? `Possible from ${localTime(win.from)} until a moment ago.` : undefined,
              },
            ]),
        {
          name: 'action',
          label: 'Then',
          type: 'select',
          options: Object.values(ACTIONS),
          value: ACTIONS.new,
          hint: 'Restoring runs the recovered database to copy it: it needs PostgreSQL server binaries of the same version (PG_BIN_DIR). Stored files are not rewound.',
        },
        {
          name: 'database',
          label: 'New database name (optional)',
          placeholder: 'empty: <database>_pitr_<id>',
        },
        {
          name: 'directory',
          label: 'Folder for a prepared recovery (optional)',
          placeholder: 'absolute path; empty: inside the backup folder',
        },
      ],
      'Start',
    );
    if (!v) return;
    /** @type {Record<string, any>} */
    const target = point ? { point_id: point.id } : { target_time: new Date(v.time).toISOString() };
    if (v.action === ACTIONS.folder) {
      await act(
        () => api.post('/admin/v1/backups/pitr/recover', { ...target, directory: v.directory || undefined }),
        'Recovery started',
      )();
      return;
    }
    const inPlace = v.action === ACTIONS.inplace;
    if (
      inPlace &&
      !(await confirmDialog(
        'Every table goes back to that moment; changes made since are lost (a safety backup is taken first). Stored files are not changed.',
        'Restore in place',
      ))
    )
      return;
    await act(
      () =>
        api.post('/admin/v1/backups/pitr/restore', {
          ...target,
          mode: inPlace ? 'in_place' : 'new_database',
          ...(inPlace ? { confirm: 'restore' } : v.database ? { database: v.database } : {}),
        }),
      'Restore started',
    )();
  };

  const streaming = slot.active;
  return h(
    'section',
    { class: 'stack', 'aria-labelledby': 'pitr-title' },
    h(
      'div',
      { class: 'page-subheader' },
      h('h2', { id: 'pitr-title' }, 'Point-in-time recovery'),
      h(
        'div',
        { class: 'toolbar' },
        h('button', { disabled: Boolean(current) || !win.from, onclick: () => recover(null) }, 'Recover to a moment…'),
        h(
          'button',
          {
            class: 'secondary',
            onclick: async () => {
              const v = await formDialog(
                'Create a restore point',
                [{ name: 'name', label: 'Name', required: true, placeholder: 'before the pricing migration' }],
                'Create',
              );
              if (v)
                await act(() => api.post('/admin/v1/backups/pitr/points', { name: v.name }), 'Restore point created')();
            },
          },
          'Create restore point…',
        ),
        h(
          'button',
          {
            class: 'secondary',
            disabled: Boolean(current) || !win.from,
            onclick: act(() => api.post('/admin/v1/backups/pitr/drill', {}), 'Recovery drill started'),
          },
          'Run recovery drill',
        ),
        h(
          'button',
          {
            class: 'secondary',
            disabled: Boolean(current) || !streaming,
            onclick: act(() => api.post('/admin/v1/backups/pitr/base', {}), 'Base backup started'),
          },
          icon('archive'),
          'Take base backup',
        ),
      ),
    ),
    current
      ? h(
          'div',
          { class: 'callout warn', role: 'status' },
          `${OP_LABEL[/** @type {'base'|'recover'|'drill'} */ (current.op)]}… started ${when(current.started_at)}`,
        )
      : null,
    stream?.error && !streaming ? h('div', { class: 'callout bad' }, stream.error) : null,
    h(
      'section',
      { class: 'stats' },
      stat('WAL stream', streaming ? 'connected' : 'stopped', streaming ? 'good' : 'bad'),
      stat('Recoverable from', win.from ? when(win.from) : 'no base backup yet', win.from ? '' : 'warn'),
      stat('Last WAL received', stream?.last_wal_at ? when(stream.last_wal_at) : '—'),
      stat('WAL kept on the server', slot.exists ? bytes(slot.retained_bytes) : '—'),
    ),
    objectives ? measured(objectives) : null,
    h(
      'div',
      { class: 'card' },
      h(
        'dl',
        { class: 'kv' },
        ...[
          ['Base backups (UTC)', h('code', null, settings.base_schedule)],
          ['Next base backup', settings.next_base_at ? when(settings.next_base_at) : '—'],
          ['Keep', `${settings.retention_days} days of recovery`],
          ['Replication slot', h('code', null, settings.slot)],
          ['Streaming server', stream?.leader ?? '—'],
          [
            'Encryption',
            settings.encrypted
              ? h('span', { class: 'badge good' }, 'AES-256-GCM')
              : h('span', { class: 'badge warn' }, 'off: set BACKUP_ENCRYPTION_KEY'),
          ],
        ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h3', null, 'Restore points'),
      points.length
        ? h(
            'table',
            { class: 'grid' },
            h('thead', null, h('tr', null, h('th', null, 'Name'), h('th', null, 'Created'), h('th', null, ''))),
            h(
              'tbody',
              null,
              points.map((/** @type {any} */ p) =>
                h(
                  'tr',
                  null,
                  h('td', null, p.name),
                  h('td', { title: p.created_at }, localTime(p.created_at)),
                  h(
                    'td',
                    null,
                    h(
                      'button',
                      {
                        class: 'ghost',
                        disabled: Boolean(current) || !win.from || p.created_at < win.from,
                        onclick: () => recover(p),
                      },
                      'Recover to this point…',
                    ),
                  ),
                ),
              ),
            ),
          )
        : empty('No restore points. Create one before a risky change, to recover to exactly that moment.'),
    ),
    h(
      'div',
      { class: 'card' },
      h('h3', null, 'Recoveries and drills'),
      recoveries.length
        ? h(
            'ul',
            { class: 'plain stack' },
            recoveries.map((/** @type {any} */ r) =>
              h(
                'li',
                null,
                h('span', { class: ['badge', tone(r.state)] }, r.state),
                ' ',
                h(
                  'strong',
                  null,
                  r.kind === 'drill'
                    ? 'Drill'
                    : r.kind === 'restore'
                      ? r.mode === 'in_place'
                        ? 'Restore in place'
                        : 'Restore into a new database'
                      : 'Recovery',
                ),
                ` to ${localTime(r.target_time)}${r.point ? ` (restore point "${r.point.name}")` : ''}`,
                r.duration_ms ? ` · ${duration(r.duration_ms)}` : '',
                ` · ${when(r.started_at)}`,
                r.kind === 'restore' && r.database && r.state === 'completed'
                  ? h(
                      'div',
                      null,
                      'Database: ',
                      h('code', null, r.database),
                      r.safety_backup ? [' · safety backup ', h('code', null, r.safety_backup)] : null,
                    )
                  : null,
                r.directory && r.state === 'completed'
                  ? h('div', null, 'Folder: ', h('code', null, r.directory))
                  : null,
                r.error ? h('p', { class: 'error' }, r.error) : null,
                r.details.length
                  ? h(
                      'ul',
                      { class: 'plain muted' },
                      r.details.map((/** @type {string} */ x) => h('li', null, x)),
                    )
                  : null,
              ),
            ),
          )
        : empty('None yet. Run a recovery drill to prove recovery works and to measure how long it takes.'),
    ),
    h(
      'div',
      { class: 'card' },
      h('h3', null, 'Base backups'),
      bases.length
        ? h(
            'ul',
            { class: 'plain stack' },
            bases.map((/** @type {any} */ b) =>
              h(
                'li',
                null,
                h('span', { class: ['badge', tone(b.state)] }, b.state),
                ' ',
                h('code', null, b.id),
                ` · ${b.kind}`,
                b.file ? ` · ${bytes(b.file.bytes)}` : '',
                b.consistent_at ? ` · recovery possible from ${when(b.consistent_at)}` : '',
                b.error ? h('p', { class: 'error' }, b.error) : null,
                h(
                  'button',
                  {
                    class: 'ghost',
                    'aria-label': `Delete base backup ${b.id}`,
                    onclick: async () => {
                      if (
                        await confirmDialog(
                          `Delete base backup ${b.id}? Moments before the next base backup can no longer be recovered.`,
                        )
                      )
                        await act(() => api.del(`/admin/v1/backups/pitr/base/${b.id}`), 'Base backup deleted')();
                    },
                  },
                  icon('trash'),
                ),
              ),
            ),
          )
        : empty('No base backups yet: the first is taken automatically once WAL streams.'),
    ),
  );
}

/** A duration in seconds, short: 0.4 s, 12 s, 3 min, 2.5 h. */
const dur = (/** @type {number} */ sec) =>
  sec < 10
    ? `${Math.round(sec * 10) / 10} s`
    : sec < 120
      ? `${Math.round(sec)} s`
      : sec < 7200
        ? `${Math.round(sec / 60)} min`
        : `${Math.round(sec / 360) / 10} h`;

/**
 * Measured recovery objectives (M2.4): what would be lost and how long recovery took, from the live
 * stream and from real drills. These are measurements, not promises; see docs/operations/disaster-recovery.md.
 */
function measured(/** @type {any} */ o) {
  const r = o.rto;
  return h(
    'section',
    { class: 'card', 'aria-labelledby': 'pitr-objectives' },
    h('h3', { id: 'pitr-objectives' }, 'Measured recovery objectives'),
    h(
      'div',
      { class: 'stats' },
      stat(
        'RPO on this host (stream lag)',
        o.rpo.local_seconds === null ? 'stream down' : dur(o.rpo.local_seconds),
        o.rpo.local_seconds === null ? 'bad' : o.rpo.local_seconds > 60 ? 'warn' : 'good',
      ),
      stat(
        'RPO if this host is lost (off-site copy age)',
        o.rpo.offsite_seconds === null ? 'no off-site copy' : dur(o.rpo.offsite_seconds),
        o.rpo.offsite_seconds === null ? 'warn' : '',
      ),
      stat(
        r ? `RTO, last drill (median of ${r.drills}: ${dur(r.median_ms / 1000)})` : 'RTO',
        r ? dur(r.last_ms / 1000) : 'no drill has passed',
        r ? '' : 'warn',
      ),
    ),
    h(
      'p',
      { class: 'fine' },
      'RTO is the time a drill took from base backup to a running recovered server; a real restore adds moving traffic to it. See docs/operations/disaster-recovery.md.',
    ),
  );
}
