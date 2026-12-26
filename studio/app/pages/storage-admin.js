// @ts-check
import { api } from '../api.js';
import { bytes, confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { barChart } from '../charts.js';
import { analyticsBucketsPage, signingKeysSection, vectorsPage } from './storage-platform.js';
import { storagePoliciesPage } from './scoped-policies.js';

/** The storage section's tabs. @param {string} active */
export function storageTabs(active) {
  const tabs = [
    ['buckets', 'Buckets', '#/storage'],
    ['vectors', 'Vector buckets', '#/storage/~vectors'],
    ['analytics', 'Analytics buckets', '#/storage/~analytics'],
    ['usage', 'Usage', '#/storage/~usage'],
    ['logs', 'Logs', '#/storage/~logs'],
    ['downloads', 'Downloads', '#/storage/~downloads'],
    ['quarantine', 'Quarantine', '#/storage/~quarantine'],
    ['lifecycle', 'Lifecycle', '#/storage/~lifecycle'],
    ['policies', 'Policies', '#/storage/~policies'],
    ['access', 'Access', '#/storage/~access'],
    ['s3', 'S3 & delivery', '#/storage/~s3'],
    ['presets', 'Image presets', '#/storage/~presets'],
    ['imports', 'Imports', '#/storage/~imports'],
  ];
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'Storage sections' },
    tabs.map(([id, label, href]) =>
      h('a', { href, class: id === active ? 'active' : '', 'aria-current': id === active ? 'page' : undefined }, label),
    ),
  );
}

/** @param {string[]} params */
export async function storageAdminPage(params) {
  const section = params[0];
  const pages = /** @type {Record<string, () => Promise<HTMLElement>>} */ ({
    usage: usagePage,
    logs: logsPage,
    downloads: downloadsPage,
    quarantine: quarantinePage,
    lifecycle: lifecyclePage,
    access: accessPage,
    s3: s3Page,
    presets: presetsPage,
    imports: importsPage,
    policies: storagePoliciesPage,
    vectors: vectorsPage,
    analytics: analyticsBucketsPage,
  });
  const page = pages[section];
  if (!page) return h('div', null, empty('Unknown storage section.'));
  return page();
}

const query = () => new URLSearchParams(location.hash.split('?')[1] ?? '');

const day = (/** @type {string} */ d) => new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

// ---------------------------------------------------------------------------- usage

