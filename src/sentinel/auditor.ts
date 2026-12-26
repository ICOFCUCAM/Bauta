import { tlsStatus } from '../db/tls.js';
import { runCoverage } from './coverage.js';
import { PERMISSIONS } from '../admin/access.js';
import type { PitrService } from '../backup/pitr.js';
import type { Coordinator } from '../coordination.js';
import type { SharedCounters } from './counters.js';
import type { BackupService } from '../backup/service.js';
import type { Config } from '../config.js';
import type { DriftDetector } from './drift.js';
import type { Database } from '../db/index.js';
import type { Sentinel } from './index.js';
import type { OffsiteVerifier } from '../backup/offsite-verify.js';
import type { UploadInspector } from './uploads.js';

export type Level = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface Finding {
  id: string;
  level: Level;
  title: string;
  detail: string;
  fix: string;
}

const LEVEL_ORDER: Record<Level, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/** Points a finding of each level costs the posture score (out of 100). */
const LEVEL_COST: Record<Level, number> = { critical: 25, high: 10, medium: 4, low: 1, info: 0 };

/** Posture score from 0 to 100: 100 with no findings, minus each finding's cost. */
export function postureScore(findings: Finding[]) {
  return Math.max(0, 100 - findings.reduce((n, f) => n + LEVEL_COST[f.level], 0));
}

export function levelCounts(findings: Finding[]) {
  const c: Record<Level, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) c[f.level]++;
  return c;
}

/**
 * Audits the deployment's security posture (misconfigurations that attackers
 * exploit) and turns observed attack traffic into concrete recommendations.
 */
export class Auditor {
  lastFindings: Finding[] = [];
  lastRunAt: Date | null = null;
  /** Set by the server; lets the audit check backup health. */
  backups?: BackupService;
  pitr?: PitrService;
  /** Set by the server: scheduled re-checks of off-site copies (M2.3). */
  offsiteVerifier?: OffsiteVerifier;
  /** Set by the server: audit chain heads anchored in a locked bucket (M2.9). */
  anchors?: import('./audit-anchor.js').AuditAnchors;
  /** Set by the server: how security counters are shared between servers. */
  coordination?: { counters: SharedCounters; coordinator: Coordinator };
  /** Set by the server: the upload checks (virus-scan health). */
  uploads?: UploadInspector;
  /** Set by the server: whether function processes run in the OS sandbox (M2.8). */
  functionSandbox?: () => import('../functions/sandbox.js').SandboxState | null;
  /** Set by the server: drift from the approved security settings (design 11). */
  drift?: DriftDetector;
  private timer?: NodeJS.Timeout;
  /**
   * Set by the server: with several servers, only the leader records the scheduled audit in the
   * history (src/coordination.ts); the others still audit, so their own findings stay current.
   */
  runsHere: () => boolean = () => true;

  constructor(
    private db: Database,
    private cfg: Config,
    private sentinel: Sentinel,
    private log: (m: string) => void,
  ) {}

  /**
   * Run the audit and keep the result in the history (design 12): score, counts and findings.
   * Scheduled runs and explicit re-runs are recorded; ordinary page views aren't.
   */
  async runAndRecord(): Promise<{ id: number; at: Date; score: number; findings: Finding[] }> {
    const findings = await this.audit();
    const score = postureScore(findings);
    const { rows } = await this.db.query(
      `INSERT INTO sentinel.audit_runs (score, counts, findings) VALUES ($1, $2, $3) RETURNING id, at`,
      [score, JSON.stringify(levelCounts(findings)), JSON.stringify(findings)],
    );
    await this.db.query(`DELETE FROM sentinel.audit_runs WHERE at < now() - interval '400 days'`);
    return { id: Number(rows[0].id), at: rows[0].at, score, findings };
  }

  /** The licence: the posture audit is part of Sentinel. Unset: licensed. */
  licensed?: () => boolean;

