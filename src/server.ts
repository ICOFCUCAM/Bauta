import { allowlist } from './net/allowlist.js';
import { logsRoutes } from './observability/logs-routes.js';
import { PgLogCollector } from './observability/pglogs.js';
import { SqlCron, databaseDepthRoutes } from './schema/database-depth.js';
import { wrapperRoutes } from './schema/wrappers.js';
import { StripeSync, stripeSyncRoutes } from './integrations/stripe-sync.js';
import { GitHubConnection, githubRoutes } from './integrations/github.js';
import { PipelineManager, pipelineRoutes } from './pipelines/index.js';
import { ReplicaSet, replicaRoutes } from './db/replicas.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import { vaultSettings, type Config } from './config.js';
import { apiLoginProblem, authScope, Database, setupSqlLogin } from './db/index.js';
import { Jwt } from './auth/jwt.js';
import { SchemaCache } from './rest/schema.js';
import { Sentinel } from './sentinel/index.js';
import { Auditor } from './sentinel/auditor.js';
import { UploadInspector } from './sentinel/uploads.js';
import { ApiError } from './rest/query.js';
import { authRoutes } from './auth/routes.js';
import { DeviceTrust, deviceRoutes } from './auth/devices.js';
import { RiskEngine, riskRoutes } from './auth/risk.js';
import { mfaRoutes, registerPreviousSecret } from './auth/mfa.js';
import { Pooler } from './pooler/index.js';
import { Failover, failoverRoutes, resolvePrimary } from './db/failover.js';
import { BranchScopes, branchSwitcher } from './branches/scope.js';
import { poolerRoutes } from './pooler/routes.js';
import { PgUpgrader } from './ops/pg-upgrade.js';
import { pgUpgradeRoutes } from './ops/pg-upgrade-routes.js';
import { oauthRoutes } from './auth/oauth.js';
import { ApiKeyStore } from './admin/api-keys.js';
import { ProjectWebhooks, projectWebhookRoutes } from './admin/project-webhooks.js';
import { oauthServerRoutes } from './auth/oauth-server.js';
import { web3Grant } from './auth/web3.js';
import { ssoRoutes } from './auth/sso.js';
import { sealPlainWebhookSecrets, WebhookWorker, webhookRoutes } from './webhooks/index.js';
import { adminRoutes } from './admin/routes.js';
import { SettingsStore } from './settings/store.js';
import { advisorRoutes } from './schema/advisor-routes.js';
import { settingsRoutes } from './settings/routes.js';
import { studioRoutes } from './studio/serve.js';
import { AuthHooks } from './auth/hooks.js';
import { SecurityNotices } from './auth/notices.js';
import { authSecurityRoutes } from './auth/admin-security.js';
import { authImportRoutes } from './auth/import-supabase.js';
import { dataSubjectRoutes } from './auth/data-subject.js';
import { Retention, s3ArchiveCopy } from './ops/retention.js';
import { AuditSigner } from './sentinel/audit-proof.js';
import { DriftDetector } from './sentinel/drift.js';
import { securityConfigRoutes } from './sentinel/config-routes.js';
import { KeyRing, RevokedSessions } from './auth/keys.js';
import { publicUser } from './auth/users.js';
import { siteRoutes } from './site/serve.js';
import { FunctionRuntime } from './functions/runtime.js';
import { functionRoutes } from './functions/routes.js';
import type { FunctionScheduler } from './functions/scheduler.js';
import { ImageService } from './images/service.js';
import { imageRoutes } from './images/routes.js';
import { SessionService } from './auth/session.js';
import { SmsSender } from './auth/sms.js';
import { BackupService } from './backup/service.js';
import { backupRoutes } from './backup/routes.js';
import { PitrService } from './backup/pitr.js';
import { passkeyRoutes } from './auth/passkeys.js';
import { OneTimeTokens } from './auth/otp.js';
import { Mailer } from './auth/mailer.js';
import { PrivilegedAccess, privilegedRoutes } from './admin/privileged.js';
import { customRoleRoutes, loadCustomRoles } from './admin/custom-roles.js';
import { orgRoutes } from './admin/org.js';
import { deploymentRoutes } from './admin/deployments.js';
import { WorkflowEngine, workflowRoutes } from './workflows/index.js';
import { restRoutes } from './rest/routes.js';
import { storageRoutes } from './storage/routes.js';
import { securityOperationsRoutes } from './sentinel/operations.js';
import { sentinelRoutes } from './sentinel/routes.js';
import { Realtime } from './realtime/index.js';
import { Metrics } from './metrics.js';
import { claimsFor, requireService, type Ctx } from './context.js';
import { registerIdentityLimits } from './sentinel/identity-limits.js';
import { AccessService, adminTokenOf, claimsForActor, isAdminToken, policyFor } from './admin/access.js';
import { useStudioCookie } from './admin/studio-cookie.js';
import { MemberService } from './admin/members.js';
import { createBackend } from './storage/backends.js';
import { StorageEngine } from './storage/engine.js';
import { UploadStore } from './storage/uploads.js';
import { TUS_HEADERS, tusRoutes } from './storage/tus.js';
import { s3KeyRoutes, s3Routes } from './storage/s3-api.js';
import { StorageKeyRing, storageKeyRoutes } from './storage/signing-keys.js';
import { VectorStore, vectorRoutes } from './storage/vectors.js';
import { EmbeddingWorker, SearchIndexes, embeddingRoutes } from './search/embeddings.js';
import { IcebergCatalog, icebergRoutes } from './storage/iceberg.js';
import { CdnPurger, LifecycleRunner, ReplicationWorker, replicaBackend } from './storage/workers.js';
import { StorageLog } from './storage/logs.js';
import { DownloadLog } from './storage/downloads.js';
import { Quarantine } from './storage/quarantine.js';
import { Importer } from './storage/import.js';
import { guardedFetch } from './storage/outbound.js';
import { redact, Telemetry } from './observability/telemetry.js';
import { MetricsSampler } from './observability/sampler.js';
import { baselineRoutes, detectAnomalies } from './observability/baselines.js';
import { AlertEngine } from './observability/alerts.js';
import { DrainShipper } from './observability/drains.js';
import { observabilityRoutes } from './observability/routes.js';
import { databaseRoutes } from './schema/routes.js';
import { Advisor } from './schema/advisor.js';
import { connectRoutes } from './admin/connect.js';
import { snippetRoutes } from './admin/snippets.js';
import { notebookRoutes } from './admin/notebooks.js';
import { Assistant } from './ai/assistant.js';
import { aiRoutes } from './ai/routes.js';
import { mcpRoutes } from './mcp/server.js';
import { graphqlRoutes } from './graphql/routes.js';
import { Branches } from './branches/service.js';
import { branchRoutes } from './branches/routes.js';
import { BranchAssets } from './branches/assets.js';
import { vaultQueueRoutes } from './admin/vault-queues.js';
import { diagnose } from './ops/diagnostics.js';
import { storageAdminRoutes } from './storage/admin.js';
import { BucketCors, decodedPath } from './storage/cors.js';
import { MediaTools } from './images/video.js';
import { Presets } from './images/routes.js';
import path from 'node:path';
import { Coordinator, Leader } from './coordination.js';
import {
  MemoryBackend,
  PostgresBackend,
  RedisBackend,
  SharedCounters,
  type CounterBackend,
} from './sentinel/counters.js';
import { memberRoutes } from './admin/member-routes.js';
import { secretScanningRoutes } from './admin/secret-scanning.js';
import { memberSsoRoutes } from './admin/member-sso.js';
import { scimRoutes } from './admin/scim.js';
import { cliLoginRoutes } from './admin/cli-login.js';
import { mcpOAuthRoutes } from './mcp/oauth.js';
import { LicenceService } from './licensing/service.js';
import { licenceRoutes } from './licensing/routes.js';
import { SentinelLicence } from './licensing/sentinel.js';
import { projectRoutes } from './admin/project.js';
import { projectsRoutes } from './admin/projects.js';
import { openApiSpec } from './openapi.js';
import { openApiPath, validatedBodies } from './openapi-validation.js';
import { Enforcer } from './opalava/enforce.js';
import { OpalavaConnector } from './opalava/connector.js';
import { opalavaRoutes } from './opalava/routes.js';
import { complianceRoutes } from './compliance/routes.js';
import { runGates } from './ops/gates.js';
import { resealFunctionSecrets } from './functions/secret-key.js';
import { sealAuthAudit } from './auth/audit-chain.js';
import { queueMinute } from './admin/queue-policies.js';
import { SloService } from './observability/slos.js';
import { ErrorTracker } from './observability/errors.js';
import { OtlpTraceExporter } from './observability/otlp-traces.js';
import { ApiBreakdown } from './observability/breakdown.js';
import { errorRoutes } from './observability/error-routes.js';
import { sloRoutes } from './observability/slo-routes.js';
import { AuditAnchors } from './sentinel/audit-anchor.js';
import { anchorRoutes } from './sentinel/anchor-routes.js';
import { OffsiteVerifier } from './backup/offsite-verify.js';
import { scheduleRoutes } from './admin/schedules.js';
import { VERSION } from './version.js';

export { VERSION };

