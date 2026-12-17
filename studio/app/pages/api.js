// @ts-check
/**
 * API (gap batch 7): API keys (publishable and secret, legacy JWT keys), API docs generated from
 * the database, a GraphQL explorer, and webhooks for project events.
 */
import { api } from '../api.js';
import {
  codeEditorKeys,
  confirmDialog,
  copyText,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  pageHeader,
  replace,
  toast,
  when,
} from '../dom.js';
import { refresh, reportError } from '../main.js';

/** @param {string} text */
const copy = (text) => void copyText(text);

/** @param {'keys' | 'docs' | 'graphql' | 'events'} active */
function apiTabs(active) {
  /** @type {[string, string, string, boolean][]} */
  const tabs = [
    ['keys', 'API keys', '#/api', true],
    ['docs', 'API docs', '#/api/~docs', true],
    ['graphql', 'GraphQL', '#/api/~graphql', api.can('data:read')],
    ['events', 'Event webhooks', '#/api/~events', api.can('webhooks:read')],
  ];
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'API' },
    tabs
      .filter(([, , , ok]) => ok)
      .map(([id, label, href]) =>
        h(
          'a',
          { href, class: ['tab', id === active && 'active'], 'aria-current': id === active ? 'page' : null },
          label,
        ),
      ),
  );
}

/** @param {string[]} params */
export async function apiPage(params = []) {
  if (params[0] === 'docs') return docsPage();
  if (params[0] === 'graphql') return graphqlPage();
  if (params[0] === 'events') return eventsPage();
  return keysPage();
}

/** @param {string} value */
const copyRow = (value) =>
  h(
    'div',
    { class: 'copy-row' },
    h('code', { class: 'key' }, value),
    h('button', { class: 'ghost', onclick: () => copy(value) }, 'Copy'),
  );

/** A secret shown once. @param {string} title @param {string} value @param {string} note */
function showOnce(title, value, note) {
  return dialog(title, (close) =>
    h(
      'div',
      { class: 'form' },
      h('p', { class: 'callout warn' }, note),
      copyRow(value),
      h('footer', null, h('button', { type: 'button', onclick: () => close(undefined) }, 'Done')),
    ),
  );
}

// ---------------------------------------------------------------------------- keys

