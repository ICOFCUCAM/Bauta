import Anthropic from '@anthropic-ai/sdk';
import type pg from 'pg';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { snapshot, type Snapshot } from '../schema/catalog.js';
import { analyze } from '../schema/advisor.js';
import { checkStatements, splitStatements, stripComments } from '../schema/risk.js';
import { planInsights } from '../schema/routes.js';
import { redactDbError, testPolicies, type PolicyCase } from './policies.js';
import { scrub } from '../observability/errors.js';
import { searchLogs, traceView } from '../observability/explorer.js';

/**
 * AI assistants for the database (design 10). One tool loop on the Claude Messages API, with modes
 * that change its instructions: a general database assistant, SQL (write, explain, fix), security
 * (row level security review), policies (write RLS policies and test them), schema (design tables
 * and migrations), docs (describe the schema) and optimize (plans and indexes).
 *
 * The assistant reads the schema, statistics, plans and advisor findings, and runs read-only
 * queries. With AI_ALLOW_DATA=false (the default) it sees column names and row counts, never row
 * values. It never changes the database: changes come back as proposals that a person reviews and
 * runs in Studio (design 08's change review).
 */

export type Mode = 'assistant' | 'sql' | 'security' | 'policies' | 'schema' | 'docs' | 'optimize';
export const MODES: Mode[] = ['assistant', 'sql', 'security', 'policies', 'schema', 'docs', 'optimize'];

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface Proposal {
  title: string;
  sql: string;
  explanation: string;
}

export interface ChatResult {
  reply: string;
  proposals: Proposal[];
  tools: { name: string; summary: string; is_error: boolean; sql?: string }[];
  model: string;
  stop_reason: string | null;
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };
}

/** Models that accept the server-side refusal fallback chain (`fallbacks: "default"`). */
const FALLBACK_MODELS = new Set([
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-sonnet-5-5',
]);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

const BASE = `You are the database assistant built into BautaBase, a self-hosted backend (PostgreSQL with a REST API, auth, storage, realtime and Edge Functions; compatible with Supabase clients).

You help the project's administrators understand and improve their database. Ground every answer in the actual database: look at the schema, statistics, plans and advisor findings with your tools before answering, rather than guessing.

How the platform works:
- The REST API runs every request as the role \`anon\` (no user) or \`authenticated\` (a signed-in user), with the user's JWT claims available through \`auth.uid()\`, \`auth.jwt()\` and \`auth.role()\`. Row level security (RLS) policies decide what each user can read and write. A table the API exposes without RLS is readable by everyone who can reach the API.
- The service role bypasses RLS and must never reach browsers or apps.
- Platform schemas (auth, storage, realtime, bauta, sentinel) belong to BautaBase: read them for context, but don't propose changes to them.
- Schema changes should become migrations (\`bauta migration new\`, \`bauta migration pull\`).

How you work:
- You cannot change the database. When a change would help, call \`propose_change\` with complete, runnable SQL and a short explanation; the administrator reviews it, previews it and decides. Propose one coherent change per call. Prefer safe forms: \`CREATE INDEX CONCURRENTLY\`, \`IF NOT EXISTS\`, \`NOT VALID\` foreign keys followed by \`VALIDATE\`, \`security_invoker\` views, and \`SET search_path = ''\` on \`SECURITY DEFINER\` functions.
- Queries you run are read-only, limited in time, and capped in rows.
- Answer in concise Markdown. Quote identifiers exactly as they are in the schema. If something is uncertain (for example, a policy depends on how the app uses a column), say what you assumed.`;

