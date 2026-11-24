#!/usr/bin/env node
/**
 * Generates the website's inner pages from the homepage's own navigation and footer, so every
 * page shares one header, one footer, one stylesheet and the same strict CSP (no inline styles
 * or scripts). The illustrations come from scripts/brand-art.mjs:
 *
 *   level 2 (feature art)  site/art/feature-*.svg   one per page, in the page hero
 *   level 3 (diagrams)     site/art/diagram-*.svg   the "how it works" figure
 *
 * Every claim on these pages comes from docs/features.md, docs/architecture.md or
 * docs/deployment.md; keep them in step when behaviour changes.
 *
 * It also publishes the documentation (docs/*.md, the README's quick start, the client READMEs,
 * SECURITY.md and CHANGELOG.md) as /docs pages, rendered by scripts/markdown.mjs.
 *
 *   node scripts/site-pages.mjs          write site/pages/*.html and site/pages/docs/*.html
 *   node scripts/site-pages.mjs --check  exit 1 if any page differs from what would be written
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createRenderer, plain } from './markdown.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = '/docs';
const home = readFileSync(path.join(root, 'site/index.html'), 'utf8');
// The four-tier architecture drawing for /platform (the archived homepage hero, scoped as hf-*).
const architectureFigure = readFileSync(path.join(root, 'scripts/site-architecture.html'), 'utf8')
  .replace(/^<!--[\s\S]*?-->\n/, '')
  .trimEnd()
  .split('\n')
  .map((line) => (line ? `            ${line}` : line))
  .join('\n');

const slice = (from, to) => {
  const a = home.indexOf(from);
  const b = home.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`homepage marker not found: ${from}`);
  return home.slice(a, b + to.length);
};
// Homepage anchors (#start, #studio…) point back to the homepage from an inner page.
const rehome = (html) => html.replace(/href="#([a-z-]+)"/g, 'href="/#$1"').replace(/ data-spy="[a-z-]+"/g, '');
const navHtml = rehome(slice('<header class="nav" data-nav>', '</header>'));
const footerHtml = rehome(slice('<footer class="footer">', '</footer>'));

/** The SVG's own <title> is its accessible name, so the alt text can't drift from the art. */
const artTitle = (file) => {
  const m = readFileSync(path.join(root, 'site/art', `${file}.svg`), 'utf8').match(/<title id="t">([^<]*)<\/title>/);
  if (!m) throw new Error(`no <title> in site/art/${file}.svg`);
  return m[1]; // already escaped by brand-art.mjs
};

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// --------------------------------------------------------------------------------- pages

/**
 * @typedef {{ h: string, p: string }} Cap
 * @typedef {{
 *   slug: string, path: string, nav: string, title: string, description: string,
 *   kicker: string, h1: string, lede: string, art: string, artW: number,
 *   docs: string, docsLabel: string,
 *   how: { h2: string, lede: string, diagram: string, caption: string },
 *   caps: Cap[], code?: { label: string, h2: string, lede: string, html: string },
 *   facts?: [string, string][],
 * }} Page
 */