async function keysPage() {
  const origin = location.origin;
  const canManage = api.can('access:manage');
  const [keys, legacy] = await Promise.all([
    api.get('/admin/v1/api-keys'),
    api.get('/admin/v1/keys').catch(() => ({ anon_key: null })),
  ]);
  /** @type {any[]} */
  const items = keys.items;
  const live = items.filter((k) => !k.revoked_at);
  const revoked = items.filter((k) => k.revoked_at);

  const create = async (/** @type {'publishable' | 'secret'} */ kind) => {
    const v = await formDialog(
      kind === 'secret' ? 'New secret key' : 'New publishable key',
      [
        {
          name: 'name',
          label: 'Name',
          required: true,
          placeholder: kind === 'secret' ? 'backend' : 'web',
          hint: 'Lowercase letters, digits, - and _',
        },
        { name: 'description', label: 'Description', placeholder: 'Where it is used' },
      ],
      'Create key',
      {
        validate: (x) =>
          /^[a-z0-9][a-z0-9_-]{0,63}$/.test(x.name) ? undefined : 'Use lowercase letters, digits, - and _',
      },
    );
    if (!v) return;
    try {
      const key = await api.post('/admin/v1/api-keys', { kind, ...v });
      if (key.secret)
        await showOnce(
          `Secret key “${key.name}”`,
          key.secret,
          'Copy it now: it is shown only once. Keep it on your servers; it can do anything and bypasses row level security.',
        );
      else toast(`Created ${key.name}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const revoke = async (/** @type {any} */ k) => {
    if (!(await confirmDialog(`Revoke the ${k.kind} key “${k.name}”? Apps using it stop working at once.`, 'Revoke')))
      return;
    try {
      await api.del(`/admin/v1/api-keys/${k.id}`);
      toast(`Revoked ${k.name}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  /** @param {'publishable' | 'secret'} kind */
  const table = (kind) => {
    const rows = live.filter((k) => k.kind === kind);
    if (!rows.length) return empty(kind === 'secret' ? 'No secret keys yet.' : 'No publishable keys.');
    return h(
      'div',
      { class: 'grid-wrap' },
      h(
        'table',
        { class: 'grid', 'aria-label': `${kind} keys` },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            ['Name', 'Key', 'Last used', 'Created', ''].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          rows.map((k) =>
            h(
              'tr',
              null,
              h(
                'td',
                null,
                h('strong', null, k.name),
                k.description ? h('div', { class: 'fine' }, k.description) : null,
              ),
              h(
                'td',
                null,
                k.value
                  ? h(
                      'span',
                      { class: 'copy-row' },
                      h('code', null, `${k.value.slice(0, 26)}…`),
                      h('button', { class: 'ghost small', onclick: () => copy(k.value) }, 'Copy'),
                    )
                  : h('code', null, `${k.prefix}…`),
              ),
              h('td', null, k.last_used_at ? when(k.last_used_at) : 'Never'),
              h('td', { title: k.created_by }, when(k.created_at)),
              h(
                'td',
                null,
                canManage ? h('button', { class: 'ghost small danger', onclick: () => revoke(k) }, 'Revoke') : null,
              ),
            ),
          ),
        ),
      ),
    );
  };

  const publishable = live.find((k) => k.kind === 'publishable')?.value ?? '<publishable key>';
  const snippet = `import { createClient } from '@bauta/client';

const bauta = createClient('${origin}', '${publishable}');
const { data, error } = await bauta.from('todos').select('*');`;

  /** @param {string} title @param {'publishable' | 'secret'} kind @param {string} label */
  const head = (title, kind, label) =>
    h(
      'div',
      { class: 'card-head' },
      h('h2', null, title),
      canManage ? h('button', { class: 'secondary', onclick: () => create(kind) }, icon('plus'), label) : null,
    );

  return h(
    'div',
    null,
    pageHeader('API', null, 'Connect your apps: the project URL, keys and documentation'),
    apiTabs('keys'),
    h('div', { class: 'card' }, h('h2', null, 'Project URL'), copyRow(origin)),
    h(
      'div',
      { class: 'card' },
      head('Publishable keys', 'publishable', 'New publishable key'),
      h(
        'p',
        { class: 'muted' },
        'Safe in browsers and apps: they act as the anon role, so row level security decides what they can do.',
      ),
      table('publishable'),
    ),
    h(
      'div',
      { class: 'card' },
      head('Secret keys', 'secret', 'New secret key'),
      h(
        'p',
        { class: 'muted' },
        'For your servers only: they act as service_role and bypass row level security. Bauta refuses them from browser pages on other sites. Give each server its own key, so one can be revoked without touching the others.',
      ),
      table('secret'),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Legacy JWT keys'),
      keys.legacy_enabled
        ? [
            h(
              'p',
              { class: 'muted' },
              'The anon and service_role JWTs still work. Once your apps use the keys above, turn them off in the API settings.',
            ),
            legacy.anon_key ? [h('h3', null, 'anon'), copyRow(legacy.anon_key)] : null,
            api.me?.kind === 'service_key'
              ? h('button', { class: 'secondary', onclick: () => api.key && copy(api.key) }, 'Copy service_role key')
              : null,
          ]
        : h(
            'p',
            { class: 'callout' },
            'Turned off: the anon and service_role JWTs are refused. Signed-in users’ tokens keep working.',
          ),
      api.can('security:read') ? h('p', null, h('a', { href: '#/settings/~api' }, 'API settings')) : null,
    ),
    revoked.length
      ? h(
          'details',
          { class: 'card' },
          h('summary', null, `Revoked keys (${revoked.length})`),
          h(
            'ul',
            { class: 'plain' },
            revoked.map((k) =>
              h(
                'li',
                null,
                h('code', null, `${k.prefix}…`),
                ` ${k.name}, revoked ${when(k.revoked_at)} by ${k.revoked_by}`,
              ),
            ),
          ),
        )
      : null,
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Client'),
      h('pre', null, snippet),
      h('button', { class: 'ghost', onclick: () => copy(snippet) }, 'Copy'),
    ),
  );
}

// ---------------------------------------------------------------------------- docs

/** @param {string} title @param {string} code @param {string} [note] */
const example = (title, code, note = '') =>
  h(
    'section',
    { class: 'doc-example' },
    h('h3', null, title),
    note ? h('p', { class: 'muted' }, note) : null,
    h('pre', null, code),
    h('button', { class: 'ghost small', onclick: () => copy(code) }, 'Copy'),
  );

/** @param {string} type */
const sampleValue = (type) =>
  /int|numeric|real|double/.test(type) ? 0 : type === 'boolean' ? false : /json/.test(type) ? {} : 'value';

async function docsPage() {
  const origin = location.origin;
  const [schema, keys] = await Promise.all([
    api.get('/admin/v1/schema'),
    api.get('/admin/v1/api-keys').catch(() => ({ items: [] })),
  ]);
  const key =
    keys.items.find((/** @type {any} */ k) => k.kind === 'publishable' && !k.revoked_at)?.value ?? '<publishable key>';
  /** @type {any[]} */
  const tables = schema.tables;
  /** @type {any[]} */
  const fns = schema.functions;
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const lang = params.get('lang') === 'curl' ? 'curl' : 'js';
  const selected = params.get('t') ?? 'intro';
  const link = (/** @type {string} */ t, /** @type {string} */ l = lang) =>
    `#/api/~docs?t=${encodeURIComponent(t)}&lang=${l}`;

  /** @param {any} t */
  const tableDoc = (t) => {
    /** @type {any[]} */
    const cols = t.columns;
    const pk = t.primary_key?.[0] ?? cols[0]?.name ?? 'id';
    const first = cols.find((c) => !t.primary_key?.includes(c.name))?.name ?? pk;
    const body = Object.fromEntries(
      cols
        .filter((c) => !c.default && !c.generated && !c.identity)
        .slice(0, 4)
        .map((c) => [c.name, sampleValue(c.type)]),
    );
    const js = (/** @type {string} */ s) => `const { data, error } = await bauta\n  .from('${t.name}')\n  ${s}`;
    const curl = (/** @type {string} */ m, /** @type {string} */ q, /** @type {string} */ b = '') =>
      `curl -X ${m} '${origin}/rest/v1/${t.name}${q}' \\\n  -H "apikey: ${key}"` +
      (b ? ` \\\n  -H "Content-Type: application/json" \\\n  -d '${b}'` : '');
    const view = t.kind === 'view';
    return h(
      'div',
      null,
      h('h2', null, t.name, ' ', h('span', { class: 'badge' }, t.kind)),
      t.comment ? h('p', null, t.comment) : null,
      t.rls_enabled || view
        ? null
        : h(
            'p',
            { class: 'callout warn' },
            'Row level security is off: anyone with the publishable key can read and change every row.',
          ),
      h(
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
              ['Column', 'Type', 'Required', 'Default', 'Description'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            cols.map((c) =>
              h(
                'tr',
                null,
                h('td', null, h('code', null, c.name)),
                h('td', null, c.type),
                h('td', null, c.nullable || c.default || c.identity || c.generated ? '' : 'yes'),
                h('td', null, c.default ? h('code', null, c.default) : ''),
                h('td', null, c.comment ?? ''),
              ),
            ),
          ),
        ),
      ),
      lang === 'js'
        ? [
            example('Read rows', js(`.select('*')\n  .limit(10)`)),
            example(
              'Filter',
              js(
                `.select('${cols
                  .slice(0, 3)
                  .map((c) => c.name)
                  .join(', ')}')\n  .eq('${first}', 'value')`,
              ),
            ),
            view ? null : example('Insert', js(`.insert(${JSON.stringify(body)})\n  .select()`)),
            view ? null : example('Update', js(`.update({ ${first}: 'new value' })\n  .eq('${pk}', 1)`)),
            view ? null : example('Delete', js(`.delete()\n  .eq('${pk}', 1)`)),
            t.realtime
              ? example(
                  'Listen to changes',
                  `bauta\n  .channel('${t.name}-changes')\n  .on('postgres_changes', { event: '*', schema: 'public', table: '${t.name}' }, (payload) =>\n    console.log(payload),\n  )\n  .subscribe();`,
                )
              : null,
          ]
        : [
            example('Read rows', curl('GET', '?select=*&limit=10')),
            example('Filter', curl('GET', `?${first}=eq.value`)),
            view ? null : example('Insert', curl('POST', '', JSON.stringify(body))),
            view ? null : example('Update', curl('PATCH', `?${pk}=eq.1`, JSON.stringify({ [first]: 'new value' }))),
            view ? null : example('Delete', curl('DELETE', `?${pk}=eq.1`)),
          ],
    );
  };

  /** @param {any} f */
  const fnDoc = (f) => {
    /** @type {any[]} */
    const args = f.args ?? [];
    const sample = JSON.stringify(Object.fromEntries(args.map((a) => [a.name, sampleValue(a.type)])));
    return h(
      'div',
      null,
      h('h2', null, f.name, ' ', h('span', { class: 'badge' }, 'function')),
      h(
        'p',
        { class: 'muted' },
        'Arguments: ',
        args.length ? args.map((a) => `${a.name} ${a.type}`).join(', ') : 'none',
      ),
      lang === 'js'
        ? example('Call', `const { data, error } = await bauta.rpc('${f.name}', ${sample});`)
        : example(
            'Call',
            `curl -X POST '${origin}/rest/v1/rpc/${f.name}' \\\n  -H "apikey: ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '${sample}'`,
          ),
    );
  };

  const [kind, name] = selected.split(/:(.*)/s);
  const doc =
    kind === 'table' ? tables.find((t) => t.name === name) : kind === 'rpc' ? fns.find((f) => f.name === name) : null;
  const intro = h(
    'div',
    null,
    h('h2', null, 'Introduction'),
    h(
      'p',
      null,
      'Every table, view and function in the public schema is an API endpoint. These pages are generated from your database and change with it.',
    ),
    example(
      'Install and connect',
      `npm install @bauta/client\n\nimport { createClient } from '@bauta/client';\nconst bauta = createClient('${origin}', '${key}');`,
    ),
    h(
      'p',
      null,
      'Send the publishable key as the apikey header; signed-in users add their access token as a Bearer token. Errors come back as JSON with code, message and request_id.',
    ),
  );
  /** @param {string} t @param {string} label */
  const navLink = (t, label) => h('a', { href: link(t), class: selected === t ? 'active' : '' }, label);

  return h(
    'div',
    null,
    pageHeader(
      'API',
      h(
        'div',
        { class: 'toolbar' },
        h('a', { class: ['button', lang === 'js' ? 'secondary' : 'ghost'], href: link(selected, 'js') }, 'JavaScript'),
        h('a', { class: ['button', lang === 'curl' ? 'secondary' : 'ghost'], href: link(selected, 'curl') }, 'curl'),
        h(
          'a',
          { class: 'button ghost', href: '/openapi.json', target: '_blank', rel: 'noopener noreferrer' },
          'OpenAPI document',
        ),
      ),
      'Documentation generated from your schema',
    ),
    apiTabs('docs'),
    h(
      'div',
      { class: 'docs-layout' },
      h(
        'nav',
        { class: 'docs-nav', 'aria-label': 'API resources' },
        navLink('intro', 'Introduction'),
        h('h4', null, 'Tables and views'),
        tables.length ? tables.map((t) => navLink(`table:${t.name}`, t.name)) : h('p', { class: 'fine' }, 'None yet'),
        h('h4', null, 'Functions'),
        fns.length ? fns.map((f) => navLink(`rpc:${f.name}`, f.name)) : h('p', { class: 'fine' }, 'None'),
      ),
      h('div', { class: 'card docs-body' }, doc ? (kind === 'table' ? tableDoc(doc) : fnDoc(doc)) : intro),
    ),
  );
}

