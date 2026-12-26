import { lookup } from 'node:dns/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { audit, requireService, type Ctx } from '../context.js';
import type { Config } from '../config.js';
import { onMain, type Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { isBlockedAddress } from '../webhooks/index.js';
import { sha256 } from './users.js';
import { base32Decode, SecretBox } from './mfa.js';

/**
 * Moving users from Supabase: reads a Supabase project's `auth` schema over a Postgres connection
 * and copies, keeping every id (so rows that reference users keep pointing at them):
 *  - users: email, phone, confirmations, metadata, bans, sign-in times, and the password hash
 *    (bcrypt, checked as-is and rehashed with scrypt at the user's first sign-in);
 *  - identities (Google, GitHub, ... links), so OAuth sign-ins find the same user;
 *  - verified TOTP and phone MFA factors (TOTP secrets are re-encrypted with BautaBase's key);
 *  - optionally, live sessions: their refresh tokens keep working against BautaBase, so apps whose
 *    users are signed in need not sign them out at the switch.
 * Only `auth` is read; nothing is written to Supabase. Runs are re-runnable: users already here
 * (same id) are skipped, and a user whose email or phone belongs to someone else here is reported.
 */

export interface ImportOptions {
  /** Copy live sessions (refresh tokens). */
  sessions?: boolean;
  /** Read and check everything, write nothing. */
  dry_run?: boolean;
}

export interface ImportReport {
  users_seen: number;
  users_imported: number;
  users_existing: number;
  users_without_password: number;
  users_deleted_skipped: number;
  identities_imported: number;
  factors_imported: number;
  sessions_imported: number;
  conflicts: { id: string; email: string | null; reason: string }[];
  warnings: string[];
}

type Row = Record<string, unknown>;
const PAGE = 500;
const MAX_LISTED = 100;

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
const time = (v: unknown) => (typeof v === 'string' || v instanceof Date ? v : null);
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/** Supabase keeps phones as digits ("4712345678"); BautaBase as E.164 ("+4712345678"). */
export function e164(phone: unknown): string | null {
  const digits = String(phone ?? '').replace(/[^\d]/g, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : null;
}

/** Where to connect: the connection string's host must not be private (unless webhooks may be). */
export async function sourceClient(raw: string, cfg: Config): Promise<pg.Client> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError(400, 'database_url must be a postgres:// connection string', 'invalid_source');
  }
  if (!/^postgres(ql)?:$/.test(url.protocol) || !url.hostname)
    throw new ApiError(400, 'database_url must be a postgres:// connection string', 'invalid_source');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = await lookup(host, { all: true }).catch(() => {
    throw new ApiError(400, `Can't resolve ${host}`, 'source_unreachable');
  });
  const ok = addrs.filter((a) => cfg.webhooks.allowPrivateNetworks || !isBlockedAddress(a.address));
  if (!ok.length)
    throw new ApiError(
      400,
      `${host} is a private address; set WEBHOOK_ALLOW_PRIVATE_NETWORKS=true to import from one`,
      'private_source',
    );
  const mode = url.searchParams.get('sslmode') ?? 'require';
  // Supabase requires TLS, with certificates from its own CA: encrypted, verified only on request.
  const ssl =
    mode === 'disable'
      ? false
      : { rejectUnauthorized: mode === 'verify-full' || mode === 'verify-ca', servername: host };
  return new pg.Client({
    host: ok[0].address,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username || 'postgres'),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1) || 'postgres'),
    ssl,
    connectionTimeoutMillis: 15_000,
    statement_timeout: 120_000,
    application_name: 'bauta-auth-import',
  });
}

/** The connection string without its password, as stored with the run. */
export function describeSource(raw: string): { host: string; database: string; user: string } {
  const u = new URL(raw);
  return { host: u.host, database: u.pathname.slice(1) || 'postgres', user: decodeURIComponent(u.username) };
}

export class SupabaseAuthImport {
  constructor(
    private db: Database,
    private cfg: Config,
  ) {}

