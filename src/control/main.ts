import pg from 'pg';
import { createControlServer, type ControlConfig } from './server.js';
import { migrateControl } from './schema.js';

/**
 * The Bautabase control plane (docs/roadmap/CONTROL-PLANE.md, step C1), as its own process:
 *
 *   node dist/control/main.js                       serve the control API
 *   node dist/control/main.js migrate               bring the control database up to date
 *   node dist/control/main.js superadmin <email>    make a confirmed account a superadmin
 *   node dist/control/main.js superadmin <email> --remove
 *   node dist/control/main.js mfa-reset <email>     remove an account's second factors (lost device)
 *
 * Superadmin is granted only here, on the server, never through the API.
 */

export function controlConfig(env: NodeJS.ProcessEnv = process.env): ControlConfig & { port: number; host: string } {
  const databaseUrl = env.CONTROL_DATABASE_URL ?? '';
  if (!databaseUrl) throw new Error('CONTROL_DATABASE_URL is required: the control plane has a database of its own.');
  // The control plane keeps metadata only; sharing a project's database would mix it with customer data.
  const same = (a?: string) => {
    if (!a) return false;
    try {
      const x = new URL(databaseUrl);
      const y = new URL(a);
      return x.hostname === y.hostname && (x.port || '5432') === (y.port || '5432') && x.pathname === y.pathname;
    } catch {
      return a === databaseUrl;
    }
  };
  if (same(env.DATABASE_URL) || same(env.BAUTA_DATABASE_URL))
    throw new Error('CONTROL_DATABASE_URL must point to its own database, not a project’s DATABASE_URL.');
  const publicUrl = env.CONTROL_PUBLIC_URL ?? '';
  if (!/^https?:\/\//.test(publicUrl))
    throw new Error('CONTROL_PUBLIC_URL is required (for example https://control.bautabase.no).');
  const mfaKey = env.CONTROL_MFA_KEY ?? '';
  if (mfaKey.length < 32)
    throw new Error('CONTROL_MFA_KEY is required (at least 32 random characters): it seals authenticator seeds.');
  const list = (v?: string) =>
    (v ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  const port = Number(env.CONTROL_PORT ?? 8100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CONTROL_PORT must be a port number.');
  return {
    databaseUrl,
    publicUrl,
    port,
    host: env.CONTROL_HOST ?? '127.0.0.1',
    mail: { transport: env.CONTROL_SMTP_URL ?? 'log', from: env.CONTROL_MAIL_FROM ?? 'Bautabase <no-reply@localhost>' },
    sessionHours: env.CONTROL_SESSION_HOURS ? Number(env.CONTROL_SESSION_HOURS) : undefined,
    trustProxy: list(env.CONTROL_TRUSTED_PROXIES),
    mfaKey,
    webauthn: { rpId: env.CONTROL_WEBAUTHN_RP_ID || undefined, origins: list(env.CONTROL_WEBAUTHN_ORIGINS) },
  };
}

/** `superadmin <email> [--remove]`: returns the exit code. */
export async function superadminCommand(pool: pg.Pool, args: string[], out = console): Promise<number> {
  const email = (args[0] ?? '').trim().toLowerCase();
  const remove = args.includes('--remove');
  if (!email) {
    out.error('Usage: superadmin <email> [--remove]');
    return 64;
  }
  const { rows } = await pool.query<{ id: string }>(
    `UPDATE control.accounts SET superadmin = $2 WHERE lower(email) = $1 AND email_verified_at IS NOT NULL RETURNING id`,
    [email, !remove],
  );
  if (!rows[0]) {
    out.error('No confirmed account has that email. Sign up and confirm the address first.');
    return 1;
  }
  await pool.query(
    `INSERT INTO control.audit (actor, action, target, detail) VALUES ('server-command', $1, $2, '{}')`,
    [remove ? 'admin.superadmin.remove' : 'admin.superadmin.grant', rows[0].id],
  );
  out.log(remove ? `${email} is no longer a superadmin.` : `${email} is now a superadmin.`);
  return 0;
}

/**
 * `mfa-reset <email>`: the recovery path for someone who lost every second factor and every
 * recovery code. Only on the server (whoever runs it has the machine), never over the API. It
 * removes the factors and codes and ends every session; a superadmin must set up a new factor
 * before any superadmin route answers again. Returns the exit code.
 */
export async function mfaResetCommand(pool: pg.Pool, args: string[], out = console): Promise<number> {
  const email = (args[0] ?? '').trim().toLowerCase();
  if (!email) {
    out.error('Usage: mfa-reset <email>');
    return 64;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string }>(`SELECT id FROM control.accounts WHERE lower(email) = $1`, [
      email,
    ]);
    if (!rows[0]) {
      await client.query('ROLLBACK');
      out.error('No account has that email.');
      return 1;
    }
    const id = rows[0].id;
    for (const t of ['mfa_totp', 'passkeys', 'recovery_codes', 'webauthn_challenges', 'sessions'])
      await client.query(`DELETE FROM control.${t} WHERE account_id = $1`, [id]);
    await client.query(
      `INSERT INTO control.audit (actor, action, target, detail) VALUES ('server-command', 'admin.mfa.reset', $1, '{}')`,
      [id],
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  out.log(`${email}: second factors removed and every session ended. Set up a new factor after signing in.`);
  return 0;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  let cfg;
  try {
    cfg = controlConfig();
  } catch (e) {
    console.error((e as Error).message);
    return 78; // EX_CONFIG
  }
  if (command === 'migrate' || command === 'superadmin' || command === 'mfa-reset') {
    const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 2 });
    try {
      const n = await migrateControl(pool);
      if (command === 'migrate') {
        process.stdout.write(n ? `Applied ${n} step(s).\n` : 'The control database is up to date.\n');
        return 0;
      }
      return command === 'mfa-reset' ? await mfaResetCommand(pool, args) : await superadminCommand(pool, args);
    } finally {
      await pool.end();
    }
  }
  if (command) {
    console.error(
      'Commands: migrate, superadmin <email> [--remove], mfa-reset <email>. Without one, the control API starts.',
    );
    return 64;
  }
  const server = await createControlServer(cfg, { logger: true });
  await server.app.listen({ port: cfg.port, host: cfg.host });
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.once(sig, () => {
      void server.close().then(() => process.exit(0));
    });
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const code = await main();
  if (code !== null) process.exit(code);
}