// ---------------------------------------------------------------------------- GraphQL

const TYPE_REF = 'kind name ofType { kind name ofType { kind name ofType { kind name } } }';
const INTROSPECT = `query { __schema { queryType { name } mutationType { name } types { kind name description fields { name description args { name type { ${TYPE_REF} } } type { ${TYPE_REF} } } } } }`;
const GQL_KEY = 'bauta.studio.graphql';

/** @param {any} t @returns {string} */
const typeName = (t) =>
  !t ? '' : t.kind === 'NON_NULL' ? `${typeName(t.ofType)}!` : t.kind === 'LIST' ? `[${typeName(t.ofType)}]` : t.name;
/** @param {any} t @returns {string} */
const baseName = (t) => (!t ? '' : (t.name ?? baseName(t.ofType)));

async function graphqlPage() {
  let saved = { query: '', variables: '' };
  try {
    saved = JSON.parse(sessionStorage.getItem(GQL_KEY) ?? 'null') ?? saved;
  } catch {
    /* none */
  }
  const firstTable = (await api.get('/admin/v1/schema').catch(() => ({ tables: [] }))).tables[0]?.name;
  const starter = firstTable
    ? `query {\n  ${firstTable}Collection(first: 10) {\n    edges {\n      node {\n        __typename\n      }\n    }\n  }\n}`
    : '{\n  __typename\n}';
  const query = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { class: 'code', rows: 14, spellcheck: false, 'aria-label': 'GraphQL query' }, saved.query || starter)
  );
  const variables = /** @type {HTMLTextAreaElement} */ (
    h(
      'textarea',
      { class: 'code', rows: 4, spellcheck: false, 'aria-label': 'Variables (JSON)', placeholder: '{ }' },
      saved.variables,
    )
  );
  codeEditorKeys(query);
  codeEditorKeys(variables);
  const result = h('pre', { class: 'gql-result', 'aria-live': 'polite' }, 'Run a query to see the result.');
  const status = h('span', { class: 'fine' });
  const explorer = h('div', { class: 'gql-explorer' }, h('p', { class: 'fine' }, 'Loading the schema…'));

  const run = async () => {
    let vars;
    try {
      vars = variables.value.trim() ? JSON.parse(variables.value) : undefined;
    } catch {
      replace(result, 'Variables must be JSON.');
      return;
    }
    try {
      sessionStorage.setItem(GQL_KEY, JSON.stringify({ query: query.value, variables: variables.value }));
    } catch {
      /* private mode */
    }
    const started = performance.now();
    replace(status, 'Running…');
    try {
      /** @type {Response} */
      const res = await api.request('POST', '/graphql/v1', {
        body: { query: query.value, variables: vars },
        as: 'response',
      });
      const text = await res.text();
      let out = text;
      try {
        out = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* not JSON */
      }
      replace(result, out);
      replace(
        status,
        `HTTP ${res.status} · ${Math.round(performance.now() - started)} ms${api.acting() ? ' · as the user you are acting as' : ''}`,
      );
    } catch (e) {
      replace(result, /** @type {Error} */ (e).message);
      replace(status, '');
    }
  };
  query.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void run();
    }
  });

  // The schema explorer: the root types first, then any type by following a field.
  void (async () => {
    try {
      const r = await api.request('POST', '/graphql/v1', { body: { query: INTROSPECT } });
      if (r.errors?.length) throw new Error(r.errors[0].message);
      /** @type {Map<string, any>} */
      const types = new Map(
        r.data.__schema.types
          .filter((/** @type {any} */ t) => !t.name.startsWith('__'))
          .map((/** @type {any} */ t) => [t.name, t]),
      );
      /** @type {string[]} */
      const roots = [r.data.__schema.queryType?.name, r.data.__schema.mutationType?.name].filter(Boolean);
      /** @param {string} name */
      const show = (name) => {
        const t = types.get(name);
        if (!t) return;
        replace(
          explorer,
          h(
            'div',
            { class: 'toolbar' },
            roots.map((n) =>
              h('button', { class: n === name ? 'secondary small' : 'ghost small', onclick: () => show(n) }, n),
            ),
          ),
          h('h3', null, t.name, ' ', h('span', { class: 'badge' }, t.kind)),
          t.description ? h('p', { class: 'muted' }, t.description) : null,
          t.fields
            ? h(
                'ul',
                { class: 'plain gql-fields' },
                t.fields.map((/** @type {any} */ f) =>
                  h(
                    'li',
                    null,
                    h('code', null, f.name),
                    f.args?.length
                      ? h(
                          'span',
                          { class: 'fine' },
                          `(${f.args.map((/** @type {any} */ a) => `${a.name}: ${typeName(a.type)}`).join(', ')})`,
                        )
                      : null,
                    ': ',
                    types.get(baseName(f.type))?.fields
                      ? h(
                          'a',
                          {
                            href: '#',
                            onclick: (/** @type {Event} */ e) => {
                              e.preventDefault();
                              show(baseName(f.type));
                            },
                          },
                          typeName(f.type),
                        )
                      : h('span', null, typeName(f.type)),
                    f.description ? h('div', { class: 'fine' }, f.description) : null,
                  ),
                ),
              )
            : h('p', { class: 'fine' }, 'A scalar or enum.'),
        );
      };
      show(roots[0]);
    } catch (e) {
      replace(
        explorer,
        h('p', { class: 'fine' }, `The schema explorer needs introspection: ${/** @type {Error} */ (e).message}`),
      );
    }
  })();

  return h(
    'div',
    null,
    pageHeader('API', null, 'Try GraphQL queries against your data'),
    apiTabs('graphql'),
    h(
      'div',
      { class: 'gql-layout' },
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', null, 'Query'), h('button', { onclick: run }, icon('play'), 'Run')),
        query,
        h('details', null, h('summary', null, 'Variables'), variables),
        h(
          'p',
          { class: 'fine' },
          'Ctrl+Enter runs the query. Queries use your Studio credential, or the user you are acting as.',
        ),
      ),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', null, 'Result'), status), result),
      h('div', { class: 'card' }, h('h2', null, 'Schema'), explorer),
    ),
  );
}

