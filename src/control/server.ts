import { createHash, randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import pg from 'pg';
import { Mailer } from '../auth/mailer.js';
import { DUMMY_HASH, hashPassword, passwordProblem, verifyPassword } from '../auth/password.js';
import { mfaRoutes } from './mfa.js';
import { migrateControl } from './schema.js';

/**
 * Bautabase control plane, step C1 (docs/roadmap/CONTROL-PLANE.md): a service of its own, on its
 * own database and address, that knows who the customers are, which organisations and projects
 * they have, which plan and products give which entitlements, and which regions can take a new
 * project. It holds metadata only. Projects are desired state: creating one records it and queues
 * an operation; a region agent (step C2) carries the operation out. Until agents exist, operations
 * stay `pending`, and a region with no host reporting capacity cannot take a project.
 */

export interface ControlConfig {
  databaseUrl: string;
  /** Public address of the control API, used in verification links. */
  publicUrl: string;
  mail: { transport: string; from: string };
  /** Session lifetime in hours. */
  sessionHours?: number;
  /** A host whose last capacity report is older than this does not count (seconds). */
  hostFreshSec?: number;
  /** Requests allowed per client address per minute, all routes but /health (default 300). */
  requestsPerMinute?: number;
  /** Proxies whose X-Forwarded-For is believed (addresses or CIDRs); none by default. */
  trustProxy?: string[];
  /** Seals authenticator seeds at rest (at least 32 characters; CONTROL_MFA_KEY). */
  mfaKey: string;
  /** Passkeys: the relying party id (default: the public URL's host) and the allowed page origins. */
  webauthn?: { rpId?: string; origins?: string[] };
}

export interface ControlServer {
  app: FastifyInstance;
  /** Every route, for tests that check a rule holds on all of them. */
  routes: { method: string; url: string }[];
  pool: pg.Pool;
  mailer: Mailer;
  close(): Promise<void>;
}

type Role = 'owner' | 'admin' | 'developer' | 'read_only';
const ROLES: Role[] = ['owner', 'admin', 'developer', 'read_only'];
const MANAGE: Role[] = ['owner', 'admin'];
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,62}$/u;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const MIN_PASSWORD = 10;
/** Entitlements that unlock the security products' consoles in a project (OPALAVA terms). */
export const SECURITY_PRODUCTS = ['security.sentinel_console', 'security.opalava'] as const;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export const fail = (status: number, code: string, message: string): never => {
  throw new HttpError(status, code, message);
};

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export interface Account {
  id: string;
  email: string;
  name: string;
  email_verified_at: Date | null;
  superadmin: boolean;
  /** The session this request came with. */
  token_hash: string;
  /** 1 after the password; 2 after the second factor. */
  aal: number;
  /** When this session last proved the second factor. */
  verified_at: Date | null;
  /** Whether the account has a confirmed authenticator or a passkey. */
  has_factors: boolean;
}

/** How long a second-factor proof counts for sensitive actions (re-authentication). */
export const FRESH_MS = 5 * 60_000;

/** A small fixed-window limiter per key (sign-up, sign-in, verification). */
export class Limiter {
  private hits = new Map<string, { n: number; until: number }>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}
  take(key: string) {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || h.until < now) {
      if (this.hits.size > 50_000) this.hits.clear();
      this.hits.set(key, { n: 1, until: now + this.windowMs });
      return;
    }
    if (++h.n > this.max) fail(429, 'rate_limited', 'Too many attempts. Try again later.');
  }
  /** Refuses while `key` has used up its tries (counted with `record`, failures only). */
  check(key: string) {
    const h = this.hits.get(key);
    if (h && h.until >= Date.now() && h.n >= this.max) fail(429, 'rate_limited', 'Too many attempts. Try again later.');
  }
  /** Counts one failed try against `key`. */
  record(key: string) {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || h.until < now) {
      if (this.hits.size > 50_000) this.hits.clear();
      this.hits.set(key, { n: 1, until: now + this.windowMs });
    } else h.n++;
  }
}

