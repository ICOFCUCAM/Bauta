// JWT secret rotation (item 479). BAUTA_JWT_SECRET signs tokens and is the root key for most
// sealed values; VAULT_KEY (derived from it unless set) seals the rest. Rotating means: run with
// the new secret in BAUTA_JWT_SECRET and the old one in BAUTA_JWT_SECRET_PREVIOUS (both still open
// and verify), then `bauta rotate-jwt-secret` re-seals every stored value with the new key in one
// transaction per database, and BAUTA_JWT_SECRET_PREVIOUS can go once the grace period is over.
import pg from 'pg';
import { KeyRing } from '../auth/keys.js';
import { SecretBox } from '../auth/mfa.js';
import type { Config } from '../config.js';

/** Which master secret seals a store. */
export type Master = 'jwt' | 'vault';

export interface SealedStore {
  /** Table holding the sealed values. */
  table: string;
  /** Its primary key columns. */
  key: string[];
  /** The sealed column. */
  column: string;
  /** SecretBox purpose, or 'auth-signing-keys' for the KeyRing's own format. */
  purpose: string;
  master: Master;
  /** Only rows matching this condition are sealed (e.g. secret settings). */
  where?: string;
  /** What it holds, for the report. */
  label: string;
  /** Sealed with a key of its own when this setting is set (then a JWT rotation leaves it alone). */
  ownKey?: 'FUNCTION_SECRETS_KEY';
}

/**
 * Every value BautaBase seals with a key derived from BAUTA_JWT_SECRET or VAULT_KEY. A unit test checks
 * that each `new SecretBox(…, purpose)` in the source has an entry here, so a new store can't be
 * missed by a rotation.
 */
