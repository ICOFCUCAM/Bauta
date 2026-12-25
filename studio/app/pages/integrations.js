// @ts-check
import { api } from '../api.js';
import {
  confirmDialog,
  copyText,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  pageHeader,
  replace,
  stat,
  toast,
} from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * Integrations: everything that connects this project to something else, in one place. Foreign
 * data wrappers are managed here; built-in integrations link to their own pages.
 */

const go = (/** @type {string} */ hash) => {
  location.hash = hash;
};

/** @type {[string, string, string, string][]} id, label, description, link */
const BUILT_IN = [
  [
    'github',
    'GitHub',
    'Preview branches for pull requests and migrations deployed on merge, with commit statuses',
    '#/integrations/github',
  ],
  [
    'stripe-sync',
    'Stripe Sync Engine',
    'Your Stripe customers, subscriptions and invoices as tables, kept current from webhooks',
    '#/integrations/stripe-sync',
  ],
  ['data-api', 'Data API', 'REST access to your tables, with keys and generated docs', '#/api'],
  ['graphql', 'GraphQL', 'A GraphQL endpoint over the same tables and policies, with an explorer', '#/api/~graphql'],
  [
    'pipelines',
    'Pipelines',
    'Copy changes from your tables to Postgres, an HTTPS endpoint, an analytics bucket (Iceberg) or BigQuery',
    '#/integrations/pipelines',
  ],
  ['webhooks', 'Database webhooks', 'Call a URL when rows change, signed and retried', '#/webhooks'],
  ['cron', 'Cron', 'Run SQL on a schedule', '#/database/~cron'],
  ['queues', 'Queues', 'Durable message queues in Postgres (pgmq)', '#/database/~queues'],
  ['vault', 'Vault', 'Encrypted secrets readable from SQL', '#/database/~vault'],
  [
    'analytics',
    'Analytics buckets',
    'Apache Iceberg tables for DuckDB, Spark and other engines',
    '#/storage/~analytics',
  ],
  ['vectors', 'Vector buckets', 'Embeddings with similarity search', '#/storage/~vectors'],
];

/** @param {string} label @param {string} description @param {string} href @param {string} [tag] */
const card = (label, description, href, tag) =>
  h(
    'a',
    { class: 'template-card', href },
    tag ? h('span', { class: 'tag' }, tag) : null,
    h('strong', null, label),
    h('small', null, description),
  );

