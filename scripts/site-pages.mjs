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
// The live platter drawing for /platform/self-hosting (the archived homepage hero, scoped as hp-*).
const platterFigure = readFileSync(path.join(root, 'scripts/site-platter.html'), 'utf8')
  .replace(/^<!--[\s\S]*?-->\n/, '')
  .trimEnd()
  .split('\n')
  .map((line) => (line ? `          ${line}` : line))
  .join('\n');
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
 *   heroLive?: boolean,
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
      'How BautaBase works: every request passes Sentinel, reaches PostgreSQL under row level security, and is served by Auth, Storage, Realtime, Edge Functions and Webhooks on your own infrastructure.',
    kicker: 'Platform',
    h1: 'One database. <em>Every backend service.</em>',
    lede: 'BautaBase turns PostgreSQL into a complete backend. Each service reads the same users, the same tables and the same row level security policies, so a rule you write once applies to every API.',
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
    lede: 'Tables, relationships, functions and policies in plain SQL. BautaBase generates the REST and GraphQL APIs from them and runs every request as the caller’s role, so row level security is enforced by PostgreSQL itself.',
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
      html: `<span class="k">await</span> bauta.auth.<span class="f">signInWithOAuth</span>({ provider: <span class="s">'github'</span> });

<span class="c">// Require a second factor: the session becomes aal2</span>
<span class="k">await</span> bauta.auth.mfa.<span class="f">challengeAndVerify</span>({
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
      html: `<span class="k">const</span> avatars = bauta.storage.<span class="f">from</span>(<span class="s">'avatars'</span>);