export const SEALED_STORES: SealedStore[] = [
  {
    table: 'bauta.org_keys',
    key: ['kid'],
    column: 'private_enc',
    purpose: 'org-id-token-key',
    master: 'jwt',
    label: 'Organisation sign-in signing keys',
  },
  {
    table: 'auth.mfa_factors',
    key: ['id'],
    column: 'secret_enc',
    purpose: 'mfa-secret-encryption',
    master: 'jwt',
    label: 'MFA (TOTP) secrets',
  },
  {
    table: 'auth.signing_keys',
    key: ['kid'],
    column: 'private_key',
    purpose: 'auth-signing-keys',
    master: 'jwt',
    label: 'Auth signing private keys',
  },
  {
    table: 'bauta.admin_members',
    key: ['id'],
    column: 'totp_secret_enc',
    purpose: 'admin-member-totp',
    master: 'jwt',
    label: 'Team member TOTP secrets',
  },
  {
    table: 'bauta.cli_device_codes',
    key: ['device_hash'],
    column: 'token_sealed',
    purpose: 'cli-device-token',
    master: 'jwt',
    label: 'Pending CLI logins',
  },
  {
    table: 'bauta.admin_sso_flows',
    key: ['state'],
    column: 'verifier',
    purpose: 'admin-sso-exchange',
    master: 'jwt',
    label: 'Team SSO sign-ins in progress',
  },
  {
    table: 'bauta.webhooks',
    key: ['id'],
    column: 'secret_enc',
    purpose: 'webhook-signing-secret',
    master: 'jwt',
    label: 'Database webhook signing secrets',
  },
  {
    table: 'bauta.project_webhooks',
    key: ['id'],
    column: 'secret_enc',
    purpose: 'project-webhook-secret',
    master: 'jwt',
    label: 'Project webhook signing secrets',
  },
  {
    table: 'bauta.pipelines',
    key: ['id'],
    column: 'secret',
    purpose: 'pipeline-destination-secrets',
    master: 'jwt',
    label: 'Pipeline destination credentials',
  },
  {
    table: 'bauta.storage_signing_keys',
    key: ['kid'],
    column: 'secret',
    purpose: 'storage-url-signing-keys',
    master: 'jwt',
    label: 'Storage URL signing keys',
  },
  {
    table: 'storage.s3_credentials',
    key: ['access_key_id'],
    column: 'secret_sealed',
    purpose: 's3-credential-encryption',
    master: 'jwt',
    label: 'S3 access keys',
  },
  {
    table: 'bauta.function_secrets',
    key: ['name'],
    column: 'value_enc',
    purpose: 'function-secret-encryption',
    master: 'jwt',
    label: 'Edge Function secrets',
    ownKey: 'FUNCTION_SECRETS_KEY',
  },
  {
    table: 'bauta.function_secret_versions',
    key: ['name', 'version'],
    column: 'value_enc',
    purpose: 'function-secret-encryption',
    master: 'jwt',
    label: 'Edge Function secret history',
    ownKey: 'FUNCTION_SECRETS_KEY',
  },
  {
    table: 'bauta.read_replicas',
    key: ['id'],
    column: 'secret',
    purpose: 'read-replica-secrets',
    master: 'jwt',
    label: 'Read replica passwords',
  },
  {
    table: 'bauta.log_drains',
    key: ['id'],
    column: 'secret_sealed',
    purpose: 'log-drain-encryption',
    master: 'jwt',
    label: 'Log drain credentials',
  },
  {
    table: 'bauta.alert_channels',
    key: ['id'],
    column: 'target_sealed',
    purpose: 'alert-channel-encryption',
    master: 'jwt',
    label: 'Alert channel targets',
  },
  {
    table: 'bauta.settings',
    key: ['key'],
    column: 'value',
    purpose: 'runtime-settings',
    master: 'vault',
    where: 'secret',
    label: 'Secret runtime settings',
  },
  {
    table: 'bauta.stripe_sync',
    key: ['id'],
    column: 'secret_key_enc',
    purpose: 'stripe-sync',
    master: 'vault',
    label: 'Stripe Sync secret key',
  },
  {
    table: 'bauta.stripe_sync',
    key: ['id'],
    column: 'webhook_secret_enc',
    purpose: 'stripe-sync',
    master: 'vault',
    label: 'Stripe Sync webhook secret',
  },
  {
    table: 'bauta.github_connection',
    key: ['id'],
    column: 'token_enc',
    purpose: 'github-connection',
    master: 'vault',
    label: 'GitHub connection token',
  },
  {
    table: 'bauta.github_connection',
    key: ['id'],
    column: 'webhook_secret_enc',
    purpose: 'github-connection',
    master: 'vault',
    label: 'GitHub webhook secret',
  },
  ...(
    [
      ['private_key_sealed', 'OPALAVA connector private key'],
      ['credential_sealed', 'OPALAVA connector credential'],
      ['pseudonym_key_sealed', 'OPALAVA connector pseudonym key'],
    ] as const
  ).map(([column, label]) => ({
    table: 'bauta.opalava_connection',
    key: ['one'],
    column,
    purpose: 'opalava-connector',
    master: 'vault' as const,
    label,
  })),
  {
    table: 'bauta.evidence_keys',
    key: ['key_id'],
    column: 'private_key_sealed',
    purpose: 'compliance-evidence',
    master: 'vault',
    label: 'Compliance evidence signing keys',
  },
];

/** Things derived from the JWT secret, not stored: they change with it (shown in the report). */
export const DERIVED_FROM_SECRET = [
  'User access tokens signed with HS256: verified with the previous secret too during the grace period',
  'Legacy anon and service_role JWT API keys: new values (the old ones verify during the grace period)',
  'Signed storage URLs made with the legacy key: verify during the grace period',
  "Internal publishable and secret keys given to this server's Edge Functions: new values at restart",
  'MCP authorization requests in progress (they last minutes): start again',
];

interface Keys {
  current: string;
  previous: string;
}

class Sealer {
  private boxes = new Map<string, { now: SecretBox; old: SecretBox }>();
  private ring?: { now: Buffer; old: Buffer };
  constructor(private keys: Record<Master, Keys | undefined>) {}

