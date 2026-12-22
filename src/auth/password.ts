import { createHash, scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PasswordPolicy } from '../config.js';
import { isBcryptHash, verifyBcrypt } from './bcrypt.js';

const N = 1 << 15,
  R = 8,
  P = 1,
  KEYLEN = 32;
const MAXMEM = 128 * N * R * 2;

function scryptAsync(pw: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pw, salt, KEYLEN, { N: n, r, p, maxmem: Math.max(MAXMEM, 128 * n * r * 2) }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  // Hashes imported from Supabase are bcrypt; they are replaced at the next sign-in (needsRehash).
  if (stored.startsWith('$2')) return verifyBcrypt(pw, stored);
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, hash] = parts;
  const key = await scryptAsync(pw, Buffer.from(salt, 'base64'), Number(n), Number(r), Number(p));
  const expected = Buffer.from(hash, 'base64');
  return expected.length === key.length && timingSafeEqual(expected, key);
}

/** Whether a stored hash should be replaced with a fresh scrypt hash once the password is known. */
export function needsRehash(stored: string | null | undefined): boolean {
  return Boolean(stored && isBcryptHash(stored));
}

/** A hash computed for unknown emails so response time doesn't reveal which accounts exist. */
export const DUMMY_HASH = hashPassword(randomBytes(16).toString('hex'));

const COMMON = new Set([
  'password',
  'password1',
  'password123',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty123',
  'qwertyuiop',
  '11111111',
  'iloveyou',
  'admin123',
  'welcome1',
  'letmein1',
  'abc12345',
  'football',
  'baseball',
  'sunshine',
  'princess',
  'passw0rd',
  'p@ssw0rd',
  'changeme',
  'trustno1',
  'superman',
  'starwars',
  '1q2w3e4r',
  'zaq12wsx',
]);

export function passwordProblem(pw: unknown, email: string, policy?: PasswordPolicy): string | null {
  if (typeof pw !== 'string') return 'Password is required';
  const min = policy?.minLength ?? 8;
  if (pw.length < min) return `Password must be at least ${min} characters`;
  if (pw.length > 256) return 'Password is too long';
  const lower = pw.toLowerCase();
  if (COMMON.has(lower)) return 'Password is too common';
  if (/^(.)\1+$/.test(pw)) return 'Password is too repetitive';
  const local = email.split('@')[0].toLowerCase();
  if (local.length >= 4 && lower.includes(local)) return 'Password must not contain your email name';
  const need = policy?.required ?? 'none';
  const has = {
    letter: /\p{L}/u.test(pw),
    lower: /\p{Ll}/u.test(pw),
    upper: /\p{Lu}/u.test(pw),
    digit: /\p{Nd}/u.test(pw),
    symbol: /[^\p{L}\p{Nd}]/u.test(pw),
  };
  if (need === 'letters_digits' && !(has.letter && has.digit)) return 'Password must contain letters and digits';
  if (need === 'lower_upper_digits' && !(has.lower && has.upper && has.digit))
    return 'Password must contain lowercase and uppercase letters and digits';
  if (need === 'lower_upper_digits_symbols' && !(has.lower && has.upper && has.digit && has.symbol))
    return 'Password must contain lowercase and uppercase letters, digits and symbols';
  return null;
}

/** Where the leaked-password check asks; tests point it at a local server. */
export const leakedPasswords = { url: 'https://api.pwnedpasswords.com/range/', timeoutMs: 3000 };

/**
 * Whether a password appears in known breaches, asked with k-anonymity: only the first five
 * characters of its SHA-1 leave this server, and the answer lists every suffix with that prefix.
 * Returns null when the service can't be reached, so an outage never blocks sign-ups.
 */
export async function isLeakedPassword(pw: string): Promise<boolean | null> {
  const sha = createHash('sha1').update(pw).digest('hex').toUpperCase();
  const prefix = sha.slice(0, 5);
  const suffix = sha.slice(5);
  try {
    const res = await fetch(leakedPasswords.url + prefix, {
      headers: { 'Add-Padding': 'true', 'User-Agent': 'bauta-auth' },
      signal: AbortSignal.timeout(leakedPasswords.timeoutMs),
    });
    if (!res.ok) return null;
    for (const line of (await res.text()).split('\n')) {
      const [hash, count] = line.trim().split(':');
      if (hash === suffix && Number(count) > 0) return true;
    }
    return false;
  } catch {
    return null;
  }
}

/** The password policy, plus the leaked-password check when it is on. */
export async function passwordCheck(pw: unknown, email: string, policy: PasswordPolicy): Promise<string | null> {
  const problem = passwordProblem(pw, email, policy);
  if (problem || !policy.leakedCheck) return problem;
  return (await isLeakedPassword(pw as string))
    ? 'This password has appeared in a data breach; choose a different one'
    : null;
}
