# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2026-11-23

### Added

- `@stopalava/client`: an official, dependency-free TypeScript client covering auth (with automatic token refresh and persistence), a chainable query builder, RPC, storage and realtime (with reconnection).
- OpenAPI 3.1 document at `GET /openapi.json`. A test fails if any route is undocumented.
- Append-only admin audit log (`stopalava.audit_log`, `GET /sentinel/v1/audit-log`) recording user, bucket, block, rule and feed changes, with actor, IP and request id.
- Standard `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers on every response.
- Type checking now covers tests, scripts and the client, not only server code.

### Changed

- `Retry-After` reports the real time until the rate-limit window resets, instead of a fixed 60 seconds.
- Dependabot no longer proposes TypeScript major upgrades until typescript-eslint supports them.

### Fixed

- Upserts on a table's primary key (`Prefer: resolution=merge-duplicates` without `on_conflict`) returned 500, because primary-key columns were loaded as a string instead of an array.

## [0.2.0] - 2026-11-23

### Added

- Versioned migrations with checksums, an advisory lock, per-migration transactions and support for project migrations (`MIGRATIONS_DIR`).
- `scripts/bootstrap-roles.sql` for running as a non-superuser database owner.
- Configuration validation that reports every problem at once, with stricter rules when `NODE_ENV=production`.
- `/health/live`, `/health/ready` and Prometheus `/metrics`.
- Request IDs (`X-Request-Id`), propagated into logs and error bodies.
- Configurable CORS allow-list (`CORS_ORIGINS`).
- Graceful shutdown with a timeout (`SHUTDOWN_TIMEOUT`).
- Unit tests for the rule engine, including an attack sample per rule and a benign false-positive corpus.
- Documentation: architecture, API reference, configuration, deployment and security model.
- Project governance: security policy, contributing guide, code of conduct, issue and PR templates, Dependabot, CodeQL and a release workflow.

### Changed

- Credentials in URLs (`apikey`, `access_token`, `token`) and auth headers are redacted from logs.
- Error responses now include `request_id`.
- The realtime listener reconnects with exponential backoff.
- Public storage objects are served with cache headers; everything else is `no-store`.

## [0.1.0] - 2026-11-23

### Added

- Auto-generated REST API, auth, realtime, storage and the Sentinel security layer.

[Unreleased]: ../../compare/v0.3.0...HEAD
[0.3.0]: ../../compare/v0.2.0...v0.3.0
[0.2.0]: ../../compare/v0.1.0...v0.2.0
[0.1.0]: ../../releases/tag/v0.1.0
