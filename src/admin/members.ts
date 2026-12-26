import { randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Mailer } from '../auth/mailer.js';
import type { Database } from '../db/index.js';
import { base32Encode, SecretBox, verifyTotp } from '../auth/mfa.js';
import { DUMMY_HASH, hashPassword, passwordProblem, verifyPassword } from '../auth/password.js';
import type { Sentinel } from '../sentinel/index.js';
import { ApiError } from '../rest/query.js';
import { qrDataUrl } from '../auth/qr.js';
import {
  customRoleNames,
  hashToken,
  isRole,
  ROLES,
  sessionIdle,
  SESSION_PREFIX,
  type AccessService,
  type AdminActor,
  type RoleName,
} from './access.js';

/**
 * Team members (design 02, stage B): people who run the project, with their own sign-in,
 * TOTP, sessions and a role. Separate from the app's users in auth.users.
 */

export interface Member {
  id: string;
  email: string;
  name: string | null;
  role: RoleName;
  status: 'invited' | 'active' | 'disabled';
  mfa: boolean;
  invited_by: string;
  created_at: string;
  last_sign_in_at: string | null;
  invite_expires_at: string | null;
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const INVITE_DAYS = 7;
const MFA_PENDING_MINUTES = 5;
const MAX_MFA_ATTEMPTS = 5;
const ISSUER = 'BautaBase Studio';
const RESET_MINUTES = 60;
/** One reset email per member at most this often. */
const RESET_RESEND_MINUTES = 2;
const RECOVERY_CODES = 10;
const RECOVERY_RE = /^[a-z0-9]{5}-[a-z0-9]{5}$/;
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const MEMBER_COLUMNS = `id, email, name, role, status, (totp_secret_enc IS NOT NULL) AS mfa, invited_by, created_at,
                        last_sign_in_at, invite_expires_at`;
/** The member behind a fully signed-in session (MFA done), or a 403. */
function signedInMember(actor: AdminActor) {
  const m = actor.member;
  if (!m || m.mfa !== 'ok')
    throw new ApiError(403, 'Only a signed-in member can change their profile', 'member_required');
  return m;
}
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
function memberRow(r: Record<string, unknown>): Member {
  return {
    id: r.id as string,
    email: r.email as string,
    name: (r.name as string | null) ?? null,
    role: r.role as RoleName,
    status: r.status as Member['status'],
    mfa: Boolean(r.mfa),
    invited_by: r.invited_by as string,
    created_at: iso(r.created_at)!,
    last_sign_in_at: iso(r.last_sign_in_at),
    invite_expires_at: r.status === 'invited' ? iso(r.invite_expires_at) : null,
  };
}

export interface MemberPreferences {
  shortcuts: Record<string, string | false>;
  /** Studio's theme on every browser (absent: each browser keeps its own choice). */
  theme?: 'light' | 'dark' | 'system';
}
const THEMES = ['light', 'dark', 'system'];
const SHORTCUT_ID = /^[a-z][a-z0-9.-]{0,39}$/;
/** Modifiers then one key: mod+k, ctrl+space, shift+?, mod+shift+l. */
const SHORTCUT_COMBO =
  /^((mod|ctrl|meta|alt|shift)\+){0,4}([a-z0-9]|[!-/:-@[-`{-~]|enter|space|escape|tab|f[1-9]|f1[0-2]|arrow(up|down|left|right))$/;
function cleanPreferences(v: unknown): MemberPreferences {
  const s = (v as { shortcuts?: Record<string, unknown> } | null)?.shortcuts;
  const shortcuts: Record<string, string | false> = {};
  if (s && typeof s === 'object')
    for (const [id, c] of Object.entries(s))
      if (SHORTCUT_ID.test(id) && (c === false || (typeof c === 'string' && SHORTCUT_COMBO.test(c)))) shortcuts[id] = c;
  const theme = (v as { theme?: unknown } | null)?.theme;
  return {
    shortcuts,
    ...(typeof theme === 'string' && THEMES.includes(theme) && { theme: theme as MemberPreferences['theme'] }),
  };
}

const isOwnerish = (a: AdminActor) => a.kind === 'service_key' || a.member?.role === 'owner';

export class MemberService {
  private box: SecretBox;
  /** Sends password reset emails; without one, resets are done by an owner re-inviting. */
  mailer?: Mailer;

  constructor(
    private db: Database,
    private cfg: Config,
    private access: AccessService,
    private sentinel: Sentinel,
  ) {
    this.box = new SecretBox(cfg.jwtSecret, 'admin-member-totp');
  }

  async list(): Promise<Member[]> {
    const r = await this.db.query(`SELECT ${MEMBER_COLUMNS} FROM bauta.admin_members ORDER BY created_at`);
    return r.rows.map(memberRow);
  }

  async get(id: string): Promise<Member> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Member not found', 'member_not_found');
    const r = await this.db.query(`SELECT ${MEMBER_COLUMNS} FROM bauta.admin_members WHERE id = $1`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'Member not found', 'member_not_found');
    return memberRow(r.rows[0]);
  }

  private checkRole(role: unknown): RoleName {
    if (typeof role !== 'string' || !isRole(role))
      throw new ApiError(
        400,
        `role must be one of ${[...Object.keys(ROLES), ...customRoleNames()].join(', ')}`,
        'invalid_role',
      );
    return role as RoleName;
  }

  /** Only owners (or the service key) can make, change or remove owners. */
  private guardOwner(by: AdminActor, ...roles: (RoleName | undefined)[]) {
    if (roles.includes('owner') && !isOwnerish(by))
      throw new ApiError(403, 'Only an owner can add, change or remove owners', 'owner_required');
  }

  /** Invite someone (or re-invite a pending invitation): returns the one-time link to accept it. */
  async invite(emailIn: unknown, roleIn: unknown, by: AdminActor): Promise<{ member: Member; invite_url: string }> {
    const email = String(emailIn ?? '')
      .trim()
      .toLowerCase();
    if (!EMAIL_RE.test(email)) throw new ApiError(400, 'A valid email is required', 'invalid_email');
    const role = this.checkRole(roleIn);
    // Re-inviting replaces a pending invitation's role and link: only owners may touch an owner's.
    const pending = await this.db.query<{ role: RoleName }>(
      `SELECT role FROM bauta.admin_members WHERE email = $1 AND status = 'invited'`,
      [email],
    );
    this.guardOwner(by, role, pending.rows[0]?.role);
    const token = `stp_inv_${randomBytes(32).toString('base64url')}`;
    const r = await this.db.query(
      `INSERT INTO bauta.admin_members (email, role, invited_by, invite_token_hash, invite_expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))
       ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role, invite_token_hash = EXCLUDED.invite_token_hash,
         invite_expires_at = EXCLUDED.invite_expires_at, invited_by = EXCLUDED.invited_by
         WHERE admin_members.status = 'invited'
       RETURNING ${MEMBER_COLUMNS}`,
      [email, role, by.label, hashToken(token), INVITE_DAYS],
    );
    if (!r.rowCount) throw new ApiError(409, `${email} is already a member`, 'member_exists');
    const url = new URL('/studio/', this.cfg.auth.externalUrl);
    url.hash = `#/accept?token=${token}`;
    return { member: memberRow(r.rows[0]), invite_url: url.toString() };
  }

  /** Accept an invitation: choose a name and password. */
  async accept(tokenIn: unknown, nameIn: unknown, password: unknown): Promise<Member> {
    const token = String(tokenIn ?? '');
    if (!/^stp_inv_[A-Za-z0-9_-]{43}$/.test(token))
      throw new ApiError(400, 'This invitation link is invalid', 'invalid_invite');
    const found = await this.db.query(
      `SELECT id, email FROM bauta.admin_members
        WHERE invite_token_hash = $1 AND status = 'invited' AND invite_expires_at > now()`,
      [hashToken(token)],
    );
    if (!found.rowCount) throw new ApiError(400, 'This invitation has expired or was already used', 'invalid_invite');
    const problem = passwordProblem(password, found.rows[0].email);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    const name = String(nameIn ?? '')
      .trim()
      .slice(0, 100);
    const r = await this.db.query(
      `UPDATE bauta.admin_members SET status = 'active', name = nullif($2, ''), password_hash = $3,
              invite_token_hash = NULL, invite_expires_at = NULL
        WHERE id = $1 AND status = 'invited' RETURNING ${MEMBER_COLUMNS}`,
      [found.rows[0].id, name, await hashPassword(String(password))],
    );
    if (!r.rowCount) throw new ApiError(400, 'This invitation was already used', 'invalid_invite');
    return memberRow(r.rows[0]);
  }

  /**
   * Sign in with email and password. Returns a session token; when the member has MFA, the session
   * can only complete the TOTP step (5 minutes, 5 attempts) until verifyMfa succeeds.
   */
  async signIn(
    emailIn: unknown,
    password: unknown,
    req: FastifyRequest,
  ): Promise<{ token: string; expires_at: string; mfa: 'ok' | 'pending' | 'setup' }> {
    const email = String(emailIn ?? '')
      .trim()
      .toLowerCase();
    const key = `admin:${email}`;
    const wait = this.sentinel.loginLockedFor(req.ip, key);
    if (wait > 0)
      throw new ApiError(429, `Too many failed sign-in attempts. Try again in ${wait}s.`, 'too_many_attempts');
    const r = await this.db.query(
      `SELECT id, role, password_hash, (totp_secret_enc IS NOT NULL) AS has_mfa FROM bauta.admin_members
        WHERE email = $1 AND status = 'active'`,
      [email],
    );
    const m = r.rows[0];
    // The same work whether or not the account exists, so timing reveals nothing.
    const ok = await verifyPassword(String(password ?? ''), m?.password_hash ?? (await DUMMY_HASH));
    if (!m || !ok) {
      this.sentinel.recordLoginFailure(req.ip, key, { method: req.method, path: req.url });
      throw new ApiError(400, 'Invalid email or password', 'invalid_credentials');
    }
    this.sentinel.recordLoginSuccess(key);
    const token = SESSION_PREFIX + randomBytes(32).toString('base64url');
    const pending = Boolean(m.has_mfa);
    const s = await this.db.query(
      `INSERT INTO bauta.admin_sessions (member_id, token_hash, mfa_pending, ip, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + ${pending ? `interval '${MFA_PENDING_MINUTES} minutes'` : `interval '${Math.trunc(this.cfg.adminSessionHours)} hours'`})
       RETURNING expires_at`,
      [m.id, hashToken(token), pending, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300)],
    );
    if (!pending) await this.db.query(`UPDATE bauta.admin_members SET last_sign_in_at = now() WHERE id = $1`, [m.id]);
    const mfa = pending ? 'pending' : this.access.mfaRequired(m.role) ? 'setup' : 'ok';
    return { token, expires_at: iso(s.rows[0].expires_at)!, mfa };
  }

