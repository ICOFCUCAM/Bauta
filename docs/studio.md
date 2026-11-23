# Studio

Studio is Stopalava's built-in admin dashboard. Open `http://localhost:8000/studio/` and sign in with your project's `service_role` key (`npm run keys`).

![Table editor](images/studio/table-editor.png)

## Pages

| Page               | What you can do                                                                                                                                                                                                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**       | Users, sessions, tables, files and database size; security posture at a glance; auth and email configuration                                                                                                                                                                                              |
| **Table editor**   | Browse, filter, sort and page through rows. Insert, edit and delete rows (forms that understand booleans, JSON and arrays). See columns, keys and foreign keys. Enable RLS and realtime, create and delete RLS policies, create tables, drop tables.                                                      |
| **SQL editor**     | Run SQL as the database owner, with results, errors that point to the line, a read-only mode, snippets and history. `Ctrl/⌘ + Enter` runs.                                                                                                                                                                |
| **Authentication** | Search, create (email or phone) and invite users. Ban, unban and delete them, confirm emails, edit metadata, create recovery links, and see sign-in methods. Remove MFA factors and passkeys for users who lost their device.                                                                             |
| **Storage**        | Create and configure buckets (public or private, size and type limits). Browse folders, upload, download and delete files, and preview images (resized by the image service).                                                                                                                             |
| **Edge Functions** | Create, edit and deploy functions; settings (key required, timeout, memory, warm instances, allowed hosts, service key); a test panel that shows streamed output live; recent invocations with console output and outbound requests; schedules (create, run now, pause, edit, delete); encrypted secrets. |
| **Webhooks**       | Create webhooks (the signing secret is shown once), enable or disable them, rotate secrets, view the delivery history and retry failed deliveries                                                                                                                                                         |
| **Security**       | Sentinel's threat report, posture audit with fixes, recent attacks, blocked IPs (block and unblock), active rules, and a firewall tester for tuning false positives                                                                                                                                       |
| **Audit log**      | Every administrative action, including every query run in the SQL editor                                                                                                                                                                                                                                  |
| **API & keys**     | Project URL, anon key, client snippet, TypeScript types download, OpenAPI document                                                                                                                                                                                                                        |

New tables are created **with row level security enabled** and an owner-only policy by default. Studio always shows the SQL before it runs. Tables without RLS are flagged in red throughout.

![SQL editor](images/studio/sql-editor.png)

![Security center](images/studio/security.png)

## Security

Studio holds the `service_role` key, which bypasses row level security, so it's locked down:

- **Production default:** Studio is **off when `NODE_ENV=production`** unless you set `STUDIO_ENABLED=true`. When you do enable it, keep it behind a VPN, an SSO proxy or an IP allow-list.
- **Strict Content-Security-Policy:** scripts load only from Stopalava itself, with no inline code, no `eval`, no third-party connections, and no framing (clickjacking).
- **No HTML from strings:** all data is shown with text nodes. A row containing `<script>` is displayed, never executed. ESLint rules forbid `innerHTML`, `eval` and similar APIs in Studio code, and the browser tests seed such payloads to prove it.
- **Key storage:** the key lives in **tab session storage only**. It's gone when the tab closes and is never written to `localStorage`. Signing out also erases the SQL editor's draft and history.
- **Auditing:** every SQL query and every admin action is recorded in the append-only audit log.
- **WAF exemption:** the firewall skips inspecting SQL in request bodies only for requests that carry a verified `service_role` key. Anyone else's attack payloads are still blocked.

## Admin API

Studio is a thin client over documented endpoints (`/admin/v1/overview`, `/admin/v1/schema`, `/admin/v1/sql`, `/admin/v1/keys`, plus the auth, storage, webhook and Sentinel admin APIs), so anything Studio does can also be scripted. See [api.md](api.md) and `/openapi.json`.

The SQL endpoint runs in a transaction with a 30-second statement timeout and returns at most 1,000 rows per result set. Read-only mode runs exactly one statement in a `READ ONLY` transaction, so a query like `COMMIT; DELETE …` can't escape it.

## Development

Studio is plain JavaScript modules in `studio/app/`, with no build step and no dependencies. They're type-checked by TypeScript through JSDoc (`npm run typecheck`). Browser tests live in `test/e2e/studio.test.ts`:

```bash
npm run test:e2e                                    # needs Chromium (npx playwright install chromium)
STUDIO_SCREENSHOTS=docs/images/studio npm run test:e2e  # also refresh these screenshots
```
