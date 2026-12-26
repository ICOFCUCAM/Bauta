import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { SecretBox } from '../auth/mfa.js';
import { ApiError } from '../rest/query.js';
import { permissionsOf, type AdminActor, type Permission, type RoleName } from './access.js';

/**
 * `bauta login` (batch 9 theme 6): device authorization in the style of RFC 8628, so nobody copies
 * an access token by hand.
 *
 * 1. The CLI asks for a code (POST /admin/v1/cli/device) and shows the short user code and the
 *    Studio link. Nothing secret is on screen: the device code stays in the CLI.
 * 2. A member signs in to Studio (with MFA), sees where the request came from, picks the token's
 *    permissions (never more than their role) and its lifetime, and approves or denies.
 * 3. The CLI polls (POST /admin/v1/cli/device/token) and collects the access token once; it is
 *    kept sealed until then and the row is deleted when collected.
 */

const CODE_MINUTES = 10;
const INTERVAL_SECONDS = 5;
const MAX_PER_IP = 5;
const MAX_PENDING = 200;
/** No vowels or look-alikes: codes never spell words and are easy to read out. */
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE_RE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const DEVICE_RE = /^stp_dev_[A-Za-z0-9_-]{43}$/;

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const userCode = () => {
  const c = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${c.slice(0, 4)}-${c.slice(4)}`;
};
/** Accepts "bcdf ghjk", "BCDF-GHJK" or "BCDFGHJK". */
export const normalizeUserCode = (raw: unknown) => {
  const c = String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : '';
};

export function cliLoginRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg } = ctx;
  const box = new SecretBox(cfg.jwtSecret, 'cli-device-token');
  const studio = (code?: string) => {
    const u = new URL('/studio/', cfg.auth.externalUrl);
    u.hash = code ? `#/cli-login?code=${code}` : '#/cli-login';
    return u.toString();
  };

  app.post('/admin/v1/cli/device', async (req, reply) => {
    const b = (req.body ?? {}) as { client_name?: unknown };
    const name =
      String(b.client_name ?? 'BautaBase CLI')
        .replace(/[\p{Cc}<>]/gu, '')
        .trim()
        .slice(0, 80) || 'BautaBase CLI';
    await db.query(`DELETE FROM bauta.cli_device_codes WHERE expires_at < now() - interval '1 hour'`);
    const counts = (
      await db.query(
        `SELECT count(*) FILTER (WHERE ip = $1::inet)::int AS mine, count(*)::int AS all
           FROM bauta.cli_device_codes WHERE expires_at > now() AND decided_at IS NULL`,
        [req.ip],
      )
    ).rows[0];
    if (counts.mine >= MAX_PER_IP || counts.all >= MAX_PENDING)
      throw new ApiError(429, 'Too many sign-in requests waiting: finish or let one expire first', 'slow_down');
    const device = `stp_dev_${randomBytes(32).toString('base64url')}`;
    let code = '';
    for (let i = 0; i < 5 && !code; i++) {
      const c = userCode();
      const r = await db.query(
        `INSERT INTO bauta.cli_device_codes (device_hash, user_code, client_name, ip, user_agent, expires_at)
         VALUES ($1, $2, $3, $4::inet, $5, now() + make_interval(mins => $6::int)) ON CONFLICT (user_code) DO NOTHING`,
        [sha(device), c, name, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 200), CODE_MINUTES],
      );
      if (r.rowCount) code = c;
    }
    if (!code) throw new ApiError(503, 'Could not make a sign-in code: try again', 'unavailable');
    return reply.code(201).send({
      device_code: device,
      user_code: code,
      verification_uri: studio(),
      verification_uri_complete: studio(code),
      expires_in: CODE_MINUTES * 60,
      interval: INTERVAL_SECONDS,
    });
  });

  /** The CLI collects its token. Errors follow RFC 8628 names so standard clients understand them. */
  app.post('/admin/v1/cli/device/token', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const device = String(((req.body ?? {}) as { device_code?: unknown }).device_code ?? '');
    const fail = (error: string, description: string, status = 400) =>
      reply.code(status).send({ error, error_description: description });
    if (!DEVICE_RE.test(device)) return fail('invalid_grant', 'Unknown device code');
    const r = await db.query(
      `UPDATE bauta.cli_device_codes d SET polled_at = now()
         FROM (SELECT device_hash, polled_at AS previous FROM bauta.cli_device_codes WHERE device_hash = $1 FOR UPDATE) p
        WHERE d.device_hash = p.device_hash
        RETURNING d.expires_at, d.approved, d.decided_at, d.token_sealed, d.decided_by, p.previous`,
      [sha(device)],
    );
    const row = r.rows[0];
    if (!row) return fail('expired_token', 'This sign-in request expired: run bauta login again');
    if (row.decided_at === null) {
      if (new Date(row.expires_at).getTime() < Date.now())
        return fail('expired_token', 'This sign-in request expired: run bauta login again');
      if (row.previous && Date.now() - new Date(row.previous).getTime() < (INTERVAL_SECONDS - 1) * 1000)
        return fail('slow_down', `Poll at most every ${INTERVAL_SECONDS} seconds`);
      return fail('authorization_pending', 'Waiting for approval in Studio');
    }
    // Decided: the answer is given once, then the request is gone.
    await db.query(`DELETE FROM bauta.cli_device_codes WHERE device_hash = $1`, [sha(device)]);
    if (!row.approved || !row.token_sealed) return fail('access_denied', 'The sign-in was denied in Studio');
    const t = JSON.parse(box.open(row.token_sealed).toString('utf8')) as {
      token: string;
      expires_at: string;
      scopes: string[];
    };
    return {
      access_token: t.token,
      token_type: 'Bearer',
      expires_at: t.expires_at,
      scope: t.scopes.join(' '),
      member: row.decided_by,
    };
  });

  /** Approving needs a member fully signed in to Studio. */
  const memberOf = async (req: FastifyRequest) => {
    await requireService(ctx, req);
    const a = req.adminActor;
    if (a?.kind !== 'member' || !a.member)
      throw new ApiError(403, 'Sign in to Studio as a team member to approve a CLI sign-in', 'member_required');
    if (a.member.mfa !== 'ok') throw new ApiError(403, 'Finish signing in (two-factor code) first', 'mfa_required');
    return a as AdminActor & { member: NonNullable<AdminActor['member']> };
  };
  const pending = async (raw: unknown) => {
    const code = normalizeUserCode(raw);
    if (!USER_CODE_RE.test(code)) throw new ApiError(400, 'Enter the 8-letter code the CLI shows', 'invalid_code');
    const r = await db.query(
      `SELECT user_code, client_name, host(ip) AS ip, user_agent, created_at, expires_at FROM bauta.cli_device_codes
        WHERE user_code = $1 AND decided_at IS NULL AND expires_at > now()`,
      [code],
    );
    if (!r.rowCount) throw new ApiError(404, 'No sign-in is waiting with this code: it may have expired', 'not_found');
    return r.rows[0];
  };

  app.get('/admin/v1/me/cli-device', async (req) => {
    const actor = await memberOf(req);
    const p = await pending((req.query as { code?: string }).code);
    const role = actor.member.role as RoleName;
    return {
      ...p,
      role,
      permissions: [...permissionsOf(role)],
      suggested: permissionsOf(role).filter((x) => !x.startsWith('licence') && !x.startsWith('access')),
    };
  });

  app.post('/admin/v1/me/cli-device', async (req) => {
    const actor = await memberOf(req);
    const b = (req.body ?? {}) as { code?: unknown; approve?: unknown; scopes?: unknown; days?: unknown };
    const p = await pending(b.code);
    if (b.approve !== true) {
      await db.query(
        `UPDATE bauta.cli_device_codes SET decided_at = now(), decided_by = $2, approved = false WHERE user_code = $1`,
        [p.user_code, actor.member.email],
      );
      await audit(ctx, req, { role: 'service_role', actor: actor.label }, 'cli.login_denied', p.user_code, {
        ip: p.ip,
      });
      return { approved: false };
    }
    const scopes = Array.isArray(b.scopes) && b.scopes.length ? b.scopes : [...permissionsOf(actor.member.role)];
    const { token, record } = await ctx.access.create({
      name: `cli: ${p.client_name}`.replace(/[^\w .@:-]/g, '').slice(0, 64),
      scopes,
      expiresInDays: b.days ?? 30,
      by: actor,
    });
    const sealed = box.seal(
      Buffer.from(JSON.stringify({ token, expires_at: record.expires_at, scopes: record.scopes as Permission[] })),
    );
    const r = await db.query(
      `UPDATE bauta.cli_device_codes SET decided_at = now(), decided_by = $2, approved = true, token_sealed = $3
        WHERE user_code = $1 AND decided_at IS NULL`,
      [p.user_code, actor.member.email, sealed],
    );
    if (!r.rowCount) {
      await ctx.access.revoke(record.id, actor).catch(() => {});
      throw new ApiError(409, 'This sign-in was already decided', 'already_decided');
    }
    await audit(ctx, req, { role: 'service_role', actor: actor.label }, 'cli.login_approved', record.id, {
      ip: p.ip,
      client: p.client_name,
      scopes: record.scopes,
      expires_at: record.expires_at,
    });
    return {
      approved: true,
      token: { id: record.id, name: record.name, scopes: record.scopes, expires_at: record.expires_at },
    };
  });
}
