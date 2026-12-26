import { createHash, verify } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { publicKeyFromRaw } from '../licensing/format.js';
import { releaseKeys } from './release-keys.js';

/**
 * Signed releases (BEFORE-STRIPE L6). Every release publishes two files next to its notes:
 *
 *   release.json      the manifest: version, release sequence, image and its digest
 *   release.json.sig  base64url Ed25519 signature over `bauta-release-v1\n` + the exact bytes
 *
 * `bauta upgrade` verifies the signature against the keys pinned in this binary
 * (release-keys.ts), refuses a lower release sequence than the highest it has accepted, pulls the
 * image by the signed digest and checks that the pulled image is that digest. The GitHub build
 * provenance attestations the release workflow also produces stay as extra provenance: verifying
 * them needs Sigstore tooling, which BautaBase does not ship. scripts/sign-release.mjs writes the files.
 */

export const RELEASE_DOMAIN = 'bauta-release-v1\n';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export interface ReleaseManifest {
  v: 1;
  /** The release key that signed this manifest. */
  kid: string;
  product: 'bauta';
  /** The image tag, e.g. 1.4.2. */
  version: string;
  /** Monotonic release number (from the version: major·10⁶ + minor·10³ + patch); anti-rollback. */
  sequence: number;
  released_at: string;
  /** The image repository, e.g. ghcr.io/icofcucam/bauta. */
  image: string;
  /** The image's (multi-platform index) digest: what `image@digest` pulls. */
  digest: string;
}

export interface VerifiedRelease extends ReleaseManifest {
  /** SHA256:<base64> of the raw public key that verified the signature. */
  fingerprint: string;
  /** image@digest: the only reference an upgrade runs. */
  reference: string;
}

export class ReleaseError extends Error {
  constructor(
    public code:
      | 'unsigned'
      | 'malformed'
      | 'untrusted_key'
      | 'bad_signature'
      | 'wrong_release'
      | 'downgrade'
      | 'digest_mismatch'
      | 'unsigned_refused',
    message: string,
  ) {
    super(message);
  }
}

/** The release sequence of an X.Y.Z version; null for anything else (development builds). */
export function sequenceOf(version: string): number | null {
  const m = SEMVER.exec(version);
  if (!m) return null;
  const [maj, min, pat] = m.slice(1).map(Number);
  if (min > 999 || pat > 999) return null;
  return maj * 1_000_000 + min * 1_000 + pat;
}

export function fingerprintOf(rawPublicKey: string): string {
  return `SHA256:${createHash('sha256').update(Buffer.from(rawPublicKey, 'base64url')).digest('base64').replace(/=+$/, '')}`;
}

/**
 * Verify a manifest's bytes and signature. `expect` pins what the caller asked for: a valid
 * signature over another version or image is not this release.
 */
export function verifyRelease(
  manifestBytes: Buffer | string,
  signature: string,
  expect: { version?: string; image: string },
  trusted: Record<string, string> = releaseKeys(),
): VerifiedRelease {
  const bytes = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes);
  let m: ReleaseManifest;
  try {
    m = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ReleaseError('malformed', 'The release manifest is not valid JSON');
  }
  const raw = typeof m?.kid === 'string' ? trusted[m.kid] : undefined;
  if (!raw)
    throw new ReleaseError(
      'untrusted_key',
      `The release manifest was not signed by a release key this bauta trusts (key id ${JSON.stringify(m?.kid ?? null)})`,
    );
  const sig = signature.trim();
  if (!/^[A-Za-z0-9_-]{40,200}$/.test(sig)) throw new ReleaseError('bad_signature', 'The release signature is damaged');
  if (
    !verify(
      null,
      Buffer.concat([Buffer.from(RELEASE_DOMAIN), bytes]),
      publicKeyFromRaw(raw),
      Buffer.from(sig, 'base64url'),
    )
  )
    throw new ReleaseError('bad_signature', 'The release signature is not valid: the manifest was altered or damaged');
  const bad = (what: string): never => {
    throw new ReleaseError('malformed', `Invalid release manifest: ${what}`);
  };
  if (m.v !== 1) bad('unsupported version');
  if (m.product !== 'bauta') bad('not a BautaBase release');
  if (typeof m.version !== 'string' || !m.version) bad('version');
  if (!Number.isSafeInteger(m.sequence) || m.sequence < 1) bad('sequence');
  const derived = sequenceOf(m.version);
  if (derived !== null && derived !== m.sequence) bad(`sequence ${m.sequence} does not match version ${m.version}`);
  if (typeof m.released_at !== 'string' || Number.isNaN(Date.parse(m.released_at))) bad('released_at');
  if (typeof m.image !== 'string' || !/^[a-z0-9][a-z0-9._/-]*$/.test(m.image)) bad('image');
  if (typeof m.digest !== 'string' || !DIGEST.test(m.digest)) bad('digest (sha256:<64 hex>)');
  if (expect.version !== undefined && m.version !== expect.version)
    throw new ReleaseError('wrong_release', `The signed manifest is for ${m.version}, not ${expect.version}`);
  if (m.image !== expect.image)
    throw new ReleaseError('wrong_release', `The signed manifest is for the image ${m.image}, not ${expect.image}`);
  return { ...m, fingerprint: fingerprintOf(raw), reference: `${m.image}@${m.digest}` };
}

