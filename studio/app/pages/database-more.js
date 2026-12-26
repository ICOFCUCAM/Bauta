// @ts-check
/**
 * Database depth (gap batch 4): every RLS policy in one place with templates and a tester, event
 * triggers, database settings, query performance, SQL cron jobs, replication and large objects.
 * Schema changes go through the same review flow as the rest of the Database page.
 */
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, openIfLinked, qi, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { badge, change, code, grid, lit, query, sqlName, tabLink, tlsCard } from './database.js';
import { removeEnumValueSql } from './enum-sql.js';
import { editRoleSql } from './role-sql.js';

const API_ROLES = ['anon', 'authenticated', 'service_role'];
/** A role in TO ...: PUBLIC is a keyword, not a role name. @param {string} r */
const roleSql = (r) => (r.toLowerCase() === 'public' ? 'PUBLIC' : qi(r));
const splitList = (/** @type {unknown} */ v) =>
  String(v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/** Run an action; report errors; re-render on success. @param {() => Promise<unknown>} fn @param {string} [ok] */
async function act(fn, ok) {
  try {
    await fn();
    if (ok) toast(ok);
    await refresh();
  } catch (e) {
    reportError(e);
  }
}

// ---------------------------------------------------------------------------- policies

/**
 * Policy templates. `user` is the column holding the owner's user id.
 * @type {{ id: string; label: string; command: string; roles: string; using?: string; check?: string; restrictive?: boolean }[]}
 */
const POLICY_TEMPLATES = [
  { id: 'blank', label: 'Blank policy', command: 'SELECT', roles: 'authenticated', using: 'true' },
  { id: 'read-all', label: 'Anyone can read', command: 'SELECT', roles: 'anon, authenticated', using: 'true' },
  { id: 'read-signed-in', label: 'Signed-in users can read', command: 'SELECT', roles: 'authenticated', using: 'true' },
  {
    id: 'read-own',
    label: 'Users read their own rows',
    command: 'SELECT',
    roles: 'authenticated',
    using: '(select auth.uid()) = {user}',
  },
  {
    id: 'insert-own',
    label: 'Users insert rows as themselves',
    command: 'INSERT',
    roles: 'authenticated',
    check: '(select auth.uid()) = {user}',
  },
  {
    id: 'update-own',
    label: 'Users update their own rows',
    command: 'UPDATE',
    roles: 'authenticated',
    using: '(select auth.uid()) = {user}',
    check: '(select auth.uid()) = {user}',
  },
  {
    id: 'delete-own',
    label: 'Users delete their own rows',
    command: 'DELETE',
    roles: 'authenticated',
    using: '(select auth.uid()) = {user}',
  },
  {
    id: 'team',
    label: 'Members of a team (team_id claim)',
    command: 'SELECT',
    roles: 'authenticated',
    using: "team_id = ((select auth.jwt()) ->> 'team_id')::uuid",
  },
  {
    id: 'mfa',
    label: 'Require MFA (restrictive)',
    command: 'ALL',
    roles: 'authenticated',
    using: "((select auth.jwt()) ->> 'aal') = 'aal2'",
    restrictive: true,
  },
  {
    id: 'not-anonymous',
    label: 'Not anonymous users (restrictive)',
    command: 'ALL',
    roles: 'authenticated',
    using: "((select auth.jwt()) ->> 'is_anonymous')::boolean IS NOT TRUE",
    restrictive: true,
  },
];

/** CREATE POLICY from form values. @param {string} table "schema.table" @param {any} v */
export function policySql(table, v) {
  const [s, t] = table.split('.');
  const cmd = String(v.command).toUpperCase();
  const roles = splitList(v.roles);
  const using = String(v.using ?? '').trim();
  const check = String(v.check ?? '').trim();
  return [
    `CREATE POLICY ${qi(v.name)} ON ${sqlName(s, t)}`,
    `AS ${v.restrictive ? 'RESTRICTIVE' : 'PERMISSIVE'} FOR ${cmd}`,
    `TO ${roles.length ? roles.map(roleSql).join(', ') : 'PUBLIC'}`,
    using && cmd !== 'INSERT' ? `USING (${using})` : null,
    check && !['SELECT', 'DELETE'].includes(cmd) ? `WITH CHECK (${check})` : null,
  ]
    .filter(Boolean)
    .join('\n')
    .concat(';');
}

/** @param {string} table @param {any} [p] an existing policy to edit */
export async function policyForm(table, p) {
  const v = await formDialog(
    p && !p.isNew ? `Edit ${p.name}` : `New policy on ${table}`,
    [
      { name: 'name', label: 'Name', required: true, value: p?.name },
      {
        name: 'command',
        label: 'For',
        type: 'select',
        options: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'ALL'],
        value: p?.command ?? 'SELECT',
      },
      {
        name: 'roles',
        label: 'Roles',
        value: p?.roles?.join(', ') ?? 'authenticated',
        hint: 'Comma separated; public is everyone',
      },
      {
        name: 'using',
        label: 'USING (which rows it can see or change)',
        type: 'textarea',
        value: p?.using ?? '',
        hint: 'Not used for INSERT',
      },
      {
        name: 'check',
        label: 'WITH CHECK (which new rows are allowed)',
        type: 'textarea',
        value: p?.with_check ?? '',
        hint: 'Not used for SELECT or DELETE',
      },
      {
        name: 'restrictive',
        label: 'Restrictive (must pass in addition to a permissive policy)',
        type: 'checkbox',
        value: p ? !p.permissive : false,
      },
    ],
    'Review SQL',
  );
  if (!v) return;
  const [s, t] = table.split('.');
  if (!p || p.isNew) return change(`New policy on ${table}`, policySql(table, v));
  const sameShape = v.command === p.command && Boolean(v.restrictive) === !p.permissive;
  if (!sameShape) {
    // The command and permissive/restrictive can't be altered: replace the policy in one go.
    return change(`Replace ${p.name}`, `DROP POLICY ${qi(p.name)} ON ${sqlName(s, t)};\n${policySql(table, v)}`);
  }
  const cmd = String(v.command);
  const roles = splitList(v.roles);
  const parts = [
    `ALTER POLICY ${qi(p.name)} ON ${sqlName(s, t)}`,
    `TO ${roles.length ? roles.map(roleSql).join(', ') : 'PUBLIC'}`,
    String(v.using).trim() && cmd !== 'INSERT' ? `USING (${String(v.using).trim()})` : null,
    String(v.check).trim() && !['SELECT', 'DELETE'].includes(cmd) ? `WITH CHECK (${String(v.check).trim()})` : null,
  ];
  const sql = [parts.filter(Boolean).join('\n') + ';'];
  if (v.name !== p.name) sql.push(`ALTER POLICY ${qi(p.name)} ON ${sqlName(s, t)} RENAME TO ${qi(v.name)};`);
  return change(`Edit ${p.name}`, sql.join('\n'));
}