  /** Re-seals `value` with the current key: null when it already opens with it. Throws when neither opens it. */
  reseal(store: SealedStore, value: string): string | null {
    const k = this.keys[store.master];
    if (store.purpose === 'auth-signing-keys') {
      this.ring ??= { now: KeyRing.keyFor(this.keys.jwt!.current), old: KeyRing.keyFor(this.keys.jwt!.previous) };
      try {
        KeyRing.decryptWith(this.ring.now, value);
        return null;
      } catch {
        return KeyRing.encryptWith(this.ring.now, KeyRing.decryptWith(this.ring.old, value));
      }
    }
    if (!k) return null;
    const id = `${store.master}:${store.purpose}`;
    let b = this.boxes.get(id);
    if (!b) {
      b = { now: new SecretBox(k.current, store.purpose, true), old: new SecretBox(k.previous, store.purpose, true) };
      this.boxes.set(id, b);
    }
    try {
      b.now.open(value);
      return null;
    } catch {
      return b.now.seal(b.old.open(value));
    }
  }
}

export interface StoreResult {
  label: string;
  table: string;
  column: string;
  rows: number;
  resealed: number;
  /** Values that open with neither key (left as they are). */
  unreadable: number;
}

export interface DatabaseResult {
  database: string;
  stores: StoreResult[];
  vault: number | null;
}

const ident = (s: string) =>
  s
    .split('.')
    .map((p) => `"${p.replace(/"/g, '""')}"`)
    .join('.');

/** Re-seals every store of one database inside the client's open transaction. */
async function resealDatabase(
  c: pg.ClientBase,
  sealer: Sealer,
  keys: Record<Master, Keys | undefined>,
  name: string,
  stores: SealedStore[],
) {
  const out: DatabaseResult = { database: name, stores: [], vault: null };
  for (const s of stores) {
    if (!keys[s.master]) continue;
    const exists = await c.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [s.table]);
    if (!exists.rows[0].ok) continue;
    const keyCols = s.key.map(ident).join(', ');
    const where = [`${ident(s.column)} IS NOT NULL`, s.where].filter(Boolean).join(' AND ');
    const rows = await c.query(
      `SELECT ${keyCols}, ${ident(s.column)} AS v FROM ${ident(s.table)} WHERE ${where} FOR UPDATE`,
    );
    const r: StoreResult = {
      label: s.label,
      table: s.table,
      column: s.column,
      rows: rows.rowCount ?? 0,
      resealed: 0,
      unreadable: 0,
    };
    for (const row of rows.rows) {
      let next: string | null;
      try {
        next = sealer.reseal(s, row.v);
      } catch {
        r.unreadable++;
        continue;
      }
      if (next === null) continue;
      const cond = s.key.map((k, i) => `${ident(k)} = $${i + 2}`).join(' AND ');
      await c.query(`UPDATE ${ident(s.table)} SET ${ident(s.column)} = $1 WHERE ${cond}`, [
        next,
        ...s.key.map((k) => row[k]),
      ]);
      r.resealed++;
    }
    out.stores.push(r);
  }
  if (keys.vault && (await c.query(`SELECT to_regproc('vault._rekey') IS NOT NULL AS ok`)).rows[0].ok) {
    await c.query(`SELECT set_config('bauta.vault_key', $1, true)`, [keys.vault.current]);
    out.vault = (await c.query(`SELECT vault._rekey($1) AS n`, [keys.vault.previous])).rows[0].n;
  }
  return out;
}

export interface RotationReport {
  dryRun: boolean;
  databases: DatabaseResult[];
  /** Databases (branches) that could not be reached or re-sealed. */
  failed: { database: string; error: string }[];
  graceUntil: Date;
}

export class RotationError extends Error {}

/**
 * Re-seals every stored value from the previous secret to the current one: the main database in
 * one transaction, then each branch database in its own. `dryRun` does all of it and rolls back.
 * Refuses (changing nothing) when a value opens with neither key, unless `force`.
 */
