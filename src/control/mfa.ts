import { randomBytes, randomInt } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { escapeHtml, type Mailer } from '../auth/mailer.js';
import { base32Encode, SecretBox, verifyTotp } from '../auth/mfa.js';
import { fail, FRESH_MS, Limiter, sha256, type Account, type ControlConfig } from './server.js';

/**
 * Two-factor sign-in for the control plane (step C2-0, docs/roadmap/C2-AGENT-SECURITY.md,
 * decision 7): an authenticator app (TOTP) or passkeys, one-use recovery codes, proving the
 * second factor after the password, re-authentication for sensitive actions, and ending every
 * session. Superadmins cannot use any superadmin route without it (server.ts, `superadmin`).
 *
 * There is no API that turns two-factor off for someone else or skips it: an owner who has lost
 * every factor and every recovery code resets it on the server (`mfa-reset`), never over HTTP.
 */

interface Deps {
  cfg: ControlConfig;
  q: <R extends pg.QueryResultRow>(sql: string, params?: unknown[]) => Promise<pg.QueryResult<R>>;
  audit: (
    req: FastifyRequest,
    actor: string | null,
    action: string,
    target: string | null,
    org: string | null,
    detail?: object,
  ) => Promise<void>;
  account: (req: FastifyRequest, opts?: { partial?: boolean }) => Promise<Account>;
  verified: (req: FastifyRequest) => Promise<Account>;
  fresh: (a: Account) => void;
  mailer: Mailer;
  sessionHours: number;
}

const ISSUER = 'Bautabase';
const RECOVERY_CODES = 10;
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const MAX_PASSKEYS = 10;
const CHALLENGE_SEC = 300;
const PENDING_TOTP_MIN = 15;

/** A recovery code as typed: case, spaces and dashes don't matter. */
const normCode = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** The WebAuthn user handle: the account id's 16 random bytes. */
const userHandle = (accountId: string) => new Uint8Array(Buffer.from(accountId.replace(/^acct_/, ''), 'hex'));

