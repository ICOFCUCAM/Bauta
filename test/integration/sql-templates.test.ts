import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { noPrivateCluster, privateCluster, type PrivateCluster } from './private-pg.js';

/**
 * Every SQL template in the editor's gallery (not the quickstarts, which recheck-fixes runs) goes
 * through POST /admin/v1/sql on a fresh database, in gallery order, as someone trying each one
 * would. A template either runs, or fails for the reason its card states, and the gallery's
 * availability check agrees with the server it runs on.
 */
const studioModule: string = '../../studio/app/pages/sql-templates.js';
type Template = {
  id: string;
  kind: string;
  title: string;
  sql: string;
  needs?: string;
  extensions?: string[];
  preload?: string[];
  minVersion?: number;
};
type ServerExtensions = {
  extensions: { name: string }[];
  shared_preload_libraries?: string[];
  server_version?: number;
};
const { SQL_TEMPLATES, templateUnavailable } = (await import(studioModule)) as {
  SQL_TEMPLATES: Template[];
  templateUnavailable: (t: Template, server: ServerExtensions) => string | null;
};
const TEMPLATES = SQL_TEMPLATES.filter((t) => t.kind === 'template');

let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_sql_templates');
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s?.close();
});

async function runSql(srv: Server, key: string, query: string) {
  const r = await srv.app.inject({
    method: 'POST',
    url: '/admin/v1/sql',
    headers: { apikey: key },
    remoteAddress: newIp(),
    payload: { query },
  });
  return r.json() as { results?: { rows: unknown[][] }[]; error?: { message: string } };
}
async function extensionsOf(srv: Server, key: string) {
  const r = await srv.app.inject({
    url: '/admin/v1/database/extensions',
    headers: { apikey: key },
    remoteAddress: newIp(),
  });
  assert.equal(r.statusCode, 200, r.body);
  return r.json() as ServerExtensions;
}

/** Why a failure is the one the template's label warns about. */
function explained(t: Template, message: string) {
  if (!t.needs) return false;
  // A feature of a newer PostgreSQL: an older server doesn't know the option.
  if (t.minVersion && /unrecognized parameter|syntax error/.test(message)) return true;
  const named = [...(t.extensions ?? []), ...(t.preload ?? [])];
  return (
    named.some((x) => message.includes(x)) &&
    // PostgreSQL 15 and newer say "is not available"; 14 says it can't open the control file.
    /not available|could not open extension control file|shared_preload_libraries|does not exist/.test(message)
  );
}

test('the gallery lists the templates the recheck names, each with SQL', () => {
  const titles = TEMPLATES.map((t) => t.title);
  for (const want of [
    'Create table',
    'Add view',
    'Add column',
    'Add comments',
    'Show extensions',
    'Show version',
    'Show active connections',
    'Automatically update timestamps',
    'Increment field value',
    'pg_stat_statements report',
    'Most frequently invoked',
    'Most time consuming',
    'Slowest execution time',
    'Hit rate',
    'Replication status report',
    'Install dbdev (database.dev packages)',
    'Large objects',
    'Auth hook: custom access token claims',
    'Auth hook: only allow some email domains',
  ])
    assert.ok(titles.includes(want), want);
  // A label without a machine-checkable requirement could never be marked unavailable.
  for (const t of SQL_TEMPLATES)
    if (t.needs) assert.ok(t.extensions?.length || t.minVersion, `${t.id} names what it needs`);
});

