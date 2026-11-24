# Design 09: Database insight, connecting apps, and the SQL workspace

Register items: DB-35, X-09 (build order #11); ST-CONN-01 to ST-CONN-07, ST-CONN-09, ST-CONN-10 (build order #12); ST-HOME-01, ST-HOME-03, ST-HOME-07, ST-HOME-09; DB-01, DB-02 (build order #14), DB-03, DB-04; the SQL editor (ST-SQL-01 to ST-SQL-06, ST-SQL-08, ST-SQL-10 to ST-SQL-12, DB-37 to DB-39, DB-41, DB-43 to DB-45); DEV-01, DEV-06, DEV-09, DEV-17. The guides are [database.md](../../database.md), [api.md](../../api.md) and [cli.md](../../cli.md).

## Goal

> Tell people what to fix before it hurts, get a new app connected in minutes, and make the SQL editor a place a team works in, not a scratchpad.

## 1. REST: schemas, aggregates, CSV, Range

**Profiles.** The schema cache was one map per schema already (every identifier is checked against it), so exposing several schemas means one cache per schema. They are kept in `SchemaCache.profiles` and reloaded together.

- **Choosing one:** a request picks its cache from `Accept-Profile` (reads) or `Content-Profile` (writes, RPC), exactly as in PostgREST, so `supabase-js`'s `.schema('x')` works unchanged.
- **What can't be exposed:** platform schemas are refused at configuration time, not per request.

**Aggregates** are parsed into the same select tree:

- **Validation:** an aggregate is a column node with an `agg`. The function name comes from a fixed list, and the column is checked against the cache like any other.
- **Grouping:** the plain columns of the top level become `GROUP BY`. Aggregates inside embeds, with `*`, or next to embeds are refused, because PostgREST's semantics there are surprising and nobody has asked for them.
- **Counts:** `count()` is cast to `float8`, so it stays a JSON number (exact to 2^53) instead of a bigint string.

**CSV and Range** are response-side only:

- **CSV:** the column list comes from the result's field descriptions, so an empty result still has a header.
- **Range:** `Range` maps to `offset`/`limit` when those aren't given. `206` and `416` are sent only when the total is known (`count=exact`), since "partial" means nothing without it.

## 2. The advisor and its autopilot

`analyze()` runs independent checks, each in its own `try`. A check that can't run (no permission on a view, an old version) becomes an informational finding, not a failure of the whole report. Findings have a stable key (kind + object), so they can be tracked across runs:

- **Storage:** findings are upserted into `stopalava.advisor_findings`. Each has `first_seen`, `last_seen`, `resolved_at` and `dismissed_at`.
- **Resolution:** a finding absent from a run is marked resolved, and one that comes back is reopened as new.
- **Coordination:** one server runs at a time (`pg_try_advisory_lock`), and each run is recorded in `advisor_runs`.

The autopilot recommends; the only change it may make by itself is `ANALYZE` (opt-in). `ANALYZE` is cheap, takes no locks that block writes, and only improves plans. Everything else goes through the reviewed change flow (design 08), because an index or a type change is a decision with costs.

**Platform tables are excluded** from the checks. Building this surfaced nine unindexed foreign keys in Stopalava's own tables. Migration 0018 adds those indexes, which also speeds up deleting users, factors, members and buckets.

## 3. Connect and the home page

`/admin/v1/connect` gives Studio what an app needs:

- the API URL, taken from `X-Forwarded-*` behind a proxy, or set with `CONNECT_API_URL`;
- the anon key;
- connection strings with `[YOUR-PASSWORD]`;
- the pooler, if configured.

The database password and the service key never leave the server through it. The internal database host (often `db` or `localhost`) is replaced by `CONNECT_DATABASE_HOST` when set; otherwise the page warns that the host may be unreachable.

The per-framework snippets live in Studio (`TARGETS`). Each one names the framework's public environment prefix (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`), so the service key has no obvious slot to end up in. The AI assistant instructions encode the same rules as text: the anon key only, RLS on every table, schema changes as migrations, and destructive SQL reviewed.

The checklist is computed from state, not stored clicks: tables exist, RLS is on everywhere, someone signed up, a migration was applied, a backup verified, an alert rule exists. That means it can't fall out of sync, and it notices when something is undone.

## 4. The SQL workspace

Saved queries are server-side rows, because they're shared:

- **Visibility:** `owner` is the admin actor label (member, token or service key). A private query of someone else answers 404, not 403, so its existence stays private.
- **Shared queries:** anyone who can see one can edit its SQL (it's the team's), but only the owner changes who can see it or deletes it.
- **Favorites:** per person, in their own table.

Tabs and history stay in the browser. They're working state, and they're erased at sign-out with the old draft keys (`SQL_STORAGE_KEYS`).

**Autocomplete** works on the plain `<textarea>`, with no editor library. It reads the snapshot (design 08), offers columns after `table.` or `alias.`, finding aliases with a small `FROM/JOIN x [AS] a` pattern, and otherwise offers tables, columns and keywords. It is deliberately simple: no SQL parser, and no suggestions that could be wrong in subtle ways.

## 5. CLI

- `users list|create|invite|link|ban|unban|delete` uses the auth admin API, so a token needs `users:read`/`users:write`.
- `auth status` reads the overview, so it needs only `project:read`. Auth configuration remains environment variables (`docs/configuration.md`); the CLI shows it rather than editing it.

## Not in this design

The MCP server and its setup wizard (ST-CONN-08, DEV-15/16), AI assistants (ECO-06/08, X-05/06), GraphQL (DB-05) and branching (DB-23, X-10) come next.