async function usagePage() {
  const q = query();
  const days = Number(q.get('days') ?? 7);
  const bucket = q.get('bucket') ?? '';
  const [a, buckets] = await Promise.all([
    api.get('/admin/v1/storage/analytics', { days, bucket: bucket || undefined }),
    api.get('/storage/v1/bucket'),
  ]);
  const totals = a.traffic.reduce(
    (/** @type {any} */ t, /** @type {any} */ d) => ({
      requests: t.requests + d.requests,
      out: t.out + Number(d.bytes_out),
      in: t.in + Number(d.bytes_in),
      errors: t.errors + d.errors,
    }),
    { requests: 0, out: 0, in: 0, errors: 0 },
  );
  const stored = a.usage.reduce(
    (/** @type {number} */ n, /** @type {any} */ u) => n + Number(u.bytes) + Number(u.versions_bytes),
    0,
  );
  const set = (/** @type {Record<string, string>} */ c) => {
    const n = new URLSearchParams({ days: String(days), bucket, ...c });
    if (!n.get('bucket')) n.delete('bucket');
    location.hash = `#/storage/~usage?${n}`;
  };
  return h(
    'div',
    null,
    pageHeader('Storage', null, 'Requests, bandwidth and growth'),
    storageTabs('usage'),
    h(
      'div',
      { class: 'toolbar filters' },
      h(
        'select',
        { 'aria-label': 'Period', onchange: (/** @type {any} */ e) => set({ days: e.target.value }) },
        [1, 7, 30, 90].map((d) =>
          h('option', { value: d, selected: d === days }, d === 1 ? 'Last 24 hours' : `Last ${d} days`),
        ),
      ),
      h(
        'select',
        { 'aria-label': 'Bucket', onchange: (/** @type {any} */ e) => set({ bucket: e.target.value }) },
        h('option', { value: '' }, 'All buckets'),
        buckets.map((/** @type {any} */ b) => h('option', { value: b.id, selected: b.id === bucket }, b.id)),
      ),
    ),
    h(
      'div',
      { class: 'stats' },
      stat('Stored', bytes(stored)),
      stat('Requests', totals.requests.toLocaleString()),
      stat('Downloaded', bytes(totals.out)),
      stat('Uploaded', bytes(totals.in)),
      stat('Errors', totals.errors.toLocaleString(), totals.errors ? 'warn' : undefined),
      stat('Cache hit rate', a.cache.hit_rate === null ? '—' : `${Math.round(a.cache.hit_rate * 100)}%`),
    ),
    h(
      'div',
      { class: 'chart-grid' },
      barChart(
        'Requests per day',
        a.traffic.map((/** @type {any} */ d) => ({ label: day(d.day), value: d.requests })),
        (n) => n.toLocaleString(),
      ),
      barChart(
        'Downloaded per day',
        a.traffic.map((/** @type {any} */ d) => ({ label: day(d.day), value: Number(d.bytes_out) })),
        bytes,
      ),
      barChart(
        'Stored (end of day)',
        a.growth.map((/** @type {any} */ d) => ({
          label: day(d.day),
          value: Number(d.bytes) + Number(d.versions_bytes),
        })),
        bytes,
      ),
    ),
    h('h2', null, 'Buckets'),
    h(
      'table',
      { class: 'grid' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          ['Bucket', 'Files', 'Size', 'Versions', 'Quota', 'Used'].map((x) => h('th', null, x)),
        ),
      ),
      h(
        'tbody',
        null,
        a.usage.map((/** @type {any} */ u) => {
          const used = Number(u.bytes) + Number(u.versions_bytes);
          const pct = u.quota_bytes ? used / Number(u.quota_bytes) : null;
          return h(
            'tr',
            null,
            h('td', null, h('a', { href: `#/storage/${encodeURIComponent(u.bucket_id)}` }, u.bucket_id)),
            h(
              'td',
              null,
              Number(u.objects).toLocaleString(),
              u.quota_objects ? ` / ${Number(u.quota_objects).toLocaleString()}` : '',
            ),
            h('td', null, bytes(Number(u.bytes))),
            h('td', null, Number(u.versions) ? `${u.versions} (${bytes(Number(u.versions_bytes))})` : '—'),
            h(
              'td',
              null,
              u.quota_bytes ? bytes(Number(u.quota_bytes)) : '—',
              u.user_quota_bytes
                ? h('small', { class: 'muted' }, ` · ${bytes(Number(u.user_quota_bytes))} per user`)
                : null,
            ),
            h(
              'td',
              null,
              pct === null
                ? '—'
                : h(
                    'span',
                    { class: ['badge', pct > 0.9 ? 'bad' : pct > 0.75 ? 'warn' : 'good'] },
                    `${Math.round(pct * 100)}%`,
                  ),
            ),
          );
        }),
      ),
    ),
    h(
      'div',
      { class: 'split' },
      h(
        'div',
        null,
        h('h2', null, 'Most downloaded buckets'),
        a.top_buckets.length
          ? h(
              'table',
              { class: 'grid compact' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  ['Bucket', 'Requests', 'Downloaded'].map((x) => h('th', null, x)),
                ),
              ),
              h(
                'tbody',
                null,
                a.top_buckets.map((/** @type {any} */ b) =>
                  h(
                    'tr',
                    null,
                    h('td', null, b.bucket_id),
                    h('td', null, b.requests.toLocaleString()),
                    h('td', null, bytes(Number(b.bytes_out))),
                  ),
                ),
              ),
            )
          : empty('No requests in this period.'),
      ),
      h(
        'div',
        null,
        h('h2', null, 'Largest users'),
        a.top_users.length
          ? h(
              'table',
              { class: 'grid compact' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  ['User', 'Bucket', 'Files', 'Size'].map((x) => h('th', null, x)),
                ),
              ),
              h(
                'tbody',
                null,
                a.top_users.map((/** @type {any} */ u) =>
                  h(
                    'tr',
                    null,
                    h('td', null, u.email ?? u.owner),
                    h('td', null, u.bucket_id),
                    h('td', null, String(u.objects)),
                    h(
                      'td',
                      null,
                      bytes(Number(u.bytes)),
                      u.user_quota_bytes
                        ? h('small', { class: 'muted' }, ` of ${bytes(Number(u.user_quota_bytes))}`)
                        : null,
                    ),
                  ),
                ),
              ),
            )
          : empty('No files owned by users yet.'),
      ),
    ),
    h('h2', null, 'Operations'),
    a.operations.length
      ? h(
          'table',
          { class: 'grid compact' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Operation', 'Requests', 'Average', 'p95'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            a.operations.map((/** @type {any} */ o) =>
              h(
                'tr',
                null,
                h('td', null, h('code', null, o.operation)),
                h('td', null, o.requests.toLocaleString()),
                h('td', null, `${o.avg_ms} ms`),
                h('td', null, `${o.p95_ms} ms`),
              ),
            ),
          ),
        )
      : empty('No requests in this period.'),
  );
}

// ---------------------------------------------------------------------------- downloads

async function downloadsPage() {
  const q = query();
  const filters = Object.fromEntries(
    ['bucket', 'name', 'user_id', 'ip', 'via', 'since', 'until'].map((k) => [k, q.get(k) ?? '']),
  );
  const [rows, buckets, settings] = await Promise.all([
    api.get('/admin/v1/storage/downloads', { ...filters, limit: 200 }),
    api.get('/storage/v1/bucket'),
    api.get('/admin/v1/storage/settings'),
  ]);
  const recorded = buckets.filter((/** @type {any} */ b) => b.download_log).map((/** @type {any} */ b) => b.id);
  /** @type {Record<string, HTMLInputElement | HTMLSelectElement>} */
  const inputs = {};
  const field = (/** @type {string} */ k, /** @type {string} */ label, /** @type {string} */ ph, type = 'text') => {
    inputs[k] = /** @type {HTMLInputElement} */ (
      h('input', { name: k, type, placeholder: ph, value: filters[k], 'aria-label': label })
    );
    return inputs[k];
  };
  inputs.via = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { name: 'via', 'aria-label': 'How' },
      [
        ['', 'Any way'],
        ['api', 'API'],
        ['signed', 'Signed URL'],
        ['public', 'Public URL'],
        ['s3', 'S3 API'],
      ].map(([v, l]) => h('option', { value: v, selected: v === filters.via }, l)),
    )
  );
  const apply = (/** @type {Event} */ e) => {
    e.preventDefault();
    const n = new URLSearchParams();
    for (const [k, el] of Object.entries(inputs)) if (el.value) n.set(k, el.value);
    location.hash = `#/storage/~downloads?${n}`;
  };
  return h(
    'div',
    null,
    pageHeader('Storage', null, 'Who downloaded which file, in buckets that record downloads'),
    storageTabs('downloads'),
    h(
      'p',
      { class: 'muted' },
      recorded.length
        ? `Recorded in ${recorded.join(', ')}; kept ${settings.download_records.retention_days} days. `
        : 'No bucket records downloads yet: turn on “Record downloads” in a bucket’s settings. ',
      'Sentinel raises a mass_download event when one user downloads many files in a short time, in any bucket.',
    ),
    h(
      'form',
      { class: 'toolbar filters wrap', onsubmit: apply },
      field('bucket', 'Bucket', 'bucket'),
      field('name', 'File name contains', 'file name'),
      field('user_id', 'User id', 'user id'),
      field('ip', 'IP address', 'IP'),
      inputs.via,
      field('since', 'Since', '', 'datetime-local'),
      h('button', { type: 'submit' }, 'Filter'),
      q.toString() ? h('a', { class: 'button ghost', href: '#/storage/~downloads' }, 'Clear') : null,
    ),
    rows.length === 0
      ? empty('No downloads match.')
      : h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid compact' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Time', 'Bucket / file', 'Size', 'Who', 'How', 'IP'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((/** @type {any} */ r) =>
                h(
                  'tr',
                  null,
                  h('td', null, new Date(r.at).toLocaleString()),
                  h('td', null, r.bucket_id, h('span', { class: 'muted' }, ` / ${r.name}`)),
                  h('td', null, bytes(Number(r.bytes))),
                  h(
                    'td',
                    null,
                    r.user_id
                      ? h(
                          'a',
                          { href: `#/storage/~downloads?user_id=${r.user_id}`, title: r.user_id },
                          r.email ?? r.user_id.slice(0, 8),
                        )
                      : (r.role ?? 'anonymous'),
                  ),
                  h('td', null, h('code', null, r.via)),
                  h('td', null, r.ip ?? ''),
                ),
              ),
            ),
          ),
        ),
  );
}

