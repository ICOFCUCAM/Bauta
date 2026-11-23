// @ts-check
import { api } from '../api.js';
import { bytes, confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

const encodePath = (/** @type {string} */ p) => p.split('/').map(encodeURIComponent).join('/');

export async function storagePage() {
  const buckets = await api.get('/storage/v1/bucket');

  const bucketForm = async (/** @type {any} */ b) =>
    formDialog(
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
          value: b?.file_size_limit ? b.file_size_limit / 1048576 : '',
        },
        {
          name: 'mimes',
          label: 'Allowed types, comma-separated (empty = any)',
          placeholder: 'image/*, application/pdf',
          value: (b?.allowed_mime_types ?? []).join(', '),
        },
      ],
      b ? 'Save' : 'Create',
    );

  /** @param {Record<string, any>} v */
  const toBody = (v) => ({
    public: v.public,
    file_size_limit: v.size ? Math.round(Number(v.size) * 1048576) : null,
    allowed_mime_types: v.mimes.trim()
      ? v.mimes
          .split(',')
          .map((/** @type {string} */ s) => s.trim())
          .filter(Boolean)
      : null,
  });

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

  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      h('button', { onclick: create }, icon('plus'), 'New bucket'),
      'Files are protected by RLS policies on storage.objects',
    ),
    buckets.length === 0
      ? empty('No buckets yet.')
      : h(
          'div',
          { class: 'cards' },
          buckets.map((/** @type {any} */ b) =>
            h(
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
                b.file_size_limit ? `Max ${bytes(b.file_size_limit)}` : 'No size limit',
                ' · ',
                b.allowed_mime_types ? b.allowed_mime_types.join(', ') : 'any type',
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
            ),
          ),
        ),
  );
}

/** @param {string[]} params */
export async function bucketPage(params) {
  const bucket = params[0];
  const prefix = new URLSearchParams(location.hash.split('?')[1] ?? '').get('prefix') ?? '';
  const [buckets, objects] = await Promise.all([
    api.get('/storage/v1/bucket'),
    api.post(`/storage/v1/object/list/${encodeURIComponent(bucket)}`, { prefix, limit: 1000 }),
  ]);
  const info = buckets.find((/** @type {any} */ b) => b.id === bucket);

  // Group "a/b/c.txt" under the current prefix into folders and files.
  const folders = new Set();
  /** @type {any[]} */
  const files = [];
  for (const o of objects) {
    const rest = o.name.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash >= 0) folders.add(rest.slice(0, slash));
    else files.push(o);
  }
  const link = (/** @type {string} */ p) => `#/storage/${encodeURIComponent(bucket)}?prefix=${encodeURIComponent(p)}`;
  const crumbs = prefix.split('/').filter(Boolean);

  const fileInput = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'file',
      multiple: true,
      hidden: true,
      onchange: async () => {
        for (const f of fileInput.files ?? []) {
          try {
            await api.request(
              'POST',
              `/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(prefix + f.name)}`,
              {
                raw: f,
                headers: { 'content-type': f.type || 'application/octet-stream', 'x-upsert': 'true' },
              },
            );
            toast(`Uploaded ${f.name}`);
          } catch (e) {
            reportError(e);
          }
        }
        refresh();
      },
    })
  );

  const download = async (/** @type {any} */ o) => {
    try {
      const blob = await api.request('GET', `/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(o.name)}`, {
        as: 'blob',
      });
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: o.name.split('/').pop() });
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
      const blob = await api.request(
        'GET',
        `/storage/v1/render/image/authenticated/${encodeURIComponent(bucket)}/${encodePath(o.name)}`,
        {
          query: { width: 900, height: 900, resize: 'contain', format: 'webp' },
          as: 'blob',
        },
      );
      const url = URL.createObjectURL(blob);
      await dialog(o.name.split('/').pop(), () =>
        h('div', null, h('img', { src: url, alt: o.name, class: 'preview' })),
      );
      URL.revokeObjectURL(url);
    } catch (e) {
      reportError(e);
    }
  };

  const remove = async (/** @type {any} */ o) => {
    if (!(await confirmDialog(`Delete ${o.name}?`))) return;
    try {
      await api.del(`/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(o.name)}`);
      toast('File deleted');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const newFolder = async () => {
    const v = await formDialog('New folder', [{ name: 'name', label: 'Folder name', required: true }], 'Open');
    if (v?.name) location.hash = link(`${prefix}${v.name.replace(/\/+$/g, '')}/`);
  };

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
      info ? h('span', { class: ['badge', info.public ? 'warn' : 'good'] }, info.public ? 'public' : 'private') : null,
    ),
    h(
      'nav',
      { class: 'crumbs', 'aria-label': 'Folder' },
      h('a', { href: link('') }, bucket),
      crumbs.map((c, i) => [' / ', h('a', { href: link(crumbs.slice(0, i + 1).join('/') + '/') }, c)]),
    ),
    folders.size === 0 && files.length === 0
      ? empty('This folder is empty. Upload files to get started.')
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
                ['Name', 'Type', 'Size', 'Updated', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              [...folders]
                .sort()
                .map((f) =>
                  h(
                    'tr',
                    null,
                    h('td', null, h('a', { href: link(`${prefix}${f}/`) }, icon('folder'), ' ', f)),
                    h('td', null, 'folder'),
                    h('td', null, '—'),
                    h('td', null, '—'),
                    h('td'),
                  ),
                ),
              files.map((o) =>
                h(
                  'tr',
                  null,
                  h('td', null, o.name.slice(prefix.length)),
                  h('td', null, h('code', null, o.mime_type)),
                  h('td', null, bytes(o.size)),
                  h('td', null, when(o.updated_at)),
                  h(
                    'td',
                    { class: 'row-actions' },
                    /^image\/(png|jpeg|gif|webp|avif)$/.test(o.mime_type)
                      ? h(
                          'button',
                          { class: 'ghost', 'aria-label': `Preview ${o.name}`, onclick: () => preview(o) },
                          'Preview',
                        )
                      : null,
                    h(
                      'button',
                      {
                        class: 'ghost icon-only',
                        title: 'Download',
                        'aria-label': `Download ${o.name}`,
                        onclick: () => download(o),
                      },
                      icon('download'),
                    ),
                    info?.public
                      ? h(
                          'a',
                          {
                            class: 'button ghost',
                            href: `/storage/v1/object/public/${encodeURIComponent(bucket)}/${encodePath(o.name)}`,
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
                        'aria-label': `Delete ${o.name}`,
                        onclick: () => remove(o),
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
