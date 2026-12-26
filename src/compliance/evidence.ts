import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SecretBox } from '../auth/mfa.js';
import { vaultKeyFrom } from '../config.js';
import type { Ctx } from '../context.js';
import { generateKeyPair, privateKeyFromDer, fingerprint as spkiFingerprint } from '../opalava/protocol.js';
import { configuredSecrets, runGates, SECRET_PATTERNS, type GatesDocument } from '../ops/gates.js';
import { ApiError } from '../rest/query.js';
import { chainHead, verifyChain } from '../sentinel/audit-chain.js';
import { effectiveValue, SETTING_BY_KEY } from '../settings/catalog.js';
import { VERSION } from '../version.js';
import { FRAMEWORKS, MAPPING_VERSION, MAPPINGS, STATEMENT } from './mapping.js';
import { buildPack, json, sha256, type PackFile } from './pack.js';
import { cycloneDx, readLockfile } from './sbom.js';

/**
 * Compliance evidence packs (docs/compliance.md, BEFORE-STRIPE P10, REGISTER SEC-22): one signed
 * .tar.gz of facts collected from this installation for a period, never claims. Each file says
 * where its facts came from; what could not be read is recorded as unknown, never guessed. No
 * secret, personal data or row data goes in: e-mail addresses become member ids, configured
 * secret values are removed, and every file is scanned before the pack is signed (a hit refuses
 * the pack).
 */

/** Archives kept in the database; older packs keep their history row without the archive. */
export const KEEP_ARCHIVES = 50;
const MAX_PERIOD_DAYS = 400;
const MAX_CHANGES = 10_000;

/** Audit actions that change configuration, access or the software: the change history. */
export const CHANGE_ACTIONS =
  /^(settings\.|security\.|sentinel\.(rule|feed|exception|block|unblock)|member\.(invite|join|remove|update|mfa_|session_revoked)|token\.|api_key\.|oauth_app\.|auth\.(signing_key|sso_provider|oauth_client|email_template|data_subject_columns)|migration\.|database\.(setting|upgrade|role|password)|backup\.(restore|delete)|pitr\.(restore|recover|slot)|opalava\.(connect|disconnect|auto_apply|key|keys)|licence\.|retention\.|project\.restart|function\.secret|vault\.|compliance\.)/;

export interface PackRow {
  id: string;
  period_from: string;
  period_to: string;
  created_at: string;
  created_by: string;
  key_id: string;
  key_fingerprint: string;
  manifest_sha256: string;
  archive_sha256: string;
  size_bytes: number;
  files: number;
  summary: Record<string, unknown>;
  available: boolean;
}

// ---------------------------------------------------------------------------- scrubbing and scanning

const EMAIL = /[A-Za-z0-9._%+-]+@(?:[A-Za-z][A-Za-z0-9-]*\.)+[A-Za-z]{2,}/g;

/** Patterns the pack must never contain. */
export const FORBIDDEN: { name: string; re: RegExp }[] = [
  { name: 'email', re: new RegExp(EMAIL.source) },
  ...SECRET_PATTERNS.map((p) => ({ name: p.name, re: p.re })),
  { name: 'pem_private_key', re: /PRIVATE KEY/ },
];

/** Where a pack's files contain a forbidden pattern or a configured secret (empty: clean). */
export function scanFiles(files: PackFile[], secrets: string[]): { file: string; kind: string }[] {
  const hits: { file: string; kind: string }[] = [];
  for (const f of files) {
    const text = f.data.toString('utf8');
    for (const p of FORBIDDEN) if (p.re.test(text)) hits.push({ file: f.name, kind: p.name });
    if (secrets.some((s) => text.includes(s))) hits.push({ file: f.name, kind: 'configured_secret' });
  }
  return hits;
}

/** A deep copy with e-mail addresses replaced by member ids (or [email]) and secrets removed. */
function scrubber(memberIds: Map<string, string>, secrets: string[]) {
  const text = (s: string) => {
    let out = s.replace(EMAIL, (e) => memberIds.get(e.toLowerCase()) ?? '[email]');
    for (const p of SECRET_PATTERNS)
      out = out.replace(new RegExp(p.re.source, `${p.re.flags.replace('g', '')}g`), '[redacted]');
    for (const sec of secrets) if (out.includes(sec)) out = out.split(sec).join('[redacted]');
    return out;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return text(v);
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [text(k), walk(x)]));
    return v;
  };
  return walk;
}

