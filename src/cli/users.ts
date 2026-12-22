import { bold, CliError, dim, green, table, yellow, type Io } from './out.js';
import type { Target } from './target.js';

/**
 * Users and auth from the CLI (design 09): list, create, invite, ban, unban, delete and sign-in
 * links for users; the auth configuration at a glance. Locally with the service key, remotely with
 * a token that has users:read / users:write (project:read for `auth status`).
 */

interface User {
  id: string;
  email: string | null;
  phone: string | null;
  created_at: string;
  last_sign_in_at: string | null;
  email_confirmed_at: string | null;
  banned_until?: string | null;
  is_anonymous?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function allUsers(t: Target, limit = 10_000): Promise<User[]> {
  const out: User[] = [];
  for (let page = 1; out.length < limit; page++) {
    const r = await t.request<{ users: User[] }>('GET', `/auth/v1/admin/users?per_page=1000&page=${page}`);
    out.push(...r.users);
    if (r.users.length < 1000) break;
  }
  return out.slice(0, limit);
}

/** A user by id or e-mail address. */
async function resolve(t: Target, who: string): Promise<User> {
  if (UUID.test(who)) return t.request<User>('GET', `/auth/v1/admin/users/${who}`);
  const email = who.trim().toLowerCase();
  const u = (await allUsers(t)).find((x) => x.email?.toLowerCase() === email || x.phone === who);
  if (!u) throw new CliError(`No user ${who} on ${t.kind}`);
  return u;
}

const day = (s: string | null | undefined) => (s ? new Date(s).toISOString().slice(0, 16).replace('T', ' ') : '');

export async function usersCommand(
  io: Io,
  t: Target,
  sub: string | undefined,
  args: string[],
  o: {
    password?: string;
    confirm?: boolean;
    hours?: string;
    yes?: boolean;
    json?: boolean;
    limit?: string;
    type?: string;
  },
) {
  switch (sub) {
    case undefined:
    case 'list': {
      const users = await allUsers(t, Number(o.limit) || 10_000);
      const q = args[0]?.toLowerCase();
      const shown = q
        ? users.filter((u) => `${u.email ?? ''} ${u.phone ?? ''} ${u.id}`.toLowerCase().includes(q))
        : users;
      if (o.json) return io.out(JSON.stringify(shown, null, 2));
      if (!shown.length) return io.out(dim(q ? `No user matches ${q}.` : 'No users yet.'));
      for (const l of table(
        shown.map((u) => [
          u.email ?? u.phone ?? dim(u.is_anonymous ? '(anonymous)' : '—'),
          u.id,
          day(u.created_at),
          day(u.last_sign_in_at) || dim('never'),
          u.banned_until && new Date(u.banned_until) > new Date()
            ? yellow('banned')
            : u.email && !u.email_confirmed_at
              ? dim('unconfirmed')
              : green('active'),
        ]),
        ['User', 'ID', 'Created', 'Last sign-in', 'Status'],
      ))
        io.out(l);
      io.out(dim(`${shown.length} user${shown.length === 1 ? '' : 's'}`));
      return shown;
    }
    case 'create': {
      const email = args[0];
      if (!email) throw new CliError('users create <email> [--password p] [--confirm]');
      const u = await t.request<User>('POST', '/auth/v1/admin/users', {
        email,
        ...(o.password ? { password: o.password } : {}),
        email_confirm: Boolean(o.confirm),
      });
      io.out(`${green('✓')} created ${bold(u.email ?? email)} ${dim(u.id)}`);
      if (!o.password) io.out(dim('No password: send a sign-in link with `bauta users link <email>`, or invite them.'));
      return u;
    }
    case 'invite': {
      const email = args[0];
      if (!email) throw new CliError('users invite <email>');
      await t.request('POST', '/auth/v1/invite', { email });
      io.out(`${green('✓')} invited ${bold(email)} ${dim('(they receive an e-mail to set a password)')}`);
      return;
    }
    case 'link': {
      const email = args[0];
      if (!email) throw new CliError('users link <email> [--type magiclink|recovery|invite]');
      const type = o.type ?? 'magiclink';
      const r = await t.request<{ action_link: string }>('POST', '/auth/v1/admin/generate_link', { email, type });
      io.out(r.action_link);
      io.err(dim(`A one-time ${type} link for ${email}. Treat it like a password.`));
      return r;
    }
    case 'ban':
    case 'unban': {
      const u = await resolve(t, args[0] ?? '');
      const hours = o.hours === undefined ? 24 * 365 * 100 : Number(o.hours);
      if (sub === 'ban' && (!Number.isFinite(hours) || hours <= 0))
        throw new CliError('--hours must be a positive number');
      await t.request('PUT', `/auth/v1/admin/users/${u.id}`, {
        ban_duration: sub === 'ban' ? String(Math.round(hours * 3600)) : 'none',
      });
      io.out(
        sub === 'ban'
          ? `${green('✓')} banned ${bold(u.email ?? u.id)}${o.hours ? ` for ${hours} h` : ''} ${dim('(their sessions end)')}`
          : `${green('✓')} unbanned ${bold(u.email ?? u.id)}`,
      );
      return;
    }
    case 'delete': {
      const u = await resolve(t, args[0] ?? '');
      if (!o.yes)
        throw new CliError(`This deletes ${u.email ?? u.id} and their sessions on ${t.kind}. Run again with --yes.`);
      await t.request('DELETE', `/auth/v1/admin/users/${u.id}`);
      io.out(`${green('✓')} deleted ${bold(u.email ?? u.id)}`);
      return;
    }
    default:
      throw new CliError(
        'users list [search] | create <email> | invite <email> | link <email> | ban <user> | unban <user> | delete <user> --yes',
      );
  }
}

/** `auth status`: how sign-in is configured (from the server's own settings). */
export async function authStatus(io: Io, t: Target) {
  const o = await t.request<{
    counts: { users: number; users_7d: number; sessions: number };
    auth: { email_confirm: boolean; anonymous: boolean; oauth: string[]; mail: string };
  }>('GET', '/admin/v1/overview');
  const rows = [
    [
      'E-mail and password',
      green('on'),
      o.auth.email_confirm ? 'addresses must be confirmed' : yellow('addresses are not confirmed'),
    ],
    [
      'E-mail delivery',
      o.auth.mail === 'smtp' ? green('SMTP') : yellow(o.auth.mail),
      o.auth.mail === 'smtp' ? '' : 'set SMTP_URL to send real e-mails',
    ],
    ['Anonymous sign-in', o.auth.anonymous ? green('on') : dim('off'), ''],
    [
      'Login providers',
      o.auth.oauth.length ? green(o.auth.oauth.join(', ')) : dim('none'),
      o.auth.oauth.length ? '' : 'AUTH_<PROVIDER>_CLIENT_ID / _SECRET',
    ],
  ];
  for (const l of table(rows, ['Sign-in', 'State', 'Note'])) io.out(l);
  io.out('');
  io.out(
    dim(
      `${o.counts.users} users (${o.counts.users_7d} new this week), ${o.counts.sessions} active sessions on ${t.kind}.`,
    ),
  );
  io.out(dim('Auth is configured with environment variables: see docs/configuration.md.'));
  return o.auth;
}

interface ImportJob {
  id: string;
  status: 'running' | 'done' | 'failed';
  error: string | null;
  report: {
    users_seen?: number;
    users_imported?: number;
    users_existing?: number;
    users_without_password?: number;
    users_deleted_skipped?: number;
    identities_imported?: number;
    factors_imported?: number;
    sessions_imported?: number;
    conflicts?: { id: string; email: string | null; reason: string }[];
    warnings?: string[];
  };
}

/**
 * `auth import-supabase`: copy a Supabase project's users (with their passwords, identities, MFA
 * and, with --sessions, live sessions) into this project. The server connects to Supabase, so the
 * connection string is that project's (Supabase → Connect → Session pooler), passed as an argument
 * or in SUPABASE_DB_URL to keep it out of shell history.
 */
export async function importSupabaseUsers(
  io: Io,
  t: Target,
  databaseUrl: string | undefined,
  opts: { sessions?: boolean; dryRun?: boolean; json?: boolean },
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
) {
  const url = databaseUrl ?? process.env.SUPABASE_DB_URL;
  if (!url)
    throw new CliError(
      'auth import-supabase <postgres://…> (or SUPABASE_DB_URL): the Supabase project’s connection string',
    );
  const started = await t.request<{ id: string }>('POST', '/admin/v1/auth/imports', {
    type: 'supabase',
    database_url: url,
    sessions: Boolean(opts.sessions),
    dry_run: Boolean(opts.dryRun),
  });
  let job: ImportJob;
  let shown = -1;
  for (;;) {
    job = await t.request<ImportJob>('GET', `/admin/v1/auth/imports/${started.id}`);
    const seen = job.report.users_seen ?? 0;
    if (!opts.json && job.status === 'running' && seen !== shown) {
      io.err(dim(`  ${seen} users read…`));
      shown = seen;
    }
    if (job.status !== 'running') break;
    await sleep(1000);
  }
  if (opts.json) {
    io.out(JSON.stringify(job, null, 2));
    if (job.status === 'failed') throw new CliError(job.error ?? 'Import failed');
    return job;
  }
  if (job.status === 'failed') throw new CliError(`Import failed: ${job.error}`);
  const r = job.report;
  io.out(bold(opts.dryRun ? 'Dry run: nothing was written' : 'Imported from Supabase'));
  for (const l of table(
    [
      ['Users read', String(r.users_seen ?? 0)],
      [opts.dryRun ? 'Users that would be imported' : 'Users imported', green(String(r.users_imported ?? 0))],
      ['Already here (skipped)', String(r.users_existing ?? 0)],
      ['Deleted in Supabase (skipped)', String(r.users_deleted_skipped ?? 0)],
      ['Without a password (OAuth, magic link, phone)', String(r.users_without_password ?? 0)],
      ['Login provider links', String(r.identities_imported ?? 0)],
      ['MFA factors', String(r.factors_imported ?? 0)],
      ['Sessions', opts.sessions ? String(r.sessions_imported ?? 0) : dim('not copied (--sessions)')],
    ],
    ['', 'Count'],
  ))
    io.out(l);
  if (r.conflicts?.length) {
    io.out('');
    io.out(yellow(`${r.conflicts.length} not imported: their email or phone belongs to another user here`));
    for (const c of r.conflicts.slice(0, 20)) io.out(`  ${c.id}  ${c.email ?? ''}  ${dim(c.reason)}`);
  }
  for (const w of r.warnings ?? []) io.out(yellow(`! ${w}`));
  io.out('');
  io.out(dim('Passwords are checked as Supabase stored them and rehashed at each user’s first sign-in here.'));
  return job;
}