export async function rotateSecrets(
  cfg: Config,
  opts: { dryRun: boolean; graceDays: number; actor: string; force?: boolean },
): Promise<RotationReport> {
  const keys: Record<Master, Keys | undefined> = {
    jwt: cfg.jwtSecretPrevious ? { current: cfg.jwtSecret, previous: cfg.jwtSecretPrevious } : undefined,
    vault:
      cfg.vaultKeyPrevious && cfg.vaultKeyPrevious !== cfg.vaultKey
        ? { current: cfg.vaultKey, previous: cfg.vaultKeyPrevious }
        : undefined,
  };
  if (!keys.jwt && !keys.vault)
    throw new RotationError(
      'Nothing to rotate: set BAUTA_JWT_SECRET to the new secret and BAUTA_JWT_SECRET_PREVIOUS to the old one (or VAULT_KEY_PREVIOUS), then run this again',
    );
  const sealer = new Sealer(keys);
  // Stores with a key of their own (FUNCTION_SECRETS_KEY) are not sealed with the JWT secret.
  const stores = SEALED_STORES.filter((st) => !(st.ownKey === 'FUNCTION_SECRETS_KEY' && cfg.functionSecretsKey));
  const graceUntil = new Date(Date.now() + opts.graceDays * 86_400_000);
  const report: RotationReport = { dryRun: opts.dryRun, databases: [], failed: [], graceUntil };

  const run = async (url: string, name: string, main: boolean) => {
    const c = new pg.Client({ connectionString: url });
    c.on('error', () => {});
    await c.connect();
    try {
      await c.query('BEGIN');
      const r = await resealDatabase(c, sealer, keys, name, stores);
      const unreadable = r.stores.reduce((n, s) => n + s.unreadable, 0);
      if (unreadable && !opts.force) {
        await c.query('ROLLBACK');
        const which = r.stores.filter((s) => s.unreadable).map((s) => `${s.label} (${s.unreadable})`);
        throw new RotationError(
          `${name}: ${unreadable} value(s) open with neither key: ${which.join(', ')}. Nothing was changed. Check BAUTA_JWT_SECRET_PREVIOUS, or pass --force to re-seal the rest and leave those as they are.`,
        );
      }
      if (main && !opts.dryRun)
        await c.query(`INSERT INTO bauta.secret_rotations (grace_until, resealed, actor) VALUES ($1, $2, $3)`, [
          graceUntil,
          JSON.stringify(report.databases.concat(r)),
          opts.actor,
        ]);
      await c.query(opts.dryRun ? 'ROLLBACK' : 'COMMIT');
      report.databases.push(r);
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      await c.end().catch(() => {});
    }
  };

  await run(cfg.databaseUrl, 'main', true);
  const main = new pg.Client({ connectionString: cfg.databaseUrl });
  main.on('error', () => {});
  await main.connect();
  let branches: string[] = [];
  try {
    if ((await main.query(`SELECT to_regclass('bauta.branches') IS NOT NULL AS ok`)).rows[0].ok)
      branches = (await main.query(`SELECT database FROM bauta.branches ORDER BY name`)).rows.map((r) => r.database);
  } finally {
    await main.end().catch(() => {});
  }
  for (const database of branches) {
    const u = new URL(cfg.databaseUrl);
    u.pathname = `/${database}`;
    try {
      await run(u.toString(), `branch database ${database}`, false);
    } catch (e) {
      report.failed.push({ database, error: (e as Error).message });
    }
  }
  if (!opts.dryRun && branches.length) {
    // Record the branch results on the rotation row too.
    const c = new pg.Client({ connectionString: cfg.databaseUrl });
    c.on('error', () => {});
    await c.connect();
    try {
      await c.query(
        `UPDATE bauta.secret_rotations SET resealed = $1 WHERE id = (SELECT max(id) FROM bauta.secret_rotations)`,
        [JSON.stringify({ databases: report.databases, failed: report.failed })],
      );
    } finally {
      await c.end().catch(() => {});
    }
  }
  return report;
}

/** Counts, per store, the values that do not open with the current key (what a rotation would re-seal). */
export async function pendingReseal(cfg: Config): Promise<{ label: string; pending: number }[]> {
  if (!cfg.jwtSecretPrevious && !cfg.vaultKeyPrevious) return [];
  const r = await rotateSecrets(cfg, { dryRun: true, graceDays: 0, actor: 'status', force: true });
  const main = r.databases[0];
  return (main?.stores ?? [])
    .filter((s) => s.resealed || s.unreadable)
    .map((s) => ({ label: s.label, pending: s.resealed + s.unreadable }))
    .concat(main?.vault ? [{ label: 'Vault secrets', pending: main.vault }] : []);
}