  private async sealedSecret(memberId: string, column: 'totp_secret_enc' | 'totp_pending_enc'): Promise<Buffer | null> {
    const r = await this.db.query(`SELECT ${column} AS s FROM bauta.admin_members WHERE id = $1`, [memberId]);
    return r.rows[0]?.s ? this.box.open(r.rows[0].s) : null;
  }

  /** Check a TOTP code once: a code (time step) can't be used twice. */
  private async useCode(memberId: string, secret: Buffer, code: unknown): Promise<boolean> {
    const step = verifyTotp(secret, String(code ?? '').trim());
    if (step === null) return false;
    const r = await this.db.query(
      `UPDATE bauta.admin_members SET totp_last_step = $2
        WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id`,
      [memberId, step],
    );
    return Boolean(r.rowCount);
  }

  /** The TOTP step of sign-in: turns a pending session into a full (aal2) one. */
  async verifyMfa(
    actor: AdminActor,
    code: unknown,
    token: string,
    req: FastifyRequest,
  ): Promise<{ expires_at: string; recovery_code_used: boolean }> {
    const m = actor.member;
    if (!m?.sessionId || m.mfa !== 'pending')
      throw new ApiError(400, 'No sign-in is waiting for a code', 'no_mfa_pending');
    const s = await this.db.query(
      `UPDATE bauta.admin_sessions SET mfa_attempts = mfa_attempts + 1 WHERE id = $1 RETURNING mfa_attempts`,
      [m.sessionId],
    );
    if (s.rows[0].mfa_attempts > MAX_MFA_ATTEMPTS) {
      await this.endSession(m.sessionId, token);
      throw new ApiError(429, 'Too many wrong codes: sign in again', 'too_many_attempts');
    }
    const typed = String(code ?? '')
      .trim()
      .toLowerCase();
    const secret = await this.sealedSecret(m.id, 'totp_secret_enc');
    const recovery = RECOVERY_RE.test(typed);
    const ok = recovery
      ? await this.useRecoveryCode(m.id, typed)
      : !!secret && (await this.useCode(m.id, secret, code));
    if (!ok) {
      this.sentinel.recordLoginFailure(req.ip, `admin:${m.email}`, { method: req.method, path: req.url });
      throw new ApiError(400, 'That code is not valid', 'invalid_code');
    }
    const r = await this.db.query(
      `UPDATE bauta.admin_sessions SET mfa_pending = false, aal = 'aal2', expires_at = now() + interval '${Math.trunc(this.cfg.adminSessionHours)} hours'
        WHERE id = $1 RETURNING expires_at`,
      [m.sessionId],
    );
    await this.db.query(`UPDATE bauta.admin_members SET last_sign_in_at = now() WHERE id = $1`, [m.id]);
    this.access.forget(hashToken(token));
    return { expires_at: iso(r.rows[0].expires_at)!, recovery_code_used: recovery };
  }