const MODE_PROMPTS: Record<Mode, string> = {
  assistant:
    'Answer the administrator’s questions about the database: its structure, its data, its performance and its security.',
  sql: `Help with SQL: write queries from a description, explain what a query does, find and fix errors, and make queries faster. When the administrator shares the query in their editor, work from it. Check your SQL against the real schema (and run read-only queries to verify it) before answering. Give the final query in a \`\`\`sql block; use \`propose_change\` only for statements that change the database.`,
  security: `Review row level security. For each table the API can reach, check that RLS is on, that policies exist for each operation the app needs, that they restrict rows to the right users (usually \`auth.uid()\` compared with an owner column), and that \`anon\` can't read or write what it shouldn't. Look for SECURITY DEFINER functions without a fixed search_path, views that bypass RLS (no security_invoker), and grants wider than needed. Report findings ordered by risk, and propose fixes with \`propose_change\`.`,
  policies: `Write row level security policies from the administrator’s requirements, then prove they work with \`test_policies\` before proposing them: write test cases for users who should and should not see or change rows, as \`anon\` and as \`authenticated\` users with specific ids, and include the setup rows the cases need. Iterate until every case behaves as required, then propose the final SQL (RLS enabled, the policies, any grants) with \`propose_change\`, and summarise what each case showed.`,
  schema: `Design schema changes from the administrator’s description: tables, columns with appropriate types (\`text\`, \`timestamptz\`, \`jsonb\`, \`bigint generated always as identity\` or \`uuid\`), primary and foreign keys with indexes, constraints, comments, row level security with policies, and grants. Fit the design to the existing schema. Propose the change as one migration with \`propose_change\`.`,
  docs: `Document the schema: describe what each table and important column holds, how tables relate, and what the RLS policies allow. Base descriptions on names, types, relationships, constraints and (when allowed) sample values, and mark guesses as such. Propose the descriptions as \`COMMENT ON\` statements with \`propose_change\`, and give a readable summary.`,
  optimize: `Make queries and the database faster. Use \`explain_query\` (with analyze when the query is safe to run) on the queries in question, read the advisor's findings and the table statistics, and explain where the time goes. Propose indexes (\`CREATE INDEX CONCURRENTLY\`), query rewrites, or maintenance, with the expected effect and the cost (write overhead, disk).`,
};

const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'get_schema',
    description:
      'The database schema: tables with columns (type, nullability, default), keys and foreign keys, indexes, RLS status and policies, triggers, views, functions and enum types. Optionally only some tables.',
    input_schema: {
      type: 'object',
      properties: {
        tables: {
          type: 'array',
          items: { type: 'string' },
          description: 'schema.table names to include (default: all user tables)',
        },
        include_platform: {
          type: 'boolean',
          description: 'Also describe the platform schemas (auth, storage). Default false.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'run_query',
    description:
      'Run one read-only SQL statement (SELECT, WITH, SHOW, VALUES or EXPLAIN) and get the result. It runs in a read-only transaction with a 5-second timeout and returns at most 50 rows. Row values are only returned when the administrator allows it; otherwise you get the columns and the row count.',
    input_schema: {
      type: 'object',
      properties: { sql: { type: 'string', description: 'One read-only statement' } },
      required: ['sql'],
      additionalProperties: false,
    },
  },
  {
    name: 'explain_query',
    description:
      'The execution plan of a query, with insights (slow nodes, full scans, misestimates, spills). With analyze, the query really runs inside a transaction that is rolled back, so writes are undone; prefer analyze for SELECTs.',
    input_schema: {
      type: 'object',
      properties: { sql: { type: 'string' }, analyze: { type: 'boolean' } },
      required: ['sql'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_advisor_findings',
    description:
      'The database advisor’s current findings: performance, schema, security and configuration problems, each with a suggested fix.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_table_statistics',
    description:
      'Per-table size, row counts, dead rows, scans and index usage, vacuum and analyze times; and per-index size and scans.',
    input_schema: {
      type: 'object',
      properties: { table: { type: 'string', description: 'schema.table (default: the 30 largest tables)' } },
      additionalProperties: false,
    },
  },
  {
    name: 'test_policies',
    description:
      'Test row level security in a transaction that is always rolled back: run the setup SQL (policies, RLS, grants, functions, test rows), then each case as a given role and user, and report what each case could do (rows returned or affected, or the error). Use it to prove policies before proposing them. Nothing is kept.',
    input_schema: {
      type: 'object',
      properties: {
        setup: {
          type: 'string',
          description:
            'SQL run first: CREATE/ALTER/DROP POLICY, ALTER TABLE ... ROW LEVEL SECURITY, GRANT/REVOKE, CREATE FUNCTION, INSERT of test rows',
        },
        cases: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              role: { type: 'string', enum: ['anon', 'authenticated', 'service_role'] },
              user_id: { type: 'string', description: 'The signed-in user id (auth.uid()) for authenticated cases' },
              claims: { type: 'object', description: 'Extra JWT claims (app_metadata, ...)' },
              sql: { type: 'string', description: 'One SELECT, INSERT, UPDATE or DELETE statement' },
              expect: { type: 'string', description: 'What should happen, e.g. "2 rows", "0 rows", "denied"' },
            },
            required: ['name', 'role', 'sql'],
            additionalProperties: false,
          },
        },
      },
      required: ['cases'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_change',
    description:
      'Propose SQL that changes the database, for the administrator to review, preview and run. You can’t run it yourself. The SQL must be complete and runnable as is.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A short name, e.g. "Index orders.customer_id"' },
        sql: { type: 'string' },
        explanation: { type: 'string', description: 'Why, what it changes, and the risks' },
      },
      required: ['title', 'sql', 'explanation'],
      additionalProperties: false,
    },
  },
];

