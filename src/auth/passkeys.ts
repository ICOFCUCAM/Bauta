import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, claimsFor, requireService, requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { noticeEmail } from './mailer.js';
import { findUserById, isBanned, type UserRow } from './users.js';

const CHALLENGE_TTL_SEC = 300;
const MAX_PASSKEYS = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLIC_COLUMNS = 'id, friendly_name, device_type, backed_up, transports, aaguid, created_at, last_used_at';

/** The WebAuthn user handle for an account: its UUID as 16 bytes. */
const userHandle = (id: string) => new Uint8Array(Buffer.from(id.replace(/-/g, ''), 'hex'));

/**
 * Passkeys (WebAuthn): sign in with Face ID, Touch ID, Windows Hello, a phone
 * or a security key. Phishing-resistant by design: a passkey only works on the
 * domain it was created for, and the server stores only public keys.
 *
 * A passkey sign-in requires user verification (biometric or PIN), so it
 * combines something you have with something you are or know, and yields an
 * aal2 session.
 */
export function passkeyRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg, sentinel } = ctx;
  const { sessions, mailer, grants } = ctx.auth;
  const pk = cfg.auth.passkeys;
  const reqInfo = (req: FastifyRequest) => ({ method: req.method, path: req.url.split('?')[0] });

  // Housekeeping for passkey challenges and the SMS log (kept 2 days for abuse investigation).
  const cleanup = setInterval(() => {
    void db.query(`DELETE FROM auth.webauthn_challenges WHERE expires_at < now() - interval '1 hour'`).catch(() => {});
    void db.query(`DELETE FROM auth.sms_log WHERE at < now() - interval '2 days'`).catch(() => {});
  }, 600_000);
  cleanup.unref();
  app.addHook('onClose', async () => clearInterval(cleanup));

  async function newChallenge(
    kind: 'registration' | 'authentication',
    challenge: string,
    req: FastifyRequest,
    userId?: string,
  ) {
    const { rows } = await db.query(
      `INSERT INTO auth.webauthn_challenges (kind, user_id, challenge, ip, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5)) RETURNING id`,
      [kind, userId ?? null, challenge, req.ip, CHALLENGE_TTL_SEC],
    );
    return rows[0].id as string;
  }

  /** Atomically use up a challenge: each one verifies at most one response. */
  async function takeChallenge(id: unknown, kind: string, userId?: string): Promise<string> {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw new ApiError(400, 'challenge_id is required');
    const { rows } = await db.query(
      `UPDATE auth.webauthn_challenges SET used_at = now()
        WHERE id = $1 AND kind = $2 AND used_at IS NULL AND expires_at > now()
          AND ($3::uuid IS NULL OR user_id = $3)
        RETURNING challenge`,
      [id, kind, userId ?? null],
    );
    if (!rows[0])
      throw new ApiError(400, 'The passkey challenge is invalid or has expired', 'passkey_challenge_expired');
    return rows[0].challenge;
  }

  const credentialOf = (v: unknown) => {
    if (!v || typeof v !== 'object' || typeof (v as { id?: unknown }).id !== 'string') {
      throw new ApiError(400, 'credential is required (the result of navigator.credentials.create/get, as JSON)');
    }
    return v;
  };

  const verificationFailed = (req: FastifyRequest, kind: string, e: unknown, severity = 2) => {
    sentinel.record({
      ip: req.ip,
      kind,
      category: 'passkey',
      severity,
      ...reqInfo(req),
      detail: { reason: String((e as Error)?.message ?? e).slice(0, 200) },
    });
    return new ApiError(400, 'Passkey verification failed', 'passkey_verification_failed');
  };

  /** Once an account has MFA or a passkey, adding another needs a session proven with one (aal2). */
  async function requireAal2IfProtected(claims: { sub: string; aal?: unknown }) {
    const { rows } = await db.query(
      `SELECT (SELECT count(*) FROM auth.passkeys WHERE user_id = $1)
            + (SELECT count(*) FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified') AS n`,
      [claims.sub],
    );
    if (Number(rows[0].n) > 0 && claims.aal !== 'aal2') {
      throw new ApiError(
        403,
        'Sign in with a passkey or MFA (aal2) before changing passkeys on this account',
        'insufficient_aal',
      );
    }
  }

  // ------------------------------------------------------------------ registration

  app.post('/auth/v1/passkeys/registration/options', async (req) => {
    const c = await requireUser(ctx, req);
    await requireAal2IfProtected(c);
    await ctx.auth.risk?.sensitive(req, c, 'mfa_enroll', {
      nonce: (req.body as { nonce?: unknown } | undefined)?.nonce,
    });
    const user = await findUserById(db, c.sub);
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    const existing = (
      await db.query(`SELECT credential_id, transports FROM auth.passkeys WHERE user_id = $1`, [user.id])
    ).rows;
    if (existing.length >= MAX_PASSKEYS) {
      throw new ApiError(422, `At most ${MAX_PASSKEYS} passkeys per user`, 'too_many_passkeys');
    }
    const name = user.email ?? user.phone ?? `user-${user.id.slice(0, 8)}`;
    const options = await generateRegistrationOptions({
      rpName: pk.rpName,
      rpID: pk.rpId,
      userName: name,
      userDisplayName: String((user.user_metadata as { full_name?: unknown }).full_name ?? name).slice(0, 64),
      userID: userHandle(user.id),
      attestationType: 'none',
      timeout: CHALLENGE_TTL_SEC * 1000,
      // The same authenticator can't be registered twice.
      excludeCredentials: existing.map((p) => ({ id: p.credential_id, transports: p.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    return { challenge_id: await newChallenge('registration', options.challenge, req, user.id), options };
  });

  app.post('/auth/v1/passkeys/registration/verify', async (req) => {
    const c = await requireUser(ctx, req);
    await requireAal2IfProtected(c);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const credential = credentialOf(body.credential) as RegistrationResponseJSON;
    const expectedChallenge = await takeChallenge(body.challenge_id, 'registration', c.sub);
    let info;
    try {
      const v = await verifyRegistrationResponse({
        response: credential,
        expectedChallenge,
        expectedOrigin: pk.origins,
        expectedRPID: pk.rpId,
        requireUserVerification: true,
      });
      if (!v.verified) throw new Error('not verified');
      info = v.registrationInfo;
    } catch (e) {
      throw verificationFailed(req, 'passkey_registration_failed', e);
    }
    const friendly =
      typeof body.friendly_name === 'string' && body.friendly_name.trim()
        ? body.friendly_name.trim().slice(0, 100)
        : null;
    const { rows } = await db
      .query(
        `INSERT INTO auth.passkeys (user_id, credential_id, public_key, counter, transports, aaguid, device_type, backed_up, friendly_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${PUBLIC_COLUMNS}`,
        [
          c.sub,
          info.credential.id,
          Buffer.from(info.credential.publicKey),
          info.credential.counter,
          (info.credential.transports ?? []).slice(0, 10),
          info.aaguid,
          info.credentialDeviceType,
          info.credentialBackedUp,
          friendly,
        ],
      )
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(422, 'This passkey is already registered', 'passkey_exists');
        throw e;
      });
    // A passkey turns an anonymous account into a permanent one (passwordless sign-up).
    const user = (
      await db.query<UserRow>(
        `UPDATE auth.users SET is_anonymous = false, updated_at = now() WHERE id = $1 RETURNING *`,
        [c.sub],
      )
    ).rows[0];
    if (user?.email) {
      await mailer
        .send(
          noticeEmail(
            user.email,
            'A passkey was added to your account',
            `A new passkey${friendly ? ` ("${friendly}")` : ''} can now be used to sign in to your account.`,
          ),
        )
        .catch((e) => ctx.log.warn({ err: e }, 'failed to send passkey notice'));
    }
    return rows[0];
  });

  // ------------------------------------------------------------------ manage

  app.get('/auth/v1/passkeys', async (req) => {
    const c = await requireUser(ctx, req);
    return (
      await db.query(`SELECT ${PUBLIC_COLUMNS} FROM auth.passkeys WHERE user_id = $1 ORDER BY created_at`, [c.sub])
    ).rows;
  });

  app.patch('/auth/v1/passkeys/:id', async (req) => {
    const c = await requireUser(ctx, req);
    const { id } = req.params as { id: string };
    const name = (req.body as { friendly_name?: unknown } | undefined)?.friendly_name;
    if (typeof name !== 'string' || !name.trim()) throw new ApiError(400, 'friendly_name is required');
    const { rows } = await db.query(
      `UPDATE auth.passkeys SET friendly_name = $3 WHERE id::text = $1 AND user_id = $2 RETURNING ${PUBLIC_COLUMNS}`,
      [id, c.sub, name.trim().slice(0, 100)],
    );
    if (!rows[0]) throw new ApiError(404, 'Passkey not found', 'passkey_not_found');
    return rows[0];
  });

  app.delete('/auth/v1/passkeys/:id', async (req, reply) => {
    const c = await requireUser(ctx, req);
    await requireAal2IfProtected(c);
    const { id } = req.params as { id: string };
    const r = await db.query(`DELETE FROM auth.passkeys WHERE id::text = $1 AND user_id = $2`, [id, c.sub]);
    if (!r.rowCount) throw new ApiError(404, 'Passkey not found', 'passkey_not_found');
    await ctx.auth.risk
      ?.event(c.sub, 'mfa_removed', { factor_type: 'passkey' })
      .catch((err: Error) => ctx.log.warn(`risk: ${err.message}`));
    return reply.code(204).send();
  });

  // Support: remove a passkey for a user who lost the device.
  app.delete('/auth/v1/admin/users/:id/passkeys/:passkeyId', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id, passkeyId } = req.params as { id: string; passkeyId: string };
    const r = await db.query(`DELETE FROM auth.passkeys WHERE id::text = $1 AND user_id::text = $2`, [passkeyId, id]);
    if (!r.rowCount) throw new ApiError(404, 'Passkey not found', 'passkey_not_found');
    await audit(ctx, req, admin, 'user.passkey.delete', id, { passkey_id: passkeyId });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ sign in

  /** Options for navigator.credentials.get(). No email needed: the passkey identifies the account. */
  app.post('/auth/v1/passkeys/authentication/options', async (req) => {
    await claimsFor(ctx, req);
    const options = await generateAuthenticationOptions({
      rpID: pk.rpId,
      userVerification: 'required',
      timeout: CHALLENGE_TTL_SEC * 1000,
    });
    return { challenge_id: await newChallenge('authentication', options.challenge, req), options };
  });

  grants.set('passkey', async (req, body) => {
    const credential = credentialOf(body.credential) as AuthenticationResponseJSON;
    const wait = sentinel.loginLockedFor(req.ip, `passkey:${credential.id}`);
    if (wait > 0) throw new ApiError(429, `Too many failed attempts. Try again in ${wait}s.`, 'too_many_attempts');
    const expectedChallenge = await takeChallenge(body.challenge_id, 'authentication');
    const passkey = (
      await db.query(`SELECT * FROM auth.passkeys WHERE credential_id = $1`, [String(credential.id).slice(0, 1024)])
    ).rows[0];
    const fail = () => {
      sentinel.recordLoginFailure(req.ip, `passkey:${credential.id}`, reqInfo(req));
      return new ApiError(400, 'Invalid passkey', 'invalid_credentials');
    };
    if (!passkey) throw fail();
    // The authenticator reports which account the passkey belongs to; it must match.
    const handle = credential.response?.userHandle;
    if (handle && handle !== Buffer.from(userHandle(passkey.user_id)).toString('base64url')) throw fail();

    let result;
    try {
      result = await verifyAuthenticationResponse({
        response: credential,
        expectedChallenge,
        expectedOrigin: pk.origins,
        expectedRPID: pk.rpId,
        requireUserVerification: true,
        credential: {
          id: passkey.credential_id,
          publicKey: new Uint8Array(passkey.public_key),
          counter: Number(passkey.counter),
          transports: passkey.transports,
        },
      });
    } catch (e) {
      // A signature counter going backwards means two copies of the key exist: a cloned authenticator.
      if (/counter/i.test(String((e as Error).message))) {
        sentinel.addReputation(req.ip, 5, 'cloned passkey');
        throw verificationFailed(req, 'passkey_clone_suspected', e, 4);
      }
      sentinel.recordLoginFailure(req.ip, `passkey:${credential.id}`, reqInfo(req));
      throw verificationFailed(req, 'passkey_login_failed', e);
    }
    if (!result.verified) throw fail();

    const user = await findUserById(db, passkey.user_id);
    if (!user) throw fail();
    if (isBanned(user)) throw new ApiError(403, 'User is banned', 'user_banned');
    await db.query(`UPDATE auth.passkeys SET counter = $2, backed_up = $3, last_used_at = now() WHERE id = $1`, [
      passkey.id,
      result.authenticationInfo.newCounter,
      result.authenticationInfo.credentialBackedUp,
    ]);
    await db.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [user.id]);
    sentinel.recordLoginSuccess(`passkey:${credential.id}`);
    return sessions.issue(db, user, { method: 'passkey', aal: 'aal2', req });
  });
}
