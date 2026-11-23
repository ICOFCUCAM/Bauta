import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, claimsFor, requireService, requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { DUMMY_HASH, hashPassword, passwordProblem, verifyPassword } from './password.js';

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,63}$/i;

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: string;
  user_metadata: Record<string, unknown>;
  app_metadata: Record<string, unknown>;
  banned_until: Date | null;
  last_sign_in_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function publicUser(u: UserRow) {
  const { password_hash: _omit, ...rest } = u;
  return rest;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function normEmail(e: unknown): string {
  if (typeof e !== 'string' || !EMAIL_RE.test(e.trim()) || e.length > 254)
    throw new ApiError(400, 'A valid email is required', 'invalid_email');
  return e.trim().toLowerCase();
}

function metadata(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new ApiError(400, 'data must be an object');
  if (JSON.stringify(v).length > 16_000) throw new ApiError(400, 'data is too large');
  return v as Record<string, unknown>;
}

export function authRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, jwt, sentinel, cfg } = ctx;

  async function issueSession(
    client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
    user: UserRow,
    family = randomUUID(),
  ) {
    const refresh = randomBytes(32).toString('base64url');
    await client.query(
      `INSERT INTO auth.refresh_tokens (token_hash, user_id, family, expires_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
      [sha256(refresh), user.id, family, cfg.refreshTokenTtlSec],
    );
    const access = await jwt.signAccess(user, family);
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: cfg.accessTokenTtlSec,
      expires_at: Math.floor(Date.now() / 1000) + cfg.accessTokenTtlSec,
      refresh_token: refresh,
      user: publicUser(user),
    };
  }

  const reqInfo = (req: FastifyRequest) => ({ method: req.method, path: req.url.split('?')[0] });

  app.post('/auth/v1/signup', async (req, reply) => {
    await claimsFor(ctx, req); // an API key is required, like every other endpoint
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = normEmail(body.email);
    const problem = passwordProblem(body.password, email);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    const hash = await hashPassword(body.password as string);
    try {
      const { rows } = await db.query<UserRow>(
        `INSERT INTO auth.users (email, password_hash, user_metadata, last_sign_in_at) VALUES ($1, $2, $3, now()) RETURNING *`,
        [email, hash, metadata(body.data)],
      );
      return reply.code(200).send(await issueSession(db, rows[0]));
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new ApiError(422, 'User already registered', 'user_already_exists');
      throw e;
    }
  });

  app.post('/auth/v1/token', async (req) => {
    await claimsFor(ctx, req);
    const grant = (req.query as Record<string, string>).grant_type;
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (grant === 'password') {
      const email = normEmail(body.email);
      const wait = sentinel.loginLockedFor(req.ip, email);
      if (wait > 0)
        throw new ApiError(429, `Too many failed sign-in attempts. Try again in ${wait}s.`, 'too_many_attempts');
      if (typeof body.password !== 'string' || body.password.length > 256)
        throw new ApiError(400, 'Password is required');
      const { rows } = await db.query<UserRow>(`SELECT * FROM auth.users WHERE email = $1`, [email]);
      const user = rows[0];
      const ok = await verifyPassword(body.password, user?.password_hash ?? (await DUMMY_HASH));
      if (!user || !ok) {
        sentinel.recordLoginFailure(req.ip, email, reqInfo(req));
        throw new ApiError(400, 'Invalid login credentials', 'invalid_credentials');
      }
      if (user.banned_until && user.banned_until > new Date()) throw new ApiError(403, 'User is banned', 'user_banned');
      sentinel.recordLoginSuccess(email);
      await db.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [user.id]);
      return issueSession(db, user);
    }

    if (grant === 'refresh_token') {
      if (typeof body.refresh_token !== 'string') throw new ApiError(400, 'refresh_token is required');
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(`SELECT * FROM auth.refresh_tokens WHERE token_hash = $1 FOR UPDATE`, [
          sha256(body.refresh_token),
        ]);
        const tok = rows[0];
        if (!tok || tok.revoked || tok.expires_at < new Date()) {
          await client.query('ROLLBACK');
          throw new ApiError(401, 'Invalid refresh token', 'invalid_refresh_token');
        }
        if (tok.rotated) {
          // A token that was already exchanged is being used again: someone holds a copy.
          // Revoke the whole session family so neither the thief nor the victim can continue.
          await client.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE family = $1`, [tok.family]);
          await client.query('COMMIT');
          sentinel.record({
            ip: req.ip,
            kind: 'token_reuse',
            category: 'session_hijack',
            severity: 4,
            ...reqInfo(req),
            detail: { user_id: tok.user_id },
          });
          sentinel.addReputation(req.ip, 5, 'refresh token reuse');
          throw new ApiError(401, 'Refresh token reuse detected; session revoked', 'refresh_token_reused');
        }
        await client.query(`UPDATE auth.refresh_tokens SET rotated = true WHERE id = $1`, [tok.id]);
        const u = await client.query<UserRow>(`SELECT * FROM auth.users WHERE id = $1`, [tok.user_id]);
        const user = u.rows[0];
        if (!user || (user.banned_until && user.banned_until > new Date())) {
          await client.query('ROLLBACK');
          throw new ApiError(403, 'User is unavailable', 'user_banned');
        }
        const session = await issueSession(client, user, tok.family);
        await client.query('COMMIT');
        return session;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    }
    throw new ApiError(400, 'Unsupported grant_type (use password or refresh_token)', 'unsupported_grant_type');
  });

  app.get('/auth/v1/user', async (req) => {
    const c = await requireUser(ctx, req);
    const { rows } = await db.query<UserRow>(`SELECT * FROM auth.users WHERE id = $1`, [c.sub]);
    if (!rows[0]) throw new ApiError(404, 'User not found', 'user_not_found');
    return publicUser(rows[0]);
  });

  app.put('/auth/v1/user', async (req) => {
    const c = await requireUser(ctx, req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { rows } = await db.query<UserRow>(`SELECT * FROM auth.users WHERE id = $1`, [c.sub]);
    const user = rows[0];
    if (!user) throw new ApiError(404, 'User not found');
    let hash = user.password_hash;
    if (body.password !== undefined) {
      const problem = passwordProblem(body.password, user.email);
      if (problem) throw new ApiError(422, problem, 'weak_password');
      hash = await hashPassword(body.password as string);
    }
    const meta = body.data !== undefined ? { ...user.user_metadata, ...metadata(body.data) } : user.user_metadata;
    const upd = await db.query<UserRow>(
      `UPDATE auth.users SET password_hash = $2, user_metadata = $3, updated_at = now() WHERE id = $1 RETURNING *`,
      [user.id, hash, meta],
    );
    if (body.password !== undefined) {
      // Password change signs out every other session.
      await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND family <> $2`, [
        user.id,
        c.session_id ?? null,
      ]);
    }
    return publicUser(upd.rows[0]);
  });

  app.post('/auth/v1/logout', async (req, reply) => {
    const c = await requireUser(ctx, req);
    const scope = (req.query as Record<string, string>).scope ?? 'local';
    if (scope === 'global') await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1`, [c.sub]);
    else await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE family = $1`, [c.session_id ?? null]);
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- admin (service_role)

  app.get('/auth/v1/admin/users', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string>;
    const perPage = Math.min(Math.max(Number(q.per_page) || 50, 1), 1000);
    const page = Math.max(Number(q.page) || 1, 1);
    const { rows } = await db.query<UserRow>(`SELECT * FROM auth.users ORDER BY created_at LIMIT $1 OFFSET $2`, [
      perPage,
      (page - 1) * perPage,
    ]);
    return { users: rows.map(publicUser) };
  });

  app.post('/auth/v1/admin/users', async (req) => {
    const admin = await requireService(ctx, req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = normEmail(body.email);
    const problem = passwordProblem(body.password, email);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    const { rows } = await db
      .query<UserRow>(
        `INSERT INTO auth.users (email, password_hash, user_metadata, app_metadata) VALUES ($1, $2, $3, $4) RETURNING *`,
        [email, await hashPassword(body.password as string), metadata(body.user_metadata), metadata(body.app_metadata)],
      )
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(422, 'User already registered', 'user_already_exists');
        throw e;
      });
    await audit(ctx, req, admin, 'user.create', rows[0].id, { email });
    return publicUser(rows[0]);
  });

  app.put('/auth/v1/admin/users/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sets: string[] = [];
    const vals: unknown[] = [id];
    if (body.app_metadata !== undefined) {
      vals.push(metadata(body.app_metadata));
      sets.push(`app_metadata = $${vals.length}`);
    }
    if (body.user_metadata !== undefined) {
      vals.push(metadata(body.user_metadata));
      sets.push(`user_metadata = $${vals.length}`);
    }
    if (body.ban_duration !== undefined) {
      const secs = body.ban_duration === 'none' ? null : Number(body.ban_duration);
      if (secs !== null && (!Number.isFinite(secs) || secs < 0))
        throw new ApiError(400, 'ban_duration must be seconds or "none"');
      vals.push(secs);
      sets.push(
        `banned_until = CASE WHEN $${vals.length}::int IS NULL THEN NULL ELSE now() + make_interval(secs => $${vals.length}::int) END`,
      );
    }
    if (sets.length === 0) throw new ApiError(400, 'Nothing to update');
    const { rows } = await db.query<UserRow>(
      `UPDATE auth.users SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
      vals,
    );
    if (!rows[0]) throw new ApiError(404, 'User not found');
    if (rows[0].banned_until) await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1`, [id]);
    const action =
      body.ban_duration === undefined ? 'user.update' : body.ban_duration === 'none' ? 'user.unban' : 'user.ban';
    await audit(ctx, req, admin, action, id, {
      fields: Object.keys(body).filter((k) => ['app_metadata', 'user_metadata', 'ban_duration'].includes(k)),
      ...(body.ban_duration !== undefined && { ban_duration: body.ban_duration }),
    });
    return publicUser(rows[0]);
  });

  app.delete('/auth/v1/admin/users/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const r = await db.query<{ email: string }>(`DELETE FROM auth.users WHERE id = $1 RETURNING email`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'User not found');
    await audit(ctx, req, admin, 'user.delete', id, { email: r.rows[0].email });
    return reply.code(204).send();
  });
}