/** @type {Page[]} */
const PAGES = [
  {
    slug: 'platform',
    path: '/platform',
    nav: 'Overview',
    title: 'Platform overview',
    description:
      'How Stopalava works: every request passes Sentinel, reaches PostgreSQL under row level security, and is served by Auth, Storage, Realtime, Edge Functions and Webhooks on your own infrastructure.',
    kicker: 'Platform',
    h1: 'One database. <em>Every backend service.</em>',
    lede: 'Stopalava turns PostgreSQL into a complete backend. Each service reads the same users, the same tables and the same row level security policies, so a rule you write once applies to every API.',
    art: 'feature-platform',
    artW: 380,
    docs: `${DOCS}/architecture`,
    docsLabel: 'Read the architecture guide',
    how: {
      h2: 'How a request flows',
      lede: 'Applications call one server. Sentinel inspects the request first; the request then runs inside a transaction as the caller’s database role, so PostgreSQL decides what it may read or change.',
      diagram: 'overview',
      caption:
        'Applications → Sentinel → PostgreSQL, with the five services working on the same database, all on infrastructure you run.',
    },
    caps: [], // the overview lists the service pages instead
    facts: [
      ['1', 'database: PostgreSQL 14 to 17'],
      ['5', 'services on the same rules'],
      ['26', 'built-in Sentinel signatures'],
      ['0', 'services you have to stitch together'],
    ],
  },
  {
    slug: 'database',
    path: '/platform/database',
    nav: 'Database & APIs',
    title: 'Database and APIs',
    description:
      'PostgreSQL with row level security, a REST API generated from your schema, GraphQL, RPC, typed clients and versioned migrations.',
    kicker: 'Database &amp; APIs',
    h1: 'Your schema <em>is the API.</em>',
    lede: 'Tables, relationships, functions and policies in plain SQL. Stopalava generates the REST and GraphQL APIs from them and runs every request as the caller’s role, so row level security is enforced by PostgreSQL itself.',
    art: 'feature-database',
    artW: 360,
    docs: `${DOCS}/database`,
    docsLabel: 'Read the database guide',
    how: {
      h2: 'Every request runs as the caller',
      lede: 'A request opens a transaction, switches to the anon, authenticated or service_role role and exposes the caller’s JWT claims to SQL. Your policies then decide which rows exist for that request.',
      diagram: 'database',
      caption:
        'REST, GraphQL, Realtime and Storage share one path into PostgreSQL, under the caller’s role and your policies.',
    },
    caps: [
      {
        h: 'REST from your tables',
        p: 'Filters, logic groups, JSON paths, ordering, paging, counts and embedded relationships through foreign keys, compatible with PostgREST.',
      },
      {
        h: 'GraphQL and RPC',
        p: 'A GraphQL endpoint at /graphql/v1 shaped like pg_graphql, and SQL functions callable at /rest/v1/rpc with typed bind parameters.',
      },
      {
        h: 'Policies in SQL',
        p: 'auth.uid(), auth.role(), auth.jwt() and auth.aal() are available inside policies, so access rules live next to the data.',
      },
      {
        h: 'Safe by construction',
        p: 'Names are checked against the live schema and quoted; values are always bind parameters. Updates and deletes without a filter are refused.',
      },
      {
        h: 'Versioned migrations',
        p: 'Each migration runs in its own transaction under an advisory lock, with a checksum. Risky statements are rated before they run.',
      },
      {
        h: 'Types for your app',
        p: 'Generated TypeScript types and an OpenAPI description, so the client knows your tables and columns.',
      },
    ],
    code: {
      label: 'SQL and REST example',
      h2: 'Write the rule once',
      lede: 'The policy below protects the REST API, GraphQL, Realtime and every client library at the same time.',
      html: `<span class="k">create table</span> todos (
  id      <span class="t">bigint</span> generated always as identity primary key,
  user_id <span class="t">uuid</span> not null default <span class="f">auth.uid</span>(),
  title   <span class="t">text</span> not null,
  done    <span class="t">boolean</span> not null default false
);
<span class="k">alter table</span> todos <span class="k">enable row level security</span>;
<span class="k">create policy</span> <span class="s">"own todos"</span> on todos for all to authenticated
  using (user_id = <span class="f">auth.uid</span>());

<span class="c">-- Then, over HTTP, each user sees only their own rows:</span>
<span class="c">-- GET /rest/v1/todos?select=id,title&amp;done=eq.false&amp;order=id.desc</span>`,
    },
  },
  {
    slug: 'auth',
    path: '/platform/auth',
    nav: 'Authentication',
    title: 'Authentication',
    description:
      'Email and password, magic links, phone sign-in, passkeys, TOTP multi-factor authentication and sign-in with Apple, Google, Microsoft, GitHub or any OpenID Connect provider.',
    kicker: 'Authentication',
    h1: 'Identity, built for <em>real sign-in flows.</em>',
    lede: 'Users, sessions, linked identities and MFA factors live in the auth schema of your own PostgreSQL. The signed-in user is available to SQL as auth.uid(), so sign-in and data access share one model.',
    art: 'feature-auth',
    artW: 360,
    docs: `${DOCS}/login-providers`,
    docsLabel: 'Read the sign-in guide',
    how: {
      h2: 'From sign-in to row level security',
      lede: 'Auth issues a short-lived access token and a rotating refresh token. Every API reads the token’s claims, and your policies see them through auth.uid(), auth.jwt() and auth.aal().',
      diagram: 'auth',
      caption: 'The token carries the user, the role and the assurance level that policies can require.',
    },
    caps: [
      {
        h: 'Every sign-in method',
        p: 'Email and password, magic links and codes, phone (SMS), passkeys, anonymous users that can become permanent, and native ID tokens.',
      },
      {
        h: 'Providers',
        p: 'Apple, Google, Microsoft, GitHub, GitLab, Discord, Slack and LinkedIn built in, plus any OpenID Connect provider through discovery.',
      },
      {
        h: 'Multi-factor',
        p: 'TOTP authenticator apps and passkeys upgrade the session to aal2. Policies can require it with auth.aal().',
      },
      {
        h: 'Sessions you can see',
        p: 'Refresh tokens rotate on every use; reusing an old one revokes the whole session and raises a Sentinel event.',
      },
      {
        h: 'Careful defaults',
        p: 'scrypt password hashing, constant-time checks, single-use hashed codes, and recovery endpoints that never reveal whether an account exists.',
      },
      {
        h: 'Hooks and admin API',
        p: 'A custom access token hook adds claims from SQL. Admins manage users, links and passkeys through an audited API.',
      },
    ],
    code: {
      label: 'Authentication example',
      h2: 'Sign in, then step up',
      lede: 'One client call starts a provider flow with PKCE; a verified second factor upgrades the same session.',
      html: `<span class="k">await</span> stopalava.auth.<span class="f">signInWithOAuth</span>({ provider: <span class="s">'github'</span> });

<span class="c">// Require a second factor: the session becomes aal2</span>
<span class="k">await</span> stopalava.auth.mfa.<span class="f">challengeAndVerify</span>({
  factorId: factor.id,
  code: <span class="s">'123456'</span>,
});`,
    },
  },
  {
    slug: 'storage',
    path: '/platform/storage',
    nav: 'Storage',
    title: 'Storage',
    description:
      'Public and private buckets on local disk or S3-compatible storage, with access decided by your policies, resumable uploads, signed URLs and on-the-fly image transformations.',
    kicker: 'Storage',
    h1: 'Files under <em>the same rules as your data.</em>',
    lede: 'Buckets and object metadata are rows in PostgreSQL, so the policies you already write decide who can read, upload, replace or delete a file. The bytes stay on local disk or any S3-compatible service.',
    art: 'feature-storage',
    artW: 360,
    docs: `${DOCS}/storage`,
    docsLabel: 'Read the storage guide',
    how: {
      h2: 'Metadata in PostgreSQL, bytes where you choose',
      lede: 'A request is checked against the object’s row and your storage policies first; only then are bytes read from, or written to, the backend.',
      diagram: 'storage',
      caption: 'Policies decide; disk or S3 holds the bytes.',
    },
    caps: [
      {
        h: 'Uploads of any size',
        p: 'Simple, resumable (TUS, up to 50 GB), signed upload URLs and S3 multipart.',
      },
      {
        h: 'S3-compatible API',
        p: 'Works with the AWS CLI and SDKs and rclone, with scoped, revocable access keys.',
      },
      {
        h: 'Image transformations',
        p: 'Resize (cover, contain or fill) and convert to WebP, AVIF, JPEG or PNG on request, with results cached on disk.',
      },
      {
        h: 'Versioning and retention',
        p: 'Keep replaced and deleted files, restore versions, and enforce governance or compliance locks in the database.',
      },
      {
        h: 'Encryption',
        p: 'AES-256-GCM with per-file keys wrapped by local keys or AWS KMS, plus S3 server-side encryption.',
      },
      {
        h: 'Policy debugger',
        p: 'See, policy by policy, why a user can or cannot read, upload, replace or delete a file.',
      },
    ],
    code: {
      label: 'Storage example',
      h2: 'Upload, then serve a resized copy',
      lede: 'The upload is allowed or refused by your bucket’s policies; the transformation happens on request.',
      html: `<span class="k">const</span> avatars = stopalava.storage.<span class="f">from</span>(<span class="s">'avatars'</span>);
<span class="k">await</span> avatars.<span class="f">upload</span>(<span class="s">\`\${userId}/me.png\`</span>, file, { upsert: <span class="t">true</span> });

<span class="c">// Resized on the fly: WebP, 200px wide</span>
stopalava.storage.<span class="f">from</span>(<span class="s">'public-assets'</span>)
  .<span class="f">getPublicUrl</span>(<span class="s">'hero.jpg'</span>, { transform: { width: <span class="t">200</span>, format: <span class="s">'webp'</span> } });`,
    },
  },
  {
    slug: 'realtime',
    path: '/platform/realtime',
    nav: 'Realtime',
    title: 'Realtime',
    description:
      'Database changes, broadcast and presence over WebSockets, with row level security applied to every event.',
    kicker: 'Realtime',
    h1: 'Live data, <em>filtered by your policies.</em>',
    lede: 'Subscribe to inserts, updates and deletes as they happen. Each event is re-read as the subscriber before it is sent, so users receive only the rows their policies allow.',
    art: 'feature-realtime',
    artW: 360,
    docs: `${DOCS}/architecture`,
    docsLabel: 'Read how Realtime works',
    how: {
      h2: 'Only the key travels',
      lede: 'A change sends just its primary key through PostgreSQL NOTIFY. Each server re-reads the row as every subscriber, under their role, before anything leaves the database.',
      diagram: 'realtime',
      caption: 'NOTIFY carries the key; RLS decides what each subscriber receives.',
    },
    caps: [
      {
        h: 'Database changes',
        p: 'INSERT, UPDATE and DELETE events per table, with the same filters as the REST API.',
      },
      {
        h: 'Broadcast',
        p: 'Send messages to everyone in a channel, from clients, from SQL with realtime.send(), or over HTTP.',
      },
      {
        h: 'Presence',
        p: 'Track who is online in a channel, with periodic sync and expiry of stale entries.',
      },
      {
        h: 'Private channels',
        p: 'Authorized by RLS policies on realtime.messages, with realtime.topic() available inside them.',
      },
      {
        h: 'Several servers',
        p: 'Events and broadcasts cross servers through PostgreSQL NOTIFY; no extra message broker.',
      },
      {
        h: 'Limits that protect you',
        p: 'Caps on subscriptions, payload size and message rate per connection; socket floods are flagged by Sentinel.',
      },
    ],
    code: {
      label: 'Realtime example',
      h2: 'Subscribe to rows and rooms',
      lede: "Turn a table on with SELECT realtime.enable('public.todos'), then listen from the client.",
      html: `stopalava.realtime.<span class="f">subscribe</span>(
  { table: <span class="s">'todos'</span>, event: <span class="s">'INSERT'</span>, filter: { done: <span class="s">'eq.false'</span> } },
  (change) =&gt; <span class="f">render</span>(change.record),
);

<span class="k">const</span> room = stopalava.<span class="f">channel</span>(<span class="s">'room:42'</span>, { private: <span class="t">true</span> });
room.<span class="f">on</span>(<span class="s">'broadcast'</span>, { event: <span class="s">'cursor'</span> }, ({ payload }) =&gt; <span class="f">move</span>(payload));`,
    },
  },
  {
    slug: 'functions',
    path: '/platform/functions',
    nav: 'Edge Functions',
    title: 'Edge Functions',
    description:
      'TypeScript functions in a locked-down Deno sandbox: no file or network access except through an egress gateway, time and memory limits, schedules and streaming.',
    kicker: 'Edge Functions',
    h1: 'Server-side logic, <em>in a locked-down sandbox.</em>',
    lede: 'TypeScript functions for payments, email and third-party APIs. Each request runs in a fresh Deno process with no permissions, and outbound calls go through Stopalava’s egress gateway.',
    art: 'feature-functions',
    artW: 360,
    docs: `${DOCS}/functions`,
    docsLabel: 'Read the Edge Functions guide',
    how: {
      h2: 'One request, one sandbox',
      lede: 'The caller’s Authorization header is passed on, so a function calls the API as that user and your policies still apply.',
      diagram: 'functions',
      caption: 'A fresh process per request; outbound traffic only through the gateway.',
    },
    caps: [
      {
        h: 'Isolated by default',
        p: 'No file access beyond its own source, no environment beyond the variables you grant, and code can’t load at runtime.',
      },
      {
        h: 'Egress gateway',
        p: 'fetch() is checked against your allow-list and private networks are refused, with per-invocation request and size limits.',
      },
      {
        h: 'Warm instances',
        p: 'Processes start ahead with the code loaded and are still single-use, so nothing passes between requests.',
      },
      {
        h: 'Streaming',
        p: 'Server-Sent Events and progress updates reach the caller chunk by chunk; a disconnect stops the function.',
      },
      {
        h: 'Schedules',
        p: 'Cron schedules in UTC, where exactly one server runs each job, without pg_cron.',
      },
      {
        h: 'Secrets and logs',
        p: 'Encrypted project secrets, and a log of every invocation with its output and outbound requests.',
      },
    ],
    code: {
      label: 'Edge Function example',
      h2: 'Deploy a function, call it from the app',
      lede: 'One file per function, deployed from Studio or the admin API.',
      html: `Deno.<span class="f">serve</span>(<span class="k">async</span> (req) =&gt; {
  <span class="k">const</span> { name } = <span class="k">await</span> req.<span class="f">json</span>();
  <span class="k">return</span> Response.<span class="f">json</span>({ message: <span class="s">\`Hello, \${name}!\`</span> });
});

<span class="c">// From the app</span>
<span class="k">await</span> stopalava.functions.<span class="f">invoke</span>(<span class="s">'hello'</span>, { body: { name: <span class="s">'Ada'</span> } });`,
    },
  },
  {
    slug: 'webhooks',
    path: '/platform/webhooks',
    nav: 'Webhooks',
    title: 'Database webhooks',
    description:
      'Signed HTTP calls when rows change, queued in the same transaction, retried with backoff and protected against SSRF.',
    kicker: 'Webhooks',
    h1: 'Tell other systems <em>when rows change.</em>',
    lede: 'Call an HTTP endpoint when rows are inserted, updated or deleted. The event is queued in the same transaction as the change, so a webhook is never sent for a change that was rolled back.',
    art: 'feature-webhooks',
    artW: 360,
    docs: `${DOCS}/features#6-database-webhooks`,
    docsLabel: 'Read the webhooks reference',
    how: {
      h2: 'Queued with the change, delivered after commit',
      lede: 'The event is written in the same transaction as the row change. After commit, Stopalava delivers it signed and retries failures with exponential backoff.',
      diagram: 'webhooks',
      caption: 'Committed changes only; signed, retried and recorded.',
    },
    caps: [
      {
        h: 'Transactional',
        p: 'Events are queued with the row change, so rolled-back changes never send a webhook.',
      },
      {
        h: 'Signed deliveries',
        p: 'HMAC-SHA256 over the timestamp and body in x-stopalava-signature; secrets can be rotated.',
      },
      {
        h: 'Retries',
        p: '10-second timeout and exponential backoff from 10 seconds to an hour; after 8 attempts a delivery is marked dead and can be retried.',
      },
      {
        h: 'SSRF protection',
        p: 'Private, loopback, link-local and metadata addresses are refused at creation, before each delivery and at connect time.',
      },
      {
        h: 'History',
        p: 'Every delivery is recorded per webhook. Enable and disable without deleting.',
      },
      {
        h: 'Plain payloads',
        p: 'type, schema, table, record and old_record, ready for any HTTP endpoint.',
      },
    ],
    code: {
      label: 'Webhook signature check',
      h2: 'Verify every delivery',
      lede: 'Your endpoint recomputes the signature from the timestamp and the raw body before trusting the payload.',
      html: `<span class="c">// x-stopalava-signature: t=&lt;timestamp&gt;,v1=&lt;hex HMAC-SHA256&gt;</span>
<span class="k">const</span> { t, v1 } = Object.<span class="f">fromEntries</span>(
  header.<span class="f">split</span>(<span class="s">','</span>).<span class="f">map</span>((p) =&gt; p.<span class="f">split</span>(<span class="s">'='</span>)),
);
<span class="k">const</span> expected = <span class="f">createHmac</span>(<span class="s">'sha256'</span>, secret)
  .<span class="f">update</span>(<span class="s">\`\${t}.\${rawBody}\`</span>)
  .<span class="f">digest</span>(<span class="s">'hex'</span>);
<span class="k">if</span> (!<span class="f">timingSafeEqual</span>(Buffer.<span class="f">from</span>(v1), Buffer.<span class="f">from</span>(expected))) <span class="k">throw</span> <span class="k">new</span> Error(<span class="s">'bad signature'</span>);`,
    },
  },
  {
    slug: 'sentinel',
    path: '/platform/sentinel',
    nav: 'Sentinel Security',
    title: 'Sentinel security',
    description:
      'Sentinel inspects every request before it reaches your data: attack signatures, behavioural detection, shared rate limits, IP reputation and a posture audit.',
    kicker: 'Sentinel Security',
    h1: 'Every request is inspected <em>before it reaches your data.</em>',
    lede: 'Sentinel is part of the request path, not an add-on. It normalizes and scores each request, watches behaviour across requests, and shares its limits and blocks between every server.',
    art: 'feature-sentinel',
    artW: 360,
    docs: `${DOCS}/security`,
    docsLabel: 'Read the security guide',
    how: {
      h2: 'Inspected twice, then watched',
      lede: 'Before routing, Sentinel applies IP blocks, rate limits and signatures; after the body is parsed it inspects that too, then watches the outcome. A request whose score reaches the block score is refused with 403.',
      diagram: 'sentinel',
      caption: 'Blocked requests never reach PostgreSQL.',
    },
    caps: [
      {
        h: 'Attack signatures',
        p: '26 built-in rules for SQL injection, XSS, path traversal, command injection, SSRF to cloud metadata and more, plus your own.',
      },
      {
        h: 'Evasion-resistant',
        p: 'Inputs are normalized first: layered URL encoding, HTML and Unicode escapes, full-width characters, null bytes and SQL comments.',
      },
      {
        h: 'Behavioural detection',
        p: 'Content discovery, token guessing, brute force, credential stuffing, request floods, session hijack and RLS probing.',
      },
      {
        h: 'Shared limits',
        p: 'Rate limits, lockouts and reputation count across every server, and blocks reach them all within a second.',
      },
      {
        h: 'Signed rule feed',
        p: 'New signatures arrive without upgrading, from an Ed25519-signed feed; tampered feeds are refused.',
      },
      {
        h: 'Posture audit',
        p: 'Finds tables without RLS, risky functions and extensions, public buckets and weak secrets.',
      },
    ],
    code: {
      label: 'Sentinel rule test',
      h2: 'See what a request would trigger',
      lede: 'The firewall tester shows which rules match a sample, without sending it to your data.',
      html: `<span class="c"># Service key only: the tester changes nothing</span>
<span class="k">POST</span> /sentinel/v1/test
{
  <span class="s">"path"</span>: <span class="s">"/rest/v1/todos"</span>,
  <span class="s">"query"</span>: <span class="s">"id=eq.1 union select password from auth.users"</span>
}

<span class="c"># → { "matches": [ …rule, severity, mode… ], "score": … }</span>
<span class="c">#   A score of SENTINEL_BLOCK_SCORE (default 5) or more is blocked.</span>`,
    },
  },
  {
    slug: 'self-hosting',
    path: '/platform/self-hosting',
    nav: 'Self-hosting',
    title: 'Self-hosting',
    description:
      'Run Stopalava on your own server with Docker: PostgreSQL never exposed, automatic HTTPS, locked-down containers, encrypted backups with restore tests, and scaling out behind a load balancer.',
    kicker: 'Self-hosting',
    h1: 'Your infrastructure. <em>Your data.</em>',
    lede: 'One command writes a secure deployment for a single server with Docker. Nothing leaves your infrastructure unless you configure it to.',
    art: 'feature-selfhost',
    artW: 380,
    docs: `${DOCS}/deployment`,
    docsLabel: 'Read the deployment guide',
    how: {
      h2: 'What runs on your server',
      lede: 'Caddy is the only public service. Stopalava runs behind it with a read-only filesystem; PostgreSQL, file storage and backups stay on your private network.',
      diagram: 'self-hosting',
      caption: 'Only Caddy faces the internet.',
    },
    caps: [
      {
        h: 'Private database',
        p: 'PostgreSQL 17 is never exposed. Stopalava connects as a non-superuser owner role and never sees the superuser password.',
      },
      {
        h: 'Automatic HTTPS',
        p: 'Caddy obtains certificates from Let’s Encrypt and adds security headers.',
      },
      {
        h: 'Locked-down containers',
        p: 'Pinned version, read-only root filesystem, no Linux capabilities and no-new-privileges.',
      },
      {
        h: 'Backups that are tested',
        p: 'Daily encrypted backups of the database and storage files together, each test-restored; point-in-time recovery is optional.',
      },
      {
        h: 'Scale out',
        p: 'Several instances behind a load balancer, with serialized migrations and Sentinel limits shared between servers.',
      },
      {
        h: 'Health and metrics',
        p: 'Liveness and readiness endpoints for Kubernetes, graceful shutdown, JSON logs and Prometheus metrics.',
      },
    ],
    code: {
      label: 'Deployment commands',
      h2: 'From nothing to HTTPS',
      lede: 'Generate the deployment, copy it to your server and start it. The first owner is created with a one-time invitation.',
      html: `npx stopalava deploy init --domain api.example.com --email you@example.com
scp -r deploy you@server:
ssh you@server <span class="s">'cd deploy &amp;&amp; docker compose up -d'</span>
ssh you@server <span class="s">'cd deploy &amp;&amp; docker compose exec stopalava node dist/index.js invite-owner you@example.com'</span>`,
    },
  },
];