export function mfaRoutes(app: FastifyInstance, d: Deps) {
  const { q, audit, account, verified, fresh, mailer } = d;
  const box = new SecretBox(d.cfg.mfaKey, 'control-mfa-totp', true);
  const publicUrl = new URL(d.cfg.publicUrl);
  const rpId = d.cfg.webauthn?.rpId ?? publicUrl.hostname;
  const origins = d.cfg.webauthn?.origins?.length ? d.cfg.webauthn.origins : [publicUrl.origin];
  // Five failed tries per account in five minutes, whatever the session or address.
  const attempts = new Limiter(5, 5 * 60_000);

  // Every change to how an account signs in is emailed to it, so a stolen session is noticed.
  const notify = (to: string, subject: string, message: string) => {
    const tail = 'If this was not you, sign in, end all sessions, and contact support.';
    return mailer
      .send({
        to,
        subject,
        text: `${message}\n\n${tail}`,
        html: `<p>${escapeHtml(message)}</p><p style="color:#666">${tail}</p>`,
      })
      .catch(() => {});
  };

  async function newRecoveryCodes(accountId: string) {
    const codes = Array.from({ length: RECOVERY_CODES }, () => {
      const c = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join('');
      return `${c.slice(0, 5)}-${c.slice(5)}`;
    });
    await q(`DELETE FROM control.recovery_codes WHERE account_id = $1`, [accountId]);
    await q(`INSERT INTO control.recovery_codes (account_id, code_hash) SELECT $1, unnest($2::text[])`, [
      accountId,
      codes.map((c) => sha256(normCode(c))),
    ]);
    return codes;
  }

  /** This session has just proved the second factor. */
  const raise = (a: Account) =>
    q(`UPDATE control.sessions SET aal = 2, verified_at = now() WHERE token_hash = $1`, [a.token_hash]);

  /** Adding a factor to an account that already has one needs a fresh proof of the existing one. */
  async function mayAddFactor(req: FastifyRequest) {
    const a = await verified(req);
    if (a.has_factors) fresh(a);
    return a;
  }

  async function newChallenge(accountId: string, kind: 'register' | 'assert', challenge: string) {
    await q(`DELETE FROM control.webauthn_challenges WHERE expires_at < now() - interval '1 hour'`);
    const { rows } = await q<{ id: string }>(
      `INSERT INTO control.webauthn_challenges (account_id, kind, challenge, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4)) RETURNING id`,
      [accountId, kind, challenge, CHALLENGE_SEC],
    );
    return rows[0].id;
  }
  /** One use: a challenge is spent whether or not the answer verifies. */
  async function takeChallenge(id: unknown, accountId: string, kind: 'register' | 'assert') {
    const { rows } = await q<{ challenge: string }>(
      `UPDATE control.webauthn_challenges SET used_at = now()
        WHERE id = $1 AND account_id = $2 AND kind = $3 AND used_at IS NULL AND expires_at > now()
        RETURNING challenge`,
      [String(id ?? ''), accountId, kind],
    );
    if (!rows[0]) fail(400, 'bad_challenge', 'This request has expired. Start again.');
    return rows[0].challenge;
  }

  // ---- what is set up ---------------------------------------------------------------------------

  app.get('/v1/me/mfa', async (req) => {
    const a = await account(req, { partial: true });
    const { rows: t } = await q(`SELECT 1 FROM control.mfa_totp WHERE account_id = $1 AND confirmed_at IS NOT NULL`, [
      a.id,
    ]);
    const { rows: p } = await q(
      `SELECT id, name, created_at, last_used_at FROM control.passkeys WHERE account_id = $1 ORDER BY created_at`,
      [a.id],
    );
    const { rows: r } = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM control.recovery_codes WHERE account_id = $1 AND used_at IS NULL`,
      [a.id],
    );
    // Before the second factor is proved, only which kinds exist (to choose one), no details.
    if (a.has_factors && a.aal < 2) return { totp: !!t[0], passkey: p.length > 0, aal: a.aal, required: a.superadmin };
    return {
      totp: !!t[0],
      passkeys: p,
      recovery_codes_left: r[0].n,
      aal: a.aal,
      verified_at: a.verified_at,
      required: a.superadmin,
    };
  });

  // ---- authenticator app -------------------------------------------------------------------------

  app.post('/v1/me/mfa/totp', async (req) => {
    const a = await mayAddFactor(req);
    const { rows } = await q(`SELECT 1 FROM control.mfa_totp WHERE account_id = $1 AND confirmed_at IS NOT NULL`, [
      a.id,
    ]);
    if (rows[0]) fail(409, 'totp_exists', 'An authenticator app is already set up. Remove it first.');
    const seed = randomBytes(20);
    await q(`DELETE FROM control.mfa_totp WHERE account_id = $1 AND confirmed_at IS NULL`, [a.id]);
    await q(`INSERT INTO control.mfa_totp (account_id, totp_sealed) VALUES ($1, $2)`, [a.id, box.seal(seed)]);
    const secret = base32Encode(seed);
    const label = encodeURIComponent(`${ISSUER}:${a.email}`);
    return {
      secret,
      uri: `otpauth://totp/${label}?secret=${secret}&issuer=${ISSUER}&algorithm=SHA1&digits=6&period=30`,
      expires_in: PENDING_TOTP_MIN * 60,
    };
  });

  app.post<{ Body: { code?: string } }>('/v1/me/mfa/totp/confirm', async (req) => {
    const a = await mayAddFactor(req);
    attempts.check(a.id);
    const { rows } = await q<{ id: string; totp_sealed: string }>(
      `SELECT id, totp_sealed FROM control.mfa_totp
        WHERE account_id = $1 AND confirmed_at IS NULL AND created_at > now() - make_interval(mins => $2)`,
      [a.id, PENDING_TOTP_MIN],
    );
    if (!rows[0]) fail(400, 'no_pending_totp', 'Start setting up the authenticator app again.');
    const step = verifyTotp(box.open(rows[0].totp_sealed), String(req.body?.code ?? ''));
    if (step === null) {
      attempts.record(a.id);
      await audit(req, a.id, 'mfa.totp.confirm_failed', a.id, null);
      fail(400, 'bad_code', 'That code is not right. Check the time on your device and try again.');
    }
    await q(`UPDATE control.mfa_totp SET confirmed_at = now(), last_step = $2 WHERE id = $1`, [rows[0].id, step]);
    const codes = a.has_factors ? undefined : await newRecoveryCodes(a.id);
    await raise(a);
    await audit(req, a.id, 'mfa.totp.add', a.id, null);
    await notify(a.email, 'Two-factor sign-in added', 'An authenticator app can now be used to sign in to Bautabase.');
    return { totp: true, ...(codes ? { recovery_codes: codes } : {}) };
  });

  app.delete('/v1/me/mfa/totp', async (req, reply) => {
    const a = await account(req);
    fresh(a);
    const { rows: pk } = await q(`SELECT 1 FROM control.passkeys WHERE account_id = $1`, [a.id]);
    if (a.superadmin && !pk[0])
      fail(409, 'last_factor', 'Superadmins must keep a second factor. Add a passkey before removing this.');
    const r = await q(`DELETE FROM control.mfa_totp WHERE account_id = $1`, [a.id]);
    if (!r.rowCount) fail(404, 'not_found', 'No authenticator app is set up.');
    if (!pk[0]) await q(`DELETE FROM control.recovery_codes WHERE account_id = $1`, [a.id]);
    await audit(req, a.id, 'mfa.totp.remove', a.id, null);
    await notify(a.email, 'Two-factor sign-in removed', 'The authenticator app was removed from your account.');
    return reply.code(204).send();
  });

  // ---- passkeys ------------------------------------------------------------------------------------

  app.post('/v1/me/mfa/passkeys/options', async (req) => {
    const a = await mayAddFactor(req);
    const { rows } = await q<{ credential_id: string; transports: string[] }>(
      `SELECT credential_id, transports FROM control.passkeys WHERE account_id = $1`,
      [a.id],
    );
    if (rows.length >= MAX_PASSKEYS) fail(422, 'too_many_passkeys', `At most ${MAX_PASSKEYS} passkeys.`);
    const options = await generateRegistrationOptions({
      rpName: ISSUER,
      rpID: rpId,
      userName: a.email,
      userDisplayName: a.name || a.email,
      userID: userHandle(a.id),
      attestationType: 'none',
      timeout: CHALLENGE_SEC * 1000,
      excludeCredentials: rows.map((p) => ({
        id: p.credential_id,
        transports: p.transports as AuthenticatorTransportFuture[],
      })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    return { challenge_id: await newChallenge(a.id, 'register', options.challenge), options };
  });

  app.post<{ Body: { challenge_id?: string; credential?: unknown; name?: string } }>(
    '/v1/me/mfa/passkeys',
    async (req, reply) => {
      const a = await mayAddFactor(req);
      attempts.check(a.id);
      const expectedChallenge = await takeChallenge(req.body?.challenge_id, a.id, 'register');
      let info;
      try {
        const v = await verifyRegistrationResponse({
          response: req.body?.credential as RegistrationResponseJSON,
          expectedChallenge,
          expectedOrigin: origins,
          expectedRPID: rpId,
          requireUserVerification: true,
        });
        if (!v.verified) throw new Error('not verified');
        info = v.registrationInfo;
      } catch {
        attempts.record(a.id);
        await audit(req, a.id, 'mfa.passkey.add_failed', a.id, null);
        return fail(400, 'invalid_passkey', 'The passkey could not be verified.');
      }
      const name = String(req.body?.name ?? '')
        .trim()
        .slice(0, 100);
      const { rows } = await q<{ id: string }>(
        `INSERT INTO control.passkeys (account_id, credential_id, public_key, counter, transports, name)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (credential_id) DO NOTHING RETURNING id`,
        [
          a.id,
          info.credential.id,
          Buffer.from(info.credential.publicKey),
          info.credential.counter,
          (info.credential.transports ?? []).slice(0, 10),
          name,
        ],
      );
      if (!rows[0]) fail(409, 'passkey_exists', 'This passkey is already registered.');
      const codes = a.has_factors ? undefined : await newRecoveryCodes(a.id);
      await raise(a);
      await audit(req, a.id, 'mfa.passkey.add', rows[0].id, null);
      await notify(a.email, 'Passkey added', `A passkey${name ? ` ("${name}")` : ''} can now be used to sign in.`);
      return reply.code(201).send({ id: rows[0].id, ...(codes ? { recovery_codes: codes } : {}) });
    },
  );

  app.delete<{ Params: { id: string } }>('/v1/me/mfa/passkeys/:id', async (req, reply) => {
    const a = await account(req);
    fresh(a);
    const { rows } = await q<{ n: number; totp: boolean }>(
      `SELECT (SELECT count(*)::int FROM control.passkeys WHERE account_id = $1) AS n,
              EXISTS (SELECT 1 FROM control.mfa_totp WHERE account_id = $1 AND confirmed_at IS NOT NULL) AS totp`,
      [a.id],
    );
    const last = rows[0].n <= 1 && !rows[0].totp;
    if (a.superadmin && last) fail(409, 'last_factor', 'Superadmins must keep a second factor. Add another first.');
    const r = await q(`DELETE FROM control.passkeys WHERE id = $1 AND account_id = $2`, [req.params.id, a.id]);
    if (!r.rowCount) fail(404, 'not_found', 'Passkey not found.');
    if (last) await q(`DELETE FROM control.recovery_codes WHERE account_id = $1`, [a.id]);
    await audit(req, a.id, 'mfa.passkey.remove', req.params.id, null);
    await notify(a.email, 'Passkey removed', 'A passkey was removed from your account.');
    return reply.code(204).send();
  });

  // ---- recovery codes ------------------------------------------------------------------------------

  app.post('/v1/me/mfa/recovery-codes', async (req) => {
    const a = await account(req);
    fresh(a);
    if (!a.has_factors) fail(400, 'no_factors', 'Set up an authenticator app or a passkey first.');
    const codes = await newRecoveryCodes(a.id);
    await audit(req, a.id, 'mfa.recovery_codes.replace', a.id, null);
    await notify(a.email, 'New recovery codes', 'New recovery codes were made; the old ones no longer work.');
    return { recovery_codes: codes };
  });

  // ---- proving the second factor (after the password, and again for sensitive actions) ------------

  app.post('/v1/sessions/mfa/passkey-options', async (req) => {
    const a = await account(req, { partial: true });
    const { rows } = await q<{ credential_id: string; transports: string[] }>(
      `SELECT credential_id, transports FROM control.passkeys WHERE account_id = $1`,
      [a.id],
    );
    if (!rows.length) fail(400, 'no_passkeys', 'This account has no passkey.');
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      userVerification: 'required',
      timeout: CHALLENGE_SEC * 1000,
      allowCredentials: rows.map((p) => ({
        id: p.credential_id,
        transports: p.transports as AuthenticatorTransportFuture[],
      })),
    });
    return { challenge_id: await newChallenge(a.id, 'assert', options.challenge), options };
  });

  app.post<{ Body: { code?: string; recovery_code?: string; challenge_id?: string; credential?: unknown } }>(
    '/v1/sessions/mfa',
    async (req) => {
      const a = await account(req, { partial: true });
      if (!a.has_factors) fail(400, 'no_factors', 'This account has no second factor to confirm.');
      attempts.check(a.id);
      const b = req.body ?? {};
      let method: string;
      if (b.code !== undefined) {
        method = 'totp';
        const { rows } = await q<{ id: string; totp_sealed: string; last_step: string }>(
          `SELECT id, totp_sealed, last_step FROM control.mfa_totp WHERE account_id = $1 AND confirmed_at IS NOT NULL`,
          [a.id],
        );
        const step = rows[0] ? verifyTotp(box.open(rows[0].totp_sealed), String(b.code)) : null;
        // A code works once: a step at or before the last one used is refused (replay).
        const ok =
          step !== null &&
          (await q(`UPDATE control.mfa_totp SET last_step = $2 WHERE id = $1 AND last_step < $2`, [rows[0].id, step]))
            .rowCount === 1;
        if (!ok) {
          attempts.record(a.id);
          await audit(req, a.id, 'session.mfa_failed', a.id, null, { method });
          fail(400, 'bad_code', 'That code is not right, or was already used.');
        }
      } else if (b.recovery_code !== undefined) {
        method = 'recovery_code';
        const { rows } = await q<{ used: number; left: number }>(
          `WITH used AS (
             UPDATE control.recovery_codes SET used_at = now()
              WHERE account_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING 1)
           SELECT (SELECT count(*)::int FROM used) AS used,
                  (SELECT count(*)::int FROM control.recovery_codes WHERE account_id = $1 AND used_at IS NULL) - 1 AS left`,
          [a.id, sha256(normCode(String(b.recovery_code)))],
        );
        if (rows[0].used !== 1) {
          attempts.record(a.id);
          await audit(req, a.id, 'session.mfa_failed', a.id, null, { method });
          fail(400, 'bad_code', 'That recovery code is not right, or was already used.');
        }
        await notify(
          a.email,
          'A recovery code was used',
          `A recovery code was used to sign in. ${Math.max(rows[0].left, 0)} remain.`,
        );
      } else if (b.challenge_id !== undefined) {
        method = 'passkey';
        const expectedChallenge = await takeChallenge(b.challenge_id, a.id, 'assert');
        const credential = b.credential as AuthenticationResponseJSON;
        const { rows } = await q<{
          id: string;
          credential_id: string;
          public_key: Buffer;
          counter: string;
          transports: string[];
        }>(`SELECT * FROM control.passkeys WHERE account_id = $1 AND credential_id = $2`, [
          a.id,
          String(credential?.id ?? '').slice(0, 1024),
        ]);
        let newCounter = 0;
        try {
          if (!rows[0]) throw new Error('unknown passkey');
          const v = await verifyAuthenticationResponse({
            response: credential,
            expectedChallenge,
            expectedOrigin: origins,
            expectedRPID: rpId,
            requireUserVerification: true,
            credential: {
              id: rows[0].credential_id,
              publicKey: new Uint8Array(rows[0].public_key),
              counter: Number(rows[0].counter),
              transports: rows[0].transports as AuthenticatorTransportFuture[],
            },
          });
          if (!v.verified) throw new Error('not verified');
          newCounter = v.authenticationInfo.newCounter;
        } catch {
          attempts.record(a.id);
          await audit(req, a.id, 'session.mfa_failed', a.id, null, { method });
          return fail(400, 'invalid_passkey', 'The passkey could not be verified.');
        }
        await q(`UPDATE control.passkeys SET counter = $2, last_used_at = now() WHERE id = $1`, [
          rows[0].id,
          newCounter,
        ]);
      } else {
        return fail(400, 'bad_request', 'Send a code, a recovery code or a passkey answer.');
      }
      await raise(a);
      await audit(req, a.id, a.aal >= 2 ? 'session.reauthenticate' : 'session.mfa', a.id, null, { method });
      return { aal: 2, fresh_for: FRESH_MS / 1000 };
    },
  );

  // ---- ending every session -------------------------------------------------------------------------

  app.delete('/v1/me/sessions', async (req, reply) => {
    const a = await account(req);
    const r = await q(`DELETE FROM control.sessions WHERE account_id = $1`, [a.id]);
    await audit(req, a.id, 'session.revoke_all', a.id, null, { sessions: r.rowCount });
    await notify(a.email, 'Signed out everywhere', 'Every Bautabase session on your account was ended.');
    return reply.code(204).send();
  });
}

type AuthenticatorTransportFuture = 'ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb';