const READ_ONLY_KIND = /^(SELECT|WITH|SHOW|VALUES|EXPLAIN|TABLE)\b/i;
const MAX_RESULT = 20_000;

const clip = (s: string, n = MAX_RESULT) => (s.length > n ? `${s.slice(0, n)}\n… (truncated)` : s);

/** A compact, readable schema description for the model. */
/**
 * Operations tools (M3.6): logs, traces, incidents and error groups, read-only and redacted. Only
 * offered to administrators who may read them (logs:read for logs, traces and errors; metrics:read
 * for incidents). What goes to the model: no IP addresses, user agents, user ids or log data
 * fields; secrets scrubbed from messages and paths; and, when row values are not shared, string
 * and number literals removed from the SQL in traces.
 */
const OPS_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'search_logs',
    description:
      'Search the platform’s request and event logs, newest first: time, service, level, event, method, route, status, duration, request and trace ids, message. Use it to find errors, slow requests or what happened around a time.',
    input_schema: {
      type: 'object',
      properties: {
        service: {
          type: 'string',
          description: 'api, auth, storage, realtime, functions, admin, security, webhooks, postgres, system',
        },
        level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'], description: 'This level and worse' },
        status: { type: 'string', description: 'A status code (404) or class (5xx)' },
        q: { type: 'string', description: 'Text in the path, message or event' },
        minutes: { type: 'integer', description: 'How far back, 1–10080 (default 60)' },
        min_duration_ms: { type: 'number' },
        request_id: { type: 'string' },
        limit: { type: 'integer', description: '1–100 (default 30)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_trace',
    description:
      'One request’s trace, by trace id or request id: its spans (database queries, function invocations, webhook deliveries, realtime joins) with durations and status, and its log entries.',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Trace id (32 hex) or request id' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_error_groups',
    description:
      'Errors grouped by fingerprint (server 5xx and Edge Function errors): title, where, count, first and last seen, status (open, resolved, ignored), regressions, the last trace id.',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'resolved', 'ignored'] },
        source: { type: 'string', enum: ['server', 'function'] },
      },
      additionalProperties: false,
    },
  },
];

const INCIDENT_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'list_incidents',
    description:
      'Alert incidents, newest first: the rule (name, kind, severity, threshold), when it started and resolved, the value, whether it was silenced, acknowledged, assigned, its runbook and notes.',
    input_schema: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['firing', 'resolved', 'all'], description: 'Default all' },
        limit: { type: 'integer', description: '1–50 (default 20)' },
      },
      additionalProperties: false,
    },
  },
];

const OPS_PROMPT = `You can also read the platform's operations data: \`search_logs\`, \`get_trace\`, \`list_error_groups\` and, when offered, \`list_incidents\`. Use them for questions about errors, slowness, outages and alerts: find the failing requests, follow their trace into the database, and tie them to the schema, queries and indexes. These tools only read. Personal data (addresses, user ids, user agents) and secrets are removed before you see them.`;

