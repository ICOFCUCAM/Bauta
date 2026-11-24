// @ts-check
import { api } from '../api.js';
import { h, icon, pageHeader, replace, toast } from '../dom.js';

/**
 * Connect (design 09): from "I have a project" to a running app. Pick a framework or language;
 * get the install command, the environment variables and the code. Database connection strings,
 * per-environment setup, and instructions for AI coding assistants. Only the public key is shown:
 * the service key and the database password never appear here.
 */

/** @param {string} text */
function copy(text) {
  navigator.clipboard?.writeText(text).then(
    () => toast('Copied'),
    () => toast('Copy failed', 'error'),
  );
}

/** A code block with a copy button. @param {string} label @param {string} text */
function block(label, text) {
  return h(
    'div',
    { class: 'code-block' },
    h(
      'div',
      { class: 'row-between' },
      h('small', { class: 'muted' }, label),
      h(
        'button',
        { class: 'ghost small', onclick: () => copy(text), 'aria-label': `Copy ${label}` },
        icon('download'),
        ' Copy',
      ),
    ),
    h('pre', { class: 'code' }, text),
  );
}

/**
 * Each target: how to install, which environment variables (with the framework's public prefix),
 * the file they go in, and the code.
 * @type {Record<string, { label: string; group: string; install: string; envFile: string; env: (url: string, key: string) => string; code: string; lang: string }>}
 */
