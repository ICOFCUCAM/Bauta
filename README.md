<div align="center">

# BautaBase

**The backend on PostgreSQL that defends itself.**

REST API · Auth · Realtime · Storage · Row Level Security · **Sentinel**: a built-in, self-updating security layer

[![CI](https://github.com/ICOFCUCAM/Bauta/actions/workflows/ci.yml/badge.svg)](https://github.com/ICOFCUCAM/Bauta/actions/workflows/ci.yml)
[![CodeQL](https://github.com/ICOFCUCAM/Bauta/actions/workflows/codeql.yml/badge.svg)](https://github.com/ICOFCUCAM/Bauta/actions/workflows/codeql.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![PostgreSQL 14–17](https://img.shields.io/badge/PostgreSQL-14%20%E2%80%93%2017-336791)

[Quick start](#quick-start) · [Docs](docs/) · [API reference](docs/api.md) · [Security model](docs/security.md) · [Deploy](docs/deployment.md)

</div>

---

BautaBase turns a PostgreSQL database into a complete backend for web and mobile apps: point it at your schema and you get an instant API, user accounts, live change feeds and file storage, all governed by the RLS policies you already write in SQL.

Unlike other backend platforms, it treats **attack detection as a core feature**. Sentinel inspects every request, catches known attacks even when they are disguised, spots attack behaviour that matches no signature, blocks offenders automatically, accepts new signatures from a signed feed, and audits your deployment for the mistakes attackers look for.

## Features

**Platform**

- **Instant REST API** generated from your schema:
  - filters, nested `and`/`or`, ordering, paging, upserts and exact counts
  - **embedding related tables through foreign keys** (`select=*,author(name),comments(*)`), with RLS applied inside
  - JSON paths and RPC
  - **generated TypeScript types**
- **Auth:**
  - email and password, **magic links and one-time codes**, **email confirmation**, **password recovery**, invites
  - **sign in with Apple, Microsoft, Google, GitHub, GitLab, Discord, Slack, LinkedIn** or **any OpenID Connect provider** (Keycloak, Okta, Auth0…), with PKCE and native ID-token sign-in for mobile apps
  - **phone sign-in by SMS code** (Twilio, Vonage or your own sender), with **SMS-pumping fraud protection**
  - **passkeys** (Face ID, Touch ID, Windows Hello, security keys), including passwordless sign-up
  - **TOTP multi-factor authentication** (`aal2` in RLS)
  - **anonymous users**
  - session management and a custom-claims hook
- **Realtime:** Postgres change feeds filtered by RLS, plus **Broadcast** and **Presence** channels, with private channels authorized by RLS.
- **Storage:** public and private buckets, size and type limits, signed download _and upload_ URLs, move and copy, per-object caching, and **on-the-fly image resizing and conversion** (WebP/AVIF), with location data stripped.
- **Edge Functions:** Supabase-style `Deno.serve` functions in a locked-down sandbox. They have no file, environment or direct network access, and outbound calls are SSRF-checked and logged.
- **Database webhooks:** signed, retried, SSRF-proof HTTP calls on row changes.
- **Official clients** for TypeScript/JavaScript (`@bauta/client`), [Python](clients/python/README.md), [Dart/Flutter](clients/dart/README.md), [Kotlin/Android](clients/kotlin/README.md), [Swift](clients/swift/README.md) and [C#/.NET](clients/csharp/README.md) (ASP.NET Core, Blazor and Unity).
- **Migrations:** versioned and checksummed, including your project's own.

See the [feature-by-feature comparison with Supabase](docs/supabase-comparison.md), including what isn't built yet.

**Security (Sentinel)**

- **WAF** with 51 signatures: SQL injection, XSS, path traversal and file inclusion, command injection and Shellshock, SSRF, Log4Shell/JNDI, SSTI, deserialization, XXE, LDAP and XPath injection, request smuggling, prototype pollution, JWT forgery and known scanners.
- **Evasion-resistant**: requests are normalized before matching, undoing multi-layer URL encoding, HTML and Unicode escapes, full-width characters and SQL comments used as spaces (`UNION/**/SELECT`).
- **Behavioural detection** that needs no signature: path scanning, credential stuffing, password spraying, token guessing, floods, refresh-token replay and RLS probing.
- **Automatic, expiring IP blocks**, shared across instances.
- **Signed rule feed** (Ed25519): new signatures arrive without upgrading, and tampered feeds are refused.
- **Posture audit**: tables without RLS, permissive policies, unsafe `SECURITY DEFINER` functions, superuser connections, weak secrets, risky extensions and more, each with the exact fix.
- **Threat report**: what's being tried and by whom, _which techniques are new_, and what to do about them.

**Studio**

- **Admin dashboard** at `/studio`: browse and edit tables, run SQL, manage users, files, webhooks, RLS policies and security. It ships with a strict CSP, audits every action, and is off by default in production.

**Operations**

- Validated configuration that fails fast · liveness and readiness probes · Prometheus metrics · structured JSON logs with request IDs and credential redaction · standard rate-limit headers · append-only admin audit log · OpenAPI 3.1 · graceful shutdown · non-root, read-only container.

## Quick start

```bash
git clone https://github.com/ICOFCUCAM/Bauta bauta && cd bauta
cp .env.example .env
# Set BAUTA_JWT_SECRET and POSTGRES_PASSWORD, e.g. with: openssl rand -base64 48
docker compose up -d
```

Print your project API keys:

```bash
docker compose exec bauta node dist/keys.js
```

Create a table and protect it, exactly as you would in Supabase:

```sql
CREATE TABLE public.todos (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL DEFAULT auth.uid(),
  title   text NOT NULL,
  done    boolean NOT NULL DEFAULT false
);
ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own todos" ON public.todos FOR ALL TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.todos TO authenticated;
SELECT realtime.enable('public.todos');  -- optional: stream changes
```

Use it:

```bash
# Sign up
curl -s localhost:8000/auth/v1/signup -H "apikey: $ANON_KEY" -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","password":"a long passphrase"}'

# Query, as the signed-in user
curl -s 'localhost:8000/rest/v1/todos?done=eq.false&order=id.desc' \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $ACCESS_TOKEN"

# What is attacking you, and what should you fix?
curl -s localhost:8000/sentinel/v1/report -H "apikey: $SERVICE_ROLE_KEY"
```

## Homepage

Each server shows the product homepage at `/` (turn it off with `HOMEPAGE_ENABLED=false`).

## Studio

A built-in admin dashboard at `/studio`: table editor, SQL editor, users, storage, webhooks, the security center and the audit log. It's locked down because it holds the service key. See [docs/studio.md](docs/studio.md).

![BautaBase Studio](docs/images/studio/table-editor.png)

## Client library

```ts
import { createClient } from '@bauta/client';

const bauta = createClient('http://localhost:8000', ANON_KEY, { storage: localStorage });
await bauta.auth.signInWithPassword({ email, password });
const { data, error } = await bauta.from('todos').select('id,title').eq('done', false);
bauta.realtime.subscribe({ table: 'todos' }, (change) => render(change));
```

Typed and dependency-free, with automatic token refresh and realtime reconnection. See [packages/client](packages/client/README.md).

Starters for Next.js, Python and Flutter, each tested in CI against a real server, are in [examples/](examples/README.md).

## Documentation

| Guide                                              |                                                                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [API reference](docs/api.md)                       | Every endpoint, parameter, header and error code (also as OpenAPI at `/openapi.json`)                     |
| [Client library](packages/client/README.md)        | `@bauta/client` for browsers, Node, Deno and Bun                                                          |
| [Python client](clients/python/README.md)          | `bauta` for Python 3.10+, with realtime                                                                   |
| [Dart/Flutter client](clients/dart/README.md)      | `bauta` for Flutter (iOS, Android, web, desktop) and Dart servers                                         |
| [Kotlin/Android client](clients/kotlin/README.md)  | `bauta-kotlin` for Android and the JVM, with coroutines                                                   |
| [Swift client](clients/swift/README.md)            | Swift package for iOS, macOS, tvOS, watchOS and Linux                                                     |
| [C#/.NET client](clients/csharp/README.md)         | `Bauta` for .NET 8+ (ASP.NET Core, Blazor, MAUI) and .NET Standard 2.1 (Unity)                            |
| [Configuration](docs/configuration.md)             | All environment variables                                                                                 |
| [CLI](docs/cli.md)                                 | `bauta init/start`, migrations with dry runs and drift checks, functions, secrets, linking to a server    |
| [Releasing](docs/releasing.md)                     | Versioning, the npm and container release, one-time npm setup                                             |
| [Deployment](docs/deployment.md)                   | Production checklist, database role, probes, metrics, scaling                                             |
| [Backups](docs/backups.md)                         | Scheduled, encrypted, test-restored backups; restore; point-in-time recovery with drills                  |
| [Team & access](docs/access.md)                    | Team members with 2FA and roles; scoped, expiring access tokens; permissions                              |
| [Security model](docs/security.md)                 | Threats covered, Sentinel layers, tuning, known limitations                                               |
| [Compliance evidence](docs/compliance.md)          | Signed evidence packs for auditors: what they hold, how to verify them offline, the control mapping       |
| [Features](docs/features.md)                       | Everything BautaBase does today, with limits and defaults                                                 |
| [Roadmap register](docs/roadmap/REGISTER.md)       | Every planned feature and its verified status, from the [external review](docs/roadmap/chatgpt-review.md) |
| [Studio](docs/studio.md)                           | The admin dashboard                                                                                       |
| [Edge Functions](docs/functions.md)                | Server-side functions and their sandbox                                                                   |
| [Supabase comparison](docs/supabase-comparison.md) | What matches Supabase, what goes further, and what's missing                                              |
| [Architecture](docs/architecture.md)               | How a request flows through the system                                                                    |

## Development

```bash
npm install
npm run dev          # needs a local PostgreSQL; see CONTRIBUTING.md
npm run check        # typecheck, lint, format check, unit and integration tests
npm run coverage
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines, including how to add WAF rules.

## Roadmap

In rough priority order:

- resumable (TUS) uploads and S3 backends
- aggregate functions in the REST API
- publishing `@bauta/client` to npm
- distributed rate limiting

See [docs/supabase-comparison.md](docs/supabase-comparison.md).

## Security

Sentinel lowers your risk; it doesn't remove it. Strict RLS policies are still your primary control. To report a vulnerability, see [SECURITY.md](SECURITY.md). Please don't open a public issue.

## License

[Apache-2.0](LICENSE)
