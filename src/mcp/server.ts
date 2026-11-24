import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { describeSchema } from '../ai/assistant.js';
import type { Snapshot } from '../schema/catalog.js';
import { VERSION } from '../version.js';

/**
 * The MCP server (design 10): AI coding agents (Claude Code, Cursor, VS Code, ...) connect over
 * MCP's Streamable HTTP transport at /mcp with an access token, and get tools to inspect and work
 * on the project: schema, read-only SQL, plans, migrations, advisors, logs, types, functions,
 * storage.
 *
 * Every tool call is an internal request to the admin API made with the caller's own credentials,
 * so a token's permissions, the audit log, rate limits and the risk gates apply exactly as for
 * any other client. Tools that change the database are only offered with MCP_ALLOW_WRITES=true,
 * and then still need the token's sql:write; dangerous migrations are refused as everywhere.
 */

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_TEXT = 60_000;

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; title: string };
  write?: boolean;
  /** The internal request this tool makes, and how to present its answer. */
  run: (args: Record<string, unknown>) => {
    method: 'GET' | 'POST';
    url: string;
    body?: unknown;
    format?: (j: unknown) => string;
  };
}

const obj = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});
const s = (v: unknown, name: string) => {
  if (typeof v !== 'string' || !v.trim()) throw new ApiError(400, `${name} is required`);
  return v;
};