/** Remove literals from SQL (values a query was written with) when row values are not shared. */
export function stripLiterals(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'/g, "'?'")
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "'?'")
    .replace(/(?<![\w$."])-?\b\d+(?:\.\d+)?\b/g, '?');
}

export function describeSchema(s: Snapshot, only?: string[]): string {
  const want = only?.length ? new Set(only.map((t) => (t.includes('.') ? t : `public.${t}`))) : undefined;
  const out: string[] = [];
  for (const t of s.tables) {
    const key = `${t.schema}.${t.name}`;
    if (want && !want.has(key)) continue;
    out.push(`TABLE ${key}${t.comment ? ` -- ${t.comment}` : ''} (~${t.rows} rows; RLS ${t.rls ? 'on' : 'OFF'})`);
    for (const c of t.columns)
      out.push(
        `  ${c.name} ${c.type}${c.nullable ? '' : ' NOT NULL'}${c.identity ? ' IDENTITY' : ''}${c.default ? ` DEFAULT ${c.default}` : ''}${c.comment ? ` -- ${c.comment}` : ''}`,
      );
    for (const k of t.constraints) out.push(`  CONSTRAINT ${k.name} ${k.definition}`);
    for (const i of t.indexes.filter((x) => !x.constraint)) out.push(`  INDEX ${i.definition}`);
    for (const p of t.policies)
      out.push(
        `  POLICY "${p.name}" ${p.permissive ? '' : 'RESTRICTIVE '}FOR ${p.cmd} TO ${p.roles.join(', ')}${p.using ? ` USING (${p.using})` : ''}${p.check ? ` WITH CHECK (${p.check})` : ''}`,
      );
    for (const tr of t.triggers) out.push(`  TRIGGER ${tr.definition}`);
  }
  if (!want) {
    for (const v of s.views)
      out.push(
        `VIEW ${v.schema}.${v.name}${v.materialized ? ' (materialized)' : ''}: ${v.definition.replace(/\s+/g, ' ').slice(0, 400)}`,
      );
    for (const f of s.functions)
      out.push(
        `FUNCTION ${f.schema}.${f.name}(${f.args})${f.returns ? ` RETURNS ${f.returns}` : ''}${f.security_definer ? ' SECURITY DEFINER' : ''}`,
      );
    for (const e of s.enums) out.push(`ENUM ${e.schema}.${e.name}: ${e.values.join(', ')}`);
    if (s.extensions.length) out.push(`EXTENSIONS ${s.extensions.map((e) => `${e.name} ${e.version}`).join(', ')}`);
  }
  return out.join('\n') || '(no tables yet)';
}

export class Assistant {
  private client?: Anthropic;

  constructor(
    private db: Database,
    private cfg: Config['ai'],
  ) {
    if (cfg.apiKey)
      this.client = new Anthropic({
        apiKey: cfg.apiKey,
        ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}),
        maxRetries: 2,
      });
  }

  get enabled() {
    return Boolean(this.client);
  }

  info() {
    return { enabled: this.enabled, model: this.cfg.model, allow_data: this.cfg.allowData, modes: MODES };
  }

  /**
   * One request: the conversation so far (text), a mode, and optional context from the page
   * (the SQL in the editor, a table). Runs the tool loop until the model answers.
   */
  async chat(
    turns: ChatTurn[],
    mode: Mode,
    context: { sql?: string; table?: string } = {},
    opts: { canTestPolicies: boolean; canAnalyze?: boolean; canReadLogs?: boolean; canReadIncidents?: boolean },
  ): Promise<ChatResult> {
    if (!this.client) throw new ApiError(501, 'AI is not configured: set AI_API_KEY', 'ai_disabled');
    if (!MODES.includes(mode)) throw new ApiError(400, `mode must be one of ${MODES.join(', ')}`);
    if (!turns.length || turns[turns.length - 1].role !== 'user')
      throw new ApiError(400, 'The last message must be the user’s');

    // The page's context goes with the newest question, so the cached prefix (system, tools,
    // earlier turns) stays the same from one request to the next.
    const ctxText = [
      context.table ? `The administrator is looking at the table ${context.table}.` : '',
      context.sql ? `The SQL in their editor:\n\`\`\`sql\n${context.sql.slice(0, 20_000)}\n\`\`\`` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const messages: Anthropic.Beta.BetaMessageParam[] = turns.map((t, i) => ({
      role: t.role,
      content: i === turns.length - 1 && ctxText ? `${ctxText}\n\n${t.content}` : t.content,
    }));

    const tools = [
      ...TOOLS.filter((t) => t.name !== 'test_policies' || opts.canTestPolicies),
      ...(opts.canReadLogs ? OPS_TOOLS : []),
      ...(opts.canReadIncidents ? INCIDENT_TOOLS : []),
    ];
    const ops = opts.canReadLogs || opts.canReadIncidents;
    const system = `${BASE}${ops ? `\n\n${OPS_PROMPT}` : ''}\n\n${MODE_PROMPTS[mode]}\n\nRow values: ${this.cfg.allowData ? 'run_query returns up to 50 rows of values.' : 'this project does not share row values with you; run_query returns columns and row counts only. Reason from structure, statistics and counts.'}`;
    const fallbacks = this.cfg.fallbacks && FALLBACK_MODELS.has(this.cfg.model);

    const result: ChatResult = {
      reply: '',
      proposals: [],
      tools: [],
      model: this.cfg.model,
      stop_reason: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
    };

    for (let round = 0; round <= this.cfg.maxToolRounds; round++) {
      const response = await this.client.beta.messages.create({
        model: this.cfg.model,
        max_tokens: 16000,
        system,
        tools,
        messages,
        output_config: { effort: this.cfg.effort },
        // Caches the system prompt, the tools and the conversation so far between rounds.
        cache_control: { type: 'ephemeral' },
        ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
      });
      result.model = response.model;
      result.stop_reason = response.stop_reason;
      result.usage.input_tokens += response.usage.input_tokens;
      result.usage.output_tokens += response.usage.output_tokens;
      result.usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0;
      const text = response.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');
      if (text) result.reply = result.reply ? `${result.reply}\n\n${text}` : text;

      if (response.stop_reason === 'refusal') {
        const category = response.stop_details?.category;
        result.reply = `${result.reply ? `${result.reply}\n\n` : ''}_The model declined to continue${category ? ` (${category})` : ''}. Try rephrasing the request._`;
        return result;
      }
      if (response.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: response.content });
        continue;
      }
      const calls = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      if (response.stop_reason !== 'tool_use' || !calls.length) {
        if (response.stop_reason === 'max_tokens')
          result.reply += '\n\n_The answer was cut off at the length limit; ask a narrower question._';
        return result;
      }
      messages.push({ role: 'assistant', content: response.content });
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const call of calls) {
        let content: string;
        let isError = false;
        try {
          content = await this.runTool(call.name, call.input as Record<string, unknown>, result, opts);
        } catch (e) {
          isError = true;
          // A database error can quote row values: when they aren't shared, only its SQLSTATE goes back.
          content = this.cfg.allowData ? (e as Error).message : redactDbError(e).message;
        }
        result.tools.push({
          name: call.name,
          summary: summarize(call.name, call.input as Record<string, unknown>),
          is_error: isError,
          ...sqlOf(call.name, call.input as Record<string, unknown>),
        });
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: clip(content),
          ...(isError ? { is_error: true } : {}),
        });
      }
      // All results of a turn go back in one message.
      messages.push({ role: 'user', content: results });
    }
    result.reply += '\n\n_Stopped after too many steps; ask a narrower question._';
    return result;
  }

  private async runTool(
    name: string,
    input: Record<string, unknown>,
    result: ChatResult,
    opts: { canTestPolicies: boolean; canAnalyze?: boolean; canReadLogs?: boolean; canReadIncidents?: boolean },
  ): Promise<string> {
    const str = (k: string) => {
      const v = input[k];
      if (typeof v !== 'string' || !v.trim()) throw new Error(`${k} is required`);
      return v;
    };
    switch (name) {
      case 'get_schema': {
        const s = await snapshot(this.db.pool);
        const only = Array.isArray(input.tables)
          ? input.tables.filter((t): t is string => typeof t === 'string')
          : undefined;
        let text = describeSchema(s, only);
        if (input.include_platform === true) {
          const platform = await this.db.query(
            `SELECT table_schema || '.' || table_name AS t, string_agg(column_name || ' ' || data_type, ', ' ORDER BY ordinal_position) AS cols
               FROM information_schema.columns WHERE table_schema IN ('auth', 'storage') GROUP BY 1 ORDER BY 1`,
          );
          text += `\n\nPLATFORM (read-only):\n${platform.rows.map((r) => `${r.t}: ${r.cols}`).join('\n')}`;
        }
        return text;
      }
      case 'run_query': {
        const sql = str('sql').trim().replace(/;\s*$/, '');
        if (splitStatements(sql).length !== 1) throw new Error('Run one statement at a time');
        if (!READ_ONLY_KIND.test(stripComments(sql).trim()))
          throw new Error('Only read-only statements (SELECT, WITH, SHOW, VALUES, EXPLAIN)');
        // Extended protocol: one statement only, so an injected COMMIT can't end the READ ONLY
        // transaction (and with it SET LOCAL ROLE), whatever the splitter made of the text.
        const r = await this.readOnly(async (c) =>
          c.query({ text: sql, rowMode: 'array', queryMode: 'extended' } as pg.QueryConfig),
        );
        const cols = r.fields.map((f) => f.name);
        const rows = r.rows as unknown[][];
        if (!this.cfg.allowData)
          return JSON.stringify({
            columns: cols,
            row_count: r.rowCount ?? rows.length,
            note: 'row values are not shared',
          });
        return JSON.stringify({
          columns: cols,
          rows: rows.slice(0, 50),
          row_count: r.rowCount ?? rows.length,
          truncated: rows.length > 50,
        });
      }
      case 'explain_query': {
        const sql = str('sql').trim().replace(/;\s*$/, '');
        if (splitStatements(sql).length !== 1) throw new Error('Explain one statement at a time');
        if (
          /^\s*(EXPLAIN|BEGIN|COMMIT|ROLLBACK|VACUUM|CREATE|DROP|ALTER|GRANT|REVOKE|TRUNCATE|COPY|DO|CALL|SET|RESET)\b/i.test(
            stripComments(sql),
          )
        )
          throw new Error('Only queries (SELECT, INSERT, UPDATE, DELETE, VALUES) can be explained');
        if (input.analyze === true && opts.canAnalyze === false)
          throw new Error(
            'Explain Analyze runs the query, which needs the sql:write permission; explain without analyze',
          );
        const analyzeIt = input.analyze === true;
        const c = await this.db.connectWithoutSecrets();
        try {
          await c.query(analyzeIt ? 'BEGIN' : 'BEGIN READ ONLY');
          await c.query(`SET LOCAL statement_timeout = '10s'`);
          await c.query('SET LOCAL ROLE service_role');
          const r = await c.query({
            text: `EXPLAIN (${analyzeIt ? 'ANALYZE, BUFFERS, ' : ''}FORMAT JSON) ${sql}`,
            queryMode: 'extended',
          } as pg.QueryConfig);
          const plan = (r.rows[0]['QUERY PLAN'] as Record<string, unknown>[])[0];
          return JSON.stringify({
            insights: planInsights(plan, analyzeIt),
            plan: compactPlan(plan.Plan as PlanNode),
            ...(analyzeIt ? { execution_ms: plan['Execution Time'] } : {}),
          });
        } finally {
          await c.query('ROLLBACK').catch(() => {});
          c.release();
        }
      }
      case 'get_advisor_findings': {
        const found = await analyze(this.db);
        return found.length
          ? found
              .map(
                (f) =>
                  `[${f.level}/${f.category}] ${f.title}${f.detail ? `: ${f.detail}` : ''}${f.sql ? `\n  fix: ${f.sql}` : ''}`,
              )
              .join('\n')
          : 'No findings.';
      }
      case 'get_table_statistics': {
        const table = typeof input.table === 'string' ? input.table : undefined;
        const where = table
          ? `WHERE format('%I.%I', s.schemaname, s.relname) = $1 OR s.schemaname || '.' || s.relname = $1`
          : '';
        const r = await this.db.query(
          `SELECT s.schemaname || '.' || s.relname AS table, s.n_live_tup AS live_rows, s.n_dead_tup AS dead_rows,
                  pg_size_pretty(pg_total_relation_size(s.relid)) AS size, s.seq_scan, s.seq_tup_read, s.idx_scan,
                  s.last_autovacuum, s.last_autoanalyze, s.last_analyze,
                  (SELECT json_agg(json_build_object('index', i.indexrelname, 'scans', i.idx_scan, 'size', pg_size_pretty(pg_relation_size(i.indexrelid))))
                     FROM pg_stat_user_indexes i WHERE i.relid = s.relid) AS indexes
             FROM pg_stat_user_tables s ${where}
            ORDER BY pg_total_relation_size(s.relid) DESC LIMIT 30`,
          table ? [table] : [],
        );
        return JSON.stringify(r.rows);
      }
      case 'test_policies': {
        if (!opts.canTestPolicies) throw new Error('Testing policies is not allowed for this administrator');
        const cases = Array.isArray(input.cases) ? (input.cases as PolicyCase[]) : [];
        const r = await testPolicies(this.db, typeof input.setup === 'string' ? input.setup : '', cases, {
          fromAi: true,
          redactErrors: !this.cfg.allowData,
        });
        return JSON.stringify(r);
      }
      case 'search_logs': {
        if (!opts.canReadLogs) throw new Error('Reading logs is not allowed for this administrator');
        const minutes = Math.min(Math.max(Math.floor(Number(input.minutes) || 60), 1), 10_080);
        const s = (k: string) => (typeof input[k] === 'string' && input[k] ? String(input[k]) : undefined);
        const rows = await searchLogs(this.db, {
          since: new Date(Date.now() - minutes * 60_000).toISOString(),
          service: s('service'),
          level: s('level'),
          status: s('status'),
          q: s('q'),
          request_id: s('request_id'),
          min_duration_ms: typeof input.min_duration_ms === 'number' ? input.min_duration_ms : undefined,
          limit: Math.min(Math.max(Math.floor(Number(input.limit) || 30), 1), 100),
        });
        return rows.length
          ? JSON.stringify(rows.map(logForModel))
          : `No log entries in the last ${minutes} minutes match.`;
      }
      case 'get_trace': {
        if (!opts.canReadLogs) throw new Error('Reading traces is not allowed for this administrator');
        const t = await traceView(this.db, str('id').slice(0, 100));
        const sql = (v: unknown) =>
          typeof v === 'string' ? (this.cfg.allowData ? scrub(v) : stripLiterals(scrub(v))) : v;
        return JSON.stringify({
          trace_id: t.trace_id,
          spans: t.spans.map((x: Record<string, any>) => ({
            span_id: x.span_id,
            parent_id: x.parent_id,
            name: scrub(String(x.name)),
            service: x.service,
            start_at: x.start_at,
            duration_ms: x.duration_ms,
            status: x.status,
            attrs: spanAttrs(x.attrs ?? {}, sql),
          })),
          logs: t.logs.map(logForModel),
        });
      }
      case 'list_error_groups': {
        if (!opts.canReadLogs) throw new Error('Reading errors is not allowed for this administrator');
        const r = await this.db.query(
          `SELECT fingerprint, source, title, culprit, service, status, count::int, first_seen, last_seen,
                  last_trace_id, regressed_at, regressions
             FROM bauta.error_groups WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR source = $2)
            ORDER BY last_seen DESC LIMIT 50`,
          [
            typeof input.status === 'string' ? input.status : null,
            typeof input.source === 'string' ? input.source : null,
          ],
        );
        // Titles were scrubbed when captured; scrubbed again in case the rules have grown since.
        return r.rows.length
          ? JSON.stringify(
              r.rows.map((g) => ({ ...g, title: scrub(String(g.title)), culprit: scrub(String(g.culprit ?? '')) })),
            )
          : 'No error groups.';
      }
      case 'list_incidents': {
        if (!opts.canReadIncidents) throw new Error('Reading incidents is not allowed for this administrator');
        const state = input.state === 'firing' || input.state === 'resolved' ? input.state : null;
        const r = await this.db.query(
          `SELECT i.id, i.rule_name AS rule, r.kind, i.severity, r.threshold,
                  CASE WHEN i.resolved_at IS NULL THEN 'firing' ELSE 'resolved' END AS state,
                  i.started_at, i.resolved_at, i.peak_value, i.last_value, i.message, i.silenced,
                  i.acknowledged_at, i.acknowledged_by IS NOT NULL AS acknowledged, i.assignee IS NOT NULL AS assigned,
                  i.runbook_url, (SELECT jsonb_agg(n->'text') FROM jsonb_array_elements(coalesce(i.notes, '[]'::jsonb)) n) AS notes
             FROM bauta.alert_incidents i LEFT JOIN bauta.alert_rules r ON r.id = i.rule_id
            WHERE $1::text IS NULL OR ($1 = 'firing') = (i.resolved_at IS NULL) ORDER BY i.started_at DESC LIMIT $2`,
          [state, Math.min(Math.max(Math.floor(Number(input.limit) || 20), 1), 50)],
        );
        return r.rows.length
          ? JSON.stringify(
              r.rows.map((i) => ({
                ...i,
                notes: (i.notes ?? []).map((n: unknown) => scrub(String(n ?? '')).slice(0, 1000)),
              })),
            )
          : 'No incidents.';
      }
      case 'propose_change': {
        const p: Proposal = { title: str('title').slice(0, 200), sql: str('sql'), explanation: str('explanation') };
        const risk = checkStatements(p.sql);
        result.proposals.push(p);
        const warnings = risk.flatMap((s) => s.warnings);
        return `Proposed to the administrator.${warnings.length ? ` The risk checker notes: ${warnings.join('; ')}` : ''}`;
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  private async readOnly<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    // No vault key on this connection: service_role may read vault.decrypted_secrets.
    const c = await this.db.connectWithoutSecrets();
    try {
      await c.query('BEGIN READ ONLY');
      await c.query(`SET LOCAL statement_timeout = '5s'`);
      // As service_role, not the owner: it reads every app table (RLS bypassed) but not
      // BautaBase's own schema (keys, sessions, tokens), and can't use superuser functions
      // such as pg_read_file.
      await c.query('SET LOCAL ROLE service_role');
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  }
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Filter?: string;
  'Index Cond'?: string;
  'Plan Rows'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Actual Total Time'?: number;
  'Total Cost'?: number;
  Plans?: PlanNode[];
}

/** The plan as indented lines: enough for the model, much smaller than the JSON. */
function compactPlan(n: PlanNode, depth = 0): string {
  const parts = [
    n['Node Type'],
    n['Relation Name'] ? `on ${n['Relation Name']}` : '',
    n['Index Name'] ? `using ${n['Index Name']}` : '',
    n['Index Cond'] ? `cond ${n['Index Cond']}` : '',
    n.Filter ? `filter ${n.Filter}` : '',
    `est ${n['Plan Rows']} rows`,
    n['Actual Rows'] !== undefined
      ? `actual ${n['Actual Rows']} rows x${n['Actual Loops']} in ${n['Actual Total Time']} ms`
      : `cost ${n['Total Cost']}`,
  ].filter(Boolean);
  return [`${'  '.repeat(depth)}${parts.join(' ')}`, ...(n.Plans ?? []).map((c) => compactPlan(c, depth + 1))].join(
    '\n',
  );
}

/** The SQL a tool call ran, for the audit entry (capped). */
/** A log entry as the model sees it: no IP, user agent, user id or data fields; secrets scrubbed. */
function logForModel(l: Record<string, any>) {
  return {
    at: l.at,
    service: l.service,
    level: l.level,
    event: l.event,
    method: l.method ?? undefined,
    route: l.route ?? undefined,
    path: l.path ? scrub(String(l.path)) : undefined,
    status: l.status ?? undefined,
    duration_ms: l.duration_ms ?? undefined,
    request_id: l.request_id ?? undefined,
    trace_id: l.trace_id ?? undefined,
    role: l.role ?? undefined,
    message: l.message ? scrub(String(l.message)).slice(0, 2000) : undefined,
  };
}

/** Span attributes for the model: SQL through `sql`, other strings scrubbed, nothing personal. */
function spanAttrs(a: Record<string, unknown>, sql: (v: unknown) => unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) {
    if (/^(ip|user_id|user_agent|user|email|phone)$/i.test(k)) continue;
    if (k === 'sql' || k === 'statement') out[k] = sql(v);
    else if (k === 'slowest' && Array.isArray(v))
      out[k] = v.map((q: { sql?: unknown; ms?: unknown }) => ({ sql: sql(q?.sql), ms: q?.ms }));
    else if (typeof v === 'string') out[k] = scrub(v).slice(0, 1000);
    else if (Array.isArray(v)) out[k] = v.slice(0, 20).map((x) => (typeof x === 'string' ? scrub(x) : x));
    else out[k] = v;
  }
  return out;
}

function sqlOf(name: string, input: Record<string, unknown>): { sql?: string } {
  const cap = (s: string) => s.slice(0, 4000);
  if ((name === 'run_query' || name === 'explain_query') && typeof input.sql === 'string')
    return { sql: cap(input.sql) };
  if (name === 'test_policies') {
    const cases = Array.isArray(input.cases) ? (input.cases as { sql?: unknown }[]) : [];
    const text = [typeof input.setup === 'string' ? input.setup : '', ...cases.map((c) => String(c?.sql ?? ''))]
      .filter(Boolean)
      .join(';\n');
    return text ? { sql: cap(text) } : {};
  }
  return {};
}

function summarize(name: string, input: Record<string, unknown>): string {
  const one = (s: unknown) =>
    String(s ?? '')
      .replace(/\s+/g, ' ')
      .slice(0, 140);
  switch (name) {
    case 'run_query':
    case 'explain_query':
      return one(input.sql);
    case 'get_schema':
      return Array.isArray(input.tables) ? input.tables.join(', ') : 'all tables';
    case 'test_policies':
      return `${Array.isArray(input.cases) ? input.cases.length : 0} cases`;
    case 'propose_change':
      return one(input.title);
    case 'get_table_statistics':
      return one(input.table ?? 'largest tables');
    case 'search_logs':
      return one(
        [input.service, input.level, input.status, input.q, `${input.minutes ?? 60} min`].filter(Boolean).join(' · '),
      );
    case 'get_trace':
      return one(input.id);
    case 'list_error_groups':
      return one(input.status ?? 'all');
    case 'list_incidents':
      return one(input.state ?? 'all');
    default:
      return '';
  }
}