// ---------------------------------------------------------------------------- the service

export class EvidenceService {
  constructor(private ctx: Ctx) {}

  private get box() {
    return new SecretBox(this.ctx.cfg.vaultKey, 'compliance-evidence');
  }

  /** The current signing key, made and sealed on first use. */
  async signingKey(): Promise<{ keyId: string; publicKey: string; fingerprint: string; createdAt: string }> {
    const cur = async () =>
      (
        await this.ctx.db.query<{ key_id: string; public_key: string; fingerprint: string; created_at: Date }>(
          `SELECT key_id, public_key, fingerprint, created_at FROM bauta.evidence_keys WHERE retired_at IS NULL`,
        )
      ).rows[0];
    let row = await cur();
    if (!row) {
      const kp = generateKeyPair();
      const keyId = `evk_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}_${randomBytes(4).toString('hex')}`;
      await this.ctx.db.query(
        `INSERT INTO bauta.evidence_keys (key_id, public_key, fingerprint, private_key_sealed)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [keyId, kp.publicKey, spkiFingerprint(kp.publicKey), this.box.seal(kp.privateDer)],
      );
      row = await cur();
    }
    return {
      keyId: row.key_id,
      publicKey: row.public_key,
      fingerprint: row.fingerprint,
      createdAt: row.created_at.toISOString(),
    };
  }

  private async privateKey(keyId: string) {
    const r = await this.ctx.db.query<{ private_key_sealed: string }>(
      `SELECT private_key_sealed FROM bauta.evidence_keys WHERE key_id = $1`,
      [keyId],
    );
    return privateKeyFromDer(this.box.open(r.rows[0].private_key_sealed));
  }

  /** Replace the signing key; packs already made keep naming the key that signed them. */
  async rotateKey() {
    await this.ctx.db.query(`UPDATE bauta.evidence_keys SET retired_at = now() WHERE retired_at IS NULL`);
    return this.signingKey();
  }

  async list(limit = 100): Promise<PackRow[]> {
    const r = await this.ctx.db.query<PackRow>(
      `SELECT id, period_from, period_to, created_at, created_by, key_id, key_fingerprint, manifest_sha256,
              archive_sha256, size_bytes, files, summary, archive IS NOT NULL AS available
         FROM bauta.evidence_packs ORDER BY created_at DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    return r.rows;
  }

  async get(id: string): Promise<PackRow> {
    const r = await this.ctx.db.query<PackRow>(
      `SELECT id, period_from, period_to, created_at, created_by, key_id, key_fingerprint, manifest_sha256,
              archive_sha256, size_bytes, files, summary, archive IS NOT NULL AS available
         FROM bauta.evidence_packs WHERE id = $1`,
      [id],
    );
    if (!r.rows[0]) throw new ApiError(404, 'No evidence pack with this id', 'not_found');
    return r.rows[0];
  }

  async archive(id: string): Promise<Buffer> {
    const r = await this.ctx.db.query<{ archive: Buffer | null }>(
      `SELECT archive FROM bauta.evidence_packs WHERE id = $1`,
      [id],
    );
    if (!r.rows[0]) throw new ApiError(404, 'No evidence pack with this id', 'not_found');
    if (!r.rows[0].archive)
      throw new ApiError(410, `Only the newest ${KEEP_ARCHIVES} packs are kept: generate this period again`, 'gone');
    return r.rows[0].archive;
  }

  /** Collect, scrub, scan, sign and store a pack for [from, to). */
  async generate(period: { from?: unknown; to?: unknown }, by: string): Promise<PackRow> {
    const to = period.to === undefined || period.to === '' ? new Date() : new Date(String(period.to));
    const from =
      period.from === undefined || period.from === ''
        ? new Date(to.getTime() - 90 * 86_400_000)
        : new Date(String(period.from));
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()))
      throw new ApiError(400, 'from and to must be dates (ISO 8601, e.g. 2026-10-01)', 'invalid_period');
    if (from >= to) throw new ApiError(400, 'from must be before to', 'invalid_period');
    if (to.getTime() - from.getTime() > MAX_PERIOD_DAYS * 86_400_000)
      throw new ApiError(400, `A pack covers at most ${MAX_PERIOD_DAYS} days`, 'invalid_period');

    const now = new Date();
    const id = `ev_${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z_${randomBytes(3).toString('hex')}`;
    const key = await this.signingKey();
    const members = await this.ctx.db.query<{ id: string; email: string; pending_email: string | null }>(
      `SELECT id::text, email, pending_email FROM bauta.admin_members`,
    );
    const memberIds = new Map<string, string>();
    for (const m of members.rows) {
      memberIds.set(m.email.toLowerCase(), m.id);
      if (m.pending_email) memberIds.set(m.pending_email.toLowerCase(), m.id);
    }
    const secrets = configuredSecrets(this.ctx.cfg);
    const scrub = scrubber(memberIds, secrets);
    const createdBy = String(scrub(by));

    const collected = await collect(this.ctx, { from, to, id, createdBy, key });
    const files: PackFile[] = collected.files.map((f) => ({ name: f.name, data: json(scrub(f.value)) }));
    const hits = scanFiles(files, secrets);
    if (hits.length)
      throw new ApiError(
        500,
        `The pack was not made: ${hits.map((h) => `${h.file} (${h.kind})`).join(', ')} would have contained data that must not leave the installation`,
        'evidence_scan_failed',
      );
    const { archive, manifestBytes, manifest } = await buildPack(id, files, {
      keyId: key.keyId,
      privateKey: await this.privateKey(key.keyId),
      createdAt: now,
    });
    const row = await this.ctx.db.query<PackRow>(
      `INSERT INTO bauta.evidence_packs (id, period_from, period_to, created_at, created_by, key_id, key_fingerprint,
         manifest_sha256, archive_sha256, size_bytes, files, summary, archive)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id, period_from, period_to, created_at, created_by, key_id, key_fingerprint, manifest_sha256,
         archive_sha256, size_bytes, files, summary, true AS available`,
      [
        id,
        from,
        to,
        now,
        createdBy,
        key.keyId,
        key.fingerprint,
        sha256(manifestBytes),
        sha256(archive),
        archive.length,
        manifest.files.length + 2,
        collected.summary,
        archive,
      ],
    );
    await this.ctx.db.query(
      `UPDATE bauta.evidence_packs SET archive = NULL
        WHERE archive IS NOT NULL AND id NOT IN (SELECT id FROM bauta.evidence_packs ORDER BY created_at DESC LIMIT $1)`,
      [KEEP_ARCHIVES],
    );
    return row.rows[0];
  }
}