const SERVICE_ORDER = ['database', 'auth', 'storage', 'realtime', 'functions', 'webhooks', 'sentinel', 'self-hosting'];
const bySlug = Object.fromEntries(PAGES.map((p) => [p.slug, p]));

// ------------------------------------------------------------------------------- render

function nav(page) {
  // Mark the current page in the header so screen readers and the styles know where you are.
  return navHtml.replace(`href="${page.path}"`, `href="${page.path}" aria-current="page"`);
}

function serviceCards(exclude) {
  return SERVICE_ORDER.filter((s) => s !== exclude)
    .map((s) => {
      const p = bySlug[s];
      return `            <li>
              <a class="svc-card" href="${p.path}">
                <b>${esc(p.nav)}</b>
                <span>${esc(p.description.split(/(?<=\.)\s/)[0])}</span>
              </a>
            </li>`;
    })
    .join('\n');
}

function render(p) {
  const isOverview = p.slug === 'platform';
  const crumbs = isOverview
    ? `<li><a href="/">Home</a></li><li aria-current="page">Platform</li>`
    : `<li><a href="/">Home</a></li><li><a href="/platform">Platform</a></li><li aria-current="page">${esc(p.nav)}</li>`;
  const facts = p.facts
    ? `
          <dl class="page-facts">
${p.facts.map(([n, l]) => `            <div><dt>${n}</dt><dd>${l}</dd></div>`).join('\n')}
          </dl>`
    : '';
  const caps = p.caps.length
    ? `
      <section class="section section-tint" aria-labelledby="caps-title">
        <div class="wrap">
          <header class="section-head">
            <p class="kicker"><span>02</span>Capabilities</p>
            <h2 id="caps-title">What you get</h2>
          </header>
          <ul class="cap-grid">
${p.caps.map((c) => `            <li class="cap">\n              <h3>${c.h}</h3>\n              <p>${c.p}</p>\n            </li>`).join('\n')}
          </ul>
        </div>
      </section>`
    : '';
  const code = p.code
    ? `
      <section class="section" aria-labelledby="code-title">
        <div class="wrap page-code">
          <header class="section-head">
            <p class="kicker"><span>03</span>In practice</p>
            <h2 id="code-title">${p.code.h2}</h2>
            <p class="section-lede">${p.code.lede}</p>
            <a class="more" href="${p.docs}">${p.docsLabel}</a>
          </header>
          <pre class="code" aria-label="${p.code.label}"><code>${p.code.html}</code></pre>
        </div>
      </section>`
    : '';
  const architecture = isOverview
    ? `
      <section class="section" aria-labelledby="tiers-title">
        <div class="wrap">
          <header class="section-head">
            <p class="kicker"><span>02</span>Architecture</p>
            <h2 id="tiers-title">Four tiers, from your infrastructure up</h2>
            <p class="section-lede">PostgreSQL holds your data. Auth, Storage, Realtime, Edge Functions and Webhooks work on it. Sentinel inspects every request. All of it runs on infrastructure you choose and control.</p>
          </header>
          <div class="arch-tiers">
${architectureFigure}
          </div>
        </div>
      </section>`
    : '';
  const related = isOverview
    ? `
      <section class="section section-tint" aria-labelledby="services-title">
        <div class="wrap">
          <header class="section-head">
            <p class="kicker"><span>03</span>Services</p>
            <h2 id="services-title">Explore each part of the platform</h2>
            <p class="section-lede">Each page explains what the service does, how it reaches your data and how to use it.</p>
          </header>
          <ul class="svc-grid">
${serviceCards(null)}
          </ul>
        </div>
      </section>`
    : `
      <section class="section section-related" aria-labelledby="related-title">
        <div class="wrap">
          <header class="section-head">
            <p class="kicker"><span>04</span>Platform</p>
            <h2 id="related-title">Works with the rest of Stopalava</h2>
          </header>
          <ul class="svc-grid">
${serviceCards(p.slug)}
          </ul>
        </div>
      </section>`;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(p.title)} · Stopalava</title>
    <meta name="description" content="${esc(p.description)}" />
    <meta name="theme-color" content="#f5f2ea" />
    <link rel="icon" href="/site/mark.svg" type="image/svg+xml" />
    <link rel="preload" href="/site/fonts/instrument-sans.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="/site/site.css" />
    <script src="/site/boot.js"></script>
    <script type="module" src="/site/site.js"></script>
  </head>
  <body class="inner">
    <a class="skip" href="#main">Skip to content</a>

    <!-- Generated by scripts/site-pages.mjs: edit the script, not this file. -->
    ${nav(p)}

    <main id="main">
      <section class="page-hero" aria-labelledby="page-title">
        <div class="wrap page-hero-grid">
          <div class="page-hero-copy">
            <nav class="crumbs" aria-label="Breadcrumb"><ol>${crumbs}</ol></nav>
            <p class="kicker"><span>${isOverview ? '00' : '01'}</span>${p.kicker}</p>
            <h1 id="page-title">${p.h1}</h1>
            <p class="lede">${p.lede}</p>
            <div class="cta-row">
              <a class="btn btn-primary btn-lg" href="/#start">Start building <span aria-hidden="true">→</span></a>
              <a class="btn btn-line btn-lg" href="${p.docs}">${p.docsLabel}</a>
            </div>
          </div>
          <figure class="page-art">
            <img src="/site/art/${p.art}.svg" width="${p.artW}" height="240" alt="${artTitle(p.art)}" decoding="async" />
          </figure>
        </div>
      </section>

      <section class="section" aria-labelledby="how-title">
        <div class="wrap">
          <header class="section-head">
            <p class="kicker"><span>01</span>How it works</p>
            <h2 id="how-title">${p.how.h2}</h2>
            <p class="section-lede">${p.how.lede}</p>
          </header>
          <figure class="diagram" tabindex="0" aria-label="Diagram: scroll sideways on small screens">
            <img
              src="/site/art/diagram-${p.how.diagram}.svg"
              alt="${artTitle(`diagram-${p.how.diagram}`)}"
              loading="lazy"
              decoding="async"
            />
            <figcaption>${p.how.caption}</figcaption>
          </figure>${facts}
        </div>
      </section>
