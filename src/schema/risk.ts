import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import { apiImpact, type ApiImpact } from './api-impact.js';
import { diff, overallRisk, type Change, type Risk } from './diff.js';
import { snapshot } from './catalog.js';

/**
 * The database change risk engine (design 08). Before SQL changes a database, say what it will do:
 *  - static checks of each statement (statements without WHERE, drops, truncates, statements that
 *    can't run in a transaction, privilege changes);
 *  - a preview: the SQL is run and rolled back, and the schema before and after is compared, with
 *    each change's risk, the locks it took, and the rows each statement touched.
 *
 * The preview runs on a scratch copy of the schema (made with pg_dump --schema-only; no data, no
 * locks on the real database) by default, or, when asked, on the real database inside a
 * transaction that is always rolled back, with short lock and statement timeouts (so it also
 * finds data problems: duplicates for a new unique constraint, NULLs for NOT NULL...).
 */

export interface StatementCheck {
  index: number;
  sql: string;
  kind: string;
  risk: Risk;
  warnings: string[];
}

/** Split SQL into statements: quotes, dollar quotes, comments and nested blocks are respected. */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const end = sql.indexOf('\n', i);
      const stop = end < 0 ? sql.length : end;
      cur += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (two === '/*') {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth) {
        const pair = sql.slice(j, j + 2);
        if (pair === '/*' || pair === '*/') {
          depth += pair === '/*' ? 1 : -1;
          j += 2;
        } else j++;
      }
      cur += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch && sql[j + 1] === ch) j += 2;
        else if (sql[j] === ch) break;
        else j++;
      }
      cur += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end < 0 ? sql.length : end + tag.length;
        cur += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter((s) => stripComments(s).trim());
}

/** The statement without comments and string contents (for keyword checks). */
export function stripComments(s: string) {
  return s
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$/g, "''")
    .replace(/'(?:[^']|'')*'/g, "''");
}

/** Static checks of each statement. */
export function checkStatements(sql: string): StatementCheck[] {
  return splitStatements(sql).map((s, index) => {
    const bare = stripComments(s).replace(/\s+/g, ' ').trim();
    const up = bare.toUpperCase();
    const words = up.split(' ');
    const kind =
      words[0] === 'CREATE' || words[0] === 'DROP' || words[0] === 'ALTER'
        ? `${words[0]} ${words[1] === 'OR' ? words[3] : words[1] === 'UNIQUE' ? 'INDEX' : words[1]}`
        : words[0];
    const warnings: string[] = [];
    let risk: Risk = 'safe';
    const bump = (r: Risk, w: string) => {
      warnings.push(w);
      if (r === 'danger' || (r === 'caution' && risk === 'safe')) risk = r;
    };
    if (/^(DELETE FROM|UPDATE)\b/.test(up) && !/\bWHERE\b/.test(up))
      bump('danger', `${words[0]} without WHERE changes every row of the table`);
    if (/^TRUNCATE\b/.test(up)) bump('danger', 'TRUNCATE deletes every row (and is not undone by row-level triggers)');
    if (/^DROP (TABLE|SCHEMA|DATABASE|MATERIALIZED VIEW)\b/.test(up)) bump('danger', `${kind} deletes data`);
    if (/\bCASCADE\b/.test(up) && /^DROP\b/.test(up))
      bump('danger', 'CASCADE also drops everything that depends on it');
    if (/^ALTER TABLE .* DROP COLUMN\b/.test(up)) bump('danger', 'DROP COLUMN deletes the column’s data');
    if (/^ALTER TABLE .* DISABLE ROW LEVEL SECURITY\b/.test(up))
      bump('danger', 'Disabling row level security exposes every row to anyone with table privileges');
    if (/^DROP POLICY\b/.test(up)) bump('caution', 'Removing a policy changes who can read or write the table');
    if (/^GRANT\b.*\bTO\b.*\b(ANON|PUBLIC|AUTHENTICATED)\b/.test(up))
      bump('caution', 'Grants privileges to API roles: make sure RLS policies restrict them');
    if (/^ALTER TABLE .* ALTER COLUMN .* TYPE\b/.test(up))
      bump('caution', 'Changing a column type usually rewrites the table under an exclusive lock');
    if (/^ALTER TABLE .* SET NOT NULL\b/.test(up))
      bump('caution', 'SET NOT NULL scans the table under an exclusive lock');
    if (/^CREATE (UNIQUE )?INDEX\b/.test(up) && !/\bCONCURRENTLY\b/.test(up))
      bump('caution', 'CREATE INDEX blocks writes to the table while it builds; CONCURRENTLY avoids that');
    if (
      /\bCONCURRENTLY\b/.test(up) ||
      /^(VACUUM|CREATE DATABASE|DROP DATABASE|ALTER SYSTEM)\b/.test(up) ||
      /^ALTER TYPE .* ADD VALUE\b/.test(up)
    )
      warnings.push(
        /^ALTER TYPE/.test(up)
          ? 'A new enum value can only be used after the transaction commits'
          : 'Cannot run inside a transaction block: run it on its own',
      );
    if (/SECURITY DEFINER/.test(up) && !/SET SEARCH_PATH/.test(up))
      bump('danger', 'SECURITY DEFINER without SET search_path can be hijacked by callers');
    if (/^ALTER TABLE .* ADD (CONSTRAINT \S+ )?FOREIGN KEY\b/.test(up) && !/\bNOT VALID\b/.test(up))
      bump(
        'caution',
        'Adding a foreign key checks every row while blocking writes; NOT VALID + VALIDATE avoids the long lock',
      );
    return { index, sql: s, kind, risk, warnings };
  });
}

