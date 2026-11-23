# Edge Functions

Edge Functions run your own server-side TypeScript or JavaScript on Stopalava: payment webhooks, emails, calls to third-party APIs, and anything else that shouldn't run in a browser. They're written exactly like Supabase Edge Functions:

```ts
Deno.serve(async (req) => {
  const { name } = await req.json();
  return Response.json({ message: `Hello, ${name}!` });
});
```

`export default { fetch(req) { … } }` works too.

## Deploying

From **Studio → Edge Functions**: create a function, edit it, click **Deploy**, and try it from the **Test** panel. Or use the API with the service key:

```bash
curl -X PUT http://localhost:8000/admin/v1/functions/hello \
  -H "apikey: $SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -d '{"source": "Deno.serve(() => new Response(\"hi\"))"}'
```

| Setting         | Default         |                                                                                                                                                                                                                     |
| --------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify_jwt`    | `true`          | Require the anon key, the service key, or a user's access token. Set it to `false` for public endpoints such as incoming webhooks from Stripe or GitHub, and verify those requests' signatures inside the function. |
| `timeout_ms`    | `10000`         | 100 ms – 60 s. The process is killed when the time runs out.                                                                                                                                                        |
| `memory_mb`     | `128`           | 32 – 1024 MB heap                                                                                                                                                                                                   |
| `allowed_hosts` | any public host | Restrict outbound `fetch` to specific hosts, e.g. `["api.stripe.com", "*.sendgrid.net"]`                                                                                                                            |
| `service_key`   | `false`         | Inject `STOPALAVA_SERVICE_ROLE_KEY`. It bypasses RLS, so enable it only for functions that need admin access.                                                                                                       |

Dependencies come from `npm:` and `jsr:` specifiers or the allowed registries (`FUNCTIONS_IMPORT_HOSTS`: jsr.io, deno.land, esm.sh and cdn.jsdelivr.net by default). They're **downloaded at deploy time**, and a deploy fails if the code doesn't parse or a dependency can't be fetched.

## Invoking

```ts
const { data, error } = await stopalava.functions.invoke('hello', { body: { name: 'Ada' } });
```

or `POST /functions/v1/hello`, with any method, sub-paths (`/functions/v1/hello/items/42`) and query strings. The function receives the caller's `Authorization` header, so it can call the API as that user.

Inside a function:

| Variable                     |                                                                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `STOPALAVA_URL`              | This project's API URL                                                                                                            |
| `STOPALAVA_ANON_KEY`         | The anon key                                                                                                                      |
| `STOPALAVA_SERVICE_ROLE_KEY` | Only when `service_key` is enabled                                                                                                |
| Your secrets                 | Set them in Studio or with `PUT /admin/v1/function-secrets/NAME {"value": "…"}`. They're encrypted at rest and never shown again. |

## Security model

Every invocation runs in a **fresh Deno process with no permissions**:

| A function cannot                                                            | Because                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read or write files (including other functions' code or the server's config) | No filesystem permission. It runs from an empty working directory, with read access to its own source file only.                                                                                                                                                                                               |
| Read environment variables                                                   | Only the variables listed above are visible                                                                                                                                                                                                                                                                    |
| Run programs, load native code or open ports                                 | No subprocess, FFI or listen permission                                                                                                                                                                                                                                                                        |
| Reach the database, cloud metadata or anything on your internal network      | Direct network access is denied. `fetch` goes through Stopalava's egress gateway, which refuses private, loopback, link-local and metadata addresses in every notation, re-checks DNS at connection time (defeating DNS rebinding), and enforces `allowed_hosts`. Calls to this project's own API are allowed. |
| Load code at runtime                                                         | Runs `--cached-only`, so only dependencies resolved at deploy time load                                                                                                                                                                                                                                        |
| Leak credentials through redirects                                           | Redirects are followed one validated hop at a time, and `Authorization` and `Cookie` are dropped when the origin changes                                                                                                                                                                                       |
| Forge its result or crash the server                                         | Results are framed with a per-invocation secret. Crashes, `Deno.exit`, timeouts and out-of-memory errors are contained to the function's own process.                                                                                                                                                          |
| Hide what it contacted                                                       | The gateway, not the function, records every outbound request in the invocation log. Blocked attempts raise Sentinel security events.                                                                                                                                                                          |

The test suite deploys a function that tries 15 of these escapes and requires every one to fail (`test/integration/functions.test.ts`).

**Limits:** at most 50 outbound requests and 20 MB of responses per invocation, request bodies up to 2 MB, response bodies up to about 6 MB, and `FUNCTIONS_MAX_CONCURRENCY` (default 8) simultaneous invocations per server, with excess requests queued.

## Observability

Each invocation is logged with its status, duration, `console.*` output and every outbound request. The logs are visible in Studio and at `GET /admin/v1/functions/<name>/logs`, and kept for 7 days.

## Current limitations

- Each request starts a new process (roughly 50–150 ms of overhead). There's no warm pool yet.
- Responses are buffered, not streamed. WebSockets and Server-Sent Events from functions aren't supported.
- One file per function. Use `npm:`/`jsr:` packages for shared code.
- No scheduled (cron) invocation yet.