// ---------------------------------------------------------------------------- event webhooks

async function eventsPage() {
  const [hooks, facets] = await Promise.all([
    api.get('/admin/v1/project-webhooks'),
    api.can('audit:read') ? api.get('/sentinel/v1/audit-log/facets').catch(() => ({ actions: [] })) : { actions: [] },
  ]);
  const canWrite = api.can('webhooks:write');
  /** @type {any[]} */
  const items = hooks.items;
  /** @type {string[]} */
  const known = facets.actions.map((/** @type {any} */ a) => a.action);

  const edit = async (/** @type {any} */ hook) => {
    const v = await formDialog(
      hook ? `Edit ${hook.name}` : 'New event webhook',
      [
        { name: 'name', label: 'Name', required: true, value: hook?.name },
        {
          name: 'url',
          label: 'Endpoint URL',
          required: true,
          type: 'url',
          value: hook?.url,
          placeholder: 'https://example.com/bauta-events',
        },
        {
          name: 'events',
          label: 'Events',
          required: true,
          value: hook?.events.join(', ') ?? '*',
          hint: `Comma-separated: an event name, a group such as member.* or api_key.*, or * for every event.${known.length ? ` Seen so far: ${known.slice(0, 12).join(', ')}${known.length > 12 ? '…' : ''}` : ''}`,
        },
        { name: 'enabled', label: 'Enabled', type: 'checkbox', value: hook ? hook.enabled : true },
      ],
      hook ? 'Save' : 'Create webhook',
    );
    if (!v) return;
    const body = {
      ...v,
      events: String(v.events)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    };
    try {
      if (hook) {
        await api.patch(`/admin/v1/project-webhooks/${hook.id}`, body);
        toast('Saved');
      } else {
        const created = await api.post('/admin/v1/project-webhooks', body);
        await showOnce(
          'Signing secret',
          created.secret,
          'Copy it now: it is shown only once. Your endpoint checks the webhook-signature header with it.',
        );
      }
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const test = async (/** @type {any} */ hook) => {
    try {
      const r = await api.post(`/admin/v1/project-webhooks/${hook.id}/test`);
      toast(r.ok ? `Delivered: HTTP ${r.status} in ${r.duration_ms} ms` : `Failed: ${r.error}`, r.ok ? 'ok' : 'error');
    } catch (e) {
      reportError(e);
    }
  };

  const redeliver = async (/** @type {any} */ hook, /** @type {any} */ d) => {
    try {
      await api.post(`/admin/v1/project-webhooks/${hook.id}/deliveries/${d.id}/redeliver`);
      toast('Queued again');
    } catch (e) {
      reportError(e);
    }
  };

  const deliveries = async (/** @type {any} */ hook) => {
    try {
      const r = await api.get(`/admin/v1/project-webhooks/${hook.id}/deliveries`, { limit: 50 });
      await dialog(`Deliveries: ${hook.name}`, (close) =>
        h(
          'div',
          { class: 'form' },
          r.items.length
            ? h(
                'table',
                { class: 'grid compact' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    ['When', 'Event', 'Status', 'Attempts', 'Result', ''].map((x) => h('th', null, x)),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  r.items.map((/** @type {any} */ d) =>
                    h(
                      'tr',
                      null,
                      h('td', null, when(d.created_at)),
                      h('td', null, h('code', null, d.event)),
                      h(
                        'td',
                        null,
                        h(
                          'span',
                          { class: ['badge', d.status === 'delivered' ? 'good' : d.status === 'failed' ? 'bad' : ''] },
                          d.status,
                        ),
                      ),
                      h('td', null, String(d.attempts)),
                      h('td', { class: 'fine' }, d.last_error ?? (d.last_status ? `HTTP ${d.last_status}` : '')),
                      h(
                        'td',
                        null,
                        canWrite && d.status !== 'pending'
                          ? h('button', { class: 'ghost small', onclick: () => redeliver(hook, d) }, 'Redeliver')
                          : null,
                      ),
                    ),
                  ),
                ),
              )
            : empty('No deliveries yet.'),
          h('footer', null, h('button', { type: 'button', onclick: () => close(undefined) }, 'Close')),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };

  const rotate = async (/** @type {any} */ hook) => {
    if (
      !(await confirmDialog(
        `Replace the signing secret of ${hook.name}? The old one stops working at once.`,
        'Replace',
      ))
    )
      return;
    try {
      const r = await api.post(`/admin/v1/project-webhooks/${hook.id}/rotate-secret`);
      await showOnce('New signing secret', r.secret, 'Copy it now and update your endpoint: it is shown only once.');
    } catch (e) {
      reportError(e);
    }
  };

  const remove = async (/** @type {any} */ hook) => {
    if (!(await confirmDialog(`Delete the webhook ${hook.name} and its delivery log?`))) return;
    try {
      await api.del(`/admin/v1/project-webhooks/${hook.id}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    pageHeader(
      'API',
      canWrite ? h('button', { onclick: () => edit(null) }, icon('plus'), 'New event webhook') : null,
      'Get told about changes to the project',
    ),
    apiTabs('events'),
    h(
      'p',
      { class: 'muted' },
      'Every action in the audit log is also an event: a member invited, a key revoked, a backup restored, a setting changed. Deliveries are signed (Standard Webhooks headers), retried with backoff for about an hour, and never sent to private addresses. For changes to your data, use database webhooks.',
    ),
    items.length === 0
      ? empty('No event webhooks yet.')
      : h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'aria-label': 'Event webhooks' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Name', 'Endpoint', 'Events', 'Last 7 days', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              items.map((w) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('strong', null, w.name), w.enabled ? null : h('span', { class: 'badge' }, 'off')),
                  h('td', null, h('code', null, w.url)),
                  h(
                    'td',
                    null,
                    w.events.map((/** @type {string} */ e) => h('code', { class: 'tag' }, e)),
                  ),
                  h(
                    'td',
                    { class: 'fine' },
                    `${w.last_7_days?.delivered ?? 0} delivered · ${w.last_7_days?.failed ?? 0} failed · ${w.last_7_days?.pending ?? 0} pending`,
                  ),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h('button', { class: 'ghost small', onclick: () => deliveries(w) }, 'Deliveries'),
                    canWrite
                      ? [
                          h('button', { class: 'ghost small', onclick: () => test(w) }, 'Send test'),
                          h('button', { class: 'ghost small', onclick: () => edit(w) }, 'Edit'),
                          h('button', { class: 'ghost small', onclick: () => rotate(w) }, 'New secret'),
                          h('button', { class: 'ghost small danger', onclick: () => remove(w) }, 'Delete'),
                        ]
                      : null,
                  ),
                ),
              ),
            ),
          ),
        ),
    h(
      'details',
      { class: 'card' },
      h('summary', null, 'Checking a delivery’s signature'),
      h(
        'pre',
        null,
        `// Node.js: the signature is base64 HMAC-SHA256 of "<webhook-id>.<webhook-timestamp>.<body>"
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, headers, body) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signed = \`\${headers['webhook-id']}.\${headers['webhook-timestamp']}.\${body}\`;
  const expected = 'v1,' + createHmac('sha256', key).update(signed).digest('base64');
  return headers['webhook-signature']
    .split(' ')
    .some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}`,
      ),
    ),
  );
}