/** Whether SQL contains statements PostgreSQL refuses to run in a transaction block. */
export const needsNoTransaction = (sql: string) =>
  splitStatements(sql).some((s) =>
    /\bCONCURRENTLY\b|^\s*(VACUUM|CREATE DATABASE|DROP DATABASE|ALTER SYSTEM)\b/i.test(stripComments(s)),
  );

export interface PreviewResult {
  mode: 'scratch' | 'live';
  ok: boolean;
  error?: { message: string; statement?: number; detail?: string; hint?: string };
  statements: (StatementCheck & { rows: number | null })[];
  changes: Change[];
  locks: { relation: string; mode: string }[];
  risk: Risk;
  /** What the change does to REST, GraphQL and RPC clients (M6.1). */
  api_impact: ApiImpact;
  duration_ms: number;
}

const DANGEROUS_LOCKS = ['AccessExclusiveLock', 'ExclusiveLock', 'ShareRowExclusiveLock', 'ShareLock'];

/** Run statements one by one in an open transaction, recording rows; stop at the first error. */
async function runIn(
  c: pg.ClientBase,
  sql: string,
  checks: StatementCheck[],
): Promise<{ statements: (StatementCheck & { rows: number | null })[]; error?: PreviewResult['error'] }> {
  const statements: (StatementCheck & { rows: number | null })[] = checks.map((s) => ({ ...s, rows: null }));
  for (const s of statements) {
    await c.query(`SAVEPOINT stmt`);
    try {
      const r = await c.query(s.sql);
      s.rows = Array.isArray(r) ? null : (r.rowCount ?? null);
      await c.query(`RELEASE SAVEPOINT stmt`);
    } catch (e) {
      const err = e as { message: string; detail?: string; hint?: string };
      // Back to before the failing statement, so the transaction can still be inspected.
      await c.query(`ROLLBACK TO SAVEPOINT stmt`);
      return { statements, error: { message: err.message, statement: s.index, detail: err.detail, hint: err.hint } };
    }
  }
  void sql;
  return { statements, error: undefined };
}

/**
 * Preview SQL on the real database: run it in a transaction that is rolled back, with
 * lock_timeout (so it gives up instead of queueing behind traffic) and statement_timeout.
 */
export async function previewLive(
  pool: pg.Pool,
  sql: string,
  opts: { lockTimeoutMs?: number; statementTimeoutMs?: number; apiSchemas?: string[] } = {},
): Promise<PreviewResult> {
  const started = performance.now();
  const checks = checkStatements(sql);
  if (needsNoTransaction(sql))
    return {
      mode: 'live',
      ok: false,
      error: {
        message:
          'This SQL contains statements that cannot run in a transaction (CONCURRENTLY, VACUUM...), so it cannot be previewed live. Preview it on a scratch copy instead.',
      },
      statements: checks.map((s) => ({ ...s, rows: null })),
      changes: [],
      locks: [],
      risk: overallRisk([]),
      api_impact: { breaking: 0, types: 0, additions: 0, changes: [] },
      duration_ms: 0,
    };
  const c = await pool.connect();
  try {
    const before = await snapshot(c);
    await c.query('BEGIN');
    await c.query(`SET LOCAL lock_timeout = '${Math.max(100, opts.lockTimeoutMs ?? 2000)}ms'`);
    await c.query(`SET LOCAL statement_timeout = '${Math.max(1000, opts.statementTimeoutMs ?? 10_000)}ms'`);
    const run = await runIn(c, sql, checks);
    const locks = (
      await c.query<{ relation: string; mode: string }>(
        `SELECT l.relation::regclass::text AS relation, l.mode FROM pg_locks l
          WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.mode = ANY($1) AND l.relation IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = l.relation AND c.relpersistence = 't')
          ORDER BY 1`,
        [DANGEROUS_LOCKS],
      )
    ).rows;
    // The snapshot after, inside the same transaction.
    await c.query(`SET LOCAL search_path TO ''`);
    const after = (await c.query((await import('./catalog.js')).SNAPSHOT_SQL)).rows[0].snapshot;
    await c.query('ROLLBACK');
    const changes = diff(before, after);
    return result('live', run, changes, locks, started, apiImpact(before, after, opts.apiSchemas));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

function result(
  mode: 'scratch' | 'live',
  run: { statements: (StatementCheck & { rows: number | null })[]; error?: PreviewResult['error'] },
  changes: Change[],
  locks: { relation: string; mode: string }[],
  started: number,
  api_impact: ApiImpact,
): PreviewResult {
  const all: Risk[] = [overallRisk(changes), ...run.statements.map((s) => s.risk)];
  const risk: Risk = all.includes('danger') ? 'danger' : all.includes('caution') ? 'caution' : 'safe';
  return {
    mode,
    ok: !run.error,
    error: run.error,
    statements: run.statements,
    changes,
    locks,
    risk,
    api_impact,
    duration_ms: Math.round(performance.now() - started),
  };
}

function exec(cmd: string, args: string[], env: NodeJS.ProcessEnv, input?: NodeJS.ReadableStream) {
  return new Promise<{ code: number; stdout: string; stderr: string; child: ReturnType<typeof spawn> }>(
    (resolve, reject) => {
      const child = spawn(cmd, args, { env, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (d) => (stdout += d));
      child.stderr!.on('data', (d) => (stderr = (stderr + d).slice(-8000)));
      child.on('error', reject);
      if (input) input.pipe(child.stdin!);
      child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr, child }));
    },
  );
}

