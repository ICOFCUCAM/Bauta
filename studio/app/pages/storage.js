// @ts-check
import { api } from '../api.js';
import {
  bytes,
  confirmDialog,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  pageHeader,
  toast,
  when,
  emptyArt,
  copyText,
  openIfLinked,
} from '../dom.js';
import { refresh, reportError } from '../main.js';
import { resumableUpload } from '../tus.js';
import { storageTabs } from './storage-admin.js';

const encodePath = (/** @type {string} */ p) => p.split('/').map(encodeURIComponent).join('/');
/** Files larger than this go through resumable (TUS) uploads, with progress and resume. */
const RESUMABLE_FROM = 6 * 1024 * 1024;

/** Bucket settings form (create and edit). @param {any} b */
function bucketForm(b) {
  const mb = (/** @type {any} */ v) => (v ? Number(v) / 1048576 : '');
  return formDialog(
    b ? `Bucket ${b.id}` : 'New bucket',
    [
      ...(b
        ? []
        : [
            {
              name: 'id',
              label: 'Name',
              required: true,
              placeholder: 'avatars',
              hint: 'Lowercase letters, digits, - and _',
            },
          ]),
      {
        name: 'public',
        label: 'Public: anyone can download files without a key',
        type: 'checkbox',
        value: b?.public ?? false,
      },
      {
        name: 'size',
        label: 'Max file size in MB (empty = server limit)',
        type: 'number',
        value: mb(b?.file_size_limit),
      },
      {
        name: 'mimes',
        label: 'Allowed types, comma-separated (empty = any)',
        placeholder: 'image/*, application/pdf',
        value: (b?.allowed_mime_types ?? []).join(', '),
      },
      { name: 'quota', label: 'Bucket quota in MB (empty = none)', type: 'number', value: mb(b?.quota_bytes) },
      {
        name: 'quota_objects',
        label: 'Maximum number of files (empty = none)',
        type: 'number',
        value: b?.quota_objects ?? '',
      },
      {
        name: 'user_quota',
        label: 'Per-user quota in MB (empty = none)',
        type: 'number',
        value: mb(b?.user_quota_bytes),
      },
      {
        name: 'versioning',
        label: 'Keep previous versions when files are replaced or deleted',
        type: 'checkbox',
        value: b?.versioning ?? false,
      },
      {
        name: 'retention_mode',
        label: 'Retention lock',
        type: 'select',
        options: ['none', 'governance', 'compliance'],
        value: b?.retention_mode ?? 'none',
      },
      {
        name: 'retention_days',
        label: "Retention days (new files can't be deleted or replaced for this long)",
        type: 'number',
        value: b?.retention_days ?? '',
        hint: 'Compliance: nobody can shorten it. Governance: an administrator can override.',
      },
      {
        name: 'encrypted',
        label: 'Encrypt new files with the server key (needs STORAGE_ENCRYPTION_KEYS or KMS)',
        type: 'checkbox',
        value: b?.encrypted ?? false,
      },
      {
        name: 'replicate',
        label: 'Replicate to the second store (STORAGE_REPLICA_BACKEND)',
        type: 'checkbox',
        value: b?.replicate ?? false,
      },
      {
        name: 'download_log',
        label: 'Record downloads: who downloaded which file, when and from where (Storage → Downloads)',
        type: 'checkbox',
        value: b?.download_log ?? false,
      },
      {
        name: 'cors',
        label: 'Allowed browser origins, comma-separated (empty = server setting)',
        placeholder: 'https://app.example.com',
        value: (b?.cors_origins ?? []).join(', '),
      },
      {
        name: 'cache',
        label: 'Default Cache-Control for public files',
        placeholder: 'max-age=3600',
        value: b?.cache_control ?? '',
      },
      {
        name: 'presets_only',
        label: 'Only serve image presets (?preset=…), not arbitrary sizes',
        type: 'checkbox',
        value: b?.transform_presets_only ?? false,
      },
    ],
    b ? 'Save' : 'Create',
  );
}