  start() {
    const run = () =>
      this.licensed && !this.licensed()
        ? Promise.resolve()
        : (this.runsHere() ? this.runAndRecord() : this.audit().then((findings) => ({ findings })))
            .then(({ findings: f }) => {
              const serious = f.filter((x) => x.level === 'critical' || x.level === 'high');
              if (serious.length)
                this.log(
                  `sentinel audit: ${serious.length} critical/high finding(s): ${serious.map((x) => x.id).join(', ')}`,
                );
            })
            .catch((e) => this.log(`sentinel audit failed: ${e.message}`));
    void run();
    this.timer = setInterval(run, this.cfg.sentinel.auditIntervalSec * 1000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async audit(): Promise<Finding[]> {
    const f: Finding[] = [];
    const q = (sql: string, p?: unknown[]) => this.db.query(sql, p).then((r) => r.rows);

    // 1. Exposed tables without RLS: anyone with the anon key can read/write them.
    for (const t of await q(
      `SELECT c.relname AS name,
              has_table_privilege('anon', c.oid, 'SELECT') AS anon_select,
              has_table_privilege('anon', c.oid, 'INSERT,UPDATE,DELETE') AS anon_write,
              has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS auth_any
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relrowsecurity`,
    )) {
      const exposed = t.anon_select || t.anon_write || t.auth_any;
      f.push({
        id: `rls-disabled:${t.name}`,
        level: t.anon_write ? 'critical' : exposed ? 'high' : 'medium',
        title: `Row level security is disabled on public.${t.name}`,
        detail: exposed
          ? `API roles have privileges on this table and nothing restricts which rows they can touch.`
          : `No API role has privileges yet, but any future GRANT would expose every row.`,
        fix: `ALTER TABLE public.${quoteIdent(t.name)} ENABLE ROW LEVEL SECURITY; then add policies (e.g. USING (auth.uid() = user_id)).`,
      });
    }

    // 2. Permissive write policies for anonymous users.
    for (const p of await q(
      `SELECT tablename, policyname, cmd, roles::text[] AS roles, qual, with_check
         FROM pg_policies WHERE schemaname = 'public'`,
    )) {
      const anonymous = p.roles.includes('public') || p.roles.includes('anon');
      const alwaysTrue = (e: string | null) => e === null || e.trim().toLowerCase() === 'true';
      if (anonymous && p.cmd !== 'SELECT' && alwaysTrue(p.cmd === 'INSERT' ? p.with_check : p.qual)) {
        f.push({
          id: `permissive-policy:${p.tablename}.${p.policyname}`,
          level: 'high',
          title: `Policy "${p.policyname}" lets anonymous users ${p.cmd} any row of ${p.tablename}`,
          detail: 'The policy expression is always true and applies to anon/public.',
          fix: `Restrict the policy to the authenticated role and compare against auth.uid().`,
        });
      }
    }

    // 3. RLS on but no policies (fine, but usually a mistake — table is unusable).
    for (const t of await q(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
          AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)`,
    )) {
      f.push({
        id: `rls-no-policies:${t.name}`,
        level: 'info',
        title: `public.${t.name} has RLS enabled but no policies`,
        detail: 'Only the service role can access it. This is safe but may not be intended.',
        fix: 'Add policies for the roles that should access it.',
      });
    }

    // 4. SECURITY DEFINER functions without a pinned search_path (privilege escalation).
    for (const fn of await q(
      `SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef
          AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')`,
    )) {
      f.push({
        id: `secdef-search-path:${fn.name}`,
        level: 'high',
        title: `SECURITY DEFINER function public.${fn.name} has a mutable search_path`,
        detail: "A caller can shadow tables/functions it references and run code with the owner's privileges.",
        fix: `ALTER FUNCTION public.${quoteIdent(fn.name)} SET search_path = '';  (and schema-qualify references)`,
      });
    }

    // 5. Realtime on tables without RLS broadcasts every change to every subscriber's role checks — make sure RLS exists.
    for (const t of await q(
      `SELECT c.relname AS name FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid
        WHERE tg.tgname = 'bauta_realtime' AND NOT c.relrowsecurity`,
    )) {
      f.push({
        id: `realtime-no-rls:${t.name}`,
        level: 'high',
        title: `Realtime is enabled on ${t.name}, which has no RLS`,
        detail: 'Every subscriber with table privileges receives every change.',
        fix: `Enable RLS on ${t.name} before streaming it.`,
      });
    }

    // 6. Connection role privileges.
    const [me] = await q(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    if (me?.rolsuper) {
      f.push({
        id: 'db-superuser',
        level: 'medium',
        title: 'BautaBase connects to Postgres as a superuser',
        detail:
          'If any SQL injection exists in custom functions, a superuser connection allows reading files and running programs on the DB host.',
        fix: 'Create a dedicated owner role (CREATE ROLE bauta LOGIN CREATEROLE ...) and use it in DATABASE_URL.',
      });
    }

    // 7. Dangerous extensions.
    for (const e of await q(
      `SELECT extname FROM pg_extension WHERE extname IN ('dblink','file_fdw','adminpack','plpython3u','plperlu','postgres_fdw','lo')`,
    )) {
      f.push({
        id: `extension:${e.extname}`,
        level: 'medium',
        title: `Risky extension "${e.extname}" is installed`,
        detail: 'It is frequently abused for data exfiltration or code execution after an injection.',
        fix: `DROP EXTENSION ${e.extname}; if it is not needed.`,
      });
    }

    // 8. Postgres version.
    const [{ server_version_num }] = await q(`SELECT current_setting('server_version_num')::int AS server_version_num`);
    if (server_version_num < 140000) {
      f.push({
        id: 'pg-version',
        level: 'medium',
        title: `PostgreSQL ${server_version_num} is old`,
        detail: 'Older major versions stop receiving security fixes.',
        fix: 'Upgrade to a supported PostgreSQL major version.',
      });
    }

    // 9. Secrets.
    if (this.cfg.jwtSecretIsEphemeral) {
      f.push({
        id: 'jwt-secret-ephemeral',
        level: 'high',
        title: 'BAUTA_JWT_SECRET is not set; a random secret is used',
        detail: 'Tokens and API keys change on every restart and differ between instances.',
        fix: 'Set BAUTA_JWT_SECRET to a random value of at least 32 characters (openssl rand -base64 48).',
      });
    } else if (estimateEntropyBits(this.cfg.jwtSecret) < 128) {
      f.push({
        id: 'jwt-secret-weak',
        level: 'critical',
        title: 'BAUTA_JWT_SECRET looks guessable',
        detail:
          'A weak HMAC secret can be brute-forced offline from any issued token, giving full service-role access.',
        fix: 'Rotate to a random secret: openssl rand -base64 48',
      });
    }

    // The legacy JWT keys: the service_role one never expires, and anyone holding it has full access.
    if (this.cfg.apiKeys.legacyEnabled) {
      f.push({
        id: 'legacy-keys-enabled',
        level: 'medium',
        title: 'The legacy JWT anon and service_role keys are enabled',
        detail:
          'The legacy service_role key is a JWT that never expires and can’t be revoked on its own: anyone who has a copy has full access until BAUTA_JWT_SECRET changes.',
        fix: 'Create publishable and secret keys (API → API keys), move your apps and servers to them, then set API_LEGACY_KEYS_ENABLED=false.',
      });
    }
    // Members without sql:owner whose read-only SQL still runs as the owner, and who can't write SQL.
    if (!this.cfg.databaseSqlUrl) {
      const devs = await this.db
        .query<{ n: number }>(
          `SELECT count(*)::int AS n FROM bauta.admin_members WHERE status = 'active' AND role NOT IN ('owner', 'admin')`,
        )
        .then((r) => r.rows[0].n)
        .catch(() => 0);
      if (devs > 0)
        f.push({
          id: 'sql-role-not-configured',
          level: this.cfg.env === 'production' ? 'medium' : 'low',
          title: 'Developers have no restricted SQL role',
          detail: `${devs} active member(s) without sql:owner: their read-only SQL runs as the database owner (which can read BautaBase's own tables), and they can't change data or schema with SQL.`,
          fix: 'Create a login role for developer SQL (CREATE ROLE bauta_sql LOGIN NOINHERIT PASSWORD …; GRANT anon, authenticated TO bauta_sql; GRANT bauta_sql TO <owner>, as a superuser) and set DATABASE_SQL_URL. See docs/deployment.md#the-sql-role-for-developers.',
        });
    }
    // Studio signed in to with the service key: no person is named in the audit log, and no MFA.
    const keySignIns = await this.db
      .query<{ n: number; last: Date | null }>(
        `SELECT count(*)::int AS n, max(at) AS last FROM bauta.audit_log
          WHERE action = 'studio.sign_in' AND detail->>'credential' = 'service_key' AND at > now() - interval '7 days'`,
      )
      .then((r) => r.rows[0])
      .catch(() => ({ n: 0, last: null }));
    if (keySignIns.n > 0) {
      f.push({
        id: 'studio-service-key-sign-in',
        level: 'medium',
        title: 'Studio was signed in to with the service key',
        detail: `${keySignIns.n} sign-in(s) with the service_role key in the last 7 days, the last at ${keySignIns.last?.toISOString()}. They act with full access and no two-factor, and the audit log can’t say which person it was.`,
        fix: 'Invite your team as members (Access → Members) and sign in with your own account; keep the service key for emergencies.',
      });
    }

    // 10. Public buckets.
    for (const b of await q(`SELECT id FROM storage.buckets WHERE public`)) {
      f.push({
        id: `public-bucket:${b.id}`,
        level: 'info',
        title: `Storage bucket "${b.id}" is public`,
        detail: 'Anyone can download every object in it without a key.',
        fix: 'Make sure no private files are uploaded to it.',
      });
    }

    // 11. Webhook SSRF protection.
    if (this.cfg.webhooks.allowPrivateNetworks) {
      f.push({
        id: 'webhooks-private-networks',
        level: 'medium',
        title: 'Webhooks may call private and internal network addresses',
        detail:
          'WEBHOOK_ALLOW_PRIVATE_NETWORKS=true disables SSRF protection: a webhook URL could target cloud metadata or internal services.',
        fix: 'Unset WEBHOOK_ALLOW_PRIVATE_NETWORKS unless webhooks must reach internal services you trust.',
      });
    }

    // 12. Phone sign-in: SMS pumping (toll fraud) exposure.
    const sms = this.cfg.auth.sms;
    if (sms.provider === 'log' && this.cfg.env === 'production') {
      f.push({
        id: 'sms-log-provider',
        level: 'high',
        title: 'SMS codes are written to the server log',
        detail:
          'SMS_PROVIDER=log prints sign-in codes in the log instead of texting them: anyone with log access can sign in as any phone user.',
        fix: 'Set SMS_PROVIDER to twilio, vonage or webhook (or none to turn phone sign-in off).',
      });
    }
    if (['twilio', 'vonage', 'webhook'].includes(sms.provider) && sms.allowedCountries.length === 0) {
      f.push({
        id: 'sms-any-country',
        level: 'low',
        title: 'SMS codes can be sent to any country',
        detail:
          'SMS pumping fraud usually targets expensive international destinations. BautaBase caps and detects it, but an allow-list removes the risk for countries you do not serve.',
        fix: 'Set AUTH_SMS_ALLOWED_COUNTRIES to the calling codes of your users, e.g. 1,44,49.',
      });
    }

    // 13. Microsoft sign-in and unverified email claims ("nOAuth").
    const az = this.cfg.auth.oauth.azure;
    if (az && ['common', 'organizations'].includes(az.tenant ?? 'common')) {
      f.push({
        id: 'azure-email-verification',
        level: 'info',
        title: 'Microsoft work accounts are linked by email only when Microsoft verified it',
        detail:
          'Any Entra tenant admin can put any email on their accounts, so BautaBase trusts a work account email only with the xms_edov claim. Without it, those users get a separate account instead of being linked.',
        fix: 'In your Entra app registration, add the optional claims "email" and "xms_edov" to the ID token.',
      });
    }

    // 14. Backups: is there a verified way back?
    const bk = this.cfg.backups;
    if (!bk.enabled || !bk.schedule) {
      f.push({
        id: 'backups-off',
        level: this.cfg.env === 'production' ? 'high' : 'low',
        title: 'Scheduled backups are off',
        detail: 'Without regular backups, a failed disk, a bad migration or a mistaken delete can lose data for good.',
        fix: 'Set BACKUP_SCHEDULE (e.g. @daily) and BACKUP_DIR on another disk or a mounted network volume.',
      });
    } else if (this.backups) {
      const s = this.backups.stats;
      const dayMs = 86_400_000;
      if (s.lastSuccessAt && Date.now() - s.lastSuccessAt > 2 * dayMs && bk.schedule === '@daily') {
        f.push({
          id: 'backup-stale',
          level: 'high',
          title: 'The last successful backup is more than two days old',
          detail: `The newest completed backup started ${new Date(s.lastSuccessAt).toISOString()}. Scheduled backups seem to be failing.`,
          fix: 'Check the Backups page in Studio and the server logs, then take a backup manually.',
        });
      }
      if (s.lastVerifyStatus === 'failed') {
        f.push({
          id: 'backup-verify-failed',
          level: 'high',
          title: 'The latest backup failed its restore test',
          detail: 'A backup that cannot be restored does not protect you. The Backups page shows what went wrong.',
          fix: 'Fix the cause, take a new backup and check that its verification passes.',
        });
      }
    }
    // Functions outside the OS sandbox (M2.8): Deno's permissions are then the only wall.
    const sb = this.functionSandbox?.();
    if (sb && !sb.active && sb.mode !== 'off') {
      f.push({
        id: 'functions-unsandboxed',
        level: this.cfg.env === 'production' ? 'high' : 'medium',
        title: 'Edge Functions run without the OS sandbox',
        detail: `Function processes are held by Deno's permissions only: ${sb.reason}. A flaw in Deno would give a function the server's files and user.`,
        fix: 'Install bubblewrap (apt-get install bubblewrap) and allow user namespaces where BautaBase runs, then restart. See docs/functions.md, "OS sandbox".',
      });
    }
    // Audit anchors (M2.9): the chains against the newest anchor, and whether anchors are being kept.
    if (this.anchors?.configured) {
      const [check] = await this.anchors.history(1, 'check').catch(() => []);
      const probs = (check?.detail?.problems as { what: string; detail: string }[] | undefined) ?? [];
      const chainProbs = probs.filter((p) => p.what !== 'lock');
      if (check?.ok === false && chainProbs.length)
        f.push({
          id: 'audit-anchor-mismatch',
          level: 'critical',
          title: 'The audit logs do not match the anchor kept outside the database',
          detail: `Checked ${new Date(check.created_at).toISOString()} against ${check.object_key}: ${chainProbs.map((p) => p.detail).join('; ')}. Someone with write access to the database may have changed or rebuilt the audit history.`,
          fix: 'Treat this as an incident: keep the bucket and a copy of the database as they are, compare the anchor with GET /sentinel/v1/audit-log/verify, and see docs/operations/disaster-recovery.md.',
        });
      const [w] = await this.anchors.history(1, 'write').catch(() => []);
      if (w && !w.ok)
        f.push({
          id: 'audit-anchors-unlocked',
          level: 'medium',
          title: 'Audit anchors are not being kept in a locked bucket',
          detail: w.error ?? 'The last anchor was written without Object Lock retention',
          fix: 'Use a bucket created with S3 Object Lock (AUDIT_ANCHOR_S3_BUCKET), with keys allowed to PutObject and PutObjectRetention. See docs/security.md, "Audit anchors".',
        });
      const sched = this.anchors.cfg().schedule;
      if (sched && w?.ok) {
        const age = Date.now() - new Date(w.created_at).getTime();
        const next = await this.anchors.nextWriteAt().catch(() => null);
        if (next && Date.now() - next.getTime() > 3 * 3_600_000)
          f.push({
            id: 'audit-anchors-stale',
            level: 'medium',
            title: 'Audit anchors are overdue',
            detail: `The last anchor was written ${Math.round(age / 3_600_000)} hours ago (AUDIT_ANCHOR_SCHEDULE ${sched}).`,
            fix: 'Check the server log for "audit anchor" errors and that the bucket is reachable.',
          });
      }
    } else if (this.cfg.env === 'production') {
      f.push({
        id: 'audit-anchors-off',
        level: 'low',
        title: 'The audit chains are not anchored outside the database',
        detail:
          'The audit logs are hash chains, but someone with write access to the database could rebuild them. An anchor in a locked bucket shows that.',
        fix: 'Set AUDIT_ANCHOR_S3_BUCKET (and its endpoint and keys) to a bucket with S3 Object Lock. See docs/security.md, "Audit anchors".',
      });
    }
    // Off-site copies read back and checked (M2.3): the latest finished check.
    if (this.offsiteVerifier?.configured) {
      const last = (await this.offsiteVerifier.history(5).catch(() => [])).find((v) => v.finished_at);
      if (last && last.ok === false) {
        const n = last.problems.length;
        f.push({
          id: 'offsite-copies-damaged',
          level: n ? 'high' : 'medium',
          title: n ? 'Off-site backup copies failed their check' : 'The off-site backup check could not finish',
          detail: n
            ? `The check on ${new Date(last.started_at).toISOString()} found ${n} problem(s), e.g. ${last.problems[0].what}: ${last.problems[0].detail}.`
            : `The check on ${new Date(last.started_at).toISOString()} stopped: ${last.error}.`,
          fix: 'Look at Backups → Off-site in Studio. Copy the affected backups again (POST /admin/v1/backups/{id}/offsite), check the bucket for lifecycle rules or deletions, then run the check again.',
        });
      }
    }
    if (bk.enabled && !bk.encryptionKey && this.cfg.env === 'production') {
      f.push({
        id: 'backups-unencrypted',
        level: 'medium',
        title: 'Backups are not encrypted',
        detail: 'Anyone who can read the backup directory can read every user, secret and file in it.',
        fix: 'Set BACKUP_ENCRYPTION_KEY to a long random passphrase and keep a copy somewhere safe: without it, backups cannot be restored.',
      });
    }

    // Point-in-time recovery: is the WAL stream alive, and is the slot not filling the database server's disk?
    const pitr = this.cfg.backups.pitr;
    const ps = this.pitr?.stats;
    if (pitr.enabled && ps) {
      if (!ps.slotActive && ps.notStreamingSince && Date.now() - ps.notStreamingSince > 5 * 60_000) {
        f.push({
          id: 'pitr-not-streaming',
          level: 'high',
          title: 'Point-in-time recovery has stopped receiving WAL',
          detail: `Changes since ${new Date(ps.notStreamingSince).toISOString()} cannot be recovered to a point in time, and the replication slot makes the database server keep WAL until streaming resumes.`,
          fix: 'Open Backups → Point-in-time recovery in Studio for the error. Usual causes: the role lacks REPLICATION, pg_hba.conf has no "replication" line, or max_wal_senders is 0.',
        });
      } else if (ps.slotActive && ps.completedBases === 0) {
        f.push({
          id: 'pitr-no-base',
          level: 'medium',
          title: 'Point-in-time recovery has no base backup yet',
          detail: 'WAL is being received, but recovery needs a base backup to start from.',
          fix: 'Take a base backup from Backups → Point-in-time recovery (one is also taken automatically).',
        });
      }
      if (ps.lastDrill === 'failed') {
        f.push({
          id: 'pitr-drill-failed',
          level: 'high',
          title: 'The latest point-in-time recovery drill failed',
          detail: 'The drill could not recover the database to a chosen moment. Studio shows the reason.',
          fix: 'Fix the cause and run the drill again until it passes.',
        });
      }
    } else if (!pitr.enabled && ps?.slotExists && !ps.slotActive) {
      f.push({
        id: 'pitr-slot-orphaned',
        level: 'high',
        title: 'An unused replication slot is keeping WAL on the database server',
        detail: `Slot ${pitr.slot} is left from point-in-time recovery, which is now off. The server keeps all WAL since then (${Math.round(ps.retainedBytes / 1048576)} MB so far) and will eventually fill its disk.`,
        fix: 'Turn PITR_ENABLED back on, or drop the slot from Backups → Point-in-time recovery (or SELECT pg_drop_replication_slot(...)).',
      });
    } else if (!pitr.enabled && bk.enabled && this.cfg.env === 'production') {
      f.push({
        id: 'pitr-off',
        level: 'low',
        title: 'Point-in-time recovery is off',
        detail: 'Daily backups can lose up to a day of changes. Point-in-time recovery can go back to any second.',
        fix: 'Set PITR_ENABLED=true (needs a database role with REPLICATION), or turn on PITR at your managed PostgreSQL provider. See docs/backups.md.',
      });
    }

    // Access tokens: credentials nobody uses, that can do everything, or that never expire, are risk
    // without benefit; tokens about to expire are about to break whatever uses them.
    const tokens = await this.db
      .query(
        `SELECT name,
                (coalesce(last_used_at, created_at) < now() - interval '90 days') AS stale,
                (full_access OR cardinality(scopes) >= $1) AS everything,
                (expires_at IS NULL) AS never,
                (expires_at < now() + interval '7 days' AND replaced_by IS NULL
                   AND last_used_at > now() - interval '30 days') AS expiring
           FROM bauta.access_tokens
          WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AND mcp_grant_id IS NULL`,
        [PERMISSIONS.length],
      )
      .catch(() => ({
        rows: [] as { name: string; stale: boolean; everything: boolean; never: boolean; expiring: boolean }[],
      }));
    const never = tokens.rows.filter((t) => t.never).map((t) => t.name);
    if (never.length) {
      f.push({
        id: 'access-tokens-never-expire',
        level: 'medium',
        title: `${never.length} access token${never.length > 1 ? 's never expire' : ' never expires'}`,
        detail: `A token that never expires keeps working wherever it leaks until someone notices: ${never.slice(0, 5).join(', ')}${never.length > 5 ? '…' : ''}.`,
        fix: 'Regenerate it with an expiry (Account → Access tokens → ⋮ → Regenerate), or limit it to known addresses.',
      });
    }
    const expiring = tokens.rows.filter((t) => t.expiring).map((t) => t.name);
    if (expiring.length) {
      f.push({
        id: 'access-tokens-expiring',
        level: 'low',
        title: `${expiring.length} access token${expiring.length > 1 ? 's' : ''} in use expire${expiring.length > 1 ? '' : 's'} within 7 days`,
        detail: `Whatever uses ${expiring.slice(0, 5).join(', ')}${expiring.length > 5 ? '…' : ''} stops working when ${expiring.length > 1 ? 'they expire' : 'it expires'}.`,
        fix: 'Regenerate the token with a grace period and update what uses it (Account → Access tokens → ⋮ → Regenerate).',
      });
    }
    const stale = tokens.rows.filter((t) => t.stale).map((t) => t.name);
    if (stale.length) {
      f.push({
        id: 'access-tokens-unused',
        level: 'low',
        title: `${stale.length} access token${stale.length > 1 ? 's have' : ' has'} not been used for 90 days`,
        detail: `Unused credentials can still leak: ${stale.slice(0, 5).join(', ')}${stale.length > 5 ? '…' : ''}.`,
        fix: 'Revoke them in Studio → Access, or with DELETE /admin/v1/tokens/{id}.',
      });
    }
    const broad = tokens.rows.filter((t) => t.everything).map((t) => t.name);
    if (broad.length) {
      f.push({
        id: 'access-tokens-all-permissions',
        level: 'medium',
        title: `${broad.length} access token${broad.length > 1 ? 's have' : ' has'} every permission`,
        detail: `A token with every permission is as dangerous as the service key if it leaks: ${broad.slice(0, 5).join(', ')}.`,
        fix: 'Give each token only what its job needs (a role such as developer or read_only, or individual permissions).',
      });
    }

    // Team members who can do everything should need more than a password.
    const noMfa = await this.db
      .query(
        `SELECT email FROM bauta.admin_members
          WHERE status = 'active' AND role IN ('owner', 'admin') AND totp_secret_enc IS NULL ORDER BY email`,
      )
      .catch(() => ({ rows: [] as { email: string }[] }));
    if (noMfa.rows.length) {
      f.push({
        id: 'members-without-mfa',
        level: this.cfg.env === 'production' ? 'high' : 'medium',
        title: `${noMfa.rows.length} owner${noMfa.rows.length > 1 ? 's or admins have' : ' or admin has'} no two-factor authentication`,
        detail: `A stolen password is enough to take over the project: ${noMfa.rows
          .slice(0, 5)
          .map((r) => r.email)
          .join(', ')}.`,
        fix: 'Set ADMIN_REQUIRE_MFA=true (the default in production), or ask them to set it up on their Account page in Studio.',
      });
    }

    // Several servers must share their security counters, or every limit is multiplied by their number.
    const co = this.coordination;
    if (co) {
      if (co.counters.store === 'memory' && co.coordinator.servers > 1) {
        f.push({
          id: 'sentinel-counters-not-shared',
          // Critical: the shared store is required once a second server runs, and the sentinel gate fails.
          level: 'critical',
          title: `${co.coordinator.servers} servers run with per-server security counters`,
          detail: `With SENTINEL_STORE=memory, each server counts on its own: rate limits, password guesses and scan detection allow ${co.coordinator.servers} times as much.`,
          fix: 'Remove SENTINEL_STORE=memory (the default, postgres, shares counters), or use SENTINEL_STORE=redis with REDIS_URL.',
        });
      }
      const err = co.counters.lastError;
      if (err && Date.now() - err.since > 60_000) {
        f.push({
          id: 'sentinel-sync-failing',
          level: 'high',
          title: 'Security counters are not being shared',
          detail: `Syncing with the ${co.counters.store} store has failed since ${new Date(err.since).toISOString()}: ${err.message}. Each server enforces only its own counts until it recovers.`,
          fix: co.counters.store === 'redis' ? 'Check that REDIS_URL is reachable.' : 'Check the database connection.',
        });
      }
    }

    // How clients reach the server: a proxy BautaBase doesn't trust, or a trust anyone can abuse.
    const px = this.sentinel.proxySummary();
    if (px.untrusted >= 20 && px.untrusted * 4 >= px.requests) {
      f.push({
        id: 'proxy-not-trusted',
        level: 'high',
        title: 'Requests come through a proxy that BautaBase does not trust',
        detail: `${px.untrusted} of ${px.requests} recent requests came from ${px.untrustedPeer} with an X-Forwarded-For header, but TRUST_PROXY is off. Every client then has the proxy's address: one client's rate limit, lockout or block applies to all of them, and the security log can't tell attackers apart.`,
        fix: `Set TRUST_PROXY to your proxy's address or range (e.g. TRUST_PROXY=${px.untrustedPeer}), or to the number of proxies in front of BautaBase (TRUST_PROXY=1).`,
      });
    }
    if (px.spoofable >= 5) {
      f.push({
        id: 'proxy-trust-spoofable',
        level: 'high',
        title: 'Clients can choose their own address',
        detail: `TRUST_PROXY=true believes X-Forwarded-For from anyone, and ${px.spoofable} recent requests reached BautaBase from public addresses (e.g. ${px.spoofablePeer}) with that header. A client can send a new made-up address with each request and escape rate limits, lockouts and blocks.`,
        fix: 'Set TRUST_PROXY to your proxy addresses or ranges (e.g. TRUST_PROXY=10.0.0.0/8) or to a hop count (TRUST_PROXY=1), or set TRUST_PROXY_SECRET and have your proxy send it in X-Bauta-Proxy-Secret, or make sure only your proxy can reach the server.',
      });
    }

    // Uploaded files: content checks and the virus scan.
    const up = this.uploads;
    if (this.cfg.sentinel.uploads.checks === 'off') {
      f.push({
        id: 'upload-checks-off',
        level: 'medium',
        title: 'Uploaded files are not checked',
        detail:
          'SENTINEL_UPLOAD_CHECKS=off: programs disguised as images or documents, and web pages disguised as images, are stored and served.',
        fix: 'Unset SENTINEL_UPLOAD_CHECKS (the default, block), or set it to detect to log them without refusing.',
      });
    }
    if (this.cfg.sentinel.uploads.clamav && up) {
      const recent = up.lastScanError && Date.now() - up.lastScanError.at < 3600_000 ? up.lastScanError : null;
      const alive = await up.ping();
      if (!alive || recent) {
        const allow = this.cfg.sentinel.uploads.clamavOnError === 'allow';
        f.push({
          id: 'virus-scan-unavailable',
          level: allow ? 'high' : 'medium',
          title: alive ? 'Some uploads could not be scanned for viruses' : 'The virus scanner is not answering',
          detail: `${alive ? recent!.message : `ClamAV at ${this.cfg.sentinel.uploads.clamav} did not answer PING`}. ${allow ? 'Files are stored without a scan meanwhile (SENTINEL_CLAMAV_ON_ERROR=allow).' : 'Uploads are refused meanwhile (SENTINEL_CLAMAV_ON_ERROR=reject).'}`,
          fix: 'Check that clamd is running and reachable at SENTINEL_CLAMAV, and that SENTINEL_CLAMAV_MAX_BYTES is no larger than its StreamMaxLength.',
        });
      }
    } else if (!this.cfg.sentinel.uploads.clamav && this.cfg.env === 'production') {
      f.push({
        id: 'no-virus-scan',
        level: 'low',
        title: 'Uploaded files are not scanned for viruses',
        detail:
          'Content checks catch disguised programs and pages, but not malware in documents, archives or real programs.',
        fix: 'Run ClamAV (clamd) next to BautaBase and set SENTINEL_CLAMAV=host:3310.',
      });
    }
    if (this.cfg.sentinel.largeBodies === 'inspect' && this.sentinel.largeBodies > 0) {
      f.push({
        id: 'large-bodies-partly-inspected',
        level: 'info',
        title: `${this.sentinel.largeBodies} request bod${this.sentinel.largeBodies === 1 ? 'y was' : 'ies were'} only partly inspected`,
        detail: `They were longer than SENTINEL_INSPECT_BYTES (${this.cfg.sentinel.inspectBytes} bytes): their start and end were inspected, the middle was not.`,
        fix: 'Raise SENTINEL_INSPECT_BYTES, or set SENTINEL_LARGE_BODIES=reject to refuse bodies that can’t be inspected whole.',
      });
    }

    // 15. Sentinel configuration.
    if (!this.cfg.sentinel.enabled) {
      f.push({
        id: 'sentinel-disabled',
        level: 'high',
        title: 'Sentinel is disabled',
        detail: 'No WAF, rate limiting or brute-force protection.',
        fix: 'Unset SENTINEL_ENABLED=false.',
      });
    }
    if (!this.cfg.sentinel.ruleFeedUrl) {
      f.push({
        id: 'no-rule-feed',
        level: 'low',
        title: 'No attack-signature feed configured',
        detail: 'Only the bundled and custom rules are used; new attack tricks arrive only when you upgrade.',
        fix: 'Set SENTINEL_RULE_FEED_URL and SENTINEL_RULE_FEED_PUBLIC_KEY to a signed rule feed you trust.',
      });
    } else {
      const feed = this.sentinel.feedHealth();
      if (feed.status === 'failing')
        f.push({
          id: 'rule-feed-error',
          level: 'medium',
          title: 'Rule feed update is failing',
          detail: `${feed.error ?? 'unknown error'} (${feed.consecutive_failures} failed check${feed.consecutive_failures === 1 ? '' : 's'} in a row)`,
          fix: 'Check the feed URL and key.',
        });
      else if (feed.status === 'stale')
        f.push({
          id: 'rule-feed-stale',
          level: 'medium',
          title: 'Attack signatures are out of date',
          detail: feed.last_success_at
            ? `The rule feed was last checked successfully ${Math.round((feed.age_seconds ?? 0) / 3600)} hours ago.`
            : 'The rule feed has never been checked successfully.',
          fix: 'Check that this server can reach the feed URL; signatures update on the next successful check.',
        });
    }

    // 18. Database connection encryption (design 12).
    const tls = await tlsStatus(this.db, this.cfg.databaseUrl).catch(() => null);
    if (tls && !tls.connection.encrypted && !tls.connection.local)
      f.push({
        id: 'database-no-tls',
        level: this.cfg.env === 'production' ? 'high' : 'medium',
        title: 'The database connection is not encrypted',
        detail: `Bauta reaches the database at ${tls.connection.host} without TLS; queries, rows and credentials cross the network in clear text.`,
        fix: 'Enable ssl on the database server, add sslmode=verify-full (and sslrootcert=<CA file>) to DATABASE_URL, and set DATABASE_REQUIRE_TLS=true.',
      });

    // 17. Rule coverage (design 12): the attack corpus must be detected and benign traffic let through.
    const coverage = runCoverage(
      this.sentinel.allRules,
      (id) => this.sentinel.modeOf(id),
      this.cfg.sentinel.blockScore,
    );
    if (coverage.missed.length)
      f.push({
        id: 'coverage-gap',
        level: 'medium',
        title: `${coverage.missed.length} known attack sample${coverage.missed.length === 1 ? ' is' : 's are'} no longer detected`,
        detail: `Not enforced: ${[...new Set(coverage.missed.map((m) => m.expected_rule ?? m.category))].join(', ')} (rule switched off, in observe mode, or overridden).`,
        fix: 'Review rule modes and custom overrides in Studio → Security → Rules, or accept the gap deliberately.',
      });
    if (coverage.false_positives.length)
      f.push({
        id: 'coverage-false-positive',
        level: 'medium',
        title: 'Rules block known-good requests',
        detail: coverage.false_positives.map((x) => `${x.rules.join('+')} (score ${x.score})`).join('; '),
        fix: 'Narrow the custom rule that matches ordinary traffic, or lower its severity.',
      });

    // 16. Configuration drift, CORS and function egress (design 11).
    if (this.drift) {
      const drift = await this.drift.drift().catch(() => null);
      if (drift === null) {
        if (this.cfg.env === 'production')
          f.push({
            id: 'no-security-baseline',
            level: 'low',
            title: 'No approved security configuration',
            detail: 'Without a baseline, changes to security settings between deployments go unnoticed.',
            fix: 'Review the settings in Studio → Security → Configuration and approve them as the baseline.',
          });
      } else if (drift.length) {
        f.push({
          id: 'config-drift',
          level: 'high',
          title: `${drift.length} security setting${drift.length === 1 ? '' : 's'} changed since approval`,
          detail: drift
            .map((d) => `${d.setting}: ${JSON.stringify(d.approved ?? null)} → ${JSON.stringify(d.current ?? null)}`)
            .join('; '),
          fix: 'Restore the approved settings, or review the change and approve the new configuration.',
        });
      }
    }
    if (this.cfg.env === 'production' && this.cfg.corsOrigins.includes('*')) {
      f.push({
        id: 'cors-wildcard',
        level: 'medium',
        title: 'Any website can call the API from a visitor’s browser',
        detail: 'CORS_ORIGINS is *, so scripts on any site may send requests with a signed-in user’s token.',
        fix: 'Set CORS_ORIGINS to your app’s origins, e.g. https://app.example.com,https://admin.example.com.',
      });
    }
    if (this.cfg.env === 'production' && this.cfg.functions.defaultOutbound === 'any') {
      f.push({
        id: 'functions-open-egress',
        level: 'medium',
        title: 'Edge Functions may call any public host',
        detail: 'Functions without allowed_hosts can send data anywhere on the internet.',
        fix: 'Set FUNCTIONS_DEFAULT_OUTBOUND=none and list allowed_hosts on the functions that need to call out.',
      });
    }

    f.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
    this.lastFindings = f;
    this.lastRunAt = new Date();
    return f;
  }

  /**
   * Summarize recent attack traffic: what is being tried, by whom, what is
   * new compared with the previous period, and what to do about it.
   */
  async threatReport(hours = 24) {
    const rows = (sql: string) => this.db.query(sql, [hours]).then((r) => r.rows);
    const [byCategory, topIps, topRules, newCategories, totals] = await Promise.all([
      rows(`SELECT coalesce(category, kind) AS category, count(*)::int AS events, count(DISTINCT ip)::int AS ips
              FROM sentinel.events WHERE at > now() - make_interval(hours => $1) AND severity >= 2
             GROUP BY 1 ORDER BY 2 DESC`),
      rows(`SELECT ip, count(*)::int AS events, max(severity) AS max_severity, array_agg(DISTINCT kind) AS kinds
              FROM sentinel.events WHERE at > now() - make_interval(hours => $1) AND ip <> '-' AND severity >= 2
             GROUP BY ip ORDER BY 2 DESC LIMIT 20`),
      rows(`SELECT rule_id, count(*)::int AS hits FROM sentinel.events
             WHERE at > now() - make_interval(hours => $1) AND rule_id IS NOT NULL
             GROUP BY 1 ORDER BY 2 DESC LIMIT 20`),
      // Techniques seen in this period that were never seen in the 30 days before it.
      rows(`SELECT DISTINCT coalesce(category, kind) AS category FROM sentinel.events
             WHERE at > now() - make_interval(hours => $1) AND severity >= 2
            EXCEPT
            SELECT DISTINCT coalesce(category, kind) FROM sentinel.events
             WHERE at <= now() - make_interval(hours => $1) AND at > now() - interval '30 days' AND severity >= 2`),
      rows(`SELECT count(*)::int AS events,
                   count(*) FILTER (WHERE kind = 'waf_block')::int AS waf_blocks,
                   count(*) FILTER (WHERE kind = 'ip_blocked')::int AS ip_blocks,
                   count(*) FILTER (WHERE kind = 'login_failed')::int AS login_failures,
                   count(*) FILTER (WHERE kind IN ('upload_blocked', 'malware_detected'))::int AS uploads_refused
              FROM sentinel.events WHERE at > now() - make_interval(hours => $1)`),
    ]);

    const ruleById = new Map(this.sentinel.rules.map((r) => [r.id, r]));
    const recommendations: string[] = [];
    for (const r of topRules) {
      const rule = ruleById.get(r.rule_id);
      if (rule?.mitigation) recommendations.push(`[${rule.category}] ${rule.mitigation}`);
    }
    const kinds = new Set(byCategory.map((c) => c.category));
    if (kinds.has('login_failed') || kinds.has('account_locked')) {
      recommendations.push(
        '[credentials] Password guessing observed: enforce long passwords and consider adding MFA / magic links for users.',
      );
    }
    if (kinds.has('recon'))
      recommendations.push(
        '[recon] Scanners are mapping your API: keep it behind a CDN/WAF and never leave debug endpoints exposed.',
      );
    if (kinds.has('malware_detected'))
      recommendations.push(
        '[malware] Files with malware were uploaded and refused. Find the accounts behind them in the security log, and check that buckets accept only the types your app needs (allowed MIME types).',
      );
    if (kinds.has('upload_blocked'))
      recommendations.push(
        '[uploads] Programs or pages disguised as other files were uploaded and refused. Limit each bucket to the types your app needs, and serve user files from a separate domain.',
      );
    if (kinds.has('token_reuse'))
      recommendations.push(
        '[session] Refresh-token replay detected — a token was likely stolen. Ask affected users to sign out everywhere and review XSS exposure in your frontend.',
      );
    if (kinds.has('sms_pumping'))
      recommendations.push(
        '[sms_pumping] Someone is triggering SMS codes to many numbers (toll fraud). Set AUTH_SMS_ALLOWED_COUNTRIES, lower AUTH_SMS_MAX_PER_HOUR, and check your SMS provider bill and geo-permissions.',
      );
    if (kinds.has('passkey'))
      recommendations.push(
        '[passkey] Passkey attacks observed (wrong origin, replay or a cloned key). Check AUTH_PASSKEY_ORIGINS lists only your own sites; a cloned key means that user should remove it and register a new one.',
      );
    if (kinds.has('oidc'))
      recommendations.push(
        '[oidc] Forged, misdirected or replayed ID tokens were rejected. Someone may be trying to sign in with tokens issued to another app; check AUTH_*_EXTRA_CLIENT_IDS lists only your own apps.',
      );
    if (kinds.has('auth_bypass') || kinds.has('token_guessing'))
      recommendations.push(
        '[tokens] Forged/guessed tokens observed: make sure BAUTA_JWT_SECRET is long and random; rotate it if it was ever committed.',
      );

    const posture = this.lastFindings.filter((x) => x.level !== 'info');
    const coordination = this.coordination
      ? {
          store: this.coordination.counters.store,
          servers: await this.coordination.coordinator.nodes().catch(() => []),
          listener_connected: this.coordination.coordinator.connected,
          last_sync_at: this.coordination.counters.lastSyncAt
            ? new Date(this.coordination.counters.lastSyncAt).toISOString()
            : null,
          sync_error: this.coordination.counters.lastError?.message ?? null,
        }
      : null;
    return {
      coordination,
      window_hours: hours,
      generated_at: new Date().toISOString(),
      totals: totals[0],
      new_techniques: newCategories.map((c) => c.category),
      by_category: byCategory,
      top_attackers: topIps,
      top_rules: topRules,
      active_blocks: this.sentinel.listBlocks(),
      rules: {
        total: this.sentinel.rules.length,
        feed_version: this.sentinel.feedVersion,
        feed_checked_at: this.sentinel.feedCheckedAt,
      },
      recommendations: [...new Set(recommendations)],
      posture: { checked_at: this.lastRunAt, findings: posture },
    };
  }
}

function quoteIdent(s: string) {
  return /^[a-z_][a-z0-9_]*$/.test(s) ? s : '"' + s.replace(/"/g, '""') + '"';
}

/** Rough entropy estimate: length x log2(alphabet size actually used). */
export function estimateEntropyBits(s: string): number {
  let pool = 0;
  if (/[a-z]/.test(s)) pool += 26;
  if (/[A-Z]/.test(s)) pool += 26;
  if (/[0-9]/.test(s)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(s)) pool += 32;
  const unique = new Set(s).size;
  return Math.min(s.length, unique * 2) * Math.log2(Math.max(pool, 2));
}