export interface Server {
  app: FastifyInstance;
  ctx: Ctx;
  /** Every registered route as "METHOD /path" (used to keep the OpenAPI document complete). */
  routes: string[];
  webhooks: WebhookWorker;
  projectWebhooks: ProjectWebhooks;
  /** Vector buckets (gap batch 8). */
  vectors: VectorStore;
  pipelines: PipelineManager;
  /** The built-in connection pooler: `start()` listens on its ports (src/index.ts does). */
  pooler: Pooler;
  images: ImageService;
  realtime: Realtime;
  scheduler: FunctionScheduler;
  workflows: WorkflowEngine;
  sqlCron: SqlCron;
  backups: BackupService;
  pitr: PitrService;
  functions: FunctionRuntime;
  storage: StorageEngine;
  uploads: UploadStore;
  lifecycle: LifecycleRunner;
  replication: ReplicationWorker | null;
  cdn: CdnPurger;
  storageLog: StorageLog;
  downloads: DownloadLog;
  importer: Importer;
  telemetry: Telemetry;
  sampler: MetricsSampler;
  alerts: AlertEngine;
  /** SLOs and error budgets (M3.1). */
  slos: SloService;
  /** OTLP trace export (M3.4). */
  otlp: OtlpTraceExporter;
  drains: DrainShipper;
  advisor: Advisor;
  branches: Branches;
  licences: LicenceService;
  sentinelLicence: SentinelLicence;
  /** With several servers: the one that runs the once-only jobs (src/coordination.ts). */
  leader: Leader;
  /** The OPALAVA connector (off until an owner connects). */
  opalava: OpalavaConnector;
  close(): Promise<void>;
}

/** Map Postgres errors to HTTP without leaking internals. */
function pgStatus(code: string): [number, string] | undefined {
  // Retention locks on stored files (storage.enforce_retention).
  if (code === 'SL423') return [423, 'The object is locked by its retention settings'];
  if (code === '42501') return [403, 'Permission denied (row level security or missing grant)'];
  // A function that writes, called with GET (which runs read-only, as in PostgREST): use POST.
  if (code === '25006') return [405, 'This function changes data: call it with POST'];
  if (code === '23505') return [409, 'Duplicate key'];
  if (code === '23503') return [409, 'Foreign key violation'];
  if (code === '23502') return [400, 'A required column is missing'];
  if (code === '23514') return [400, 'Check constraint violated'];
  if (code === '428C9') return [400, 'This column is generated and cannot be written'];
  if (code === '22P02' || code === '22007' || code === '22008' || code === '22003') {
    return [400, 'Invalid value for column type'];
  }
  if (code === '57014') return [504, 'Query timed out'];
  if (code === '42883') return [400, 'Operator or function not supported for this column type'];
  if (code?.startsWith('P0')) return [400, 'Raised by database function'];
  return undefined;
}

/** PostgREST's error codes for the equivalent BautaBase errors, for Supabase clients (design 10). */
const POSTGREST_CODES: Record<string, string> = {
  not_single: 'PGRST116',
  unknown_relation: 'PGRST205',
  unknown_function: 'PGRST202',
  unknown_relationship: 'PGRST200',
  ambiguous_relationship: 'PGRST201',
  unknown_column: '42703',
  unknown_schema: 'PGRST106',
  missing_filter: '21000',
  invalid_range: 'PGRST103',
  range_not_satisfiable: 'PGRST103',
};

/** Credentials in query parameters never reach the logs (the same list as the request log's). */
export const redactUrl = redact;

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;
/** What maintenance mode pauses: the app-facing APIs (Studio, /admin and health checks stay up). */
const APP_PATHS = /^\/(rest|auth|storage|realtime|functions|graphql)\/v1(\/|$)/;