<span class="k">await</span> avatars.<span class="f">upload</span>(<span class="s">\`\${userId}/me.png\`</span>, file, { upsert: <span class="t">true</span> });

<span class="c">// Resized on the fly: WebP, 200px wide</span>
bauta.storage.<span class="f">from</span>(<span class="s">'public-assets'</span>)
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
      html: `bauta.realtime.<span class="f">subscribe</span>(
  { table: <span class="s">'todos'</span>, event: <span class="s">'INSERT'</span>, filter: { done: <span class="s">'eq.false'</span> } },
  (change) =&gt; <span class="f">render</span>(change.record),
);

<span class="k">const</span> room = bauta.<span class="f">channel</span>(<span class="s">'room:42'</span>, { private: <span class="t">true</span> });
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
    lede: 'TypeScript functions for payments, email and third-party APIs. Each request runs in a fresh Deno process with no permissions, and outbound calls go through BautaBase’s egress gateway.',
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
<span class="k">await</span> bauta.functions.<span class="f">invoke</span>(<span class="s">'hello'</span>, { body: { name: <span class="s">'Ada'</span> } });`,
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
      lede: 'The event is written in the same transaction as the row change. After commit, BautaBase delivers it signed and retries failures with exponential backoff.',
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
        p: 'HMAC-SHA256 over the timestamp and body in x-bauta-signature; secrets can be rotated.',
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
      html: `<span class="c">// x-bauta-signature: t=&lt;timestamp&gt;,v1=&lt;hex HMAC-SHA256&gt;</span>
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
      'Run BautaBase on your own server with Docker: PostgreSQL never exposed, automatic HTTPS, locked-down containers, encrypted backups with restore tests, and scaling out behind a load balancer.',
    kicker: 'Self-hosting',
    h1: 'Your infrastructure. <em>Your data.</em>',
    lede: 'One command writes a secure deployment for a single server with Docker. Nothing leaves your infrastructure unless you configure it to.',
    art: 'feature-selfhost',
    artW: 380,
    // The page's main visual: the live platter drawing (design/hero-platter/), BautaBase on your own infrastructure.
    heroLive: true,
    docs: `${DOCS}/deployment`,
    docsLabel: 'Read the deployment guide',
    how: {
      h2: 'What runs on your server',
      lede: 'Caddy is the only public service. BautaBase runs behind it with a read-only filesystem; PostgreSQL, file storage and backups stay on your private network.',
      diagram: 'self-hosting',
      caption: 'Only Caddy faces the internet.',
    },
    caps: [
      {
        h: 'Private database',
        p: 'PostgreSQL 17 is never exposed. BautaBase connects as a non-superuser owner role and never sees the superuser password.',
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
      html: `npx bauta deploy init --domain api.example.com --email you@example.com
scp -r deploy you@server:
ssh you@server <span class="s">'cd deploy &amp;&amp; docker compose up -d'</span>
ssh you@server <span class="s">'cd deploy &amp;&amp; docker compose exec bauta node dist/index.js invite-owner you@example.com'</span>`,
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
            <h2 id="related-title">Works with the rest of BautaBase</h2>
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
    <title>${esc(p.title)} · BautaBase</title>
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
        <div class="wrap page-hero-grid${p.heroLive ? ' page-hero-grid-live' : ''}">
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
          ${
            p.heroLive
              ? `<div class="page-art page-art-live">
${platterFigure}
          </div>`
              : `<figure class="page-art">
            <img src="/site/art/${p.art}.svg" width="${p.artW}" height="240" alt="${artTitle(p.art)}" decoding="async" />
          </figure>`
          }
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
 * The commercial catalogue (docs/commercial/STRATEGY.md): one source for the pricing page, in US
 * dollars before tax. Annual = ten times monthly (two months free). The page shows one deployment
 * model at a time (Cloud / Self-Hosted switch) and monthly or annual prices (site.js); without
 * JavaScript both models and both prices are shown. Checkout and sales contact arrive with Stripe
 * (docs/roadmap/BEFORE-STRIPE.md); until then buttons lead to the quick start or the
 * self-hosting guide.
 */
const START = { label: 'Get started', href: '/docs/quick-start' };
const PLAN_DEPLOYMENT = { label: 'Plan your deployment', href: '/platform/self-hosting' };

const CATALOGUE = {
  cloud: {
    label: 'BautaBase Cloud',
    short: 'Cloud',
    lede: 'We run the infrastructure, upgrades, backups and monitoring. You build your application.',
    plans: [
      {
        id: 'cloud-free',
        name: 'Free',
        tagline: 'Learn, prototype and evaluate.',
        monthly: 0,
        key: ['1 project', '500 MB database, 1 GB files', '50,000 monthly active users', 'Basic Sentinel protection'],
      },
      {
        id: 'cloud-developer',
        name: 'Developer',
        tagline: 'For individual developers.',
        monthly: 19,
        key: ['Up to 3 projects', '2 GB database, 10 GB files', 'Database backups', 'Email support'],
      },
      {
        id: 'cloud-pro',
        name: 'Pro',
        tagline: 'For production applications.',
        monthly: 49,
        featured: true,
        key: ['Up to 10 projects', '10 GB database, 50 GB files', 'Advanced Sentinel policies', 'Priority support'],
      },
      {
        id: 'cloud-scale',
        name: 'Scale',
        tagline: 'For growing SaaS companies.',
        monthly: 149,
        key: [
          'Up to 25 projects',
          'Increased compute and connections',
          'Advanced security and audit history',
          'Priority technical support',
        ],
      },
      {
        id: 'cloud-business',
        name: 'Business',
        tagline: 'For multiple applications.',
        monthly: 399,
        key: [
          'Up to 50 projects',
          '50 GB database, 250 GB files',
          'Organisation and project RBAC',
          'Dedicated support channel',
        ],
      },
    ],
    compare: {
      columns: ['Free', 'Developer', 'Pro', 'Scale', 'Business'],
      groups: [
        [
          'Allowances each month',
          [
            ['Projects', '1', '3', '10', '25', '50'],
            ['Database storage', '500 MB', '2 GB', '10 GB', 'Larger than Pro', '50 GB'],
            ['File storage', '1 GB', '10 GB', '50 GB', 'Larger than Pro', '250 GB'],
            ['Egress', '5 GB', '50 GB', '250 GB', 'Larger than Pro', '1 TB'],
            ['Monthly active users', '50,000', '25,000', '100,000', 'Larger than Pro', '500,000'],
            ['Realtime messages', '100K', '1M', '5M', 'Larger than Pro', '20M'],
            ['Edge Function invocations', '100K', '500K', '2M', 'Larger than Pro', '10M'],
            ['Compute', 'Shared', 'Larger', 'Higher', 'Increased, more connections', 'Higher'],
          ],
        ],
        [
          'Platform',
          [
            ['PostgreSQL, Auth, RLS, Storage, Realtime, Functions, Webhooks', '✓', '✓', '✓', '✓', '✓'],
            [
              'Sentinel',
              'Basic protection',
              'Monitoring',
              'Advanced policies',
              'Advanced security',
              'Advanced controls',
            ],
            ['Studio', 'Basic', '✓', '✓', '✓', '✓'],
            [
              'Backups',
              '—',
              'Database backups',
              'Automated options',
              'Advanced backup and restore',
              'Disaster recovery options',
            ],
            [
              'Logs and observability',
              '—',
              'Logs, analytics, basic monitoring',
              'Advanced observability',
              'Performance insights',
              'Usage and cost intelligence',
            ],
            ['Storage lifecycle management', '—', '—', '✓', '✓', '✓'],
            ['Audit', '—', '—', '—', 'Audit history', 'Extended retention'],
          ],
        ],
        [
          'Team and support',
          [
            ['Team', '—', '—', 'Collaboration', 'Permissions', 'Organisation and project RBAC'],
            ['Support', 'Documentation', 'Email', 'Priority', 'Priority technical', 'Dedicated channel'],
          ],
        ],
      ],
    },
    note: 'Alerts at 50%, 80%, 90% and 100% of every allowance. Choose automatic overage, a spending cap or a hard limit. Data is never deleted and Sentinel stays on.',
  },
  selfHosted: {
    label: 'BautaBase Self-Hosted',
    short: 'Self-Hosted',
    lede: 'Run BautaBase on servers you choose and pay for. We provide the software, signed updates and support, never charge for your own compute, storage or bandwidth.',
    plans: [
      {
        id: 'sh-developer',
        name: 'Developer',
        tagline: 'One production installation.',
        monthly: 49,
        key: ['1 production installation', '1 project', 'Docker deployment', 'Standard updates'],
      },
      {
        id: 'sh-professional',
        name: 'Professional',
        tagline: 'For commercial applications.',
        monthly: 149,
        featured: true,
        key: [
          '1 production deployment',
          'Up to 5 projects',
          'Advanced Sentinel capabilities',
          'Email technical support',
        ],
      },
      {
        id: 'sh-business',
        name: 'Business',
        tagline: 'For several deployments.',
        monthly: 399,
        key: ['Up to 3 production deployments', 'Up to 20 projects', 'Team access and RBAC', 'Priority support'],
      },
    ],
    compare: {
      columns: ['Developer', 'Professional', 'Business'],
      groups: [
        [
          'Licence',
          [
            ['Production deployments', '1', '1', 'Up to 3'],
            ['Projects', '1', 'Up to 5', 'Up to 20'],
            [
              'Environments',
              'Development and test',
              'Multiple, to your server capacity',
              'Multiple, multi-instance where supported',
            ],
          ],
        ],
        [
          'Platform',
          [
            ['PostgreSQL, Auth, Storage, Realtime, Functions, Webhooks, Studio', '✓', '✓', '✓'],
            ['Sentinel', '✓', 'Advanced capabilities', 'Advanced capabilities'],
            ['Backup and restore', '—', 'Tools', 'Recovery management'],
            ['Monitoring', '—', 'Monitoring and diagnostics', 'Extended operational monitoring'],
            ['Updates', 'Standard', 'Update management', 'Update management, deployment tools'],
            ['Audit', '—', '—', 'Advanced controls'],
          ],
        ],
        [
          'Team and support',
          [
            ['Team access and RBAC', '—', '—', '✓'],
            ['Support', 'Documentation', 'Email technical support', 'Priority support'],
          ],
        ],
      ],
    },
    targets: [
      'Ubuntu VPS',
      'Dedicated servers',
      'Your own hardware',
      'Private cloud',
      'Hetzner',
      'Contabo',
      'AWS',
      'Azure',
      'Google Cloud',
    ],
  },
  enterprise: {
    from: 1500,
    lede: 'Cloud or self-hosted, designed around your organisation, with implementation and annual support contracts.',
    key: [
      'Dedicated or customer-owned infrastructure',
      'High availability and disaster recovery',
      'Enterprise SSO and organisational RBAC',
      'Advanced Sentinel controls and extended audit',
      'Compliance evidence',
      'Custom SLAs and priority support',
      'Deployment and migration assistance',
      'Custom licensing and contracts',
    ],
  },
  // Each service: a fixed price with its unit and measure, or a quoted project with what is
  // measured. Prices are proposals to validate against delivery costs (docs/roadmap/BEFORE-STRIPE.md).
  services: [
    {
      name: 'Standard self-hosted installation',
      price: '$499',
      unit: 'one-time',
      measure: 'One server, one installation',
      includes: [
        'One Ubuntu server and one BautaBase installation',
        'Docker and PostgreSQL configuration',
        'Domain and TLS configuration',
        'Licence activation and initial health checks',
        'Handover documentation',
      ],
      note: 'Additional servers or complex configurations are quoted separately.',
    },
    {
      name: 'Database migration',
      price: 'From $750',
      unit: 'one-time',
      measure: 'One source database, up to 10 GB',
      includes: [
        'Schema and data migration',
        'One migration rehearsal and one production migration',
        'Integrity verification',
        'Migration report',
      ],
      note: 'Larger databases, multiple sources, complex transformations or special downtime requirements are quoted.',
    },
    {
      name: 'Managed upgrades',
      price: '$99',
      unit: 'a month, per production installation',
      measure: 'One upgrade window a month',
      includes: [
        'Version compatibility checks',
        'Scheduled upgrade planning',
        'One standard upgrade window each month',
        'Upgrade verification and report',
      ],
      note: 'Major-version migrations and emergency intervention are scoped separately.',
    },
    {
      name: 'Dedicated monitoring',
      price: '$149',
      unit: 'a month, per monitored installation',
      measure: 'One production installation, 30-day history',
      includes: [
        'Server health: CPU, memory and disk',
        'Database health and service availability',
        'Backup status',
        'Configured alerts',
        '30 days of monitoring history',
      ],
      note: 'Monitoring, not a guarantee of 24/7 human incident response.',
    },
    {
      name: 'Additional production deployment',
      price: '$49',
      unit: 'a month, per installation',
      measure: 'One more licensed production installation',
      includes: [
        'Licence entitlement for one more production installation',
        'Update access',
        'Installation registration',
      ],
      note: 'You provide and pay for the infrastructure.',
    },
    {
      name: 'Premium technical support',
      price: '$199',
      unit: 'a month',
      measure: 'Up to 3 support hours a month',
      includes: [
        'Business-hours coverage',
        'One-business-day initial response target',
        'Technical troubleshooting and configuration help',
        'Support ticket history',
      ],
      note: 'Additional engineering work is approved and priced before it starts.',
    },
    {
      name: 'Training and onboarding',
      price: '$500',
      unit: 'per session',
      measure: 'Two hours, up to 5 participants, remote',
      includes: [
        'Studio walkthrough and project configuration',
        'Authentication and database basics',
        'Deployment and security overview',
        'Training materials',
      ],
    },
    {
      name: 'Enterprise deployment',
      price: 'Quoted',
      unit: 'fixed project price',
      measure: 'Nodes, environments, availability and integrations',
      includes: [
        'Measured: servers or nodes, environments, high-availability needs',
        'Measured: network and security architecture, integrations, backup and recovery',
        'Delivered: an agreed architecture, its implementation and an acceptance report',
      ],
    },
    {
      name: 'Custom integration',
      price: 'Quoted',
      unit: 'fixed project price',
      measure: 'Systems, APIs and acceptance criteria',
      includes: [
        'Measured: systems involved, API and authentication requirements, data transformation',
        'Delivered: a written specification, the integration, tests and handover documentation',
      ],
    },
  ],
  // What a plan already includes, so it is never sold again as a service.
  included: [
    'Software updates and security patches',
    'Licence activation',
    'Documentation',
    'Built-in backups and restore tools',
    'Health and usage metrics in Studio',
  ],
  faq: [
    [
      'Cloud or Self-Hosted?',
      'Cloud if you’d rather we run the servers. Self-Hosted to run BautaBase on infrastructure you choose, with a licence from us. Both run the same platform.',
    ],
    [
      'Do I pay BautaBase for my own servers?',
      'No. On Self-Hosted you pay your provider for compute, storage and bandwidth. We charge for the licence, updates and support, never per request.',
    ],
    [
      'What’s the difference between a project and its resources?',
      'A project is one backend. On Cloud, each plan also includes resources: storage, egress, active users, messages and invocations. One project isn’t unlimited capacity.',
    ],
    [
      'What happens when I reach an allowance?',
      'You’re alerted at 50%, 80%, 90% and 100%. You choose automatic overage, a spending cap or a hard limit. Data is never deleted, and Sentinel’s protection stays on.',
    ],
    [
      'What if my self-hosted subscription ends?',
      'Your backend keeps running and your data stays yours. Updates, patches and support stop until you renew. Licensing never sends your data and gives us no access to your servers.',
    ],
    [
      'Is annual billing cheaper?',
      'Yes: ten times the monthly price, so two months free. Prices are in US dollars, excluding applicable taxes.',
    ],
  ],
};

const usd = (n) => `$${n.toLocaleString('en-US')}`;

function priceCard(p) {
  const annual = p.monthly * 10;
  const price = p.monthly
    ? `<p class="pc-price"><span class="pc-amount" data-monthly="${usd(p.monthly)}" data-annual="${usd(annual)}">${usd(p.monthly)}</span><span class="pc-per" data-monthly="a month" data-annual="a year">a month</span></p>
              <p class="pc-alt" data-monthly="or ${usd(annual)} a year, two months free" data-annual="${usd(p.monthly)} a month if billed monthly">or ${usd(annual)} a year, two months free</p>`
    : `<p class="pc-price"><span class="pc-amount">$0</span><span class="pc-per">forever</span></p>
              <p class="pc-alt">No card needed</p>`;
  return `            <li class="pc${p.featured ? ' is-featured' : ''}">
              ${p.featured ? '<p class="pc-flag">Most popular</p>' : ''}
              <h3>${esc(p.name)}</h3>
              <p class="pc-tag">${esc(p.tagline)}</p>
              ${price}
              <a class="btn ${p.featured ? 'btn-primary' : 'btn-line'} pc-cta" href="${START.href}">${START.label}</a>
              <ul>
${p.key.map((k) => `                <li>${esc(k)}</li>`).join('\n')}
              </ul>
            </li>`;
}

function compareTable(model, c) {
  const cell = (x) =>
    x === '✓'
      ? '<span class="ck" role="img" aria-label="Included"></span>'
      : x === '—'
        ? '<span class="no" aria-label="Not included">—</span>'
        : esc(x);
  return `          <details class="pc-compare">
            <summary>Compare all ${esc(model.short)} features</summary>
            <div class="doc-table" tabindex="0" role="region" aria-label="${esc(model.label)} plans compared">
              <table>
                <thead><tr><th scope="col"><span class="sr-only">Feature</span></th>${c.columns.map((x) => `<th scope="col">${esc(x)}</th>`).join('')}</tr></thead>
${c.groups
  .map(
    ([g, rows]) => `                <tbody>
                  <tr class="pc-group"><th scope="colgroup" colspan="${c.columns.length + 1}">${esc(g)}</th></tr>
${rows.map(([f, ...v]) => `                  <tr><th scope="row">${esc(f)}</th>${v.map((x) => `<td>${cell(x)}</td>`).join('')}</tr>`).join('\n')}
                </tbody>`,
  )
  .join('\n')}
              </table>
            </div>
          </details>`;
}

function renderPricing() {
  const C = CATALOGUE;
  const platform = [
    'PostgreSQL',
    'REST & GraphQL',
    'Auth & RLS',
    'Storage',
    'Realtime',
    'Edge Functions',
    'Webhooks',
    'Sentinel',
    'Studio',
  ];
  const panel = (
    key,
    model,
    extra,
  ) => `        <div class="pc-panel" id="plans-${key}" role="tabpanel" aria-labelledby="tab-${key}" data-panel="${key}">
          <div class="pc-panel-head">
            <h2>${esc(model.label)}</h2>
            <p>${esc(model.lede)}</p>
          </div>
          <ul class="pc-grid pc-grid-${model.plans.length}">
${model.plans.map(priceCard).join('\n')}
          </ul>
${extra}
${compareTable(model, model.compare)}
        </div>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Pricing · BautaBase</title>
    <meta name="description" content="BautaBase pricing: Cloud from free to $399 a month, Self-Hosted licences from $49 a month on your own servers, Enterprise from $1,500 a month. Annual billing gives two months free." />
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
    ${nav({ path: '/pricing' })}

    <main id="main">
      <section class="pc-hero" aria-labelledby="page-title">
        <div class="wrap">
          <nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li aria-current="page">Pricing</li></ol></nav>
          <h1 id="page-title">Pricing that follows <em>where you run.</em></h1>
          <p class="lede">The complete backend platform on every plan. Let us run it, or license it for your own servers.</p>
          <div class="pc-controls" data-pricing hidden>
            <div class="pc-switch" role="tablist" aria-label="Deployment model">
              <button type="button" role="tab" id="tab-cloud" aria-controls="plans-cloud" aria-selected="true" data-model="cloud">BautaBase Cloud</button>
              <button type="button" role="tab" id="tab-self-hosted" aria-controls="plans-self-hosted" aria-selected="false" tabindex="-1" data-model="self-hosted">Self-Hosted</button>
            </div>
            <div class="pc-billing" role="group" aria-label="Billing period">
              <button type="button" aria-pressed="true" data-billing="monthly">Monthly</button>
              <button type="button" aria-pressed="false" data-billing="annual">Annual <span>2 months free</span></button>
            </div>
          </div>
        </div>
      </section>

      <section class="pc-plans" aria-label="Plans">
        <div class="wrap">
${panel('cloud', C.cloud, `          <p class="pc-note">${esc(C.cloud.note)}</p>`)}
${panel(
  'self-hosted',
  C.selfHosted,
  `          <p class="pc-note">Runs on ${C.selfHosted.targets.map(esc).join(' · ')}, and other supported infrastructure.</p>`,
)}
          <div class="pc-includes">
            <p>Every plan includes the complete platform</p>
            <ul>
${platform.map((x) => `              <li>${esc(x)}</li>`).join('\n')}
            </ul>
          </div>
        </div>
      </section>

      <section class="pc-enterprise" aria-labelledby="ent-title">
        <div class="wrap pc-ent-grid">
          <div>
            <p class="pc-eyebrow">BautaBase Enterprise</p>
            <h2 id="ent-title">From ${usd(C.enterprise.from)} <span>a month</span></h2>
            <p>${esc(C.enterprise.lede)}</p>
            <a class="btn btn-lg pc-ent-cta" href="${PLAN_DEPLOYMENT.href}">${PLAN_DEPLOYMENT.label} <span aria-hidden="true">→</span></a>
          </div>
          <ul>
${C.enterprise.key.map((k) => `            <li>${esc(k)}</li>`).join('\n')}
          </ul>
        </div>
      </section>

      <section class="section pc-svc" aria-labelledby="services-title">
        <div class="wrap">
          <header class="pc-svc-head">
            <h2 id="services-title">Help when you want it</h2>
            <p>Installation, migration, upgrades, monitoring, support and training. Every service has a defined scope, a clear price and measurable deliverables.</p>
          </header>
          <div class="pc-svc-grid">
            <div class="pc-svc-list">
${C.services
  .map(
    (v) => `              <details>
                <summary>
                  <span class="pc-svc-name"><b>${esc(v.name)}</b><small>${esc(v.measure)}</small></span>
                  <span class="pc-svc-price"><b>${esc(v.price)}</b><small>${esc(v.unit)}</small></span>
                </summary>
                <ul>
${v.includes.map((x) => `                  <li>${esc(x)}</li>`).join('\n')}
                </ul>${v.note ? `\n                <p>${esc(v.note)}</p>` : ''}
              </details>`,
  )
  .join('\n')}
            </div>
            <aside class="pc-svc-aside">
              <div>
                <h3>Already in your plan</h3>
                <p>Never charged as a service:</p>
                <ul>
${C.included.map((x) => `                  <li>${esc(x)}</li>`).join('\n')}
                </ul>
                <p class="pc-muted-sm">Services are work our engineers do for you, on top of the software.</p>
              </div>
              <div>
                <h3>How quoted work is priced</h3>
                <ol>
                  <li>You describe what you need.</li>
                  <li>We measure it: systems, data, environments and acceptance criteria.</li>
                  <li>You approve a written specification and a fixed price before work begins.</li>
                </ol>
              </div>
            </aside>
          </div>
        </div>
      </section>

      <section class="section pc-more" aria-labelledby="faq-title">
        <div class="wrap pc-faq-wrap">
          <h2 id="faq-title">Questions</h2>
          <div class="pc-faq">
${C.faq.map(([q, a]) => `            <details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('\n')}
          </div>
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
      ['client-csharp', 'C# and .NET client', 'clients/csharp/README.md'],
    ],
  ],
  [
    'Platform',
    [
      ['database', 'Database', 'docs/database.md'],
      ['login-providers', 'Login providers', 'docs/login-providers.md'],
      ['phone-and-passkeys', 'Phone and passkeys', 'docs/phone-and-passkeys.md'],
      ['oauth-server-sso-web3', 'OAuth server, SSO and Web3', 'docs/oauth-server-sso-web3.md'],
      ['api-access', 'API keys and access', 'docs/api-access.md'],
      ['storage', 'Storage', 'docs/storage.md'],
      ['functions', 'Edge Functions', 'docs/functions.md'],
      ['integrations', 'Integrations', 'docs/integrations.md'],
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
      ['licence', 'Licence and activation', 'docs/licence.md'],
      ['security', 'Security model', 'docs/security.md'],
      ['compliance', 'Compliance evidence', 'docs/compliance.md'],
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
  const gh = href.match(/^https:\/\/github\.com\/ICOFCUCAM\/bauta(?:\/(?:blob|tree)\/main\/([^#]*))?(#.*)?$/i);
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
    <title>${esc(title)} · BautaBase docs</title>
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
<p class="lede">Guides and references for building on BautaBase and running it in production. New here? Start with the <a href="/docs/quick-start">quick start</a>.</p>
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
      'BautaBase documentation: quick start, API reference, client libraries, platform guides, operations and the changelog.',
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
