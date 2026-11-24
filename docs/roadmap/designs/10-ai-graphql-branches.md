# Design 10: AI, GraphQL, branches, and Supabase compatibility

Register items: ECO-06 to ECO-10 (AI assistants), X-05, X-06, ST-SQL-13, DEV-15, DEV-16, ST-CONN-08 (MCP and AI agents), ECO-22, DB-05 (GraphQL), DB-23, DB-24, ST-ORG-13, X-19 (vault and queues), ST-ORG-12 and X-10 (branches, partial), ECO-01, ECO-03, ECO-21 (Supabase compatibility), DEV-11, DEV-12, DEV-18, DEV-19, DEV-21 (templates, CI and SSR). The guides are [ai.md](../../ai.md), [api.md](../../api.md#graphql-graphqlv1), [database.md](../../database.md#branches), [cli.md](../../cli.md) and [supabase-comparison.md](../../supabase-comparison.md).

## Goal

> Let AI help without letting it act alone. Give teams the APIs and workflows they expect from Supabase (GraphQL, branches, vault, queues), and prove that a Supabase app moves over unchanged.

## 1. The assistant

**One loop, seven modes.**

- **Shared loop:** every mode uses the same manual tool loop on the Messages API (`src/ai/assistant.ts`). A mode is a system prompt plus a tool subset; the policy builder alone gets `test_policies`.
- **Request settings:**
  - model `claude-opus-5-5`, with adaptive thinking and `effort` from config;
  - the system prompt and tools are cached;
  - server-side fallbacks on models that support them, so a declined request is retried rather than failed.
- **Ending:** the loop stops on `end_turn`, a refusal (reported as such), `max_tokens` (the partial answer is returned and marked), or after `AI_MAX_TOOL_ROUNDS`. `pause_turn` is continued.

**Read-only by construction.** The tools can't change anything:

- `run_query` runs in a `READ ONLY` transaction as `service_role`, with a 5-second timeout and 50 rows;
- `explain_query` with analyze runs in a transaction that is rolled back;
- the platform schema isn't granted to `service_role`, so keys and sessions are out of reach whatever the model writes.

Changes leave only through `propose_change`. Studio renders each proposal with the same review dialog (risk check, preview, run) that every other change uses, so a person always runs it.

**Data stays home by default.** Schema, plans and counts are enough for nearly every question, so row values are replaced by a count unless `AI_ALLOW_DATA` is set. The audit log records which tools ran and what was proposed, not the conversation.

**Proving policies.** The policy builder must test before it proposes. `testPolicies`:

- runs the setup and each case in one transaction that is always rolled back, each case in a savepoint, under `SET LOCAL ROLE` and the same JWT claims the REST API sets;
- uses an allow-list for setup (policies, functions, RLS, grants, DML, comments), so a test can't escape the transaction, read files or change settings.

The tester is an endpoint in its own right, so people can use it without AI.

## 2. MCP

**Each tool is an API request.** `/mcp` is a thin JSON-RPC layer: each tool call becomes an internal `app.inject` request to an existing admin route, with the caller's own `Authorization` header. Scopes, the audit log, rate limits and the risk gates therefore apply exactly as they do for any client, with no second permission model to keep in sync.

**Writes need two switches:** `MCP_ALLOW_WRITES` and a token with `sql:write`. Until both are set, `apply_migration` isn't even listed.

**Browsers can't use it.** Cross-origin requests are refused, so a web page can't reach a local server through DNS rebinding.

**Setup takes one click.** Studio → Connect creates a read-only token and shows the configuration for each client.

## 3. GraphQL

**Shape.** The schema copies pg_graphql's: collections, edges, cursors, `nodeId`, and `atMost` on mutations. Supabase users' queries and tools (codegen, Apollo, urql) work unchanged.

**Built from the REST cache.** The schema is generated from the same schema cache REST uses, and rebuilt when the cache's version changes.

**How it runs.**

- **SQL:** resolvers compile to parameterised SQL, with identifiers taken from the cache only.
- **Security:** a request runs in one `db.asUser` transaction, so RLS applies to every table it touches.
- **Mutations:** an error in any mutation rolls the request back. This is stricter than running each mutation on its own, and it's what people expect from one request.
- **Limits:** to-one relations are batched per request, and depth is limited to 12.

**Not included:** subscriptions (Realtime already covers live data) and functions as fields (RPC covers them).

## 4. Branches

**A branch is a database.** Cloning the schema with `pg_dump | psql` is slower than a template copy but doesn't need the source to be idle, and it works on every PostgreSQL version and host. With data, platform tables are excluded: a branch must never hold real users' sessions or keys.

**Comparing.** Comparing is a three-way diff of schema snapshots:

- **base:** taken when the branch is created, then refreshed after each merge;
- **branch:** the branch now;
- **main:** main now.

A change on only one side is applied. A change on both sides is a conflict unless the two are identical. This lets a team merge two branches one after the other without false conflicts.

**Merging.** A merge is an ordinary migration, recorded and written to the repository, so a branch never bypasses review, rollback or the drift check. Dangerous changes need the same explicit flag as any migration.

**Not done (X-10 partial):** a separate API server per branch. A branch is reachable by connection string. Running a Stopalava instance against it is left to the deployment.

## 5. Vault and queues

**Vault key.** Secrets are encrypted with pgcrypto. The key isn't stored in the database: it's sent as the session setting `stopalava.vault_key` on Stopalava's own connections. So backups, replicas and direct logins see only ciphertext. Values reach the server as parameters and are never echoed.

**Queues.** Queues implement pgmq's SQL API in plain SQL:

- one table per queue, plus an archive;
- `FOR UPDATE SKIP LOCKED` for concurrent readers;
- a visibility timeout.

The real extension takes over when installed. `pgmq_public` mirrors Supabase's client-facing wrappers.

## 6. Supabase compatibility

**The lab.** `test/integration/supabase-compat.test.ts` drives the real `@supabase/supabase-js` against a Stopalava server in CI. Its first run found the gaps fixed in this release:

| Gap               | Fix                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------- |
| Error codes       | PostgREST's error fields                                                            |
| Number types      | `bigint` and `numeric` as JSON numbers                                              |
| Empty JSON bodies | Accepted                                                                            |
| Uploads           | Multipart form uploads                                                              |
| Storage listings  | One-level listings and relative signed URLs for `X-Client-Info: supabase-*` clients |
| Realtime          | The Phoenix channel protocol (selected by `vsn`, with binary broadcasts)            |
| Change feed       | The `supabase_realtime` publication                                                 |
| Storage helpers   | `storage.foldername`, `filename` and `extension`                                    |

**Behaviour that depends on the client.** Behaviour that would break existing Stopalava clients (listing semantics, signed URL shape) applies only to Supabase clients.

**`stopalava compat`.** It scans a project's code and migrations against a rule list and says, for each Supabase feature found, whether it works, works differently, or is missing.

## 7. Templates, CI, SSR

**Templates.** Project templates are migrations plus seed data, and each must pass the advisor's security checks with nothing to report (tested). Framework starters write only a client file and an example `.env`.

**CI pipelines** use the CLI commands that already exist: dry runs, drift, apply, deploy, branches. A pipeline is configuration, not code to maintain.

**SSR helpers** store the session in chunked, base64url-encoded cookies, compatible in spirit with `@supabase/ssr`.

## Not in this design

- A separate API server per branch.
- GraphQL subscriptions.
- AI agents that run changes without a person.
- Cron inside the database (`pg_cron` can be installed; Edge Function schedules cover most uses).