// ---------------------------------------------------------------------------- quarantine

async function quarantinePage() {
  const [rows, settings] = await Promise.all([
    api.get('/admin/v1/storage/quarantine'),
    api.get('/admin/v1/storage/settings'),
  ]);
  /** @param {any} r */
  const inspect = (r) =>
    dialog(`Quarantined: ${r.bucket_id}/${r.name}`, (close) =>
      h(
        'div',
        null,
        h(
          'dl',
          { class: 'kv' },
          [
            ['Refused because', r.reason],
            [
              'Finding',
              r.kind === 'malware_detected'
                ? `malware (${r.signature})`
                : r.kind === 'opalava_decision'
                  ? `OPALAVA decision (${r.reason ?? 'no reason given'})`
                  : `content (${r.detected})`,
            ],
            ['Uploaded as', `${r.bucket_id}/${r.name}`],
            ['Type', r.mime_type],
            ['Size', bytes(Number(r.size))],
            ['SHA-256', r.sha256],
            ['Owner', r.owner ?? '—'],
            ['Uploaded by', r.uploader ?? '—'],
            ['From', r.ip ?? '—'],
            ['When', new Date(r.created_at).toLocaleString()],
          ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, h('code', null, String(v)))]),
        ),
        h('p', { class: 'muted fine' }, 'The contents of a quarantined file are never served, not even here.'),
        h('footer', null, h('button', { class: 'secondary', onclick: () => close() }, 'Close')),
      ),
    );
  /** @param {any} r */
  const release = async (r) => {
    const v = await formDialog(
      'Release into the bucket',
      [
        {
          name: 'name',
          label: `Store in ${r.bucket_id} as`,
          value: r.name,
          hint: 'The file is stored as its uploader’s, without the checks that refused it.',
        },
        { name: 'upsert', label: 'Replace a file with that name', type: 'checkbox', value: false },
      ],
      'Release',
    );
    if (!v) return;
    try {
      await api.post(`/admin/v1/storage/quarantine/${r.id}/release`, { name: v.name, upsert: v.upsert });
      toast(`Released ${r.bucket_id}/${v.name}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  /** @param {any} r */
  const remove = async (r) => {
    if (!(await confirmDialog(`Delete ${r.bucket_id}/${r.name} for good?`))) return;
    try {
      await api.del(`/admin/v1/storage/quarantine/${r.id}`);
      toast('Deleted');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader('Storage', null, 'Uploads Sentinel refused and kept for review'),
    storageTabs('quarantine'),
    settings.quarantine.enabled
      ? null
      : h(
          'p',
          { class: 'callout' },
          'Quarantine is off: refused files are discarded. Set SENTINEL_UPLOAD_QUARANTINE=true to keep them here.',
        ),
    rows.length === 0
      ? empty('Nothing in quarantine.')
      : h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid compact' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Time', 'Bucket / file', 'Finding', 'Size', 'Uploaded by', 'IP', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((/** @type {any} */ r) =>
                h(
                  'tr',
                  null,
                  h('td', null, new Date(r.created_at).toLocaleString()),
                  h('td', null, r.bucket_id, h('span', { class: 'muted' }, ` / ${r.name}`)),
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      { class: ['badge', r.kind === 'malware_detected' ? 'bad' : 'warn'] },
                      r.kind === 'opalava_decision' ? 'OPALAVA decision' : (r.signature ?? r.detected ?? r.kind),
                    ),
                  ),
                  h('td', null, bytes(Number(r.size))),
                  h('td', null, r.uploader ?? '—'),
                  h('td', null, r.ip ?? ''),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h('button', { class: 'ghost', onclick: () => inspect(r) }, 'Details'),
                    h('button', { class: 'secondary', onclick: () => release(r) }, 'Release'),
                    h('button', { class: 'danger', onclick: () => remove(r) }, 'Delete'),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

// ---------------------------------------------------------------------------- logs

async function logsPage() {
  const q = query();
  const filters = Object.fromEntries(
    ['bucket', 'name', 'operation', 'status', 'ip', 'user_id', 'request_id', 'since', 'until'].map((k) => [
      k,
      q.get(k) ?? '',
    ]),
  );
  const rows = await api.get('/admin/v1/storage/logs', { ...filters, limit: 200 });
  /** @type {Record<string, HTMLInputElement>} */
  const inputs = {};
  const field = (/** @type {string} */ k, /** @type {string} */ label, /** @type {string} */ ph, type = 'text') => {
    inputs[k] = /** @type {HTMLInputElement} */ (
      h('input', { name: k, type, placeholder: ph, value: filters[k], 'aria-label': label })
    );
    return inputs[k];
  };
  const apply = (/** @type {Event} */ e) => {
    e.preventDefault();
    const n = new URLSearchParams();
    for (const [k, el] of Object.entries(inputs)) if (el.value) n.set(k, el.value);
    location.hash = `#/storage/~logs?${n}`;
  };
  const csv = async () => {
    try {
      const blob = await api.request('GET', '/admin/v1/storage/logs.csv', { query: filters, as: 'blob' });
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: 'storage-log.csv' });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      h('button', { class: 'secondary', onclick: csv }, icon('download'), 'Export CSV'),
      'Every storage request: who, what, status and bytes',
    ),
    storageTabs('logs'),
    h(
      'form',
      { class: 'toolbar filters wrap', onsubmit: apply },
      field('bucket', 'Bucket', 'bucket'),
      field('name', 'File name contains', 'file name'),
      field('operation', 'Operation', 'download, upload, s3:PutObject…'),
      field('status', 'Status', '4xx, 404…'),
      field('ip', 'IP address', 'IP'),
      field('user_id', 'User id', 'user id'),
      field('request_id', 'Request id', 'request id'),
      field('since', 'Since', '', 'datetime-local'),
      h('button', { type: 'submit' }, 'Filter'),
      q.toString() ? h('a', { class: 'button ghost', href: '#/storage/~logs' }, 'Clear') : null,
    ),
    rows.length === 0
      ? empty('No requests match.')
      : h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid compact' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Time', 'Operation', 'Bucket / file', 'Status', 'In', 'Out', 'Time taken', 'Who', 'IP'].map((x) =>
                  h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((/** @type {any} */ r) =>
                h(
                  'tr',
                  { title: `Request ${r.request_id}${r.user_agent ? ` · ${r.user_agent}` : ''}` },
                  h('td', null, new Date(r.at).toLocaleString()),
                  h(
                    'td',
                    null,
                    h('code', null, r.operation),
                    r.cache ? h('small', { class: 'muted' }, ` ${r.cache}`) : null,
                  ),
                  h('td', null, r.bucket_id ?? '—', r.name ? h('span', { class: 'muted' }, ` / ${r.name}`) : null),
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      { class: ['badge', r.status >= 500 ? 'bad' : r.status >= 400 ? 'warn' : 'good'] },
                      String(r.status),
                    ),
                  ),
                  h('td', null, r.bytes_in ? bytes(Number(r.bytes_in)) : ''),
                  h('td', null, r.bytes_out ? bytes(Number(r.bytes_out)) : ''),
                  h('td', null, `${r.duration_ms} ms`),
                  h('td', null, r.user_id ? h('code', null, r.user_id.slice(0, 8)) : (r.role ?? '')),
                  h('td', null, r.ip ?? ''),
                ),
              ),
            ),
          ),
        ),
  );
}

