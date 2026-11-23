# Stopalava

**An open-source backend on PostgreSQL that defends itself.**

Stopalava gives you the core Supabase building blocks: an auto-generated REST API, auth, realtime, storage and row-level security. It also includes **Sentinel**, a built-in security layer that watches every request for attacker techniques, blocks attackers on its own, takes in new attack signatures from a signed feed, and audits your setup for the mistakes attackers look for.

| Capability | Stopalava |
|---|---|
| Auto REST API from your schema (filters, `or`/`and`, ordering, paging, upsert, counts, RPC) | ✅ PostgREST-style `/rest/v1` |
| Row Level Security as the single source of truth | ✅ every request runs as `anon` / `authenticated` / `service_role` with `auth.uid()` |
| Auth: email + password, JWT access tokens, refresh tokens, admin API, bans | ✅ `/auth/v1` |
| Refresh-token rotation **with theft detection** (a replayed token revokes the whole session) | ✅ |
| Realtime change feeds over WebSocket, **filtered by RLS per subscriber** | ✅ `/realtime/v1/websocket` |
| Storage: buckets, public/private objects, signed URLs, size/MIME limits | ✅ `/storage/v1` |
| Stored-XSS-safe file serving (sandbox CSP, nosniff, forced download for HTML/SVG) | ✅ |
| **Sentinel WAF** (SQLi, XSS, traversal, RCE/JNDI, SSRF, SSTI, prototype pollution, scanners, JWT forgery…) | ✅ |
| **Evasion-resistant matching** (multi-layer URL decoding, HTML entities, full-width Unicode, `UN/**/ION` comments) | ✅ |
| **Behavioural detection** of techniques no signature knows yet (path scanning, password spraying, token guessing, floods, RLS probing) | ✅ |
| **Auto-expiring IP blocks**, shared across instances via Postgres | ✅ |
| **Signed attack-signature feed** (Ed25519) checked on a schedule, plus custom rules via API | ✅ |
| **Security posture audit** (tables without RLS, permissive policies, `SECURITY DEFINER` search_path, superuser connection, weak secrets, risky extensions…) | ✅ |
| **Threat report**: what's being tried, by whom, *techniques new this period*, and how to defend | ✅ `/sentinel/v1/report` |

## Quick start

```bash
cp .env.example .env
# fill in STOPALAVA_JWT_SECRET and POSTGRES_PASSWORD (openssl rand -base64 48)
docker compose up -d
docker compose logs stopalava | grep "anon key"
STOPALAVA_JWT_SECRET=... npm run keys   # prints anon + service_role keys
```

Local development (needs PostgreSQL 14+):

```bash
npm install
DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres STOPALAVA_JWT_SECRET=$(openssl rand -base64 48) npm run dev
npm test        # integration tests against a local Postgres
```

## Using it

Create a table and protect it with RLS. This is the same pattern as Supabase:

```sql
CREATE TABLE public.todos (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL DEFAULT auth.uid(),
  title text NOT NULL,
  done boolean NOT NULL DEFAULT false
);
ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON public.todos FOR ALL TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.todos TO authenticated;
SELECT realtime.enable('public.todos');   -- optional: stream changes
```

```bash
# sign up / sign in
curl -X POST localhost:8000/auth/v1/signup -H "apikey: $ANON" -d '{"email":"a@b.co","password":"long passphrase here"}' -H 'content-type: application/json'
curl -X POST 'localhost:8000/auth/v1/token?grant_type=password' -H "apikey: $ANON" ...

# REST
curl 'localhost:8000/rest/v1/todos?done=eq.false&order=id.desc&select=id,title' -H "apikey: $ANON" -H "Authorization: Bearer $TOKEN"
curl -X POST localhost:8000/rest/v1/todos -H 'Prefer: return=representation' ... -d '{"title":"ship it"}'
curl -X PATCH 'localhost:8000/rest/v1/todos?id=eq.1' -d '{"done":true}' ...
curl -X POST localhost:8000/rest/v1/rpc/my_function -d '{"arg":1}' ...
```

Filter operators: `eq neq gt gte lt lte like ilike is in cs cd fts wfts`, `not.` prefix, `or=(…)` / `and=(…)` (nested). Headers: `Prefer: return=representation`, `Prefer: count=exact`, `Prefer: resolution=merge-duplicates` (upsert), `Accept: application/vnd.pgrst.object+json` (single row). `PATCH`/`DELETE` without a filter are refused.

**Realtime:** connect to `ws://host/realtime/v1/websocket?apikey=…&access_token=…` and send
`{"type":"subscribe","id":"s1","table":"todos","event":"*","filter":{"done":"eq.false"}}`.
Each row is re-read *as the subscriber*, so RLS applies to realtime exactly as it does to REST. DELETE events carry only the primary key.

**Storage:** `POST /storage/v1/bucket` (service key), `POST|PUT /storage/v1/object/{bucket}/{path}` (raw body, `x-upsert: true` to overwrite), `GET /storage/v1/object/{bucket}/{path}`, `GET /storage/v1/object/public/{bucket}/{path}`, `POST /storage/v1/object/sign/{bucket}/{path}` → signed URL, `POST /storage/v1/object/list/{bucket}`. Object access is governed by RLS policies on `storage.objects`. Files are stored on disk under random UUIDs, so object names never become filesystem paths.

## Sentinel: how it keeps up with new attacker tricks