  // ------------------------------------------------------------------ recovery codes (gap batch 7)

  private async useRecoveryCode(memberId: string, code: string) {
    const r = await this.db.query(
      `UPDATE bauta.admin_recovery_codes SET used_at = now()
        WHERE member_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id`,
      [memberId, hashToken(code)],
    );
    return Boolean(r.rowCount);
  }

  /** New recovery codes (the old ones stop working). Shown once: only their hashes are kept. */
  async createRecoveryCodes(actor: AdminActor): Promise<string[]> {
    const m = actor.member;
    if (!m || m.mfa !== 'ok') throw new ApiError(403, 'Only a signed-in member can do this', 'member_required');
    const has = await this.db.query(
      `SELECT totp_secret_enc IS NOT NULL AS mfa FROM bauta.admin_members WHERE id = $1`,
      [m.id],
    );
    if (!has.rows[0]?.mfa)
      throw new ApiError(409, 'Set up an authenticator app first: recovery codes stand in for it', 'mfa_not_enabled');
    const codes = Array.from({ length: RECOVERY_CODES }, () => {
      const b = randomBytes(10);
      const c = [...b].map((x) => RECOVERY_ALPHABET[x % RECOVERY_ALPHABET.length]).join('');
      return `${c.slice(0, 5)}-${c.slice(5)}`;
    });
    // One statement: the old codes go and the new ones arrive together.
    await this.db.query(
      `WITH gone AS (DELETE FROM bauta.admin_recovery_codes WHERE member_id = $1)
       INSERT INTO bauta.admin_recovery_codes (member_id, code_hash) SELECT $1, unnest($2::text[])`,
      [m.id, codes.map(hashToken)],
    );
    return codes;
  }

