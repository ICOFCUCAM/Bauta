// @ts-check
/**
 * Database → Failover: the primary, its standbys, and moving to a standby (docs/database.md#failover).
 */
import { api } from '../api.js';
import { empty, formDialog, h, stat, toast } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { badge, code, grid } from './database.js';

const STATE = /** @type {Record<string, [string, string]>} */ ({
  primary: ['primary', 'good'],
  standby: ['standby, streaming', 'good'],
  standby_not_streaming: ['standby, not streaming', 'warn'],
  old_primary: ['old primary', 'warn'],
  not_primary: ['not a primary', 'bad'],
  unreachable: ['unreachable', 'bad'],
});

const KIND = /** @type {Record<string, string>} */ ({
  switchover: 'Planned switchover',
  promotion: 'Promotion',
  automatic: 'Automatic failover',
  followed: 'Followed another server',
  blocked: 'Automatic failover blocked',
  conflict: 'Two primaries',
  failed: 'Failed',
});

/** @param {number | null} b */
const bytes = (b) =>
  b === null || b === undefined
    ? '—'
    : b < 1024
      ? `${b} B`
      : b < 1024 ** 2
        ? `${(b / 1024).toFixed(1)} KB`
        : `${(b / 1024 ** 2).toFixed(1)} MB`;

export async function failoverTab() {
  const s = await api.get('/admin/v1/database/failover');
  const write = api.can('backups:restore');
  if (!s.enabled)
    return h(
      'div',
      null,
      empty('No standby is set up, so there is nothing to fail over to.'),
      h(
        'div',
        { class: 'stack' },
        h(
          'p',
          null,
          'On a server made with bauta deploy init, add one (same server, or a second one with --primary-ip and --standby-ip):',
        ),
        code('bauta deploy add-standby'),
        h(
          'p',
          { class: 'fine' },
          'Elsewhere, set DATABASE_FAILOVER_HOSTS to your standbys (host:port, same user and password as DATABASE_URL).',
        ),
      ),
    );
  const primaryDown = s.servers.find((/** @type {any} */ x) => x.host === s.primary)?.state !== 'primary';
  /** @param {any} x @param {'switchover' | 'promote'} mode */
  const move = async (x, mode) => {
    const v = await formDialog(
      mode === 'switchover' ? `Switch over to ${x.host}` : `Promote ${x.host}`,
      [
        {
          name: 'confirm',
          label:
            mode === 'switchover'
              ? `The primary becomes read-only, ${x.host} catches up with its last write and takes over; requests in flight for a few seconds may fail. Type ${x.host} to confirm.`
              : `The primary is down. ${x.host} takes over as it is: writes it hadn't received (about ${bytes(x.lag_bytes)}) are lost. Type ${x.host} to confirm.`,
          required: true,
        },
      ],
      mode === 'switchover' ? 'Switch over' : 'Promote',
    );
    if (!v) return;
    try {
      const r = await api.post('/admin/v1/database/failover', { target: x.host, mode, confirm: v.confirm });
      toast(`The primary is now ${r.primary}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const ready = s.servers.filter((/** @type {any} */ x) => x.state === 'standby').length;
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'card-head' },
      h(
        'p',
        { class: 'muted' },
        'Standbys are streaming copies of the database. If the primary fails, one takes over and every BautaBase server moves to it; a primary that comes back is never used again until it is rebuilt as a standby.',
      ),
    ),
    h(
      'div',
      { class: 'stats' },
      stat('Primary', s.primary, primaryDown ? 'bad' : 'good'),
      stat('Standbys ready', `${ready} of ${s.servers.length - 1}`, ready ? 'good' : 'bad'),
      stat('Automatic failover', s.automatic ? `after ${s.after_seconds} s` : 'off', s.automatic ? 'good' : ''),
    ),
    primaryDown && s.primary_down_since
      ? h(
          'p',
          { class: 'callout bad' },
          `The primary has been unreachable since ${new Date(s.primary_down_since).toLocaleTimeString()}.`,
        )
      : null,
    grid(
      ['Server', 'State', 'Timeline', 'Behind by', ''],
      s.servers.map((/** @type {any} */ x) => {
        const [label, tone] = STATE[x.state] ?? [x.state, ''];
        const standby = x.state === 'standby' || x.state === 'standby_not_streaming';
        return [
          code(x.host),
          h(
            'div',
            null,
            badge(label, tone),
            x.read_only ? h('span', { class: 'muted' }, ' · read-only') : null,
            x.error ? h('div', { class: 'fine' }, x.error) : null,
            x.state === 'old_primary'
              ? h('div', { class: 'fine' }, 'Rebuild it as a standby: standby/rejoin.sh (docs/database.md#failover).')
              : null,
          ),
          x.timeline === null ? '—' : String(x.timeline),
          x.host === s.primary ? '—' : bytes(x.lag_bytes),
          standby
            ? h(
                'div',
                { class: 'row-actions' },
                primaryDown
                  ? h(
                      'button',
                      { class: 'ghost small', onclick: () => void move(x, 'promote'), disabled: !write },
                      'Promote',
                    )
                  : h(
                      'button',
                      {
                        class: 'ghost small',
                        onclick: () => void move(x, 'switchover'),
                        disabled: !write || x.state !== 'standby',
                      },
                      'Switch over',
                    ),
              )
            : '',
        ];
      }),
    ),
    s.automatic
      ? h(
          'div',
          { class: 'stack' },
          h('h3', null, 'Automatic failover'),
          h(
            'p',
            { class: 'fine' },
            `A standby is promoted on its own when the primary has been unreachable for ${s.after_seconds} seconds and the standby has lost it too, so a server that only lost its own way to the primary never promotes. It must have been at most ${bytes(s.max_lag_bytes)} behind.`,
          ),
          grid(
            ['Standby', 'Can be promoted on its own'],
            s.automatic_candidates.map((/** @type {any} */ c) => [
              code(c.host),
              c.reason ? h('span', { class: 'muted' }, `No: ${c.reason}`) : badge('yes', 'good'),
            ]),
          ),
        )
      : null,
    h('h3', null, 'History'),
    s.events.length
      ? grid(
          ['When', 'What', 'From', 'To', 'By'],
          s.events.map((/** @type {any} */ e) => [
            new Date(e.at).toLocaleString(),
            h(
              'div',
              null,
              KIND[e.kind] ?? e.kind,
              e.detail?.error || e.detail?.message
                ? h('div', { class: 'fine' }, String(e.detail.error ?? e.detail.message))
                : null,
            ),
            e.from_host ? code(e.from_host) : '—',
            e.to_host ? code(e.to_host) : '—',
            e.actor ?? (e.kind === 'automatic' ? 'BautaBase' : '—'),
          ]),
        )
      : empty('No failovers yet.'),
  );
}