export async function integrationsPage() {
  const w = await api.get('/admin/v1/wrappers');
  const own = w.kinds.filter((/** @type {any} */ k) => !k.group);
  const kinds = own.filter((/** @type {any} */ k) => k.available);
  const unavailable = own.filter((/** @type {any} */ k) => !k.available);
  const hosted = w.kinds.filter((/** @type {any} */ k) => k.group === 'Supabase Wrappers');
  const sw = w.supabase_wrappers ?? {};
  return h(
    'div',
    null,
    pageHeader('Integrations', null, 'Connect this project to other databases, services and tools'),
    h(
      'section',
      { class: 'card' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', null, 'Wrappers'),
        h('a', { class: 'button secondary', href: '#/integrations/wrappers' }, `Connections (${w.servers.length})`),
      ),
      h(
        'p',
        { class: 'muted' },
        'Query tables in other databases and files as if they were here, with PostgreSQL foreign data wrappers.',
      ),
      h(
        'div',
        { class: 'template-grid' },
        kinds.map((/** @type {any} */ k) =>
          card(
            k.label,
            k.description,
            `#/integrations/wrappers?new=${encodeURIComponent(k.id)}`,
            k.installed ? 'Installed' : 'Available',
          ),
        ),
      ),
      unavailable.length
        ? h(
            'p',
            { class: 'fine' },
            `Also supported once their extension is installed on the database server: ${unavailable
              .map((/** @type {any} */ k) => `${k.label} (${k.extension})`)
              .join(', ')}.`,
          )
        : null,
    ),
    h(
      'section',
      { class: 'card', 'data-section': 'supabase-wrappers' },
      h('h2', null, 'Services'),
      h(
        'p',
        { class: 'muted' },
        'Stripe, Firebase, BigQuery, Notion and other services, queried as tables through Supabase Wrappers. Keys you enter are kept in the vault. ',
        sw.version
          ? `The wrappers extension ${sw.version} is installed.`
          : sw.available
            ? 'The wrappers extension is on the database server and is created the first time you connect a service.'
            : h(
                'span',
                null,
                'These need the wrappers extension on the database server: ',
                h(
                  'a',
                  { href: sw.docs ?? 'https://github.com/supabase/wrappers', target: '_blank', rel: 'noopener' },
                  'install it',
                ),
                ', then come back.',
              ),
      ),
      h(
        'div',
        { class: 'template-grid' },
        hosted.map((/** @type {any} */ k) =>
          k.available
            ? card(
                k.label,
                k.description,
                `#/integrations/wrappers?new=${encodeURIComponent(k.id)}`,
                k.installed ? 'Installed' : 'Available',
              )
            : h(
                'div',
                {
                  class: 'template-card disabled',
                  'data-kind': k.id,
                  title: `Needs wrappers ${k.min_version} or later`,
                },
                h('span', { class: 'tag' }, 'Needs extension'),
                h('strong', null, k.label),
                h('small', null, k.description),
              ),
        ),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Built in'),
      h(
        'div',
        { class: 'template-grid' },
        BUILT_IN.map(([, label, description, href]) => card(label, description, href)),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- connections

/** key=value lines as an object. @param {string} text */
const parseOptions = (text) =>
  Object.fromEntries(
    String(text ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const i = l.indexOf('=');
        return i < 0 ? [l, ''] : [l.slice(0, i).trim(), l.slice(i + 1).trim()];
      }),
  );

/** @param {any} kind */
async function newConnection(kind) {
  const other = kind.id.startsWith('other:');
  /** @param {any} f @param {string} prefix */
  const field = (f, prefix) => ({
    name: `${prefix}${f.name}`,
    label: f.label,
    value: f.default ?? '',
    required: f.required,
    type: f.secret ? 'password' : 'text',
    hint: f.hint,
  });
  const v = await formDialog(
    `Connect ${kind.label}`,
    [
      { name: 'name', label: 'Name', placeholder: 'shop', required: true, hint: 'Lowercase letters, digits and _' },
      ...kind.server.map((/** @type {any} */ f) => field(f, 's:')),
      ...kind.user.map((/** @type {any} */ f) => field(f, 'u:')),
      ...(other
        ? [
            { name: 'server_text', label: 'Server options (key=value, one per line)', type: 'textarea' },
            { name: 'user_text', label: 'Credentials (key=value, one per line)', type: 'textarea' },
          ]
        : []),
      { name: 'comment', label: 'Description (optional)' },
    ],
    'Connect',
    {
      validate: (/** @type {any} */ x) =>
        /^[a-z_][a-z0-9_]{0,62}$/.test(x.name) ? undefined : 'Use lowercase letters, digits and underscores',
    },
  );
  if (!v) return;
  /** @type {Record<string, string>} */
  const so = other ? parseOptions(v.server_text) : {};
  /** @type {Record<string, string>} */
  const uo = other ? parseOptions(v.user_text) : {};
  for (const [k, val] of Object.entries(v)) {
    if (k.startsWith('s:')) so[k.slice(2)] = val;
    if (k.startsWith('u:')) uo[k.slice(2)] = val;
  }
  try {
    await api.post('/admin/v1/wrappers', {
      kind: kind.id,
      name: v.name,
      server_options: so,
      user_options: uo,
      comment: v.comment || undefined,
    });
    toast(`Connected ${v.name}`);
    go(`#/integrations/wrappers/${encodeURIComponent(v.name)}`);
  } catch (e) {
    reportError(e);
  }
}

export async function wrappersPage() {
  const w = await api.get('/admin/v1/wrappers');
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const kinds = w.kinds.filter((/** @type {any} */ k) => k.available);
  const pick = async () => {
    const v = await formDialog(
      'New connection',
      [
        {
          name: 'kind',
          label: 'Connect to',
          type: 'select',
          options: kinds.map((/** @type {any} */ k) => k.label),
          value: kinds[0]?.label,
        },
      ],
      'Next',
    );
    if (v) await newConnection(kinds.find((/** @type {any} */ k) => k.label === v.kind));
  };
  const wanted = kinds.find((/** @type {any} */ k) => k.id === params.get('new'));
  if (wanted) {
    window.history.replaceState(null, '', '#/integrations/wrappers');
    setTimeout(() => void newConnection(wanted), 0);
  }
  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/integrations' }, '← Integrations')),
    pageHeader(
      'Wrappers',
      h('button', { onclick: pick, disabled: !api.can('sql:owner') }, icon('plus'), 'New connection'),
      'Other databases and files, queried as foreign tables',
    ),
    w.superuser
      ? null
      : h(
          'div',
          { class: 'callout' },
          'This server connects to the database without superuser rights, so wrappers whose extension isn’t installed yet need a database administrator to run CREATE EXTENSION first.',
        ),
    w.servers.length === 0
      ? empty('No connections yet. Add one to query another database from here.')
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
                h('th', null, 'Name'),
                h('th', null, 'Kind'),
                h('th', null, 'Where'),
                h('th', null, 'Tables'),
              ),
            ),
            h(
              'tbody',
              null,
              w.servers.map((/** @type {any} */ s) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('a', { href: `#/integrations/wrappers/${encodeURIComponent(s.name)}` }, s.name)),
                  h('td', null, w.kinds.find((/** @type {any} */ k) => k.id === s.kind)?.label ?? s.wrapper),
                  h(
                    'td',
                    { class: 'muted' },
                    s.comment ||
                      [
                        s.options.host ?? s.options.servername ?? s.options.dbserver ?? s.options.database,
                        s.options.dbname,
                      ]
                        .filter(Boolean)
                        .join(' / '),
                  ),
                  h('td', null, String(s.tables)),
                ),
              ),
            ),
          ),
        ),
  );
}