/** Pick a template, then fill in the policy. @param {string[]} tables @param {string} [table] */
async function newPolicy(tables, table) {
  const first = await formDialog(
    'New policy',
    [
      { name: 'table', label: 'Table', type: 'select', options: tables, value: table },
      { name: 'template', label: 'Start from', type: 'select', options: POLICY_TEMPLATES.map((t) => t.label) },
      {
        name: 'user',
        label: 'Column with the owner’s user id',
        value: 'user_id',
        hint: 'For the "own rows" templates',
      },
    ],
    'Next',
  );
  if (!first) return;
  const tpl = POLICY_TEMPLATES.find((t) => t.label === first.template) ?? POLICY_TEMPLATES[0];
  const fill = (/** @type {string | undefined} */ x) => (x ?? '').replaceAll('{user}', qi(first.user || 'user_id'));
  const name =
    tpl.id === 'blank'
      ? ''
      : tpl.label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_|_$/g, '');
  await policyForm(first.table, {
    name,
    command: tpl.command,
    roles: splitList(tpl.roles),
    using: fill(tpl.using),
    with_check: fill(tpl.check),
    permissive: !tpl.restrictive,
    isNew: true,
  }).then(() => {});
}

/** Run a statement as a role, rolled back, and show what it could see or do. @param {string} table */
async function testAs(table) {
  const v = await formDialog(
    `Test policies on ${table}`,
    [
      { name: 'role', label: 'Role', type: 'select', options: API_ROLES, value: 'authenticated' },
      {
        name: 'user_id',
        label: 'As user (id)',
        placeholder: '00000000-0000-0000-0000-000000000000',
        hint: 'auth.uid() in policies; empty for none',
      },
      {
        name: 'sql',
        label: 'Statement',
        type: 'textarea',
        value: `SELECT * FROM ${table.split('.').map(qi).join('.')} LIMIT 100`,
      },
    ],
    'Run as this role',
  );
  if (!v) return;
  try {
    const r = await api.post('/admin/v1/database/policies/test', {
      setup: '',
      cases: [{ name: 'test', role: v.role, user_id: v.user_id || undefined, sql: v.sql }],
    });
    const c = r.cases[0];
    await dialog('Result', (close) =>
      h(
        'div',
        null,
        c.ok
          ? h('p', { class: 'callout good' }, `Allowed: ${c.rows} row${c.rows === 1 ? '' : 's'} as ${v.role}.`)
          : h('p', { class: 'callout bad' }, `Refused: ${c.error ?? 'error'}`),
        h('p', { class: 'fine' }, 'The statement ran in a transaction that was rolled back.'),
        h('footer', null, h('button', { type: 'button', onclick: () => close() }, 'Close')),
      ),
    );
  } catch (e) {
    reportError(e);
  }
}