${architecture}${caps}${code}${related}
    </main>

    ${footerHtml}
  </body>
</html>
`;
}

// --------------------------------------------------------------------------------- pricing

/**
 * The commercial catalogue from the owner's specification (docs/commercial/STRATEGY.md), in US
 * dollars before tax. Annual billing is ten times the monthly price (two months free). Stopalava
 * Buttons lead to the quick start or the self-hosting guide until Stripe checkout and a sales
 * contact are wired (docs/roadmap/BEFORE-STRIPE.md lists everything to finish first).
 */
const CLOUD_PLANS = [
  {
    id: 'cloud-free',
    name: 'Free',
    tagline: 'For learning, testing, prototypes and evaluation.',
    price: '$0',
    unit: 'a month',
    note: 'Clearly defined allowances, not unlimited production',
    cta: { label: 'Get started', href: '/docs/quick-start' },
    includes: [
      '1 project',
      'Shared compute',
      'PostgreSQL, Auth, Row Level Security, Storage, Realtime, Edge Functions and Webhooks',
      'Basic Sentinel protection',
      'Basic Studio',
      'Developer documentation',
    ],
  },
  {
    id: 'cloud-developer',
    name: 'Developer',
    tagline: 'For individual developers and small projects.',
    price: '$19',
    unit: 'a month',
    note: 'or $190 a year, two months free',
    cta: { label: 'Get started', href: '/docs/quick-start' },
    includes: [
      'Up to 3 projects',
      'Larger resource allowances',
      'Database backups',
      'Sentinel security monitoring',
      'API and SDK access',
      'Functions and Webhooks',
      'Project logs and analytics',
      'Basic monitoring',
      'Email support',
    ],
  },
  {
    id: 'cloud-pro',
    name: 'Pro',
    tagline: 'The entry point for production applications.',
    price: '$49',
    unit: 'a month',
    note: 'or $490 a year, two months free',
    featured: 'Recommended for production',
    cta: { label: 'Get started', href: '/docs/quick-start' },
    includes: [
      'Up to 10 projects',
      'Higher compute allocation',
      'Automated backup options',
      'Advanced Sentinel policies',
      'Advanced observability',
      'Higher API and Realtime quotas',
      'Storage lifecycle management',
      'Team collaboration',
      'Priority support',
    ],
  },
  {
    id: 'cloud-scale',
    name: 'Scale',
    tagline: 'For growing SaaS companies.',
    price: '$149',
    unit: 'a month',
    note: 'or $1,490 a year, two months free',
    cta: { label: 'Get started', href: '/docs/quick-start' },
    includes: [
      'Up to 25 projects',
      'Increased compute and connection limits',
      'Advanced backup and restore options',
      'Advanced security and audit history',
      'Increased Realtime capacity',
      'Increased function execution capacity',
      'Team permissions',
      'Performance insights',
      'Priority technical support',
    ],
  },
  {
    id: 'cloud-business',
    name: 'Business',
    tagline: 'For companies operating multiple applications.',
    price: '$399',
    unit: 'a month',
    note: 'or $3,990 a year, two months free',
    cta: { label: 'Get started', href: '/docs/quick-start' },
    includes: [
      'Up to 50 projects',
      'Higher resource allocations',
      'Organisation and project RBAC',
      'Advanced security controls',
      'Extended audit retention',
      'Disaster recovery options',
      'Team management',
      'Usage and cost intelligence',
      'Dedicated support channel',
    ],
  },
  {
    id: 'cloud-enterprise',
    name: 'Enterprise Cloud',
    tagline: 'For large organisations.',
    price: 'Custom',
    unit: 'contract pricing',
    note: 'Quoted for your organisation',
    cta: { label: 'Plan your deployment', href: '/platform/self-hosting' },
    includes: [
      'Dedicated infrastructure',
      'High availability',
      'Private networking',
      'Enterprise SSO',
      'Advanced compliance capabilities',
      'Custom backup and recovery',
      'Custom resource allocations',
      'SLA and support agreements',
      'Custom capacity and contracts',
    ],
  },
];

/** Monthly allowances per Cloud plan (Free, Developer, Pro, Business). */
const CLOUD_QUOTAS = [
  ['Projects', '1', '3', '10', '50'],
  ['Database storage', '500 MB', '2 GB', '10 GB', '50 GB'],
  ['File storage', '1 GB', '10 GB', '50 GB', '250 GB'],
  ['Egress', '5 GB', '50 GB', '250 GB', '1 TB'],
  ['Monthly active users', '50,000', '25,000', '100,000', '500,000'],
  ['Realtime messages', '100K', '1M', '5M', '20M'],
  ['Edge Function invocations', '100K', '500K', '2M', '10M'],
];

const SELF_HOSTED_PLANS = [
  {
    id: 'sh-developer',
    name: 'Developer',
    tagline: 'One production installation for an individual developer.',
    price: '$49',
    unit: 'a month',
    note: 'or $490 a year, two months free',
    cta: { label: 'Get started', href: '/docs/quick-start' },
    includes: [
      'One production installation',
      'One project',
      'Docker deployment',
      'PostgreSQL, Authentication, Storage, Realtime, Edge Functions and Webhooks',
      'Sentinel',
      'Studio',
      'Standard updates',
      'Documentation',
    ],
  },
  {
    id: 'sh-professional',
    name: 'Professional',
    tagline: 'For commercial applications in production.',
    price: '$149',
    unit: 'a month',
    note: 'or $1,490 a year, two months free',
    featured: 'Recommended for production',
    cta: { label: 'Get started', href: '/docs/quick-start' },
    includes: [
      'One production deployment',
      'Up to 5 projects',
      'Multiple environments, subject to your server capacity',
      'Full platform functionality',
      'Advanced Sentinel capabilities',
      'Backup and restore tools',
      'Monitoring and diagnostics',
      'API and SDK access',
      'Update management',
      'Email technical support',
    ],
  },
  {
    id: 'sh-business',
    name: 'Business',
    tagline: 'For organisations running several deployments.',
    price: '$399',
    unit: 'a month',
    note: 'or $3,990 a year, two months free',
    cta: { label: 'Get started', href: '/docs/quick-start' },
    includes: [
      'Up to 3 production deployments',
      'Up to 20 projects',
      'Team access and RBAC',
      'Advanced audit controls',
      'Backup and recovery management',
      'Deployment tools',
      'Multi-instance capabilities where supported',
      'Extended operational monitoring',
      'Priority support',
    ],
  },
  {
    id: 'sh-enterprise',
    name: 'Enterprise',
    tagline: 'Contract-defined installations and support.',
    price: 'Custom',
    unit: 'contract pricing',
    note: 'Quoted for your deployment',
    cta: { label: 'Plan your deployment', href: '/platform/self-hosting' },
    includes: [
      'Custom installation entitlements',
      'High-availability architecture',
      'Enterprise identity management',
      'Dedicated support',
      'Deployment assistance',
      'Custom security policies',
      'Disaster recovery architecture',
      'Custom licensing agreements',
    ],
  },
];

const SELF_HOSTED_TARGETS = [
  'Ubuntu VPS',
  'Dedicated servers',
  'Your own physical servers',
  'Private cloud',
  'Hetzner',
  'Contabo',
  'AWS',
  'Microsoft Azure',
  'Google Cloud',
];

const ENTERPRISE_FEATURES = [
  'Dedicated deployment architecture',
  'High availability and disaster recovery',
  'Advanced backup policies',
  'Centralised monitoring',
  'Advanced Sentinel security controls',
  'Extended audit retention',
  'Advanced organisational RBAC',
  'Enterprise SSO',
  'Compliance evidence',
  'Priority technical support',
  'Custom service-level agreements',
  'Deployment and migration assistance',
];

const ENTERPRISE_DEPLOYMENTS = [
  'Your own infrastructure',
  'Private cloud',
  'Dedicated servers',
  'Dedicated managed infrastructure',
  'High-availability architectures',
  'Multiple environments and locations',
];

const SERVICES = [
  ['Initial self-hosted installation', '$299–$999'],
  ['Enterprise deployment', '$2,500–$15,000+'],
  ['Database migration', '$500–$5,000+'],
  ['Managed upgrade service', '$99–$499 a month'],
  ['Dedicated monitoring', '$99–$499 a month'],
  ['Additional production deployment', '$49–$149 a month'],
  ['Premium technical support', '$199–$999 a month'],
  ['Training and onboarding', '$500–$2,500'],
  ['Custom integration', 'Quoted separately'],
];

const OVERAGE = [
  ['Automatic overage', 'You turn on additional consumption and pay published rates for usage beyond your allowance.'],
  ['Spending cap', 'You set the most you are willing to spend on additional usage each month.'],
  ['Hard limit', 'Further consumption stops when an allowance is reached. Nothing is deleted.'],
];

const FAQ = [
  [
    'Which should I choose: Cloud or Self-Hosted?',
    'Choose Cloud if you would rather we run the infrastructure. Choose Self-Hosted to run Stopalava on servers you choose and pay for, with a licence from us. Enterprise covers advanced deployments of either kind.',
  ],
  [
    'Do I pay Stopalava for my own servers’ usage?',
    'No. On Self-Hosted you pay your infrastructure provider directly for compute, storage and bandwidth. Stopalava charges for the licence, deployments, updates and support, never per API request on your own infrastructure.',
  ],
  [
    'What is the difference between a project and its resources?',
    'A project is one backend. Each plan includes a number of projects and, on Cloud, a resource allowance: database and file storage, egress, active users, realtime messages, function invocations and logs. One project does not mean unlimited resources.',
  ],
  [
    'What happens when I reach an allowance on Cloud?',
    'You get alerts at 50%, 80%, 90% and 100%, and before any billable overage. You choose what happens next: automatic overage, a spending cap or a hard limit. Data is never deleted, and Sentinel’s essential protection stays on.',
  ],
  [
    'What counts as a production installation?',
    'One self-hosted Stopalava deployment that serves live users, with its replicas behind one address. Development and test installations don’t count.',
  ],
  [
    'What happens if my self-hosted subscription ends?',
    'Your backend keeps running and your data stays where it is. A licence-service outage never shuts it down. Updates, security patches and support stop until you renew.',
  ],
  [
    'Do you have access to my servers or my data?',
    'No. Self-hosted Stopalava has no hidden administrative access, and licensing never sends your application data. We access an installation only when you grant it for a support case.',
  ],
  [
    'Can I use the client libraries in my apps?',
    'Yes. The JavaScript, Python, Dart, Kotlin and Swift clients are licensed under Apache-2.0 on every plan, so you can ship them in your apps.',
  ],
  [
    'Is annual billing cheaper?',
    'Yes. Annual subscriptions cost ten times the monthly price: two months free. Enterprise pricing is set by contract.',
  ],
  ['Which currency are prices in?', 'US dollars, excluding applicable taxes.'],
];

function renderPricing() {
  const page = { path: '/pricing' };
  const card = (p) => {
    const cta = p.cta.href
      ? `<a class="btn ${p.featured ? 'btn-primary' : 'btn-line'} btn-lg" href="${p.cta.href}">${esc(p.cta.label)}</a>`
      : `<span class="btn btn-line btn-lg price-soon" aria-disabled="true">${esc(p.cta.label)}</span>`;
    return `            <li class="price-card${p.featured ? ' is-featured' : ''}" aria-labelledby="plan-${p.id}">
              ${p.featured ? `<p class="price-flag">${esc(p.featured)}</p>` : ''}
              <h3 id="plan-${p.id}">${esc(p.name)}</h3>
              <p class="price-tagline">${esc(p.tagline)}</p>
              <p class="price-amount"><span>${esc(p.price)}</span> ${esc(p.unit)}</p>
              <p class="price-note">${esc(p.note)}</p>
              ${cta}
              <ul class="price-list">