/**
 * Preview SQL on a scratch database with the same schema (no data): pg_dump --schema-only of the
 * real database, restored into a new database, which is dropped afterwards. The real database is
 * only read (pg_dump takes no locks that block writes).
 */
export async function previewScratch(
  databaseUrl: string,
  sql: string,
  tools: { pgDump: string; psql: string; apiSchemas?: string[] },
): Promise<PreviewResult> {
  const started = performance.now();
  const checks = checkStatements(sql);
  const name = `bauta_preview_${randomBytes(5).toString('hex')}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  admin.on('error', () => {});
  await admin.connect();
  const url = new URL(databaseUrl);
  const scratchUrl = new URL(databaseUrl);
  scratchUrl.pathname = `/${name}`;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const env = { ...process.env, PGCONNECT_TIMEOUT: '10' };
    const dump = spawn(
      tools.pgDump,
      ['--schema-only', '--no-owner', '--no-privileges', '--no-subscriptions', '--no-publications', url.toString()],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let dumpErr = '';
    dump.stderr.on('data', (d) => (dumpErr = (dumpErr + d).slice(-4000)));
    const restore = await exec(
      tools.psql,
      ['-q', '-v', 'ON_ERROR_STOP=0', '-X', scratchUrl.toString()],
      env,
      dump.stdout,
    );
    const dumpCode = await new Promise<number>((r) =>
      dump.exitCode !== null ? r(dump.exitCode) : dump.on('close', (code) => r(code ?? -1)),
    );
    if (dumpCode !== 0) throw new Error(`pg_dump failed: ${dumpErr.trim().split('\n').pop()}`);
    void restore;
    const scratch = new pg.Client({ connectionString: scratchUrl.toString() });
    // The scratch database is dropped WITH (FORCE), which can end this connection while it closes;
    // without a listener that error would crash the server.
    scratch.on('error', () => {});
    await scratch.connect();
    try {
      const before = await snapshot(scratch);
      if (needsNoTransaction(sql)) {
        // Run as written (outside a transaction); the scratch database is dropped anyway.
        const statements: (StatementCheck & { rows: number | null })[] = checks.map((s) => ({ ...s, rows: null }));
        let error: PreviewResult['error'];
        for (const s of statements) {
          try {
            const r = await scratch.query(s.sql);
            s.rows = Array.isArray(r) ? null : (r.rowCount ?? null);
          } catch (e) {
            error = { message: (e as Error).message, statement: s.index };
            break;
          }
        }
        const after = await snapshot(scratch);
        return result(
          'scratch',
          { statements, error },
          diff(before, after),
          [],
          started,
          apiImpact(before, after, tools.apiSchemas),
        );
      }
      await scratch.query('BEGIN');
      const run = await runIn(scratch, sql, checks);
      const locks = (
        await scratch.query<{ relation: string; mode: string }>(
          `SELECT l.relation::regclass::text AS relation, l.mode FROM pg_locks l
            WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.mode = ANY($1) AND l.relation IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = l.relation AND c.relpersistence = 't')
            ORDER BY 1`,
          [DANGEROUS_LOCKS],
        )
      ).rows;
      await scratch.query(`SET LOCAL search_path TO ''`);
      const after = (await scratch.query((await import('./catalog.js')).SNAPSHOT_SQL)).rows[0].snapshot;
      await scratch.query('ROLLBACK');
      return result('scratch', run, diff(before, after), locks, started, apiImpact(before, after, tools.apiSchemas));
    } finally {
      await scratch.end().catch(() => {});
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

export const toolPath = (dir: string | undefined, name: string) => (dir ? path.join(dir, name) : name);