/** @param {any} rows */
function rowsTable(rows) {
  if (!rows.rows.length) return empty('The table is empty.');
  return h(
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
          rows.columns.map((/** @type {string} */ c) => h('th', null, c)),
        ),
      ),
      h(
        'tbody',
        null,
        rows.rows.map((/** @type {any} */ r) =>
          h(
            'tr',
            null,
            rows.columns.map((/** @type {string} */ c) =>
              h(
                'td',
                null,
                r[c] === null
                  ? h('span', { class: 'muted' }, 'NULL')
                  : typeof r[c] === 'object'
                    ? JSON.stringify(r[c])
                    : String(r[c]),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

/** @param {string[]} params */
export async function wrapperPage(params) {
  const name = params[0];
  const base = `/admin/v1/wrappers/${encodeURIComponent(name)}`;
  const s = await api.get(base);
  const testResult = h('span', { class: 'muted' });
  const test = async () => {
    replace(testResult, 'Connecting…');
    try {
      const r = await api.post(`${base}/test`);
      replace(
        testResult,
        r.ok === null
          ? h('span', { class: 'muted' }, r.detail)
          : h('span', null, h('span', { class: 'badge good' }, 'Connected'), ` ${r.detail} · ${r.ms} ms`),
      );
    } catch (e) {
      replace(testResult, h('span', { class: 'badge bad' }, 'Failed'), ' ', /** @type {Error} */ (e).message);
    }
  };
  const remove = async () => {
    if (
      !(await confirmDialog(
        `Remove ${name}${s.tables.length ? ` and its ${s.tables.length} foreign table${s.tables.length === 1 ? '' : 's'}` : ''}? The remote data is untouched.`,
        'Remove',
      ))
    )
      return;
    try {
      await api.del(base);
      toast(`${name} removed`);
      go('#/integrations/wrappers');
    } catch (e) {
      reportError(e);
    }
  };
  const credentials = async () => {
    if (s.server_fields.length) {
      const v = await formDialog(
        'Change connection settings',
        s.server_fields.map((/** @type {any} */ f) => ({
          name: f.name,
          label: f.secret ? `${f.label} (leave empty to keep)` : f.label,
          type: f.secret ? 'password' : 'text',
          value: f.secret ? '' : (s.options[f.name] ?? ''),
          hint: f.hint,
        })),
        'Save',
      );
      if (!v) return;
      /** @type {Record<string, string | undefined>} */
      const so = {};
      for (const f of s.server_fields) {
        const val = v[f.name];
        if (f.secret) {
          if (val) so[f.name] = val;
        } else if (val !== (s.options[f.name] ?? '')) so[f.name] = val;
      }
      try {
        await api.patch(base, { server_options: so });
        toast('Saved');
        refresh();
      } catch (e) {
        reportError(e);
      }
      return;
    }
    const kind = (await api.get('/admin/v1/wrappers')).kinds.find((/** @type {any} */ k) => k.id === s.kind);
    const fields = kind?.user?.length
      ? kind.user.map((/** @type {any} */ f) => ({
          name: f.name,
          label: f.secret ? `${f.label} (leave empty to keep)` : f.label,
          type: f.secret ? 'password' : 'text',
          value: f.secret ? '' : (s.user_mappings[0]?.options[f.name] ?? ''),
        }))
      : [{ name: '__text', label: 'Credentials (key=value, one per line)', type: 'textarea' }];
    const v = await formDialog('Change credentials', fields, 'Save');
    if (!v) return;
    /** @type {Record<string, string | undefined>} */
    const uo = v.__text !== undefined ? parseOptions(v.__text) : { ...v };
    for (const f of kind?.user ?? []) if (f.secret && !uo[f.name]) uo[f.name] = undefined;
    try {
      await api.patch(base, { user_options: uo });
      toast('Credentials saved');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const preview = async (/** @type {any} */ t) => {
    try {
      const rows = await api.get(`${base}/tables/${encodeURIComponent(t.schema)}/${encodeURIComponent(t.name)}/rows`, {
        limit: 50,
      });
      await dialog(`${t.schema}.${t.name}`, () => h('div', { class: 'stack' }, rowsTable(rows)));
    } catch (e) {
      reportError(e);
    }
  };
  const dropTable = async (/** @type {any} */ t) => {
    if (!(await confirmDialog(`Drop the foreign table ${t.schema}.${t.name}? The remote table is untouched.`, 'Drop')))
      return;
    try {
      await api.del(`${base}/tables/${encodeURIComponent(t.schema)}/${encodeURIComponent(t.name)}`);
      toast('Foreign table dropped');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const addTable = async () => {
    /** The service's object, when it has a list (Supabase Wrappers). @type {any} */
    let obj = null;
    if (s.objects.length) {
      const pickObj = await formDialog(
        'New foreign table',
        [
          {
            name: 'object',
            label: 'Table of',
            type: 'select',
            options: s.objects.map((/** @type {any} */ o) => o.label),
            value: s.objects[0].label,
          },
        ],
        'Next',
      );
      if (!pickObj) return;
      obj = s.objects.find((/** @type {any} */ o) => o.label === pickObj.object);
    }
    const slug = obj
      ? obj.label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_|_$/g, '')
      : '';
    const v = await formDialog(
      obj ? `New ${obj.label} table` : 'New foreign table',
      [
        { name: 'schema', label: 'Schema', value: name, required: true },
        { name: 'name', label: 'Table name', value: slug, required: true },
        {
          name: 'columns',
          label: 'Columns (name and type, one per line)',
          type: 'textarea',
          value: obj ? obj.columns : 'id integer\nname text',
          required: true,
          hint: obj && s.docs ? 'Add the fields you need; the service’s documentation lists them' : undefined,
        },
        ...(obj?.ask ?? []).map((/** @type {any} */ f) => ({
          name: `o:${f.name}`,
          label: f.label,
          value: f.default ?? '',
          required: f.required,
          hint: f.hint,
        })),
        ...s.table_fields.map((/** @type {any} */ f) => ({
          name: `o:${f.name}`,
          label: f.label,
          value: f.default ?? '',
          required: f.required,
          hint: f.hint,
        })),
        ...(s.table_fields.length || obj
          ? []
          : [{ name: 'o_text', label: 'Table options (key=value, one per line)', type: 'textarea' }]),
      ],
      'Create',
    );
    if (!v) return;
    const columns = String(v.columns)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const i = l.search(/\s/);
        return { name: i < 0 ? l : l.slice(0, i), type: i < 0 ? 'text' : l.slice(i + 1).trim() };
      });
    /** @type {Record<string, string>} */
    const options = v.o_text !== undefined ? parseOptions(v.o_text) : { ...(obj?.options ?? {}) };
    for (const [k, val] of Object.entries(v)) if (k.startsWith('o:')) options[k.slice(2)] = val;
    try {
      await api.post(`${base}/tables`, { schema: v.schema, name: v.name, columns, options });
      toast(`Created ${v.schema}.${v.name}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const importSchema = async () => {
    const imp = s.import;
    const v = await formDialog(
      'Import tables',
      [
        {
          name: 'remote_schema',
          label: imp?.schemaLabel ?? 'Remote schema',
          value: imp ? imp.schema : 'public',
          required: true,
        },
        { name: 'tables', label: 'Tables (comma-separated; empty imports all)' },
        { name: 'into_schema', label: 'Into schema', value: name, required: true },
        ...(imp?.options ?? []).map((/** @type {any} */ f) => ({
          name: `io:${f.name}`,
          label: f.label,
          required: f.required,
          value: f.default ?? '',
          hint: f.hint,
        })),
      ],
      'Import',
    );
    if (!v) return;
    try {
      const tables = String(v.tables)
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      /** @type {Record<string, string>} */
      const options = {};
      for (const [k, val] of Object.entries(v)) if (k.startsWith('io:') && val) options[k.slice(3)] = val;
      const r = await api.post(`${base}/import`, {
        remote_schema: v.remote_schema,
        tables,
        into_schema: v.into_schema,
        ...(Object.keys(options).length ? { options } : {}),
      });
      toast(`Imported ${r.imported.length} table${r.imported.length === 1 ? '' : 's'}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const remoteCard = s.can_browse
    ? h('section', { class: 'card' }, h('h2', null, 'Remote tables'), h('p', { class: 'muted' }, 'Loading…'))
    : null;
  if (remoteCard)
    void (async () => {
      try {
        const remote = await api.get(`${base}/remote`);
        const into = /** @type {HTMLInputElement} */ (h('input', { value: name, 'aria-label': 'Into schema' }));
        /** @type {HTMLInputElement[]} */
        const boxes = remote.map((/** @type {any} */ r) =>
          h('input', { type: 'checkbox', 'aria-label': `${r.schema}.${r.name}`, disabled: !!r.imported_as }),
        );
        const run = async () => {
          /** @type {Map<string, string[]>} */
          const bySchema = new Map();
          remote.forEach((/** @type {any} */ r, /** @type {number} */ i) => {
            if (boxes[i].checked) bySchema.set(r.schema, [...(bySchema.get(r.schema) ?? []), r.name]);
          });
          if (!bySchema.size) return toast('Choose the tables to import', 'error');
          try {
            let n = 0;
            for (const [schema, tables] of bySchema)
              n += (await api.post(`${base}/import`, { remote_schema: schema, tables, into_schema: into.value.trim() }))
                .imported.length;
            toast(`Imported ${n} table${n === 1 ? '' : 's'}`);
            refresh();
          } catch (e) {
            reportError(e);
          }
        };
        replace(
          remoteCard,
          h(
            'div',
            { class: 'card-head' },
            h('h2', null, `Remote tables (${remote.length})`),
            h(
              'div',
              { class: 'toolbar' },
              h('label', { class: 'inline' }, 'Into schema ', into),
              h('button', { onclick: run, disabled: !api.can('sql:owner') }, icon('download'), 'Import selected'),
            ),
          ),
          remote.length === 0
            ? empty('The remote database has no tables this login can see.')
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
                      h('th', null, ''),
                      h('th', null, 'Schema'),
                      h('th', null, 'Name'),
                      h('th', null, 'Kind'),
                      h('th', null, 'Here as'),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    remote.map((/** @type {any} */ r, /** @type {number} */ i) =>
                      h(
                        'tr',
                        null,
                        h('td', null, boxes[i]),
                        h('td', null, r.schema),
                        h('td', null, h('code', null, r.name)),
                        h('td', null, r.type),
                        h(
                          'td',
                          null,
                          r.imported_as ? h('code', null, r.imported_as) : h('span', { class: 'muted' }, '–'),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
        );
      } catch (e) {
        replace(
          remoteCard,
          h('h2', null, 'Remote tables'),
          h('p', { class: 'error' }, /** @type {Error} */ (e).message),
        );
      }
    })();

  const write = api.can('sql:owner');
  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/integrations/wrappers' }, '← Wrappers')),
    pageHeader(
      name,
      [
        h('button', { class: 'secondary', onclick: test }, icon('play'), 'Test connection'),
        h('button', { class: 'danger-ghost', onclick: remove, disabled: !write }, icon('trash'), 'Remove'),
      ],
      `${s.label}${s.comment ? ` · ${s.comment}` : ''}`,
    ),
    h(
      'p',
      null,
      testResult,
      s.docs
        ? [' ', h('a', { href: s.docs, target: '_blank', rel: 'noopener' }, `${s.label} wrapper documentation`)]
        : null,
    ),
    h(
      'section',
      { class: 'card' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', null, 'Connection'),
        h('button', { class: 'secondary', onclick: credentials, disabled: !write }, icon('key'), 'Change credentials'),
      ),
      h(
        'dl',
        { class: 'kv' },
        Object.entries(s.options).flatMap(([k, v]) => [h('dt', null, k), h('dd', null, h('code', null, String(v)))]),
        s.user_mappings.flatMap((/** @type {any} */ m) =>
          Object.entries(m.options).flatMap(([k, v]) => [
            h('dt', null, `${k} (credentials)`),
            h('dd', null, h('code', null, String(v))),
          ]),
        ),
        h('dt', null, 'Wrapper'),
        h('dd', null, h('code', null, s.wrapper)),
      ),
    ),
    remoteCard,
    h(
      'section',
      { class: 'card' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', null, `Foreign tables (${s.tables.length})`),
        h(
          'div',
          { class: 'toolbar' },
          s.can_import && !s.can_browse
            ? h(
                'button',
                { class: 'secondary', onclick: importSchema, disabled: !write },
                icon('download'),
                'Import tables',
              )
            : null,
          h('button', { class: 'secondary', onclick: addTable, disabled: !write }, icon('plus'), 'New foreign table'),
        ),
      ),
      s.tables.length === 0
        ? empty('No foreign tables yet.')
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
                  h('th', null, 'Table'),
                  h('th', null, 'Columns'),
                  h('th', null, 'API access'),
                  h('th', null, ''),
                ),
              ),
              h(
                'tbody',
                null,
                s.tables.map((/** @type {any} */ t) =>
                  h(
                    'tr',
                    null,
                    h('td', null, h('code', null, `${t.schema}.${t.name}`)),
                    h(
                      'td',
                      { class: 'muted' },
                      (t.columns ?? []).map((/** @type {any} */ c) => `${c.name} ${c.type}`).join(', '),
                    ),
                    h(
                      'td',
                      null,
                      t.api_roles.length
                        ? h('span', { class: 'badge warn' }, `Granted to ${t.api_roles.join(', ')}`)
                        : h('span', { class: 'muted' }, 'Not granted'),
                    ),
                    h(
                      'td',
                      { class: 'actions' },
                      h(
                        'button',
                        { class: 'ghost', onclick: () => void preview(t), disabled: !api.can('data:read') },
                        'Preview',
                      ),
                      h('button', { class: 'ghost', onclick: () => void dropTable(t), disabled: !write }, 'Drop'),
                    ),
                  ),
                ),
              ),
            ),
          ),
      h(
        'p',
        { class: 'fine' },
        'Foreign tables read the remote side with the credentials above. They aren’t reachable through the API until you add their schema to the exposed schemas and grant access; grant SELECT only to roles that should read the remote data, and add a policy or a view when users should see only part of it.',
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- pipelines

const STATUS_TONE = /** @type {Record<string, string>} */ ({
  streaming: 'good',
  copying: 'accent',
  starting: '',
  paused: '',
  retrying: 'bad',
  failed: 'bad',
});

/** @param {number | null} n */
const lag = (n) =>
  n === null || n === undefined
    ? '–'
    : n < 1024
      ? `${n} B`
      : n < 1048576
        ? `${(n / 1024).toFixed(1)} KB`
        : `${(n / 1048576).toFixed(1)} MB`;
/** @param {any} p */
const where = (p) => {
  const d = p.destination;
  if (d.type === 'http') return d.url;
  if (d.type === 'analytics_bucket') return `Analytics bucket ${d.bucket} · ${d.namespace}`;
  if (d.type === 'bigquery') return `BigQuery ${d.project_id}.${d.dataset}`;
  return `${d.host}/${d.dbname}${d.schema ? ` (schema ${d.schema})` : ''}`;
};
/** @param {number | null} ms */
const delay = (ms) =>
  ms === null || ms === undefined
    ? '–'
    : ms < 1000
      ? `${ms} ms`
      : ms < 120_000
        ? `${(ms / 1000).toFixed(1)} s`
        : `${Math.round(ms / 60_000)} min`;
const DESTINATIONS = ['PostgreSQL database', 'HTTP endpoint', 'Analytics bucket (Iceberg)', 'BigQuery'];

/** The fields for a destination type, and how to turn them into the API's destination. */
async function destinationForm(/** @type {string} */ type) {
  if (type === 'Analytics bucket (Iceberg)') {
    const buckets = await api.get('/admin/v1/storage/analytics-buckets');
    if (!buckets.length) {
      toast('Create an analytics bucket first (Storage → Analytics buckets)');
      return null;
    }
    return {
      title: 'Destination analytics bucket',
      intro:
        'Each table becomes an Iceberg table of its changes (<schema>_<table>_changelog): every insert, update and delete as a row, with _bauta_op, _bauta_lsn, _bauta_seq and _bauta_committed_at. Read it with DuckDB, Spark, Trino or PyIceberg through the bucket’s catalog.',
      fields: [
        {
          name: 'bucket',
          label: 'Analytics bucket',
          type: 'select',
          options: buckets.map((/** @type {any} */ b) => b.name),
          value: buckets[0].name,
        },
        { name: 'namespace', label: 'Namespace (empty: the pipeline’s name)' },
        { name: 'flush_interval_s', label: 'Seconds between commits (fewer, larger files)', value: '10' },
        { name: 'snapshot_retention_hours', label: 'Keep snapshots for (hours, for time travel)', value: '24' },
      ],
      /** @param {any} v */
      body: (v) => ({ type: 'analytics_bucket', ...v }),
    };
  }
  if (type === 'BigQuery')
    return {
      title: 'Destination BigQuery dataset',
      intro:
        'Each table gets a changelog table (<schema>_<table>_changelog, partitioned by day and clustered by key) and a view of its current rows (<schema>_<table>). The service account needs BigQuery Data Editor on the dataset (and BigQuery User to create it).',
      fields: [
        {
          name: 'service_account',
          label: 'Service account key (JSON)',
          type: 'textarea',
          rows: 6,
          required: true,
          placeholder: '{"type": "service_account", ...}',
        },
        { name: 'project_id', label: 'Project (empty: the key’s project)' },
        { name: 'dataset', label: 'Dataset (created if missing; empty: the pipeline’s name)' },
        { name: 'location', label: 'Location for a new dataset', placeholder: 'US, EU, europe-west1…' },
        { name: 'flush_interval_s', label: 'Seconds between deliveries', value: '5' },
      ],
      /** @param {any} v */
      body: (v) => ({ type: 'bigquery', ...v }),
    };
  if (type === 'PostgreSQL database')
    return {
      title: 'Destination database',
      fields: [
        { name: 'host', label: 'Host', required: true },
        { name: 'port', label: 'Port', value: '5432' },
        { name: 'dbname', label: 'Database', value: 'postgres', required: true },
        { name: 'user', label: 'User', required: true },
        { name: 'password', label: 'Password', type: 'password' },
        {
          name: 'sslmode',
          label: 'SSL mode',
          type: 'select',
          options: ['require', 'verify-full', 'prefer', 'disable'],
        },
        { name: 'schema', label: 'Into schema (empty: the same schema names)' },
      ],
      /** @param {any} v */
      body: (v) => ({ type: 'postgres', ...v }),
    };
  return {
    title: 'Destination endpoint',
    fields: [
      { name: 'url', label: 'URL', placeholder: 'https://example.com/ingest', required: true },
      { name: 'headers', label: 'Extra headers (Name: value, one per line)', type: 'textarea' },
    ],
    /** @param {any} v */
    body: (v) => {
      /** @type {Record<string, string>} */
      const headers = {};
      for (const l of String(v.headers ?? '').split('\n')) {
        const i = l.indexOf(':');
        if (i > 0) headers[l.slice(0, i).trim()] = l.slice(i + 1).trim();
      }
      return { type: 'http', url: v.url, headers };
    },
  };
}

/** What each column of a table becomes in a warehouse. */
function mappingDialog(/** @type {any} */ t) {
  return dialog(`${t.schema}.${t.name} in the warehouse`, () =>
    h(
      'div',
      { class: 'stack' },
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Changelog'),
        h('dd', null, h('code', null, t.destination.changelog)),
        t.destination.current
          ? [h('dt', null, 'Current rows (view)'), h('dd', null, h('code', null, t.destination.current))]
          : null,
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
            ['Column', 'Type here', 'Column there', 'Type there'].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          t.destination.columns.map((/** @type {any} */ c) =>
            h(
              'tr',
              null,
              h('td', null, h('code', null, c.name)),
              h('td', { class: 'muted' }, c.source_type),
              h('td', null, h('code', null, c.destination_name)),
              h('td', null, c.destination_type),
            ),
          ),
        ),
      ),
      h(
        'p',
        { class: 'fine' },
        'Values a warehouse can’t hold (infinity, NaN in an exact number, dates outside its range) arrive as null. Types without an exact match arrive as text.',
      ),
    ),
  );
}
/** @param {string} status */
const statusBadge = (status) => h('span', { class: ['badge', STATUS_TONE[status] ?? ''] }, status);

async function newPipeline(/** @type {any} */ reqs) {
  const first = await formDialog(
    'New pipeline',
    [
      { name: 'name', label: 'Name', placeholder: 'to-warehouse', required: true },
      {
        name: 'publication',
        label: 'Tables (a publication)',
        type: 'select',
        options: reqs.publications.map((/** @type {any} */ p) => p.name),
        value: reqs.publications[0]?.name,
      },
      { name: 'type', label: 'Send to', type: 'select', options: DESTINATIONS },
    ],
    'Next',
    {
      validate: (/** @type {any} */ x) =>
        /^[a-z0-9][a-z0-9_-]{0,62}$/.test(x.name) ? undefined : 'Use lowercase letters, digits, - and _',
    },
  );
  if (!first) return;
  const form = await destinationForm(first.type);
  if (!form) return;
  const second = await formDialog(
    form.title,
    form.fields,
    'Create pipeline',
    form.intro ? { intro: form.intro } : undefined,
  );
  if (!second) return;
  try {
    const p = await api.post('/admin/v1/pipelines', {
      name: first.name,
      publication: first.publication,
      destination: form.body(second),
    });
    if (p.signing_secret)
      await dialog('Signing secret', () =>
        h(
          'div',
          { class: 'stack' },
          h(
            'p',
            null,
            'Each request carries x-bauta-signature: t=<time>,v1=<HMAC-SHA256 of "<time>.<body>"> made with this secret. It is shown only now.',
          ),
          h('pre', { class: 'code' }, p.signing_secret),
          h('button', { class: 'secondary', type: 'button', onclick: () => void copyText(p.signing_secret) }, 'Copy'),
        ),
      );
    toast(`Pipeline ${p.name} created`);
    go(`#/integrations/pipelines/${p.id}`);
  } catch (e) {
    reportError(e);
  }
}

/** Pipelines; `#/integrations/pipelines/new` opens the New pipeline dialog over the list. */
export async function pipelinesPage(/** @type {string[]} */ _params = [], openNew = false) {
  const [reqs, list] = await Promise.all([api.get('/admin/v1/pipelines/requirements'), api.get('/admin/v1/pipelines')]);
  const canCreate = reqs.ready && reqs.publications.length > 0 && api.can('sql:owner');
  if (openNew)
    setTimeout(() => (canCreate ? void newPipeline(reqs) : toast('A pipeline needs a publication first', 'error')));
  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/integrations' }, '← Integrations')),
    pageHeader(
      'Pipelines',
      h('button', { onclick: () => void newPipeline(reqs), disabled: !canCreate }, icon('plus'), 'New pipeline'),
      'Copy your tables to another database or an endpoint, and keep every change flowing',
    ),
    reqs.ready
      ? reqs.publications.length
        ? null
        : h(
            'div',
            { class: 'callout' },
            'A pipeline sends the tables of a publication. Create one under ',
            h('a', { href: '#/database/~publications' }, 'Database → Publications'),
            ' first.',
          )
      : h(
          'div',
          { class: 'callout bad' },
          h('strong', null, 'This database can’t run pipelines yet. '),
          reqs.problems.join(' '),
        ),
    list.length === 0
      ? empty('No pipelines yet.')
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
                ['Name', 'Tables', 'Destination', 'Status', 'Behind by', 'Changes sent', 'Last sent'].map((x) =>
                  h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              list.map((/** @type {any} */ p) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('a', { href: `#/integrations/pipelines/${p.id}` }, p.name)),
                  h('td', null, h('code', null, p.publication)),
                  h('td', { class: 'truncate' }, where(p)),
                  h('td', null, statusBadge(p.status)),
                  h('td', null, lag(p.lag_bytes)),
                  h('td', null, p.changes_delivered.toLocaleString()),
                  h('td', { class: 'muted' }, p.last_delivery_at ? new Date(p.last_delivery_at).toLocaleString() : '–'),
                ),
              ),
            ),
          ),
        ),
  );
}

/** @param {string[]} params */
export async function pipelinePage(params) {
  const id = params[0];
  const base = `/admin/v1/pipelines/${encodeURIComponent(id)}`;
  const body = h('div');
  const write = api.can('sql:owner');
  /** @param {string} path @param {object} [payload] @param {string} [done] */
  const act = async (path, payload, done) => {
    try {
      await api.post(`${base}/${path}`, payload ?? {});
      if (done) toast(done);
      await render();
    } catch (e) {
      reportError(e);
    }
  };
  const render = async () => {
    const p = await api.get(base);
    replace(
      body,
      pageHeader(
        p.name,
        [
          p.enabled
            ? h(
                'button',
                { class: 'secondary', onclick: () => void act('pause', {}, 'Paused'), disabled: !write },
                'Pause',
              )
            : h(
                'button',
                { onclick: () => void act('resume', {}, 'Resumed'), disabled: !write },
                icon('play'),
                'Resume',
              ),
          h(
            'button',
            {
              class: 'secondary',
              disabled: !write,
              onclick: async () => {
                const v = await formDialog(
                  'Resync from a fresh copy',
                  [
                    {
                      name: 'truncate',
                      label: 'Empty the destination’s copies first (removes rows deleted meanwhile)',
                      type: 'checkbox',
                    },
                  ],
                  'Resync',
                );
                if (v) await act('resync', { truncate: v.truncate }, 'Copying again');
              },
            },
            icon('refresh'),
            'Resync',
          ),
          h(
            'button',
            {
              class: 'danger-ghost',
              disabled: !write,
              onclick: async () => {
                if (!(await confirmDialog(`Delete the pipeline ${p.name}? The destination keeps what it received.`)))
                  return;
                try {
                  await api.del(base);
                  toast('Pipeline deleted');
                  go('#/integrations/pipelines');
                } catch (e) {
                  reportError(e);
                }
              },
            },
            icon('trash'),
            'Delete',
          ),
        ],
        `${p.publication} → ${where(p)}`,
      ),
      h(
        'section',
        { class: 'stats' },
        stat('Status', statusBadge(p.status)),
        stat('Behind the database by', lag(p.lag_bytes), p.lag_bytes > 64 * 1048576 ? 'warn' : ''),
        stat('Changes sent', p.changes_delivered.toLocaleString()),
        stat('Last sent', p.last_delivery_at ? new Date(p.last_delivery_at).toLocaleTimeString() : '–'),
      ),
      p.last_error ? h('div', { class: 'callout bad' }, h('strong', null, 'Retrying: '), p.last_error) : null,
      !p.enabled
        ? h(
            'p',
            { class: 'fine' },
            'While paused, changes wait in the replication slot and the database keeps the WAL they need: resume, or delete the pipeline, before that grows too large.',
          )
        : null,
      h(
        'section',
        { class: 'card' },
        h('h2', null, `Tables (${p.tables.length})`),
        p.tables.length === 0
          ? empty('The publication has no tables yet.')
          : h(
              'table',
              { class: 'grid' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  ['Table', 'State', 'Rows copied', 'Inserts', 'Updates', 'Deletes', 'Lag', 'Last change', ''].map(
                    (x) => h('th', null, x),
                  ),
                ),
              ),
              h(
                'tbody',
                null,
                p.tables.map((/** @type {any} */ t) =>
                  h(
                    'tr',
                    null,
                    h('td', null, h('code', null, `${t.schema}.${t.name}`)),
                    h(
                      'td',
                      null,
                      h(
                        'span',
                        { class: ['badge', t.state === 'ready' ? 'good' : t.state === 'error' ? 'bad' : 'accent'] },
                        t.state === 'ready' ? 'streaming' : t.state,
                      ),
                    ),
                    h('td', null, t.rows_copied.toLocaleString()),
                    h('td', null, t.inserts.toLocaleString()),
                    h('td', null, t.updates.toLocaleString()),
                    h(
                      'td',
                      null,
                      t.deletes.toLocaleString(),
                      t.truncates ? ` · ${t.truncates} truncate${t.truncates === 1 ? '' : 's'}` : '',
                    ),
                    h(
                      'td',
                      { title: 'From the source’s commit to delivery, for the newest change delivered' },
                      delay(t.lag_ms),
                    ),
                    h(
                      'td',
                      { class: 'muted nowrap' },
                      t.last_commit_at ? new Date(t.last_commit_at).toLocaleString() : '–',
                    ),
                    h(
                      'td',
                      { class: 'muted' },
                      t.error ?? '',
                      t.destination
                        ? h(
                            'button',
                            { class: 'ghost small', type: 'button', onclick: () => void mappingDialog(t) },
                            'Columns',
                          )
                        : null,
                    ),
                  ),
                ),
              ),
            ),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Destination'),
        h(
          'dl',
          { class: 'kv' },
          Object.entries(p.destination).flatMap(([k, v]) => [
            h('dt', null, k),
            h('dd', null, h('code', null, typeof v === 'object' ? JSON.stringify(v) : String(v))),
          ]),
          h('dt', null, 'Replication slot'),
          h('dd', null, h('code', null, p.slot_name), p.slot_active ? ' · in use' : ''),
        ),
        p.destination.type === 'analytics_bucket'
          ? h(
              'p',
              null,
              h(
                'a',
                { href: `#/storage/~analytics?bucket=${encodeURIComponent(p.destination.bucket)}` },
                'Open the analytics bucket →',
              ),
            )
          : null,
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Log'),
        p.log.length === 0
          ? empty('Nothing yet.')
          : h(
              'table',
              { class: 'grid compact' },
              h(
                'tbody',
                null,
                p.log.map((/** @type {any} */ l) =>
                  h(
                    'tr',
                    null,
                    h('td', { class: 'nowrap muted' }, new Date(l.at).toLocaleString()),
                    h(
                      'td',
                      null,
                      h(
                        'span',
                        { class: ['badge', l.level === 'error' ? 'bad' : l.level === 'warn' ? 'warn' : ''] },
                        l.level,
                      ),
                    ),
                    h('td', null, l.message),
                  ),
                ),
              ),
            ),
      ),
    );
  };
  await render();
  // Keep the numbers current while the page is open.
  const timer = window.setInterval(() => {
    if (!document.body.contains(body)) return window.clearInterval(timer);
    if (!document.querySelector('dialog[open]')) void render().catch(() => {});
  }, 3000);
  return h('div', null, h('p', null, h('a', { href: '#/integrations/pipelines' }, '← Pipelines')), body);
}
