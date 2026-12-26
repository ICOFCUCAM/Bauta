/**
 * BautaBase was called Stopalava until November 2026. Installations made under the old name keep
 * working without changes:
 *
 *  - settings named STOPALAVA_* are read as BAUTA_* (a warning names each one to rename);
 *  - the database's `stopalava` schema, triggers and functions are renamed on the first start
 *    (src/db/migrate.ts), and migrations applied under the old name are recognised;
 *  - tokens and signed URLs issued under the old name stay valid until they expire (src/auth/jwt.ts).
 *
 * Some internal constants keep the old name on purpose: keys derived from the JWT secret
 * (src/auth/keys.ts, src/auth/mfa.ts, the vault key in src/config.ts). Changing them would make
 * data encrypted before the rename unreadable.
 */

export const LEGACY = 'stopalava';
const LEGACY_ENV = 'STOPALAVA_';

/** Copy STOPALAVA_* settings to BAUTA_* where the new name isn't set; returns the old names used. */
export function adoptLegacyEnv(env: Record<string, string | undefined>): string[] {
  const used: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!k.includes(LEGACY_ENV) || v === undefined) continue;
    const renamed = k.replace(LEGACY_ENV, 'BAUTA_');
    if (env[renamed] === undefined || env[renamed] === '') env[renamed] = v;
    used.push(k);
  }
  return used;
}

/** The text as it was written before the rename (to recognise migrations applied under it). */
export const legacyText = (s: string) =>
  s.replace(/BAUTA/g, 'STOPALAVA').replace(/Bauta/g, 'Stopalava').replace(/bauta/g, 'stopalava');
