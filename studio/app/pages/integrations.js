// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, replace, toast } from '../dom.js';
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
  ['data-api', 'Data API', 'REST access to your tables, with keys and generated docs', '#/api'],
  ['graphql', 'GraphQL', 'A GraphQL endpoint over the same tables and policies, with an explorer', '#/api/~graphql'],
  [
    'pipelines',
    'Pipelines',
    'Copy changes from your tables to another database, an endpoint or an analytics bucket',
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
  const kinds = w.kinds.filter((/** @type {any} */ k) => k.available);
  const unavailable = w.kinds.filter((/** @type {any} */ k) => !k.available);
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
      h('button', { onclick: pick, disabled: !api.can('sql:write') }, icon('plus'), 'New connection'),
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
    const v = await formDialog(
      'New foreign table',
      [
        { name: 'schema', label: 'Schema', value: name, required: true },
        { name: 'name', label: 'Table name', required: true },
        {
          name: 'columns',
          label: 'Columns (name and type, one per line)',
          type: 'textarea',
          value: 'id integer\nname text',
          required: true,
        },
        ...s.table_fields.map((/** @type {any} */ f) => ({
          name: `o:${f.name}`,
          label: f.label,
          value: f.default ?? '',
          required: f.required,
          hint: f.hint,
        })),
        ...(s.table_fields.length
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
    const options = v.o_text !== undefined ? parseOptions(v.o_text) : {};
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
    const v = await formDialog(
      'Import tables',
      [
        { name: 'remote_schema', label: 'Remote schema', value: 'public', required: true },
        { name: 'tables', label: 'Tables (comma-separated; empty imports all)' },
        { name: 'into_schema', label: 'Into schema', value: name, required: true },
      ],
      'Import',
    );
    if (!v) return;
    try {
      const tables = String(v.tables)
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const r = await api.post(`${base}/import`, {
        remote_schema: v.remote_schema,
        tables,
        into_schema: v.into_schema,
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
              h('button', { onclick: run, disabled: !api.can('sql:write') }, icon('download'), 'Import selected'),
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

  const write = api.can('sql:write');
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
    h('p', null, testResult),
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