/** Where release files are published: `<base>/v<version>/release.json(.sig)`. */
export const DEFAULT_RELEASES_URL = 'https://github.com/icofcucam/bauta/releases/download';

/**
 * Read release.json and its .sig from a URL or a file. A GET with no body, cookies or identifying
 * headers: fetching a release sends nothing about the installation, its licence or its data.
 */
export async function fetchRelease(
  location: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ manifest: Buffer; signature: string } | null> {
  const read = async (where: string): Promise<Buffer | null> => {
    if (/^https:\/\//.test(where) || /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(where)) {
      const r = await fetchImpl(where, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(20_000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`GET ${where}: ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    }
    if (/^[a-z]+:\/\//i.test(where))
      throw new Error(`Release files are read over https:// or from a file, not ${where}`);
    try {
      return await readFile(where);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  };
  const manifest = await read(location);
  if (!manifest) return null;
  const sig = await read(`${location}.sig`);
  if (!sig) return { manifest, signature: '' };
  return { manifest, signature: sig.toString('utf8') };
}

/** The highest release a deployment has accepted (anti-rollback), kept next to .upgrade.json. */
export interface ReleaseState {
  highest_sequence: number;
  version: string;
  digest: string;
  kid: string;
  fingerprint: string;
  accepted_at: string;
}

export async function readReleaseState(file: string): Promise<ReleaseState | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as ReleaseState;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`${file} is damaged: ${(e as Error).message}`);
  }
}

export async function writeReleaseState(file: string, r: VerifiedRelease, now = new Date()): Promise<void> {
  const prev = await readReleaseState(file).catch(() => null);
  if (prev && prev.highest_sequence > r.sequence) return; // an allowed downgrade never lowers the mark
  const state: ReleaseState = {
    highest_sequence: r.sequence,
    version: r.version,
    digest: r.digest,
    kid: r.kid,
    fingerprint: r.fingerprint,
    accepted_at: now.toISOString(),
  };
  await writeFile(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
  await rename(`${file}.tmp`, file);
}

/** Anti-rollback: refuse a lower sequence, or a different image under the highest sequence. */
export function checkSequence(r: VerifiedRelease, state: ReleaseState | null, allowDowngrade = false): void {
  if (!state) return;
  if (r.sequence < state.highest_sequence && !allowDowngrade)
    throw new ReleaseError(
      'downgrade',
      `${r.version} (release ${r.sequence}) is older than ${state.version} (release ${state.highest_sequence}), which this deployment already accepted. Pass --allow-downgrade to install it anyway (to undo the last upgrade, use --rollback).`,
    );
  if (r.sequence === state.highest_sequence && r.digest !== state.digest && !allowDowngrade)
    throw new ReleaseError(
      'downgrade',
      `Release ${r.sequence} (${r.version}) is signed with another image digest than the one this deployment accepted (${state.digest}): refusing it (--allow-downgrade accepts it).`,
    );
}
