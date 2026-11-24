import { randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { base32Encode, SecretBox, verifyTotp } from '../auth/mfa.js';
import { DUMMY_HASH, hashPassword, passwordProblem, verifyPassword } from '../auth/password.js';
import type { Sentinel } from '../sentinel/index.js';
import { ApiError } from '../rest/query.js';
import {
  hashToken,
  ROLES,
  SESSION_IDLE,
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
const SESSION_HOURS = 12;
const MFA_PENDING_MINUTES = 5;
const MAX_MFA_ATTEMPTS = 5;
const ISSUER = 'Stopalava Studio';

const MEMBER_COLUMNS = `id, email, name, role, status, (totp_secret_enc IS NOT NULL) AS mfa, invited_by, created_at,
                        last_sign_in_at, invite_expires_at`;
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

const isOwnerish = (a: AdminActor) => a.kind === 'service_key' || a.member?.role === 'owner';

export class MemberService {
  private box: SecretBox;

  constructor(
    private db: Database,
    private cfg: Config,
    private access: AccessService,
    private sentinel: Sentinel,
  ) {
    this.box = new SecretBox(cfg.jwtSecret, 'admin-member-totp');
  }

  async list(): Promise<Member[]> {
    const r = await this.db.query(`SELECT ${MEMBER_COLUMNS} FROM stopalava.admin_members ORDER BY created_at`);
    return r.rows.map(memberRow);
  }

  async get(id: string): Promise<Member> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Member not found', 'member_not_found');
    const r = await this.db.query(`SELECT ${MEMBER_COLUMNS} FROM stopalava.admin_members WHERE id = $1`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'Member not found', 'member_not_found');
    return memberRow(r.rows[0]);
  }

  private checkRole(role: unknown): RoleName {
    if (typeof role !== 'string' || !Object.hasOwn(ROLES, role))
      throw new ApiError(400, `role must be one of ${Object.keys(ROLES).join(', ')}`, 'invalid_role');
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
      `SELECT role FROM stopalava.admin_members WHERE email = $1 AND status = 'invited'`,
      [email],
    );
    this.guardOwner(by, role, pending.rows[0]?.role);
    const token = `stp_inv_${randomBytes(32).toString('base64url')}`;
    const r = await this.db.query(
      `INSERT INTO stopalava.admin_members (email, role, invited_by, invite_token_hash, invite_expires_at)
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
      `SELECT id, email FROM stopalava.admin_members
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
      `UPDATE stopalava.admin_members SET status = 'active', name = nullif($2, ''), password_hash = $3,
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
      `SELECT id, role, password_hash, (totp_secret_enc IS NOT NULL) AS has_mfa FROM stopalava.admin_members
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
      `INSERT INTO stopalava.admin_sessions (member_id, token_hash, mfa_pending, ip, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + ${pending ? `interval '${MFA_PENDING_MINUTES} minutes'` : `interval '${SESSION_HOURS} hours'`})
       RETURNING expires_at`,
      [m.id, hashToken(token), pending, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300)],
    );
    if (!pending)
      await this.db.query(`UPDATE stopalava.admin_members SET last_sign_in_at = now() WHERE id = $1`, [m.id]);
    const mfa = pending ? 'pending' : this.access.mfaRequired(m.role) ? 'setup' : 'ok';
    return { token, expires_at: iso(s.rows[0].expires_at)!, mfa };
  }

  private async sealedSecret(memberId: string, column: 'totp_secret_enc' | 'totp_pending_enc'): Promise<Buffer | null> {
    const r = await this.db.query(`SELECT ${column} AS s FROM stopalava.admin_members WHERE id = $1`, [memberId]);
    return r.rows[0]?.s ? this.box.open(r.rows[0].s) : null;
  }

  /** Check a TOTP code once: a code (time step) can't be used twice. */
  private async useCode(memberId: string, secret: Buffer, code: unknown): Promise<boolean> {
    const step = verifyTotp(secret, String(code ?? '').trim());
    if (step === null) return false;
    const r = await this.db.query(
      `UPDATE stopalava.admin_members SET totp_last_step = $2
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
  ): Promise<{ expires_at: string }> {
    const m = actor.member;
    if (!m?.sessionId || m.mfa !== 'pending')
      throw new ApiError(400, 'No sign-in is waiting for a code', 'no_mfa_pending');
    const s = await this.db.query(
      `UPDATE stopalava.admin_sessions SET mfa_attempts = mfa_attempts + 1 WHERE id = $1 RETURNING mfa_attempts`,
      [m.sessionId],
    );
    if (s.rows[0].mfa_attempts > MAX_MFA_ATTEMPTS) {
      await this.endSession(m.sessionId, token);
      throw new ApiError(429, 'Too many wrong codes: sign in again', 'too_many_attempts');
    }
    const secret = await this.sealedSecret(m.id, 'totp_secret_enc');
    if (!secret || !(await this.useCode(m.id, secret, code))) {
      this.sentinel.recordLoginFailure(req.ip, `admin:${m.email}`, { method: req.method, path: req.url });
      throw new ApiError(400, 'That code is not valid', 'invalid_code');
    }
    const r = await this.db.query(
      `UPDATE stopalava.admin_sessions SET mfa_pending = false, aal = 'aal2', expires_at = now() + interval '${SESSION_HOURS} hours'
        WHERE id = $1 RETURNING expires_at`,
      [m.sessionId],
    );
    await this.db.query(`UPDATE stopalava.admin_members SET last_sign_in_at = now() WHERE id = $1`, [m.id]);
    this.access.forget(hashToken(token));
    return { expires_at: iso(r.rows[0].expires_at)! };
  }

  /** Start setting up TOTP: a new secret, confirmed by confirmMfa. */
  async startMfa(actor: AdminActor): Promise<{ secret: string; uri: string }> {
    const m = actor.member;
    if (!m || m.mfa === 'pending') throw new ApiError(403, 'Only a signed-in member can set up MFA', 'member_required');
    const secret = randomBytes(20);
    await this.db.query(`UPDATE stopalava.admin_members SET totp_pending_enc = $2 WHERE id = $1`, [
      m.id,
      this.box.seal(secret),
    ]);
    const b32 = base32Encode(secret);
    const uri =
      `otpauth://totp/${encodeURIComponent(ISSUER)}:${encodeURIComponent(m.email)}?` +
      new URLSearchParams({ secret: b32, issuer: ISSUER, algorithm: 'SHA1', digits: '6', period: '30' });
    return { secret: b32, uri };
  }

  async confirmMfa(actor: AdminActor, code: unknown, token: string | undefined) {
    const m = actor.member;
    if (!m || m.mfa === 'pending') throw new ApiError(403, 'Only a signed-in member can set up MFA', 'member_required');
    const secret = await this.sealedSecret(m.id, 'totp_pending_enc');
    if (!secret) throw new ApiError(400, 'Start the MFA setup first', 'no_mfa_setup');
    if (!(await this.useCode(m.id, secret, code))) throw new ApiError(400, 'That code is not valid', 'invalid_code');
    await this.db.query(
      `UPDATE stopalava.admin_members SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL WHERE id = $1`,
      [m.id],
    );
    if (m.sessionId)
      await this.db.query(`UPDATE stopalava.admin_sessions SET aal = 'aal2' WHERE id = $1`, [m.sessionId]);
    if (token) this.access.forget(hashToken(token));
  }

  async changePassword(actor: AdminActor, current: unknown, next: unknown) {
    const m = actor.member;
    if (!m || m.mfa !== 'ok')
      throw new ApiError(403, 'Only a signed-in member can change their password', 'member_required');
    const r = await this.db.query(`SELECT password_hash FROM stopalava.admin_members WHERE id = $1`, [m.id]);
    if (!(await verifyPassword(String(current ?? ''), r.rows[0].password_hash)))
      throw new ApiError(400, 'The current password is wrong', 'invalid_credentials');
    const problem = passwordProblem(next, m.email);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    await this.db.query(`UPDATE stopalava.admin_members SET password_hash = $2 WHERE id = $1`, [
      m.id,
      await hashPassword(String(next)),
    ]);
    // Every other session ends: a changed password usually means a worry about the old one.
    await this.revokeSessions(m.id, m.sessionId);
  }

  async sessions(memberId: string) {
    const r = await this.db.query(
      `SELECT id, host(ip) AS ip, user_agent, aal, created_at, last_seen_at, expires_at FROM stopalava.admin_sessions
        WHERE member_id = $1 AND revoked_at IS NULL AND expires_at > now()
          AND last_seen_at > now() - interval '${SESSION_IDLE}' AND NOT mfa_pending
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
      `UPDATE stopalava.admin_sessions SET revoked_at = now()
        WHERE member_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2) AND ($3::uuid IS NULL OR id = $3)
        RETURNING token_hash`,
      [memberId, except ?? null, only ?? null],
    );
    for (const s of r.rows) this.access.forget(s.token_hash);
    return r.rowCount ?? 0;
  }

  async endSession(sessionId: string, token: string) {
    await this.db.query(`UPDATE stopalava.admin_sessions SET revoked_at = now() WHERE id = $1`, [sessionId]);
    this.access.forget(hashToken(token));
  }

  private async activeOwners(): Promise<number> {
    const r = await this.db.query(
      `SELECT count(*)::int AS n FROM stopalava.admin_members WHERE role = 'owner' AND status = 'active'`,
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
      `UPDATE stopalava.admin_members SET role = coalesce($2, role), status = coalesce($3, status)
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
    await this.db.query(`DELETE FROM stopalava.admin_members WHERE id = $1`, [id]);
    this.access.forgetAll();
    return target;
  }

  /** Remove a member's MFA (lost phone): they set it up again at their next sign-in where required. */
  async resetMfa(id: string, by: AdminActor): Promise<Member> {
    const target = await this.get(id);
    this.guardOwner(by, target.role);
    await this.db.query(
      `UPDATE stopalava.admin_members SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_last_step = NULL WHERE id = $1`,
      [id],
    );
    await this.revokeSessions(id);
    this.access.forgetAll();
    return this.get(id);
  }
}