// ---------------------------------------------------------------------------- collection

interface Collected {
  files: { name: string; value: unknown }[];
  summary: Record<string, unknown>;
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/** Run a source; a failure is recorded as unknown with its reason, never as a result. */
async function source<T>(fn: () => Promise<T>): Promise<T | { status: 'unknown'; reason: string }> {
  try {
    return await fn();
  } catch (e) {
    return { status: 'unknown', reason: (e as Error).message };
  }
}

const settingValues = (ctx: Ctx, keys: string[]) =>
  Object.fromEntries(
    keys.map((k) => {
      const def = SETTING_BY_KEY.get(k);
      const st = ctx.settings?.state(k);
      return [
        k,
        {
          label: def?.label ?? k,
          value: def ? (effectiveValue(def, ctx.cfg) ?? null) : null,
          source: st?.override ? 'studio' : st?.fromEnv ? 'environment' : 'default',
        },
      ];
    }),
  );

async function collect(
  ctx: Ctx,
  p: { from: Date; to: Date; id: string; createdBy: string; key: { keyId: string; fingerprint: string } },
): Promise<Collected> {
  const db = ctx.db;
  const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) =>
    (await db.query(sql, values)).rows as T[];
  const period = { from: p.from.toISOString(), to: p.to.toISOString() };
  const collectedAt = new Date().toISOString();
  const files: Collected['files'] = [];
  const add = (name: string, sourceDesc: string, value: Record<string, unknown>) =>
    files.push({ name, value: { collected_at: new Date().toISOString(), source: sourceDesc, ...value } });

