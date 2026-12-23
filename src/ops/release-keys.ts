/**
 * Public keys `bauta upgrade` trusts for signed releases, by key id: the raw Ed25519 public key,
 * base64url (BEFORE-STRIPE L6, docs/releasing.md "Signed releases").
 *
 * Wankong LLC generates the release signing key with `node scripts/sign-release.mjs keygen`,
 * stores the private key as the release workflow's RELEASE_SIGNING_KEY secret, and adds the printed
 * public key here. The private key never enters this repository. Until a key is listed, no release
 * verifies, so a production deployment refuses every upgrade (development deployments can use
 * --allow-unsigned).
 */
export const RELEASE_KEYS: Readonly<Record<string, string>> = Object.freeze({
  // Wankong LLC release key, 2026. Fingerprint SHA256:XIV2saBRP5n8VabnrN9E02xqn1PfZ9oB2p2v70C8wD0
  'bauta-release-2026': 'Nnx1uKlqgFu9anSm_pnbnT0fzDQ1qartLeiw6FZow9M',
});

const extra: Record<string, string> = {};

/** For tests only: trust an additional key. Not reachable from configuration, flags or the API. */
export function trustReleaseKeyForTests(kid: string, publicKey: string): void {
  extra[kid] = publicKey;
}

export function releaseKeys(): Record<string, string> {
  return { ...extra, ...RELEASE_KEYS };
}