${p.includes.map((i) => `                <li>${esc(i)}</li>`).join('\n')}
              </ul>
            </li>`;
  };
  const head = (n, kicker, id, title, lede, badge = '') => `          <header class="section-head">
            <p class="kicker"><span>${n}</span>${kicker}${badge}</p>
            <h2 id="${id}">${title}</h2>
            <p class="section-lede">${lede}</p>
          </header>`;
  const table = (
    label,
    cols,
    rows,
  ) => `          <div class="doc-table price-compare" tabindex="0" role="region" aria-label="${esc(label)}">
            <table>
              <thead><tr>${cols.map((c) => `<th scope="col">${esc(c)}</th>`).join('')}</tr></thead>
              <tbody>
${rows.map(([f, ...v]) => `                <tr><th scope="row">${esc(f)}</th>${v.map((x) => `<td>${esc(x)}</td>`).join('')}</tr>`).join('\n')}
              </tbody>
            </table>
          </div>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Pricing · Stopalava</title>
    <meta name="description" content="Stopalava pricing: Cloud from free to Business, Self-Hosted licences from $49 a month on your own infrastructure, and Enterprise from $1,500 a month. Prices in US dollars." />
    <meta name="theme-color" content="#f5f2ea" />
    <link rel="icon" href="/site/mark.svg" type="image/svg+xml" />
    <link rel="preload" href="/site/fonts/instrument-sans.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="/site/site.css" />
    <script src="/site/boot.js"></script>
    <script type="module" src="/site/site.js"></script>
  </head>
  <body class="inner">
    <a class="skip" href="#main">Skip to content</a>

    <!-- Generated by scripts/site-pages.mjs: edit the script, not this file. -->
    ${nav(page)}

    <main id="main">
      <section class="page-hero price-hero" aria-labelledby="page-title">
        <div class="wrap">
          <nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li aria-current="page">Pricing</li></ol></nav>
          <p class="kicker"><span>00</span>Pricing</p>
          <h1 id="page-title">Your backend. Your infrastructure. <em>Your control.</em></h1>
          <p class="lede">One platform, three ways to run it: managed by us on Stopalava Cloud, licensed for your own servers with Self-Hosted, or an Enterprise deployment built around your organisation.</p>
          <nav class="price-jump" aria-label="Pricing sections">
            <a href="#cloud">Cloud</a><a href="#self-hosted">Self-Hosted</a><a href="#enterprise">Enterprise</a><a href="#services">Services</a>
          </nav>
        </div>
      </section>

      <section class="section price-section" id="cloud" aria-labelledby="cloud-title">
        <div class="wrap">