export const TARGETS = {
  nextjs: {
    label: 'Next.js',
    group: 'Frameworks',
    install: 'npm install @stopalava/client',
    envFile: '.env.local',
    env: (u, k) => `NEXT_PUBLIC_STOPALAVA_URL=${u}\nNEXT_PUBLIC_STOPALAVA_ANON_KEY=${k}`,
    lang: 'ts',
    code: `// lib/stopalava.ts
import { createClient } from '@stopalava/client';
import type { Database } from './database.types'; // stopalava types > lib/database.types.ts

export const stopalava = createClient<Database>(
  process.env.NEXT_PUBLIC_STOPALAVA_URL!,
  process.env.NEXT_PUBLIC_STOPALAVA_ANON_KEY!,
);

// app/page.tsx (a server component)
import { stopalava } from '@/lib/stopalava';

export default async function Page() {
  const { data: todos } = await stopalava.from('todos').select('id, title');
  return <ul>{todos?.map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
}`,
  },
  react: {
    label: 'React (Vite)',
    group: 'Frameworks',
    install: 'npm install @stopalava/client',
    envFile: '.env.local',
    env: (u, k) => `VITE_STOPALAVA_URL=${u}\nVITE_STOPALAVA_ANON_KEY=${k}`,
    lang: 'tsx',
    code: `// src/stopalava.ts
import { createClient } from '@stopalava/client';

export const stopalava = createClient(import.meta.env.VITE_STOPALAVA_URL, import.meta.env.VITE_STOPALAVA_ANON_KEY);

// src/Todos.tsx
import { useEffect, useState } from 'react';
import { stopalava } from './stopalava';

export function Todos() {
  const [todos, setTodos] = useState<{ id: number; title: string }[]>([]);
  useEffect(() => {
    stopalava.from('todos').select('id, title').then(({ data }) => setTodos(data ?? []));
  }, []);
  return <ul>{todos.map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
}`,
  },
  vue: {
    label: 'Vue',
    group: 'Frameworks',
    install: 'npm install @stopalava/client',
    envFile: '.env.local',
    env: (u, k) => `VITE_STOPALAVA_URL=${u}\nVITE_STOPALAVA_ANON_KEY=${k}`,
    lang: 'vue',
    code: `<!-- src/components/Todos.vue -->
<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { createClient } from '@stopalava/client';

const stopalava = createClient(import.meta.env.VITE_STOPALAVA_URL, import.meta.env.VITE_STOPALAVA_ANON_KEY);
const todos = ref<{ id: number; title: string }[]>([]);
onMounted(async () => {
  const { data } = await stopalava.from('todos').select('id, title');
  todos.value = data ?? [];
});
</script>

<template>
  <ul><li v-for="t in todos" :key="t.id">{{ t.title }}</li></ul>
</template>`,
  },
  svelte: {
    label: 'SvelteKit',
    group: 'Frameworks',
    install: 'npm install @stopalava/client',
    envFile: '.env',
    env: (u, k) => `PUBLIC_STOPALAVA_URL=${u}\nPUBLIC_STOPALAVA_ANON_KEY=${k}`,
    lang: 'ts',
    code: `// src/lib/stopalava.ts
import { createClient } from '@stopalava/client';
import { PUBLIC_STOPALAVA_URL, PUBLIC_STOPALAVA_ANON_KEY } from '$env/static/public';

export const stopalava = createClient(PUBLIC_STOPALAVA_URL, PUBLIC_STOPALAVA_ANON_KEY);

// src/routes/+page.ts
import { stopalava } from '$lib/stopalava';

export async function load() {
  const { data: todos } = await stopalava.from('todos').select('id, title');
  return { todos: todos ?? [] };
}`,
  },
  node: {
    label: 'Node.js (server)',
    group: 'Frameworks',
    install: 'npm install @stopalava/client',
    envFile: '.env',
    env: (u, k) =>
      `STOPALAVA_URL=${u}\nSTOPALAVA_ANON_KEY=${k}\n# Server-only code that must bypass row level security uses the service key instead.\n# Keep it in your secret manager; never ship it to a browser or app.\n# STOPALAVA_SERVICE_KEY=...`,
    lang: 'ts',
    code: `import { createClient } from '@stopalava/client';

const stopalava = createClient(process.env.STOPALAVA_URL!, process.env.STOPALAVA_ANON_KEY!);

// Act as the signed-in user (row level security applies to them):
const { data } = await stopalava.auth.signInWithPassword({ email, password });
const { data: todos } = await stopalava.from('todos').select('*');`,
  },
  flutter: {
    label: 'Flutter / Dart',
    group: 'Mobile',
    install: 'flutter pub add stopalava',
    envFile: '--dart-define (or a config file kept out of git)',
    env: (u, k) => `flutter run --dart-define=STOPALAVA_URL=${u} --dart-define=STOPALAVA_ANON_KEY=${k}`,
    lang: 'dart',
    code: `import 'package:stopalava/stopalava.dart';

final db = Stopalava(
  const String.fromEnvironment('STOPALAVA_URL'),
  const String.fromEnvironment('STOPALAVA_ANON_KEY'),
  sessionStorage: SecureSessionStorage(), // keeps the session in the Keychain / Keystore
);

final todos = await db.from('todos').select('id,title').order('id', ascending: false);`,
  },
  kotlin: {
    label: 'Kotlin / Android',
    group: 'Mobile',
    install: 'implementation("io.github.icofcucam:stopalava-kotlin:0.10.0")',
    envFile: 'local.properties → BuildConfig',
    env: (u, k) => `stopalava.url=${u}\nstopalava.anonKey=${k}`,
    lang: 'kotlin',
    code: `val db = Stopalava(BuildConfig.STOPALAVA_URL, BuildConfig.STOPALAVA_ANON_KEY)

@Serializable data class Todo(val id: Int, val title: String)

val todos = db.from("todos").select("id,title").execute().decodeList<Todo>()`,
  },
  swift: {
    label: 'Swift / iOS',
    group: 'Mobile',
    install: '.package(url: "https://github.com/ICOFCUCAM/stopalava", branch: "main")',
    envFile: 'Config.xcconfig (not committed)',
    env: (u, k) => `STOPALAVA_URL = ${u.replace('://', ':/$()/')}\nSTOPALAVA_ANON_KEY = ${k}`,
    lang: 'swift',
    code: `import Stopalava

let db = Stopalava(url: Bundle.main.object(forInfoDictionaryKey: "STOPALAVA_URL") as! String,
                   key: Bundle.main.object(forInfoDictionaryKey: "STOPALAVA_ANON_KEY") as! String)

struct Todo: Codable { let id: Int; let title: String }
let todos: [Todo] = try await db.from("todos").select("id,title").execute().decode()`,
  },
  python: {
    label: 'Python',
    group: 'Languages',
    install: 'pip install stopalava',
    envFile: '.env',
    env: (u, k) => `STOPALAVA_URL=${u}\nSTOPALAVA_ANON_KEY=${k}`,
    lang: 'python',
    code: `import os
from stopalava import create_client

db = create_client(os.environ["STOPALAVA_URL"], os.environ["STOPALAVA_ANON_KEY"])

todos = db.table("todos").select("id,title").order("id", desc=True).limit(10).execute().data`,
  },
  javascript: {
    label: 'JavaScript / TypeScript',
    group: 'Languages',
    install: 'npm install @stopalava/client',
    envFile: '.env',
    env: (u, k) => `STOPALAVA_URL=${u}\nSTOPALAVA_ANON_KEY=${k}`,
    lang: 'ts',
    code: `import { createClient } from '@stopalava/client';

const stopalava = createClient(STOPALAVA_URL, STOPALAVA_ANON_KEY);
const { data, error } = await stopalava.from('todos').select('*').eq('done', false);`,
  },
  prisma: {
    label: 'Prisma',
    group: 'ORMs (direct database access)',
    install: 'npm install prisma @prisma/client && npx prisma db pull',
    envFile: '.env',
    env: () => '',
    lang: 'prisma',
    code: `// prisma/schema.prisma
datasource db {
  provider  = "postgresql"
  url       = env("DATABASE_URL")   // pooled (transaction mode) for the app
  directUrl = env("DIRECT_URL")     // direct, for migrations
}

// Prisma connects as a database role, not as an API user: row level security
// only applies if that role is subject to it. Keep schema changes in Stopalava
// migrations (stopalava migration new) rather than prisma migrate.`,
  },
  drizzle: {
    label: 'Drizzle',
    group: 'ORMs (direct database access)',
    install: 'npm install drizzle-orm postgres && npm install -D drizzle-kit',
    envFile: '.env',
    env: () => '',
    lang: 'ts',
    code: `// db.ts
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

// With a pooler in transaction mode, turn prepared statements off.
const client = postgres(process.env.DATABASE_URL!, { prepare: false });
export const db = drizzle(client);

// npx drizzle-kit pull  # generate the schema from your database`,
  },
  sqlalchemy: {
    label: 'SQLAlchemy',
    group: 'ORMs (direct database access)',
    install: 'pip install sqlalchemy "psycopg[binary]"',
    envFile: '.env',
    env: () => '',
    lang: 'python',
    code: `import os
from sqlalchemy import create_engine, text

url = os.environ["DATABASE_URL"].replace("postgresql://", "postgresql+psycopg://", 1)
engine = create_engine(url, pool_pre_ping=True)

with engine.connect() as conn:
    rows = conn.execute(text("select id, title from public.todos limit 10")).all()`,
  },
  psql: {
    label: 'psql',
    group: 'ORMs (direct database access)',
    install: 'Any PostgreSQL client',
    envFile: '',
    env: () => '',
    lang: 'sh',
    code: `psql "$DATABASE_URL"`,
  },
};

