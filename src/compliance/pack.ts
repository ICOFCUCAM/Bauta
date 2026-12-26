import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import { readTar, tarStream, type TarEntry } from '../backup/tar.js';

/**
 * The evidence pack's archive and its integrity (docs/compliance.md#verifying-a-pack): a plain
 * .tar.gz with one top folder, a manifest.json listing every other file with its SHA-256, and
 * manifest.sig, an Ed25519 signature over the exact bytes of manifest.json. The public key is in
 * the pack (public-key.pem) with its fingerprint (SHA-256 of the key's DER). Verifying needs
 * nothing but this file: `bauta evidence verify`, or openssl and sha256sum by hand.
 */

export const MANIFEST = 'manifest.json';
export const SIGNATURE = 'manifest.sig';
export const PUBLIC_KEY = 'public-key.pem';
export const FINGERPRINT = 'public-key.fingerprint';
export const SUMS = 'SHA256SUMS';
export const MANIFEST_FORMAT = 'bauta-evidence-manifest';

export interface PackFile {
  name: string;
  data: Buffer;
}

export interface Manifest {
  format: typeof MANIFEST_FORMAT;
  version: 1;
  pack_id: string;
  created_at: string;
  algorithm: 'Ed25519';
  key_id: string;
  key_fingerprint: string;
  files: { name: string; bytes: number; sha256: string }[];
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Lowercase hex SHA-256 of a public key's SPKI DER (the same rule as the OPALAVA protocol). */
export const keyFingerprint = (k: KeyObject) => sha256(k.export({ format: 'der', type: 'spki' }));

export const json = (v: unknown) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`);

function verifyText(id: string, fp: string) {
  return `Bauta compliance evidence pack ${id}

Every file in this folder except ${MANIFEST} and ${SIGNATURE} is listed in ${MANIFEST} with its
SHA-256. ${SIGNATURE} is an Ed25519 signature over the exact bytes of ${MANIFEST}, made with the
key in ${PUBLIC_KEY}. The key's fingerprint (SHA-256 of its DER encoding) is:

  ${fp}

Compare it with the fingerprint Studio shows (Settings -> Compliance) or that you recorded
earlier: a pack signed with another key can be internally consistent and still not come from
your installation.

Verify with BautaBase (offline, nothing is sent anywhere):

  bauta evidence verify <this archive> --fingerprint ${fp.slice(0, 32)}

Or by hand, from inside this folder:

  openssl pkeyutl -verify -pubin -inkey ${PUBLIC_KEY} -rawin -in ${MANIFEST} -sigfile ${SIGNATURE}
  sha256sum -c ${SUMS}
  sha256sum ${SUMS}        # must equal the SHA-256 that ${MANIFEST} lists for ${SUMS}
`;
}

/**
 * Build the archive: the files, then SHA256SUMS, the public key, its fingerprint and VERIFY.txt,
 * then the signed manifest over all of them. Every entry lives under `<id>/`.
 */
export async function buildPack(
  id: string,
  files: PackFile[],
  key: { keyId: string; privateKey: KeyObject; createdAt?: Date },
): Promise<{ archive: Buffer; manifest: Manifest; manifestBytes: Buffer }> {
  const createdAt = key.createdAt ?? new Date();
  const pub = createPublicKey(key.privateKey);
  const fp = keyFingerprint(pub);
  const all = [...files];
  const sums = all.map((f) => `${sha256(f.data)}  ${f.name}`).join('\n');
  all.push({ name: SUMS, data: Buffer.from(`${sums}\n`) });
  all.push({ name: PUBLIC_KEY, data: Buffer.from(pub.export({ format: 'pem', type: 'spki' }) as string) });
  all.push({ name: FINGERPRINT, data: Buffer.from(`${fp}\n`) });
  all.push({ name: 'VERIFY.txt', data: Buffer.from(verifyText(id, fp)) });
  const names = new Set<string>();
  for (const f of all) {
    if (names.has(f.name) || f.name === MANIFEST || f.name === SIGNATURE) throw new Error(`duplicate file ${f.name}`);
    names.add(f.name);
  }
  const manifest: Manifest = {
    format: MANIFEST_FORMAT,
    version: 1,
    pack_id: id,
    created_at: createdAt.toISOString(),
    algorithm: 'Ed25519',
    key_id: key.keyId,
    key_fingerprint: fp,
    files: all.map((f) => ({ name: f.name, bytes: f.data.length, sha256: sha256(f.data) })),
  };
  const manifestBytes = json(manifest);
  const signature = sign(null, manifestBytes, key.privateKey);
  all.push({ name: MANIFEST, data: manifestBytes }, { name: SIGNATURE, data: signature });
  const entries = (async function* (): AsyncGenerator<TarEntry> {
    for (const f of all) yield { name: `${id}/${f.name}`, size: f.data.length, body: async () => f.data };
  })();
  const chunks: Buffer[] = [];
  for await (const c of tarStream(entries)) chunks.push(c as Buffer);
  return { archive: gzipSync(Buffer.concat(chunks)), manifest, manifestBytes };
}

export interface VerifyResult {
  ok: boolean;
  pack_id: string | null;
  key_id: string | null;
  key_fingerprint: string | null;
  /** Files whose hash matched the manifest. */
  files_checked: number;
  /** What failed, one sentence each; empty when ok. */
  problems: string[];
}

/** Read an archive into its files (name below the top folder → contents). */
export async function readPack(archive: Buffer): Promise<{ dir: string | null; files: Map<string, Buffer> }> {
  const files = new Map<string, Buffer>();
  let dir: string | null = null;
  const raw = gunzipSync(archive);
  await readTar(Readable.from([raw]), async (name, data) => {
    const i = name.indexOf('/');
    const top = i < 0 ? '' : name.slice(0, i);
    if (dir === null) dir = top;
    if (top !== dir || i < 0) throw new Error(`${name} is outside the pack's folder`);
    const rel = name.slice(i + 1);
    if (files.has(rel)) throw new Error(`${rel} appears twice`);
    files.set(rel, data);
  });
  return { dir, files };
}