export async function policiesTab() {
  const qs = query();
  const schema = qs.get('schema') ?? '';
  const search = qs.get('q') ?? '';
  const r = await api.get('/admin/v1/database/policies', { ...(schema && { schema }), ...(search && { q: search }) });
  const all = schema || search ? await api.get('/admin/v1/database/policies') : r;
  const schemas = [...new Set(all.tables.map((/** @type {any} */ t) => t.schema))];
  const tables = r.tables.map((/** @type {any} */ t) => `${t.schema}.${t.name}`);
  /** @type {Map<string, any[]>} */
  const byTable = new Map();
  for (const p of r.policies) {
    const k = `${p.schema}.${p.table}`;
    byTable.set(k, [...(byTable.get(k) ?? []), p]);
  }
  openIfLinked(() => newPolicy(tables, query().get('table') ?? undefined));
  const filter = h(
    'form',
    {
      class: 'toolbar',
      role: 'search',
      onsubmit: (/** @type {Event} */ e) => {
        e.preventDefault();
        const f = /** @type {HTMLFormElement} */ (e.target);
        const val = (/** @type {string} */ n) => /** @type {HTMLInputElement} */ (f.elements.namedItem(n))?.value ?? '';
        const next = /** @type {Record<string, string>} */ ({});
        if (val('schema')) next.schema = val('schema');
        if (val('q')) next.q = val('q');
        location.hash = tabLink('policies', next);
      },
    },
    h(
      'select',
      {
        name: 'schema',
        'aria-label': 'Schema',
        onchange: (/** @type {Event} */ e) => /** @type {HTMLSelectElement} */ (e.target).form?.requestSubmit(),
      },
      h('option', { value: '' }, 'All schemas'),
      schemas.map((s) => h('option', { value: s, selected: s === schema }, s)),
    ),
    h('input', {
      name: 'q',
      type: 'search',
      placeholder: 'Search tables, policies, expressions',
      value: search,
      'aria-label': 'Search policies',
    }),
    h('button', { type: 'submit', class: 'secondary' }, 'Search'),
    h('button', { type: 'button', onclick: () => newPolicy(tables) }, icon('plus'), ' New policy'),
  );
  const exposed = r.tables.filter(
    (/** @type {any} */ t) => !t.rls && !t.platform && (t.anon_select || t.authenticated_select),
  );
  return h(
    'div',
    null,
    filter,
    exposed.length
      ? h(
          'p',
          { class: 'callout bad' },
          `${exposed.length} table${exposed.length === 1 ? '' : 's'} readable through the API without row level security: `,
          exposed.map((/** @type {any} */ t) => `${t.schema}.${t.name}`).join(', '),
        )
      : null,
    r.tables.length
      ? r.tables.map((/** @type {any} */ t) => {
          const key = `${t.schema}.${t.name}`;
          const list = byTable.get(key) ?? [];
          return h(
            'section',
            { class: 'card policy-table', 'data-table': key },
            h(
              'header',
              { class: 'toolbar' },
              h('h3', null, key),
              t.rls
                ? badge('RLS on', 'good')
                : badge('RLS off', t.anon_select || t.authenticated_select ? 'bad' : 'warn'),
              t.force_rls ? badge('forced') : null,
              h('span', { class: 'spacer' }),
              h(
                'button',
                {
                  class: 'ghost small',
                  onclick: () =>
                    change(
                      `${t.rls ? 'Disable' : 'Enable'} RLS on ${key}`,
                      `ALTER TABLE ${sqlName(t.schema, t.name)} ${t.rls ? 'DISABLE' : 'ENABLE'} ROW LEVEL SECURITY;`,
                    ),
                },
                t.rls ? 'Disable RLS' : 'Enable RLS',
              ),
              t.rls
                ? h(
                    'button',
                    {
                      class: 'ghost small',
                      title: 'Forced row level security also applies to the table’s owner',
                      onclick: () =>
                        change(
                          `${t.force_rls ? 'Stop forcing' : 'Force'} RLS on ${key}`,
                          `ALTER TABLE ${sqlName(t.schema, t.name)} ${t.force_rls ? 'NO FORCE' : 'FORCE'} ROW LEVEL SECURITY;`,
                        ),
                    },
                    t.force_rls ? 'Unforce RLS' : 'Force RLS',
                  )
                : null,
              h('button', { class: 'ghost small', onclick: () => testAs(key) }, 'Test as a role'),
              h('button', { class: 'secondary small', onclick: () => newPolicy(tables, key) }, icon('plus'), ' Policy'),
            ),
            list.length
              ? grid(
                  ['Policy', 'For', 'Roles', 'USING', 'WITH CHECK', ''],
                  list.map((p) => [
                    h('span', null, p.name, p.permissive ? null : [' ', badge('restrictive')]),
                    p.command,
                    p.roles.join(', '),
                    p.using ? code(p.using) : '—',
                    p.with_check ? code(p.with_check) : '—',
                    h(
                      'div',
                      { class: 'row-actions' },
                      h('button', { class: 'ghost small', onclick: () => policyForm(key, p) }, 'Edit'),
                      h(
                        'button',
                        {
                          class: 'ghost small',
                          'aria-label': `Drop ${p.name}`,
                          onclick: () =>
                            change(`Drop ${p.name}`, `DROP POLICY ${qi(p.name)} ON ${sqlName(t.schema, t.name)};`),
                        },
                        icon('trash'),
                      ),
                    ),
                  ]),
                )
              : h(
                  'p',
                  { class: 'muted' },
                  t.rls
                    ? 'No policies: with RLS on, nobody but the service role can read or change rows.'
                    : 'No policies.',
                ),
          );
        })
      : empty('No tables match.'),
  );
}

// ---------------------------------------------------------------------------- event triggers