  // ---------------------------------------------------------------- posture
  const gates = await source(() => runGates(ctx));
  add('posture/gates.json', 'The deployment security gates (GET /admin/v1/gates, `bauta gates --json`), run now.', {
    gates,
  });
  const a = ctx.auditor;
  add('posture/audit.json', 'Sentinel’s posture audit on this server, and its recorded runs (sentinel.audit_runs).', {
    last_run_at: iso(a.lastRunAt),
    findings: a.lastFindings.map((f) => ({ id: f.id, level: f.level, title: f.title })),
    runs_in_period: await source(async () =>
      (
        await q<{ at: Date; score: number; counts: unknown }>(
          `SELECT at, score, counts FROM sentinel.audit_runs WHERE at >= $1 AND at < $2 ORDER BY at`,
          [p.from, p.to],
        )
      ).map((r) => ({ at: iso(r.at), score: r.score, counts: r.counts })),
    ),
  });

  // ---------------------------------------------------------------- audit log
  const chain = await source(() => verifyChain(db));
  add('audit-log/chain.json', 'The audit log hash chain, recomputed entry by entry (as `bauta audit verify`).', {
    verification: chain,
    head: await source(() => chainHead(db)),
    entries_in_period: await source(
      async () =>
        (
          await q<{ n: number }>(`SELECT count(*)::int AS n FROM bauta.audit_log WHERE at >= $1 AND at < $2`, [
            p.from,
            p.to,
          ])
        )[0].n,
    ),
    oldest_entry_at: await source(async () =>
      iso((await q<{ at: Date | null }>(`SELECT min(at) AS at FROM bauta.audit_log`))[0].at),
    ),
  });

  // ---------------------------------------------------------------- access control
  const members = await source(() =>
    q<Record<string, unknown>>(
      `SELECT id::text, role, status, totp_secret_enc IS NOT NULL AS two_factor, sso_subject IS NOT NULL AS single_sign_on,
              password_hash IS NOT NULL AS password_set, created_at, last_sign_in_at
         FROM bauta.admin_members ORDER BY created_at`,
    ),
  );
  add(
    'access/members.json',
    'Studio members (bauta.admin_members): ids and roles; names and e-mail addresses are left out.',
    {
      members,
      by_role: Array.isArray(members)
        ? members.reduce<Record<string, number>>((m, r) => ((m[String(r.role)] = (m[String(r.role)] ?? 0) + 1), m), {})
        : null,
      active_without_two_factor: Array.isArray(members)
        ? members.filter((m) => m.status === 'active' && !m.two_factor && !m.single_sign_on).map((m) => m.id)
        : null,
    },
  );
  add('access/tokens.json', 'Access tokens (bauta.access_tokens): metadata only; token values are never stored.', {
    tokens: await source(() =>
      q(
        `SELECT id::text, name, scopes, full_access, member_id::text, created_at, expires_at, last_used_at, revoked_at,
                cardinality(allowed_cidrs) > 0 AS ip_restricted, mcp_grant_id IS NOT NULL AS from_mcp_client,
                CASE WHEN revoked_at IS NOT NULL THEN 'revoked'
                     WHEN expires_at IS NOT NULL AND expires_at <= now() THEN 'expired' ELSE 'active' END AS state
           FROM bauta.access_tokens ORDER BY created_at`,
      ),
    ),
  });
  add(
    'access/api-keys.json',
    'API keys (bauta.api_keys), JWT signing keys (auth.signing_keys) and JWT secret rotations (bauta.secret_rotations): metadata only.',
    {
      api_keys: await source(() =>
        q(
          `SELECT k.id::text, k.kind, k.name, k.created_at, k.last_used_at, k.revoked_at, k.leaked_at, k.leak_source,
                  k.replaced_by::text, (SELECT o.id::text FROM bauta.api_keys o WHERE o.replaced_by = k.id LIMIT 1) AS rotated_from
             FROM bauta.api_keys k ORDER BY k.created_at`,
        ),
      ),
      legacy_jwt_keys: settingValues(ctx, ['API_LEGACY_KEYS_ENABLED', 'API_KEYS_REVOKE_LEAKED']),
      signing_keys: await source(() =>
        q(
          `SELECT kid, algorithm, status, created_at, activated_at, retired_at, revoked_at FROM auth.signing_keys ORDER BY created_at`,
        ),
      ),
      jwt_secret_rotations: await source(() =>
        q(`SELECT rotated_at, grace_until FROM bauta.secret_rotations ORDER BY rotated_at`),
      ),
      jwt_secret_rotation_in_progress: Boolean(ctx.cfg.jwtSecretPrevious),
    },
  );
  add(
    'access/authentication.json',
    'Settings in effect (environment and Studio), and single sign-on providers (auth.sso_providers).',
    {
      studio_members: settingValues(ctx, [
        'ADMIN_REQUIRE_MFA',
        'ADMIN_SESSION_HOURS',
        'ADMIN_SESSION_IDLE_MINUTES',
        'ADMIN_SSO_ISSUER',
        'ADMIN_SSO_DOMAINS',
        'ADMIN_SSO_DEFAULT_ROLE',
      ]),
      app_users: settingValues(ctx, [
        'AUTH_MFA_TOTP_ENABLED',
        'AUTH_MFA_PHONE_ENABLED',
        'AUTH_MFA_MAX_FACTORS',
        'AUTH_SESSION_INACTIVITY_TIMEOUT',
        'AUTH_SESSION_TIMEBOX',
        'AUTH_SINGLE_SESSION_PER_USER',
        'ACCESS_TOKEN_TTL',
        'REFRESH_TOKEN_TTL',
        'AUTH_PASSWORD_MIN_LENGTH',
        'AUTH_PASSWORD_LEAKED_CHECK',
        'AUTH_SAML_ENABLED',
        'AUTH_SIGNIN_RISK_ACTION',
        'AUTH_AUDIT_LOG',
        'AUTH_AUDIT_LOG_RETENTION_DAYS',
      ]),
      saml_providers: await source(async () => {
        const r = await q<{ disabled: boolean; n: number }>(
          `SELECT disabled, count(*)::int AS n FROM auth.sso_providers GROUP BY disabled`,
        );
        return {
          enabled: r.find((x) => !x.disabled)?.n ?? 0,
          disabled: r.find((x) => x.disabled)?.n ?? 0,
        };
      }),
    },
  );

