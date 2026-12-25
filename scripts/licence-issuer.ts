#!/usr/bin/env -S npx tsx
/**
 * Licence issuer for the licensor, Wankong LLC (docs/commercial/LICENCE-ISSUING.md). Not shipped:
 * the Docker image contains dist/ only, and only Wankong LLC holds the private key.
 *
 *   npx tsx scripts/licence-issuer.ts keygen --out <private key file> [--kid <id>]
 *   npx tsx scripts/licence-issuer.ts issue --key <private key file> --kid <id> --licensee <name>
 *       --plan <developer|professional|business|enterprise> --installation <id> [--installation <id>…]
 *       [--months 12 | --expires 2027-12-31] [--starts 2026-12-01] [--grace-days 30]
 *       [--production-installations N] [--projects N|unlimited] [--members N|unlimited]
 *       [--feature name…] [--edition self-hosted|enterprise|cloud] [--out licence.txt]
 *   npx tsx scripts/licence-issuer.ts inspect <licence file>
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSigningKey, signLicence, type LicencePayload } from '../src/licensing/format.js';

/** Entitlements per self-hosted plan, from the published catalogue (docs/commercial/STRATEGY.md). */
const PLAN_DEFAULTS: Record<string, LicencePayload['entitlements']> = {
  developer: { production_installations: 1, projects: 1, studio_members: 3, features: [] },
  professional: { production_installations: 1, projects: 5, studio_members: null, features: ['advanced_sentinel'] },
  business: {
    production_installations: 3,
    projects: 20,
    studio_members: null,
    features: ['advanced_sentinel', 'team_rbac', 'advanced_audit'],
  },
  enterprise: {
    production_installations: 10,
    projects: null,
    studio_members: null,
    features: ['advanced_sentinel', 'team_rbac', 'advanced_audit', 'enterprise_sso', 'high_availability'],
  },
};

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function opts(argv: string[]) {
  const o: Record<string, string[]> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) (o[a.slice(2)] ??= []).push(argv[++i] ?? '');
    else positional.push(a);
  }
  return { o, positional, one: (k: string) => o[k]?.[o[k].length - 1] };
}

function die(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

const [cmd, ...rest] = process.argv.slice(2);
const { o, positional, one } = opts(rest);

if (cmd === 'keygen') {
  const out = one('out') ?? die('keygen --out <private key file>');
  const abs = path.resolve(out);
  if (abs.startsWith(repo + path.sep))
    die('Refusing to write the private key inside the repository. Choose a path outside it.');
  if (existsSync(abs)) die(`${abs} exists; not overwriting a signing key.`);
  const kid = one('kid') ?? `wankong-${new Date().toISOString().slice(0, 7)}`;
  const { privateKeyPem, publicKey } = generateSigningKey();
  writeFileSync(abs, privateKeyPem, { mode: 0o600 });
  process.stdout.write(
    `Private key written to ${abs} (mode 600). Keep it offline or in a KMS; never commit it.\n\n` +
      `Add this public key to src/licensing/keys.ts (LICENSOR_KEYS):\n\n  '${kid}': '${publicKey}',\n`,
  );
} else if (cmd === 'issue') {
  const key = readFileSync(one('key') ?? die('issue --key <private key file>'), 'utf8');
  const plan = one('plan') ?? die('--plan developer|professional|business|enterprise');
  const defaults = PLAN_DEFAULTS[plan] ?? die(`Unknown plan ${plan}`);
  const num = (v: string | undefined, d: number | null) =>
    v === undefined ? d : v === 'unlimited' ? null : Number.parseInt(v, 10);
  const now = new Date();
  const starts = one('starts') ? new Date(one('starts')!) : now;
  let expires: Date;
  if (one('expires')) expires = new Date(one('expires')!);
  else {
    expires = new Date(starts);
    expires.setUTCMonth(expires.getUTCMonth() + Number(one('months') ?? 12));
  }
  const payload: LicencePayload = {
    v: 1,
    kid: one('kid') ?? die('--kid <key id>'),
    id: `lic_${randomBytes(9).toString('base64url')}`,
    licensee: one('licensee') ?? die('--licensee <name>'),
    plan,
    // cloud: the Bautabase cloud's own installations (full Sentinel, whatever features are listed).
    edition: (() => {
      const e = one('edition') ?? (plan === 'enterprise' ? 'enterprise' : 'self-hosted');
      if (!['self-hosted', 'enterprise', 'cloud'].includes(e)) die('--edition self-hosted|enterprise|cloud');
      return e;
    })(),
    installations:
      o.installation ??
      die('--installation <installation id> (from `node dist/index.js licence installation-id` or Studio)'),
    entitlements: {
      production_installations: num(one('production-installations'), defaults.production_installations) as number,
      projects: num(one('projects'), defaults.projects),
      studio_members: num(one('members'), defaults.studio_members),
      features: o.feature ?? defaults.features,
    },
    issued_at: now.toISOString(),
    starts_at: starts.toISOString(),
    expires_at: expires.toISOString(),
    grace_days: Number(one('grace-days') ?? 30),
    ...(one('updates-until') ? { updates_until: new Date(one('updates-until')!).toISOString() } : {}),
  };
  const text = signLicence(payload, key);
  const out = one('out');
  if (out) {
    writeFileSync(out, text);
    process.stdout.write(`Licence ${payload.id} written to ${out}\n`);
  } else process.stdout.write(text);
} else if (cmd === 'inspect') {
  const text = readFileSync(positional[0] ?? die('inspect <licence file>'), 'utf8');
  const token = text.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  process.stdout.write(
    `${JSON.stringify(JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()), null, 2)}\n`,
  );
} else {
  die('Commands: keygen, issue, inspect (see the header of scripts/licence-issuer.ts)');
}
