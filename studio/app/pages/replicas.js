// @ts-check
/**
 * Database → Read replicas (gap batch 8): standbys that answer read-only API requests while they
 * keep up with the primary.
 */
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, icon, stat, toast } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { badge, code, grid } from './database.js';

const TONE = /** @type {Record<string, string>} */ ({
  healthy: 'good',
  lagging: 'warn',
  unreachable: 'bad',
  not_a_replica: 'bad',
  unknown: '',
});
const LABEL = /** @type {Record<string, string>} */ ({
  healthy: 'healthy',
  lagging: 'lagging',
  unreachable: 'unreachable',
  not_a_replica: 'not a standby',
  unknown: 'not checked',
});

/** @param {number | null} s */
const lagText = (s) =>
  s === null || s === undefined ? '—' : s < 1 ? `${Math.round(s * 1000)} ms` : `${s.toFixed(1)} s`;

/** @param {any} [r] */
function fields(r) {
  const c = r?.connection ?? {};
  return [
    ...(r ? [] : [{ name: 'name', label: 'Name', placeholder: 'eu-1', required: true }]),
    { name: 'host', label: 'Host', value: c.host ?? '', required: true },
    { name: 'port', label: 'Port', value: String(c.port ?? 5432) },
    { name: 'dbname', label: 'Database', value: c.dbname ?? '', required: true },
    { name: 'user', label: 'User', value: c.user ?? '', required: true },
    {
      name: 'password',
      label: r ? 'Password (empty: keep the current one)' : 'Password',
      type: 'password',
    },
    {
      name: 'sslmode',
      label: 'SSL mode',
      type: 'select',
      options: ['require', 'verify-full', 'prefer', 'disable'],
      value: c.sslmode,
    },
    { name: 'region', label: 'Region (a label)', value: r?.region ?? '' },
    {
      name: 'max_lag_seconds',
      label: 'Serve reads only while behind by at most (seconds)',
      type: 'number',
      value: String(r?.max_lag_seconds ?? 10),
    },
    { name: 'serve_reads', label: 'Send API reads to it', type: 'checkbox', value: r ? r.serve_reads : true },
  ];
}

/** @param {Record<string, any>} v */
const payload = (v) => {
  /** @type {Record<string, any>} */
  const out = { ...v, port: Number(v.port), max_lag_seconds: Number(v.max_lag_seconds) };
  if (!out.password) delete out.password;
  return out;
};

export async function replicasTab() {
  const list = await api.get('/admin/v1/replicas');
  const write = api.can('sql:write');
  const add = async () => {
    const v = await formDialog('Add a read replica', fields(), 'Check and add');
    if (!v) return;
    try {
      const r = await api.post('/admin/v1/replicas', payload(v));
      toast(`${r.name} is ${LABEL[r.status]}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  /** @param {any} r */
  const edit = async (r) => {
    const v = await formDialog(`Edit ${r.name}`, fields(r), 'Save');
    if (!v) return;
    try {
      await api.patch(`/admin/v1/replicas/${encodeURIComponent(r.name)}`, payload(v));
      toast('Saved');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  /** @param {any} r */
  const check = async (r) => {
    try {
      const x = await api.post(`/admin/v1/replicas/${encodeURIComponent(r.name)}/check`, {});
      toast(`${x.name}: ${LABEL[x.status]}${x.lag_seconds !== null ? `, ${lagText(x.lag_seconds)} behind` : ''}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  /** @param {any} r */
  const remove = async (r) => {
    if (!(await confirmDialog(`Stop using ${r.name}? The standby itself keeps running.`, 'Remove'))) return;
    try {
      await api.del(`/admin/v1/replicas/${encodeURIComponent(r.name)}`);
      toast(`${r.name} removed`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const routing = list.filter((/** @type {any} */ r) => r.routing).length;
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'card-head' },
      h(
        'p',
        { class: 'muted' },
        'Standbys of this database that answer REST reads (GET and HEAD) while they keep up. Writes, and reads sent with ',
        code('x-bauta-read-from: primary'),
        ', always go to the primary.',
      ),
      h('button', { onclick: add, disabled: !write }, icon('plus'), 'Add replica'),
    ),
    list.length
      ? h(
          'div',
          { class: 'stats' },
          stat('Replicas', String(list.length)),
          stat('Serving reads', `${routing} of ${list.length}`, routing ? 'good' : 'warn'),
          stat(
            'Reads served here',
            list.reduce((/** @type {number} */ n, /** @type {any} */ r) => n + r.reads_served, 0).toLocaleString(),
          ),
        )
      : null,
    list.length === 0
      ? empty(
          'No read replicas. Set up a standby with PostgreSQL streaming replication (pg_basebackup -R), then add it here.',
        )
      : grid(
          ['Name', 'Where', 'Status', 'Behind by', 'Limit', 'Reads', ''],
          list.map((/** @type {any} */ r) => [
            h('div', null, h('strong', null, r.name), r.region ? h('div', { class: 'muted' }, r.region) : null),
            code(`${r.connection.host}:${r.connection.port}/${r.connection.dbname}`),
            h(
              'div',
              null,
              badge(LABEL[r.status] ?? r.status, TONE[r.status]),
              r.serve_reads ? null : h('span', { class: 'muted' }, ' · out of rotation'),
              r.last_error ? h('div', { class: 'fine' }, r.last_error) : null,
            ),
            h(
              'span',
              { title: r.lag_bytes !== null ? `${Number(r.lag_bytes).toLocaleString()} bytes of WAL` : '' },
              lagText(r.lag_seconds),
            ),
            `${r.max_lag_seconds} s`,
            h(
              'span',
              { title: `${r.fallbacks} answered by the primary after the replica couldn't` },
              r.reads_served.toLocaleString(),
            ),
            h(
              'div',
              { class: 'row-actions' },
              h('button', { class: 'ghost small', onclick: () => void check(r) }, 'Check'),
              h('button', { class: 'ghost small', onclick: () => void edit(r), disabled: !write }, 'Edit'),
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Remove ${r.name}`,
                  onclick: () => void remove(r),
                  disabled: !write,
                },
                icon('trash'),
              ),
            ),
          ]),
        ),
    h(
      'p',
      { class: 'fine' },
      'Each server checks every replica every 5 seconds. A replica is healthy while it is still a standby of this database and no further behind than its limit; a read it fails on (connection lost, a conflict with recovery, a view that writes) is answered by the primary instead. Reads served are counted by this server since it started.',
    ),
  );
}