  // ---------------------------------------------------------------- data protection
  const schemas = ctx.cfg.apiSchemas;
  const rls = await source(async () => {
    const roles = new Set(
      (await q<{ rolname: string }>(`SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')`)).map(
        (r) => r.rolname,
      ),
    );
    const priv = (role: string) =>
      roles.has(role)
        ? `(has_table_privilege('${role}', c.oid, 'SELECT') OR has_table_privilege('${role}', c.oid, 'INSERT')
            OR has_table_privilege('${role}', c.oid, 'UPDATE') OR has_table_privilege('${role}', c.oid, 'DELETE'))`
        : 'false';
    return q<Record<string, unknown>>(
      `SELECT n.nspname AS schema, c.relname AS name,
              CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view'
                             WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' END AS kind,
              c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced,
              (SELECT count(*)::int FROM pg_policy pol WHERE pol.polrelid = c.oid) AS policies,
              coalesce('security_invoker=true' = ANY (c.reloptions) OR 'security_invoker=on' = ANY (c.reloptions), false) AS security_invoker,
              ${priv('anon')} AS anon_access, ${priv('authenticated')} AS authenticated_access
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY ($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        ORDER BY 1, 2`,
      [schemas],
    );
  });
  const tables = Array.isArray(rls) ? rls.filter((t) => t.kind === 'table' || t.kind === 'partitioned table') : [];
  const withoutRls = tables.filter((t) => !t.rls_enabled).map((t) => `${String(t.schema)}.${String(t.name)}`);
  add(
    'data-protection/rls.json',
    'The PostgreSQL catalogue (pg_class, pg_policy) for every relation in the schemas the API exposes (API_SCHEMAS).',
    {
      exposed_schemas: schemas,
      relations: rls,
      tables: tables.length,
      tables_without_rls: Array.isArray(rls) ? withoutRls : null,
      tables_without_rls_reachable_by_api_roles: Array.isArray(rls)
        ? tables
            .filter((t) => !t.rls_enabled && (t.anon_access || t.authenticated_access))
            .map((t) => `${String(t.schema)}.${String(t.name)}`)
        : null,
    },
  );
  const tlsGate =
    'gates' in (gates as GatesDocument) ? (gates as GatesDocument).gates.find((g) => g.id === 'tls') : null;
  add(
    'data-protection/encryption.json',
    'Configuration in effect, the database connection (pg_stat_ssl) and the vault (vault.secrets, counted).',
    {
      in_transit: {
        public_url_is_https: ctx.cfg.auth.externalUrl.startsWith('https://'),
        public_tls_gate: tlsGate ? { status: tlsGate.status, evidence: tlsGate.evidence } : null,
        database_connection: await source(
          async () =>
            (
              await q<{ ssl: boolean; version: string | null; cipher: string | null }>(
                `SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()`,
              )
            )[0] ?? null,
        ),
        database_require_tls: ctx.cfg.databaseRequireTls,
        pooler_require_tls: ctx.cfg.pooler.requireTls,
      },
      at_rest: {
        vault: {
          algorithm: 'AES-256-GCM, a key per purpose derived with HKDF-SHA256',
          key_source:
            ctx.cfg.vaultKey === vaultKeyFrom(ctx.cfg.jwtSecret) ? 'derived from the JWT secret' : 'VAULT_KEY',
          key_rotation_in_progress: Boolean(ctx.cfg.vaultKeyPrevious),
          secrets: await source(
            async () => (await q<{ n: number }>(`SELECT count(*)::int AS n FROM vault.secrets`))[0].n,
          ),
        },
        backups_encrypted: Boolean(ctx.cfg.backups.encryptionKey),
        database_files: {
          status: 'unknown',
          reason: 'Encryption of the database server’s disks is outside what BautaBase can see.',
        },
      },
    },
  );
  const bk = ctx.cfg.backups;
  const svc = a.backups;
  const pitr = a.pitr;
  add(
    'data-protection/backups.json',
    'Backup configuration in effect and the backup service’s records (backup and restore-test results, point-in-time recovery).',
    {
      configuration: {
        enabled: bk.enabled,
        schedule: bk.schedule,
        retention_count: bk.retentionCount,
        retention_days: bk.retentionDays,
        test_restore_every_backup: bk.verify,
        encrypted: Boolean(bk.encryptionKey),
        offsite_copy: Boolean(bk.s3),
      },
      service_running: Boolean(svc),
      ...(svc
        ? await (async () => {
            const all = await source(() => svc.list());
            if (!Array.isArray(all)) return { backups: all };
            const pick = (b: (typeof all)[number] | undefined) =>
              b
                ? {
                    id: b.id,
                    kind: b.kind,
                    state: b.state,
                    started_at: b.started_at,
                    size_bytes: b.size_bytes,
                    offsite_copy_at: b.offsite?.at ?? null,
                    verification: b.verification
                      ? {
                          status: b.verification.status,
                          at: b.verification.at,
                          duration_ms: b.verification.duration_ms,
                        }
                      : null,
                  }
                : null;
            const inPeriod = all.filter((b) => b.started_at >= period.from && b.started_at < period.to);
            const restores = all
              .flatMap((b) =>
                b.restores.map((r) => ({ backup: b.id, at: r.at, mode: r.mode, duration_ms: r.duration_ms })),
              )
              .sort((x, y) => (x.at < y.at ? 1 : -1));
            return {
              last_backup: pick(all.find((b) => b.state === 'completed')),
              last_passed_restore_test: pick(all.find((b) => b.verification?.status === 'passed')),
              last_restore_test: pick(all.find((b) => b.verification)),
              last_restore: restores[0] ?? null,
              in_period: {
                completed: inPeriod.filter((b) => b.state === 'completed').length,
                failed: inPeriod.filter((b) => b.state === 'failed').length,
                restore_tests_passed: inPeriod.filter((b) => b.verification?.status === 'passed').length,
                restore_tests_failed: inPeriod.filter((b) => b.verification?.status === 'failed').length,
                restore_tests_skipped: inPeriod.filter((b) => b.verification?.status === 'skipped').length,
              },
            };
          })()
        : {}),
      point_in_time_recovery: {
        enabled: bk.pitr.enabled,
        base_schedule: bk.pitr.enabled ? bk.pitr.baseSchedule : null,
        retention_days: bk.pitr.enabled ? bk.pitr.retentionDays : null,
        ...(pitr && bk.pitr.enabled
          ? {
              last_wal_received_at: pitr.stats.lastWalAt ? new Date(pitr.stats.lastWalAt).toISOString() : null,
              completed_base_backups: pitr.stats.completedBases,
              window: await source(() => pitr.window()),
              last_drill: await source(async () => {
                const d = (await pitr.recoveries()).find((r) => r.kind === 'drill');
                return d
                  ? { id: d.id, state: d.state, started_at: d.started_at, duration_ms: d.duration_ms ?? null }
                  : null;
              }),
            }
          : {}),
      },
    },
  );