/** Instructions for AI coding assistants (AGENTS.md / CLAUDE.md / .cursorrules). @param {any} c */
export function agentInstructions(c) {
  return `# Backend: Stopalava

This app uses Stopalava (a self-hosted, Supabase-compatible backend): PostgreSQL with a REST API,
auth, storage, realtime and Edge Functions.

- API URL: ${c.api_url}
- Client: \`@stopalava/client\` (JS/TS), \`stopalava\` (Python, Dart), \`stopalava-kotlin\`, Swift package \`Stopalava\`.
  The API follows Supabase's conventions: \`createClient(url, anonKey)\`, \`.from('table').select()\`, \`auth.signInWithPassword\`.
- Exposed schemas: ${c.schemas.join(', ')} (others with \`Accept-Profile\` / \`Content-Profile\`).

## Rules

1. **Only the anon (public) key goes into client code.** The service key bypasses row level
   security: never put it in a browser, mobile app, repository or log.
2. **Every table the API exposes needs row level security and policies.** Write the policy with
   the table: \`alter table x enable row level security;\` then \`create policy ... using (auth.uid() = user_id)\`.
3. **Schema changes go in migrations**, never ad hoc: \`stopalava migration new <description>\` writes
   \`stopalava/migrations/NNNN_description.sql\` (with an optional \`.down.sql\`); \`stopalava migration up --dry-run\`
   checks it; \`stopalava migration up\` applies it. After changing the schema in Studio, \`stopalava migration pull <description>\`.
4. Regenerate types after schema changes: \`stopalava types > src/database.types.ts\`.
5. Destructive SQL (DROP, TRUNCATE, DELETE/UPDATE without WHERE, disabling RLS) needs a human's review;
   \`stopalava migration up\` refuses it without \`--allow-danger\`.
6. Server-side secrets for Edge Functions: \`stopalava secrets set NAME=value\`; read them with \`Deno.env.get\`.

## Useful commands

- \`stopalava start\`: the local stack (API on :54321, Studio at /studio)
- \`stopalava schema export --format markdown\`: the schema, documented
- \`stopalava migration drift\`: what differs between the database and the migrations
`;
}

/**
 * MCP client configurations for the Stopalava MCP server (design 10). The token goes in an
 * environment variable, so configuration files can be committed without it.
 * @param {string} url the API URL
 */