export async function createServer(cfg: Config, opts: { logger?: boolean } = {}): Promise<Server> {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : {
            level: cfg.logLevel,
            redact: ['req.headers.authorization', 'req.headers.apikey', 'req.headers.cookie'],
            serializers: {
              req: (req: FastifyRequest) => ({
                method: req.method,
                url: redactUrl(req.url),
                ip: req.ip,
              }),
            },
          },
    // A hop count trusts that many proxies nearest to BautaBase (the types take it as a function).
    trustProxy:
      typeof cfg.sentinel.trustProxy === 'number'
        ? (
            (hops: number) => (_addr: string, i: number) =>
              i < hops
          )(cfg.sentinel.trustProxy)
        : cfg.sentinel.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
    // Body schemas (openapi-validation.ts) only check: no coercion, no defaults, nothing removed.
    ajv: { customOptions: { coerceTypes: false, useDefaults: false, removeAdditional: false, strict: false } },
    // Reject __proto__ / constructor.prototype keys outright.
    onProtoPoisoning: 'error',
    onConstructorPoisoning: 'error',
    // Honour a well-formed upstream request id so logs correlate across services.
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
    },
  });

  // Studio's member session comes in an HttpOnly cookie; it becomes the request's credential only with
  // Studio's own header (M1.14). Not in the CORS allow-list, so other sites can't send it.
  app.addHook('onRequest', (req, _reply, done) => {
    useStudioCookie(req);
    done();
  });

  // TRUST_PROXY_SECRET: believe forwarded addresses only from the proxy that knows the secret. This
  // hook is registered first, so nothing reads the client address before it has decided.
  if (cfg.sentinel.proxySecret) {
    const secret = Buffer.from(cfg.sentinel.proxySecret);
    app.addHook('onRequest', (req, _reply, done) => {
      const got = req.headers['x-bauta-proxy-secret'];
      const given = Buffer.from(typeof got === 'string' ? got : '');
      const ok = given.length === secret.length && timingSafeEqual(given, secret);
      delete req.headers['x-bauta-proxy-secret'];
      if (!ok)
        for (const h of [
          'x-forwarded-for',
          'x-forwarded-host',
          'x-forwarded-proto',
          'x-forwarded-port',
          'x-real-ip',
          'forwarded',
        ])
          delete req.headers[h];
      done();
    });
  }

  const routes: string[] = [];
  app.addHook('onRoute', (r) => {
    for (const m of [r.method].flat()) routes.push(`${m} ${r.url}`);
  });
  // Request bodies of the validated route groups are checked against the OpenAPI spec (M5.5).
  const bodySchemas = validatedBodies();
  app.addHook('onRoute', (r) => {
    const schema = bodySchemas.get(`${[r.method].flat()[0]} ${openApiPath(r.url)}`);
    if (schema && !r.schema?.body) r.schema = { ...r.schema, body: schema };
  });

  // JWT secret rotation: values sealed with the previous secret keep opening until re-sealed.
  registerPreviousSecret(cfg.jwtSecret, cfg.jwtSecretPrevious);
  registerPreviousSecret(cfg.vaultKey, cfg.vaultKeyPrevious);
  // Database failover: connect to the current primary (after a failover it is a former standby).
  const found = await resolvePrimary(cfg);
  if (found.moved) app.log.warn(`database failover: the primary is ${found.primary}, not DATABASE_URL's server`);
  for (const h of found.stale) app.log.error(`database failover: ${h} is an old primary; rebuild it as a standby`);
  const db = new Database(cfg.databaseUrl, cfg.dbPoolMax, vaultSettings(cfg));
  if (cfg.databaseApiUrl) {
    // The API login role connects to the same server as DATABASE_URL (after a failover, too).
    const api = new URL(cfg.databaseApiUrl);
    api.host = new URL(cfg.databaseUrl).host;
    db.useApiLogin(api.toString(), cfg.dbPoolMax);
    const problem = await apiLoginProblem(db);
    if (problem) {
      await db.close();
      throw new Error(`DATABASE_API_URL: ${problem}`);
    }
  }
  // DATABASE_REQUIRE_TLS (design 12): never run over an unencrypted database connection. Checked
  // before the migrations for the environment, and again once Studio's stored settings are in.
  const requireTls = async () => {
    if (!cfg.databaseRequireTls) return;
    const mine = await db.query(`SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`);
    if (!mine.rows[0]?.ssl) {
      await db.close();
      throw new Error(
        'DATABASE_REQUIRE_TLS is on but the database connection is not encrypted: add sslmode=verify-full (and sslrootcert) to DATABASE_URL, and enable ssl on the server',
      );
    }
  };
  await requireTls();
  const applied = await db.migrate(cfg.migrationsDir);
  for (const m of applied) app.log.info(`applied migration ${m.source}/${m.name}`);
  if (cfg.databaseSqlUrl) {
    // SQL from members without sql:owner logs in as this role (M1.13); same server as DATABASE_URL.
    const u = new URL(cfg.databaseSqlUrl);
    u.host = new URL(cfg.databaseUrl).host;
    db.useSqlLogin(u.toString());
    const problem = await setupSqlLogin(db, ['public', ...cfg.apiSchemas, ...cfg.dataApi.extraSearchPath], (m) =>
      app.log.warn(m),
    );
    if (problem) {
      await db.close();
      throw new Error(`DATABASE_SQL_URL: ${problem}`);
    }
  }
  // FUNCTION_SECRETS_KEY (M1.15): function secrets still sealed with the JWT secret or the previous
  // key are re-sealed with it before anything reads them.
  if (cfg.functionSecretsKey) {
    const r = await resealFunctionSecrets(db, cfg);
    if (r.resealed) app.log.info(`Re-sealed ${r.resealed} Edge Function secret value(s) with FUNCTION_SECRETS_KEY`);
    if (r.unreadable)
      app.log.error(
        `${r.unreadable} Edge Function secret value(s) open with no key (FUNCTION_SECRETS_KEY, FUNCTION_SECRETS_KEY_PREVIOUS or BAUTA_JWT_SECRET): set them again`,
      );
  }
  // Settings changed in Studio replace environment variables (gap batch 2): applied before anything reads them.
  const settings = new SettingsStore(db, cfg, (m) => app.log.warn(m));
  await settings.load(true);
  await requireTls();
  // Pool sizes are runtime settings (DB_POOL_MAX, AUTH_DB_POOL_MAX): apply the stored ones now.
  db.setPoolMax(cfg.dbPoolMax);
  db.setAuthPoolMax(cfg.authDbPoolMax);
  // Auth's requests run in authScope, so they use Auth's own pool when it has one.
  app.addHook('onRequest', (req, _reply, done) => {
    if (req.url.startsWith('/auth/v1/')) authScope.run(true, done);
    else done();
  });

  const metrics = new Metrics();
  const jwt = new Jwt(cfg.jwtSecret, cfg.accessTokenTtlSec, cfg.jwtSecretPrevious);
  const schema = new SchemaCache(db, [cfg.apiSchemas[0]]);
  schema.addProfiles(cfg.apiSchemas.slice(1));
  await schema.load();
  const warn = (m: string) => app.log.warn(m);
  // Sentinel's counters are shared between servers (design 03): Postgres by default, or Redis.
  let counterBackend: CounterBackend;
  if (cfg.sentinel.store === 'redis') {
    const project = decodeURIComponent(new URL(cfg.databaseUrl).pathname.slice(1)) || 'default';
    counterBackend = await RedisBackend.connect(cfg.sentinel.redisUrl!, project, warn).catch(async (e) => {
      await db.close();
      throw e;
    });
  } else counterBackend = cfg.sentinel.store === 'memory' ? new MemoryBackend() : new PostgresBackend(db);
  const counters = new SharedCounters(counterBackend, cfg.sentinel.syncMs, warn);
  const sentinel = new Sentinel(db, cfg.sentinel, warn, counters);
  const coordinator = new Coordinator(cfg.databaseUrl, db, warn, () => ({
    store: counters.store,
    syncError: counters.lastError?.message ?? null,
  }));
  sentinel.connect(coordinator);
  sentinel.onEvent = (e) => metrics.securityEvents.inc({ kind: e.kind });
  // A rejected admin token is a leaked or stale credential being tried: worth a security event.
  const access = new AccessService(db, app.log, cfg, (req, reason) =>
    sentinel.record({
      ip: req.ip,
      kind: 'admin_token_rejected',
      category: 'admin_access',
      severity: reason === 'unknown' ? 2 : 3,
      method: req.method,
      path: req.url.split('?')[0],
      detail: { reason },
    }),
  );
  sentinel.isTrustedAdmin = async (req) => {
    const auth = req.headers.authorization;
    const token = typeof auth === 'string' && /^bearer\s+/i.test(auth) ? auth.slice(7).trim() : req.headers.apikey;
    if (typeof token !== 'string') return false;
    if (isAdminToken(token)) {
      try {
        req.adminActor ??= await access.resolve(token, req);
        return true;
      } catch {
        return false;
      }
    }
    try {
      return (await jwt.verify(token)).role === 'service_role';
    } catch {
      return false;
    }
  };
  // Revoked tokens and ended sessions are forgotten on every server at once.
  access.broadcast = (m) => void coordinator.publish({ type: 'access', ...m });
  coordinator.on((m) => {
    if (m.type === 'access') access.forgetRemote(m);
  });
  // Schema changes reach every server: the one that saw the change tells the others at once, and
  // each checks every few seconds for DDL run outside BautaBase (psql, a migration tool).
  schema.onChange = () => void coordinator.publish({ type: 'schema' });
  coordinator.on((m) => {
    if (m.type === 'schema') void schema.reloadIfChanged().catch((e) => warn(`schema reload failed: ${e.message}`));
  });
  schema.watch(cfg.schemaCheckIntervalSec * 1000, (e) => warn(`schema check failed: ${(e as Error).message}`));
  await coordinator.start();
  // Counters kept per server multiply every limit by the number of servers (P16).
  if (cfg.sentinel.requireSharedStore && counters.store === 'memory' && coordinator.servers > 1) {
    await coordinator.stop().catch(() => {});
    await app.close().catch(() => {});
    await db.close().catch(() => {});
    throw new Error(
      `${coordinator.servers - 1} other server(s) of this project are running, and SENTINEL_STORE=memory keeps Sentinel's counters on each server: remove SENTINEL_STORE=memory (postgres, the default, shares them) or use SENTINEL_STORE=redis. SENTINEL_REQUIRE_SHARED_STORE=true refuses to start like this.`,
    );
  }
  // Sentinel runs on self-hosted installations only with an active licence (src/licensing/sentinel.ts);
  // read before Sentinel starts so that no request is served on a guess.
  const licences = new LicenceService(db, app.log);
  const sentinelLicence = new SentinelLicence(db, licences, app.log);
  await sentinelLicence.refresh().catch((e) => warn(`Sentinel licence check failed: ${(e as Error).message}`));
  sentinel.licence = sentinelLicence;
  sentinelLicence.onChange = () => sentinel.rebuildRules();
  await sentinel.start();
  metrics.gauge(
    'bauta_sentinel_servers',
    'Servers of this project seen in the last minute.',
    () => coordinator.servers,
  );
  metrics.gauge(
    'bauta_sentinel_sync_failures_total',
    'Failed syncs of the shared security counters since start.',
    () => counters.syncFailures,
  );
  // Where object contents live: STORAGE_DIR, or an S3-compatible bucket (design 05).
  const objectStore = createBackend(cfg);
  await objectStore.check().catch(async (e) => {
    // Release what has started, so a server that fails to start leaves no connections or timers behind.
    await sentinel.stop().catch(() => {});
    await coordinator.stop().catch(() => {});
    await app.close().catch(() => {});
    await db.close().catch(() => {});
    throw new Error(`Object storage (${objectStore.description}) is not usable: ${(e as Error).message}`);
  });
  const backups = new BackupService(cfg, db, app.log, objectStore);

  // The storage platform (design 06): one engine for every write, plus its background work.
  const storage = new StorageEngine(db, cfg, objectStore, app.log);
  // Sentinel's upload checks run on every file a client stores (content type, optional ClamAV).
  const uploadInspector = new UploadInspector(cfg.sentinel.uploads, (u, f) =>
    sentinel.record({
      ip: u.ip ?? 'internal',
      kind: f.kind,
      severity: f.severity,
      method: 'UPLOAD',
      path: `/storage/v1/object/${u.bucket}/${u.name}`,
      detail: { reason: f.reason, mime: u.mime, detected: f.detected, signature: f.signature },
    }),
  );
  uploadInspector.licensed = () => sentinelLicence.active;
  if (cfg.sentinel.enabled) storage.inspector = uploadInspector;
  // Files stored while the virus scan couldn't run are scanned again every minute.
  const rescans =
    cfg.sentinel.enabled && cfg.sentinel.uploads.clamav
      ? setInterval(
          () =>
            sentinelLicence.active &&
            void storage
              .rescanPending()
              .catch((e) => app.log.warn({ err: e }, 'rescanning files waiting for a virus scan failed')),
          60_000,
        )
      : undefined;
  rescans?.unref();
  // SENTINEL_UPLOAD_QUARANTINE: refused files are kept for review (read on each refusal).
  const quarantine = new Quarantine(db, storage);
  storage.quarantine = quarantine;
  // Download records (buckets with download_log) and Sentinel's mass-download events.
  const downloads = new DownloadLog(db, cfg, sentinel, warn);
  storage.downloads = downloads;
  const uploads = new UploadStore(db, storage, () => cfg.storage.maxResumableBytes);
  const replicaStore = replicaBackend(cfg);
  const replication = replicaStore ? new ReplicationWorker(db, objectStore, replicaStore, app.log) : null;
  if (replicaStore)
    await replicaStore
      .check()
      .catch((e) =>
        app.log.warn(
          `Storage replica (${replicaStore.description}) is not reachable yet: ${(e as Error).message}; changes are queued`,
        ),
      );
  const cdn = new CdnPurger(db, cfg.storage.cdn, app.log);
  storage.onChange((e) => replication?.enqueue(e));
  storage.onChange((e) => cdn.enqueue(e));
  const lifecycle = new LifecycleRunner(db, storage, uploads, cfg.storage.lifecycleIntervalSec, app.log);
  const storageLog = new StorageLog(db, () => cfg.storage.logRetentionDays, warn);
  const media = new MediaTools(
    cfg.storage.ffmpegPath,
    path.join(path.resolve(cfg.storageDir), '.transforms', '.media-tmp'),
    () => Math.min(cfg.storage.maxResumableBytes, 2 * 1024 ** 3),
  );
  const importer = new Importer(
    db,
    storage,
    guardedFetch(cfg.webhooks.allowPrivateNetworks, cfg.env === 'production'),
    { warn },
  );
  await importer.recover();
  const bucketCors = new BucketCors(db);
  const auditor = new Auditor(db, cfg, sentinel, warn);
  auditor.licensed = () => sentinelLicence.active;
  auditor.coordination = { counters, coordinator };
  auditor.uploads = uploadInspector;
  const pitr = new PitrService(cfg, db, app.log);
  auditor.backups = backups;
  auditor.pitr = pitr;
  metrics.gauge(
    'bauta_pitr_last_wal_timestamp_seconds',
    'When WAL was last received for point-in-time recovery (0: never or off).',
    () => Math.floor(pitr.stats.lastWalAt / 1000),
  );
  metrics.gauge(
    'bauta_pitr_streaming',
    'Whether the WAL stream for point-in-time recovery is connected (1) or not (0).',
    () => (pitr.stats.slotActive ? 1 : 0),
  );
  metrics.gauge(
    'bauta_pitr_slot_retained_bytes',
    'WAL the database server keeps for the point-in-time recovery slot (-1: no slot).',
    () => pitr.stats.retainedBytes,
  );
  metrics.gauge(
    'bauta_backup_last_success_timestamp_seconds',
    'When the last completed backup started (0: none).',
    () => Math.floor(backups.stats.lastSuccessAt / 1000),
  );
  metrics.gauge(
    'bauta_backup_last_verify_success',
    'Whether the latest verified backup passed its restore test (1), failed (0) or none was verified (-1).',
    () => backups.stats.lastVerifyOk,
  );
  metrics.gauge('bauta_backup_size_bytes', 'Size of the last completed backup.', () => backups.stats.lastSizeBytes);
  // Signing keys, instant session revocation and trusted external issuers (design 11).
  const keys = new KeyRing(db, cfg.jwtSecret);
  await keys.load();
  jwt.ring = keys;
  keys.onChange = () => void coordinator.publish({ type: 'keys' });
  const revokedSessions = new RevokedSessions(db, cfg.accessTokenTtlSec);
  await revokedSessions.start();
  jwt.revoked = revokedSessions;
  jwt.trustIssuers(cfg.auth.thirdPartyIssuers);
  // Publishable and secret API keys (gap batch 7).
  const apiKeys = new ApiKeyStore(db, cfg.jwtSecret);
  await apiKeys.load();
  await apiKeys.ensureDefault();
  jwt.apiKeys = apiKeys;
  jwt.legacyKeysEnabled = () => cfg.apiKeys.legacyEnabled;
  jwt.legacySecretUserTokens = () => cfg.apiKeys.legacySecretUserTokens;
  apiKeys.onChange = () => void coordinator.publish({ type: 'api_keys' });
  // Keys that sign storage URLs (gap batch 8).
  const storageKeys = new StorageKeyRing(db, cfg.jwtSecret);
  await storageKeys.load();
  jwt.storageKeys = storageKeys;
  storageKeys.onChange = () => void coordinator.publish({ type: 'storage_keys' });
  coordinator.on((m) => {
    if (m.type === 'storage_keys')
      void storageKeys.load().catch((e) => warn(`storage signing keys: reload failed: ${(e as Error).message}`));
    else if (m.type === 'api_keys')
      void apiKeys.load().catch((e) => warn(`api keys: reload failed: ${(e as Error).message}`));
    else if (m.type === 'keys')
      void keys.load().catch((e) => warn(`signing keys: reload failed: ${(e as Error).message}`));
    else if (m.type === 'session_revoked') revokedSessions.add(m.id);
    else if (m.type === 'settings')
      void settings.load().catch((e) => warn(`settings: reload failed: ${(e as Error).message}`));
  });
  const hooks = new AuthHooks(db, cfg.auth, guardedFetch(cfg.webhooks.allowPrivateNetworks, cfg.env === 'production'));
  const drift = new DriftDetector(db, cfg, keys);
  auditor.drift = drift;
  const retention = new Retention(db, cfg.retention, warn, {
    authAuditDays: () => cfg.auth.auditLogRetentionDays,
    signer: new AuditSigner(cfg.jwtSecret),
  });
  // Audit archives go off-site with the backups, when that is configured.
  retention.offsite = () => {
    const o = backups.offsite;
    return o ? s3ArchiveCopy(o.client, o.target.prefix, o.location) : undefined;
  };
  const sessionService = new SessionService(db, jwt, cfg);
  sessionService.beforeLogin = (user, method, ip) => hooks.beforeUserLogin(publicUser(user), method, ip);
  sessionService.accessTokenHook = (event) => hooks.customAccessToken(event);
  const mailer = new Mailer({ transport: cfg.auth.mailTransport, from: cfg.auth.mailFrom }, app.log);
  const auth = {
    sessions: sessionService,
    hooks,
    keys,
    tokens: new OneTimeTokens(cfg.auth),
    mailer,
    notices: new SecurityNotices(cfg.auth, mailer, hooks, app.log),
    sms: new SmsSender(cfg.auth.sms, app.log, sentinel),
    grants: new Map(),
  };
  auth.sms.hook = {
    configured: () => !!cfg.auth.hooks.sendSms,
    send: async (s) => void (await hooks.sendSms({ id: s.userId ?? '', phone: s.to }, s.code, s.body)),
  };
  const ctx: Ctx = {
    cfg,
    db,
    jwt,
    schema,
    sentinel,
    sentinelLicence,
    auditor,
    metrics,
    log: app.log,
    auth,
    access,
    apiKeys,
  };
  sessionService.devices = new DeviceTrust(cfg, {
    sentinel,
    notices: auth.notices,
    telemetry: () => ctx.telemetry,
    log: app.log,
  });
  const risk = new RiskEngine(ctx);
  ctx.auth.risk = risk;
  sessionService.risk = risk;
  ctx.settings = settings;
  // Services that copied settings when they started are told about changes.
  settings.onApplied = (changed) => {
    if (changed.some((k) => k === 'SMTP_URL' || k === 'MAIL_FROM'))
      auth.mailer.reconfigure({ transport: cfg.auth.mailTransport, from: cfg.auth.mailFrom });
    if (changed.includes('AUTH_THIRD_PARTY_ISSUERS')) jwt.trustIssuers(cfg.auth.thirdPartyIssuers);
    if (changed.includes('DB_POOL_MAX')) db.setPoolMax(cfg.dbPoolMax);
    if (changed.includes('AUTH_DB_POOL_MAX')) db.setAuthPoolMax(cfg.authDbPoolMax);
    if (changed.includes('BACKUP_SCHEDULE')) backups.reschedule();
    if (changed.includes('PITR_BASE_SCHEDULE')) pitr.reschedule();
    app.log.info({ keys: changed }, 'settings applied');
  };

  // Observability (design 07): the unified log, request statistics and traces. Its hooks come
  // first, so every request (refused ones included) is logged, and its trace covers every hook.
  const telemetry = new Telemetry(db, cfg.observability, warn);
  ctx.telemetry = telemetry;
  // Requests by table, credential and client (M3.5), kept like the request counts.
  const breakdown = new ApiBreakdown(db, () => cfg.observability.metricsRetentionDays);
  telemetry.breakdown = breakdown;
  // OTLP trace export (M3.4): the spans stored are also sent to an OpenTelemetry collector.
  const otlp = new OtlpTraceExporter(cfg.observability.otlpTraces, VERSION, fetch, warn);
  if (otlp.enabled) telemetry.exporter = otlp;
  otlp.start();
  const errors = new ErrorTracker(db, {
    retentionDays: () => cfg.observability.logRetentionDays,
    release: VERSION,
    node: coordinator.nodeId,
  });
  ctx.errors = errors;
  errors.onRegression = (g) =>
    telemetry.log({
      service: 'system',
      level: 'warn',
      event: 'error.regressed',
      message: `An error marked resolved happened again: ${g.title}`,
      data: { fingerprint: g.fingerprint, source: g.source },
    });
  errors.start();
  db.onQuery = (sql, ms, err) => telemetry.query(sql, ms, err);
  db.traceparent = () => {
    const t = telemetry.current();
    return t ? `00-${t.traceId}-${t.spanId}-0${t.keep ? 1 : 0}` : undefined;
  };
  app.addHook('onRequest', async (req, reply) => telemetry.beginRequest(req, reply));
  // Network restrictions (NETWORK_ALLOWLIST, changeable in Studio): addresses outside the list
  // are refused before anything else runs. Health probes stay open for load balancers.
  let allowKey = '';
  let allowed = allowlist([]);
  app.addHook('onRequest', async (req) => {
    const key = cfg.networkAllowlist.join(',');
    if (key !== allowKey) {
      allowKey = key;
      allowed = allowlist(cfg.networkAllowlist);
    }
    if (allowed.empty || allowed.allows(req.ip) || decodedPath(req.url).startsWith('/health')) return;
    throw new ApiError(403, 'Your network address is not allowed to reach this project', 'network_restricted');
  });
  app.addHook('onResponse', async (req, reply) => telemetry.endRequest(req, reply));
  const onSecurityEvent = sentinel.onEvent;
  sentinel.onEvent = (e) => {
    onSecurityEvent?.(e);
    // Sentinel events about a user raise the user's risk score (when AUTH_RISK_MODE is on).
    risk.sentinelEvent(e);
    telemetry.log({
      service: 'security',
      level: e.severity >= 4 ? 'warn' : 'info',
      event: `security.${e.kind}`,
      ip: e.ip === '-' ? null : e.ip,
      method: e.method ?? null,
      path: e.path?.slice(0, 500) ?? null,
      message: [e.kind, e.category, e.rule_id].filter(Boolean).join(' '),
      data: { severity: e.severity, ...(e.detail ?? {}) },
    });
  };

  // Admin access tokens: every request is checked against one route policy, and anything without a rule is denied.
  app.addHook('preHandler', async (req) => {
    const token = adminTokenOf(req);
    if (!token) return;
    const route = req.routeOptions.url;
    if (!route) return;
    req.adminActor ??= await access.resolve(token, req);
    const need = policyFor(req.method, route, req.body);
    if (need === 'open') return;
    if (need === undefined || need === 'deny')
      throw new ApiError(403, 'Access tokens cannot be used for this endpoint', 'token_not_allowed');
    if (!req.adminActor.permissions.has(need))
      throw new ApiError(403, `This credential lacks the ${need} permission`, 'insufficient_permission');
  });

  // Privileged access (phase B): protected operations need an approval or a break-glass, whoever calls.
  const privileged = new PrivilegedAccess(
    db,
    access,
    () => auth.mailer,
    (message, data) =>
      telemetry.log({ service: 'security', level: 'error', event: 'security.break_glass', message, data }),
    { production: cfg.env === 'production' },
  );
  app.addHook('preHandler', async (req) => privileged.enforce(ctx, req));

  // In production the service key is for servers, not for a person in a browser (M1.14, D-11): a
  // browser request to the admin API with it is refused unless a break-glass is open for it. Starting
  // the break-glass is allowed, so the alert reaches every owner. Browsers mark every request with
  // Sec-Fetch-Site (or Origin); servers, the CLI and Edge Functions don't.
  if (cfg.env === 'production')
    app.addHook('preHandler', async (req) => {
      const route = req.routeOptions.url;
      if (!route?.startsWith('/admin/v1/') || adminTokenOf(req)) return;
      if (req.headers['sec-fetch-site'] === undefined && req.headers.origin === undefined) return;
      if (route === '/admin/v1/privileged/break-glass') return;
      const c = await claimsFor(ctx, req, { optional: true }).catch(() => undefined);
      if (c?.role !== 'service_role' || req.adminActor) return;
      if (await privileged.serviceKeyGlassOpen()) return;
      throw new ApiError(
        403,
        'The service_role key can’t be used from a browser in production. Sign in to Studio as a team member, or break the glass with the key (every owner is alerted).',
        'service_key_interactive_disabled',
      );
    });

  // Request id, security headers and CORS on every response.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
    const origin = req.headers.origin;
    if (cfg.corsOrigins.includes('*')) reply.header('Access-Control-Allow-Origin', '*');
    else if (origin && cfg.corsOrigins.includes(origin)) {
      reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin');
    }
    reply.header(
      'Access-Control-Expose-Headers',
      'Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified, Location, X-Request-Id, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After, Upload-Offset, Upload-Length, Upload-Expires, Tus-Resumable, Tus-Version, Tus-Extension, Tus-Max-Size, Traceparent, Deprecation, Sunset, Link',
    );
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', reply.getHeader('X-Frame-Options') ?? 'DENY');
    reply.header('Cache-Control', reply.getHeader('Cache-Control') ?? 'no-store');
    return payload;
  });

  app.addHook('onResponse', async (req, reply) => {
    // Use the route pattern, not the raw URL, so metric cardinality stays bounded.
    const route = req.routeOptions.url ?? 'unmatched';
    metrics.httpRequests.inc({ method: req.method, route, status: String(reply.statusCode) });
    metrics.httpDuration.observe({ route }, reply.elapsedTime / 1000);
    if (cfg.storage.accessLog) storageLog.record(req, reply);
  });

  sentinel.register(app);
  // Limits by caller (M6.8): per API key, per user, per route group. Off unless configured.
  registerIdentityLimits(app, {
    limits: () => cfg.sentinel.identityLimits,
    counters,
    verify: (token) => jwt.verify(token).catch(() => null) as Promise<{ role?: string; sub?: string } | null>,
    isAdminToken,
    verifyAdminToken: async (token, req) => {
      try {
        req.adminActor ??= await access.resolve(token, req);
        return true;
      } catch {
        return false;
      }
    },
    onLimited: (req, scope) =>
      sentinel.record({
        ip: req.ip,
        kind: 'identity_rate_limited',
        severity: 2,
        method: req.method,
        path: req.url,
        detail: { scope },
      }),
  });
  // Restrictions from OPALAVA decisions (address blocks, rate limits, suspended exports): held in
  // memory on every server, nothing to check while there are none.
  const opalavaEnforcer = new Enforcer(db, counters, warn);
  opalavaEnforcer.userOf = async (req) => {
    const h = req.headers.authorization;
    if (typeof h !== 'string' || !/^bearer\s+/i.test(h)) return undefined;
    const c = await jwt.verify(h.replace(/^bearer\s+/i, '').trim(), { allowStepUp: true });
    return c.role === 'authenticated' && typeof c.sub === 'string' ? c.sub : undefined;
  };
  opalavaEnforcer.register(app);
  sessionService.mfaRequired = (id) => opalavaEnforcer.mfaRequired(id);
  coordinator.on((m) => {
    if (m.type === 'opalava')
      void opalavaEnforcer.load().catch((e) => warn(`opalava: reload failed: ${(e as Error).message}`));
  });

  // After Sentinel's checks (IP blocks, rate limits, URL rules), so that preflight requests and the
  // per-bucket CORS lookup (a database query) are not a way around them.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    // Buckets can narrow which sites may use their files from a browser (cors_origins).
    // The decoded path (preflights have no route, and the router decodes /%73torage/... too).
    if (origin && decodedPath(req.url).startsWith('/storage/v1/')) {
      const allowed = await bucketCors.allows(req.url, origin);
      if (allowed === false) reply.removeHeader('Access-Control-Allow-Origin');
      else if (allowed === true) reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin');
    }
    // During an in-place restore only health checks, Studio and the backup API answer.
    if (backups.maintenance && !/^\/(health|studio|admin\/v1\/backups)/.test(req.url)) {
      return reply
        .code(503)
        .header('Retry-After', '30')
        .send({ error: 'maintenance', message: 'A restore is in progress. Try again shortly.', request_id: req.id });
    }
    // Maintenance mode (Settings → General → Pause the project): apps get 503; administrators,
    // the service key and secret keys (checked again by each route) keep working.
    if (
      cfg.maintenance &&
      req.method !== 'OPTIONS' &&
      APP_PATHS.test(decodedPath(req.url)) &&
      (await claimsFor(ctx, req, { optional: true }).catch(() => undefined))?.role !== 'service_role'
    )
      return reply
        .code(503)
        .header('Retry-After', '300')
        .send({ error: 'project_paused', message: 'This project is paused for maintenance.', request_id: req.id });
    if (req.method === 'OPTIONS') {
      reply
        .header('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS')
        .header(
          'Access-Control-Allow-Headers',
          'authorization,apikey,content-type,prefer,accept,range,x-upsert,x-request-id,cache-control,if-none-match,if-match,if-range,upload-length,upload-metadata,upload-offset,upload-defer-length,tus-resumable,x-http-method-override,x-device-id,traceparent,tracestate',
        )
        .header('Access-Control-Max-Age', '86400');
      if (req.url.startsWith('/storage/v1/upload/resumable'))
        for (const [k, v] of Object.entries(TUS_HEADERS)) reply.header(k, v);
      return reply.code(204).send();
    }
  });

  // An empty body with Content-Type: application/json is accepted as no body (Supabase's client
  // sends that, e.g. on sign-out); anything else goes through Fastify's safe JSON parser.
  const defaultJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '' || (typeof body === 'string' && !body.trim())) return done(null, undefined);
    defaultJson(req, String(body), done);
  });

  app.setErrorHandler(
    (err: Error & { code?: string; statusCode?: number; detail?: string; hint?: string }, req, reply) => {
      // Errors carry PostgREST's fields too (code, details, hint), so Supabase clients and apps that
      // check error.code (23505, PGRST116, ...) behave the same (design 10).
      const send = (
        status: number,
        error: string,
        message: string,
        extra: { code?: string; details?: string | null; hint?: string | null } = {},
      ) =>
        reply.code(status).send({
          error,
          message,
          code: extra.code ?? POSTGREST_CODES[error] ?? error,
          details: extra.details ?? null,
          hint: extra.hint ?? null,
          request_id: req.id,
        });
      if (err instanceof ApiError) return send(err.status, err.code, err.message);
      // A body that doesn't match the OpenAPI spec (openapi-validation.ts), e.g. "url must match format \"uri\"".
      if ((err as { validation?: unknown }).validation)
        return send(400, 'validation_failed', `Invalid request body: ${err.message.replace(/^body\/?/, '').trim()}`);
      const mapped = err.code ? pgStatus(err.code) : undefined;
      if (mapped) {
        // Repeated permission errors look like someone probing RLS boundaries.
        if (mapped[0] === 403) sentinel.addReputation(req.ip, 1, 'permission denied');
        return send(mapped[0], `pg_${err.code}`, mapped[1], {
          code: err.code,
          details: err.detail ?? err.message,
          hint: err.hint ?? null,
        });
      }
      if (err.statusCode && err.statusCode < 500) return send(err.statusCode, err.code ?? 'bad_request', err.message);
      req.log.error({ err }, 'unhandled error');
      const trace = (req as typeof req & { trace?: { traceId: string } }).trace;
      errors.capture({
        source: 'server',
        message: `${err.name || 'Error'}: ${err.message}`,
        stack: err.stack,
        service: req.routeOptions?.url?.split('/')[1] ?? null,
        route: `${req.method} ${req.routeOptions?.url ?? req.url.split('?')[0]}`,
        trace_id: trace?.traceId ?? null,
        request_id: req.id,
      });
      return send(500, 'internal_error', 'Internal server error');
    },
  );

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: 'not_found', message: 'Not found', request_id: req.id }),
  );

  // A frame carries one message: room for the largest broadcast payload allowed, plus its envelope.
  await app.register(websocket, {
    options: { maxPayload: Math.max(64 * 1024, cfg.realtime.maxPayloadBytes + 16 * 1024) },
  });
  const realtime = new Realtime(ctx);
  await realtime.start();

  metrics.gauge('bauta_db_pool_total', 'Open database connections.', () => db.pool.totalCount);
  metrics.gauge('bauta_db_pool_idle', 'Idle database connections.', () => db.pool.idleCount);
  metrics.gauge('bauta_db_pool_waiting', 'Requests waiting for a database connection.', () => db.pool.waitingCount);
  metrics.gauge('bauta_realtime_connections', 'Open realtime WebSocket connections.', () => realtime.connectionCount);
  metrics.gauge('bauta_sentinel_blocked_ips', 'Currently blocked IP addresses.', () => sentinel.listBlocks().length);
  metrics.gauge('bauta_sentinel_rules', 'Active Sentinel rules.', () => sentinel.rules.length);
  metrics.gauge('bauta_uptime_seconds', 'Process uptime.', () => Math.round(process.uptime()));

  // Health: liveness says the process is up; readiness says it can serve traffic.
  // release: the deployed image tag (set by deploy init's compose file), which upgrades wait for.
  app.get('/health', async () => ({
    status: 'ok',
    version: VERSION,
    release: process.env.BAUTA_RELEASE || VERSION,
  }));
  app.get('/health/live', async () => ({ status: 'ok' }));
  const readiness = async () => {
    const checks: Record<string, boolean> = { database: false, realtime: realtime.listening };
    try {
      await db.query('SELECT 1');
      checks.database = true;
    } catch {
      /* reported below */
    }
    return checks;
  };
  app.get('/health/ready', async (_req, reply) => {
    const checks = await readiness();
    const ready = Object.values(checks).every(Boolean);
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ok' : 'unavailable', checks });
  });

  app.get('/metrics', async (req, reply) => {
    await requireService(ctx, req);
    return reply.type('text/plain; version=0.0.4').send(metrics.render());
  });

  const spec = openApiSpec();
  app.get('/openapi.json', async (_req, reply) => reply.header('Cache-Control', 'public, max-age=300').send(spec));

  authRoutes(app, ctx);
  deviceRoutes(app, ctx);
  riskRoutes(app, ctx);
  mfaRoutes(app, ctx);
  passkeyRoutes(app, ctx);
  oauthRoutes(app, ctx);
  oauthServerRoutes(app, ctx);
  web3Grant(ctx);
  ssoRoutes(app, ctx);
  webhookRoutes(app, ctx, cfg.webhooks.allowPrivateNetworks);
  const branches = new Branches(db, {
    databaseUrl: cfg.databaseUrl,
    pgBinDir: cfg.backups.pgBinDir,
    max: cfg.branches.max,
    defaultHours: cfg.branches.defaultHours,
    log: warn,
    apiSchemas: cfg.apiSchemas,
  });
  // Studio's branch switcher: the database routes follow x-bauta-branch for administrators.
  db.followsBranch = true;
  const branchScopes = new BranchScopes(branches, (database) => {
    const u = new URL(cfg.databaseUrl);
    u.pathname = `/${database}`;
    const bdb = new Database(u.toString(), 4, vaultSettings(cfg));
    const bschema = new SchemaCache(bdb, [cfg.apiSchemas[0]]);
    bschema.addProfiles(cfg.apiSchemas.slice(1));
    return { db: bdb, schema: bschema };
  });
  branches.onReplaced = (name) => branchScopes.forget(name);
  // Administrators may name a branch: by their credentials, or by the apikey Studio sends while
  // an administrator acts as one of the app's users (the request then runs as that user, on the branch).
  branchSwitcher(app, branchScopes, async (req) => {
    try {
      if ((await claimsFor(ctx, req)).role === 'service_role') return true;
    } catch {
      /* fall through to the apikey */
    }
    const key = typeof req.headers.apikey === 'string' ? req.headers.apikey : undefined;
    if (!key) return false;
    try {
      if (isAdminToken(key)) {
        // The request itself runs as the user, so the preHandler never checked this credential:
        // it must hold the permission the route needs, as if it had made the request.
        const actor = await ctx.access.resolve(key, req);
        const need = req.routeOptions.url ? policyFor(req.method, req.routeOptions.url, req.body) : undefined;
        if (need === undefined || need === 'deny') return false;
        if (need !== 'open' && !actor.permissions.has(need)) return false;
        return claimsForActor(actor).role === 'service_role';
      }
      return (await ctx.jwt.verify(key)).role === 'service_role';
    } catch {
      return false;
    }
  });
  adminRoutes(app, ctx);
  settingsRoutes(app, ctx, settings, coordinator);
  // Audit chain heads anchored in a locked bucket on AUDIT_ANCHOR_SCHEDULE (M2.9), on one server.
  const anchors = new AuditAnchors(db, new AuditSigner(cfg.jwtSecret), () => cfg.auditAnchors, app.log);
  // Off-site copies read back and checked on BACKUP_OFFSITE_VERIFY_SCHEDULE (M2.3), on one server.
  const offsiteVerifier = new OffsiteVerifier(db, backups, pitr, () => cfg.backups.offsiteVerifySchedule, app.log);
  auditor.offsiteVerifier = offsiteVerifier;
  backupRoutes(app, ctx, backups, pitr, offsiteVerifier);
  scheduleRoutes(app, ctx, { backups, pitr, offsite: offsiteVerifier, anchors });
  auditor.anchors = anchors;
  anchorRoutes(app, ctx, anchors);
  const anchorTimer = setInterval(() => {
    if (!leader.isLeader) return;
    void anchors.tick().catch((e) => warn(`audit anchor: ${(e as Error).message}`));
  }, 60_000);
  anchorTimer.unref();
  const offsiteTimer = setInterval(() => {
    if (!leader.isLeader) return;
    void offsiteVerifier.tick().catch((e) => warn(`off-site backup check: ${(e as Error).message}`));
  }, 600_000);
  offsiteTimer.unref();
  const members = new MemberService(db, cfg, access, sentinel);
  members.mailer = auth.mailer;
  memberRoutes(app, ctx, members);
  privilegedRoutes(app, ctx, privileged);
  customRoleRoutes(app, ctx);
  orgRoutes(app, ctx);
  deploymentRoutes(app, ctx, coordinator.nodeId);
  // Workflows (phase E3): function steps go through the server like any call, with the service role.
  // With legacy JWT keys turned off, the server's own secret key (the one Edge Functions get).
  const workflowService =
    cfg.apiKeys.legacyEnabled || !ctx.apiKeys ? await ctx.jwt.serviceKey : ctx.apiKeys.internal.secret;
  const workflows = new WorkflowEngine(
    ctx,
    async (name, body, extra) => {
      const r = await app.inject({
        method: 'POST',
        url: `/functions/v1/${encodeURIComponent(name)}`,
        headers: {
          ...extra,
          apikey: workflowService,
          authorization: `Bearer ${workflowService}`,
          'user-agent': 'Bauta-Workflows',
        },
        payload: body as object,
      });
      return { status: r.statusCode, body: r.body };
    },
    cfg.webhooks.allowPrivateNetworks,
  );
  workflowRoutes(app, ctx, workflows, cfg.webhooks.allowPrivateNetworks);
  workflows.start();
  await loadCustomRoles(db).catch((e) => warn(`custom roles: ${(e as Error).message}`));
  // Custom roles changed on another server reach this one within 30 seconds.
  const rolesTimer = setInterval(() => void loadCustomRoles(db).catch(() => undefined), 30_000);
  rolesTimer.unref();
  // The Auth audit trail's hash chain (0081): new entries are chained every few seconds, on any server.
  const authChainTimer = setInterval(() => void sealAuthAudit(db).catch(() => undefined), 5_000);
  authChainTimer.unref();
  secretScanningRoutes(app, ctx);
  memberSsoRoutes(app, ctx, members);
  scimRoutes(app, ctx, members);
  cliLoginRoutes(app, ctx);
  mcpOAuthRoutes(app, ctx);
  const functions = new FunctionRuntime(ctx, {
    ...cfg.functions,
    // Functions reach this API over loopback (the address this server is listening on).
    apiBase: () => {
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : cfg.port;
      return `http://127.0.0.1:${port}`;
    },
  });
  await functions.start();
  auditor.functionSandbox = () => (functions.deno ? functions.sandbox.state : null);
  const scheduler = functionRoutes(app, ctx, functions, coordinator.nodeId);
  if (cfg.functions.schedulerEnabled && functions.available) scheduler.start();
  const images = new ImageService({ storageDir: cfg.storageDir, ...cfg.images });
  if (cfg.images.enabled) imageRoutes(app, ctx, images, storage, media, new Presets(db));
  if (!functions.available) app.log.warn('Deno not found: Edge Functions are disabled');
  if (cfg.studioEnabled) studioRoutes(app);
  if (cfg.homepageEnabled) siteRoutes(app, { studio: cfg.studioEnabled, statusPage: cfg.observability.statusPage });
  // Webhooks made before signing secrets were sealed: seal them now (see migration 0076).
  const sealed = await sealPlainWebhookSecrets(ctx).catch((e) => {
    app.log.warn({ err: e }, 'could not seal plain webhook signing secrets');
    return 0;
  });
  if (sealed) app.log.info({ webhooks: sealed }, 'sealed plain webhook signing secrets');
  const webhooks = new WebhookWorker(ctx, cfg.webhooks.allowPrivateNetworks);
  webhooks.start();
  const projectWebhooks = new ProjectWebhooks(ctx, cfg.webhooks.allowPrivateNetworks);
  ctx.projectWebhooks = projectWebhooks;
  projectWebhooks.start();
  projectWebhookRoutes(app, ctx, projectWebhooks);
  restRoutes(app, ctx);
  storageRoutes(app, ctx, storage);
  tusRoutes(app, ctx, uploads, () => cfg.storage.maxResumableBytes);
  if (cfg.storage.s3Api) s3Routes(app, ctx, storage, uploads);
  s3KeyRoutes(app, ctx);
  storageKeyRoutes(app, ctx, storageKeys);
  const vectors = new VectorStore(db);
  vectorRoutes(app, ctx, vectors);
  const embeddingWorker = new EmbeddingWorker(ctx, cfg.embeddings);
  ctx.embeddings = embeddingWorker;
  embeddingRoutes(app, ctx, cfg.embeddings, embeddingWorker, new SearchIndexes(ctx));
  embeddingWorker.start();
  app.addHook('onClose', async () => embeddingWorker.stop());
  const iceberg = new IcebergCatalog(ctx, storage);
  icebergRoutes(app, ctx, iceberg);
  storageAdminRoutes(app, ctx, {
    engine: storage,
    lifecycle,
    replication,
    cdn,
    importer,
    media,
    quarantine,
    downloads,
  });
  // The Sentinel workspace's API needs the licence too (server-side, not only hidden in Studio).
  // The audit log (/sentinel/v1/audit-log…) is BautaBase's own and is always available. Callers are
  // authenticated first, so the licence state is told only to administrators.
  const ADVANCED_SENTINEL = new Set([
    'POST /sentinel/v1/rules',
    'DELETE /sentinel/v1/rules/:id',
    'POST /sentinel/v1/rules/update',
  ]);
  app.addHook('preHandler', async (req) => {
    const route = req.routeOptions.url ?? '';
    if (!route.startsWith('/sentinel/v1/') || route.startsWith('/sentinel/v1/audit-log')) return;
    await requireService(ctx, req);
    const e = sentinelLicence.current;
    if (!e.active) throw new ApiError(403, e.message, 'sentinel_unlicensed');
    if (!e.advanced && ADVANCED_SENTINEL.has(`${req.method} ${route}`))
      throw new ApiError(
        403,
        'Custom rules and the rule feed need a licence with Advanced Sentinel',
        'sentinel_advanced_unlicensed',
      );
  });
  // Before sentinelRoutes: /sentinel/v1/events/export must win over any later pattern.
  securityOperationsRoutes(app, ctx);
  sentinelRoutes(app, ctx, retention);
  const advisor = new Advisor(db, {
    intervalMs: cfg.advisor.intervalMinutes * 60_000,
    autoAnalyze: cfg.advisor.autoAnalyze,
    poolMax: cfg.dbPoolMax,
    cfg,
    // New warnings go to the log, where alert rules and drains can pick them up.
    onNew: (found) => {
      for (const f of found)
        ctx.telemetry?.log({
          service: 'system',
          level: f.level === 'info' ? 'info' : 'warn',
          event: 'advisor.finding',
          message: f.title,
          data: { kind: f.kind, category: f.category, object: f.object ?? null },
        });
    },
  });
  databaseRoutes(app, ctx, advisor);
  advisorRoutes(app, ctx, advisor);
  const sqlCron = new SqlCron(ctx);
  databaseDepthRoutes(app, ctx, sqlCron);
  wrapperRoutes(app, ctx);
  const stripeSync = new StripeSync(ctx);
  stripeSyncRoutes(app, ctx, stripeSync);
  app.addHook('onClose', async () => stripeSync.close());
  const pipelines = new PipelineManager(ctx, { catalog: iceberg, engine: storage });
  const pooler = new Pooler(cfg, db, telemetry);
  ctx.pooler = pooler;
  poolerRoutes(app, ctx);
  // Postgres major upgrades (theme 8I): a run interrupted by a restart is closed and undone first.
  const pgUpgrader = new PgUpgrader(cfg, (m) =>
    telemetry.log({ service: 'system', event: 'database.upgrade', message: m }),
  );
  void pgUpgrader.recover().catch(() => {});
  pgUpgradeRoutes(app, ctx, pgUpgrader);
  pipelineRoutes(app, ctx, pipelines);
  const failover = new Failover(ctx);
  failover.onSwitch.push(
    (url) => pooler.retarget(url),
    () => realtime.restartListener(),
  );
  failoverRoutes(app, ctx, failover);
  failover.start();
  app.addHook('onClose', async () => failover.stop());
  const replicas = new ReplicaSet(ctx);
  replicaRoutes(app, ctx, replicas);
  if (cfg.readReplicasEnabled) {
    ctx.replicas = replicas;
    replicas.start();
  }
  if (cfg.sqlCronEnabled) sqlCron.start();
  if (cfg.pipelinesEnabled) pipelines.start();
  connectRoutes(app, ctx);
  licenceRoutes(app, ctx, licences, undefined, sentinelLicence);
  projectRoutes(app, ctx, coordinator, licences);
  projectsRoutes(app, ctx);
  snippetRoutes(app, ctx);
  notebookRoutes(app, ctx);
  aiRoutes(app, ctx, new Assistant(db, cfg.ai));
  mcpRoutes(app, ctx);
  graphqlRoutes(app, ctx);
  branches.assets = new BranchAssets(db, cfg, functions, settings);
  branchRoutes(app, ctx, branches);
  const github = new GitHubConnection(ctx, branches);
  githubRoutes(app, ctx, github);
  app.addHook('onClose', async () => github.idle());
  vaultQueueRoutes(app, ctx);
  authSecurityRoutes(app, ctx);
  authImportRoutes(app, ctx);
  dataSubjectRoutes(app, ctx, storage);
  securityConfigRoutes(app, ctx, drift, retention);
  const opalava = new OpalavaConnector(ctx, {
    enforcer: opalavaEnforcer,
    coordinator,
    fetch: guardedFetch(cfg.webhooks.allowPrivateNetworks, cfg.env === 'production'),
    storage,
    quarantine,
  });
  opalava.posture = () => runGates(ctx);
  opalavaRoutes(app, ctx, opalava);
  complianceRoutes(app, ctx);
  await app.register(async (scope) => realtime.register(scope));

  // Metrics, alerts, drains, health.
  const outbound = guardedFetch(cfg.webhooks.allowPrivateNetworks, cfg.env === 'production');
  const sampler = new MetricsSampler(
    db,
    {
      nodeId: coordinator.nodeId,
      dirs: { storage: cfg.storageDir, ...(cfg.backups.enabled ? { backups: cfg.backups.dir } : {}) },
      realtime: () => ({
        connections: realtime.connectionCount,
        subscriptions: realtime.subscriptionCount,
        maxConnections: cfg.realtime.maxConnections,
      }),
      functions: () => ({ instances: functions.instanceCount }),
      pooler: () => (pooler.enabled ? pooler.stats() : null),
    },
    warn,
  );
  // SLOs and error budgets (M3.1), sampled hourly on one server into a table split by day (M3.7).
  const slos = new SloService(db, () => cfg.observability.metricsRetentionDays);
  sloRoutes(app, ctx, slos);
  app.get('/admin/v1/observability/breakdown', async (req) => {
    await requireService(ctx, req);
    const q = req.query as { by?: string; hours?: string; limit?: string };
    await telemetry.flushRollups();
    return breakdown.top(q.by ?? 'table', Number(q.hours) || 24, Number(q.limit) || 50);
  });
  app.get('/admin/v1/observability/trace-export', async (req) => {
    await requireService(ctx, req);
    return otlp.status();
  });
  errorRoutes(app, ctx, errors);
  const sloTimer = setInterval(() => {
    if (!leader.isLeader) return;
    void slos.tick().catch((e) => warn(`SLO sampling: ${(e as Error).message}`));
    void errors.maintain().catch((e) => warn(`error tracking upkeep: ${(e as Error).message}`));
    void breakdown.maintain().catch((e) => warn(`API breakdown upkeep: ${(e as Error).message}`));
  }, 300_000);
  sloTimer.unref();
  void slos.tick().catch((e) => warn(`SLO sampling: ${(e as Error).message}`));
  void errors.maintain().catch((e) => warn(`error tracking upkeep: ${(e as Error).message}`));
  void breakdown.maintain().catch((e) => warn(`API breakdown upkeep: ${(e as Error).message}`));
  const alerts = new AlertEngine(db, cfg.jwtSecret, {
    sloBurnRate: (slo, windowMin) => slos.burnRate(slo, windowMin),
    newErrorGroups: (minutes, source) => errors.newGroups(minutes, source),
    mailer: auth.mailer,
    fetch: outbound,
    log: (e) => telemetry.log({ service: 'system', ...e }),
    lastBackupAt: () => auditor.backups?.stats.lastSuccessAt ?? null,
    pitr: () => ({
      enabled: cfg.backups.pitr.enabled,
      streaming: pitr.stats.slotActive,
      retainedBytes: pitr.stats.retainedBytes,
      lastPassedDrillAt: pitr.stats.lastPassedDrillAt,
    }),
    pagerDutyUrl: cfg.observability.pagerDutyUrl,
    siteUrl: cfg.auth.externalUrl,
  });
  const drains = new DrainShipper(db, cfg.jwtSecret, outbound, warn, {
    allowPrivate: cfg.webhooks.allowPrivateNetworks,
    production: cfg.env === 'production',
    settleSeconds: cfg.observability.drainSettleSeconds,
  });
  let diagnosticsCache: { at: number; value: Awaited<ReturnType<typeof diagnose>> } | undefined;
  const cachedDiagnostics = async () => {
    if (!diagnosticsCache || Date.now() - diagnosticsCache.at > 10 * 60_000)
      diagnosticsCache = { at: Date.now(), value: await diagnose(cfg) };
    return diagnosticsCache.value;
  };
  baselineRoutes(app, ctx);
  observabilityRoutes(app, ctx, {
    alerts,
    drains,
    nodeId: coordinator.nodeId,
    allowPrivate: cfg.webhooks.allowPrivateNetworks,
    ready: readiness,
    diagnostics: cachedDiagnostics,
    health: {
      findings: () => auditor.lastFindings,
      backups: () => ({
        enabled: cfg.backups.enabled && cfg.backups.schedule !== null,
        lastSuccessAt: auditor.backups?.stats.lastSuccessAt ?? null,
        lastVerifyStatus: auditor.backups?.stats.lastVerifyStatus ?? null,
      }),
      diagnostics: cachedDiagnostics,
      failover: () => failover.health(),
    },
    probes: {
      sentinelActive: () => sentinelLicence.active,
      realtimeListening: () => realtime.listening,
      poolerEnabled: () => pooler.enabled,
      backups: () => ({
        enabled: cfg.backups.enabled && cfg.backups.schedule !== null,
        lastSuccessAt: auditor.backups?.stats.lastSuccessAt ?? null,
        lastVerifyStatus: auditor.backups?.stats.lastVerifyStatus ?? null,
      }),
      pitr: () => ({ enabled: pitr.enabled, lastWalAt: pitr.stats.lastWalAt, slotActive: pitr.stats.slotActive }),
      findings: () => auditor.lastFindings,
      opalava: () => opalava.status(),
    },
  });
  // PostgreSQL's server log in the logs explorer (service "postgres").
  const pgLogs = new PgLogCollector(db, { ...cfg.postgresLogs, log: warn });
  logsRoutes(app, ctx, pgLogs);
  pgLogs.start();
  // Retention: old log rows, spans, statistics and samples, hourly.
  const housekeeping = setInterval(() => {
    const o = cfg.observability;
    if (!leader.isLeader) return;
    void (async () => {
      await db.query(`DELETE FROM bauta.logs WHERE at < now() - make_interval(days => $1)`, [o.logRetentionDays]);
      await db.query(`DELETE FROM bauta.spans WHERE start_at < now() - make_interval(days => $1)`, [
        o.logRetentionDays,
      ]);
      await db.query(`DELETE FROM bauta.request_stats WHERE minute < now() - make_interval(days => $1)`, [
        o.metricsRetentionDays,
      ]);
      await db.query(`DELETE FROM bauta.metric_points WHERE at < now() - make_interval(days => $1)`, [
        o.metricsRetentionDays,
      ]);
      await db.query(`DELETE FROM bauta.credential_stats WHERE minute < now() - make_interval(days => $1)`, [
        o.metricsRetentionDays,
      ]);
      await db.query(`DELETE FROM bauta.behaviour_anomalies WHERE detected_at < now() - make_interval(days => $1)`, [
        o.metricsRetentionDays,
      ]);
      await db.query(
        `DELETE FROM bauta.workflow_runs WHERE status IN ('succeeded', 'failed') AND finished_at < now() - make_interval(days => $1)`,
        [o.logRetentionDays],
      );
    })().catch((e) => warn(`observability retention: ${(e as Error).message}`));
  }, 3_600_000);
  housekeeping.unref();
  // Behavioural baselines (phase C2): every 5 minutes, on one server.
  const baselines = setInterval(() => {
    if (!leader.isLeader) return;
    void telemetry
      .flushRollups()
      .then(() =>
        detectAnomalies(db, (level, message, data) =>
          telemetry.log({ service: 'security', level, event: 'security.behaviour_anomaly', message, data }),
        ),
      )
      .catch((e) => warn(`behavioural baselines: ${(e as Error).message}`));
  }, 300_000);
  baselines.unref();
  // Queue dead-letter settings and depth/age samples (M2.5): every minute, on one server.
  const queueJob = setInterval(() => {
    if (!leader.isLeader) return;
    void queueMinute(db)
      .then((r) => {
        for (const [queue, n] of Object.entries(r.moved))
          app.log.warn({ queue, dead_lettered: n }, 'queue messages moved to the dead-letter queue');
      })
      .catch((e) => warn(`queue dead-letter sweep: ${(e as Error).message}`));
  }, 60_000);
  queueJob.unref();
  // With several servers on one database, one of them runs the jobs that must run once.
  const leader = new Leader(
    () => cfg.databaseUrl,
    (m) => app.log.info(m),
  );
  const leads = () => leader.isLeader;
  retention.runsHere = leads;
  branches.runsHere = leads;
  storageLog.runsHere = leads;
  auditor.runsHere = leads;
  opalava.runsHere = leads;
  await leader.start();
  await opalavaEnforcer.start();
  opalava.start();
  telemetry.start();
  sampler.start();
  alerts.start();
  drains.start();
  advisor.start();
  branches.start();
  telemetry.log({
    service: 'system',
    event: 'system.start',
    message: `Bauta ${VERSION} started on ${coordinator.nodeId}`,
    data: { version: VERSION, node: coordinator.nodeId },
  });

  auditor.start();
  retention.start();
  risk.start();
  backups.start();
  licences.start();
  sentinelLicence.start();
  pitr.start();
  lifecycle.start();
  replication?.start();
  cdn.start();
  // Always started: STORAGE_ACCESS_LOG can be turned on in Studio, and the flush and clean-up
  // timers must run then (an empty buffer costs nothing).
  storageLog.start();
  downloads.start();

  return {
    app,
    ctx,
    routes,
    webhooks,
    projectWebhooks,
    vectors,
    pipelines,
    pooler,
    images,
    realtime,
    scheduler,
    workflows,
    sqlCron,
    functions,
    backups,
    pitr,
    storage,
    uploads,
    lifecycle,
    replication,
    cdn,
    storageLog,
    downloads,
    importer,
    telemetry,
    sampler,
    alerts,
    slos,
    otlp,
    drains,
    advisor,
    branches,
    licences,
    sentinelLicence,
    leader,
    opalava,
    async close() {
      schema.stopWatching();
      if (rescans) clearInterval(rescans);
      clearInterval(housekeeping);
      clearInterval(baselines);
      clearInterval(rolesTimer);
      clearInterval(offsiteTimer);
      clearInterval(anchorTimer);
      clearInterval(sloTimer);
      clearInterval(queueJob);
      clearInterval(authChainTimer);
      risk.stop();
      await risk.settled();
      await opalava.stop();
      opalavaEnforcer.stop();
      await leader.stop();
      await pooler.stop();
      revokedSessions.stop();
      projectWebhooks.stop();
      retention.stop();
      sampler.stop();
      pgLogs.stop();
      alerts.stop();
      advisor.stop();
      branches.stop();
      await branchScopes.close();
      drains.stop();
      await lifecycle.stop();
      replication?.stop();
      cdn.stop();
      await storageLog.stop();
      await downloads.stop();
      auditor.stop();
      backups.stop();
      licences.stop();
      sentinelLicence.stop();
      await pitr.stop();
      webhooks.stop();
      await scheduler.stop();
      await workflows.stop();
      await sqlCron.stop();
      await pipelines.stop();
      await replicas.stop();
      await realtime.stop();
      // Stop accepting requests and let the ones in flight finish, then stop what serves them:
      // stopping the function and image workers first failed in-flight invocations with a 502.
      await app.close();
      await functions.stop();
      images.stop();
      await sentinel.stop();
      await coordinator.stop();
      await telemetry.stop();
      await otlp.stop();
      await errors.stop();
      await db.close();
    },
  };
}