/**
 * Check a pack offline: the signature over the manifest, the key's fingerprint (and the one the
 * caller expects, if given: at least its first 32 hex characters), and every file's hash. Any
 * extra, missing or changed file fails.
 */
export async function verifyPack(archive: Buffer, opts: { fingerprint?: string } = {}): Promise<VerifyResult> {
  const r: VerifyResult = {
    ok: false,
    pack_id: null,
    key_id: null,
    key_fingerprint: null,
    files_checked: 0,
    problems: [],
  };
  let files: Map<string, Buffer>;
  try {
    ({ files } = await readPack(archive));
  } catch (e) {
    r.problems.push(`The archive cannot be read: ${(e as Error).message}`);
    return r;
  }
  const manifestBytes = files.get(MANIFEST);
  const signature = files.get(SIGNATURE);
  const pem = files.get(PUBLIC_KEY);
  if (!manifestBytes || !signature || !pem) {
    r.problems.push(`The pack lacks ${[MANIFEST, SIGNATURE, PUBLIC_KEY].filter((f) => !files.has(f)).join(', ')}`);
    return r;
  }
  let manifest: Manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8')) as Manifest;
    if (manifest.format !== MANIFEST_FORMAT || !Array.isArray(manifest.files)) throw new Error('not a pack manifest');
  } catch (e) {
    r.problems.push(`${MANIFEST} is not valid: ${(e as Error).message}`);
    return r;
  }
  r.pack_id = typeof manifest.pack_id === 'string' ? manifest.pack_id : null;
  r.key_id = typeof manifest.key_id === 'string' ? manifest.key_id : null;
  let pub: KeyObject;
  try {
    pub = createPublicKey(pem);
    if (pub.asymmetricKeyType !== 'ed25519') throw new Error(`a ${pub.asymmetricKeyType} key, not Ed25519`);
  } catch (e) {
    r.problems.push(`${PUBLIC_KEY} is not usable: ${(e as Error).message}`);
    return r;
  }
  const fp = keyFingerprint(pub);
  r.key_fingerprint = fp;
  if (!verify(null, manifestBytes, pub, signature))
    r.problems.push(`The signature in ${SIGNATURE} does not match ${MANIFEST}: the manifest was changed or re-signed`);
  if (manifest.key_fingerprint !== fp)
    r.problems.push(`${MANIFEST} names key ${manifest.key_fingerprint}, but ${PUBLIC_KEY} is ${fp}`);
  const want = opts.fingerprint?.replace(/[\s:]/g, '').toLowerCase();
  if (want !== undefined) {
    if (!/^[0-9a-f]{32,64}$/.test(want))
      r.problems.push('The expected fingerprint must be at least 32 hexadecimal characters');
    else if (!fp.startsWith(want))
      r.problems.push(
        `The pack was signed with key ${fp}, not the expected ${want}: it may not come from your installation`,
      );
  }
  const listed = new Set<string>();
  for (const f of manifest.files) {
    listed.add(f.name);
    const data = files.get(f.name);
    if (!data) r.problems.push(`${f.name} is listed in the manifest but missing`);
    else if (data.length !== f.bytes || sha256(data) !== f.sha256) r.problems.push(`${f.name} was changed`);
    else r.files_checked++;
  }
  for (const name of files.keys())
    if (!listed.has(name) && name !== MANIFEST && name !== SIGNATURE)
      r.problems.push(`${name} is not listed in the manifest: it was added`);
  r.ok = r.problems.length === 0;
  return r;
}