Sentinel combines four mechanisms. Signatures alone only catch tricks that are already known; the behavioural layer catches the rest.

1. **Signature rules** (`rules/core.json`). Before matching, every request is normalized against common evasion tricks: up to three layers of URL encoding, HTML/Unicode escapes, full-width characters, null bytes and SQL inline comments. Each match adds to a score. A request at or above `SENTINEL_BLOCK_SCORE` is rejected; lower scores are logged and count against the IP's reputation.
2. **Behavioural detection.** These checks work without signatures: many distinct 404s (content discovery), credential stuffing and password spraying across accounts, account lockout, bursts of 401s (token guessing), request floods, refresh-token replay, and repeated RLS permission errors (boundary probing). Once an IP builds up enough suspicion, it is **blocked automatically** for `SENTINEL_BLOCK_SECONDS`.
3. **Signed rule feed.** Set `SENTINEL_RULE_FEED_URL` and `SENTINEL_RULE_FEED_PUBLIC_KEY`, and Sentinel fetches new signatures every `SENTINEL_RULE_FEED_INTERVAL` seconds. It verifies the Ed25519 signature first. Feeds that are unsigned, tampered with or served over plain HTTP are refused, because anyone who could push rules could otherwise switch off protection or lock out your users. Rule patterns are also checked for catastrophic backtracking (ReDoS) before they are loaded. You can publish your own feed with `npm run sign-feed`.
4. **Posture audit + threat report.** These run every `SENTINEL_AUDIT_INTERVAL` seconds and on demand:
   - `GET /sentinel/v1/audit` lists misconfigurations ranked by severity, each with the exact SQL or setting that fixes it.
   - `GET /sentinel/v1/report?hours=24` shows attack categories, top attackers and top rules, **techniques seen this period that weren't seen in the previous 30 days**, active blocks, and concrete recommendations.

Admin API (service key only): `GET /sentinel/v1/events`, `GET|POST /sentinel/v1/blocks`, `DELETE /sentinel/v1/blocks/{ip}`, `GET|POST /sentinel/v1/rules`, `DELETE /sentinel/v1/rules/{id}`, `POST /sentinel/v1/rules/update`, and `POST /sentinel/v1/test`, which shows which rules a payload would trigger so you can tune false positives.

## Configuration

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | `postgres://postgres@127.0.0.1:5432/postgres` | Use a dedicated non-superuser owner role in production (the audit flags superuser connections). |
| `STOPALAVA_JWT_SECRET` | random per boot | **Required in production.** At least 32 random characters. |
| `PORT` / `HOST` | `8000` / `0.0.0.0` | |
| `ACCESS_TOKEN_TTL` / `REFRESH_TOKEN_TTL` | `3600` / `2592000` | seconds |
| `STORAGE_DIR` / `MAX_UPLOAD_BYTES` | `./storage-data` / 50 MB | |
| `TRUST_PROXY` | `false` | Set to `true` only behind a proxy you control. Otherwise attackers can spoof `X-Forwarded-For` to dodge blocks. |
| `SENTINEL_ENABLED` | `true` | |
| `SENTINEL_BLOCK_SCORE` | `5` | per-request score that rejects; reputation auto-block at 3× |
| `SENTINEL_RATE_LIMIT_PER_MIN` | `600` | per IP; auth endpoints get 1/10 of this |
| `SENTINEL_BRUTE_FORCE_THRESHOLD` | `10` | failed logins per account per 15 min (3× per IP) |
| `SENTINEL_BLOCK_SECONDS` | `900` | |
| `SENTINEL_ALLOWLIST` | | comma-separated IPs never blocked |
| `SENTINEL_RULE_FEED_URL` / `_PUBLIC_KEY` / `_INTERVAL` | — / — / `3600` | |
| `SENTINEL_AUDIT_INTERVAL` | `900` | |

## Limits and roadmap

Read these before relying on Stopalava in production:

- **No security layer stops every attack.** Sentinel raises the cost of attacks and catches known and noisy techniques. Your real authorization boundary is still RLS. Write strict policies, run the audit and act on its findings.
- In-memory counters (rate limits, reputation) are per instance. Blocks are shared through Postgres.
- Access tokens are stateless JWTs: logging out or banning a user revokes their refresh tokens, but issued access tokens stay valid until they expire (`ACCESS_TOKEN_TTL`).
- Realtime DELETE events expose the deleted row's primary key to every subscriber of that table. Supabase makes the same trade-off.
- Not yet implemented: email confirmation and password reset (no mailer), OAuth providers, MFA, edge functions, resource embedding (`select=*,author(*)`), a web dashboard, image transformations and client SDKs. Contributions are welcome.

## Project layout

```
src/
  server.ts          app assembly, error mapping, security headers, CORS
  db/                connection pool, migrations, per-request role impersonation
  auth/              signup/login/refresh/admin, JWT, scrypt passwords
  rest/              schema introspection + safe query builder + routes
  realtime/          LISTEN/NOTIFY → RLS-checked WebSocket fan-out
  storage/           buckets, objects, signed URLs
  sentinel/          WAF rules engine, behavioural detection, blocks, feed, auditor, admin API
sql/001_bootstrap.sql  roles, auth/storage/realtime/sentinel schemas (idempotent)
rules/core.json        bundled attack signatures
scripts/sign-feed.ts   create and sign your own rule feeds
test/                  integration tests (real Postgres)
```

## License

Apache-2.0