// ---------------------------------------------------------------------------- lifecycle

async function lifecyclePage() {
  const [rules, buckets] = await Promise.all([api.get('/admin/v1/storage/lifecycle'), api.get('/storage/v1/bucket')]);
  const ids = buckets.map((/** @type {any} */ b) => b.id);
  const describe = (/** @type {any} */ r) =>
    r.action === 'expire_versions'
      ? `Delete previous versions ${r.after_days} days after they were replaced`
      : `${r.action === 'delete' ? 'Delete' : `Move to ${r.target_bucket}`} files not changed for ${r.after_days} days`;
  const form = (/** @type {any} */ r) =>
    formDialog(
      r ? `Rule ${r.name}` : 'New lifecycle rule',
      [
        {
          name: 'name',
          label: 'Name',
          required: true,
          value: r?.name ?? '',
          placeholder: 'Clean up temporary uploads',
        },
        { name: 'bucket_id', label: 'Bucket', type: 'select', options: ids, value: r?.bucket_id ?? ids[0] },
        {
          name: 'prefix',
          label: 'Only files under this folder (empty = whole bucket)',
          value: r?.prefix ?? '',
          placeholder: 'tmp/',
        },
        {
          name: 'action',
          label: 'Action',
          type: 'select',
          options: ['delete', 'move', 'expire_versions'],
          value: r?.action ?? 'delete',
        },
        {
          name: 'target_bucket',
          label: 'Move to bucket (for move)',
          type: 'select',
          options: ['', ...ids],
          value: r?.target_bucket ?? '',
        },
        {
          name: 'after_days',
          label: 'After how many days',
          type: 'number',
          required: true,
          value: r?.after_days ?? 30,
        },
        { name: 'enabled', label: 'Enabled', type: 'checkbox', value: r?.enabled ?? true },
      ],
      r ? 'Save' : 'Create',
    );
  const body = (/** @type {any} */ v) => ({
    name: v.name,
    bucket_id: v.bucket_id,
    prefix: v.prefix,
    action: v.action,
    target_bucket: v.action === 'move' ? v.target_bucket : undefined,
    after_days: Number(v.after_days),
    enabled: v.enabled,
  });
  const create = async () => {
    const v = await form(null);
    if (!v) return;
    try {
      await api.post('/admin/v1/storage/lifecycle', body(v));
      toast('Rule created');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const preview = async (/** @type {any} */ r) => {
    try {
      const p = await api.post(`/admin/v1/storage/lifecycle/${r.id}/preview`);
      await dialog(`If "${r.name}" ran now`, () =>
        h(
          'div',
          null,
          h(
            'p',
            null,
            `${p.matched} file${p.matched === 1 ? '' : 's'} would be affected${p.matched >= 1000 ? ' (first 1000 per run)' : ''}.`,
          ),
          p.sample.length
            ? h(
                'ul',
                null,
                p.sample.map((/** @type {string} */ s) => h('li', null, h('code', null, s))),
              )
            : null,
          h('p', { class: 'muted fine' }, 'Files under retention or a legal hold are never touched.'),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };
  const runNow = async () => {
    if (!(await confirmDialog('Run every enabled rule now?', 'Run rules'))) return;
    try {
      const r = await api.post('/admin/v1/storage/lifecycle/run');
      toast(r.ran ? 'Rules ran' : 'Another server is running the rules');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      [
        h('button', { class: 'secondary', onclick: runNow }, icon('play'), 'Run now'),
        h('button', { onclick: create }, icon('plus'), 'New rule'),
      ],
      'Delete or move old files, and expire old versions, automatically',
    ),
    storageTabs('lifecycle'),
    rules.length === 0
      ? empty('No lifecycle rules. Rules run every hour on one server.')
      : h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Rule', 'Bucket', 'What it does', 'Last run', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            rules.map((/** @type {any} */ r) =>
              h(
                'tr',
                null,
                h('td', null, r.name, r.enabled ? null : h('span', { class: 'badge' }, ' off')),
                h('td', null, r.bucket_id, r.prefix ? h('span', { class: 'muted' }, ` / ${r.prefix}`) : null),
                h('td', null, describe(r)),
                h(
                  'td',
                  null,
                  r.last_run_at
                    ? [
                        when(r.last_run_at),
                        h(
                          'small',
                          { class: 'muted' },
                          ` · ${r.last_result?.done ?? 0} done${r.last_result?.skipped ? `, ${r.last_result.skipped} skipped` : ''}${r.last_result?.errors?.length ? `, ${r.last_result.errors.length} errors` : ''}`,
                        ),
                      ]
                    : 'never',
                ),
                h(
                  'td',
                  { class: 'row-actions' },
                  h('button', { class: 'ghost', onclick: () => preview(r) }, 'Preview'),
                  h(
                    'button',
                    {
                      class: 'ghost',
                      onclick: async () => {
                        const v = await form(r);
                        if (!v) return;
                        try {
                          await api.put(`/admin/v1/storage/lifecycle/${r.id}`, body(v));
                          toast('Rule saved');
                          refresh();
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    icon('edit'),
                    'Edit',
                  ),
                  h(
                    'button',
                    {
                      class: 'ghost icon-only',
                      title: 'Delete',
                      'aria-label': `Delete rule ${r.name}`,
                      onclick: async () => {
                        if (!(await confirmDialog(`Delete rule "${r.name}"?`))) return;
                        try {
                          await api.del(`/admin/v1/storage/lifecycle/${r.id}`);
                          refresh();
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    icon('trash'),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

// ---------------------------------------------------------------------------- access (policy debugger)

async function accessPage() {
  const buckets = await api.get('/storage/v1/bucket');
  const out = h('div');
  /** @type {Record<string, HTMLInputElement | HTMLSelectElement>} */
  const f = {
    bucket: /** @type {any} */ (
      h(
        'select',
        { 'aria-label': 'Bucket' },
        buckets.map((/** @type {any} */ b) => h('option', { value: b.id }, b.id)),
      )
    ),
    name: /** @type {any} */ (h('input', { placeholder: 'path/to/file.png', 'aria-label': 'File', required: true })),
    operation: /** @type {any} */ (
      h(
        'select',
        { 'aria-label': 'Operation' },
        ['select', 'insert', 'update', 'delete'].map((o) =>
          h(
            'option',
            { value: o },
            { select: 'download (select)', insert: 'upload (insert)', update: 'replace (update)', delete: 'delete' }[o],
          ),
        ),
      )
    ),
    who: /** @type {any} */ (h('input', { placeholder: 'user id or email (empty = anonymous)', 'aria-label': 'User' })),
  };
  const run = async (/** @type {Event} */ e) => {
    e.preventDefault();
    try {
      let user_id;
      const who = f.who.value.trim();
      if (who.includes('@')) {
        const r = await api.get('/auth/v1/admin/users', { filter: who, per_page: 1 });
        user_id = (r.users ?? r)[0]?.id;
        if (!user_id) throw new Error(`No user with email ${who}`);
      } else if (who) user_id = who;
      const r = await api.post('/admin/v1/storage/explain', {
        bucket: f.bucket.value,
        name: f.name.value.trim(),
        operation: f.operation.value,
        ...(user_id ? { user_id } : { role: 'anon' }),
      });
      out.replaceChildren(
        h(
          'div',
          { class: ['callout', r.allowed ? 'good' : 'bad'] },
          h('strong', null, r.allowed ? 'Allowed' : 'Denied'),
          ` — ${r.as.email ?? r.as.user_id ?? r.as.role} ${r.operation} ${r.bucket}/${r.name}`,
          r.allowed !== r.confirmed_by_test
            ? h(
                'p',
                null,
                `The test operation ${r.confirmed_by_test ? 'succeeded' : 'failed'}: a policy may depend on other data, or a trigger refused it.`,
              )
            : h('p', { class: 'fine' }, 'Confirmed by trying it in a rolled-back transaction.'),
        ),
        h(
          'ul',
          null,
          r.reasons.map((/** @type {string} */ x) => h('li', null, x)),
        ),
        h(
          'table',
          { class: 'grid compact' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Policy', 'For', 'Kind', 'Condition', 'Result'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            r.policies.map((/** @type {any} */ p) =>
              h(
                'tr',
                { class: p.applies ? '' : 'muted' },
                h('td', null, p.policy),
                h('td', null, `${p.cmd} · ${p.roles.join(', ')}`),
                h('td', null, p.permissive.toLowerCase()),
                h(
                  'td',
                  null,
                  !p.applies
                    ? 'does not apply'
                    : [
                        p.using ? h('div', null, 'USING ', h('code', null, p.using.expression)) : null,
                        p.check ? h('div', null, 'CHECK ', h('code', null, p.check.expression)) : null,
                      ],
                ),
                h(
                  'td',
                  null,
                  !p.applies
                    ? '—'
                    : [p.using, p.check]
                        .filter(Boolean)
                        .map((/** @type {any} */ c) =>
                          h(
                            'span',
                            { class: ['badge', c.passes === true ? 'good' : 'bad'] },
                            c.passes === true ? 'passes' : c.passes === false ? 'fails' : String(c.passes),
                          ),
                        ),
                ),
              ),
            ),
          ),
        ),
      );
    } catch (err) {
      reportError(err);
    }
  };
  return h(
    'div',
    null,
    pageHeader('Storage', null, 'Why can (or can’t) someone use a file?'),
    storageTabs('access'),
    h(
      'form',
      { class: 'toolbar filters wrap', onsubmit: run },
      f.bucket,
      f.name,
      f.operation,
      f.who,
      h('button', { type: 'submit' }, 'Explain'),
    ),
    out,
  );
}

// ---------------------------------------------------------------------------- S3, keys, delivery

async function s3Page() {
  const [s, keys, signing] = await Promise.all([
    api.get('/admin/v1/storage/settings'),
    api.get('/admin/v1/storage/s3-keys'),
    signingKeysSection(),
  ]);
  const endpoint = `${location.origin}${s.s3_api.endpoint}`;
  const createKey = async () => {
    const v = await formDialog(
      'New S3 access key',
      [
        { name: 'description', label: 'What is it for?', placeholder: 'rclone backups' },
        { name: 'read_only', label: 'Read-only', type: 'checkbox' },
        { name: 'buckets', label: 'Only these buckets, comma-separated (empty = all)' },
      ],
      'Create',
    );
    if (!v) return;
    try {
      const k = await api.post('/admin/v1/storage/s3-keys', {
        description: v.description,
        read_only: v.read_only,
        buckets: v.buckets.trim()
          ? v.buckets
              .split(',')
              .map((/** @type {string} */ x) => x.trim())
              .filter(Boolean)
          : null,
      });
      await dialog('S3 access key created', () =>
        h(
          'div',
          { class: 'form' },
          h('p', null, 'Copy the secret now: it is not shown again.'),
          h('label', null, h('span', null, 'Endpoint'), h('input', { readonly: true, value: endpoint })),
          h('label', null, h('span', null, 'Region'), h('input', { readonly: true, value: k.region })),
          h('label', null, h('span', null, 'Access key id'), h('input', { readonly: true, value: k.access_key_id })),
          h(
            'label',
            null,
            h('span', null, 'Secret access key'),
            h('input', { readonly: true, value: k.secret_access_key }),
          ),
          h(
            'pre',
            null,
            `aws s3 ls --endpoint-url ${endpoint} s3://\n# path-style addressing: AWS_S3_FORCE_PATH_STYLE / forcePathStyle: true`,
          ),
        ),
      );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const row = (/** @type {string} */ k, /** @type {any} */ v) => h('tr', null, h('th', null, k), h('td', null, v));
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      h('button', { onclick: createKey }, icon('key'), 'New S3 key'),
      'Where files live, and how they are reached',
    ),
    storageTabs('s3'),
    h(
      'div',
      { class: 'split' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Storage backend'),
        h(
          'table',
          { class: 'kv' },
          h(
            'tbody',
            null,
            row('Files are kept in', s.backend.description),
            row('Bucket encryption (S3 side)', s.backend.sse ?? 'the bucket’s default'),
            row(
              'Encryption by BautaBase',
              s.encryption.available
                ? `${s.encryption.providers.join(' + ')} · active key ${s.encryption.active_key}${s.encryption.all_buckets ? ' · every bucket' : ' · buckets marked encrypted'}`
                : 'not configured',
            ),
            row(
              'Upload limit',
              `${bytes(s.limits.max_upload_bytes)} (simple) · ${bytes(s.limits.max_resumable_bytes)} (resumable, S3 multipart)`,
            ),
            row('Video thumbnails', s.video.ffmpeg ? 'available (ffmpeg)' : 'unavailable: install ffmpeg'),
            row('Request log', s.access_log.enabled ? `kept ${s.access_log.retention_days} days` : 'off'),
          ),
        ),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Delivery'),
        h(
          'table',
          { class: 'kv' },
          h(
            'tbody',
            null,
            row('S3 API', s.s3_api.enabled ? h('code', null, endpoint) : 'off'),
            row('Resumable uploads', h('code', null, `${location.origin}${s.resumable.endpoint}`)),
            row(
              'CDN',
              s.cdn.provider === 'none'
                ? 'none (set STORAGE_CDN_PROVIDER)'
                : `${s.cdn.provider} at ${s.cdn.url}${s.cdn.pending ? ` · ${s.cdn.pending} purges queued` : ''}${s.cdn.last_error ? ` · last error: ${s.cdn.last_error}` : ''}`,
            ),
            row(
              'Replication',
              s.replication
                ? `${s.replication.replica} · ${s.replication.pending} pending${s.replication.failing ? `, ${s.replication.failing} retrying` : ''}`
                : 'off (set STORAGE_REPLICA_BACKEND)',
            ),
          ),
        ),
        h(
          'div',
          { class: 'toolbar' },
          s.replication
            ? h(
                'button',
                {
                  class: 'secondary',
                  onclick: async () => {
                    try {
                      const r = await api.post('/admin/v1/storage/replication/resync');
                      toast(`${r.queued} files queued for replication`);
                    } catch (e) {
                      reportError(e);
                    }
                  },
                },
                'Resync replica',
              )
            : null,
          s.cdn.provider !== 'none'
            ? h(
                'button',
                {
                  class: 'secondary',
                  onclick: async () => {
                    const v = await formDialog(
                      'Purge the CDN',
                      [
                        { name: 'bucket', label: 'Bucket', required: true },
                        { name: 'name', label: 'File (empty = the whole bucket)' },
                      ],
                      'Purge',
                    );
                    if (!v) return;
                    try {
                      await api.post('/admin/v1/storage/cdn/purge', {
                        bucket: v.bucket,
                        ...(v.name ? { name: v.name } : {}),
                      });
                      toast('Purge queued');
                    } catch (e) {
                      reportError(e);
                    }
                  },
                },
                'Purge CDN',
              )
            : null,
        ),
      ),
    ),
    signing,
    h('h2', null, 'S3 access keys'),
    keys.length === 0
      ? empty(
          'No S3 access keys. Users can also sign S3 requests with their own session (access key: any, secret: the anon key, session token: their access token).',
        )
      : h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Access key', 'Description', 'Scope', 'Created', 'Last used', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              keys.map((/** @type {any} */ k) =>
                h(
                  'tr',
                  { class: k.revoked_at ? 'muted' : '' },
                  h('td', null, h('code', null, k.access_key_id)),
                  h('td', null, k.description || '—'),
                  h(
                    'td',
                    null,
                    k.read_only ? 'read-only' : 'read & write',
                    k.buckets ? ` · ${k.buckets.join(', ')}` : ' · all buckets',
                  ),
                  h('td', null, when(k.created_at), h('small', { class: 'muted' }, ` by ${k.created_by}`)),
                  h('td', null, k.last_used_at ? when(k.last_used_at) : 'never'),
                  h(
                    'td',
                    { class: 'row-actions' },
                    k.revoked_at
                      ? `revoked ${when(k.revoked_at)}`
                      : h(
                          'button',
                          {
                            class: 'ghost',
                            onclick: async () => {
                              if (
                                !(await confirmDialog(
                                  `Revoke ${k.access_key_id}? Tools using it stop working at once.`,
                                  'Revoke',
                                ))
                              )
                                return;
                              try {
                                await api.del(`/admin/v1/storage/s3-keys/${encodeURIComponent(k.access_key_id)}`);
                                refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Revoke',
                        ),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

// ---------------------------------------------------------------------------- presets

async function presetsPage() {
  const presets = await api.get('/storage/v1/presets');
  const form = (/** @type {any} */ p) =>
    formDialog(
      p ? `Preset ${p.name}` : 'New image preset',
      [
        ...(p
          ? []
          : [
              {
                name: 'name',
                label: 'Name',
                required: true,
                placeholder: 'thumbnail',
                hint: 'Used as ?preset=thumbnail',
              },
            ]),
        { name: 'width', label: 'Width', type: 'number', value: p?.params.width ?? '' },
        { name: 'height', label: 'Height', type: 'number', value: p?.params.height ?? '' },
        {
          name: 'resize',
          label: 'Fit',
          type: 'select',
          options: ['cover', 'contain', 'fill'],
          value: p?.params.resize ?? 'cover',
        },
        {
          name: 'format',
          label: 'Format',
          type: 'select',
          options: ['auto', 'origin', 'webp', 'avif', 'jpeg', 'png'],
          value: p?.params.format ?? 'auto',
        },
        { name: 'quality', label: 'Quality (20–100)', type: 'number', value: p?.params.quality ?? 80 },
        { name: 'description', label: 'Description', value: p?.description ?? '' },
      ],
      'Save',
    );
  const save = async (/** @type {any} */ p) => {
    const v = await form(p);
    if (!v) return;
    /** @type {Record<string, unknown>} */
    const params = { resize: v.resize, format: v.format, quality: Number(v.quality) };
    if (v.width) params.width = Number(v.width);
    if (v.height) params.height = Number(v.height);
    try {
      await api.put(`/storage/v1/presets/${encodeURIComponent(p?.name ?? v.name)}`, {
        params,
        description: v.description,
      });
      toast('Preset saved');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      h('button', { onclick: () => save(null) }, icon('plus'), 'New preset'),
      'Named image sizes: /storage/v1/render/image/…?preset=thumbnail',
    ),
    storageTabs('presets'),
    presets.length === 0
      ? empty('No presets. A bucket can be limited to its presets, so nobody can request arbitrary sizes.')
      : h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Preset', 'Size', 'Fit', 'Format', 'Quality', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            presets.map((/** @type {any} */ p) =>
              h(
                'tr',
                null,
                h(
                  'td',
                  null,
                  h('code', null, p.name),
                  p.description ? h('small', { class: 'muted' }, ` ${p.description}`) : null,
                ),
                h('td', null, `${p.params.width ?? 'auto'} × ${p.params.height ?? 'auto'}`),
                h('td', null, p.params.resize ?? 'cover'),
                h('td', null, p.params.format ?? 'origin'),
                h('td', null, String(p.params.quality ?? 80)),
                h(
                  'td',
                  { class: 'row-actions' },
                  h('button', { class: 'ghost', onclick: () => save(p) }, icon('edit'), 'Edit'),
                  h(
                    'button',
                    {
                      class: 'ghost icon-only',
                      title: 'Delete',
                      'aria-label': `Delete preset ${p.name}`,
                      onclick: async () => {
                        if (!(await confirmDialog(`Delete preset ${p.name}? URLs using it stop working.`))) return;
                        try {
                          await api.del(`/storage/v1/presets/${encodeURIComponent(p.name)}`);
                          refresh();
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    icon('trash'),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

// ---------------------------------------------------------------------------- imports

async function importsPage() {
  const [jobs, buckets] = await Promise.all([api.get('/admin/v1/storage/imports'), api.get('/storage/v1/bucket')]);
  const ids = buckets.map((/** @type {any} */ b) => b.id);
  const start = async (/** @type {unknown} */ body) => {
    try {
      await api.post('/admin/v1/storage/imports', body);
      toast('Import started');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const fromSupabase = async () => {
    const v = await formDialog(
      'Migrate from Supabase',
      [
        { name: 'url', label: 'Project URL', required: true, placeholder: 'https://abcd.supabase.co' },
        {
          name: 'service_key',
          label: 'Service role key',
          required: true,
          type: 'password',
          hint: 'Used for this import only; never stored.',
        },
        { name: 'buckets', label: 'Only these buckets, comma-separated (empty = all)' },
        { name: 'upsert', label: 'Replace files that already exist here', type: 'checkbox' },
      ],
      'Start',
    );
    if (v)
      start({
        type: 'supabase',
        url: v.url,
        service_key: v.service_key,
        upsert: v.upsert,
        ...(v.buckets.trim() ? { buckets: v.buckets.split(',').map((/** @type {string} */ x) => x.trim()) } : {}),
      });
  };
  const fromS3 = async () => {
    const v = await formDialog(
      'Import from an S3 bucket',
      [
        { name: 'endpoint', label: 'Endpoint', required: true, placeholder: 'https://s3.eu-west-1.amazonaws.com' },
        { name: 'region', label: 'Region', value: 'us-east-1' },
        { name: 'bucket', label: 'Source bucket', required: true },
        { name: 'prefix', label: 'Only keys starting with' },
        { name: 'access_key_id', label: 'Access key id', required: true },
        {
          name: 'secret_access_key',
          label: 'Secret access key',
          required: true,
          type: 'password',
          hint: 'Used for this import only; never stored.',
        },
        { name: 'target_bucket', label: 'Into bucket', type: 'select', options: ids, value: ids[0] },
        { name: 'target_prefix', label: 'Into folder' },
      ],
      'Start',
    );
    if (v) start({ type: 's3', ...v, force_path_style: true });
  };
  const fromUrls = async () => {
    const v = await formDialog(
      'Import from URLs',
      [
        { name: 'bucket', label: 'Into bucket', type: 'select', options: ids, value: ids[0] },
        {
          name: 'urls',
          label: 'One URL per line (the file name is taken from the URL)',
          type: 'textarea',
          required: true,
        },
        { name: 'folder', label: 'Into folder' },
      ],
      'Start',
    );
    if (!v) return;
    const folder = v.folder ? v.folder.replace(/\/*$/, '/') : '';
    const files = v.urls
      .split('\n')
      .map((/** @type {string} */ u) => u.trim())
      .filter(Boolean)
      .map((/** @type {string} */ url) => ({
        url,
        name: folder + decodeURIComponent(new URL(url).pathname.split('/').pop() || 'file'),
      }));
    start({ type: 'url', bucket: v.bucket, files });
  };
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      [
        h('button', { class: 'secondary', onclick: fromUrls }, 'From URLs'),
        h('button', { class: 'secondary', onclick: fromS3 }, 'From S3'),
        h('button', { onclick: fromSupabase }, icon('upload'), 'From Supabase'),
      ],
      'Bring files in from another service. Re-running an import skips files already copied.',
    ),
    storageTabs('imports'),
    jobs.length === 0
      ? empty('No imports yet.')
      : h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Started', 'Source', 'Status', 'Copied', 'Skipped', 'Failed'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            jobs.map((/** @type {any} */ j) =>
              h(
                'tr',
                { title: (j.progress.errors ?? []).join('\n') },
                h('td', null, when(j.created_at)),
                h(
                  'td',
                  null,
                  j.params.type,
                  ' ',
                  h('span', { class: 'muted' }, j.params.url ?? j.params.endpoint ?? j.params.bucket ?? ''),
                ),
                h(
                  'td',
                  null,
                  h(
                    'span',
                    { class: ['badge', j.status === 'completed' ? 'good' : j.status === 'failed' ? 'bad' : 'warn'] },
                    j.status,
                  ),
                  j.error ? h('small', { class: 'muted' }, ` ${j.error}`) : null,
                ),
                h('td', null, `${j.progress.files ?? 0} (${bytes(j.progress.bytes ?? 0)})`),
                h('td', null, String(j.progress.skipped ?? 0)),
                h('td', null, String(j.progress.failed ?? 0)),
              ),
            ),
          ),
        ),
  );
}
