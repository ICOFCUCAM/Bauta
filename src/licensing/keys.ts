/**
 * Public keys this server trusts for licences, by key id: the raw Ed25519 public key, base64url.
 *
 * Wankong LLC, the licensor, generates its signing key with `npx tsx scripts/licence-issuer.ts
 * keygen` (docs/commercial/LICENCE-ISSUING.md) and adds the printed public key here. The private
 * key never enters this repository. Until a key is listed, no licence verifies and every
 * installation reports "unlicensed", which never stops it from running.
 */
export const LICENSOR_KEYS: Readonly<Record<string, string>> = Object.freeze({
  // Wankong LLC, first signing key (December 2026).
  'wankong-2026-12': 'gHpztdtBdiu2qS09u4sFsDT-1P1TvZhN336TLjZ39gQ',
});

const extra: Record<string, string> = {};

/** For tests only: trust an additional key. Not reachable from configuration or the API. */
export function trustKeyForTests(kid: string, publicKey: string): void {
  extra[kid] = publicKey;
}

export function trustedKeys(): Record<string, string> {
  return { ...extra, ...LICENSOR_KEYS };
}