${head('01', 'Stopalava Cloud', 'cloud-title', 'Managed by us. <em>You build.</em>', 'We run the infrastructure, availability, database operations, upgrades, backups and security updates. You build your application. Monthly or annual subscriptions with clear allowances.')}
          <ul class="price-grid price-grid-3">
${CLOUD_PLANS.map(card).join('\n')}
          </ul>

          <h3 class="price-subhead" id="cloud-allowances">Included allowances each month</h3>
${table('Cloud allowances', ['Resource', 'Free', 'Developer', 'Pro', 'Business'], CLOUD_QUOTAS)}
          <p class="price-fine price-left">A project is one backend; resources are measured separately, and compute, connections, execution time and backup retention are sized per plan. Scale sits between Pro and Business with larger allocations. Enterprise Cloud allowances are custom.</p>

          <h3 class="price-subhead" id="cloud-usage">Usage you can see and control</h3>
          <div class="price-usage">
            <div>
              <p>Studio shows every resource against its allowance for the current billing cycle, with history by day, project and service. Alerts arrive at <b>50%, 80%, 90% and 100%</b> of an allowance and before any billable overage. You choose what happens at a limit:</p>
            </div>
            <dl class="price-options">
${OVERAGE.map(([t, d]) => `              <div><dt>${esc(t)}</dt><dd>${esc(d)}</dd></div>`).join('\n')}
            </dl>
          </div>
          <p class="price-fine price-left">At a limit, data is never deleted, existing files stay available, administrative access is preserved where possible, and Sentinel’s essential protection stays on.</p>
        </div>
      </section>

      <section class="section section-tint" id="self-hosted" aria-labelledby="sh-title">
        <div class="wrap">