export async function eventTriggersTab() {
  const r = await api.get('/admin/v1/database/event-triggers');
  const create = async () => {
    const v = await formDialog(
      'New event trigger',
      [
        { name: 'name', label: 'Name', required: true },
        {
          name: 'event',
          label: 'Event',
          type: 'select',
          options: ['ddl_command_end', 'ddl_command_start', 'sql_drop', 'table_rewrite'],
        },
        {
          name: 'fn',
          label: 'Function',
          type: 'select',
          options: r.functions.map((/** @type {any} */ f) => `${f.schema}.${f.name}`),
        },
        {
          name: 'tags',
          label: 'Only for commands',
          placeholder: 'CREATE TABLE, ALTER TABLE',
          hint: 'Empty: every command',
        },
      ],
      'Review SQL',
    );
    if (!v) return;
    const [fs, fn] = String(v.fn).split('.');
    const tags = splitList(String(v.tags).toUpperCase());
    await change(
      'New event trigger',
      `CREATE EVENT TRIGGER ${qi(v.name)} ON ${v.event}${tags.length ? `\nWHEN TAG IN (${tags.map(lit).join(', ')})` : ''}\nEXECUTE FUNCTION ${sqlName(fs, fn)}();`,
    );
  };
  const newFunction = () =>
    change(
      'New event trigger function',
      `CREATE OR REPLACE FUNCTION public.log_ddl() RETURNS event_trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
    RAISE NOTICE '% %', r.command_tag, r.object_identity;
  END LOOP;
END $$;`,
    );
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { onclick: create, disabled: !r.functions.length }, icon('plus'), ' New event trigger'),
      h('button', { class: 'secondary', onclick: newFunction }, 'New trigger function'),
      h('small', { class: 'muted' }, 'Event triggers run on schema changes (DDL), for the whole database.'),
    ),
    r.can_create
      ? null
      : h(
          'p',
          { class: 'callout warn' },
          'Creating an event trigger needs a superuser; BautaBase’s database role is not one.',
        ),
    r.triggers.length
      ? grid(
          ['Event trigger', 'Event', 'Commands', 'Function', 'State', ''],
          r.triggers.map((/** @type {any} */ t) => [
            t.name,
            t.event,
            t.tags.length ? t.tags.join(', ') : 'all',
            code(t.function),
            t.state === 'disabled' ? badge('disabled') : badge(t.state, 'good'),
            h(
              'div',
              { class: 'row-actions' },
              h(
                'button',
                {
                  class: 'ghost small',
                  onclick: () =>
                    change(
                      `${t.state === 'disabled' ? 'Enable' : 'Disable'} ${t.name}`,
                      `ALTER EVENT TRIGGER ${qi(t.name)} ${t.state === 'disabled' ? 'ENABLE' : 'DISABLE'};`,
                    ),
                },
                t.state === 'disabled' ? 'Enable' : 'Disable',
              ),
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Drop ${t.name}`,
                  onclick: () => change(`Drop ${t.name}`, `DROP EVENT TRIGGER ${qi(t.name)};`),
                },
                icon('trash'),
              ),
            ),
          ]),
        )
      : empty('No event triggers.'),
  );
}

// ---------------------------------------------------------------------------- settings

/** @param {any} s the setting @param {string | null} role @param {string | null} current */
async function editSetting(s, role, current) {
  const v = await formDialog(
    `${s.name}${role ? ` for ${role}` : ''}`,
    [
      s.options
        ? { name: 'value', label: s.name, type: 'select', options: s.options, value: current ?? s.setting }
        : {
            name: 'value',
            label: `${s.name}${s.unit ? ` (a number is in ${s.unit}; units like 30s or 64MB work)` : ''}`,
            value: current ?? s.setting,
            required: true,
          },
    ],
    'Apply',
  );
  if (!v) return;
  await act(
    () => api.put('/admin/v1/database/settings', { name: s.name, value: v.value, role }),
    'Applies to new connections',
  );
}

export async function dbSettingsTab() {
  const r = await api.get('/admin/v1/database/settings');
  const setForRole = async () => {
    const v = await formDialog(
      'A setting for one role',
      [
        { name: 'role', label: 'Role', type: 'select', options: r.role_names, value: 'authenticated' },
        { name: 'name', label: 'Setting', type: 'select', options: r.settings.map((/** @type {any} */ s) => s.name) },
        { name: 'value', label: 'Value', required: true, placeholder: '8s' },
      ],
      'Apply',
    );
    if (v)
      await act(
        () => api.put('/admin/v1/database/settings', { name: v.name, value: v.value, role: v.role }),
        'Applies to new connections',
      );
  };
  const srv = r.server;
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'stats' },
      stat('PostgreSQL', String(srv.server_version ?? '—').split(' ')[0]),
      stat('Max connections', srv.max_connections ?? '—'),
      stat('BautaBase pool', `${r.pool.open} open / ${r.pool.max}`, r.pool.waiting ? 'warn' : undefined),
      stat('Shared buffers', srv.shared_buffers ?? '—'),
    ),
    r.tls ? tlsCard(r.tls) : null,
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Settings for ', code(r.database)),
      h(
        'p',
        { class: 'fine' },
        'Set with ALTER DATABASE; they apply to new connections. Per-role values (below) win over these.',
      ),
      grid(
        ['Setting', 'What it does', 'Now', 'Set here', ''],
        r.settings.map((/** @type {any} */ s) => [
          code(s.name),
          h('small', null, s.description),
          `${s.setting}${s.unit ? ` ${s.unit}` : ''}`,
          s.configured ?? h('span', { class: 'muted' }, 'default'),
          h(
            'div',
            { class: 'row-actions' },
            h('button', { class: 'ghost small', onclick: () => editSetting(s, null, s.configured) }, 'Change'),
            s.configured
              ? h(
                  'button',
                  {
                    class: 'ghost small',
                    onclick: () =>
                      act(() => api.put('/admin/v1/database/settings', { name: s.name, value: null }), 'Reset'),
                  },
                  'Reset',
                )
              : null,
          ),
        ]),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h(
        'header',
        { class: 'toolbar' },
        h('h2', null, 'Per role'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'secondary small', onclick: setForRole }, icon('plus'), ' Set for a role'),
      ),
      h(
        'p',
        { class: 'fine' },
        'For example a shorter statement_timeout for anon and authenticated than for service_role.',
      ),
      r.roles.length
        ? grid(
            ['Role', 'Applies to', 'Setting', 'Value', ''],
            r.roles.flatMap((/** @type {any} */ x) =>
              Object.entries(x.settings).map(([name, value]) => [
                x.role,
                x.scope === 'all' ? 'Every database' : 'This database',
                code(name),
                String(value),
                h(
                  'button',
                  {
                    class: 'ghost small',
                    onclick: () =>
                      act(
                        () =>
                          api.put('/admin/v1/database/settings', { name, value: null, role: x.role, scope: x.scope }),
                        'Reset',
                      ),
                  },
                  'Reset',
                ),
              ]),
            ),
          )
        : h('p', { class: 'muted' }, 'No role has its own settings.'),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Network restrictions'),
      r.network_allowlist.length
        ? h(
            'p',
            null,
            'Only these addresses may reach the project: ',
            r.network_allowlist.map((/** @type {string} */ a) => badge(a)),
          )
        : h('p', null, 'Any address may reach the project.'),
      h('a', { href: '#/settings/~network' }, 'Change network restrictions'),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Passwords'),
      h(
        'p',
        { class: 'fine' },
        `Bauta connects as ${r.user}${r.superuser ? ' (a superuser)' : ''}; that password is in DATABASE_URL. Other login roles get a new password from Roles.`,
      ),
      h('a', { href: tabLink('roles') }, 'Roles'),
    ),
  );
}

// ---------------------------------------------------------------------------- query performance

export async function performanceTab() {
  const sort = query().get('sort') ?? 'total';
  const r = await api.get('/admin/v1/database/query-performance', { sort });
  const p = r.pg_stat_statements;
  const sorts = /** @type {[string, string][]} */ ([
    ['total', 'Most time'],
    ['mean', 'Slowest on average'],
    ['max', 'Slowest once'],
    ['calls', 'Most frequent'],
    ['rows', 'Most rows'],
  ]);
  const rate = (/** @type {number | null} */ v) =>
    v === null ? '—' : h('span', { class: v < 99 ? 'warn-text' : '' }, `${v}%`);
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'stats' },
      stat('Index cache hit rate', rate(r.index_hit_rate)),
      stat('Table cache hit rate', rate(r.table_hit_rate)),
      stat('Statements tracked', p.installed ? r.statements.length : '—'),
    ),
    p.installed
      ? h(
          'div',
          { class: 'toolbar' },
          h(
            'nav',
            { class: 'segmented', 'aria-label': 'Sort statements' },
            sorts.map(([id, label]) =>
              h(
                'a',
                {
                  href: tabLink('performance', { sort: id }),
                  class: id === sort ? 'active' : '',
                  'aria-current': id === sort ? 'true' : undefined,
                },
                label,
              ),
            ),
          ),
          h('span', { class: 'spacer' }),
          h(
            'button',
            {
              class: 'secondary',
              onclick: async () => {
                if (await confirmDialog('Reset the statistics of every statement?', 'Reset'))
                  await act(() => api.post('/admin/v1/database/query-performance/reset', {}), 'Statistics reset');
              },
            },
            'Reset statistics',
          ),
        )
      : h(
          'div',
          { class: 'callout warn' },
          h(
            'p',
            null,
            'Statement statistics need the pg_stat_statements extension',
            p.preloaded ? '.' : ", loaded at server start (shared_preload_libraries = 'pg_stat_statements').",
          ),
          p.available && p.preloaded
            ? h(
                'button',
                {
                  onclick: () =>
                    change('Enable pg_stat_statements', 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;'),
                },
                'Enable it',
              )
            : null,
        ),
    p.installed
      ? r.statements.length
        ? grid(
            ['Query', 'Role', 'Calls', 'Total', 'Mean', 'Max', 'Rows', 'Time share', 'Cache hits', ''],
            r.statements.map((/** @type {any} */ s) => [
              h(
                'code',
                { class: 'query-cell', title: s.query },
                s.query.length > 160 ? `${s.query.slice(0, 160)}…` : s.query,
              ),
              s.role ?? '',
              Number(s.calls).toLocaleString(),
              `${Number(s.total_ms).toLocaleString()} ms`,
              `${s.mean_ms} ms`,
              `${s.max_ms} ms`,
              Number(s.rows).toLocaleString(),
              s.time_percent === null ? '—' : `${s.time_percent}%`,
              s.cache_hit_percent === null ? '—' : `${s.cache_hit_percent}%`,
              /^\s*(select|with|update|delete|insert)/i.test(s.query) && !/\$\d/.test(s.query)
                ? h('a', { href: tabLink('explain', { query: s.query }) }, 'Explain')
                : '',
            ]),
          )
        : empty('No statements recorded yet.')
      : null,
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Index use'),
      h('p', { class: 'fine' }, 'Least used first. An index that is never scanned still slows every write.'),
      r.indexes.length
        ? grid(
            ['Index', 'Table', 'Scans', 'Size', 'Cache hits'],
            r.indexes.map((/** @type {any} */ i) => [
              i.index,
              `${i.schema}.${i.table}`,
              Number(i.scans) === 0 ? badge('never', 'warn') : Number(i.scans).toLocaleString(),
              `${Math.round(Number(i.bytes) / 1024)} kB`,
              i.hit_rate === null ? '—' : `${i.hit_rate}%`,
            ]),
          )
        : h('p', { class: 'muted' }, 'No indexes on your tables.'),
    ),
  );
}

// ---------------------------------------------------------------------------- cron

const CRON_PRESETS = [
  ['Every minute', '* * * * *'],
  ['Every 5 minutes', '*/5 * * * *'],
  ['Every hour', '0 * * * *'],
  ['Every day at 03:00 UTC', '0 3 * * *'],
  ['Every Monday at 09:00 UTC', '0 9 * * 1'],
  ['First of the month', '0 0 1 * *'],
];

/** @param {any} [j] */
async function cronForm(j) {
  const v = await formDialog(
    j ? `Edit ${j.name}` : 'New cron job',
    [
      { name: 'name', label: 'Name', required: true, value: j?.name },
      {
        name: 'schedule',
        label: 'Schedule (cron, UTC)',
        required: true,
        value: j?.schedule ?? '*/5 * * * *',
        hint: 'minute hour day month weekday, or @hourly, @daily, @weekly',
        suggestions: CRON_PRESETS.map(([label, value]) => ({ label, value })),
      },
      {
        name: 'command',
        label: 'SQL to run',
        type: 'textarea',
        required: true,
        value: j?.command ?? "DELETE FROM public.sessions WHERE expires_at < now() - interval '7 days';",
      },
      { name: 'timeout_sec', label: 'Timeout (seconds)', type: 'number', value: j?.timeout_sec ?? 60 },
      {
        name: 'max_retries',
        label: 'Retries after a failure',
        type: 'number',
        value: j?.max_retries ?? 0,
        hint: "0 to 10. The SQL can read current_setting('bauta.cron_attempt') and current_setting('bauta.cron_idempotency_key').",
      },
      {
        name: 'retry_backoff_sec',
        label: 'First retry after (seconds)',
        type: 'number',
        value: j?.retry_backoff_sec ?? 30,
        hint: 'Doubles for each retry after that, up to a day',
      },
      { name: 'enabled', label: 'Enabled', type: 'checkbox', value: j?.enabled ?? true },
    ],
    j ? 'Save' : 'Create job',
  );
  if (!v) return;
  const body = {
    ...v,
    timeout_sec: Number(v.timeout_sec),
    max_retries: Number(v.max_retries || 0),
    retry_backoff_sec: Number(v.retry_backoff_sec || 30),
  };
  await act(
    () => (j ? api.patch(`/admin/v1/database/cron/${j.id}`, body) : api.post('/admin/v1/database/cron', body)),
    j ? 'Saved' : 'Job created',
  );
}

const runBadge = (/** @type {string | null} */ s) =>
  s === 'succeeded' ? badge('succeeded', 'good') : s === 'failed' ? badge('failed', 'bad') : s ? badge(s) : '—';

export async function cronTab() {
  const jobId = query().get('job');
  const [r, all] = await Promise.all([api.get('/admin/v1/database/cron'), api.get('/admin/v1/schedules')]);
  const history = jobId ? await api.get(`/admin/v1/database/cron/${encodeURIComponent(jobId)}/runs`) : null;
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { onclick: () => cronForm() }, icon('plus'), ' New cron job'),
      h(
        'small',
        { class: 'muted' },
        'SQL run on a schedule by BautaBase, in a transaction with a timeout. One server runs each occurrence.',
      ),
    ),
    r.scheduler
      ? null
      : h(
          'p',
          { class: 'callout warn' },
          'SQL_CRON_ENABLED is off on this server: jobs run only when started by hand.',
        ),
    r.jobs.length
      ? grid(
          ['Job', 'Schedule', 'SQL', 'Next run', 'Last run', 'Failures (24 h)', 'Enabled', ''],
          r.jobs.map((/** @type {any} */ j) => [
            h('a', { href: tabLink('cron', { job: j.id }) }, j.name),
            code(j.schedule),
            h('code', { title: j.command }, j.command.length > 80 ? `${j.command.slice(0, 80)}…` : j.command),
            j.enabled ? when(j.next_run_at) : '—',
            h('span', null, runBadge(j.last_status), ' ', h('small', { class: 'muted' }, when(j.last_run_at))),
            j.failures_24h ? badge(String(j.failures_24h), 'bad') : '0',
            h('input', {
              type: 'checkbox',
              class: 'switch',
              checked: j.enabled,
              'aria-label': `${j.name} enabled`,
              onchange: (/** @type {Event} */ e) =>
                act(
                  () =>
                    api.patch(`/admin/v1/database/cron/${j.id}`, {
                      enabled: /** @type {HTMLInputElement} */ (e.target).checked,
                    }),
                  'Saved',
                ),
            }),
            h(
              'div',
              { class: 'row-actions' },
              h(
                'button',
                {
                  class: 'ghost small',
                  onclick: async () => {
                    try {
                      const run = await api.post(`/admin/v1/database/cron/${j.id}/run`, {});
                      toast(
                        run.status === 'succeeded'
                          ? `${j.name}: ${run.message ?? 'done'} (${run.duration_ms} ms)`
                          : `${j.name} failed: ${run.message}`,
                        run.status === 'succeeded' ? 'ok' : 'error',
                      );
                      await refresh();
                    } catch (e) {
                      reportError(e);
                    }
                  },
                },
                'Run now',
              ),
              h('button', { class: 'ghost small', onclick: () => cronForm(j) }, 'Edit'),
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Delete ${j.name}`,
                  onclick: async () => {
                    if (await confirmDialog(`Delete the cron job ${j.name} and its history?`))
                      await act(() => api.del(`/admin/v1/database/cron/${j.id}`), 'Deleted');
                  },
                },
                icon('trash'),
              ),
            ),
          ]),
        )
      : empty('No cron jobs yet.'),
    everySchedule(all),
    history
      ? h(
          'section',
          { class: 'card' },
          h(
            'header',
            { class: 'toolbar' },
            h('h2', null, `Runs of ${history.job.name}`),
            h('span', { class: 'spacer' }),
            h('a', { href: tabLink('cron') }, 'Close'),
          ),
          history.runs.length
            ? grid(
                ['Started', 'Trigger', 'Attempt', 'Status', 'Duration', 'Result'],
                history.runs.map((/** @type {any} */ x) => [
                  new Date(x.started_at).toLocaleString(),
                  x.trigger,
                  String(x.attempt ?? 1),
                  runBadge(x.status),
                  x.duration_ms === null ? '—' : `${x.duration_ms} ms`,
                  x.status === 'failed' ? h('span', { class: 'error-text' }, x.message) : (x.message ?? ''),
                ]),
              )
            : h('p', { class: 'muted' }, 'It has not run yet.'),
        )
      : null,
  );
}