  // ---------------------------------------------------------------- sentinel
  const sc = ctx.cfg.sentinel;
  const coreVersion = await source(async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return (
      JSON.parse(await readFile(path.resolve(here, '..', '..', 'rules', 'core.json'), 'utf8')) as {
        version: string;
      }
    ).version;
  });
  const rules = ctx.sentinel.allRules;
  add(
    'sentinel/sentinel.json',
    'Sentinel’s configuration and rules on this server, the rule feed (sentinel.rule_feed_state) and recorded events (sentinel.events, sentinel.incidents).',
    {
      configuration: {
        enabled: sc.enabled,
        block_score: sc.blockScore,
        rate_limit_per_minute: sc.rateLimitPerMin,
        brute_force_threshold: sc.bruteForceThreshold,
        block_seconds: sc.blockSeconds,
        inspect_bytes: sc.inspectBytes,
        large_bodies: sc.largeBodies,
        upload_checks: sc.uploads.checks,
        virus_scan: Boolean(sc.uploads.clamav),
        rule_feed_configured: Boolean(sc.ruleFeedUrl),
        posture_audit_interval_seconds: sc.auditIntervalSec,
      },
      rules: {
        core_rule_set_version: coreVersion,
        loaded: rules.length,
        by_source: rules.reduce<Record<string, number>>((m, r) => ((m[r.source] = (m[r.source] ?? 0) + 1), m), {}),
        not_enforced: rules
          .filter((r) => ctx.sentinel.modeOf(r.id) !== 'enforce')
          .map((r) => ({ id: r.id, mode: ctx.sentinel.modeOf(r.id) })),
      },
      feed: await source(
        async () =>
          (
            await q(`SELECT version, fetched_at, last_success_at, failures FROM sentinel.rule_feed_state WHERE id = 1`)
          )[0] ?? null,
      ),
      events_by_kind: await source(async () =>
        Object.fromEntries(
          (
            await q<{ kind: string; n: number }>(
              `SELECT kind, count(*)::int AS n FROM sentinel.events WHERE at >= $1 AND at < $2 GROUP BY kind ORDER BY kind`,
              [p.from, p.to],
            )
          ).map((r) => [r.kind, r.n]),
        ),
      ),
      oldest_event_at: await source(async () =>
        iso((await q<{ at: Date | null }>(`SELECT min(at) AS at FROM sentinel.events`))[0].at),
      ),
      incidents_opened_in_period: await source(async () =>
        Object.fromEntries(
          (
            await q<{ status: string; n: number }>(
              `SELECT status, count(*)::int AS n FROM sentinel.incidents WHERE created_at >= $1 AND created_at < $2 GROUP BY status`,
              [p.from, p.to],
            )
          ).map((r) => [r.status, r.n]),
        ),
      ),
      opalava: await source(async () => {
        const r = await q<{ status: string; connected_at: Date; last_batch_at: Date | null }>(
          `SELECT status, connected_at, last_batch_at FROM bauta.opalava_connection`,
        );
        return r[0]
          ? {
              connected: r[0].status === 'active',
              connected_at: iso(r[0].connected_at),
              last_batch_at: iso(r[0].last_batch_at),
            }
          : { connected: false };
      }),
    },
  );

  // ---------------------------------------------------------------- change history
  add('changes/migrations.json', 'Migrations recorded as applied (bauta.schema_migrations).', {
    migrations: await source(async () =>
      (
        await q<{ source: string; name: string; applied_at: Date }>(
          `SELECT source, name, applied_at FROM bauta.schema_migrations ORDER BY applied_at, name`,
        )
      ).map((m) => ({
        source: m.source,
        name: m.name,
        applied_at: iso(m.applied_at),
        in_period: m.applied_at >= p.from && m.applied_at < p.to,
      })),
    ),
  });
  add(
    'changes/versions.json',
    'The running version, the versions servers reported (sentinel.nodes, kept while servers are recent) and PostgreSQL’s version.',
    {
      bauta_version: VERSION,
      node_version: process.version,
      postgres_version: await source(
        async () => (await q<{ server_version: string }>(`SHOW server_version`))[0].server_version,
      ),
      server_versions: await source(async () =>
        (
          await q<{ version: string; servers: number; first_started_at: Date; last_seen: Date }>(
            `SELECT version, count(*)::int AS servers, min(started_at) AS first_started_at, max(last_seen) AS last_seen
               FROM sentinel.nodes GROUP BY version ORDER BY min(started_at)`,
          )
        ).map((v) => ({ ...v, first_started_at: iso(v.first_started_at), last_seen: iso(v.last_seen) })),
      ),
      postgres_upgrades: await source(async () =>
        (
          await q<{ at: Date; action: string }>(
            `SELECT at, action FROM bauta.audit_log WHERE action LIKE 'database.upgrade.%' ORDER BY id`,
          )
        ).map((r) => ({ at: iso(r.at), action: r.action })),
      ),
    },
  );
  const changes = await source(async () => {
    const r = await q<{
      id: string;
      at: Date;
      actor: string;
      action: string;
      target: string | null;
      keys: unknown;
      hash: string | null;
    }>(
      `SELECT id::text, at, actor, action, target, detail->'keys' AS keys, hash
         FROM bauta.audit_log WHERE at >= $1 AND at < $2 AND action ~ $3 ORDER BY id LIMIT $4`,
      [p.from, p.to, CHANGE_ACTIONS.source, MAX_CHANGES + 1],
    );
    const picked = r.filter((e) => CHANGE_ACTIONS.test(e.action));
    return {
      truncated: picked.length > MAX_CHANGES,
      entries: picked.slice(0, MAX_CHANGES).map((e) => ({
        id: e.id,
        at: iso(e.at),
        action: e.action,
        actor: e.actor,
        target: e.target,
        ...(Array.isArray(e.keys) && e.keys.every((k) => typeof k === 'string') ? { setting_keys: e.keys } : {}),
        chain_hash: e.hash,
      })),
    };
  });
  add(
    'changes/settings-changes.json',
    'Audit log entries in the period for configuration, access, security and software changes (values left out; each entry’s chain hash ties it to audit-log/chain.json).',
    { changes },
  );

  // ---------------------------------------------------------------- supply chain
  const sbom = await source(async () => {
    const { lock, source: from } = await readLockfile();
    return { from, bom: cycloneDx(lock, { name: 'bauta', version: VERSION }) };
  });
  files.push({
    name: 'supply-chain/sbom.cdx.json',
    value:
      'bom' in (sbom as object)
        ? (sbom as { bom: unknown }).bom
        : { collected_at: collectedAt, source: 'npm lockfile', sbom },
  });

  // ---------------------------------------------------------------- the pack itself
  const installation = await source(
    async () =>
      (await q<{ installation_id: string }>(`SELECT installation_id::text FROM bauta.installation`))[0]
        ?.installation_id ?? null,
  );
  const unknown = files.filter((f) => JSON.stringify(f.value).includes('"status":"unknown"')).map((f) => f.name);
  const g = 'summary' in (gates as GatesDocument) ? (gates as GatesDocument) : null;
  const summary = {
    gates: g ? { result: g.result, ...g.summary } : null,
    audit_chain_ok: 'ok' in (chain as object) ? (chain as { ok: boolean }).ok : null,
    tables_without_rls: Array.isArray(rls) ? withoutRls.length : null,
    files_with_unknowns: unknown,
  };
  files.unshift(
    {
      name: 'pack.json',
      value: {
        format: 'bauta-evidence-pack',
        version: 1,
        id: p.id,
        period,
        generated_at: collectedAt,
        generated_by: p.createdBy,
        installation_id: installation,
        bauta_version: VERSION,
        environment: ctx.cfg.env,
        url: ctx.cfg.auth.externalUrl,
        signing_key: { id: p.key.keyId, fingerprint: p.key.fingerprint },
        statement: STATEMENT,
        summary,
      },
    },
    {
      name: 'mapping.json',
      value: {
        version: MAPPING_VERSION,
        statement: STATEMENT,
        frameworks: FRAMEWORKS,
        files: MAPPINGS.map((m) => ({ ...m, relevant_to: 'evidence relevant to these controls' })),
      },
    },
  );
  return { files, summary };
}
