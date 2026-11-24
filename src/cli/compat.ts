import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { bold, CliError, dim, green, red, table, yellow, type Io } from './out.js';

/**
 * `stopalava compat [dir]` (design 10): scan a Supabase project (code, SQL migrations, edge
 * functions, config) for the Supabase features it uses, and say how each works on Stopalava.
 * The runtime half of the compatibility lab is the CI suite that runs @supabase/supabase-js
 * against Stopalava (test/integration/supabase-compat.test.ts).
 */

type Status = 'supported' | 'partial' | 'unsupported';

interface Rule {
  id: string;
  feature: string;
  status: Status;
  note: string;
  /** Matched against code files (js, ts, dart, py, swift, kt). */
  code?: RegExp;
  /** Matched against SQL files. */
  sql?: RegExp;
}

export const RULES: Rule[] = [
  {
    id: 'rest',
    feature: 'Database queries (.from().select/insert/update/delete)',
    status: 'supported',
    note: 'PostgREST-compatible, with RLS',
    code: /\.from\(\s*['"`][\w.]+['"`]\s*\)\s*\.\s*(select|insert|update|upsert|delete)\b/,
  },
  { id: 'rpc', feature: 'Database functions (.rpc)', status: 'supported', note: '', code: /\.rpc\(\s*['"`]/ },
  {
    id: 'schema',
    feature: 'Other schemas (.schema())',
    status: 'supported',
    note: 'list them in API_SCHEMAS',
    code: /\.schema\(\s*['"`]/,
  },
  { id: 'csv', feature: 'CSV responses (.csv())', status: 'supported', note: '', code: /\.csv\(\)/ },
  {
    id: 'explain',
    feature: 'Query plans from the client (.explain())',
    status: 'unsupported',
    note: 'use Studio → Database → Explain or POST /admin/v1/database/explain',
    code: /\.explain\(/,
  },
  { id: 'geojson', feature: 'GeoJSON responses (.geojson())', status: 'unsupported', note: '', code: /\.geojson\(\)/ },
  {
    id: 'text-search',
    feature: 'Full-text search (.textSearch)',
    status: 'supported',
    note: '',
    code: /\.textSearch\(/,
  },
  {
    id: 'auth-password',
    feature: 'E-mail and password sign-in',
    status: 'supported',
    note: '',
    code: /signInWithPassword|signUp\(/,
  },
  {
    id: 'auth-otp',
    feature: 'Magic links and one-time codes (signInWithOtp, verifyOtp)',
    status: 'supported',
    note: 'e-mail needs SMTP_URL; SMS needs a provider',
    code: /signInWithOtp|verifyOtp/,
  },
  {
    id: 'auth-oauth',
    feature: 'Social login (signInWithOAuth)',
    status: 'supported',
    note: 'configure AUTH_<PROVIDER>_CLIENT_ID / _SECRET',
    code: /signInWithOAuth/,
  },
  {
    id: 'auth-idtoken',
    feature: 'Native sign-in with an ID token (signInWithIdToken)',
    status: 'supported',
    note: '',
    code: /signInWithIdToken/,
  },
  {
    id: 'auth-anon',
    feature: 'Anonymous sign-in',
    status: 'supported',
    note: 'AUTH_ANONYMOUS_ENABLED=true',
    code: /signInAnonymously/,
  },
  {
    id: 'auth-mfa',
    feature: 'Multi-factor authentication (auth.mfa)',
    status: 'supported',
    note: 'TOTP; also passkeys',
    code: /auth\.mfa\./,
  },
  {
    id: 'auth-sso',
    feature: 'Enterprise SSO (signInWithSSO, SAML)',
    status: 'unsupported',
    note: 'use a generic OIDC provider instead',
    code: /signInWithSSO/,
  },
  {
    id: 'auth-admin',
    feature: 'Auth admin API (auth.admin)',
    status: 'supported',
    note: 'service key',
    code: /auth\.admin\./,
  },
  {
    id: 'storage',
    feature: 'Storage (storage.from)',
    status: 'supported',
    note: 'files, signed URLs, image transforms, resumable uploads',
    code: /storage\s*\.from\(/,
  },
  {
    id: 'realtime-broadcast',
    feature: 'Realtime broadcast and presence',
    status: 'supported',
    note: '',
    code: /\.on\(\s*['"`](broadcast|presence)['"`]/,
  },
  {
    id: 'realtime-changes',
    feature: 'Realtime database changes (postgres_changes)',
    status: 'supported',
    note: 'public schema; add tables to the supabase_realtime publication',
    code: /['"`]postgres_changes['"`]/,
  },
  {
    id: 'functions',
    feature: 'Edge Functions (functions.invoke)',
    status: 'supported',
    note: 'deploy with stopalava functions deploy',
    code: /functions\.invoke\(/,
  },
  {
    id: 'graphql',
    feature: 'GraphQL (/graphql/v1)',
    status: 'supported',
    note: 'pg_graphql-shaped queries and mutations; no functions as fields',
    code: /graphql\/v1/,
  },
  {
    id: 'sql-auth',
    feature: 'auth.uid(), auth.jwt(), auth.role() in SQL',
    status: 'supported',
    note: '',
    sql: /auth\.(uid|jwt|role)\(\)/,
  },
  {
    id: 'sql-storage-helpers',
    feature: 'storage.foldername/filename/extension in policies',
    status: 'supported',
    note: '',
    sql: /storage\.(foldername|filename|extension)\(/,
  },
  {
    id: 'sql-realtime-pub',
    feature: 'supabase_realtime publication',
    status: 'supported',
    note: 'enables the change feed for its tables (needs a superuser for the automatic part)',
    sql: /publication\s+supabase_realtime/i,
  },
  {
    id: 'sql-vault',
    feature: 'Vault (vault.secrets, vault.create_secret)',
    status: 'supported',
    note: 'needs pgcrypto; set VAULT_KEY',
    sql: /vault\.(create_secret|decrypted_secrets|secrets)/,
  },
  {
    id: 'sql-pgmq',
    feature: 'Queues (pgmq)',
    status: 'supported',
    note: 'pgmq-compatible functions',
    sql: /pgmq(_public)?\./,
  },
  {
    id: 'sql-pg-net',
    feature: 'HTTP from SQL (pg_net, net.http_post)',
    status: 'unsupported',
    note: 'use database webhooks or an Edge Function',
    sql: /net\.http_(get|post)|extension\s+(if\s+not\s+exists\s+)?"?pg_net/i,
  },
  {
    id: 'sql-pg-cron',
    feature: 'Scheduled SQL (pg_cron, cron.schedule)',
    status: 'partial',
    note: 'works if pg_cron is installed in your PostgreSQL; or use Edge Function schedules',
    sql: /cron\.schedule|extension\s+(if\s+not\s+exists\s+)?"?pg_cron/i,
  },
  { id: 'sql-pgsodium', feature: 'pgsodium', status: 'unsupported', note: 'use the vault', sql: /pgsodium/i },
  {
    id: 'sql-pg-graphql',
    feature: 'graphql.resolve() in SQL',
    status: 'unsupported',
    note: 'call /graphql/v1 instead',
    sql: /graphql\.resolve/,
  },
  {
    id: 'sql-supabase-functions',
    feature: 'supabase_functions schema (database webhooks)',
    status: 'partial',
    note: 'recreate webhooks in Studio → Webhooks',
    sql: /supabase_functions\./,
  },
  {
    id: 'sql-vector',
    feature: 'pgvector',
    status: 'partial',
    note: 'works if your PostgreSQL has the vector extension',
    sql: /extension\s+(if\s+not\s+exists\s+)?"?vector|\bvector\(\d+\)/i,
  },
];

const CODE_EXT = /\.(m?[jt]sx?|dart|py|swift|kt|vue|svelte)$/;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.svelte-kit',
  'coverage',
  '.dart_tool',
  'Pods',
  'vendor',
  '.venv',
]);

async function* walk(dir: string, depth = 0): AsyncGenerator<string> {
  if (depth > 12) return;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) yield* walk(path.join(dir, e.name), depth + 1);
    } else if (e.isFile()) yield path.join(dir, e.name);
  }
}

export interface Finding {
  rule: Rule;
  files: { file: string; line: number }[];
}

export async function scan(
  dir: string,
): Promise<{ findings: Finding[]; files: number; edgeFunctions: string[]; supabaseConfig: boolean }> {
  const found = new Map<string, Finding>();
  let files = 0;
  for await (const file of walk(dir)) {
    const isSql = file.endsWith('.sql');
    const isCode = CODE_EXT.test(file);
    if (!isSql && !isCode) continue;
    if ((await stat(file)).size > 2_000_000) continue;
    files++;
    const text = await readFile(file, 'utf8');
    const lines = text.split('\n');
    for (const rule of RULES) {
      const re = isSql ? rule.sql : rule.code;
      if (!re) continue;
      lines.forEach((l, i) => {
        if (!re.test(l)) return;
        if (!found.has(rule.id)) found.set(rule.id, { rule, files: [] });
        const f = found.get(rule.id)!;
        if (f.files.length < 20) f.files.push({ file: path.relative(dir, file), line: i + 1 });
      });
    }
  }
  const fnDir = path.join(dir, 'supabase', 'functions');
  const edgeFunctions = existsSync(fnDir)
    ? (await readdir(fnDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
        .map((d) => d.name)
    : [];
  const order = { unsupported: 0, partial: 1, supported: 2 };
  return {
    findings: [...found.values()].sort(
      (a, b) => order[a.rule.status] - order[b.rule.status] || a.rule.feature.localeCompare(b.rule.feature),
    ),
    files,
    edgeFunctions,
    supabaseConfig: existsSync(path.join(dir, 'supabase', 'config.toml')),
  };
}

export async function compatCommand(io: Io, dir: string, opts: { json?: boolean }) {
  if (!existsSync(dir)) throw new CliError(`No such directory: ${dir}`);
  const r = await scan(path.resolve(dir));
  if (opts.json) {
    io.out(
      JSON.stringify(
        {
          ...r,
          findings: r.findings.map((f) => ({
            id: f.rule.id,
            feature: f.rule.feature,
            status: f.rule.status,
            note: f.rule.note,
            files: f.files,
          })),
        },
        null,
        2,
      ),
    );
    return r;
  }
  io.out(bold(`Supabase features used in ${dir}`) + dim(` (${r.files} files scanned)`));
  if (!r.findings.length) io.out(dim('No Supabase client calls or SQL features found.'));
  else
    for (const l of table(
      r.findings.map((f) => [
        f.rule.status === 'supported'
          ? green('works')
          : f.rule.status === 'partial'
            ? yellow('partly')
            : red('missing'),
        f.rule.feature,
        `${f.files[0].file}:${f.files[0].line}${f.files.length > 1 ? dim(` +${f.files.length - 1}`) : ''}`,
        dim(f.rule.note),
      ]),
      ['', 'Feature', 'Where', 'Note'],
    ))
      io.out(l);
  if (r.edgeFunctions.length)
    io.out(
      `\n${green('works')}  ${r.edgeFunctions.length} Edge Function(s): ${r.edgeFunctions.join(', ')} ${dim('(copy to stopalava/functions; Deno APIs and npm: imports are supported)')}`,
    );
  if (r.supabaseConfig)
    io.out(
      dim('\nsupabase/config.toml: auth providers and settings become environment variables (docs/configuration.md).'),
    );
  const missing = r.findings.filter((f) => f.rule.status === 'unsupported');
  io.out('');
  io.out(
    missing.length
      ? red(`${missing.length} feature(s) need changes before moving to Stopalava.`)
      : green('Everything found works on Stopalava (check the notes).'),
  );
  return r;
}