/**
 * Every schedule on the project in one list (M2.7): SQL cron, scheduled functions, workflows,
 * and BautaBase's own (backups, point-in-time recovery, off-site checks).
 */
function everySchedule(/** @type {any} */ all) {
  const kinds = /** @type {Record<string, string>} */ ({
    sql_cron: 'SQL cron',
    function: 'Function',
    workflow: 'Workflow',
    system: 'BautaBase',
  });
  return h(
    'section',
    { class: 'card', 'aria-labelledby': 'every-schedule' },
    h('h2', { id: 'every-schedule' }, 'Every schedule'),
    all.schedules.length
      ? grid(
          ['Kind', 'Name', 'Schedule', 'Next run', 'Last run', 'Retries', 'Failures (24 h)'],
          all.schedules.map((/** @type {any} */ s) => [
            kinds[s.kind] ?? s.kind,
            s.href ? h('a', { href: s.href }, s.name) : s.name,
            code(s.schedule),
            s.enabled ? (s.retry_at ? h('span', null, 'retry ', when(s.retry_at)) : when(s.next_run_at)) : 'off',
            h('span', null, runBadge(s.last_status), ' ', h('small', { class: 'muted' }, when(s.last_run_at))),
            s.max_retries === null ? '—' : String(s.max_retries),
            s.failures_24h ? badge(String(s.failures_24h), 'bad') : s.failures_24h === null ? '—' : '0',
          ]),
        )
      : empty('Nothing runs on a schedule.'),
  );
}

