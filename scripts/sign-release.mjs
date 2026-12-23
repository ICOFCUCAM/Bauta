#!/usr/bin/env node
// Sign a Bauta release so `bauta upgrade` will install it (docs/releasing.md "Signed releases").
//
//   node scripts/sign-release.mjs keygen [--out release-private.pem] [--kid bauta-release-2026]
//       -> the private key (keep it offline or as the RELEASE_SIGNING_KEY secret) and the line to
//          add to src/ops/release-keys.ts
//   node scripts/sign-release.mjs sign --version 1.4.2 --digest sha256:<64 hex> --kid <id>
//       (--key <private.pem> | --key-env RELEASE_SIGNING_KEY) [--image ghcr.io/icofcucam/bauta]
//       [--released-at <ISO time>] [--out release.json]
//       -> release.json and release.json.sig, to publish with the release
//   node scripts/sign-release.mjs verify release.json --public-key <raw base64url>
//
// Plain Node, no dependencies. The format is verified by src/ops/release.ts: the signature is
// Ed25519 over "bauta-release-v1\n" followed by the exact bytes of release.json.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFileSync, writeFileSync } from 'node:fs';

const DOMAIN = Buffer.from('bauta-release-v1\n');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DEFAULT_IMAGE = 'ghcr.io/icofcucam/bauta';

const [cmd, ...argv] = process.argv.slice(2);
const opts = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i] ?? '';
  else positional.push(argv[i]);
}
const die = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
};
const rawOf = (publicKey) => publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
const fingerprint = (raw) => `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`;

/** major·10⁶ + minor·10³ + patch: the anti-rollback sequence of an X.Y.Z version. */
function sequenceOf(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) return null;
  const [maj, min, pat] = m.slice(1).map(Number);
  if (min > 999 || pat > 999) return null;
  return maj * 1_000_000 + min * 1_000 + pat;
}

if (cmd === 'keygen') {
  const out = opts.out ?? 'release-private.pem';
  const kid = opts.kid ?? `bauta-release-${new Date().getUTCFullYear()}`;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  const raw = rawOf(publicKey);
  console.log(`Wrote ${out} (keep it secret: offline, or as the RELEASE_SIGNING_KEY secret of the release workflow).`);
  console.log(`Fingerprint: ${fingerprint(raw)}`);
  console.log('Add this to RELEASE_KEYS in src/ops/release-keys.ts:');
  console.log(`  '${kid}': '${raw.toString('base64url')}',`);
} else if (cmd === 'sign') {
  const version = opts.version ?? die('sign --version X.Y.Z');
  const digest = opts.digest ?? die('sign --digest sha256:<64 hex>');
  const kid = opts.kid ?? die('sign --kid <the key id pinned in src/ops/release-keys.ts>');
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) die(`Not an image digest: ${digest}`);
  const sequence = sequenceOf(version) ?? die(`Only X.Y.Z releases are signed (got ${version})`);
  const pem = opts['key-env']
    ? (process.env[opts['key-env']] ?? die(`${opts['key-env']} is not set`))
    : readFileSync(opts.key ?? die('sign --key <private.pem> or --key-env NAME'), 'utf8');
  if (!pem.trim()) die('The signing key is empty');
  const manifest = {
    v: 1,
    kid,
    product: 'bauta',
    version,
    sequence,
    released_at: opts['released-at'] ?? new Date().toISOString(),
    image: opts.image ?? DEFAULT_IMAGE,
    digest,
  };
  if (Number.isNaN(Date.parse(manifest.released_at))) die('--released-at is not a date');
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const key = createPrivateKey(pem);
  const signature = sign(null, Buffer.concat([DOMAIN, bytes]), key);
  const out = opts.out ?? 'release.json';
  writeFileSync(out, bytes);
  writeFileSync(`${out}.sig`, `${signature.toString('base64url')}\n`);
  const raw = rawOf(createPublicKey(key));
  console.log(`Signed ${manifest.image}@${digest} as ${version} (release ${sequence}) -> ${out}, ${out}.sig`);
  console.log(`Key ${kid}, ${fingerprint(raw)}`);
} else if (cmd === 'verify' && positional.length === 1) {
  const pub = opts['public-key'] ?? die('verify <release.json> --public-key <raw base64url>');
  const bytes = readFileSync(positional[0]);
  const sig = Buffer.from(readFileSync(`${positional[0]}.sig`, 'utf8').trim(), 'base64url');
  const key = createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(pub, 'base64url')]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, Buffer.concat([DOMAIN, bytes]), key, sig)) die('The signature does not verify');
  const m = JSON.parse(bytes.toString('utf8'));
  console.log(`OK: ${m.image}@${m.digest} ${m.version} (release ${m.sequence}), key ${m.kid}`);
} else {
  die(
    'usage: sign-release.mjs keygen [--out file] [--kid id] | sign --version X.Y.Z --digest sha256:… --kid id (--key file | --key-env NAME) [--out release.json] | verify <release.json> --public-key <raw>',
  );
}
