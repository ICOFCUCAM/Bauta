import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { splitStatements, stripComments } from '../schema/risk.js';

/**
 * Test row level security policies (design 10): in one transaction that is always rolled back,
 * run setup SQL (policies, RLS, grants, functions, test rows), then each case as a role and user,
 * with the same claims the REST API sets, and report what the case could do. Nothing is kept.
 *
 * Used by the AI policy builder to prove its policies before proposing them, and directly from
 * Studio and the API.
 */

export interface PolicyCase {
  name: string;
  role: 'anon' | 'authenticated' | 'service_role';
  user_id?: string;
  claims?: Record<string, unknown>;
  sql: string;
  expect?: string;
}

export interface CaseResult {
  name: string;
  role: string;
  user_id: string | null;
  ok: boolean;
  /** Rows returned (SELECT) or affected (INSERT, UPDATE, DELETE). */
  rows?: number;
  error?: { code: string; message: string };
  expect?: string;
  /** When `expect` is "N rows", "denied" or "allowed": whether the outcome matched. */
  matched?: boolean;
}

// What setup may do: shape access, and add test rows. Not transaction control, not anything
// that reaches outside the transaction (COPY ... PROGRAM, extensions, settings, databases).
const SETUP_ALLOWED =
  /^(CREATE\s+(OR\s+REPLACE\s+)?(POLICY|FUNCTION)|ALTER\s+(TABLE|POLICY|FUNCTION)|DROP\s+(POLICY|FUNCTION)|GRANT|REVOKE|INSERT|UPDATE|DELETE|SELECT|COMMENT)\b/i;
const SETUP_FORBIDDEN =
  /\b(COPY|PROGRAM|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION|DBLINK|LO_IMPORT|LO_EXPORT|PG_READ_FILE|PG_READ_BINARY_FILE|ALTER\s+SYSTEM|SET\s+SESSION)\b/i;
const CASE_ALLOWED = /^(SELECT|WITH|INSERT|UPDATE|DELETE|TABLE|VALUES)\b/i;
const ROLES = new Set(['anon', 'authenticated', 'service_role']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function expectation(expect: string | undefined, rows: number | undefined, denied: boolean): boolean | undefined {
  if (!expect) return undefined;
  const e = expect.trim().toLowerCase();
  if (/^(denied|error|forbidden|blocked|no access)$/.test(e)) return denied;
  if (/^(allowed|ok|succeeds?)$/.test(e)) return !denied;
  const n = /^(\d+)\s*rows?$/.exec(e);
  if (n) return !denied && rows === Number(n[1]);
  return undefined;
}

export async function testPolicies(
  db: Database,
  setup: string,
  cases: PolicyCase[],
): Promise<{ setup_ok: boolean; setup_error?: string; cases: CaseResult[] }> {
  if (!Array.isArray(cases) || cases.length === 0) throw new ApiError(400, 'cases: at least one');
  if (cases.length > 50) throw new ApiError(400, 'cases: at most 50');
  const statements = splitStatements(setup ?? '');
  if (statements.length > 100) throw new ApiError(400, 'setup: at most 100 statements');
  for (const st of statements) {
    const bare = stripComments(st).trim();
    if (!SETUP_ALLOWED.test(bare) || SETUP_FORBIDDEN.test(bare))
      throw new ApiError(
        400,
        `setup may create, change or drop policies and functions, change RLS and grants, and insert test rows; not: ${bare.slice(0, 80)}`,
        'setup_not_allowed',
      );
  }
  for (const c of cases) {
    if (!c || typeof c.name !== 'string' || typeof c.sql !== 'string')
      throw new ApiError(400, 'Each case needs a name and sql');
    if (!ROLES.has(c.role)) throw new ApiError(400, `${c.name}: role must be anon, authenticated or service_role`);
    if (c.user_id !== undefined && c.user_id !== null && !UUID.test(String(c.user_id)))
      throw new ApiError(400, `${c.name}: user_id must be a UUID`);
    if (splitStatements(c.sql).length !== 1 || !CASE_ALLOWED.test(stripComments(c.sql).trim()))
      throw new ApiError(400, `${c.name}: one SELECT, INSERT, UPDATE or DELETE statement`);
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = '5s'`);
    await client.query(`SET LOCAL lock_timeout = '2s'`);
    try {
      for (const st of statements) await client.query(st);
    } catch (e) {
      return { setup_ok: false, setup_error: (e as Error).message, cases: [] };
    }
    const out: CaseResult[] = [];
    for (const c of cases) {
      const userId = c.user_id ?? null;
      const claims = { ...(c.claims ?? {}), role: c.role, ...(userId ? { sub: userId } : {}) };
      await client.query('SAVEPOINT test_case');
      let r: CaseResult;
      try {
        // The same claims and role the REST API sets for a request (role is from a fixed list).
        await client.query(
          `SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
          [JSON.stringify(claims), userId ?? ''],
        );
        await client.query(`SET LOCAL ROLE ${c.role}`);
        const res = await client.query(c.sql);
        const rows = res.rowCount ?? res.rows.length;
        r = { name: c.name, role: c.role, user_id: userId, ok: true, rows };
      } catch (e) {
        const err = e as { code?: string; message: string };
        r = {
          name: c.name,
          role: c.role,
          user_id: userId,
          ok: false,
          error: { code: err.code ?? 'error', message: err.message },
        };
      }
      await client.query('ROLLBACK TO SAVEPOINT test_case');
      await client.query('RESET ROLE');
      if (c.expect) {
        r.expect = c.expect;
        r.matched = expectation(c.expect, r.rows, !r.ok);
      }
      out.push(r);
    }
    return { setup_ok: true, cases: out };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}