// ---------------------------------------------------------------------------- replication

export async function replicationTab() {
  const [r, lo] = await Promise.all([
    api.get('/admin/v1/database/replication'),
    api.get('/admin/v1/database/large-objects'),
  ]);
  const kb = (/** @type {any} */ v) =>
    v === null || v === undefined ? '—' : `${Math.round(Number(v) / 1024).toLocaleString()} kB`;
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'stats' },
      stat('WAL level', r.wal_level ?? '—', r.logical ? 'good' : undefined),
      stat('Replication slots', `${r.slots.length} / ${r.max_replication_slots}`),
      stat('WAL senders', `${r.senders.length} / ${r.max_wal_senders}`),
      stat('Publications', r.publications),
    ),
    r.logical
      ? null
      : h(
          'p',
          { class: 'callout' },
          'Logical replication (publications to other databases, change data capture) needs wal_level = logical in postgresql.conf, then a restart.',
        ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Replication slots'),
      h('p', { class: 'fine' }, 'An inactive slot keeps WAL on disk until it is used or dropped.'),
      r.slots.length
        ? grid(
            ['Slot', 'Type', 'Plugin', 'Active', 'WAL kept', 'Lag', ''],
            r.slots.map((/** @type {any} */ s) => [
              s.name,
              s.type,
              s.plugin ?? '—',
              s.active ? badge('active', 'good') : badge('inactive', 'warn'),
              kb(s.retained_bytes),
              kb(s.lag_bytes),
              s.active
                ? ''
                : h(
                    'button',
                    {
                      class: 'ghost small',
                      'aria-label': `Drop ${s.name}`,
                      onclick: () => change(`Drop slot ${s.name}`, `SELECT pg_drop_replication_slot(${lit(s.name)});`),
                    },
                    icon('trash'),
                  ),
            ]),
          )
        : h('p', { class: 'muted' }, 'No replication slots.'),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Replicas and subscribers'),
      r.senders.length
        ? grid(
            ['Application', 'Client', 'State', 'Sync', 'Replay lag'],
            r.senders.map((/** @type {any} */ s) => [
              s.application || s.user,
              s.client ?? 'local',
              s.state,
              s.sync_state,
              s.replay_lag_seconds === null ? kb(s.replay_lag_bytes) : `${s.replay_lag_seconds} s`,
            ]),
          )
        : h('p', { class: 'muted' }, 'Nothing is streaming from this database.'),
      r.subscriptions.length
        ? [
            h('h3', null, 'Subscriptions'),
            grid(
              ['Subscription', 'Enabled'],
              r.subscriptions.map((/** @type {any} */ s) => [s.name, s.enabled ? '✓' : '']),
            ),
          ]
        : null,
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Large objects'),
      h(
        'p',
        { class: 'fine' },
        `${lo.count} large object${lo.count === 1 ? '' : 's'}, ${kb(lo.bytes)} on disk. Files are better kept in Storage.`,
      ),
      lo.objects.length
        ? grid(
            ['OID', 'Owner', 'Description', ''],
            lo.objects.map((/** @type {any} */ o) => [
              String(o.oid),
              o.owner,
              o.comment ?? '',
              h(
                'button',
                {
                  class: 'ghost small',
                  'aria-label': `Remove large object ${o.oid}`,
                  onclick: () => change(`Remove large object ${o.oid}`, `SELECT lo_unlink(${Number(o.oid)});`),
                },
                icon('trash'),
              ),
            ]),
          )
        : null,
    ),
  );
}

