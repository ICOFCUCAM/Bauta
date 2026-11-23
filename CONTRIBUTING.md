# Contributing to Stopalava

Thanks for helping. This guide covers how to get set up and what we expect from a change.

## Development setup

Requirements: Node.js 20+ (`.nvmrc` pins 22) and PostgreSQL 14+.

```bash
npm install
docker run -d --name stopalava-pg -e POSTGRES_HOST_AUTH_METHOD=trust -p 5432:5432 postgres:16
npm run dev            # starts on :8000, reloads on change
```

Integration tests create and drop databases named `stopalava_test_*`. Point them at a disposable server with
`TEST_ADMIN_DATABASE_URL` (default `postgres://postgres@127.0.0.1:5432/postgres`).

## Before opening a pull request

```bash
npm run check          # typecheck, lint, format check, unit and integration tests
npm run coverage       # optional: coverage report
```

CI runs the same checks and must pass.

## Guidelines

- **Security first.** Build SQL from identifiers that have been validated against `SchemaCache`, and pass every value as a bind parameter. Never interpolate request data into SQL, shell commands or filesystem paths.
- **RLS is the authority.** New data paths must run inside `db.asUser(claims, …)` unless they are service-role-only by design.
- **Tests with every change.** Bug fixes need a regression test. Features need integration coverage against a real Postgres.
- **New WAF rules** go in `rules/core.json`, each with a `description`, a `mitigation`, an attack sample in `test/unit/rules.test.ts`, and confirmation that the benign corpus still passes. Avoid nested quantifiers: rules that look prone to ReDoS are rejected.
- **Schema changes** go in a new `migrations/NNNN_description.sql`. Never edit an applied migration.
- **Dependencies**: think twice. A small supply-chain surface is a feature.
- Keep the public API compatible with the documented behaviour in `docs/api.md`, and update the docs in the same PR.
- Record user-facing changes under "Unreleased" in `CHANGELOG.md`.

## Commit messages

Use the imperative mood with a short summary line (for example, "Add rate limit headers to 429 responses") and explain _why_ in the body when it isn't obvious.

## Reporting security issues

Please report them privately, as described in [SECURITY.md](SECURITY.md), not in a public issue.