export const TOOLS: Tool[] = [
  {
    name: 'list_tables',
    description:
      'List the tables (with row estimates and whether row level security is on), views and functions of the database.',
    inputSchema: obj(),
    annotations: { title: 'List tables', readOnlyHint: true },
    run: () => ({
      method: 'GET',
      url: '/admin/v1/database/snapshot',
      format: (j) => {
        const sn = j as Snapshot;
        return (
          [
            ...sn.tables.map(
              (t) =>
                `table ${t.schema}.${t.name} (~${t.rows} rows, RLS ${t.rls ? 'on' : 'OFF'}, ${t.policies.length} policies)`,
            ),
            ...sn.views.map((v) => `view ${v.schema}.${v.name}`),
            ...sn.functions.map((f) => `function ${f.schema}.${f.name}(${f.args})`),
          ].join('\n') || 'No tables yet.'
        );
      },
    }),
  },
  {
    name: 'get_schema',
    description:
      'The schema of some or all tables: columns, types, keys, foreign keys, indexes, row level security policies and triggers; plus views, functions and enums.',
    inputSchema: obj({
      tables: { type: 'array', items: { type: 'string' }, description: 'schema.table names; default all' },
    }),
    annotations: { title: 'Describe the schema', readOnlyHint: true },
    run: (a) => ({
      method: 'GET',
      url: '/admin/v1/database/snapshot',
      format: (j) => describeSchema(j as Snapshot, Array.isArray(a.tables) ? (a.tables as string[]) : undefined),
    }),
  },
  {
    name: 'execute_sql',
    description:
      'Run SQL against the database. Read-only by default (one statement, in a read-only transaction). Writes are only possible when the server allows them for MCP (MCP_ALLOW_WRITES) and the token has sql:write; prefer apply_migration for schema changes.',
    inputSchema: obj({ query: { type: 'string' }, read_only: { type: 'boolean', description: 'Default true' } }, [
      'query',
    ]),
    annotations: { title: 'Run SQL', readOnlyHint: false, destructiveHint: true },
    run: (a) => ({
      method: 'POST',
      url: '/admin/v1/sql',
      body: { query: s(a.query, 'query'), read_only: a.read_only !== false },
    }),
  },
  {
    name: 'check_sql',
    description:
      'Rate SQL statements as safe, caution or danger, with the reasons (destructive, locking, security), without running them.',
    inputSchema: obj({ sql: { type: 'string' } }, ['sql']),
    annotations: { title: 'Check SQL risk', readOnlyHint: true },
    run: (a) => ({ method: 'POST', url: '/admin/v1/database/check', body: { sql: s(a.sql, 'sql') } }),
  },
  {
    name: 'explain_query',
    description:
      'The execution plan of a query with insights. analyze=true runs it in a transaction that is rolled back.',
    inputSchema: obj({ query: { type: 'string' }, analyze: { type: 'boolean' } }, ['query']),
    annotations: { title: 'Explain a query', readOnlyHint: true },
    run: (a) => ({
      method: 'POST',
      url: '/admin/v1/database/explain',
      body: { query: s(a.query, 'query'), analyze: a.analyze === true },
    }),
  },
  {
    name: 'list_migrations',
    description: 'Applied migrations: name, when, by whom, and whether they can be rolled back.',
    inputSchema: obj(),
    annotations: { title: 'List migrations', readOnlyHint: true },
    run: () => ({ method: 'GET', url: '/admin/v1/migrations' }),
  },
  {
    name: 'apply_migration',
    description:
      'Apply a migration (name NNNN_description.sql) in a transaction, recorded like the CLI does. Migrations that drop data or disable row level security are refused. Also add the file to stopalava/migrations in the repository so environments stay in sync.',
    inputSchema: obj(
      {
        name: { type: 'string' },
        sql: { type: 'string' },
        down: { type: 'string', description: 'SQL that undoes it (optional)' },
      },
      ['name', 'sql'],
    ),
    annotations: { title: 'Apply a migration', readOnlyHint: false, destructiveHint: true },
    write: true,
    run: (a) => ({
      method: 'POST',
      url: '/admin/v1/migrations',
      body: {
        migrations: [
          { name: s(a.name, 'name'), sql: s(a.sql, 'sql'), ...(typeof a.down === 'string' ? { down: a.down } : {}) },
        ],
      },
    }),
  },
  {
    name: 'get_advisors',
    description:
      'The database advisor’s findings (performance, schema, security, configuration), each with a suggested fix.',
    inputSchema: obj(),
    annotations: { title: 'Advisor findings', readOnlyHint: true },
    run: () => ({
      method: 'GET',
      url: '/admin/v1/database/advisor',
      format: (j) =>
        (
          (
            j as {
              findings: {
                level: string;
                category: string;
                title: string;
                detail?: string;
                sql?: string;
                resolved_at: string | null;
                dismissed_at: string | null;
              }[];
            }
          ).findings ?? []
        )
          .filter((f) => !f.resolved_at && !f.dismissed_at)
          .map(
            (f) =>
              `[${f.level}/${f.category}] ${f.title}${f.detail ? `: ${f.detail}` : ''}${f.sql ? `\n  fix: ${f.sql}` : ''}`,
          )
          .join('\n') || 'No open findings.',
    }),
  },
  {
    name: 'get_logs',
    description:
      'Recent log entries across services (api, auth, storage, functions, realtime, security, system), newest first.',
    inputSchema: obj({
      service: { type: 'string' },
      level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'] },
      q: { type: 'string', description: 'Text search' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    }),
    annotations: { title: 'Read logs', readOnlyHint: true },
    run: (a) => {
      const p = new URLSearchParams();
      for (const k of ['service', 'level', 'q']) if (typeof a[k] === 'string') p.set(k, a[k] as string);
      p.set('limit', String(Math.min(200, Number(a.limit) || 50)));
      return { method: 'GET', url: `/admin/v1/logs?${p}` };
    },
  },
  {
    name: 'generate_typescript_types',
    description: 'TypeScript types for the database (Database, Tables<...>, Enums), for @stopalava/client.',
    inputSchema: obj(),
    annotations: { title: 'Generate TypeScript types', readOnlyHint: true },
    run: () => ({ method: 'GET', url: '/rest/v1/_types' }),
  },
  {
    name: 'get_project_config',
    description:
      'How apps connect: the API URL, the public (anon) key, the exposed schemas, and database connection strings (without the password).',
    inputSchema: obj(),
    annotations: { title: 'Project configuration', readOnlyHint: true },
    run: () => ({ method: 'GET', url: '/admin/v1/connect' }),
  },
  {
    name: 'list_edge_functions',
    description: 'Deployed Edge Functions with their settings.',
    inputSchema: obj(),
    annotations: { title: 'List Edge Functions', readOnlyHint: true },
    run: () => ({ method: 'GET', url: '/admin/v1/functions' }),
  },
  {
    name: 'list_storage_buckets',
    description: 'Storage buckets with their limits and whether they are public.',
    inputSchema: obj(),
    annotations: { title: 'List storage buckets', readOnlyHint: true },
    run: () => ({ method: 'GET', url: '/storage/v1/bucket' }),
  },
];

/** Recipes for agents (MCP prompts): safe ways to do common work on Stopalava. */
export const PROMPTS: {
  name: string;
  description: string;
  arguments: { name: string; description: string; required: boolean }[];
  text: (a: Record<string, string>) => string;
}[] = [
  {
    name: 'add_table',
    description: 'Add a table with row level security, policies, indexes and a migration',
    arguments: [{ name: 'description', description: 'What the table holds and who may use it', required: true }],
    text: (a) => `Add a table to this Stopalava project: ${a.description}

1. Call get_schema to see the existing tables, naming and key conventions.
2. Write a migration: the table (bigint identity or uuid primary key, timestamptz times, NOT NULL where it should be), foreign keys with an index each, ENABLE ROW LEVEL SECURITY, policies for each operation the app needs (usually comparing an owner column with auth.uid()), and GRANTs to authenticated (and anon only if signed-out users need it).
3. Check it with check_sql and fix anything rated danger.
4. Save it as stopalava/migrations/NNNN_<description>.sql (the next number), with a .down.sql that undoes it, and apply it with \`stopalava migration up\` (or apply_migration when allowed).
5. Regenerate types with generate_typescript_types.`,
  },
  {
    name: 'secure_tables',
    description: 'Review row level security and fix exposed tables',
    arguments: [],
    text: () => `Review this project's row level security.

1. Call list_tables and get_advisors; note every table with RLS off and every security finding.
2. For each exposed table, read its schema and policies (get_schema) and decide who should read and write which rows.
3. Write the fixes (ENABLE ROW LEVEL SECURITY, policies, narrower GRANTs, SET search_path on SECURITY DEFINER functions) as one migration; check it with check_sql.
4. Explain each change and what an app user could do before and after. Do not apply changes without the developer's confirmation.`,
  },
  {
    name: 'debug_slow_query',
    description: 'Find out why a query is slow and fix it',
    arguments: [{ name: 'query', description: 'The slow SQL', required: true }],
    text: (a) => `This query is slow:

\`\`\`sql
${a.query}
\`\`\`

1. Call explain_query with analyze=true (it rolls back) and read where the time goes.
2. Check the tables' indexes with get_schema and the advisor's findings with get_advisors.
3. Propose the smallest fix: an index (CREATE INDEX CONCURRENTLY, in a migration marked -- stopalava:no-transaction), a rewrite, or ANALYZE. Show the expected plan change.`,
  },
  {
    name: 'write_migration',
    description: 'Turn a schema change into a reviewed migration',
    arguments: [{ name: 'change', description: 'The change to make', required: true }],
    text: (a) => `Make this schema change as a migration: ${a.change}

Read the schema first (get_schema). Write the SQL with safe forms (ADD COLUMN with a default is cheap; CREATE INDEX CONCURRENTLY in a separate no-transaction migration; NOT VALID foreign keys then VALIDATE), check it with check_sql, write a .down.sql, and save it in stopalava/migrations. Explain the locking and data risks before it is applied.`,
  },
];

export function mcpRoutes(app: FastifyInstance, ctx: Ctx) {
  const { cfg } = ctx;
  const tools = () => TOOLS.filter((t) => !t.write || cfg.mcp.allowWrites);

  /** A tool's internal request, made with the caller's credentials. */
  async function callTool(req: FastifyRequest, name: string, args: Record<string, unknown>) {
    const tool = tools().find((t) => t.name === name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${name}`);
    let spec;
    try {
      spec = tool.run(args ?? {});
    } catch (e) {
      return { content: [{ type: 'text', text: (e as Error).message }], isError: true };
    }
    if (
      tool.name === 'execute_sql' &&
      (spec.body as { read_only: boolean }).read_only === false &&
      !cfg.mcp.allowWrites
    )
      return {
        content: [
          {
            type: 'text',
            text: 'Writes over MCP are turned off on this server (MCP_ALLOW_WRITES). Use read_only queries, or propose the SQL to the developer.',
          },
        ],
        isError: true,
      };
    const headers: Record<string, string> = {};
    for (const h of [
      'authorization',
      'apikey',
      'x-forwarded-for',
      'x-forwarded-proto',
      'x-forwarded-host',
      'user-agent',
    ])
      if (typeof req.headers[h] === 'string') headers[h] = req.headers[h] as string;
    headers['x-stopalava-via'] = 'mcp';
    const res = await app.inject({
      method: spec.method,
      url: spec.url,
      headers,
      remoteAddress: req.ip,
      ...(spec.body !== undefined ? { payload: spec.body as object } : {}),
    });
    let parsed: unknown = res.body;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      /* text */
    }
    if (res.statusCode >= 400) {
      const msg = (parsed as { message?: string })?.message ?? res.body;
      return { content: [{ type: 'text', text: `${res.statusCode}: ${msg}` }], isError: true };
    }
    let text = spec.format
      ? spec.format(parsed)
      : typeof parsed === 'string'
        ? parsed
        : JSON.stringify(parsed, null, 1);
    // A SQL error comes back as a 200 with an error object.
    const sqlError = (parsed as { error?: { message: string } })?.error;
    if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n… (truncated)`;
    return { content: [{ type: 'text', text }], isError: Boolean(sqlError) };
  }

  async function handle(
    req: FastifyRequest,
    msg: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> },
  ) {
    if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') throw new RpcError(-32600, 'Invalid request');
    const p = msg.params ?? {};
    switch (msg.method) {
      case 'initialize': {
        const asked = String(p.protocolVersion ?? '');
        return {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: { name: 'stopalava', title: 'Stopalava', version: VERSION },
          instructions:
            'Tools for this Stopalava project (PostgreSQL with a REST API, auth, storage and Edge Functions). Read the schema before writing SQL; keep schema changes in migrations under stopalava/migrations; every API table needs row level security; never put the service key in client code.',
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return {
          tools: tools().map(({ name, description, inputSchema, annotations }) => ({
            name,
            description,
            inputSchema,
            annotations,
          })),
        };
      case 'tools/call':
        return callTool(req, String(p.name ?? ''), (p.arguments ?? {}) as Record<string, unknown>);
      case 'prompts/list':
        return {
          prompts: PROMPTS.map(({ name, description, arguments: args }) => ({ name, description, arguments: args })),
        };
      case 'prompts/get': {
        const pr = PROMPTS.find((x) => x.name === p.name);
        if (!pr) throw new RpcError(-32602, `Unknown prompt: ${String(p.name)}`);
        const args = (p.arguments ?? {}) as Record<string, string>;
        for (const a of pr.arguments)
          if (a.required && !args[a.name]) throw new RpcError(-32602, `Missing argument: ${a.name}`);
        return {
          description: pr.description,
          messages: [{ role: 'user', content: { type: 'text', text: pr.text(args) } }],
        };
      }
      default:
        throw new RpcError(-32601, `Method not found: ${msg.method}`);
    }
  }

  app.post('/mcp', async (req, reply) => {
    if (!cfg.mcp.enabled) throw new ApiError(404, 'The MCP server is turned off (MCP_ENABLED=false)', 'not_found');
    // DNS rebinding: a browser page must not drive this endpoint with someone's local credentials.
    const origin = req.headers.origin;
    if (origin) {
      let host: string | undefined;
      try {
        host = new URL(origin).host;
      } catch {
        host = undefined;
      }
      if (host !== req.headers.host)
        throw new ApiError(403, 'Cross-origin MCP requests are not allowed', 'forbidden_origin');
    }
    await requireService(ctx, req);
    const body = req.body as unknown;
    const one = async (m: { id?: string | number | null }) => {
      const isNotification = m?.id === undefined || m?.id === null;
      try {
        const result = await handle(req, m as never);
        return isNotification ? null : { jsonrpc: '2.0', id: m.id, result };
      } catch (e) {
        if (isNotification) return null;
        const err =
          e instanceof RpcError ? e : new RpcError(e instanceof ApiError ? -32602 : -32603, (e as Error).message);
        return { jsonrpc: '2.0', id: m.id, error: { code: err.code, message: err.message } };
      }
    };
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(one))).filter(Boolean);
      return out.length ? reply.send(out) : reply.code(202).send();
    }
    const r = await one(body as never);
    return r ? reply.send(r) : reply.code(202).send();
  });

  // This server answers each request directly: no server-to-client stream, no sessions.
  const notAllowed = async (_req: FastifyRequest, reply: import('fastify').FastifyReply) =>
    reply
      .code(405)
      .header('allow', 'POST')
      .send({ error: 'method_not_allowed', message: 'POST JSON-RPC messages to /mcp' });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}

class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}