// ---------------------------------------------------------------------------- roles (actions)

/** Edit a role's attributes, rename it. @param {any} r */
export async function editRole(r) {
  const v = await formDialog(
    `Edit ${r.name}`,
    [
      { name: 'name', label: 'Name', value: r.name, required: true },
      { name: 'login', label: 'Can log in', type: 'checkbox', value: r.login },
      { name: 'createdb', label: 'Can create databases', type: 'checkbox', value: r.createdb },
      { name: 'createrole', label: 'Can create roles', type: 'checkbox', value: r.createrole },
      { name: 'bypassrls', label: 'Bypasses row level security', type: 'checkbox', value: r.bypassrls },
      { name: 'inherit', label: 'Inherits its groups’ privileges', type: 'checkbox', value: r.inherit },
      { name: 'connection_limit', label: 'Connection limit (-1: none)', type: 'number', value: r.connection_limit },
      {
        name: 'valid_until',
        label: 'Password valid until',
        placeholder: '2027-01-01',
        value: r.valid_until ? String(r.valid_until).slice(0, 10) : '',
      },
    ],
    'Review SQL',
  );
  if (!v) return;
  const sql = editRoleSql(r, v);
  if (!sql) {
    toast('Nothing changed');
    return;
  }
  await change(`Edit ${r.name}`, sql);
}