export function mcpConfigs(url) {
  const endpoint = `${url}/mcp`;
  return {
    'Claude Code': {
      note: 'Run in your project; Claude Code reads STOPALAVA_MCP_TOKEN from your environment.',
      file: 'terminal',
      text: `claude mcp add --transport http --scope project stopalava ${endpoint} --header "Authorization: Bearer \${STOPALAVA_MCP_TOKEN}"`,
    },
    Cursor: {
      note: 'Cursor expands ${env:...} from your environment.',
      file: '.cursor/mcp.json',
      text: JSON.stringify(
        {
          mcpServers: { stopalava: { url: endpoint, headers: { Authorization: 'Bearer ${env:STOPALAVA_MCP_TOKEN}' } } },
        },
        null,
        2,
      ),
    },
    'VS Code': {
      note: 'VS Code asks for the token once and stores it securely.',
      file: '.vscode/mcp.json',
      text: JSON.stringify(
        {
          inputs: [{ type: 'promptString', id: 'stopalava-token', description: 'Stopalava MCP token', password: true }],
          servers: {
            stopalava: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer ${input:stopalava-token}' } },
          },
        },
        null,
        2,
      ),
    },
    'Other clients': {
      note: 'Any client that speaks MCP over Streamable HTTP; for stdio-only clients, bridge with mcp-remote.',
      file: 'settings',
      text: `URL:     ${endpoint}
Header:  Authorization: Bearer <token>

# stdio bridge:
npx mcp-remote ${endpoint} --header "Authorization: Bearer \${STOPALAVA_MCP_TOKEN}"`,
    },
  };
}