  async recoveryCodesLeft(memberId: string): Promise<{ total: number; left: number }> {
    const r = await this.db.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE used_at IS NULL)::int AS left
         FROM bauta.admin_recovery_codes WHERE member_id = $1`,
      [memberId],
    );
    return r.rows[0];
  }

  // ------------------------------------------------------------------ password reset (gap batch 7)

  /**
   * Email a password reset link. Says nothing about whether the address is a member; at most one
   * email per member every couple of minutes. MFA still applies after the reset.
   */
  async requestReset(emailIn: unknown, req: FastifyRequest): Promise<void> {
    if (!this.mailer)
      throw new ApiError(501, 'Email is not set up: ask an owner to reset your access', 'mail_not_configured');
    const email = String(emailIn ?? '')
      .trim()
      .toLowerCase();
    if (!EMAIL_RE.test(email)) throw new ApiError(400, 'A valid email is required', 'invalid_email');
    const key = `admin-reset:${req.ip}`;
    const wait = this.sentinel.loginLockedFor(req.ip, key);
    if (wait > 0) throw new ApiError(429, `Too many requests. Try again in ${wait}s.`, 'too_many_attempts');
    const token = `stp_rst_${randomBytes(32).toString('base64url')}`;
    const r = await this.db.query(
      `UPDATE bauta.admin_members SET reset_token_hash = $2, reset_expires_at = now() + make_interval(mins => $3::int)
        WHERE email = $1 AND status = 'active' AND password_hash IS NOT NULL
          AND (reset_expires_at IS NULL OR reset_expires_at < now() + make_interval(mins => $3::int - $4::int))
        RETURNING id`,
      [email, hashToken(token), RESET_MINUTES, RESET_RESEND_MINUTES],
    );
    if (!r.rowCount) return;
    const url = new URL('/studio/', this.cfg.auth.externalUrl);
    url.hash = `#/reset?token=${token}`;
    const link = url.toString();
    await this.mailer.send({
      to: email,
      subject: 'Reset your BautaBase Studio password',
      text: `Someone asked to reset the password for ${email} in BautaBase Studio.\n\nChoose a new password: ${link}\n\nThe link works once, for ${RESET_MINUTES} minutes. If it wasn't you, ignore this email: your password stays as it is.`,
      html: `<p>Someone asked to reset the password for <b>${email.replace(/[<>&"]/g, '')}</b> in BautaBase Studio.</p><p><a href="${link}">Choose a new password</a></p><p>The link works once, for ${RESET_MINUTES} minutes. If it wasn't you, ignore this email: your password stays as it is.</p>`,
    });
  }

  /** Set a new password with a reset link. Every session of the member ends. */
  async completeReset(tokenIn: unknown, password: unknown, req: FastifyRequest): Promise<Member> {
    const token = String(tokenIn ?? '');
    const bad = () => new ApiError(400, 'This reset link has expired or was already used', 'invalid_reset');
    if (!/^stp_rst_[A-Za-z0-9_-]{43}$/.test(token)) throw bad();
    const found = await this.db.query(
      `SELECT id, email FROM bauta.admin_members
        WHERE reset_token_hash = $1 AND reset_expires_at > now() AND status = 'active'`,
      [hashToken(token)],
    );
    if (!found.rowCount) {
      this.sentinel.recordLoginFailure(req.ip, `admin-reset:${req.ip}`, { method: req.method, path: req.url });
      throw bad();
    }
    const problem = passwordProblem(password, found.rows[0].email);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    const r = await this.db.query(
      `UPDATE bauta.admin_members SET password_hash = $2, reset_token_hash = NULL, reset_expires_at = NULL
        WHERE id = $1 AND reset_token_hash = $3 RETURNING ${MEMBER_COLUMNS}`,
      [found.rows[0].id, await hashPassword(String(password)), hashToken(token)],
    );
    if (!r.rowCount) throw bad();
    await this.revokeSessions(found.rows[0].id);
    return memberRow(r.rows[0]);
  }

  // ------------------------------------------------------------------ single sign-on (gap batch 7)

  /**
   * Sign in someone the company identity provider vouched for. An existing member (matched by
   * the provider's subject, else by verified email) signs in; anyone else from an allowed domain
   * joins with the default role, if one is set. A pending invitation is accepted.
   */
  async ssoSignIn(
    p: { subject: string; email: string; name: string | null },
    req: FastifyRequest,
  ): Promise<{ token: string; expires_at: string; mfa: 'ok' | 'pending' | 'setup'; member: Member; joined: boolean }> {
    const sso = this.cfg.adminSso;
    if (!sso) throw new ApiError(404, 'Single sign-on is not set up', 'sso_disabled');
    const email = p.email.toLowerCase();
    const domain = email.split('@')[1] ?? '';
    // `*`: every verified email the provider vouches for (for a BautaBase organisation as the provider).
    if (!sso.domains.includes('*') && !sso.domains.includes(domain))
      throw new ApiError(403, `${domain} is not a domain allowed to sign in here`, 'sso_domain_not_allowed');
    let joined = false;
    let r = await this.db.query(
      `SELECT id, role, status, sso_subject, (totp_secret_enc IS NOT NULL) AS has_mfa FROM bauta.admin_members
        WHERE sso_subject = $1 OR (email = $2 AND sso_subject IS NULL) ORDER BY (sso_subject = $1) DESC NULLS LAST LIMIT 1`,
      [p.subject, email],
    );
    let m = r.rows[0];
    if (m?.status === 'disabled') throw new ApiError(403, 'This member is disabled', 'member_disabled');
    if (!m) {
      if (!sso.defaultRole)
        throw new ApiError(403, 'You are not a member of this project: ask an owner for an invitation', 'not_a_member');
      r = await this.db.query(
        `INSERT INTO bauta.admin_members (email, name, role, status, invited_by, sso_subject)
         VALUES ($1, $2, $3, 'active', 'sso', $4) ON CONFLICT (email) DO NOTHING
         RETURNING id, role, status, sso_subject, false AS has_mfa`,
        [email, p.name, sso.defaultRole, p.subject],
      );
      if (!r.rowCount) throw new ApiError(409, 'This email belongs to another member', 'member_exists');
      m = r.rows[0];
      joined = true;
    } else {
      await this.db.query(
        `UPDATE bauta.admin_members SET sso_subject = $2, status = 'active', name = coalesce(name, $3),
                invite_token_hash = NULL, invite_expires_at = NULL
          WHERE id = $1`,
        [m.id, p.subject, p.name],
      );
      if (m.status === 'invited') joined = true;
    }
    const token = SESSION_PREFIX + randomBytes(32).toString('base64url');
    const pending = Boolean(m.has_mfa);
    const s = await this.db.query(
      `INSERT INTO bauta.admin_sessions (member_id, token_hash, mfa_pending, ip, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + ${pending ? `interval '${MFA_PENDING_MINUTES} minutes'` : `interval '${Math.trunc(this.cfg.adminSessionHours)} hours'`})
       RETURNING expires_at`,
      [m.id, hashToken(token), pending, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300)],
    );
    if (!pending) await this.db.query(`UPDATE bauta.admin_members SET last_sign_in_at = now() WHERE id = $1`, [m.id]);
    const mfa = pending ? 'pending' : this.access.mfaRequired(m.role) ? 'setup' : 'ok';
    return { token, expires_at: iso(s.rows[0].expires_at)!, mfa, member: await this.get(m.id), joined };
  }

  /** Start setting up TOTP: a new secret, confirmed by confirmMfa. */
  async startMfa(actor: AdminActor): Promise<{ secret: string; uri: string; qr_code: string }> {
    const m = actor.member;
    if (!m || m.mfa === 'pending') throw new ApiError(403, 'Only a signed-in member can set up MFA', 'member_required');
    const secret = randomBytes(20);
    await this.db.query(`UPDATE bauta.admin_members SET totp_pending_enc = $2 WHERE id = $1`, [
      m.id,
      this.box.seal(secret),
    ]);
    const b32 = base32Encode(secret);
    const uri =
      `otpauth://totp/${encodeURIComponent(ISSUER)}:${encodeURIComponent(m.email)}?` +
      new URLSearchParams({ secret: b32, issuer: ISSUER, algorithm: 'SHA1', digits: '6', period: '30' });
    return { secret: b32, uri, qr_code: qrDataUrl(uri) };
  }

  async confirmMfa(actor: AdminActor, code: unknown, token: string | undefined) {
    const m = actor.member;
    if (!m || m.mfa === 'pending') throw new ApiError(403, 'Only a signed-in member can set up MFA', 'member_required');
    const secret = await this.sealedSecret(m.id, 'totp_pending_enc');
    if (!secret) throw new ApiError(400, 'Start the MFA setup first', 'no_mfa_setup');
    if (!(await this.useCode(m.id, secret, code))) throw new ApiError(400, 'That code is not valid', 'invalid_code');
    await this.db.query(
      `UPDATE bauta.admin_members SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL WHERE id = $1`,
      [m.id],
    );
    if (m.sessionId) await this.db.query(`UPDATE bauta.admin_sessions SET aal = 'aal2' WHERE id = $1`, [m.sessionId]);
    if (token) this.access.forget(hashToken(token));
  }

  async changePassword(actor: AdminActor, current: unknown, next: unknown) {
    const m = actor.member;
    if (!m || m.mfa !== 'ok')
      throw new ApiError(403, 'Only a signed-in member can change their password', 'member_required');
    const r = await this.db.query(`SELECT password_hash FROM bauta.admin_members WHERE id = $1`, [m.id]);
    if (!r.rows[0]?.password_hash)
      throw new ApiError(409, 'You sign in through single sign-on: your password is managed there', 'sso_member');
    if (!(await verifyPassword(String(current ?? ''), r.rows[0].password_hash)))
      throw new ApiError(400, 'The current password is wrong', 'invalid_credentials');
    const problem = passwordProblem(next, m.email);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    await this.db.query(`UPDATE bauta.admin_members SET password_hash = $2 WHERE id = $1`, [
      m.id,
      await hashPassword(String(next)),
    ]);
    // Every other session ends: a changed password usually means a worry about the old one.
    await this.revokeSessions(m.id, m.sessionId);
  }

  // ------------------------------------------------------------------ own profile (batch 9 theme 6)

  /** Change one's display name (empty clears it). */
  async rename(actor: AdminActor, nameIn: unknown): Promise<Member> {
    const m = signedInMember(actor);
    const name = String(nameIn ?? '').trim();
    if (name.length > 100) throw new ApiError(400, 'The name is too long (100 characters at most)', 'invalid_name');
    const r = await this.db.query(
      `UPDATE bauta.admin_members SET name = NULLIF($2, '') WHERE id = $1 RETURNING ${MEMBER_COLUMNS}`,
      [m.id, name],
    );
    // Signed-in credentials carry the name: let them pick up the new one.
    this.access.forgetAll();
    return memberRow(r.rows[0]);
  }

  /** What the member chose for themselves in Studio (keyboard shortcuts). */
  async preferences(actor: AdminActor): Promise<MemberPreferences> {
    const m = actor.member;
    if (!m) return { shortcuts: {} };
    const r = await this.db.query(`SELECT preferences FROM bauta.admin_members WHERE id = $1`, [m.id]);
    return cleanPreferences(r.rows[0]?.preferences);
  }

  /**
   * Change the member's preferences: shortcuts turned off (false) or bound to other keys (the
   * whole set, replaced), and the theme (null forgets it). A field left out keeps its value, except
   * that a body without either clears the shortcuts, as before the theme was stored.
   */
  async setPreferences(actor: AdminActor, input: unknown): Promise<MemberPreferences> {
    const m = signedInMember(actor);
    const raw = (input ?? {}) as { shortcuts?: unknown; theme?: unknown };
    if (typeof raw !== 'object' || Array.isArray(raw))
      throw new ApiError(400, 'Preferences must be an object', 'invalid_preferences');
    if (raw.theme !== undefined && raw.theme !== null && !(typeof raw.theme === 'string' && THEMES.includes(raw.theme)))
      throw new ApiError(400, 'theme must be light, dark or system (or null)', 'invalid_preferences');
    const before = await this.preferences(actor);
    const theme = raw.theme === undefined ? before.theme : (raw.theme ?? undefined);
    const s = raw.shortcuts ?? (raw.theme !== undefined ? before.shortcuts : {});
    if (typeof s !== 'object' || s === null || Array.isArray(s))
      throw new ApiError(400, 'shortcuts must be an object of shortcut ids', 'invalid_preferences');
    const entries = Object.entries(s as Record<string, unknown>);
    if (entries.length > 50) throw new ApiError(400, 'Too many shortcuts', 'invalid_preferences');
    for (const [id, v] of entries) {
      if (!SHORTCUT_ID.test(id))
        throw new ApiError(400, `Unknown shortcut id “${id.slice(0, 40)}”`, 'invalid_preferences');
      if (v !== false && !(typeof v === 'string' && SHORTCUT_COMBO.test(v)))
        throw new ApiError(400, `${id}: use false to turn it off, or keys such as mod+shift+k`, 'invalid_preferences');
    }
    const prefs = cleanPreferences({ shortcuts: s, theme });
    await this.db.query(`UPDATE bauta.admin_members SET preferences = $2 WHERE id = $1`, [m.id, JSON.stringify(prefs)]);
    return prefs;
  }

  /**
   * Start changing one's email address: the current password proves it is the member, and a link
   * sent to the new address proves they own it. The old address is told. Members who sign in
   * through single sign-on take their address from the identity provider.
   */
  async requestEmailChange(actor: AdminActor, emailIn: unknown, password: unknown): Promise<{ pending_email: string }> {
    const m = signedInMember(actor);
    if (!this.mailer)
      throw new ApiError(501, 'Email is not set up: ask an owner to change your address', 'mail_not_configured');
    const email = String(emailIn ?? '')
      .trim()
      .toLowerCase();
    if (!EMAIL_RE.test(email)) throw new ApiError(400, 'A valid email is required', 'invalid_email');
    if (email === m.email) throw new ApiError(400, 'That is already your address', 'same_email');
    const r = await this.db.query(`SELECT password_hash FROM bauta.admin_members WHERE id = $1`, [m.id]);
    if (!r.rows[0]?.password_hash)
      throw new ApiError(409, 'You sign in through single sign-on: your address comes from there', 'sso_member');
    if (!(await verifyPassword(String(password ?? ''), r.rows[0].password_hash)))
      throw new ApiError(400, 'The password is wrong', 'invalid_credentials');
    const taken = await this.db.query(`SELECT 1 FROM bauta.admin_members WHERE email = $1`, [email]);
    if (taken.rowCount) throw new ApiError(409, 'Another member already uses that address', 'email_taken');
    const token = `stp_eml_${randomBytes(32).toString('base64url')}`;
    await this.db.query(
      `UPDATE bauta.admin_members SET pending_email = $2, email_change_token_hash = $3,
              email_change_expires_at = now() + make_interval(mins => $4::int)
        WHERE id = $1`,
      [m.id, email, hashToken(token), RESET_MINUTES],
    );
    const url = new URL('/studio/', this.cfg.auth.externalUrl);
    url.hash = `#/email-change?token=${token}`;
    const link = url.toString();
    const safe = (v: string) => v.replace(/[<>&"]/g, '');
    await this.mailer.send({
      to: email,
      subject: 'Confirm your new BautaBase Studio email address',
      text: `${m.email} asked to use this address to sign in to BautaBase Studio.\n\nConfirm it: ${link}\n\nThe link works once, for ${RESET_MINUTES} minutes.`,
      html: `<p><b>${safe(m.email)}</b> asked to use this address to sign in to BautaBase Studio.</p><p><a href="${link}">Confirm the new address</a></p><p>The link works once, for ${RESET_MINUTES} minutes.</p>`,
    });
    await this.mailer
      .send({
        to: m.email,
        subject: 'Your BautaBase Studio email address is changing',
        text: `Someone signed in as you asked to change your BautaBase Studio address to ${email}. It changes once the new address is confirmed. If it wasn't you, change your password and tell an owner.`,
        html: `<p>Someone signed in as you asked to change your BautaBase Studio address to <b>${safe(email)}</b>. It changes once the new address is confirmed.</p><p>If it wasn't you, change your password and tell an owner.</p>`,
      })
      .catch(() => {});
    return { pending_email: email };
  }

  /** Finish an email change with the link from the new address. */
  async confirmEmailChange(tokenIn: unknown, req: FastifyRequest): Promise<{ member: Member; previous: string }> {
    const token = String(tokenIn ?? '');
    const bad = () =>
      new ApiError(400, 'This confirmation link has expired or was already used', 'invalid_email_change');
    const wait = this.sentinel.loginLockedFor(req.ip, `admin-reset:${req.ip}`);
    if (wait > 0) throw new ApiError(429, `Too many attempts. Try again in ${wait}s.`, 'too_many_attempts');
    if (!/^stp_eml_[A-Za-z0-9_-]{43}$/.test(token)) throw bad();
    const found = await this.db.query(
      `SELECT id, email, pending_email FROM bauta.admin_members
        WHERE email_change_token_hash = $1 AND email_change_expires_at > now() AND status = 'active'`,
      [hashToken(token)],
    );
    if (!found.rowCount) {
      this.sentinel.recordLoginFailure(req.ip, `admin-reset:${req.ip}`, { method: req.method, path: req.url });
      throw bad();
    }
    const { id, email: previous, pending_email } = found.rows[0];
    try {
      const r = await this.db.query(
        `UPDATE bauta.admin_members SET email = pending_email, pending_email = NULL,
                email_change_token_hash = NULL, email_change_expires_at = NULL
          WHERE id = $1 AND email_change_token_hash = $2 RETURNING ${MEMBER_COLUMNS}`,
        [id, hashToken(token)],
      );
      if (!r.rowCount) throw bad();
      // Sessions carry the old address in their audit label: sign in again with the new one.
      await this.revokeSessions(id);
      return { member: memberRow(r.rows[0]), previous: previous as string };
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new ApiError(409, `Another member already uses ${pending_email}`, 'email_taken');
      throw e;
    }
  }

  async sessions(memberId: string) {
    const r = await this.db.query(
      `SELECT id, host(ip) AS ip, user_agent, aal, created_at, last_seen_at, expires_at FROM bauta.admin_sessions
        WHERE member_id = $1 AND revoked_at IS NULL AND expires_at > now()
          AND last_seen_at > now() - interval '${sessionIdle(this.cfg)}' AND NOT mfa_pending
        ORDER BY last_seen_at DESC`,
      [memberId],
    );
    return r.rows.map((s) => ({
      ...s,
      created_at: iso(s.created_at),
      last_seen_at: iso(s.last_seen_at),
      expires_at: iso(s.expires_at),
    }));
  }

  /** End sessions of a member (all, or all but one), and forget them in this server's cache. */
  async revokeSessions(memberId: string, except?: string, only?: string) {
    const r = await this.db.query(
      `UPDATE bauta.admin_sessions SET revoked_at = now()
        WHERE member_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2) AND ($3::uuid IS NULL OR id = $3)
        RETURNING token_hash`,
      [memberId, except ?? null, only ?? null],
    );
    for (const s of r.rows) this.access.forget(s.token_hash);
    return r.rowCount ?? 0;
  }

  /** After a change from outside Studio (SCIM): end the member's sessions, forget cached access. */
  async externalChange(memberId: string) {
    await this.revokeSessions(memberId);
    this.access.forgetAll();
  }

  async endSession(sessionId: string, token: string) {
    await this.db.query(`UPDATE bauta.admin_sessions SET revoked_at = now() WHERE id = $1`, [sessionId]);
    this.access.forget(hashToken(token));
  }

  private async activeOwners(): Promise<number> {
    const r = await this.db.query(
      `SELECT count(*)::int AS n FROM bauta.admin_members WHERE role = 'owner' AND status = 'active'`,
    );
    return r.rows[0].n;
  }

  /** Change a member's role or status. Owners stay in charge: the last active owner can't be removed. */
  async update(id: string, patch: { role?: unknown; status?: unknown }, by: AdminActor): Promise<Member> {
    const target = await this.get(id);
    if (by.member?.id === id) throw new ApiError(403, 'You cannot change your own role or status', 'self_change');
    const role = patch.role === undefined ? undefined : this.checkRole(patch.role);
    let status: 'active' | 'disabled' | undefined;
    if (patch.status !== undefined) {
      if (patch.status !== 'active' && patch.status !== 'disabled')
        throw new ApiError(400, 'status must be active or disabled', 'invalid_status');
      if (target.status === 'invited')
        throw new ApiError(409, 'This member has not accepted the invitation yet', 'member_invited');
      status = patch.status;
    }
    this.guardOwner(by, target.role, role);
    const losesOwner =
      target.role === 'owner' && target.status === 'active' && ((role && role !== 'owner') || status === 'disabled');
    if (losesOwner && (await this.activeOwners()) <= 1)
      throw new ApiError(409, 'The last active owner cannot be demoted or disabled', 'last_owner');
    const r = await this.db.query(
      `UPDATE bauta.admin_members SET role = coalesce($2, role), status = coalesce($3, status)
        WHERE id = $1 RETURNING ${MEMBER_COLUMNS}`,
      [id, role ?? null, status ?? null],
    );
    if (status === 'disabled' || role) await this.revokeSessions(id);
    this.access.forgetAll();
    return memberRow(r.rows[0]);
  }

  async remove(id: string, by: AdminActor): Promise<Member> {
    const target = await this.get(id);
    if (by.member?.id === id) throw new ApiError(403, 'You cannot remove yourself', 'self_change');
    this.guardOwner(by, target.role);
    if (target.role === 'owner' && target.status === 'active' && (await this.activeOwners()) <= 1)
      throw new ApiError(409, 'The last active owner cannot be removed', 'last_owner');
    await this.revokeSessions(id);
    await this.db.query(`DELETE FROM bauta.admin_members WHERE id = $1`, [id]);
    this.access.forgetAll();
    return target;
  }

  /** Remove a member's MFA (lost phone): they set it up again at their next sign-in where required. */
  async resetMfa(id: string, by: AdminActor): Promise<Member> {
    const target = await this.get(id);
    this.guardOwner(by, target.role);
    await this.db.query(
      `UPDATE bauta.admin_members SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_last_step = NULL WHERE id = $1`,
      [id],
    );
    await this.db.query(`DELETE FROM bauta.admin_recovery_codes WHERE member_id = $1`, [id]);
    await this.revokeSessions(id);
    this.access.forgetAll();
    return this.get(id);
  }
}