/** Drop a role, giving what it owns to another. @param {any} r @param {string[]} names */
export async function dropRole(r, names) {
  const v = await formDialog(
    `Drop ${r.name}`,
    [
      {
        name: 'to',
        label: 'Give what it owns to',
        type: 'select',
        options: names.filter((n) => n !== r.name),
        value: 'postgres',
      },
    ],
    'Review SQL',
  );
  if (!v) return;
  await change(
    `Drop ${r.name}`,
    `REASSIGN OWNED BY ${qi(r.name)} TO ${qi(v.to)};\nDROP OWNED BY ${qi(r.name)};\nDROP ROLE ${qi(r.name)};`,
  );
}

/** A new password for a login role, shown once. @param {any} r */
export async function rolePassword(r) {
  const v = await formDialog(
    `New password for ${r.name}`,
    [{ name: 'password', label: 'Password', type: 'password', hint: 'Empty: a strong one is generated' }],
    'Set password',
  );
  if (!v) return;
  try {
    const res = await api.post(`/admin/v1/database/roles/${encodeURIComponent(r.name)}/password`, {
      password: v.password || undefined,
    });
    await dialog(`Password for ${r.name}`, (close) =>
      h(
        'div',
        null,
        h('p', null, 'Copy it now: it is not shown again.'),
        h('input', {
          type: 'text',
          readonly: true,
          value: res.password,
          class: 'mono',
          'aria-label': 'New password',
          onfocus: (/** @type {Event} */ e) => /** @type {HTMLInputElement} */ (e.target).select(),
        }),
        h(
          'footer',
          null,
          h(
            'button',
            {
              type: 'button',
              class: 'secondary',
              onclick: () => navigator.clipboard?.writeText(res.password).then(() => toast('Copied')),
            },
            'Copy',
          ),
          h('button', { type: 'button', onclick: () => close() }, 'Done'),
        ),
      ),
    );
  } catch (e) {
    reportError(e);
  }
}

/** Column privileges of a table for the API roles. @param {string} table "schema.table" */
export async function columnPrivileges(table) {
  const [schema, name] = table.split('.');
  const r = await api.get('/admin/v1/database/column-privileges', { schema, table: name });
  const yes = (/** @type {any} */ p, /** @type {string} */ k) => (p[k] ? '✓' : '');
  const grantCols = async (/** @type {boolean} */ grant) => {
    const v = await formDialog(
      `${grant ? 'Grant' : 'Revoke'} column privileges on ${table}`,
      [
        { name: 'privilege', label: 'Privilege', type: 'select', options: ['SELECT', 'INSERT', 'UPDATE'] },
        { name: 'columns', label: 'Columns', value: r.columns.map((/** @type {any} */ c) => c.name).join(', ') },
        { name: 'role', label: 'Role', type: 'select', options: r.roles, value: 'authenticated' },
      ],
      'Review SQL',
    );
    if (!v) return;
    const cols = splitList(v.columns).map(qi).join(', ');
    await change(
      grant ? 'Grant' : 'Revoke',
      `${grant ? 'GRANT' : 'REVOKE'} ${v.privilege} (${cols}) ON ${sqlName(schema, name)} ${grant ? 'TO' : 'FROM'} ${qi(v.role)};`,
    );
  };
  return h(
    'section',
    { class: 'card' },
    h(
      'header',
      { class: 'toolbar' },
      h('h2', null, `Column privileges on ${table}`),
      h('span', { class: 'spacer' }),
      h('button', { class: 'secondary small', onclick: () => grantCols(true) }, 'Grant'),
      h('button', { class: 'secondary small', onclick: () => grantCols(false) }, 'Revoke'),
    ),
    h(
      'p',
      { class: 'fine' },
      'A table-wide grant covers every column; to limit columns, revoke the table grant and grant columns.',
    ),
    grid(
      [
        'Column',
        'Type',
        ...r.roles.flatMap((/** @type {string} */ role) => [`${role} read`, `${role} insert`, `${role} update`]),
      ],
      r.columns.map((/** @type {any} */ c) => [
        c.name,
        c.type,
        ...r.roles.flatMap((/** @type {string} */ role) => [
          yes(c.roles[role], 'select'),
          yes(c.roles[role], 'insert'),
          yes(c.roles[role], 'update'),
        ]),
      ]),
    ),
  );
}

// ---------------------------------------------------------------------------- enums

/** Rename an enum value. @param {any} t */
export async function renameEnumValue(t) {
  const v = await formDialog(
    `Rename a value of ${t.name}`,
    [
      { name: 'from', label: 'Value', type: 'select', options: t.values },
      { name: 'to', label: 'New name', required: true },
    ],
    'Review SQL',
  );
  if (v)
    await change(
      `Rename a value of ${t.name}`,
      `ALTER TYPE ${sqlName(t.schema, t.name)} RENAME VALUE ${lit(v.from)} TO ${lit(v.to)};`,
    );
}

/**
 * Remove an enum value. PostgreSQL can't drop one, so the type is rebuilt without it and every
 * column using it (or an array of it) converted, defaults included; rows or a default that still
 * hold the value, or a function or view that uses the type, make it fail and change nothing.
 * @param {any} t
 */
export async function removeEnumValue(t) {
  const v = await formDialog(
    `Remove a value from ${t.name}`,
    [{ name: 'value', label: 'Value', type: 'select', options: t.values }],
    'Review SQL',
  );
  if (!v) return;
  await change(`Remove ${v.value} from ${t.name}`, removeEnumValueSql(t, v.value));
}