export async function connectPage() {
  const c = await api.get('/admin/v1/connect');
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const current = TARGETS[q.get('target') ?? ''] ? /** @type {string} */ (q.get('target')) : 'nextjs';
  const t = TARGETS[current];
  const groups = [...new Set(Object.values(TARGETS).map((x) => x.group))];
  const isOrm = t.group.startsWith('ORMs');
  const dbEnv = [
    `DATABASE_URL=${c.database.pooler ? c.database.pooler.url : c.database.direct}`,
    c.database.pooler ? `DIRECT_URL=${c.database.direct}` : null,
  ]
    .filter(Boolean)
    .join('\n');
  const env = isOrm ? dbEnv : t.env(c.api_url, c.anon_key);
  const all = [
    `# Stopalava: ${c.api_url}`,
    `STOPALAVA_URL=${c.api_url}`,
    `STOPALAVA_ANON_KEY=${c.anon_key}`,
    `# Direct database access (replace [YOUR-PASSWORD]; prefer a dedicated role per app)`,
    dbEnv,
  ].join('\n');

  const picker = h(
    'nav',
    { class: 'connect-picker', 'aria-label': 'Framework or language' },
    groups.map((g) =>
      h(
        'div',
        null,
        h('small', { class: 'muted' }, g),
        h(
          'div',
          { class: 'chips' },
          Object.entries(TARGETS)
            .filter(([, x]) => x.group === g)
            .map(([id, x]) =>
              h(
                'a',
                {
                  class: ['chip', id === current ? 'active' : ''],
                  href: `#/connect?target=${id}`,
                  'aria-current': id === current ? 'page' : undefined,
                },
                x.label,
              ),
            ),
        ),
      ),
    ),
  );

  const mcpTokenOut = h('div', { 'aria-live': 'polite' });
  const mcpTokenButton = h(
    'button',
    {
      class: 'secondary small',
      onclick: async () => {
        try {
          const t = await api.post('/admin/v1/tokens', {
            name: `mcp-agent-${new Date().toISOString().slice(0, 10)}`,
            scopes: ['project:read', 'sql:read', 'metrics:read', 'logs:read'],
            expires_in_days: 90,
          });
          replace(
            mcpTokenOut,
            block('Read-only MCP token (shown once; expires in 90 days)', `export STOPALAVA_MCP_TOKEN=${t.token}`),
          );
        } catch (e) {
          replace(
            mcpTokenOut,
            h(
              'p',
              { class: 'error-text' },
              /** @type {Error} */ (e).message,
              '. Ask an administrator, or create a token in Access.',
            ),
          );
        }
      },
    },
    'Create a read-only token',
  );
  const envTabs = ['Local', 'Staging', 'Production'];
  return h(
    'div',
    null,
    pageHeader(
      'Connect',
      h('button', { class: 'secondary', onclick: () => copy(all) }, icon('download'), ' Copy all configuration'),
      'Connect an app in three steps',
    ),
    h('section', { class: 'card' }, h('h2', null, '1. Pick your framework or language'), picker),
    h(
      'section',
      { class: 'card' },
      h('h2', null, `2. Install and configure (${t.label})`),
      block('Install', t.install),
      env ? block(`Environment${t.envFile ? ` (${t.envFile})` : ''}`, env) : null,
      isOrm
        ? h(
            'p',
            { class: 'muted' },
            'ORMs connect to PostgreSQL directly, as a database role. Row level security applies only if that role is subject to it; the REST API applies it per signed-in user.',
          )
        : h(
            'p',
            { class: 'muted' },
            'The anon key is public by design: it identifies your project, and row level security decides what each user may do. Never ship the service key.',
          ),
    ),
    h('section', { class: 'card' }, h('h2', null, '3. Use it'), block(t.label, t.code)),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Database connection'),
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Host'),
        h('dd', null, `${c.database.host}:${c.database.port}`),
        h('dt', null, 'Database'),
        h('dd', null, c.database.name),
        h('dt', null, 'User'),
        h('dd', null, c.database.user),
        h('dt', null, 'SSL'),
        h(
          'dd',
          null,
          c.database.ssl.server
            ? h('span', { class: 'badge good' }, 'available: use sslmode=require (or verify-full with the CA)')
            : h('span', { class: 'badge warn' }, 'off on this server: only connect over a private network'),
        ),
        h('dt', null, 'PostgreSQL'),
        h('dd', null, `${c.database.version} · up to ${c.database.max_connections} connections`),
      ),
      c.database.reachable_hint ? h('p', { class: 'warn-text' }, c.database.reachable_hint) : null,
      block('Direct connection (migrations, long sessions, LISTEN)', c.database.direct),
      c.database.pooler
        ? [
            block(`Pooled connection (${c.database.pooler.mode} mode; for apps and serverless)`, c.database.pooler.url),
            c.database.pooler.mode === 'transaction'
              ? h(
                  'p',
                  { class: 'muted' },
                  'Transaction mode shares connections between clients: turn off prepared statements, and avoid session state (SET, LISTEN, advisory locks) across queries.',
                )
              : null,
          ]
        : h(
            'p',
            { class: 'muted' },
            'No connection pooler is configured. For serverless functions or many app servers, run PgBouncer in front of PostgreSQL and set DATABASE_POOLER_URL so it shows here.',
          ),
      h(
        'p',
        { class: 'muted' },
        '[YOUR-PASSWORD] is the database role’s password. Studio never shows it; give each app its own role with only the rights it needs.',
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Environments'),
      h(
        'p',
        { class: 'muted' },
        'The same variables, with each environment’s values. Commit an example file without values; keep real ones in your platform’s secret settings.',
      ),
      h(
        'div',
        { class: 'grid compact' },
        envTabs.map((name) =>
          block(
            name,
            name === 'Local'
              ? `# stopalava start prints these\nSTOPALAVA_URL=http://localhost:54321\nSTOPALAVA_ANON_KEY=<from stopalava status>`
              : `STOPALAVA_URL=${name === 'Production' ? c.api_url : '<your staging server URL>'}\nSTOPALAVA_ANON_KEY=${name === 'Production' ? c.anon_key : '<staging anon key>'}`,
          ),
        ),
      ),
    ),
    h(
      'section',
      { class: 'card mcp-setup' },
      h('h2', null, 'AI agents (MCP)'),
      h(
        'p',
        { class: 'muted' },
        'Let coding agents (Claude Code, Cursor, VS Code...) read your schema, run read-only SQL, explain queries, read the advisor and logs, and generate types, through Stopalava’s MCP server. Each agent uses its own access token, so it can do only what the token allows, and everything it does is in the audit log.',
      ),
      h(
        'ol',
        null,
        h(
          'li',
          null,
          'Create a token for the agent. Read-only is recommended; database changes over MCP also need MCP_ALLOW_WRITES=true on the server and a token with sql:write. ',
          mcpTokenButton,
          mcpTokenOut,
        ),
        h(
          'li',
          null,
          'Put it in your environment: ',
          h('code', null, 'export STOPALAVA_MCP_TOKEN=stp_pat_…'),
          ' (never commit it).',
        ),
        h('li', null, 'Add the server to your agent:'),
      ),
      h(
        'div',
        { class: 'grid compact' },
        Object.entries(mcpConfigs(c.api_url)).map(([name, x]) =>
          h('div', null, h('strong', null, name), h('p', { class: 'fine muted' }, x.note), block(x.file, x.text)),
        ),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'AI coding assistants'),
      h(
        'p',
        { class: 'muted' },
        'Save this as AGENTS.md, CLAUDE.md or .cursorrules in your repository so coding agents use Stopalava safely: the public key only, row level security on every table, schema changes as migrations.',
      ),
      block('AGENTS.md', agentInstructions(c)),
    ),
  );
}
