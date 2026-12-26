# AI assistants and AI agents

BautaBase works with AI in two ways:

- **The assistant** in Studio answers questions about your database and helps change it. It uses Claude and reads your actual schema, statistics and query plans.
- **The MCP server** lets the AI coding agents you already use (Claude Code, Cursor, VS Code and others) inspect and work on the project.

Neither can change your database without a person. The assistant only proposes SQL. Over MCP, writes stay off unless you allow them, and then still need a token with `sql:write`.

The design is [design 10](roadmap/designs/10-ai-graphql-branches.md).

## The assistant

Turn it on by setting `AI_API_KEY` (an Anthropic API key) on the server. It then appears in Studio as **Assistant**, with seven modes:

| Mode            | What it does                                                                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask             | Answers questions about the database: structure, data, performance, security                                                                                                            |
| SQL             | Writes queries from a description, explains and fixes queries, makes them faster. It can use the query in your SQL editor (_Ask AI_ there)                                              |
| Security review | Reviews row level security, exposed tables, `SECURITY DEFINER` functions, views that bypass RLS, and broad grants. Findings come ordered by risk, with fixes                            |
| Policy builder  | Turns a description ("users read their own notes; team members read the team's") into RLS policies, **proves them with test cases** before proposing them, and shows each case's result |
| Schema design   | Designs tables, keys, constraints, indexes and policies that fit your schema, as one migration                                                                                          |
| Documentation   | Describes tables and columns as `COMMENT ON` statements, and gives a readable summary                                                                                                   |
| Performance     | Explains plans (`EXPLAIN ANALYZE`, rolled back), reads the advisor and statistics, and proposes indexes or rewrites with their cost                                                     |

Conversations are saved per person. **Past conversations** lists them; each has its own link (`#/assistant/chat/<id>`) and can be deleted. Nobody else can open yours. `GET /admin/v1/ai/chats`, `GET/PUT/DELETE /admin/v1/ai/chats/{id}`.

### How it works

The assistant runs a tool loop on the Claude Messages API. It can call these tools:

- `get_schema`: tables, columns, keys, indexes, policies, triggers, views, functions and types;
- `run_query`: one read-only statement, in a read-only transaction, 5-second timeout, at most 50 rows;
- `explain_query`;
- `get_advisor_findings`;
- `get_table_statistics`;
- in the policy builder only, `test_policies`;
- `propose_change`;
- for administrators with `logs:read`: `search_logs` (the last 1 minute to 7 days, at most 100 entries), `get_trace` (by trace or request id) and `list_error_groups`;
- for administrators with `metrics:read`: `list_incidents`.

The operations tools only read. They let it answer "why is the API failing?" from the failing requests, their traces into the database, the error groups and the alerts that fired, and tie those to the schema and indexes. Before anything goes to the model, IP addresses, user agents, user ids, assignees and log data fields are left out, and secrets (tokens, API keys, passwords in URLs) are removed from messages, paths and notes. When row values are not shared, string and number literals are also removed from the SQL in traces (`WHERE email = '?'`).

**Changes are proposals.** Each one shows the SQL with a _Review & run…_ button. That opens the same review as every change in Studio: risk check, preview on a copy or live (rolled back), then run.

**What it can read.** Queries run as `service_role`, so they see app tables (RLS bypassed). They can't reach BautaBase's own schema (keys, sessions, tokens) or superuser functions such as `pg_read_file`.

**What it sends to the provider.** It sends your questions and the schema, and what the operations tools return (above). By default it never sends row values: `run_query` returns the column names and row count only. `AI_ALLOW_DATA=true` lets it see up to 50 rows per query.

**Costs and records.** Each person gets at most 60 assistant requests an hour. Each request is recorded in the audit log, as the tools used and the proposals made, not the conversation.

**Permissions.**

- The assistant needs `sql:read`. It offers the log, trace and error tools only with `logs:read`, and incidents only with `metrics:read`, as in Studio.
- The policy builder needs `sql:owner`, because its tests run setup SQL as the owner, inside a transaction that is always rolled back.

| Variable             | Default           | Meaning                                                                  |
| -------------------- | ----------------- | ------------------------------------------------------------------------ |
| `AI_API_KEY`         |                   | An Anthropic API key (or `ANTHROPIC_API_KEY`); without it, AI is off     |
| `AI_MODEL`           | `claude-opus-5-5` | The model                                                                |
| `AI_EFFORT`          | `medium`          | `low`, `medium`, `high`, `xhigh` or `max`: depth against speed and cost  |
| `AI_ALLOW_DATA`      | `false`           | Let the assistant see row values (up to 50 per query)                    |
| `AI_FALLBACKS`       | `true`            | If the model declines a request, retry on a fallback model (server-side) |
| `AI_MAX_TOOL_ROUNDS` | `12`              | Tool calls per answer                                                    |
| `AI_BASE_URL`        |                   | Another endpoint for the Messages API (a proxy, or a test server)        |