export async function createControlServer(cfg: ControlConfig, opts: { logger?: boolean } = {}): Promise<ControlServer> {
  if ((cfg.mfaKey ?? '').length < 32) throw new Error('The control plane needs an MFA key of at least 32 characters.');
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 10 });
  await migrateControl(pool);
  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: 64 * 1024,
    trustProxy: cfg.trustProxy?.length ? cfg.trustProxy : false,
  });
  const mailer = new Mailer(cfg.mail, app.log);
  const routes: { method: string; url: string }[] = [];
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD') routes.push({ method, url: r.url });
  });
  const sessionHours = cfg.sessionHours ?? 12;
  const hostFreshSec = cfg.hostFreshSec ?? 300;
  // Every request, per client address: the control plane's counterpart of Sentinel's global rate
  // limit in the data plane. Sign-in, sign-up and second-factor checks keep their own tighter limits.
  const requestLimit = new Limiter(cfg.requestsPerMinute ?? 300, 60_000);
  app.addHook('onRequest', async (req) => {
    if (req.url !== '/health') requestLimit.take(req.ip);
  });
  const signupLimit = new Limiter(5, 60 * 60_000);
  const signinLimit = new Limiter(10, 15 * 60_000);

  const q = <R extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => pool.query<R>(sql, params);

  async function audit(
    req: FastifyRequest,
    actor: string | null,
    action: string,
    target: string | null,
    org: string | null,
    detail: object = {},
  ) {
    await q(
      `INSERT INTO control.audit (actor, action, target, organization_id, detail, ip) VALUES ($1, $2, $3, $4, $5, $6)`,
      [actor, action, target, org, JSON.stringify(detail), req.ip],
    );
  }

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err.validation || err.statusCode === 400)
      return reply.code(400).send({ error: 'bad_request', message: err.message });
    if (err.statusCode === 413)
      return reply.code(413).send({ error: 'too_large', message: 'Request body is too large.' });
    app.log.error(err);
    return reply.code(500).send({ error: 'internal', message: 'Something went wrong.' });
  });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
  });

  // ---- sessions --------------------------------------------------------------------------------

  /**
   * The signed-in account. An account with a second factor must have proved it in this session
   * (level 2) for everything except the few routes that get it there (`partial`).
   */
  async function account(req: FastifyRequest, opts: { partial?: boolean } = {}): Promise<Account> {
    const h = req.headers.authorization ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!token) fail(401, 'unauthenticated', 'Sign in first.');
    const { rows } = await q<Account>(
      `SELECT a.id, a.email, a.name, a.email_verified_at, a.superadmin, s.token_hash, s.aal, s.verified_at,
              (EXISTS (SELECT 1 FROM control.mfa_totp t WHERE t.account_id = a.id AND t.confirmed_at IS NOT NULL)
                OR EXISTS (SELECT 1 FROM control.passkeys p WHERE p.account_id = a.id)) AS has_factors
         FROM control.sessions s JOIN control.accounts a ON a.id = s.account_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [sha256(token)],
    );
    const a = rows[0];
    if (!a) return fail(401, 'unauthenticated', 'Your session has ended. Sign in again.');
    if (!opts.partial && a.has_factors && a.aal < 2)
      fail(403, 'mfa_required', 'Confirm it is you with your authenticator app or passkey first.');
    return a;
  }
  async function verified(req: FastifyRequest) {
    const a = await account(req);
    if (!a.email_verified_at) fail(403, 'email_not_verified', 'Verify your email address first.');
    return a;
  }
  /**
   * Superadmins always use a second factor (decision 7): without one set up, no superadmin route
   * answers. There is no other way in through the API.
   */
  async function superadmin(req: FastifyRequest) {
    const a = await verified(req);
    // Not found rather than forbidden: the superadmin routes are not advertised to customers.
    if (!a.superadmin) fail(404, 'not_found', 'Not found.');
    if (!a.has_factors || a.aal < 2)
      fail(
        403,
        'mfa_enrollment_required',
        'Superadmins must set up two-factor sign-in (an authenticator app or a passkey) first.',
      );
    return a;
  }
  /** Sensitive actions need a second-factor proof from the last five minutes. */
  function fresh(a: Account) {
    if (!a.verified_at || Date.now() - a.verified_at.getTime() > FRESH_MS)
      fail(403, 'reauthentication_required', 'Confirm it is you again with your second factor.');
  }
  async function membership(accountId: string, orgId: string): Promise<Role> {
    const { rows } = await q<{ role: Role }>(
      `SELECT m.role FROM control.memberships m JOIN control.organizations o ON o.id = m.organization_id
        WHERE m.account_id = $1 AND m.organization_id = $2 AND o.deleted_at IS NULL`,
      [accountId, orgId],
    );
    // An organisation you are not in reads as missing, so ids cannot be probed.
    if (!rows[0]) fail(404, 'not_found', 'Organisation not found.');
    return rows[0].role;
  }
  const needRole = (role: Role, allowed: Role[]) => {
    if (!allowed.includes(role)) fail(403, 'forbidden', 'Your role in this organisation cannot do that.');
  };
  function ifMatch(req: FastifyRequest, version: number) {
    const h = req.headers['if-match'];
    if (h !== undefined && h !== `"${version}"`)
      fail(412, 'version_mismatch', 'It changed since you read it. Read it again.');
  }
  const etag = (reply: FastifyReply, version: number) => reply.header('etag', `"${version}"`);

  async function sendVerification(a: { id: string; email: string }) {
    const token = randomBytes(32).toString('base64url');
    await q(`DELETE FROM control.account_tokens WHERE account_id = $1 AND kind = 'verify_email'`, [a.id]);
    await q(
      `INSERT INTO control.account_tokens (token_hash, account_id, kind, expires_at) VALUES ($1, $2, 'verify_email', now() + interval '24 hours')`,
      [sha256(token), a.id],
    );
    const link = `${cfg.publicUrl.replace(/\/$/, '')}/verify#token=${token}`;
    await mailer.send({
      to: a.email,
      subject: 'Confirm your Bautabase account',
      text: `Confirm your email address to start creating projects:\n\n${link}\n\nThe link works for 24 hours. If you did not sign up, ignore this email.`,
      html: `<p>Confirm your email address to start creating projects:</p><p><a href="${link}">Confirm my email</a></p><p>The link works for 24 hours. If you did not sign up, ignore this email.</p>`,
    });
  }

  app.post<{ Body: { email?: string; password?: string; name?: string } }>('/v1/signup', async (req, reply) => {
    signupLimit.take(req.ip);
    const email = String(req.body?.email ?? '')
      .trim()
      .toLowerCase();
    const password = String(req.body?.password ?? '');
    const name = String(req.body?.name ?? '')
      .trim()
      .slice(0, 100);
    if (!EMAIL_RE.test(email)) fail(400, 'bad_email', 'Enter a valid email address.');
    const weak = passwordProblem(password, email, {
      minLength: MIN_PASSWORD,
      required: 'letters_digits',
      leakedCheck: false,
    });
    if (weak) fail(400, 'weak_password', `${weak}.`);
    const hash = await hashPassword(password);
    const { rows } = await q<{ id: string; email: string }>(
      `INSERT INTO control.accounts (email, name, password_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id, email`,
      [email, name, hash],
    );
    // The same answer whether or not the address already has an account, so sign-up does not
    // reveal who is a customer. An existing account gets nothing new.
    if (rows[0]) {
      await sendVerification(rows[0]);
      await audit(req, rows[0].id, 'account.signup', rows[0].id, null);
    }
    return reply.code(202).send({ message: 'Check your email to confirm your account.' });
  });

  app.post<{ Body: { token?: string } }>('/v1/verify', async (req) => {
    signinLimit.take(`verify:${req.ip}`);
    const token = String(req.body?.token ?? '');
    // One use: the token is deleted whether it was still valid or not.
    const { rows } = await q<{ account_id: string; live: boolean }>(
      `DELETE FROM control.account_tokens WHERE token_hash = $1 AND kind = 'verify_email' RETURNING account_id, expires_at > now() AS live`,
      [sha256(token)],
    );
    const row = rows[0];
    if (!row?.live) fail(400, 'bad_token', 'This link is invalid or has expired. Ask for a new one.');
    await q(`UPDATE control.accounts SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1`, [
      row.account_id,
    ]);
    await audit(req, row.account_id, 'account.verify', row.account_id, null);
    return { verified: true };
  });

  app.post<{ Body: { email?: string; password?: string } }>('/v1/sessions', async (req, reply) => {
    const email = String(req.body?.email ?? '')
      .trim()
      .toLowerCase();
    signinLimit.take(req.ip);
    signinLimit.take(`email:${email}`);
    const { rows } = await q<{ id: string; password_hash: string }>(
      `SELECT id, password_hash FROM control.accounts WHERE lower(email) = $1`,
      [email],
    );
    // Always hash once, so a missing account takes as long as a wrong password.
    const ok = await verifyPassword(String(req.body?.password ?? ''), rows[0]?.password_hash ?? (await DUMMY_HASH));
    if (!rows[0] || !ok) fail(401, 'bad_credentials', 'Wrong email or password.');
    const token = randomBytes(32).toString('base64url');
    await q(
      `INSERT INTO control.sessions (token_hash, account_id, expires_at, ip) VALUES ($1, $2, now() + make_interval(hours => $3), $4)`,
      [sha256(token), rows[0].id, sessionHours, req.ip],
    );
    await q(`DELETE FROM control.sessions WHERE account_id = $1 AND expires_at < now()`, [rows[0].id]);
    await audit(req, rows[0].id, 'session.create', rows[0].id, null);
    const { rows: f } = await q<{ totp: boolean; passkey: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM control.mfa_totp WHERE account_id = $1 AND confirmed_at IS NOT NULL) AS totp,
              EXISTS (SELECT 1 FROM control.passkeys WHERE account_id = $1) AS passkey`,
      [rows[0].id],
    );
    const factors = [f[0].totp && 'totp', f[0].passkey && 'passkey'].filter(Boolean);
    // With a second factor the session can do nothing but prove it (POST /v1/sessions/mfa).
    return reply.code(201).send({ token, expires_in: sessionHours * 3600, mfa_required: factors.length > 0, factors });
  });

  app.delete('/v1/sessions', async (req, reply) => {
    const a = await account(req, { partial: true });
    const token = (req.headers.authorization ?? '').slice(7).trim();
    await q(`DELETE FROM control.sessions WHERE token_hash = $1`, [sha256(token)]);
    await audit(req, a.id, 'session.end', a.id, null);
    return reply.code(204).send();
  });

  app.get('/v1/me', async (req) => {
    const a = await account(req, { partial: true });
    return {
      id: a.id,
      email: a.email,
      name: a.name,
      email_verified: !!a.email_verified_at,
      mfa: { enabled: a.has_factors, aal: a.aal },
    };
  });

  mfaRoutes(app, { cfg, q, audit, account, verified, fresh, mailer, sessionHours });

  app.post('/v1/me/verification', async (req, reply) => {
    const a = await account(req);
    signupLimit.take(`resend:${a.id}`);
    if (!a.email_verified_at) await sendVerification(a);
    return reply.code(202).send({ message: 'Check your email to confirm your account.' });
  });

  // ---- plans, entitlements, regions ------------------------------------------------------------

  interface OrgRow {
    id: string;
    name: string;
    plan: string;
    products: string[];
    version: number;
    created_at: Date;
  }
  async function entitlements(org: OrgRow): Promise<string[]> {
    const { rows } = await q<{ entitlements: string[] }>(`SELECT entitlements FROM control.plans WHERE id = $1`, [
      org.plan,
    ]);
    return [...new Set([...(rows[0]?.entitlements ?? []), ...org.products])].sort();
  }
  async function orgView(org: OrgRow, role?: Role) {
    return {
      id: org.id,
      name: org.name,
      plan: org.plan,
      entitlements: await entitlements(org),
      ...(role ? { role } : {}),
      version: org.version,
      created_at: org.created_at,
    };
  }

  /** Free memory a region can offer one new project of each size, from fresh host reports. */
  async function regions() {
    const { rows } = await q<{
      id: string;
      country: string;
      location: string;
      status: string;
      size: string;
      available: boolean;
    }>(
      `SELECT r.id, r.country, r.location, r.status, s.id AS size,
              r.status = 'open' AND EXISTS (
                SELECT 1 FROM control.hosts h
                 WHERE h.region_id = r.id AND NOT h.draining
                   AND h.reported_at > now() - make_interval(secs => $1)
                   AND h.free_memory_mb - r.headroom_mb >= s.app_memory_mb + s.db_memory_mb
              ) AS available
         FROM control.regions r CROSS JOIN control.sizes s
        ORDER BY r.sort, r.id, s.rank`,
      [hostFreshSec],
    );
    const out = new Map<
      string,
      { id: string; country: string; location: string; status: string; available_sizes: string[] }
    >();
    for (const r of rows) {
      const e = out.get(r.id) ?? {
        id: r.id,
        country: r.country,
        location: r.location,
        status: r.status,
        available_sizes: [],
      };
      if (r.available) e.available_sizes.push(r.size);
      out.set(r.id, e);
    }
    return [...out.values()].map((r) => ({ ...r, selectable: r.status === 'open' && r.available_sizes.length > 0 }));
  }

  app.get('/v1/regions', async (req) => {
    await account(req);
    return { regions: await regions() };
  });

  // ---- organisations ---------------------------------------------------------------------------

  app.get('/v1/organizations', async (req) => {
    const a = await account(req);
    const { rows } = await q<OrgRow & { role: Role }>(
      `SELECT o.*, m.role FROM control.organizations o JOIN control.memberships m ON m.organization_id = o.id
        WHERE m.account_id = $1 AND o.deleted_at IS NULL ORDER BY o.created_at`,
      [a.id],
    );
    return { organizations: await Promise.all(rows.map((o) => orgView(o, o.role))) };
  });

  app.post<{ Body: { name?: string } }>('/v1/organizations', async (req, reply) => {
    const a = await verified(req);
    const name = String(req.body?.name ?? '').trim();
    if (!NAME_RE.test(name)) fail(400, 'bad_name', 'Use 1 to 63 letters, digits, spaces, dots, dashes or apostrophes.');
    const { rows: n } = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM control.memberships WHERE account_id = $1 AND role = 'owner'`,
      [a.id],
    );
    if (n[0].n >= 10) fail(403, 'limit', 'You can own up to 10 organisations.');
    const client = await pool.connect();
    let org: OrgRow;
    try {
      await client.query('BEGIN');
      org = (await client.query<OrgRow>(`INSERT INTO control.organizations (name) VALUES ($1) RETURNING *`, [name]))
        .rows[0];
      await client.query(
        `INSERT INTO control.memberships (organization_id, account_id, role) VALUES ($1, $2, 'owner')`,
        [org.id, a.id],
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, a.id, 'organization.create', org.id, org.id, { name });
    etag(reply, org.version);
    return reply.code(201).send(await orgView(org, 'owner'));
  });

  async function loadOrg(id: string): Promise<OrgRow> {
    const { rows } = await q<OrgRow>(`SELECT * FROM control.organizations WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!rows[0]) fail(404, 'not_found', 'Organisation not found.');
    return rows[0];
  }

  app.get<{ Params: { id: string } }>('/v1/organizations/:id', async (req, reply) => {
    const a = await account(req);
    const role = await membership(a.id, req.params.id);
    const org = await loadOrg(req.params.id);
    etag(reply, org.version);
    return orgView(org, role);
  });

  app.patch<{ Params: { id: string }; Body: { name?: string } }>('/v1/organizations/:id', async (req, reply) => {
    const a = await verified(req);
    needRole(await membership(a.id, req.params.id), MANAGE);
    const org = await loadOrg(req.params.id);
    ifMatch(req, org.version);
    const name = String(req.body?.name ?? org.name).trim();
    if (!NAME_RE.test(name)) fail(400, 'bad_name', 'Use 1 to 63 letters, digits, spaces, dots, dashes or apostrophes.');
    const { rows } = await q<OrgRow>(
      `UPDATE control.organizations SET name = $2, version = version + 1 WHERE id = $1 AND version = $3 RETURNING *`,
      [org.id, name, org.version],
    );
    if (!rows[0]) fail(412, 'version_mismatch', 'It changed since you read it. Read it again.');
    await audit(req, a.id, 'organization.update', org.id, org.id, { name });
    etag(reply, rows[0].version);
    return orgView(rows[0]);
  });

  app.get<{ Params: { id: string } }>('/v1/organizations/:id/members', async (req) => {
    const a = await account(req);
    await membership(a.id, req.params.id);
    const { rows } = await q(
      `SELECT a.id AS account_id, a.email, a.name, m.role, m.created_at FROM control.memberships m
         JOIN control.accounts a ON a.id = m.account_id WHERE m.organization_id = $1 ORDER BY m.created_at`,
      [req.params.id],
    );
    return { members: rows };
  });

  app.post<{ Params: { id: string }; Body: { email?: string; role?: string } }>(
    '/v1/organizations/:id/members',
    async (req, reply) => {
      const a = await verified(req);
      const mine = await membership(a.id, req.params.id);
      needRole(mine, MANAGE);
      const role = String(req.body?.role ?? 'developer') as Role;
      if (!ROLES.includes(role)) fail(400, 'bad_role', `Role must be one of ${ROLES.join(', ')}.`);
      if (role === 'owner' && mine !== 'owner') fail(403, 'forbidden', 'Only an owner can add another owner.');
      const email = String(req.body?.email ?? '')
        .trim()
        .toLowerCase();
      const { rows } = await q<{ id: string }>(
        `SELECT id FROM control.accounts WHERE lower(email) = $1 AND email_verified_at IS NOT NULL`,
        [email],
      );
      // Adding needs a confirmed account; emailed invitations to new people come with Customer Studio (C3).
      if (!rows[0])
        fail(404, 'no_account', 'No confirmed Bautabase account has that email. Ask them to sign up first.');
      const ins = await q(
        `INSERT INTO control.memberships (organization_id, account_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [req.params.id, rows[0].id, role],
      );
      if (!ins.rowCount) fail(409, 'already_member', 'They are already a member.');
      await audit(req, a.id, 'member.add', rows[0].id, req.params.id, { role });
      return reply.code(201).send({ account_id: rows[0].id, role });
    },
  );

  app.delete<{ Params: { id: string; account: string } }>(
    '/v1/organizations/:id/members/:account',
    async (req, reply) => {
      const a = await verified(req);
      const mine = await membership(a.id, req.params.id);
      if (req.params.account !== a.id) needRole(mine, MANAGE);
      const { rows } = await q<{ role: Role }>(
        `SELECT role FROM control.memberships WHERE organization_id = $1 AND account_id = $2`,
        [req.params.id, req.params.account],
      );
      if (!rows[0]) fail(404, 'not_found', 'Not a member.');
      if (rows[0].role === 'owner') {
        if (mine !== 'owner') fail(403, 'forbidden', 'Only an owner can remove an owner.');
        const { rows: o } = await q<{ n: number }>(
          `SELECT count(*)::int AS n FROM control.memberships WHERE organization_id = $1 AND role = 'owner'`,
          [req.params.id],
        );
        if (o[0].n <= 1) fail(409, 'last_owner', 'An organisation needs at least one owner.');
      }
      await q(`DELETE FROM control.memberships WHERE organization_id = $1 AND account_id = $2`, [
        req.params.id,
        req.params.account,
      ]);
      await audit(req, a.id, 'member.remove', req.params.account, req.params.id);
      return reply.code(204).send();
    },
  );

  app.patch<{ Params: { id: string; account: string }; Body: { role?: string } }>(
    '/v1/organizations/:id/members/:account',
    async (req) => {
      const a = await verified(req);
      const mine = await membership(a.id, req.params.id);
      needRole(mine, MANAGE);
      const role = String(req.body?.role ?? '') as Role;
      if (!ROLES.includes(role)) fail(400, 'bad_role', `Role must be one of ${ROLES.join(', ')}.`);
      const { rows } = await q<{ role: Role }>(
        `SELECT role FROM control.memberships WHERE organization_id = $1 AND account_id = $2`,
        [req.params.id, req.params.account],
      );
      if (!rows[0]) fail(404, 'not_found', 'Not a member.');
      // Owners are made and unmade only by owners, and the last one stays.
      if ((role === 'owner' || rows[0].role === 'owner') && mine !== 'owner')
        fail(403, 'forbidden', 'Only an owner can change who is an owner.');
      if (rows[0].role === 'owner' && role !== 'owner') {
        const { rows: o } = await q<{ n: number }>(
          `SELECT count(*)::int AS n FROM control.memberships WHERE organization_id = $1 AND role = 'owner'`,
          [req.params.id],
        );
        if (o[0].n <= 1) fail(409, 'last_owner', 'An organisation needs at least one owner.');
      }
      await q(`UPDATE control.memberships SET role = $3 WHERE organization_id = $1 AND account_id = $2`, [
        req.params.id,
        req.params.account,
        role,
      ]);
      await audit(req, a.id, 'member.role', req.params.account, req.params.id, { from: rows[0].role, to: role });
      return { account_id: req.params.account, role };
    },
  );

  app.delete<{ Params: { id: string } }>('/v1/organizations/:id', async (req, reply) => {
    const a = await verified(req);
    needRole(await membership(a.id, req.params.id), ['owner']);
    const org = await loadOrg(req.params.id);
    ifMatch(req, org.version);
    // Projects hold customer data on a host: they are deleted one by one first, never as a side effect.
    const { rows } = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM control.projects WHERE organization_id = $1 AND status NOT IN ('deleted', 'failed')`,
      [org.id],
    );
    if (rows[0].n) fail(409, 'has_projects', 'Delete the organisation’s projects first.');
    await q(`UPDATE control.organizations SET deleted_at = now(), version = version + 1 WHERE id = $1`, [org.id]);
    await audit(req, a.id, 'organization.delete', org.id, org.id);
    return reply.code(204).send();
  });

  // ---- projects --------------------------------------------------------------------------------

  interface ProjectRow {
    id: string;
    organization_id: string;
    name: string;
    region_id: string;
    size: string;
    status: string;
    url: string | null;
    version: number;
    created_at: Date;
    updated_at: Date;
  }
  // The host a project runs on is the operator's business: customers never see it.
  const projectView = (p: ProjectRow) => ({
    id: p.id,
    organization_id: p.organization_id,
    name: p.name,
    region: p.region_id,
    size: p.size,
    status: p.status,
    url: p.url,
    version: p.version,
    created_at: p.created_at,
    updated_at: p.updated_at,
  });
  async function loadProject(accountId: string, id: string) {
    const { rows } = await q<ProjectRow>(`SELECT * FROM control.projects WHERE id = $1 AND status <> 'deleted'`, [id]);
    if (!rows[0]) fail(404, 'not_found', 'Project not found.');
    const role = await membership(accountId, rows[0].organization_id).catch(() =>
      fail(404, 'not_found', 'Project not found.'),
    );
    return { project: rows[0], role };
  }
  const operationView = (o: {
    id: string;
    project_id: string;
    kind: string;
    status: string;
    error: string | null;
    created_at: Date;
    finished_at: Date | null;
  }) => ({
    id: o.id,
    project_id: o.project_id,
    kind: o.kind,
    status: o.status,
    error: o.error,
    created_at: o.created_at,
    finished_at: o.finished_at,
  });

  app.get<{ Querystring: { organization?: string } }>('/v1/projects', async (req) => {
    const a = await account(req);
    const { rows } = await q<ProjectRow>(
      `SELECT p.* FROM control.projects p JOIN control.memberships m ON m.organization_id = p.organization_id
         JOIN control.organizations o ON o.id = p.organization_id AND o.deleted_at IS NULL
        WHERE m.account_id = $1 AND p.status <> 'deleted' AND ($2::text IS NULL OR p.organization_id = $2)
        ORDER BY p.created_at`,
      [a.id, req.query.organization ?? null],
    );
    return { projects: rows.map(projectView) };
  });

  app.post<{ Body: { organization?: string; name?: string; region?: string; size?: string } }>(
    '/v1/projects',
    async (req, reply) => {
      const a = await verified(req);
      const orgId = String(req.body?.organization ?? '');
      needRole(await membership(a.id, orgId), MANAGE);
      const org = await loadOrg(orgId);
      const name = String(req.body?.name ?? '').trim();
      if (!NAME_RE.test(name))
        fail(400, 'bad_name', 'Use 1 to 63 letters, digits, spaces, dots, dashes or apostrophes.');
      const regionId = String(req.body?.region ?? '');
      const size = String(req.body?.size ?? 'small');
      const { rows: plan } = await q<{ max_projects: number; max_rank: number; rank: number | null }>(
        `SELECT p.max_projects, mx.rank AS max_rank, s.rank FROM control.plans p
         JOIN control.sizes mx ON mx.id = p.max_size LEFT JOIN control.sizes s ON s.id = $2 WHERE p.id = $1`,
        [org.plan, size],
      );
      if (plan[0].rank === null) fail(400, 'bad_size', 'Unknown project size.');
      if (plan[0].rank! > plan[0].max_rank) fail(403, 'plan_limit', `Your plan does not include ${size} projects.`);
      const region = (await regions()).find((r) => r.id === regionId);
      if (!region) fail(400, 'bad_region', 'Unknown region.');
      if (region!.status !== 'open') fail(409, 'region_unavailable', `${region!.country} is not open yet.`);
      if (!region!.available_sizes.includes(size))
        fail(409, 'no_capacity', `${region!.country} has no room for a ${size} project right now.`);

      const client = await pool.connect();
      let project: ProjectRow;
      let op: Parameters<typeof operationView>[0];
      try {
        await client.query('BEGIN');
        // Serialise project creation per organisation, so two requests cannot pass the limit together.
        await client.query(`SELECT 1 FROM control.organizations WHERE id = $1 FOR UPDATE`, [orgId]);
        const { rows: n } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM control.projects WHERE organization_id = $1 AND status NOT IN ('deleted', 'failed')`,
          [orgId],
        );
        if (n[0].n >= plan[0].max_projects)
          fail(403, 'plan_limit', `Your plan allows ${plan[0].max_projects} projects.`);
        project = (
          await client.query<ProjectRow>(
            `INSERT INTO control.projects (organization_id, name, region_id, size, status) VALUES ($1, $2, $3, $4, 'queued') RETURNING *`,
            [orgId, name, regionId, size],
          )
        ).rows[0];
        op = (
          await client.query(
            `INSERT INTO control.operations (project_id, kind, params, created_by) VALUES ($1, 'create', $2, $3) RETURNING *`,
            [project.id, JSON.stringify({ region: regionId, size }), a.id],
          )
        ).rows[0];
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      await audit(req, a.id, 'project.create', project.id, orgId, { name, region: regionId, size });
      etag(reply, project.version);
      return reply.code(202).send({ project: projectView(project), operation: operationView(op) });
    },
  );

  app.get<{ Params: { id: string } }>('/v1/projects/:id', async (req, reply) => {
    const a = await account(req);
    const { project } = await loadProject(a.id, req.params.id);
    etag(reply, project.version);
    return projectView(project);
  });

  app.patch<{ Params: { id: string }; Body: { name?: string } }>('/v1/projects/:id', async (req, reply) => {
    const a = await verified(req);
    const { project, role } = await loadProject(a.id, req.params.id);
    needRole(role, MANAGE);
    ifMatch(req, project.version);
    const name = String(req.body?.name ?? project.name).trim();
    if (!NAME_RE.test(name)) fail(400, 'bad_name', 'Use 1 to 63 letters, digits, spaces, dots, dashes or apostrophes.');
    // Size, pause and region changes are operations an agent carries out; they come with step C2.
    const { rows } = await q<ProjectRow>(
      `UPDATE control.projects SET name = $2, version = version + 1, updated_at = now() WHERE id = $1 AND version = $3 RETURNING *`,
      [project.id, name, project.version],
    );
    if (!rows[0]) fail(412, 'version_mismatch', 'It changed since you read it. Read it again.');
    await audit(req, a.id, 'project.update', project.id, project.organization_id, { name });
    etag(reply, rows[0].version);
    return projectView(rows[0]);
  });

  app.delete<{ Params: { id: string } }>('/v1/projects/:id', async (req, reply) => {
    const a = await verified(req);
    const { project, role } = await loadProject(a.id, req.params.id);
    needRole(role, ['owner']);
    if (project.status === 'deleting') fail(409, 'busy', 'This project is already being deleted.');
    const client = await pool.connect();
    let op: Parameters<typeof operationView>[0];
    try {
      await client.query('BEGIN');
      if (project.status === 'queued') {
        // Never built: nothing to remove on a host, so it is gone at once and its create is cancelled.
        await client.query(
          `UPDATE control.operations SET status = 'cancelled', finished_at = now() WHERE project_id = $1 AND status = 'pending'`,
          [project.id],
        );
        await client.query(
          `UPDATE control.projects SET status = 'deleted', version = version + 1, updated_at = now() WHERE id = $1`,
          [project.id],
        );
        op = (
          await client.query(
            `INSERT INTO control.operations (project_id, kind, status, created_by, finished_at) VALUES ($1, 'delete', 'succeeded', $2, now()) RETURNING *`,
            [project.id, a.id],
          )
        ).rows[0];
      } else {
        await client.query(
          `UPDATE control.projects SET status = 'deleting', version = version + 1, updated_at = now() WHERE id = $1`,
          [project.id],
        );
        op = (
          await client.query(
            `INSERT INTO control.operations (project_id, kind, created_by) VALUES ($1, 'delete', $2) RETURNING *`,
            [project.id, a.id],
          )
        ).rows[0];
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, a.id, 'project.delete', project.id, project.organization_id);
    return reply.code(202).send({ operation: operationView(op) });
  });

  app.get<{ Params: { id: string } }>('/v1/operations/:id', async (req) => {
    const a = await account(req);
    const { rows } = await q<Parameters<typeof operationView>[0]>(`SELECT * FROM control.operations WHERE id = $1`, [
      req.params.id,
    ]);
    if (!rows[0]) fail(404, 'not_found', 'Operation not found.');
    const { rows: p } = await q<{ organization_id: string }>(
      `SELECT organization_id FROM control.projects WHERE id = $1`,
      [rows[0].project_id],
    );
    await membership(a.id, p[0].organization_id).catch(() => fail(404, 'not_found', 'Operation not found.'));
    return operationView(rows[0]);
  });

  // ---- superadmin ------------------------------------------------------------------------------
  // The owner's console (C5) builds on these. Superadmin is set only from the server's command
  // line (`bauta control superadmin`), never through the API.

  app.get('/v1/admin/organizations', async (req) => {
    await superadmin(req);
    const { rows } = await q<OrgRow & { members: number; projects: number }>(
      `SELECT o.*, (SELECT count(*)::int FROM control.memberships m WHERE m.organization_id = o.id) AS members,
              (SELECT count(*)::int FROM control.projects p WHERE p.organization_id = o.id AND p.status <> 'deleted') AS projects
         FROM control.organizations o WHERE o.deleted_at IS NULL ORDER BY o.created_at`,
    );
    return {
      organizations: await Promise.all(
        rows.map(async (o) => ({
          ...(await orgView(o)),
          products: o.products,
          members: o.members,
          projects: o.projects,
        })),
      ),
    };
  });

  app.patch<{ Params: { id: string }; Body: { plan?: string; products?: string[] } }>(
    '/v1/admin/organizations/:id',
    async (req, reply) => {
      const a = await superadmin(req);
      fresh(a);
      const org = await loadOrg(req.params.id);
      ifMatch(req, org.version);
      const plan = String(req.body?.plan ?? org.plan);
      const { rows: p } = await q(`SELECT 1 FROM control.plans WHERE id = $1`, [plan]);
      if (!p[0]) fail(400, 'bad_plan', 'Unknown plan.');
      const products = req.body?.products ?? org.products;
      if (!Array.isArray(products) || products.some((x) => !(SECURITY_PRODUCTS as readonly string[]).includes(x)))
        fail(400, 'bad_product', `Products must be among ${SECURITY_PRODUCTS.join(', ')}.`);
      const { rows } = await q<OrgRow>(
        `UPDATE control.organizations SET plan = $2, products = $3, version = version + 1 WHERE id = $1 AND version = $4 RETURNING *`,
        [org.id, plan, [...new Set(products)].sort(), org.version],
      );
      if (!rows[0]) fail(412, 'version_mismatch', 'It changed since you read it. Read it again.');
      await audit(req, a.id, 'admin.organization.update', org.id, org.id, { plan, products: rows[0].products });
      etag(reply, rows[0].version);
      return { ...(await orgView(rows[0])), products: rows[0].products };
    },
  );

  app.get('/v1/admin/regions', async (req) => {
    await superadmin(req);
    const { rows: hosts } = await q(
      `SELECT id, region_id, free_memory_mb, free_disk_mb, reported_at, draining FROM control.hosts ORDER BY region_id, id`,
    );
    const { rows: counts } = await q<{ region_id: string; n: number }>(
      `SELECT region_id, count(*)::int AS n FROM control.projects WHERE status <> 'deleted' GROUP BY region_id`,
    );
    const { rows: headroom } = await q<{ id: string; headroom_mb: number }>(
      `SELECT id, headroom_mb FROM control.regions`,
    );
    return {
      regions: (await regions()).map((r) => ({
        ...r,
        headroom_mb: headroom.find((h) => h.id === r.id)?.headroom_mb,
        projects: counts.find((c) => c.region_id === r.id)?.n ?? 0,
        hosts: hosts.filter((h) => h.region_id === r.id),
      })),
    };
  });

  app.patch<{ Params: { id: string }; Body: { status?: string; location?: string; headroom_mb?: number } }>(
    '/v1/admin/regions/:id',
    async (req) => {
      const a = await superadmin(req);
      fresh(a);
      const status = req.body?.status;
      if (status !== undefined && !['open', 'planned', 'closed'].includes(status))
        fail(400, 'bad_status', 'Status must be open, planned or closed.');
      const headroom = req.body?.headroom_mb;
      if (headroom !== undefined && (!Number.isInteger(headroom) || headroom < 0 || headroom > 1_000_000))
        fail(400, 'bad_headroom', 'Headroom is whole megabytes.');
      const location = req.body?.location === undefined ? undefined : String(req.body.location).slice(0, 100);
      const { rows } = await q(
        `UPDATE control.regions SET status = coalesce($2, status), location = coalesce($3, location), headroom_mb = coalesce($4, headroom_mb)
        WHERE id = $1 RETURNING id, country, location, status, headroom_mb`,
        [req.params.id, status ?? null, location ?? null, headroom ?? null],
      );
      if (!rows[0]) fail(404, 'not_found', 'Region not found.');
      await audit(req, a.id, 'admin.region.update', req.params.id, null, { status, location, headroom_mb: headroom });
      return rows[0];
    },
  );

  // Ending another account's sessions (a stolen laptop, a departing colleague).
  app.delete<{ Params: { id: string } }>('/v1/admin/accounts/:id/sessions', async (req, reply) => {
    const a = await superadmin(req);
    fresh(a);
    const { rows } = await q(`SELECT 1 FROM control.accounts WHERE id = $1`, [req.params.id]);
    if (!rows[0]) fail(404, 'not_found', 'Account not found.');
    const r = await q(`DELETE FROM control.sessions WHERE account_id = $1`, [req.params.id]);
    await audit(req, a.id, 'admin.sessions.revoke', req.params.id, null, { sessions: r.rowCount });
    return reply.code(204).send();
  });

  app.get<{ Querystring: { limit?: string } }>('/v1/admin/audit', async (req) => {
    await superadmin(req);
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);
    const { rows } = await q(`SELECT * FROM control.audit ORDER BY id DESC LIMIT $1`, [limit]);
    return { entries: rows };
  });

  app.get('/health', async () => {
    await q('SELECT 1');
    return { ok: true };
  });

  return {
    app,
    routes,
    pool,
    mailer,
    async close() {
      await app.close();
      await pool.end();
    },
  };
}