${head('02', 'Stopalava Self-Hosted', 'sh-title', 'Licensed software. <em>Your servers.</em>', 'Install Stopalava on infrastructure you choose and pay for. We provide the software, installation packages, Docker deployment, licence activation, signed updates, security patches and support. You never pay us for your own compute, storage or bandwidth.')}
          <ul class="price-grid">
${SELF_HOSTED_PLANS.map(card).join('\n')}
          </ul>
          <div class="price-targets">
            <p class="docs-group">Runs on</p>
            <ul>
${SELF_HOSTED_TARGETS.map((t) => `              <li>${esc(t)}</li>`).join('\n')}
            </ul>
            <p class="price-fine price-left">and other technically supported infrastructure. Your provider’s capacity sets your practical usage; your licence sets deployments, projects, commercial use and support.</p>
          </div>
        </div>
      </section>

      <section class="section" id="enterprise" aria-labelledby="ent-title">
        <div class="wrap price-enterprise">
          <div>
${head('03', 'Stopalava Enterprise', 'ent-title', 'For demanding organisations. <em>From $1,500 a month.</em>', 'For larger businesses, universities, financial and government institutions. Priced for your deployment’s complexity, infrastructure, capacity, security requirements and support obligations, with implementation and annual support contracts.')}
            <a class="btn btn-primary btn-lg" href="/platform/self-hosting">Plan your deployment</a>
          </div>
          <div class="price-ent-lists">
            <div>
              <p class="docs-group">Capabilities</p>
              <ul class="price-list">
${ENTERPRISE_FEATURES.map((f) => `                <li>${esc(f)}</li>`).join('\n')}
              </ul>
            </div>
            <div>
              <p class="docs-group">Deploy on</p>
              <ul class="price-list">
${ENTERPRISE_DEPLOYMENTS.map((f) => `                <li>${esc(f)}</li>`).join('\n')}
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section class="section section-tint" id="services" aria-labelledby="svc-title">
        <div class="wrap">
${head('04', 'Services', 'svc-title', 'Help when you want it', 'Installation, migration, upgrades, monitoring, support and training, each with a defined scope and deliverables.')}
${table('Services and prices', ['Service', 'Starting price'], SERVICES)}
        </div>
      </section>

      <section class="section" aria-labelledby="faq-title">
        <div class="wrap">
${head('05', 'Questions', 'faq-title', 'Common questions', 'Prices are in US dollars and exclude applicable taxes.')}
          <dl class="price-faq">
${FAQ.map(([q, a]) => `            <div><dt>${esc(q)}</dt><dd>${esc(a)}</dd></div>`).join('\n')}
          </dl>
        </div>
      </section>
    </main>

    ${footerHtml}
  </body>
</html>
`;
}

// --------------------------------------------------------------------------- documentation

/**
 * The public documentation, in sidebar order. `source` is a repository path; `section` takes one
 * "## " section of a file instead of the whole file. Anything not listed here (the roadmap,
 * licensing drafts, release procedure, design notes) is not published, and links to it are
 * shown as plain text.
 */
const DOC_GROUPS = [
  [
    'Get started',
    [
      ['quick-start', 'Quick start', 'README.md', 'Quick start'],
      ['features', 'Features', 'docs/features.md'],
      ['architecture', 'Architecture', 'docs/architecture.md'],
      ['supabase-comparison', 'Supabase comparison', 'docs/supabase-comparison.md'],
    ],
  ],
  [
    'APIs and clients',
    [
      ['api', 'API reference', 'docs/api.md'],
      ['client', 'JavaScript client', 'packages/client/README.md'],
      ['client-python', 'Python client', 'clients/python/README.md'],
      ['client-dart', 'Dart and Flutter client', 'clients/dart/README.md'],
      ['client-kotlin', 'Kotlin client', 'clients/kotlin/README.md'],
      ['client-swift', 'Swift client', 'clients/swift/README.md'],
    ],
  ],
  [
    'Platform',
    [
      ['database', 'Database', 'docs/database.md'],
      ['login-providers', 'Login providers', 'docs/login-providers.md'],
      ['phone-and-passkeys', 'Phone and passkeys', 'docs/phone-and-passkeys.md'],
      ['storage', 'Storage', 'docs/storage.md'],
      ['functions', 'Edge Functions', 'docs/functions.md'],
      ['ai', 'AI assistants', 'docs/ai.md'],
      ['studio', 'Studio', 'docs/studio.md'],
    ],
  ],
  [
    'Operate',
    [
      ['configuration', 'Configuration', 'docs/configuration.md'],
      ['cli', 'CLI', 'docs/cli.md'],
      ['deployment', 'Deployment', 'docs/deployment.md'],
      ['backups', 'Backups', 'docs/backups.md'],
      ['observability', 'Observability', 'docs/observability.md'],
      ['access', 'Team and access', 'docs/access.md'],
      ['security', 'Security model', 'docs/security.md'],
      ['security-policy', 'Reporting a vulnerability', 'SECURITY.md'],
    ],
  ],
  ['Releases', [['changelog', 'Changelog', 'CHANGELOG.md']]],
];
const DOC_LIST = DOC_GROUPS.flatMap(([group, docs]) =>
  docs.map(([slug, nav, source, section]) => ({ slug, nav, source, section, group })),
);
/** Repository path (file or directory) → docs slug, for rewriting links between documents. */
const DOC_TARGETS = new Map(DOC_LIST.filter((d) => !d.section).map((d) => [d.source, d.slug]));
for (const d of DOC_LIST.filter((x) => x.source.endsWith('/README.md')))
  DOC_TARGETS.set(path.posix.dirname(d.source), d.slug);
export const DOC_PATHS = ['/docs', ...DOC_LIST.map((d) => `/docs/${d.slug}`)];

/** Studio screenshots become WebP files under site/docs/; architecture diagrams are the site's own. */
const docImages = new Map(); // site path → source path
function docImage(fromFile, src) {
  if (/^https?:/.test(src)) return null;
  const repo = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), src));
  let m = repo.match(/^docs\/images\/architecture\/([a-z-]+)\.svg$/);
  if (m) return `/site/art/diagram-${m[1]}.svg`;
  m =
    repo.match(/^docs\/images\/(studio|[a-z-]+)\/([a-z0-9-]+)\.png$/) ??
    repo.match(/^docs\/images\/()([a-z0-9-]+)\.png$/);
  if (m) {
    const out = `docs/${m[1] ? `${m[1]}-` : ''}${m[2]}.webp`;
    docImages.set(out, repo);
    return `/site/${out}`;
  }
  return null;
}

function docLink(fromFile, slug, href) {
  if (/^mailto:/.test(href)) return href;
  const gh = href.match(/^https:\/\/github\.com\/ICOFCUCAM\/stopalava(?:\/(?:blob|tree)\/main\/([^#]*))?(#.*)?$/i);
  if (/^https?:/.test(href) && !gh) return href;
  if (href.startsWith('#')) return href;
  let [p, hash = ''] = gh ? [gh[1] ?? '', (gh[2] ?? '').slice(1)] : href.split('#');
  const repo = gh
    ? p.replace(/\/$/, '')
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), p)).replace(/\/$/, '');
  let target = DOC_TARGETS.get(repo);
  if (!target && repo === 'README.md' && hash === 'quick-start') [target, hash] = ['quick-start', ''];
  if (!target && repo === 'docs') target = '';
  if (target === undefined) return null; // not published: show the text without a link
  if (target === slug) return hash ? `#${hash}` : `/docs/${slug}`;
  return `/docs${target ? `/${target}` : ''}${hash ? `#${hash}` : ''}`;
}