API: `POST /admin/v1/ai/chat {messages: [{role, content}], mode, context: {sql, table}}` returns `{reply, proposals, tools, usage}`.

### Testing policies without AI

`POST /admin/v1/database/policies/test` is the tester the policy builder uses, and you can call it directly. It needs `sql:owner`. It runs:

- **setup SQL:** policies, RLS, grants, functions and test rows. Only those kinds of statement are allowed; transaction control, `COPY`, extensions and system settings are refused.
- **cases:** each one statement, run as `anon`, `authenticated` (with a user id and claims) or `service_role`, with the same claims the REST API sets.

Everything runs in one transaction that is always rolled back. The result says what each case could do: rows returned or affected, or the error. With `expect` (`"2 rows"`, `"denied"`, `"allowed"`), it also says whether that matched.

```json
{
  "setup": "ALTER TABLE notes ENABLE ROW LEVEL SECURITY; CREATE POLICY own ON notes FOR SELECT TO authenticated USING (owner = auth.uid());",
  "cases": [
    { "name": "owner", "role": "authenticated", "user_id": "…", "sql": "select * from notes", "expect": "1 rows" },
    { "name": "anon", "role": "anon", "sql": "select * from notes", "expect": "0 rows" }
  ]
}
```

## The MCP server

`POST /mcp` speaks the Model Context Protocol over Streamable HTTP (JSON-RPC; protocol versions 2025-06-18, 2025-03-26 and 2024-11-05). Agents authenticate with an access token (`Authorization: Bearer stp_pat_…`).

To set it up, go to Studio → **Connect → AI agents (MCP)**. It creates a read-only token and shows the configuration for Claude Code, Cursor, VS Code and other clients. Claude.ai, ChatGPT, fx and omp need no token: they sign in through Studio with OAuth (see [Sign-in for AI apps](api-access.md#sign-in-for-ai-apps-mcp)), and Connect lists the steps for each. Each client gets its own documented format: Factory, Antigravity, Devin Desktop, Kimi Code, Grok Build and Warp connect over HTTP directly; only Claude Desktop and Kiro go through the `mcp-remote` bridge. For example, with Claude Code:

```bash
claude mcp add --transport http --scope project bauta https://api.example.com/mcp --header "Authorization: Bearer ${BAUTA_MCP_TOKEN}"
```

**Tools**

| Tool                                          | Does                                              | Needs                                                                                                            |
| --------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `list_tables`, `get_schema`                   | The schema                                        | `project:read`                                                                                                   |
| `execute_sql`                                 | SQL; read-only unless `read_only: false`          | `sql:read` (`sql:write` and `MCP_ALLOW_WRITES` to write; without `sql:owner` it runs as the restricted SQL role) |
| `check_sql`                                   | The risk of SQL, without running it               | `project:read`                                                                                                   |
| `explain_query`                               | A plan (analyze rolls back)                       | `sql:read`                                                                                                       |
| `list_migrations`                             | Applied migrations                                | `project:read`                                                                                                   |
| `apply_migration`                             | Apply a migration; dangerous ones are refused     | `sql:owner`, offered only with `MCP_ALLOW_WRITES`                                                                |
| `get_advisors`                                | The advisor's open findings                       | `metrics:read`                                                                                                   |
| `get_logs`                                    | Recent logs                                       | `logs:read`                                                                                                      |
| `generate_typescript_types`                   | Types for `@bauta/client`                         | `project:read`                                                                                                   |
| `get_project_config`                          | URL, public key, connection strings (no password) | `project:read`                                                                                                   |
| `list_edge_functions`, `list_storage_buckets` |                                                   | `functions:read`, `storage:read`                                                                                 |

**Prompts.** The server also offers four prompts, which are recipes for safe work on BautaBase: `add_table`, `secure_tables`, `debug_slow_query` and `write_migration`.

**Permission controls.** Each tool call is an internal request made with the agent's own token, so the same rules apply as for any client:

- **permissions:** a tool the token can't use answers `403` and says why;
- **audit:** every action is in the audit log;
- **limits:** rate limits and the risk gates still apply.

Two more protections:

- **Writes are off by default:** `MCP_ALLOW_WRITES=false` hides `apply_migration` and refuses `execute_sql` writes.
- **Browsers can't drive it:** cross-origin requests are refused, as protection against DNS rebinding.

`MCP_ENABLED=false` turns the server off.

## Instructions for coding agents

Studio → Connect also shows an `AGENTS.md` (or `CLAUDE.md`, `.cursorrules`) for your repository. It tells coding agents how to use BautaBase safely:

- only the public key in client code;
- row level security on every table;
- schema changes as migrations;
- destructive SQL reviewed by a person.