  /** Copies everything from `source` (already connected) into this project. */
  async run(source: pg.Client, opts: ImportOptions, progress?: (r: ImportReport) => void): Promise<ImportReport> {
    const report: ImportReport = {
      users_seen: 0,
      users_imported: 0,
      users_existing: 0,
      users_without_password: 0,
      users_deleted_skipped: 0,
      identities_imported: 0,
      factors_imported: 0,
      sessions_imported: 0,
      conflicts: [],
      warnings: [],
    };
    const warn = (w: string) => {
      if (report.warnings.length < MAX_LISTED && !report.warnings.includes(w)) report.warnings.push(w);
    };
    const has = async (table: string) =>
      (await source.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`auth.${table}`])).rows[0].ok as boolean;
    if (!(await has('users'))) throw new ApiError(400, 'No auth.users table in that database', 'not_supabase');
    const tables = {
      identities: await has('identities'),
      factors: await has('mfa_factors'),
      sessions: opts.sessions ? (await has('sessions')) && (await has('refresh_tokens')) : false,
    };
    const roles = new Set(
      (
        await this.db.query(
          `SELECT rolname FROM pg_roles WHERE NOT rolsuper AND rolname NOT IN ('service_role', 'postgres')`,
        )
      ).rows.map((r) => r.rolname as string),
    );
    const box = new SecretBox(this.cfg.jwtSecret);

    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      // to_jsonb: columns that an older Supabase lacks are simply absent.
      const { rows } = await source.query(
        `SELECT to_jsonb(u) AS r FROM auth.users u WHERE u.id > $1::uuid ORDER BY u.id LIMIT ${PAGE}`,
        [after],
      );
      if (!rows.length) break;
      const users = rows.map((r) => r.r as Row);
      after = String(users[users.length - 1].id);
      const ids = users.map((u) => String(u.id));
      const fetch = async (sql: string) => (await source.query(sql, [ids])).rows.map((r) => r.r as Row);
      const identities = tables.identities
        ? await fetch(`SELECT to_jsonb(i) AS r FROM auth.identities i WHERE i.user_id::text = ANY($1)`)
        : [];
      const factors = tables.factors
        ? await fetch(
            `SELECT to_jsonb(f) AS r FROM auth.mfa_factors f WHERE f.user_id::text = ANY($1) AND f.status::text = 'verified'`,
          )
        : [];
      const sessions = tables.sessions
        ? await fetch(
            `SELECT to_jsonb(t) || jsonb_build_object('session', to_jsonb(s)) AS r
               FROM auth.refresh_tokens t JOIN auth.sessions s ON s.id = t.session_id
              WHERE t.user_id::text = ANY($1) AND NOT coalesce(t.revoked, false)
                AND (s.not_after IS NULL OR s.not_after > now())`,
          )
        : [];
      await this.page({ users, identities, factors, sessions }, roles, box, opts, report, warn);
      progress?.(report);
    }
    return report;
  }

  private async page(
    data: { users: Row[]; identities: Row[]; factors: Row[]; sessions: Row[] },
    roles: Set<string>,
    box: SecretBox,
    opts: ImportOptions,
    report: ImportReport,
    warn: (w: string) => void,
  ) {
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      const imported = new Set<string>();
      for (const u of data.users) {
        report.users_seen++;
        const id = String(u.id);
        if (u.deleted_at) {
          report.users_deleted_skipped++;
          continue;
        }
        const email = str(u.email)?.toLowerCase() ?? null;
        const phone = u.phone ? e164(u.phone) : null;
        if (u.phone && !phone) warn(`A phone number that isn't a valid international number was left out (user ${id})`);
        const existing = await c.query(
          `SELECT id, email, phone FROM auth.users WHERE id = $1 OR ($2::text IS NOT NULL AND email = $2) OR ($3::text IS NOT NULL AND phone = $3)`,
          [id, email, phone],
        );
        if (existing.rows.some((r) => r.id === id)) {
          report.users_existing++;
          continue;
        }
        if (existing.rows.length) {
          const clash = existing.rows[0];
          if (report.conflicts.length < MAX_LISTED)
            report.conflicts.push({
              id,
              email,
              reason: clash.email === email ? 'email used by another user here' : 'phone used by another user here',
            });
          else if (report.conflicts.length === MAX_LISTED) warn('More conflicts than listed');
          continue;
        }
        const hash = str(u.encrypted_password);
        if (!hash) report.users_without_password++;
        else if (!hash.startsWith('$2')) warn(`A password hash in an unknown format was left out (user ${id})`);
        let role = str(u.role) ?? 'authenticated';
        if (role !== 'authenticated' && !roles.has(role)) {
          warn(`Role "${role}" doesn't exist here; those users get "authenticated"`);
          role = 'authenticated';
        }
        if (u.is_sso_user)
          warn('SAML single sign-on users were imported: add their SSO provider under Authentication → SSO');
        await c.query(
          `INSERT INTO auth.users (id, email, phone, password_hash, role, user_metadata, app_metadata,
                                   email_confirmed_at, phone_confirmed_at, invited_at, banned_until,
                                   last_sign_in_at, is_anonymous, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, coalesce($14, now()), coalesce($15, now()))`,
          [
            id,
            email,
            phone,
            hash && hash.startsWith('$2') ? hash : null,
            role,
            obj(u.raw_user_meta_data),
            obj(u.raw_app_meta_data),
            time(u.email_confirmed_at) ?? time(u.confirmed_at),
            phone ? time(u.phone_confirmed_at) : null,
            time(u.invited_at),
            time(u.banned_until),
            time(u.last_sign_in_at),
            u.is_anonymous === true,
            time(u.created_at),
            time(u.updated_at),
          ],
        );
        imported.add(id);
        report.users_imported++;
      }

      for (const i of data.identities) {
        const userId = String(i.user_id);
        if (!imported.has(userId)) continue;
        const provider = str(i.provider);
        // Older Supabase: `id` was the provider's id; newer: `provider_id`, with `id` a uuid.
        const providerId = str(i.provider_id) ?? str(i.id);
        if (!provider || !providerId) continue;
        const r = await c.query(
          `INSERT INTO auth.identities (user_id, provider, provider_id, email, identity_data, created_at, last_sign_in_at)
           VALUES ($1, $2, $3, $4, $5, coalesce($6, now()), $7) ON CONFLICT (provider, provider_id) DO NOTHING`,
          [
            userId,
            provider,
            providerId,
            str(i.email) ?? str((obj(i.identity_data) as Row).email),
            obj(i.identity_data),
            time(i.created_at),
            time(i.last_sign_in_at),
          ],
        );
        report.identities_imported += r.rowCount ?? 0;
      }

      for (const f of data.factors) {
        const userId = String(f.user_id);
        if (!imported.has(userId)) continue;
        const type = String(f.factor_type);
        const name = str(f.friendly_name);
        if (type === 'totp') {
          let secret: Buffer;
          try {
            secret = base32Decode(String(f.secret ?? ''));
            if (secret.length < 10) throw new Error('short');
          } catch {
            warn('TOTP factors whose secret is encrypted in Supabase were left out: those users set up MFA again');
            continue;
          }
          await c.query(
            `INSERT INTO auth.mfa_factors (id, user_id, factor_type, friendly_name, status, secret_enc, created_at, updated_at)
             VALUES ($1, $2, 'totp', $3, 'verified', $4, coalesce($5, now()), coalesce($6, now()))
             ON CONFLICT DO NOTHING`,
            [String(f.id), userId, name, box.seal(secret), time(f.created_at), time(f.updated_at)],
          );
          report.factors_imported++;
        } else if (type === 'phone') {
          const phone = e164(f.phone);
          if (!phone) continue;
          await c.query(
            `INSERT INTO auth.mfa_factors (id, user_id, factor_type, friendly_name, status, phone, created_at, updated_at)
             VALUES ($1, $2, 'phone', $3, 'verified', $4, coalesce($5, now()), coalesce($6, now()))
             ON CONFLICT DO NOTHING`,
            [String(f.id), userId, name, phone, time(f.created_at), time(f.updated_at)],
          );
          report.factors_imported++;
        } else warn(`MFA factors of type "${type}" were left out: those users set them up again`);
      }

      for (const t of data.sessions) {
        const userId = String(t.user_id);
        const token = str(t.token);
        if (!imported.has(userId) || !token) continue;
        const s = obj(t.session) as Row;
        const aal = s.aal === 'aal2' ? 'aal2' : 'aal1';
        // The session's id is the rotation family: reusing an old token revokes the session, as in Supabase.
        await c.query(
          `INSERT INTO auth.refresh_tokens (token_hash, user_id, family, expires_at, user_agent, ip, aal, amr, created_at)
           VALUES ($1, $2, $3, coalesce(least($4::timestamptz, now() + make_interval(secs => $5)), now() + make_interval(secs => $5)),
                   $6, $7, $8, $9, coalesce($10, now()))
           ON CONFLICT (token_hash) DO NOTHING`,
          [
            sha256(token),
            userId,
            String(s.id),
            time(s.not_after),
            this.cfg.refreshTokenTtlSec,
            str(s.user_agent),
            str(s.ip),
            aal,
            JSON.stringify([{ method: 'password', timestamp: Math.floor(Date.now() / 1000) }]),
            time(t.created_at),
          ],
        );
        report.sessions_imported++;
      }
      await c.query(opts.dry_run ? 'ROLLBACK' : 'COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
}

/** Authentication → Import: start a run, watch it, read its report. */
export function authImportRoutes(app: FastifyInstance, ctx: Ctx) {
  const importer = new SupabaseAuthImport(ctx.db, ctx.cfg);

  app.post('/admin/v1/auth/imports', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const b = (req.body ?? {}) as { type?: unknown; database_url?: unknown; sessions?: unknown; dry_run?: unknown };
    if (b.type !== undefined && b.type !== 'supabase') throw new ApiError(400, 'type must be "supabase"');
    if (typeof b.database_url !== 'string' || !b.database_url.trim())
      throw new ApiError(400, "database_url is required: the Supabase project's Postgres connection string");
    const opts: ImportOptions = { sessions: b.sessions === true, dry_run: b.dry_run === true };
    // Connect and check before answering, so a wrong password or host is reported at once.
    const source = await sourceClient(b.database_url.trim(), ctx.cfg);
    try {
      await source.connect();
      const ok = await source.query(`SELECT to_regclass('auth.users') IS NOT NULL AS ok`);
      if (!ok.rows[0].ok) throw new ApiError(400, 'No auth.users table in that database', 'not_supabase');
    } catch (e) {
      await source.end().catch(() => {});
      if (e instanceof ApiError) throw e;
      throw new ApiError(400, `Couldn't connect: ${(e as Error).message}`, 'source_unreachable');
    }
    const where = describeSource(b.database_url.trim());
    const { rows } = await ctx.db.query(
      `INSERT INTO bauta.auth_imports (source, options, created_by) VALUES ($1, $2, $3) RETURNING id`,
      [{ type: 'supabase', ...where }, opts, String(claims.sub ?? claims.role)],
    );
    const id = rows[0].id as string;
    await audit(ctx, req, claims, 'auth.import.start', id, { ...where, ...opts });
    const save = (r: ImportReport) =>
      ctx.db.query(`UPDATE bauta.auth_imports SET report = $2 WHERE id = $1`, [id, r]).catch(() => {});
    void onMain(() =>
      importer
        .run(source, opts, (r) => void save(r))
        .then((r) =>
          ctx.db.query(
            `UPDATE bauta.auth_imports SET status = 'done', report = $2, finished_at = now() WHERE id = $1`,
            [id, r],
          ),
        )
        .catch((e) =>
          ctx.db.query(
            `UPDATE bauta.auth_imports SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`,
            [id, String((e as Error).message).slice(0, 2000)],
          ),
        )
        .finally(() => source.end().catch(() => {})),
    );
    return reply.code(202).send({ id, status: 'running' });
  });

  app.get('/admin/v1/auth/imports', async (req) => {
    await requireService(ctx, req);
    const { rows } = await ctx.db.query(
      `SELECT id, source, options, status, report, error, created_by, started_at, finished_at
         FROM bauta.auth_imports ORDER BY started_at DESC LIMIT 50`,
    );
    return rows;
  });

  app.get('/admin/v1/auth/imports/:id', async (req) => {
    await requireService(ctx, req);
    const { id } = req.params as { id: string };
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'Import not found', 'not_found');
    const { rows } = await ctx.db.query(
      `SELECT id, source, options, status, report, error, created_by, started_at, finished_at
         FROM bauta.auth_imports WHERE id = $1`,
      [id],
    );
    if (!rows.length) throw new ApiError(404, 'Import not found', 'not_found');
    return rows[0];
  });
}