function docSource(d) {
  let md = readFileSync(path.join(root, d.source), 'utf8');
  if (d.section) {
    const start = md.indexOf(`\n## ${d.section}\n`);
    if (start < 0) throw new Error(`no "## ${d.section}" in ${d.source}`);
    const end = md.indexOf('\n## ', start + 1);
    md = `# ${d.section}\n` + md.slice(start + `\n## ${d.section}\n`.length, end < 0 ? undefined : end);
  }
  return md;
}

function docSidebar(current) {
  const groups = DOC_GROUPS.map(
    ([group, docs]) => `            <li>
              <p class="docs-group">${esc(group)}</p>
              <ul>
${docs
  .map(
    ([slug, label]) =>
      `                <li><a href="/docs/${slug}"${slug === current ? ' aria-current="page"' : ''}>${esc(label)}</a></li>`,
  )
  .join('\n')}
              </ul>
            </li>`,
  ).join('\n');
  return `<nav class="docs-nav" aria-label="Documentation">
          <details class="docs-menu"${current ? '' : ' open'}>
            <summary>All documentation</summary>
            <ul class="docs-groups">
${groups}
            </ul>
          </details>
        </nav>`;
}

function docShell({ title, description, crumbs, body, current }) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(title)} · Stopalava docs</title>
    <meta name="description" content="${esc(description)}" />
    <meta name="theme-color" content="#f5f2ea" />
    <link rel="icon" href="/site/mark.svg" type="image/svg+xml" />
    <link rel="preload" href="/site/fonts/instrument-sans.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="/site/site.css" />
    <script src="/site/boot.js"></script>
    <script type="module" src="/site/site.js"></script>
  </head>
  <body class="inner docs-page">
    <a class="skip" href="#main">Skip to content</a>

    <!-- Generated by scripts/site-pages.mjs from the repository's Markdown: edit the Markdown, not this file. -->
    ${nav({ path: '/docs' })}

    <main id="main">
      <div class="wrap docs-layout">
        ${docSidebar(current)}
        <article class="docs-article">
          <nav class="crumbs" aria-label="Breadcrumb"><ol>${crumbs}</ol></nav>
${body}
        </article>
      </div>
    </main>

    ${footerHtml}
  </body>
</html>
`;
}

function renderDoc(d) {
  const { html, headings } = createRenderer({
    link: (href) => docLink(d.source, d.slug, href),
    image: (src) => docImage(d.source, src),
  }).render(docSource(d));
  const h1 = headings.find((h) => h.level === 1);
  const title = h1?.text ?? d.nav;
  const firstPara = html.match(/<p>([\s\S]*?)<\/p>/);
  const description = firstPara
    ? plain(firstPara[1].replace(/<[^>]+>/g, ''))
        .replace(/\s+/g, ' ')
        .trim()
    : title;
  const toc = headings.filter((h) => h.level === 2);
  const tocHtml =
    toc.length >= 3
      ? `          <nav class="docs-toc" aria-label="On this page">
            <p class="docs-group">On this page</p>
            <ol>
${toc.map((h) => `              <li><a href="#${h.id}">${esc(h.text)}</a></li>`).join('\n')}
            </ol>
          </nav>
`
      : '';
  // The page's own h1 comes first, then the table of contents, then the rest.
  const [first, ...rest] = html.split(/(?<=<\/h1>)\n/);
  const body = h1
    ? `          <div class="docs-body">
${first}
${tocHtml}${rest.join('\n')}
          </div>`
    : `          <div class="docs-body">
<h1>${esc(d.nav)}</h1>
${tocHtml}${html}
          </div>`;
  return docShell({
    title,
    description: description.length > 160 ? `${description.slice(0, 157).replace(/\s+\S*$/, '')}…` : description,
    crumbs: `<li><a href="/">Home</a></li><li><a href="/docs">Docs</a></li><li aria-current="page">${esc(d.nav)}</li>`,
    body,
    current: d.slug,
  });
}

function renderDocsIndex() {
  const body = `          <div class="docs-body">
<h1>Documentation</h1>
<p class="lede">Guides and references for building on Stopalava and running it in production. New here? Start with the <a href="/docs/quick-start">quick start</a>.</p>
${DOC_GROUPS.map(
  ([group, docs]) => `<h2 id="${group.toLowerCase().replace(/\s+/g, '-')}">${esc(group)}</h2>
<ul class="docs-cards">
${docs.map(([slug, label]) => `<li><a href="/docs/${slug}">${esc(label)}</a></li>`).join('\n')}
</ul>`,
).join('\n')}
          </div>`;
  return docShell({
    title: 'Documentation',
    description:
      'Stopalava documentation: quick start, API reference, client libraries, platform guides, operations and the changelog.',
    crumbs: `<li><a href="/">Home</a></li><li aria-current="page">Docs</li>`,
    body,
    current: '',
  });
}

// ---------------------------------------------------------------------------- write / check

export const PAGE_PATHS = PAGES.map((p) => p.path);
const check = process.argv.includes('--check');
let stale = 0;
const outputs = [
  ...PAGES.map((p) => [`site/pages/${p.slug}.html`, () => render(p)]),
  ['site/pages/pricing.html', renderPricing],
  ['site/pages/docs/index.html', renderDocsIndex],
  ...DOC_LIST.map((d) => [`site/pages/docs/${d.slug}.html`, () => renderDoc(d)]),
];
for (const [rel, make] of outputs) {
  const file = path.join(root, rel);
  const content = make();
  if (check) {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) {
      console.error(`out of date: ${rel} (run node scripts/site-pages.mjs)`);
      stale++;
    }
    continue;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  console.log(rel);
}
// Screenshots used by the docs, as WebP (the site serves no PNG). Only their presence is checked.
for (const [out, source] of docImages) {
  const file = path.join(root, 'site', out);
  if (check) {
    if (!existsSync(file)) {
      console.error(`missing: site/${out} (run node scripts/site-pages.mjs)`);
      stale++;
    }
    continue;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  await sharp(path.join(root, source)).webp({ quality: 82 }).toFile(file);
  console.log(`site/${out}`);
}
// Every docs page must be routed by the server.
const serve = readFileSync(path.join(root, 'src/site/serve.ts'), 'utf8');
for (const route of DOC_PATHS)
  if (!serve.includes(`'${route}'`)) {
    console.error(`not routed: ${route} (add it to DOC_PAGES in src/site/serve.ts)`);
    stale++;
  }
if (stale) process.exit(1);
