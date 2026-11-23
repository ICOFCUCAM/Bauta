# Security Policy

Stopalava is security infrastructure, so we take vulnerability reports seriously and handle them quickly.

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.2.x   | ✅        |
| < 0.2   | ❌        |

## Reporting a vulnerability

**Please do not open a public issue.** Report privately through GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
("Security" tab → "Report a vulnerability").

Please include:

- the affected version or commit,
- a description of the issue and its impact,
- steps to reproduce, or a proof of concept,
- any suggested fix.

## What to expect

| Step                            | Target                                                             |
| ------------------------------- | ------------------------------------------------------------------ |
| Acknowledgement                 | within 3 business days                                             |
| Initial assessment and severity | within 7 days                                                      |
| Fix for critical/high issues    | as fast as possible, normally within 30 days                       |
| Public advisory                 | after a fix is released, crediting you unless you prefer otherwise |

## Scope

In scope: authentication and session handling, authorization (RLS enforcement in REST, realtime and storage), SQL or identifier injection, Sentinel bypasses that let a _blocking_ signature be evaded, signed-feed verification, storage path handling, and information leaks in errors or logs.

Out of scope: findings that need an attacker who already has the service-role key or database superuser access; denial of service from traffic volume alone; missing hardening in a deployment that ignores [docs/deployment.md](docs/deployment.md).

New WAF signatures for attacks that aren't detected yet are welcome as regular pull requests to `rules/core.json`.
