# Third-party licences

**Status:** inventory for owner review, generated 2026-11-24 from `main` at `be2d407`. Before each
release, regenerate it from the installed tree. Third-party components keep their own licences:
including them in Stopalava does **not** make them proprietary, and their notices must ship with
every distribution.

## 1. Summary

| Group                                                                                               | Licences                                                                                                                                                                                                              | Shipped in                                                             | Obligations                                                                                                                                     |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| npm production dependencies (127 packages)                                                          | MIT 101, ISC 7, Apache-2.0 7, BSD-3-Clause 5, 0BSD 2, MIT-0 1, Unlicense 1, LGPL-3.0-or-later 2, mixed 1                                                                                                              | Docker image (`/app/node_modules`); any source or tarball distribution | Keep copyright and licence texts. Apache-2.0: also any NOTICE text (none found in the current tree). LGPL: see §3.                              |
| Deno runtime 2.9.6 (`deno`, `@deno/linux-*-glibc`)                                                  | MIT (the binary embeds V8, BSD-3-Clause, and other permissive components)                                                                                                                                             | Docker image                                                           | Keep notices. Deno's own third-party notices travel with its binary.                                                                            |
| Fonts                                                                                               | SIL OFL 1.1                                                                                                                                                                                                           | `site/fonts`, `studio/fonts`                                           | Keep `LICENSE.txt` beside the fonts. Don't sell the fonts alone. Keep Reserved Font Names (no renamed modified fonts).                          |
| Docker base `node:22-bookworm-slim`                                                                 | Node.js: MIT plus the licences of its bundled components (OpenSSL Apache-2.0, ICU, libuv and others). Debian packages: many licences, including GPL-2.0 and LGPL.                                                     | Docker image                                                           | Keep `/usr/share/doc/*/copyright` in the image (the Dockerfile does not delete it). Offer source for GPL and LGPL packages; see §3.             |
| `postgresql-client-17` (apt.postgresql.org)                                                         | PostgreSQL Licence (permissive)                                                                                                                                                                                       | Docker image                                                           | Keep the copyright notice (in `/usr/share/doc`).                                                                                                |
| `ffmpeg` (Debian bookworm)                                                                          | LGPL-2.1+ / GPL-2+ (Debian builds it with GPL parts enabled; check with `ffmpeg -version` in the image)                                                                                                               | Docker image                                                           | Run as a separate program, never linked into Stopalava, so it does not affect Stopalava's own licence. Offer the source with the image; see §3. |
| SDK dependencies (not bundled: customers' package managers install them)                            | Python: httpx (BSD-3-Clause), websockets (BSD-3-Clause). Dart: http, crypto, web_socket_channel (BSD-3-Clause). Kotlin: OkHttp, kotlinx-coroutines, kotlinx-serialization (Apache-2.0). Swift: none. JS client: none. | Not shipped by Stopalava                                               | Declared as dependencies only. List them in each SDK's notices file.                                                                            |
| Development-only tools (TypeScript, ESLint, Playwright, `@supabase/supabase-js`, pytest and others) | Various permissive                                                                                                                                                                                                    | Not shipped                                                            | None for distribution. Keep them out of the Docker image (`npm prune --omit=dev` already does).                                                 |

## 2. Non-permissive or notable items

| Component                                                                                                                            | Licence                                  | Why it is acceptable in a proprietary product                                    | Action                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@img/sharp-libvips-linux-x64`, `@img/sharp-libvips-linuxmusl-x64` 1.3.4                                                             | LGPL-3.0-or-later                        | Dynamically linked shared library, shipped unmodified, replaceable by the user   | Ship the LGPL text and libvips notices. Say where to get the libvips source (or offer it). Don't forbid replacing or relinking the library, or the reverse engineering needed to debug it (LGPL-3 §4). The proprietary licence must carve this out. |
| `@img/sharp-wasm32` 0.35.5                                                                                                           | Apache-2.0 AND LGPL-3.0-or-later AND MIT | Same as above (not used on Linux x64; installed as an optional platform package) | Same as above                                                                                                                                                                                                                                       |
| `fast-sha256` 1.3.0                                                                                                                  | Unlicense (public domain dedication)     | No conditions                                                                    | None                                                                                                                                                                                                                                                |
| `ffmpeg` and GPL Debian packages                                                                                                     | GPL-2.0+                                 | Separate programs in the same image ("mere aggregation"); not linked             | Provide the source, or a written offer, for the exact package versions in each published image. Simplest: publish the image's package list and point to `snapshot.debian.org`, or mirror the sources.                                               |
| Apache-2.0 packages (`@anthropic-ai/sdk`, `sharp`, `@opentelemetry/api`, `detect-libc`, `reflect-metadata`, `@img/sharp-linux*-x64`) | Apache-2.0                               | Permissive                                                                       | Keep the licence text. Carry over any NOTICE file (none present at these versions; recheck on upgrade).                                                                                                                                             |

## 3. How to meet the obligations (proposal)

1. Generate `THIRD_PARTY_NOTICES.txt` at build time from `node_modules`: every package's licence
   text, plus the full LGPL-3.0 and OFL-1.1 texts. Copy it into the image as
   `/app/THIRD_PARTY_NOTICES.txt` and serve it from Studio's About page.
2. Keep Debian's `/usr/share/doc/*/copyright` in the image, and record `dpkg -l` with each release.
3. For each published image, publish (or offer for three years) the source for its GPL and LGPL
   packages and for libvips.
4. Make the proprietary licence's anti-reverse-engineering clause yield to rights that third-party
   licences grant. PROPRIETARY_LICENCE_DRAFT.md §11 does this.
5. Add a CI check that fails on a new copyleft licence (GPL, AGPL, SSPL, LGPL outside the allowlist)
   in the production tree, so a dependency upgrade can't change the position silently.

## 4. npm production dependency tree (as installed)

| Package                               | Version | Licence (as declared)                    |
| ------------------------------------- | ------- | ---------------------------------------- |
| tslib                                 | 1.14.1  | 0BSD                                     |
| tslib                                 | 2.9.1   | 0BSD                                     |
| @anthropic-ai/sdk                     | 1.7.0   | Apache-2.0                               |
| @img/sharp-linux-x64                  | 0.35.5  | Apache-2.0                               |
| @img/sharp-linuxmusl-x64              | 0.35.5  | Apache-2.0                               |
| @opentelemetry/api                    | 1.10.0  | Apache-2.0                               |
| detect-libc                           | 2.1.2   | Apache-2.0                               |
| reflect-metadata                      | 0.2.2   | Apache-2.0                               |
| sharp                                 | 0.35.5  | Apache-2.0                               |
| @img/sharp-wasm32                     | 0.35.5  | Apache-2.0 AND LGPL-3.0-or-later AND MIT |
| asn1js                                | 3.1.0   | BSD-3-Clause                             |
| fast-uri                              | 3.1.9   | BSD-3-Clause                             |
| fast-uri                              | 4.2.3   | BSD-3-Clause                             |
| light-my-request                      | 6.8.1   | BSD-3-Clause                             |
| secure-json-parse                     | 4.1.1   | BSD-3-Clause                             |
| fastq                                 | 1.20.3  | ISC                                      |
| inherits                              | 2.0.4   | ISC                                      |
| once                                  | 1.4.0   | ISC                                      |
| pg-int8                               | 1.0.1   | ISC                                      |
| semver                                | 7.8.6   | ISC                                      |
| split2                                | 4.2.0   | ISC                                      |
| wrappy                                | 1.0.2   | ISC                                      |
| @img/sharp-libvips-linux-x64          | 1.3.4   | LGPL-3.0-or-later                        |
| @img/sharp-libvips-linuxmusl-x64      | 1.3.4   | LGPL-3.0-or-later                        |
| @babel/runtime                        | 7.29.15 | MIT                                      |
| @deno/linux-x64-glibc                 | 2.9.6   | MIT                                      |
| @emnapi/runtime                       | 1.11.3  | MIT                                      |
| @fastify/ajv-compiler                 | 4.0.8   | MIT                                      |
| @fastify/deepmerge                    | 3.2.4   | MIT                                      |
| @fastify/error                        | 4.3.0   | MIT                                      |
| @fastify/fast-json-stringify-compiler | 5.2.0   | MIT                                      |
| @fastify/forwarded                    | 3.1.2   | MIT                                      |
| @fastify/merge-json-schemas           | 0.2.2   | MIT                                      |
| @fastify/proxy-addr                   | 5.1.3   | MIT                                      |
| @fastify/websocket                    | 11.3.7  | MIT                                      |
| @hexagon/base64                       | 1.1.28  | MIT                                      |
| @img/colour                           | 1.1.0   | MIT                                      |
| @levischuck/tiny-cbor                 | 0.2.11  | MIT                                      |
| @peculiar/asn1-android                | 2.11.1  | MIT                                      |
| @peculiar/asn1-asym-key               | 2.11.1  | MIT                                      |
| @peculiar/asn1-cms                    | 2.11.1  | MIT                                      |
| @peculiar/asn1-csr                    | 2.11.1  | MIT                                      |
| @peculiar/asn1-ecc                    | 2.11.1  | MIT                                      |
| @peculiar/asn1-pfx                    | 2.11.1  | MIT                                      |
| @peculiar/asn1-pkcs8                  | 2.11.1  | MIT                                      |
| @peculiar/asn1-pkcs9                  | 2.11.1  | MIT                                      |
| @peculiar/asn1-rsa                    | 2.11.1  | MIT                                      |
| @peculiar/asn1-schema                 | 2.11.1  | MIT                                      |
| @peculiar/asn1-x509-attr              | 2.11.1  | MIT                                      |
| @peculiar/asn1-x509-post-quantum      | 2.11.1  | MIT                                      |
| @peculiar/asn1-x509                   | 2.11.1  | MIT                                      |
| @peculiar/utils                       | 2.0.3   | MIT                                      |
| @peculiar/x509                        | 2.2.0   | MIT                                      |
| @pinojs/redact                        | 0.4.0   | MIT                                      |
| @redis/bloom                          | 6.3.1   | MIT                                      |
| @redis/client                         | 6.3.1   | MIT                                      |
| @redis/json                           | 6.3.1   | MIT                                      |
| @redis/search                         | 6.3.1   | MIT                                      |
| @redis/time-series                    | 6.3.1   | MIT                                      |
| @simplewebauthn/server                | 14.1.0  | MIT                                      |
| @stablelib/base64                     | 1.0.1   | MIT                                      |
| abstract-logging                      | 2.0.1   | MIT                                      |
| ajv-formats                           | 3.0.1   | MIT                                      |
| ajv                                   | 8.20.0  | MIT                                      |
| atomic-sleep                          | 1.0.0   | MIT                                      |
| avvio                                 | 9.3.1   | MIT                                      |
| cookie                                | 2.0.2   | MIT                                      |
| deno                                  | 2.9.6   | MIT                                      |
| dequal                                | 2.0.3   | MIT                                      |
| duplexify                             | 4.1.3   | MIT                                      |
| end-of-stream                         | 1.4.5   | MIT                                      |
| fast-decode-uri-component             | 1.0.1   | MIT                                      |
| fast-deep-equal                       | 3.1.3   | MIT                                      |
| fast-json-stringify                   | 7.3.10  | MIT                                      |
| fast-querystring                      | 1.1.2   | MIT                                      |
| fastify-plugin                        | 6.0.1   | MIT                                      |
| fastify                               | 5.12.8  | MIT                                      |
| find-my-way                           | 9.10.2  | MIT                                      |
| graphql                               | 16.15.0 | MIT                                      |
| ipaddr.js                             | 2.5.0   | MIT                                      |
| jose                                  | 5.10.0  | MIT                                      |
| json-schema-ref-resolver              | 3.0.1   | MIT                                      |
| json-schema-to-ts                     | 3.1.1   | MIT                                      |
| json-schema-traverse                  | 1.0.0   | MIT                                      |
| on-exit-leak-free                     | 2.1.2   | MIT                                      |
| pg-cloudflare                         | 1.4.1   | MIT                                      |
| pg-connection-string                  | 2.14.1  | MIT                                      |
| pg-pool                               | 3.14.0  | MIT                                      |
| pg-protocol                           | 1.16.1  | MIT                                      |
| pg-types                              | 2.2.0   | MIT                                      |
| pg                                    | 8.23.1  | MIT                                      |
| pgpass                                | 1.0.5   | MIT                                      |
| pino-abstract-transport               | 3.0.0   | MIT                                      |
| pino-std-serializers                  | 7.1.0   | MIT                                      |
| pino                                  | 10.4.0  | MIT                                      |
| postgres-array                        | 2.0.0   | MIT                                      |
| postgres-bytea                        | 1.0.1   | MIT                                      |
| postgres-date                         | 1.0.7   | MIT                                      |
| postgres-interval                     | 1.2.0   | MIT                                      |
| process-warning                       | 5.1.1   | MIT                                      |
| pvtsutils                             | 1.3.6   | MIT                                      |
| pvutils                               | 1.2.0   | MIT                                      |
| quick-format-unescaped                | 4.0.4   | MIT                                      |
| readable-stream                       | 3.6.2   | MIT                                      |
| real-require                          | 1.0.0   | MIT                                      |
| redis                                 | 6.3.1   | MIT                                      |
| require-from-string                   | 2.0.2   | MIT                                      |
| ret                                   | 0.5.1   | MIT                                      |
| reusify                               | 1.1.0   | MIT                                      |
| rfdc                                  | 1.4.1   | MIT                                      |
| safe-buffer                           | 5.2.1   | MIT                                      |
| safe-regex2                           | 5.1.2   | MIT                                      |
| safe-stable-stringify                 | 2.5.0   | MIT                                      |
| set-cookie-parser                     | 3.2.3   | MIT                                      |
| sonic-boom                            | 4.2.1   | MIT                                      |
| standardwebhooks                      | 1.3.0   | MIT                                      |
| stream-shift                          | 1.0.3   | MIT                                      |
| string_decoder                        | 1.3.0   | MIT                                      |
| thread-stream                         | 4.2.1   | MIT                                      |
| toad-cache                            | 3.7.4   | MIT                                      |
| ts-algebra                            | 2.0.0   | MIT                                      |
| tsyringe                              | 4.10.0  | MIT                                      |
| util-deprecate                        | 1.0.2   | MIT                                      |
| ws                                    | 8.23.0  | MIT                                      |
| xtend                                 | 4.0.2   | MIT                                      |
| nodemailer                            | 10.6.1  | MIT-0                                    |
| fast-sha256                           | 1.3.0   | Unlicense                                |
