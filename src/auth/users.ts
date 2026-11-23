import { createHash } from 'node:crypto';
import { ApiError } from '../rest/query.js';

export interface UserRow {
  id: string;
  email: string | null;
  phone: string | null;
  phone_confirmed_at: Date | null;
  password_hash: string | null;
  role: string;
  user_metadata: Record<string, unknown>;
  app_metadata: Record<string, unknown>;
  banned_until: Date | null;
  last_sign_in_at: Date | null;
  email_confirmed_at: Date | null;
  invited_at: Date | null;
  is_anonymous: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface DbLike {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,63}$/i;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** The user as returned by the API: never includes the password hash. */
export function publicUser(u: UserRow, extra: Record<string, unknown> = {}) {
  const { password_hash: _omit, ...rest } = u;
  return { ...rest, ...extra };
}

export function normEmail(e: unknown): string {
  if (typeof e !== 'string' || e.length > 254 || !EMAIL_RE.test(e.trim())) {
    throw new ApiError(400, 'A valid email is required', 'invalid_email');
  }
  return e.trim().toLowerCase();
}

export function metadata(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new ApiError(400, 'data must be an object');
  if (JSON.stringify(v).length > 16_000) throw new ApiError(400, 'data is too large');
  return v as Record<string, unknown>;
}

export function isBanned(u: UserRow) {
  return u.banned_until !== null && u.banned_until > new Date();
}

export async function findUserById(db: DbLike, id: string): Promise<UserRow | undefined> {
  return (await db.query(`SELECT * FROM auth.users WHERE id = $1`, [id])).rows[0];
}

export async function findUserByPhone(db: DbLike, phone: string): Promise<UserRow | undefined> {
  return (await db.query(`SELECT * FROM auth.users WHERE phone = $1`, [phone])).rows[0];
}

export async function findUserByEmail(db: DbLike, email: string): Promise<UserRow | undefined> {
  return (await db.query(`SELECT * FROM auth.users WHERE email = $1`, [email])).rows[0];
}
