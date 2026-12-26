import { branchSchema } from '../branches/scope.js';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { queryCapped } from '../db/index.js';
import { applyMigrations, checksumOf, MigrationError, MIGRATION_NAME_RE } from '../db/migrate.js';
import {
  MAX_DAYS,
  MAX_GRACE_HOURS,
  PERMISSION_GROUPS,
  PERMISSION_INFO,
  PERMISSIONS,
  customRoleNames,
  isRole,
  permissionsOf,
  ROLES,
  SERVICE_KEY_ACTOR,
  claimsForActor,
  type AdminActor,
} from './access.js';
import { ApiError } from '../rest/query.js';
import { needsNoTransaction, splitStatements } from '../schema/risk.js';
import { leakItems, raiseLeak } from './secret-scanning.js';
import { hiddenSchema, readOnlySchema, studioSchemas } from '../rest/studio-schemas.js';
import { VERSION } from '../version.js';

const MAX_SQL_LENGTH = 100_000;
const MAX_ROWS = 1000;
const DDL = /^\s*(create|alter|drop|comment|grant|revoke|truncate)\b/im;

/**
 * Administration API used by Studio. Every endpoint needs the service_role key or an access token
 * with the permission the route policy (src/admin/access.ts) assigns to it.
 */
export function adminRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, sentinel } = ctx;
  /** The schema cache: the branch's inside a request on a branch (Studio's branch switcher). */
  const schemaNow = () => branchSchema() ?? ctx.schema;

  app.get('/admin/v1/overview', async (req) => {
    await requireService(ctx, req);
    await sentinel.flush();
    const one = async (sql: string) => (await db.query(sql)).rows[0];
    const [counts, dbInfo, events, webhooks] = await Promise.all([
      one(`SELECT
             (SELECT count(*)::int FROM auth.users) AS users,
             (SELECT count(*)::int FROM auth.users WHERE created_at > now() - interval '7 days') AS users_7d,
             (SELECT count(DISTINCT family)::int FROM auth.refresh_tokens WHERE NOT revoked AND expires_at > now()) AS sessions,
             (SELECT count(*)::int FROM storage.buckets) AS buckets,
             (SELECT count(*)::int FROM storage.objects) AS objects,
             (SELECT coalesce(sum(size), 0)::bigint FROM storage.objects) AS storage_bytes`),
      one(`SELECT current_setting('server_version') AS version, pg_database_size(current_database())::bigint AS size,
                  current_database() AS name`),
      one(`SELECT count(*) FILTER (WHERE severity >= 3)::int AS serious_24h, count(*)::int AS total_24h
             FROM sentinel.events WHERE at > now() - interval '24 hours'`),
      one(`SELECT count(*)::int AS hooks,
                  (SELECT count(*)::int FROM bauta.webhook_deliveries WHERE status = 'dead') AS dead_deliveries
             FROM bauta.webhooks`),
    ]);
    const findings = ctx.auditor.lastFindings;
    return {
      version: VERSION,
      env: ctx.cfg.env,
      project_name: ctx.cfg.projectName || null,
      paused: ctx.cfg.maintenance,
      support_url: ctx.cfg.supportUrl ?? null,
      database: dbInfo,
      counts: { ...counts, tables: [...schemaNow().tables.values()].filter((t) => t.kind === 'table').length },
      // Sentinel's figures are for people with Sentinel access (owners, admins, the security role).
      security: !(req.adminActor ?? SERVICE_KEY_ACTOR).permissions.has('sentinel:read')
        ? null
        : {
            events_24h: events.total_24h,
            serious_events_24h: events.serious_24h,
            active_blocks: sentinel.listBlocks().length,
            findings: {
              critical: findings.filter((f) => f.level === 'critical').length,
              high: findings.filter((f) => f.level === 'high').length,
              medium: findings.filter((f) => f.level === 'medium').length,
            },
            last_audit: ctx.auditor.lastRunAt,
          },
      webhooks,
      backups: {
        schedule: ctx.cfg.backups.enabled ? ctx.cfg.backups.schedule : null,
        last_success_at: ctx.auditor.backups?.stats.lastSuccessAt
          ? new Date(ctx.auditor.backups.stats.lastSuccessAt).toISOString()
          : null,
        last_verify: ctx.auditor.backups?.stats.lastVerifyStatus ?? null,
      },
      auth: {
        email_confirm: ctx.cfg.auth.emailConfirm,
        anonymous: ctx.cfg.auth.anonymousEnabled,
        oauth: Object.keys(ctx.cfg.auth.oauth),
        mail: ctx.auth.mailer.mode,
      },
    };
  });

  /** The public anon key (safe to embed in apps), for the API page. */
  app.get('/admin/v1/keys', async (req) => {
    await requireService(ctx, req);
    const publishable = ctx.apiKeys
      ? (await ctx.apiKeys.list()).find((k) => k.kind === 'publishable' && !k.revoked_at)
      : undefined;
    return {
      anon_key: ctx.cfg.apiKeys.legacyEnabled ? await ctx.jwt.anonKey : null,
      publishable_key: publishable?.value ?? null,
      legacy_enabled: ctx.cfg.apiKeys.legacyEnabled,
    };
  });

  /** Publishable and secret API keys (gap batch 7). */
  app.get('/admin/v1/api-keys', async (req) => {
    await requireService(ctx, req);
    return { items: ctx.apiKeys ? await ctx.apiKeys.list() : [], legacy_enabled: ctx.cfg.apiKeys.legacyEnabled };
  });

  /**
   * The legacy service_role JWT, for owners who need it on a server (Supabase's "Reveal"). Only an
   * owner who signed in with MFA (or the service key itself); every reveal is in the audit log.
   */
  app.post('/admin/v1/api-keys/legacy/service-role', async (req) => {
    const claims = await requireService(ctx, req);
    const a = req.adminActor;
    if (a && !(a.kind === 'member' && a.member?.role === 'owner' && a.member.mfa === 'ok' && a.member.twoFactor))
      throw new ApiError(
        403,
        'Only an owner signed in with two-factor authentication can reveal this key',
        'owner_mfa_required',
      );
    if ((req.body as { confirm?: unknown } | undefined)?.confirm !== 'reveal')
      throw new ApiError(400, 'Send {"confirm": "reveal"}', 'confirmation_required');
    if (!ctx.cfg.apiKeys.legacyEnabled)
      throw new ApiError(409, 'Legacy JWT keys are turned off', 'legacy_api_keys_disabled');
    await audit(ctx, req, claims, 'api_key.reveal_service_role', 'service_role', {});
    return { service_role_key: await ctx.jwt.serviceKey };
  });

  /**
   * JWT secret rotation (item 479): where it stands. The secret itself is the root key of what
   * BautaBase seals (stored settings included), so it changes in the environment of every server;
   * re-sealing what is stored is what `rotate-jwt-secret` does, and Studio can run it too.
   */
  app.get('/admin/v1/jwt-secret', async (req) => {
    await requireService(ctx, req);
    const { pendingReseal } = await import('../ops/secret-rotation.js');
    const last = (
      await ctx.db.query(`SELECT rotated_at, grace_until, actor FROM bauta.secret_rotations ORDER BY id DESC LIMIT 1`)
    ).rows[0];
    const previous = Boolean(ctx.cfg.jwtSecretPrevious);
    return {
      previous_set: previous,
      vault_previous_set: Boolean(ctx.cfg.vaultKeyPrevious && ctx.cfg.vaultKeyPrevious !== ctx.cfg.vaultKey),
      last_rotation: last ? { rotated_at: last.rotated_at, grace_until: last.grace_until, actor: last.actor } : null,
      pending: await pendingReseal(ctx.cfg),
      grace_over: Boolean(last && new Date(last.grace_until) < new Date()),
    };
  });

  /**
   * Re-seal every stored value with the current secret: the same as `rotate-jwt-secret`. Only an
   * owner signed in with two-factor authentication (or the service key); refused without
   * {"confirm": "reseal"}; `dry_run` does it all and rolls back. In the audit log.
   */
  app.post('/admin/v1/jwt-secret/reseal', async (req) => {
    const claims = await requireService(ctx, req);
    const a = req.adminActor;
    if (a && !(a.kind === 'member' && a.member?.role === 'owner' && a.member.mfa === 'ok' && a.member.twoFactor))
      throw new ApiError(
        403,
        'Only an owner signed in with two-factor authentication can re-seal stored secrets',
        'owner_mfa_required',
      );
    const b = (req.body ?? {}) as { confirm?: unknown; dry_run?: unknown; grace_days?: unknown; force?: unknown };
    const dryRun = b.dry_run === true;
    if (!dryRun && b.confirm !== 'reseal')
      throw new ApiError(400, 'Send {"confirm": "reseal"} (or {"dry_run": true} to try it)', 'confirmation_required');
    const graceDays = b.grace_days === undefined ? 7 : Number(b.grace_days);
    if (!Number.isInteger(graceDays) || graceDays < 1 || graceDays > 90)
      throw new ApiError(400, 'grace_days must be a whole number from 1 to 90', 'invalid_grace_days');
    const { rotateSecrets, RotationError } = await import('../ops/secret-rotation.js');
    const actor = a?.label ?? String(claims.actor ?? claims.sub ?? claims.role);
    let report;
    try {
      report = await rotateSecrets(ctx.cfg, { dryRun, graceDays, actor: `studio:${actor}`, force: b.force === true });
    } catch (e) {
      if (e instanceof RotationError) throw new ApiError(409, e.message, 'rotation_refused');
      throw e;
    }
    if (!dryRun)
      await audit(ctx, req, claims, 'jwt_secret.reseal', null, {
        grace_until: report.graceUntil.toISOString(),
        databases: report.databases.length,
        failed: report.failed.map((f) => f.database),
      });
    return {
      dry_run: report.dryRun,
      grace_until: report.graceUntil.toISOString(),
      databases: report.databases,
      failed: report.failed,
    };
  });

  app.post('/admin/v1/api-keys', async (req, reply) => {
    const claims = await requireService(ctx, req);
    if (!ctx.apiKeys) throw new ApiError(503, 'API keys are unavailable');
    const b = (req.body ?? {}) as { kind?: unknown; name?: unknown; description?: unknown };
    const by = String(claims.actor ?? claims.sub ?? claims.role);
    const key = await ctx.apiKeys.create(b.kind, b.name, b.description, by);
    await audit(ctx, req, claims, 'api_key.create', key.id, { kind: key.kind, name: key.name });
    // A secret key's value is in this response only: just its hash is kept.
    return reply.code(201).send(key);
  });

  app.delete('/admin/v1/api-keys/:id', async (req) => {
    const claims = await requireService(ctx, req);
    if (!ctx.apiKeys) throw new ApiError(503, 'API keys are unavailable');
    const by = String(claims.actor ?? claims.sub ?? claims.role);
    const key = await ctx.apiKeys.revoke((req.params as { id: string }).id, by);
    await audit(ctx, req, claims, 'api_key.revoke', key.id, { kind: key.kind, name: key.name });
    return key;
  });

  /** Replace a key with a new one of the same kind; the old one is revoked now or later. */
  app.post('/admin/v1/api-keys/:id/rotate', async (req, reply) => {
    const claims = await requireService(ctx, req);
    if (!ctx.apiKeys) throw new ApiError(503, 'API keys are unavailable');
    const by = String(claims.actor ?? claims.sub ?? claims.role);
    const revokeOld = (req.body as { revoke_old?: unknown } | undefined)?.revoke_old === true;
    const r = await ctx.apiKeys.rotate((req.params as { id: string }).id, by, revokeOld);
    await audit(ctx, req, claims, 'api_key.rotate', r.old.id, {
      kind: r.key.kind,
      name: r.key.name,
      replaced_by: r.key.id,
      revoked_old: revokeOld,
    });
    return reply.code(201).send(r);
  });

  /** The leak was a false alarm. */
  app.post('/admin/v1/api-keys/:id/clear-leak', async (req) => {
    const claims = await requireService(ctx, req);
    if (!ctx.apiKeys) throw new ApiError(503, 'API keys are unavailable');
    const key = await ctx.apiKeys.clearLeak((req.params as { id: string }).id);
    await audit(ctx, req, claims, 'api_key.leak_cleared', key.id, { name: key.name });
    return key;
  });

  /** Report tokens found somewhere (a repository, a paste): the same as the scanner endpoint. */
  app.post('/admin/v1/api-keys/report-leaks', async (req) => {
    await requireService(ctx, req);
    if (!ctx.apiKeys) throw new ApiError(503, 'API keys are unavailable');
    const { results, leaked } = await ctx.apiKeys.reportLeaks(leakItems(req.body), ctx.cfg.apiKeys.revokeLeaked);
    for (const l of leaked) await raiseLeak(ctx, req, l.key, l.revoked);
    return { results, leaked: leaked.map((l) => ({ id: l.key.id, name: l.key.name, revoked: l.revoked })) };
  });

  /**
   * Everything the table editor needs, in one call: the tables of one schema (`?schema=`, the
   * API's default schema when left out) and every schema it can open (gap batch 9).
   */
  app.get('/admin/v1/schema', async (req) => {
    await requireService(ctx, req);
    await schemaNow().load();
    const want = String((req.query as { schema?: string }).schema ?? '').trim() || schemaNow().name;
    const exposed = schemaNow().exposedNames;
    if (!exposed.includes(want)) {
      if (hiddenSchema(want)) throw new ApiError(404, `No schema ${want}`, 'unknown_schema');
      if (!(req.adminActor ?? SERVICE_KEY_ACTOR).permissions.has('sql:read'))
        throw new ApiError(403, 'Schemas outside the API need the sql:read permission', 'insufficient_permission');
    }
    const cache = await schemaNow().studioProfile(want);
    if (!cache) throw new ApiError(404, `No schema ${want}`, 'unknown_schema');
    const [meta, policies, schemas] = await Promise.all([
      db.query(
        `SELECT c.relname AS name, c.relrowsecurity AS rls, c.reltuples::bigint AS estimate,
                obj_description(c.oid) AS comment,
                EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'bauta_realtime') AS realtime
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm')`,
        [want],
      ),
      db.query(
        `SELECT tablename AS table, policyname AS name, cmd, roles::text[] AS roles, qual AS using, with_check
           FROM pg_policies WHERE schemaname = $1 ORDER BY tablename, policyname`,
        [want],
      ),
      studioSchemas(db, exposed),
    ]);
    const byName = new Map(meta.rows.map((r) => [r.name, r]));
    return {
      schema: want,
      exposed: exposed.includes(want),
      read_only: readOnlySchema(want),
      schemas,
      tables: [...cache.tables.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((t) => ({
          name: t.name,
          kind: t.kind,
          primary_key: t.primaryKey,
          columns: [...t.columns.values()],
          rls_enabled: byName.get(t.name)?.rls ?? false,
          realtime: byName.get(t.name)?.realtime ?? false,
          row_estimate: Math.max(0, Number(byName.get(t.name)?.estimate ?? 0)),
          comment: byName.get(t.name)?.comment ?? null,
          foreign_keys: cache.foreignKeys.filter((f) => f.table === t.name),
          policies: policies.rows.filter((p) => p.table === t.name),
        })),
      functions: [...cache.functions.values()].sort((a, b) => a.name.localeCompare(b.name)),
      enums: Object.fromEntries(cache.enums),
    };
  });

  /**
   * SQL editor. Runs as the database owner for sql:owner (like Supabase's SQL editor), and as the
   * restricted SQL role for everyone else, in a
   * transaction with a statement timeout; read_only uses a READ ONLY
   * transaction. Every query is recorded in the audit log.
   */
  app.post('/admin/v1/sql', async (req) => {
    const admin = await requireService(ctx, req);
    const body = (req.body ?? {}) as { query?: unknown; read_only?: unknown };
    const query = typeof body.query === 'string' ? body.query : '';
    if (!query.trim()) throw new ApiError(400, 'query is required');
    if (query.length > MAX_SQL_LENGTH) throw new ApiError(413, `query exceeds ${MAX_SQL_LENGTH} characters`);
    const readOnly = body.read_only === true;

    // Without sql:owner (developers, custom roles, scoped tokens), SQL runs as the restricted SQL
    // role (DATABASE_SQL_URL): rights on the app schemas only, none on bauta.*, auth's internals or
    // sentinel, so it can't make anyone an owner (M1.13, D-4). Writes need that role; read-only SQL
    // falls back to the owner in a READ ONLY transaction (Sentinel's posture audit reports it).
    const asOwner = (req.adminActor?.permissions ?? SERVICE_KEY_ACTOR.permissions).has('sql:owner');
    const restricted = asOwner ? null : await db.connectRestricted();
    if (!asOwner && !restricted && !readOnly)
      throw new ApiError(
        403,
        'Changing data or schema with SQL needs the sql:owner permission, or a restricted SQL role for developers (DATABASE_SQL_URL)',
        'sql_role_not_configured',
      );
    // Read-only SQL runs on a connection without the vault key, so `sql:read` can't decrypt the
    // vault (whose API needs functions:secrets).
    // All come from pools of their own, and are reset when returned: the SQL can't leave a role or
    // a setting behind for BautaBase's own queries.
    const client = restricted ?? (readOnly ? await db.connectWithoutSecrets() : await db.connectForPeople());
    const started = performance.now();
    // CREATE/DROP INDEX CONCURRENTLY, REINDEX CONCURRENTLY, VACUUM...: PostgreSQL refuses them in
    // a transaction block, so each statement runs on its own (statements before a failing one stay done).
    if (!readOnly && needsNoTransaction(query)) {
      const statements = splitStatements(query).filter((st) => st.trim());
      const done: { command: string; rowCount: number | null; fields: { name: string }[]; rows: unknown[][] }[] = [];
      try {
        // Index builds take as long as the table is big: allow 10 minutes per statement.
        await client.query(`SET statement_timeout = '10min'`);
        for (const [i, text] of statements.entries()) {
          try {
            done.push((await queryCapped(client, { text, rowMode: 'array' }, MAX_ROWS)) as never);
          } catch (e) {
            const err = e as { message: string; code?: string; position?: string; hint?: string; detail?: string };
            await audit(ctx, req, admin, 'sql.error', null, { query: query.slice(0, 2000), read_only: false });
            if (i > 0) await schemaNow().load();
            return {
              error: {
                message: err.message,
                code: err.code,
                position: err.position,
                hint: err.hint,
                detail:
                  [
                    err.detail,
                    i > 0 ? `Statements 1 to ${i} ran and stay done: this SQL runs without a transaction.` : '',
                  ]
                    .filter(Boolean)
                    .join(' ') || undefined,
              },
              duration_ms: Math.round(performance.now() - started),
            };
          }
        }
        if (DDL.test(query)) await schemaNow().load();
        await audit(ctx, req, admin, 'sql.execute', null, { query: query.slice(0, 2000), read_only: false });
        return {
          duration_ms: Math.round(performance.now() - started),
          transaction: false,
          results: done.map((r) => ({
            command: r.command,
            row_count: r.rowCount,
            columns: (r.fields ?? []).map((f) => f.name),
            rows: (r.rows ?? []).slice(0, MAX_ROWS),
            truncated: (r.rows?.length ?? 0) > MAX_ROWS || (r.rowCount ?? 0) > MAX_ROWS,
          })),
        };
      } finally {
        await client.query('RESET statement_timeout').catch(() => {});
        client.release();
      }
    }
    try {
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      await client.query(`SET LOCAL statement_timeout = '30s'`);
      // After the first query of a transaction, Postgres refuses to switch it back to read-write.
      if (readOnly) await client.query('SELECT 1');
      let results;
      try {
        // Read-only mode uses the extended protocol, which accepts a single statement, so
        // "COMMIT; DELETE ..." can't escape the READ ONLY transaction.
        results = await queryCapped(
          client,
          { text: query, rowMode: 'array', ...(readOnly && { queryMode: 'extended' as const }) },
          MAX_ROWS,
        );
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        const err = e as { message: string; code?: string; position?: string; hint?: string; detail?: string };
        await audit(ctx, req, admin, 'sql.error', null, { query: query.slice(0, 2000), read_only: readOnly });
        // SQL errors are the expected outcome of editing SQL: return them, don't throw.
        return {
          error: { message: err.message, code: err.code, position: err.position, hint: err.hint, detail: err.detail },
          duration_ms: Math.round(performance.now() - started),
        };
      }
      const list = (Array.isArray(results) ? results : [results]) as unknown as {
        command: string;
        rowCount: number | null;
        fields: { name: string; dataTypeID: number }[];
        rows: unknown[][];
      }[];
      if (!readOnly && DDL.test(query)) await schemaNow().load(); // keep the REST API in sync with DDL
      await audit(ctx, req, admin, 'sql.execute', null, { query: query.slice(0, 2000), read_only: readOnly });
      return {
        duration_ms: Math.round(performance.now() - started),
        results: list.map((r) => ({
          command: r.command,
          row_count: r.rowCount,
          columns: (r.fields ?? []).map((f) => f.name),
          rows: (r.rows ?? []).slice(0, MAX_ROWS),
          truncated: (r.rows?.length ?? 0) > MAX_ROWS || (r.rowCount ?? 0) > MAX_ROWS,
        })),
      };
    } finally {
      client.release();
    }
  });

  /** The acting admin credential: an access token, or the service key (all permissions). */
  const actorOf = async (req: Parameters<typeof requireService>[1]): Promise<AdminActor> => {
    await requireService(ctx, req);
    return req.adminActor ?? SERVICE_KEY_ACTOR;
  };

  /**
   * Studio calls this once when someone signs in with a key (an access token or the service key):
   * the sign-in is in the audit log, and a service-key sign-in is also raised as a security event.
   */
  app.post('/admin/v1/me/sign-in', async (req) => {
    const actor = await actorOf(req);
    const claims = claimsForActor(actor);
    await audit(ctx, req, claims, 'studio.sign_in', actor.label, { credential: actor.kind });
    if (actor.kind === 'service_key')
      ctx.telemetry?.log({
        service: 'security',
        level: 'warn',
        event: 'security.service_key_sign_in',
        message: `Studio was signed in to with the service_role key from ${req.ip}`,
        data: { ip: req.ip },
      });
    return { recorded: true };
  });

  app.get('/admin/v1/me', async (req) => {
    const actor = await actorOf(req);
    return {
      kind: actor.kind,
      label: actor.label,
      name: actor.name ?? null,
      permissions: [...actor.permissions].sort(),
      // Members: role and MFA state (pending: enter the code; setup: MFA must be set up first).
      member: actor.member
        ? {
            id: actor.member.id,
            email: actor.member.email,
            role: actor.member.role,
            mfa: actor.member.mfa,
            ...(actor.member.elevated ? { elevated: actor.member.elevated } : {}),
          }
        : null,
      // How long Studio sessions last (Settings → Team access).
      session_policy: { hours: ctx.cfg.adminSessionHours, idle_minutes: ctx.cfg.adminSessionIdleMinutes },
    };
  });

  /**
   * Whose tokens the actor may manage: everyone's with access:manage, otherwise a member's own.
   * Returns the member id to limit to, or undefined for all.
   */
  const tokenScope = (actor: AdminActor): string | undefined => {
    if (actor.permissions.has('access:manage')) return undefined;
    if (actor.kind === 'member' && actor.member?.mfa === 'ok') return actor.member.id;
    throw new ApiError(403, 'This credential lacks the access:manage permission', 'insufficient_permission');
  };

  app.get('/admin/v1/tokens', async (req) => {
    const actor = await actorOf(req);
    return {
      tokens: await ctx.access.list(tokenScope(actor)),
      permissions: PERMISSIONS.map((p) => ({ name: p, description: PERMISSION_INFO[p] })),
      groups: PERMISSION_GROUPS,
      roles: { ...ROLES, ...Object.fromEntries(customRoleNames().map((r) => [r, permissionsOf(r)])) },
      custom_roles: customRoleNames(),
      limits: {
        max_days: MAX_DAYS,
        max_grace_hours: MAX_GRACE_HOURS,
        // Tokens that never expire are for owners (and the service key) only.
        can_never_expire: actor.kind === 'service_key' || (actor.kind === 'member' && actor.member?.role === 'owner'),
        can_full_access: actor.kind === 'service_key' || (actor.kind === 'member' && actor.member?.mfa === 'ok'),
      },
    };
  });

  app.post('/admin/v1/tokens', async (req, reply) => {
    const actor = await actorOf(req);
    tokenScope(actor);
    const b = (req.body ?? {}) as {
      name?: unknown;
      scopes?: unknown;
      role?: unknown;
      full_access?: unknown;
      expires_in_days?: unknown;
      expires_at?: unknown;
      allowed_cidrs?: unknown;
    };
    let scopes = b.scopes;
    if (scopes === undefined && typeof b.role === 'string') {
      if (!isRole(b.role)) throw new ApiError(400, `Unknown role ${b.role}`, 'invalid_role');
      scopes = [...permissionsOf(b.role)];
    }
    const { token, record } = await ctx.access.create({
      name: String(b.name ?? ''),
      scopes,
      fullAccess: b.full_access,
      expiresInDays: b.expires_in_days,
      expiresAt: b.expires_at,
      allowedCidrs: b.allowed_cidrs,
      by: actor,
    });
    await audit(ctx, req, await requireService(ctx, req), 'token.create', record.id, {
      name: record.name,
      scopes: record.scopes,
      full_access: record.full_access,
      expires_at: record.expires_at,
      allowed_cidrs: record.allowed_cidrs,
    });
    // The token is shown once: only its hash is kept.
    return reply.code(201).send({ ...record, token });
  });

  app.patch('/admin/v1/tokens/:id', async (req) => {
    const actor = await actorOf(req);
    const b = (req.body ?? {}) as { name?: unknown; allowed_cidrs?: unknown };
    const { record, before } = await ctx.access.update(
      (req.params as { id: string }).id,
      { name: b.name, allowedCidrs: b.allowed_cidrs },
      tokenScope(actor),
    );
    await audit(ctx, req, await requireService(ctx, req), 'token.update', record.id, {
      ...(record.name !== before.name ? { name: record.name, previous_name: before.name } : { name: record.name }),
      ...(b.allowed_cidrs !== undefined ? { allowed_cidrs: record.allowed_cidrs } : {}),
    });
    return record;
  });

  app.post('/admin/v1/tokens/:id/regenerate', async (req, reply) => {
    const actor = await actorOf(req);
    const b = (req.body ?? {}) as { grace_hours?: unknown; expires_in_days?: unknown; expires_at?: unknown };
    const { token, record, previous } = await ctx.access.regenerate(
      (req.params as { id: string }).id,
      { graceHours: b.grace_hours, expiresInDays: b.expires_in_days, expiresAt: b.expires_at, by: actor },
      tokenScope(actor),
    );
    await audit(ctx, req, await requireService(ctx, req), 'token.regenerate', previous.id, {
      name: record.name,
      new_token: record.id,
      old_value_until: previous.revoked_at ?? previous.expires_at,
    });
    return reply.code(201).send({ ...record, token, previous });
  });

  app.get('/admin/v1/tokens/:id/activity', async (req) => {
    const actor = await actorOf(req);
    return ctx.access.activity((req.params as { id: string }).id, tokenScope(actor));
  });

  app.delete('/admin/v1/tokens/:id', async (req) => {
    const actor = await actorOf(req);
    const record = await ctx.access.revoke((req.params as { id: string }).id, actor, tokenScope(actor));
    await audit(ctx, req, await requireService(ctx, req), 'token.revoke', record.id, { name: record.name });
    return record;
  });

  // ------------------------------------------------------------------ migrations (used by the CLI)

  app.get('/admin/v1/migrations', async (req) => {
    await requireService(ctx, req);
    const r = await db.query(
      `SELECT source, name, checksum, applied_at, applied_by, duration_ms, down_sql IS NOT NULL AS has_down
         FROM bauta.schema_migrations ORDER BY source, name`,
    );
    return r.rows;
  });

  /**
   * Apply the project's (app) migrations sent by the CLI: same rules as at start-up (ordered,
   * one transaction each, applied ones must be unchanged). dry_run runs them all in a rolled-back
   * transaction to prove they apply.
   */
  app.post('/admin/v1/migrations', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as {
      migrations?: unknown;
      dry_run?: unknown;
      allow_danger?: unknown;
      record_only?: unknown;
    };
    if (!Array.isArray(b.migrations) || b.migrations.length > 1000)
      throw new ApiError(400, 'migrations must be a list of {name, sql, down?}');
    const files = b.migrations.map((m: { name?: unknown; sql?: unknown; down?: unknown }) => {
      if (typeof m?.name !== 'string' || !MIGRATION_NAME_RE.test(m.name) || typeof m.sql !== 'string')
        throw new ApiError(400, 'Each migration needs a name like 0001_create_todos.sql and its sql');
      if (m.sql.length > 5_000_000) throw new ApiError(413, `${m.name} is too large`);
      if (m.down !== undefined && typeof m.down !== 'string')
        throw new ApiError(400, `${m.name}: down must be SQL text`);
      return {
        name: m.name,
        sql: m.sql,
        checksum: checksumOf(m.sql),
        ...(typeof m.down === 'string' ? { down: m.down } : {}),
      };
    });
    if (new Set(files.map((f) => f.name)).size !== files.length) throw new ApiError(400, 'Duplicate migration names');
    const dryRun = b.dry_run === true;
    // The risk of what is pending: statement by statement (design 08).
    const applied = new Set(
      (await db.query<{ name: string }>(`SELECT name FROM bauta.schema_migrations WHERE source = 'app'`)).rows.map(
        (r) => r.name,
      ),
    );
    const { checkStatements } = await import('../schema/risk.js');
    const pending = files
      .filter((f) => !applied.has(f.name))
      .map((f) => {
        const checks = checkStatements(f.sql);
        const risk = checks.some((c) => c.risk === 'danger')
          ? 'danger'
          : checks.some((c) => c.risk === 'caution')
            ? 'caution'
            : 'safe';
        return {
          name: f.name,
          risk,
          has_down: f.down !== undefined,
          warnings: checks.flatMap((c) => c.warnings.map((w) => `statement ${c.index + 1}: ${w}`)),
        };
      });
    // record_only: migrations whose changes are already in this database (`migration pull` wrote them
    // from it): recorded as applied without running.
    const recordOnly = new Set(
      Array.isArray(b.record_only) ? b.record_only.filter((n): n is string => typeof n === 'string') : [],
    );
    for (const n of recordOnly)
      if (!pending.some((p) => p.name === n)) throw new ApiError(400, `record_only: ${n} is not a pending migration`);
    if (!dryRun && b.allow_danger !== true && pending.some((p) => p.risk === 'danger' && !recordOnly.has(p.name)))
      throw new ApiError(
        409,
        `Refusing dangerous migrations without allow_danger: ${pending
          .filter((p) => p.risk === 'danger' && !recordOnly.has(p.name))
          .map((p) => `${p.name} (${p.warnings.join('; ')})`)
          .join(', ')}`,
        'migration_dangerous',
      );
    try {
      const r = await applyMigrations(db.pool, [{ source: 'app', files }], {
        dryRun,
        appliedBy: String(admin.actor ?? admin.sub ?? admin.role),
        recordOnly,
        apiSchemas: ctx.cfg.apiSchemas,
      });
      if (r.applied.length) {
        await schemaNow().load();
        await audit(ctx, req, admin, 'migration.apply', null, {
          applied: r.applied.map((a) => a.name),
          ...(recordOnly.size ? { recorded_only: [...recordOnly] } : {}),
        });
      }
      return {
        dry_run: dryRun,
        applied: r.applied.map((a) => a.name),
        would_apply: r.wouldApply,
        unchanged: r.unchanged,
        pending,
        ...(r.apiImpact ? { api_impact: r.apiImpact } : {}),
      };
    } catch (e) {
      if (e instanceof MigrationError) {
        const modified = /was modified after it was applied/.test(e.message);
        throw new ApiError(modified ? 409 : 422, e.message, modified ? 'migration_modified' : 'migration_failed');
      }
      throw e;
    }
  });

  // ------------------------------------------------------------------ diagnostics (bauta doctor)

  app.get('/admin/v1/diagnostics', async (req) => {
    await requireService(ctx, req);
    const { diagnose } = await import('../ops/diagnostics.js');
    const checks = await diagnose(ctx.cfg);
    return {
      version: VERSION,
      checked_at: new Date().toISOString(),
      summary: {
        fail: checks.filter((c) => c.status === 'fail').length,
        warn: checks.filter((c) => c.status === 'warn').length,
        ok: checks.filter((c) => c.status === 'ok').length,
      },
      checks,
    };
  });

  // ------------------------------------------------------------------ deployment security gates (bauta gates)

  app.get('/admin/v1/gates', async (req) => {
    await requireService(ctx, req);
    const { runGates } = await import('../ops/gates.js');
    const { accept } = req.query as { accept?: string | string[] };
    return runGates(ctx, {
      accept: [accept ?? []]
        .flat()
        .flatMap((a) => a.split(','))
        .map((a) => a.trim())
        .filter(Boolean),
    });
  });
}