/** @param {Record<string, any>} v */
function toBody(v) {
  const list = (/** @type {string} */ s) =>
    s.trim()
      ? s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
      : null;
  const mb = (/** @type {string} */ s) => (s ? Math.round(Number(s) * 1048576) : null);
  return {
    public: v.public,
    file_size_limit: mb(v.size),
    allowed_mime_types: list(v.mimes),
    quota_bytes: mb(v.quota),
    quota_objects: v.quota_objects ? Number(v.quota_objects) : null,
    user_quota_bytes: mb(v.user_quota),
    versioning: v.versioning,
    retention_mode: v.retention_mode === 'none' ? null : v.retention_mode,
    retention_days: v.retention_mode === 'none' || !v.retention_days ? null : Number(v.retention_days),
    encrypted: v.encrypted,
    replicate: v.replicate,
    download_log: v.download_log,
    cors_origins: list(v.cors),
    cache_control: v.cache.trim() || null,
    transform_presets_only: v.presets_only,
  };
}

export async function storagePage() {
  const [all, analytics] = await Promise.all([
    api.get('/storage/v1/bucket'),
    api.can('storage:read') ? api.get('/admin/v1/storage/analytics', { days: 1 }).catch(() => null) : null,
  ]);
  // Analytics buckets hold Iceberg tables: they have their own tab.
  const buckets = all.filter((/** @type {any} */ b) => b.type !== 'ANALYTICS');
  /** @type {Map<string, any>} */
  const usage = new Map((analytics?.usage ?? []).map((/** @type {any} */ u) => [u.bucket_id, u]));

  const create = async () => {
    const v = await bucketForm(null);
    if (!v) return;
    try {
      await api.post('/storage/v1/bucket', { id: v.id, ...toBody(v) });
      toast(`Bucket ${v.id} created`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const meter = (/** @type {number} */ used, /** @type {number | null} */ limit) =>
    limit
      ? h(
          'div',
          {
            class: 'meter',
            role: 'meter',
            'aria-valuemin': 0,
            'aria-valuemax': limit,
            'aria-valuenow': used,
            title: `${bytes(used)} of ${bytes(limit)}`,
          },
          h('span', {
            style: `width:${Math.min(100, (used / limit) * 100).toFixed(1)}%`,
            class: used / limit > 0.9 ? 'bad' : '',
          }),
        )
      : null;

  openIfLinked(create);
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      h('button', { onclick: create }, icon('plus'), 'New bucket'),
      'Files are protected by RLS policies on storage.objects',
    ),
    storageTabs('buckets'),
    buckets.length === 0
      ? emptyArt(
          'storage',
          'No buckets yet. Each bucket keeps its object metadata in your database, under row level security, and the bytes on disk or in S3.',
        )
      : h(
          'div',
          { class: 'cards' },
          buckets.map((/** @type {any} */ b) => {
            const u = usage.get(b.id);
            return h(
              'div',
              { class: 'card bucket' },
              h(
                'div',
                { class: 'row-between' },
                h('h2', null, h('a', { href: `#/storage/${encodeURIComponent(b.id)}` }, icon('folder'), ' ', b.id)),
                h('span', { class: ['badge', b.public ? 'warn' : 'good'] }, b.public ? 'public' : 'private'),
              ),
              h(
                'p',
                { class: 'muted' },
                u ? `${Number(u.objects).toLocaleString()} files · ${bytes(Number(u.bytes))}` : '',
                u && Number(u.versions) ? ` · ${Number(u.versions)} versions (${bytes(Number(u.versions_bytes))})` : '',
              ),
              u
                ? meter(Number(u.bytes) + Number(u.versions_bytes), b.quota_bytes ? Number(b.quota_bytes) : null)
                : null,
              h(
                'p',
                { class: 'muted fine' },
                b.file_size_limit ? `Max ${bytes(b.file_size_limit)}` : 'No size limit',
                ' · ',
                b.allowed_mime_types ? b.allowed_mime_types.join(', ') : 'any type',
                b.versioning ? ' · versioned' : '',
                b.retention_mode ? ` · ${b.retention_mode} retention ${b.retention_days} d` : '',
                b.encrypted ? ' · encrypted' : '',
                b.replicate ? ' · replicated' : '',
                b.download_log ? ' · downloads recorded' : '',
              ),
              h(
                'div',
                { class: 'toolbar' },
                h('a', { class: 'button secondary', href: `#/storage/${encodeURIComponent(b.id)}` }, 'Browse'),
                h(
                  'button',
                  {
                    class: 'ghost',
                    onclick: async () => {
                      const v = await bucketForm(b);
                      if (!v) return;
                      try {
                        await api.put(`/storage/v1/bucket/${encodeURIComponent(b.id)}`, toBody(v));
                        toast('Bucket updated');
                        refresh();
                      } catch (e) {
                        reportError(e);
                      }
                    },
                  },
                  icon('edit'),
                  'Settings',
                ),
                h(
                  'button',
                  {
                    class: 'ghost',
                    onclick: async () => {
                      if (
                        !(await confirmDialog(
                          `Delete every file in "${b.id}"? Files under retention stay.`,
                          'Empty bucket',
                        ))
                      )
                        return;
                      try {
                        const r = await api.post(`/storage/v1/bucket/${encodeURIComponent(b.id)}/empty`);
                        toast(`${r.removed} files deleted`);
                        refresh();
                      } catch (e) {
                        reportError(e);
                      }
                    },
                  },
                  'Empty',
                ),
                h(
                  'button',
                  {
                    class: 'ghost',
                    onclick: async () => {
                      if (!(await confirmDialog(`Delete bucket "${b.id}"? It must be empty.`))) return;
                      try {
                        await api.del(`/storage/v1/bucket/${encodeURIComponent(b.id)}`);
                        toast('Bucket deleted');
                        refresh();
                      } catch (e) {
                        reportError(e);
                      }
                    },
                  },
                  icon('trash'),
                  'Delete',
                ),
              ),
            );
          }),
        ),
  );
}

/** @param {string[]} params */
export async function bucketPage(params) {
  const bucket = params[0];
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const prefix = q.get('prefix') ?? '';
  const search = q.get('search') ?? '';
  const type = q.get('type') ?? '';
  const sort = q.get('sort') ?? 'name';
  const order = q.get('order') ?? 'asc';
  const [info, entries] = await Promise.all([
    api.get(`/storage/v1/bucket/${encodeURIComponent(bucket)}`),
    api.post(`/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
      prefix,
      limit: 1000,
      // Searching looks through every folder; otherwise one level, folders first.
      ...(search || type ? {} : { delimiter: '/' }),
      search: search || undefined,
      type: type || undefined,
      sortBy: { column: sort, order },
    }),
  ]);
  const folders = entries.filter((/** @type {any} */ e) => e.id === null);
  const files = entries
    .filter((/** @type {any} */ e) => e.id !== null)
    .map((/** @type {any} */ e) => ({ ...e, full: search || type ? e.name : prefix + e.name, label: e.name }));

  /** @param {Record<string, string>} change */
  const link = (change) => {
    const n = new URLSearchParams({ prefix, search, type, sort, order, ...change });
    for (const [k, v] of [...n])
      if (!v || (k === 'sort' && v === 'name') || (k === 'order' && v === 'asc')) n.delete(k);
    const s = n.toString();
    return `#/storage/${encodeURIComponent(bucket)}${s ? `?${s}` : ''}`;
  };
  const crumbs = prefix.split('/').filter(Boolean);
  /** @type {Set<string>} */
  const selected = new Set();

  // Uploads ---------------------------------------------------------------------------------
  const progress = h('div', { class: 'uploads', 'aria-live': 'polite' });
  const fileInput = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'file',
      multiple: true,
      hidden: true,
      onchange: async () => {
        for (const f of fileInput.files ?? []) {
          const name = prefix + f.name;
          const bar = h('progress', { max: f.size, value: 0 });
          const row = h(
            'div',
            { class: 'upload-row' },
            h('span', null, f.name),
            bar,
            h('small', { class: 'muted' }, bytes(f.size)),
          );
          progress.append(row);
          try {
            if (f.size >= RESUMABLE_FROM)
              await resumableUpload(f, {
                bucket,
                name,
                upsert: true,
                onProgress: (sent) => {
                  /** @type {HTMLProgressElement} */ (bar).value = sent;
                },
              });
            else
              await api.request('POST', `/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(name)}`, {
                raw: f,
                headers: { 'content-type': f.type || 'application/octet-stream', 'x-upsert': 'true' },
              });
            /** @type {HTMLProgressElement} */ (bar).value = f.size;
            toast(`Uploaded ${f.name}`);
          } catch (e) {
            reportError(e);
          }
          row.remove();
        }
        refresh();
      },
    })
  );

  // File actions ----------------------------------------------------------------------------
  const objectPath = (/** @type {string} */ name) => `${encodeURIComponent(bucket)}/${encodePath(name)}`;

  const download = async (/** @type {string} */ name) => {
    try {
      const blob = await api.request('GET', `/storage/v1/object/${objectPath(name)}`, { as: 'blob' });
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: name.split('/').pop() });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      reportError(e);
    }
  };

  const preview = async (/** @type {any} */ o) => {
    try {
      // Rendered (resized, metadata-stripped) through the image service, then shown from a blob URL.
      const blob = await api.request('GET', `/storage/v1/render/image/authenticated/${objectPath(o.full)}`, {
        query: { width: 900, height: 900, resize: 'contain', format: 'webp' },
        as: 'blob',
      });
      const url = URL.createObjectURL(blob);
      await dialog(o.full.split('/').pop(), () =>
        h('div', null, h('img', { src: url, alt: o.full, class: 'preview' })),
      );
      URL.revokeObjectURL(url);
    } catch (e) {
      reportError(e);
    }
  };

  const removeMany = async (/** @type {string[]} */ names) => {
    if (!(await confirmDialog(names.length === 1 ? `Delete ${names[0]}?` : `Delete ${names.length} files?`))) return;
    try {
      const r = await api.request('DELETE', `/storage/v1/object/${encodeURIComponent(bucket)}`, {
        body: { prefixes: names },
      });
      toast(`${r.length} deleted`);
      if (r.length < names.length)
        toast(`${names.length - r.length} could not be deleted (permissions or retention)`, 'error');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const moveMany = async (/** @type {string[]} */ names) => {
    const v = await formDialog(
      `Move ${names.length} file${names.length === 1 ? '' : 's'}`,
      [
        { name: 'bucket', label: 'To bucket', value: bucket, required: true },
        { name: 'folder', label: 'To folder (empty = top level)', value: prefix, placeholder: 'archive/2026/' },
      ],
      'Move',
    );
    if (!v) return;
    const folder = v.folder ? v.folder.replace(/\/*$/, '/') : '';
    let moved = 0;
    for (const n of names) {
      try {
        await api.post('/storage/v1/object/move', {
          bucketId: bucket,
          sourceKey: n,
          destinationBucket: v.bucket,
          destinationKey: folder + n.split('/').pop(),
        });
        moved++;
      } catch (e) {
        reportError(e);
      }
    }
    toast(`${moved} moved`);
    refresh();
  };

  const signedUrl = async (/** @type {string} */ name) => {
    const v = await formDialog(
      'Signed URL',
      [
        {
          name: 'expires',
          label: 'Valid for',
          type: 'select',
          options: ['1 hour', '1 day', '7 days', '5 minutes'],
          value: '1 hour',
        },
        { name: 'width', label: 'Image width (optional: a resized image)', type: 'number' },
      ],
      'Create',
    );
    if (!v) return;
    const seconds = { '5 minutes': 300, '1 hour': 3600, '1 day': 86400, '7 days': 604800 }[
      /** @type {'1 hour'} */ (v.expires)
    ];
    try {
      const r = await api.post(`/storage/v1/object/sign/${objectPath(name)}`, {
        expiresIn: seconds,
        ...(v.width ? { transform: { width: Number(v.width) } } : {}),
      });
      const url = new URL(r.signedURL, location.origin).toString();
      await dialog('Signed URL', () =>
        h(
          'div',
          { class: 'form' },
          h(
            'p',
            { class: 'muted' },
            `Anyone with this link can download ${name} until ${new Date(r.expiresAt).toLocaleString()}.`,
          ),
          h('textarea', { rows: 4, readonly: true }, url),
          h(
            'footer',
            null,
            h('a', { class: 'button secondary', href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Test it'),
            h('button', { onclick: () => void copyText(url) }, 'Copy'),
          ),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };

  const versions = async (/** @type {string} */ name) => {
    try {
      const r = await api.get(`/storage/v1/object/versions/${objectPath(name)}`);
      await dialog(`History of ${name.split('/').pop()}`, (close) =>
        h(
          'div',
          null,
          r.current
            ? h(
                'p',
                null,
                `Current: version ${r.current.version}, ${bytes(r.current.size)}, ${when(r.current.updated_at)}`,
                r.current.retain_until
                  ? h(
                      'span',
                      { class: 'badge warn' },
                      ` retained until ${new Date(r.current.retain_until).toLocaleDateString()}`,
                    )
                  : null,
                r.current.legal_hold ? h('span', { class: 'badge bad' }, ' legal hold') : null,
              )
            : h('p', { class: 'muted' }, 'The file is deleted; earlier versions remain.'),
          r.versions.length === 0
            ? empty('No earlier versions. Turn on versioning in the bucket settings to keep them.')
            : h(
                'table',
                { class: 'grid' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    ['Version', 'Size', 'Uploaded', 'Replaced', ''].map((x) => h('th', null, x)),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  r.versions.map((/** @type {any} */ v) =>
                    h(
                      'tr',
                      null,
                      h(
                        'td',
                        null,
                        String(v.version),
                        v.reason === 'deleted' ? h('span', { class: 'badge' }, ' deleted') : null,
                        // Locks follow versions (M6.9).
                        v.legal_hold ? h('span', { class: 'badge warn' }, ' legal hold') : null,
                        v.retain_until && new Date(v.retain_until).getTime() > Date.now()
                          ? h(
                              'span',
                              { class: 'badge warn', title: new Date(v.retain_until).toLocaleString() },
                              ` retained until ${new Date(v.retain_until).toLocaleDateString()}`,
                            )
                          : null,
                      ),
                      h('td', null, bytes(v.size)),
                      h('td', null, when(v.created_at)),
                      h('td', null, when(v.replaced_at)),
                      h(
                        'td',
                        { class: 'row-actions' },
                        h(
                          'button',
                          {
                            class: 'ghost',
                            onclick: async () => {
                              try {
                                await api.post(`/storage/v1/object/version/${v.id}/restore`);
                                toast(`Version ${v.version} restored`);
                                close(undefined);
                                refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Restore',
                        ),
                        h(
                          'button',
                          {
                            class: 'ghost icon-only',
                            title: 'Delete this version',
                            'aria-label': `Delete version ${v.version}`,
                            onclick: async () => {
                              if (!(await confirmDialog(`Delete version ${v.version} for good?`))) return;
                              try {
                                await api.del(`/storage/v1/object/version/${v.id}`);
                                close(undefined);
                                versions(name);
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
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };

  const newFolder = async () => {
    const v = await formDialog('New folder', [{ name: 'name', label: 'Folder name', required: true }], 'Open');
    if (v?.name) location.hash = link({ prefix: `${prefix}${v.name.replace(/\/+$/g, '')}/`, search: '', type: '' });
  };

  // Toolbar: search, type, sort, bulk actions ----------------------------------------------------
  const bulk = h('div', { class: 'toolbar bulk', hidden: true });
  const updateBulk = () => {
    bulk.hidden = selected.size === 0;
    bulk.replaceChildren(
      h('span', null, `${selected.size} selected`),
      h('button', { class: 'secondary', onclick: () => moveMany([...selected]) }, 'Move'),
      h(
        'button',
        {
          class: 'secondary',
          onclick: async () => {
            for (const n of selected) await download(n);
          },
        },
        icon('download'),
        'Download',
      ),
      h('button', { class: 'danger', onclick: () => removeMany([...selected]) }, icon('trash'), 'Delete'),
    );
  };
  const searchBox = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'search',
      placeholder: 'Search names in this bucket',
      value: search,
      'aria-label': 'Search files',
    })
  );
  const filters = h(
    'form',
    {
      class: 'toolbar filters',
      onsubmit: (/** @type {Event} */ e) => {
        e.preventDefault();
        location.hash = link({ search: searchBox.value.trim() });
      },
    },
    searchBox,
    h(
      'select',
      {
        'aria-label': 'File type',
        onchange: (/** @type {any} */ e) => (location.hash = link({ type: e.target.value })),
      },
      [
        ['', 'All types'],
        ['image/', 'Images'],
        ['video/', 'Videos'],
        ['audio/', 'Audio'],
        ['application/pdf', 'PDF'],
        ['text/', 'Text'],
      ].map(([v, l]) => h('option', { value: v, selected: v === type }, l)),
    ),
    h(
      'select',
      {
        'aria-label': 'Sort by',
        onchange: (/** @type {any} */ e) => {
          const [s, o] = e.target.value.split(':');
          location.hash = link({ sort: s, order: o });
        },
      },
      [
        ['name:asc', 'Name A–Z'],
        ['name:desc', 'Name Z–A'],
        ['size:desc', 'Largest first'],
        ['size:asc', 'Smallest first'],
        ['updated_at:desc', 'Newest first'],
        ['updated_at:asc', 'Oldest first'],
        ['mime_type:asc', 'Type'],
      ].map(([v, l]) => h('option', { value: v, selected: v === `${sort}:${order}` }, l)),
    ),
    search || type ? h('a', { class: 'button ghost', href: link({ search: '', type: '' }) }, 'Clear') : null,
  );

  const all = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'checkbox',
      'aria-label': 'Select all files',
      onchange: () => {
        for (const box of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[data-file]'))) {
          box.checked = all.checked;
          if (all.checked) selected.add(/** @type {string} */ (box.dataset.file));
          else selected.delete(/** @type {string} */ (box.dataset.file));
        }
        updateBulk();
      },
    })
  );

  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/storage' }, '← All buckets')),
    pageHeader(
      bucket,
      [
        fileInput,
        h('button', { class: 'secondary', onclick: newFolder }, 'New folder'),
        h('button', { onclick: () => fileInput.click() }, icon('upload'), 'Upload'),
      ],
      h(
        'span',
        null,
        h('span', { class: ['badge', info.public ? 'warn' : 'good'] }, info.public ? 'public' : 'private'),
        info.versioning ? h('span', { class: 'badge' }, 'versioned') : null,
        info.retention_mode
          ? h('span', { class: 'badge warn' }, `${info.retention_mode} ${info.retention_days} d`)
          : null,
        info.encrypted ? h('span', { class: 'badge good' }, 'encrypted') : null,
      ),
    ),
    filters,
    progress,
    search || type
      ? h('p', { class: 'muted' }, `${files.length} matching file${files.length === 1 ? '' : 's'} in ${bucket}`)
      : h(
          'nav',
          { class: 'crumbs', 'aria-label': 'Folder' },
          h('a', { href: link({ prefix: '' }) }, bucket),
          crumbs.map((c, i) => [' / ', h('a', { href: link({ prefix: crumbs.slice(0, i + 1).join('/') + '/' }) }, c)]),
        ),
    bulk,
    folders.length === 0 && files.length === 0
      ? empty(search || type ? 'Nothing matches.' : 'This folder is empty. Upload files to get started.')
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
                h('th', null, all),
                ['Name', 'Type', 'Size', 'Updated', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              folders.map((/** @type {any} */ f) =>
                h(
                  'tr',
                  null,
                  h('td'),
                  h('td', null, h('a', { href: link({ prefix: `${prefix}${f.name}/` }) }, icon('folder'), ' ', f.name)),
                  h('td', null, 'folder'),
                  h('td', null, '—'),
                  h('td', null, when(f.updated_at)),
                  h('td'),
                ),
              ),
              files.map((/** @type {any} */ o) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('input', {
                      type: 'checkbox',
                      'data-file': o.full,
                      'aria-label': `Select ${o.full}`,
                      onchange: (/** @type {any} */ e) => {
                        if (e.target.checked) selected.add(o.full);
                        else selected.delete(o.full);
                        updateBulk();
                      },
                    }),
                  ),
                  h('td', null, o.label, o.version > 1 ? h('small', { class: 'muted' }, ` v${o.version}`) : null),
                  h('td', null, h('code', null, o.mime_type)),
                  h('td', null, bytes(o.size)),
                  h('td', null, when(o.updated_at)),
                  h(
                    'td',
                    { class: 'row-actions' },
                    /^(image\/(png|jpeg|gif|webp|avif)|video\/)/.test(o.mime_type)
                      ? h(
                          'button',
                          { class: 'ghost', 'aria-label': `Preview ${o.full}`, onclick: () => preview(o) },
                          'Preview',
                        )
                      : null,
                    h(
                      'button',
                      {
                        class: 'ghost icon-only',
                        title: 'Download',
                        'aria-label': `Download ${o.full}`,
                        onclick: () => download(o.full),
                      },
                      icon('download'),
                    ),
                    h(
                      'button',
                      { class: 'ghost', 'aria-label': `Signed URL for ${o.full}`, onclick: () => signedUrl(o.full) },
                      'Share',
                    ),
                    h(
                      'button',
                      { class: 'ghost', 'aria-label': `History of ${o.full}`, onclick: () => versions(o.full) },
                      'History',
                    ),
                    info.public
                      ? h(
                          'a',
                          {
                            class: 'button ghost',
                            href: `/storage/v1/object/public/${objectPath(o.full)}`,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                          },
                          'Public URL',
                        )
                      : null,
                    h(
                      'button',
                      {
                        class: 'ghost icon-only',
                        title: 'Delete',
                        'aria-label': `Delete ${o.full}`,
                        onclick: () => removeMany([o.full]),
                      },
                      icon('trash'),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}