test('every template runs on a fresh database, or fails only for the reason its card gives', async () => {
  const server = await extensionsOf(s, service);
  const outcomes: Record<string, 'ran' | 'unavailable'> = {};
  for (const t of TEMPLATES) {
    const r = await runSql(s, service, t.sql);
    const reason = templateUnavailable(t, server);
    if (r.error) {
      assert.ok(explained(t, r.error.message), `${t.id} failed: ${r.error.message}`);
      assert.ok(reason, `${t.id} failed here, so the gallery must mark it unavailable: ${r.error.message}`);
      outcomes[t.id] = 'unavailable';
    } else {
      assert.equal(reason, null, `${t.id} ran, so the gallery must not mark it unavailable`);
      outcomes[t.id] = 'ran';
    }
  }
  // The schema templates build on one another: their effects are there.
  const check = await runSql(
    s,
    service,
    `select to_regclass('public.recent_projects') is not null,
            (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'projects'
               and column_name in ('status', 'views', 'fts', 'deleted_at'))::int,
            obj_description('public.projects'::regclass),
            exists (select 1 from pg_trigger where tgname = 'projects_set_updated_at'),
            to_regprocedure('public.increment_views(bigint, integer)') is not null,
            to_regprocedure('public.custom_access_token_hook(jsonb)') is not null`,
  );
  // The view needs PostgreSQL 15 (security_invoker); on 14 its card says so and it isn't made.
  const viewMade = outcomes['add-view'] === 'ran';
  assert.equal(viewMade, (server.server_version ?? 0) >= 150000);
  assert.deepEqual(check.results?.[0].rows[0], [viewMade, 4, 'Projects people create and own.', true, true, true]);
  // The trigger and the counter work.
  await s.ctx.db.query(`ALTER TABLE public.projects ALTER COLUMN owner_id DROP NOT NULL`);
  const row = await s.ctx.db.query(
    `INSERT INTO public.projects (name, owner_id, updated_at) VALUES ('p', NULL, now() - interval '1 day') RETURNING id`,
  );
  await s.ctx.db.query(`UPDATE public.projects SET name = 'q' WHERE id = $1`, [row.rows[0].id]);
  const { rows } = await s.ctx.db.query(
    `SELECT updated_at > now() - interval '1 minute' AS fresh, public.increment_views($1, 3) AS views FROM public.projects WHERE id = $1`,
    [row.rows[0].id],
  );
  assert.deepEqual(rows[0], { fresh: true, views: '3' });

  // On the stock test server: dbdev needs extensions it doesn't ship, pg_stat_statements isn't preloaded.
  assert.equal(outcomes['install-dbdev'], 'unavailable');
  assert.ok(Object.values(outcomes).filter((x) => x === 'ran').length >= 20);
});

test('install dbdev: refused for the missing extensions, and the gallery says so', async () => {
  const t = TEMPLATES.find((x) => x.id === 'install-dbdev')!;
  assert.equal(t.needs, 'pg_tle and http extensions');
  const r = await runSql(s, service, t.sql);
  // PostgreSQL 15 and newer: "is not available"; 14: it can't open the extension's control file.
  assert.match(r.error!.message, /extension "http" is not available|extension\/http\.control/);
  const server = await extensionsOf(s, service);
  assert.ok(!server.extensions.some((e) => e.name === 'http' || e.name === 'pg_tle'));
  assert.equal(
    templateUnavailable(t, server),
    'Not available on this database server: the http and pg_tle extensions are not installed there.',
  );
  // With the extensions present (as on a server that ships them) it is offered.
  assert.equal(
    templateUnavailable(t, { extensions: [...server.extensions, { name: 'http' }, { name: 'pg_tle' }] }),
    null,
  );
  assert.match(
    templateUnavailable(t, { extensions: [...server.extensions, { name: 'pg_tle' }] })!,
    /the http extension is not installed/,
  );
});

let pc: PrivateCluster | undefined;
after(async () => {
  await pc?.stop();
});

test(
  'pg_stat_statements templates run where it is preloaded, and are unavailable where it is not',
  { skip: noPrivateCluster },
  async () => {
    const stats = TEMPLATES.filter((t) => t.preload?.includes('pg_stat_statements'));
    assert.deepEqual(stats.map((t) => t.id).sort(), [
      'most-frequent',
      'most-time',
      'pg-stat-statements',
      'reset-statistics',
      'slowest',
    ]);
    // The shared test server does not preload it: each is marked, and fails for that reason.
    const stock = await extensionsOf(s, service);
    if (!stock.shared_preload_libraries?.includes('pg_stat_statements'))
      for (const t of stats) assert.match(templateUnavailable(t, stock)!, /shared_preload_libraries/, t.id);

    pc = await privateCluster(5471, { shared_preload_libraries: 'pg_stat_statements' });
    const p = await pc.server('bauta_test_sql_templates_pgss');
    const key = await p.ctx.jwt.serviceKey;
    const server = await extensionsOf(p, key);
    assert.deepEqual(server.shared_preload_libraries, ['pg_stat_statements']);
    await runSql(p, key, `create table public.t (id int); insert into public.t select generate_series(1, 10);`);
    // Each one on its own on a fresh database, in any order (no template depends on another's setup).
    for (const t of [...stats].reverse()) {
      assert.equal(templateUnavailable(t, server), null, t.id);
      await p.ctx.db.query(`DROP EXTENSION IF EXISTS pg_stat_statements`);
      const r = await runSql(p, key, t.sql);
      assert.equal(r.error, undefined, `${t.id}: ${JSON.stringify(r.error)}`);
    }
    // The report lists real statements.
    for (let i = 0; i < 3; i++) await runSql(p, key, `select count(*) from public.t`);
    const report = await runSql(p, key, stats.find((t) => t.id === 'most-frequent')!.sql);
    assert.ok(report.results!.at(-1)!.rows.length > 0);
  },
);
