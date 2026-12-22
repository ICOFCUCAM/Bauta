import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit, requireService, type Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { MediaTools } from '../images/video.js';
import type { StorageEngine } from './engine.js';
import { parseImport, type Importer } from './import.js';
import { searchLog, snapshotUsage, storageAnalytics } from './logs.js';
import { bucketId, objectName } from './routes.js';
import { S3_PREFIX } from './s3-api.js';
import type { CdnPurger, LifecycleRule, LifecycleRunner, ReplicationWorker } from './workers.js';
import type { Quarantine } from './quarantine.js';
import type { DownloadLog } from './downloads.js';

/**
 * Storage administration (Studio): settings and health of the storage platform, analytics, the
 * request log, download records, the upload quarantine, lifecycle rules, replication, CDN purges,
 * imports, and the access policy debugger.
 */
export function storageAdminRoutes(
  app: FastifyInstance,
  ctx: Ctx,
  deps: {
    engine: StorageEngine;
    lifecycle: LifecycleRunner;
    replication: ReplicationWorker | null;
    cdn: CdnPurger;
    importer: Importer;
    media: MediaTools;
    quarantine: Quarantine;
    downloads: DownloadLog;
  },
) {
  const { db, cfg } = ctx;
  const { engine, lifecycle, replication, cdn, importer, media, quarantine, downloads } = deps;

  app.get('/admin/v1/storage/settings', async (req) => {
    await requireService(ctx, req);
    const s = cfg.storage;
    return {
      backend: { kind: engine.store.kind, description: engine.store.description, sse: s.s3.sse ?? null },
      limits: { max_upload_bytes: cfg.maxUploadBytes, max_resumable_bytes: s.maxResumableBytes },
      encryption: {
        available: !!engine.keys,
        active_key: engine.keys?.activeRef ?? null,
        all_buckets: s.encryption.all,
        providers: [...(s.encryption.kms ? ['aws-kms'] : []), ...(s.encryption.localKeys ? ['local'] : [])],
      },
      s3_api: { enabled: s.s3Api, endpoint: S3_PREFIX, region: s.s3.region, addressing: 'path-style' },
      resumable: { endpoint: '/storage/v1/upload/resumable', protocol: 'tus 1.0.0' },
      replication: replication ? await replication.status() : null,
      cdn: await cdn.status(),
      access_log: { enabled: s.accessLog, retention_days: s.logRetentionDays },
      download_records: { retention_days: s.downloadRetentionDays },
      quarantine: { enabled: cfg.sentinel.enabled && cfg.sentinel.uploads.quarantine },
      lifecycle_interval_sec: s.lifecycleIntervalSec,
      video: { ffmpeg: await media.isAvailable() },
    };
  });

  app.get('/admin/v1/storage/analytics', async (req) => {
    await requireService(ctx, req);
    const q = req.query as { days?: string; bucket?: string };
    const days = Math.min(Math.max(Number(q.days) || 7, 1), 365);
    await snapshotUsage(db);
    return storageAnalytics(db, days, q.bucket ? bucketId(q.bucket) : undefined);
  });

  app.get('/admin/v1/storage/logs', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string | undefined>;
    return searchLog(db, {
      ...q,
      limit: q.limit ? Number(q.limit) : undefined,
      before_id: q.before_id ? Number(q.before_id) : undefined,
    });
  });

  /** Download the log, filtered the same way, as CSV. */
  app.get('/admin/v1/storage/logs.csv', async (req, reply) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string | undefined>;
    const rows = await searchLog(db, { ...q, limit: 1000 });
    const cols = [
      'at',
      'request_id',
      'method',
      'operation',
      'bucket_id',
      'name',
      'status',
      'bytes_in',
      'bytes_out',
      'duration_ms',
      'role',
      'user_id',
      'ip',
      'user_agent',
      'cache',
    ];
    const cell = (v: unknown) => {
      const s = v instanceof Date ? v.toISOString() : v === null || v === undefined ? '' : String(v);
      // Quote, and neutralise spreadsheet formulas.
      return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
    };
    const csv = [
      cols.join(','),
      ...rows.map((r) => cols.map((c) => cell((r as Record<string, unknown>)[c])).join(',')),
    ].join('\n');
    return reply
      .type('text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="storage-log.csv"')
      .send(csv);
  });

  // Download records (buckets with download_log) ------------------------------------------

  app.get('/admin/v1/storage/downloads', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string | undefined>;
    return downloads.search({
      ...q,
      limit: q.limit ? Number(q.limit) : undefined,
      before_id: q.before_id ? Number(q.before_id) : undefined,
    });
  });

  // Upload quarantine (SENTINEL_UPLOAD_QUARANTINE) ------------------------------------------
  // Metadata only: the contents of a quarantined file are never served, not even to admins.

  app.get('/admin/v1/storage/quarantine', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string | undefined>;
    return quarantine.list({
      bucket: q.bucket ? bucketId(q.bucket) : undefined,
      kind: q.kind || undefined,
      limit: q.limit ? Number(q.limit) : undefined,
    });
  });

  app.get('/admin/v1/storage/quarantine/:id', async (req) => {
    await requireService(ctx, req);
    return quarantine.get((req.params as { id: string }).id);
  });

  app.post('/admin/v1/storage/quarantine/:id/release', async (req) => {
    const admin = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as { name?: unknown; upsert?: unknown };
    const q = await quarantine.get(id);
    const name = b.name === undefined || b.name === '' ? undefined : objectName(b.name);
    const row = await quarantine.release(id, { name, upsert: b.upsert === true });
    await audit(ctx, req, admin, 'storage.quarantine_release', `${row.bucket_id}/${row.name}`, {
      id,
      kind: q.kind,
      reason: q.reason,
      sha256: q.sha256,
      uploaded_as: q.name,
    });
    return row;
  });

  app.delete('/admin/v1/storage/quarantine/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const q = await quarantine.remove((req.params as { id: string }).id);
    await audit(ctx, req, admin, 'storage.quarantine_delete', `${q.bucket_id}/${q.name}`, {
      id: q.id,
      kind: q.kind,
      reason: q.reason,
      sha256: q.sha256,
    });
    return reply.code(204).send();
  });

  // Lifecycle rules -----------------------------------------------------------------------

  const parseRule = (b: Record<string, unknown>, partial: boolean) => {
    const out: Record<string, unknown> = {};
    if (!partial || b.bucket_id !== undefined) out.bucket_id = bucketId(b.bucket_id);
    if (!partial || b.name !== undefined) {
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100)
        throw new ApiError(400, 'name is required');
      out.name = b.name.trim();
    }
    if (b.prefix !== undefined) {
      if (typeof b.prefix !== 'string' || b.prefix.length > 1024) throw new ApiError(400, 'prefix must be text');
      out.prefix = b.prefix;
    }
    if (!partial || b.action !== undefined) {
      if (!['delete', 'move', 'expire_versions'].includes(String(b.action)))
        throw new ApiError(400, 'action must be delete, move or expire_versions');
      out.action = b.action;
      out.target_bucket = b.action === 'move' ? bucketId(b.target_bucket) : null;
    }
    if (!partial || b.after_days !== undefined) {
      const n = Number(b.after_days);
      if (!Number.isInteger(n) || n < 0 || n > 36500) throw new ApiError(400, 'after_days must be 0 to 36500');
      out.after_days = n;
    }
    if (b.enabled !== undefined) out.enabled = b.enabled === true;
    return out;
  };

  app.get('/admin/v1/storage/lifecycle', async (req) => {
    await requireService(ctx, req);
    return (await db.query(`SELECT * FROM storage.lifecycle_rules ORDER BY bucket_id, created_at`)).rows;
  });

  app.post('/admin/v1/storage/lifecycle', async (req) => {
    const admin = await requireService(ctx, req);
    const r = parseRule((req.body ?? {}) as Record<string, unknown>, false);
    const cols = Object.keys(r);
    const row = (
      await db
        .query(
          `INSERT INTO storage.lifecycle_rules (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
          Object.values(r),
        )
        .catch((e) => {
          if (e.code === '23503') throw new ApiError(404, 'Bucket not found', 'not_found');
          throw e;
        })
    ).rows[0];
    await audit(ctx, req, admin, 'storage.lifecycle.create', row.id, r);
    return row;
  });

  const ruleId = (raw: unknown) => {
    const id = String(raw);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(400, 'Invalid rule id');
    return id;
  };

  app.put('/admin/v1/storage/lifecycle/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const id = ruleId((req.params as { id: string }).id);
    const r = parseRule((req.body ?? {}) as Record<string, unknown>, true);
    const keys = Object.keys(r);
    if (!keys.length) throw new ApiError(400, 'Nothing to update');
    const row = (
      await db.query(
        `UPDATE storage.lifecycle_rules SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
        [id, ...Object.values(r)],
      )
    ).rows[0];
    if (!row) throw new ApiError(404, 'Rule not found', 'not_found');
    await audit(ctx, req, admin, 'storage.lifecycle.update', id, r);
    return row;
  });

  app.delete('/admin/v1/storage/lifecycle/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = ruleId((req.params as { id: string }).id);
    const r = await db.query(`DELETE FROM storage.lifecycle_rules WHERE id = $1`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'Rule not found', 'not_found');
    await audit(ctx, req, admin, 'storage.lifecycle.delete', id);
    return reply.code(204).send();
  });

  /** What a rule would do right now; nothing is changed. */
  app.post('/admin/v1/storage/lifecycle/:id/preview', async (req) => {
    await requireService(ctx, req);
    const id = ruleId((req.params as { id: string }).id);
    const rule = (await db.query<LifecycleRule>(`SELECT * FROM storage.lifecycle_rules WHERE id = $1`, [id])).rows[0];
    if (!rule) throw new ApiError(404, 'Rule not found', 'not_found');
    return lifecycle.preview(rule);
  });

  /** Run every enabled rule now (also runs on its own every STORAGE_LIFECYCLE_INTERVAL). */
  app.post('/admin/v1/storage/lifecycle/run', async (req) => {
    const admin = await requireService(ctx, req);
    await audit(ctx, req, admin, 'storage.lifecycle.run', null);
    return lifecycle.runAll();
  });

  // Replication and CDN -------------------------------------------------------------------

  app.post('/admin/v1/storage/replication/resync', async (req) => {
    const admin = await requireService(ctx, req);
    if (!replication) throw new ApiError(400, 'No replica is configured (STORAGE_REPLICA_BACKEND)', 'replication_off');
    const queued = await replication.resync();
    await audit(ctx, req, admin, 'storage.replication.resync', null, { queued });
    return { queued };
  });

  app.post('/admin/v1/storage/cdn/purge', async (req) => {
    const admin = await requireService(ctx, req);
    if (!cdn.enabled) throw new ApiError(400, 'No CDN is configured (STORAGE_CDN_PROVIDER)', 'cdn_off');
    const b = (req.body ?? {}) as { bucket?: unknown; name?: unknown };
    const bucket = await engine.bucket(bucketId(b.bucket));
    if (b.name !== undefined) await cdn.enqueue({ bucket, name: objectName(b.name) });
    else await cdn.purgeBucket(bucket.id);
    await audit(ctx, req, admin, 'storage.cdn.purge', bucket.id, { name: b.name ?? null });
    return { queued: true };
  });

  // Imports -------------------------------------------------------------------------------

  app.post('/admin/v1/storage/imports', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { source, stored } = parseImport(req.body);
    const id = await importer.start(source, stored, String(admin.actor ?? admin.sub ?? admin.role));
    await audit(ctx, req, admin, 'storage.import', id, stored);
    return reply.code(202).send({ id, status: 'running' });
  });

  app.get('/admin/v1/storage/imports', async (req) => {
    await requireService(ctx, req);
    return (await db.query(`SELECT * FROM storage.jobs WHERE kind = 'import' ORDER BY created_at DESC LIMIT 50`)).rows;
  });

  app.get('/admin/v1/storage/imports/:id', async (req) => {
    await requireService(ctx, req);
    const id = ruleId((req.params as { id: string }).id);
    const row = (await db.query(`SELECT * FROM storage.jobs WHERE id = $1`, [id])).rows[0];
    if (!row) throw new ApiError(404, 'Import not found', 'not_found');
    return row;
  });

  // Access policy debugger ----------------------------------------------------------------

  /**
   * Why can (or can't) someone read, upload, change or delete an object? Each RLS policy on
   * storage.objects is evaluated as that user (their JWT claims, in a read-only transaction that
   * is rolled back), then the operation itself is attempted the same way to confirm the verdict.
   */
  app.post('/admin/v1/storage/explain', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as {
      bucket?: unknown;
      name?: unknown;
      operation?: unknown;
      user_id?: unknown;
      role?: unknown;
    };
    const bucket = bucketId(b.bucket);
    const name = objectName(b.name);
    const op = String(b.operation ?? 'select');
    if (!['select', 'insert', 'update', 'delete'].includes(op))
      throw new ApiError(400, 'operation must be select, insert, update or delete');
    const claims = await claimsOf(b.user_id, b.role);
    const role = claims.role;
    const bucketRow = (await db.query(`SELECT * FROM storage.buckets WHERE id = $1`, [bucket])).rows[0];
    if (!bucketRow) throw new ApiError(404, 'Bucket not found', 'not_found');
    const existing = (
      await db.query(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name])
    ).rows[0];
    const reasons: string[] = [];
    if (role === 'service_role') reasons.push('The service role bypasses row level security.');

    const granted = (
      await db.query<{ ok: boolean }>(`SELECT has_table_privilege($1, 'storage.objects', $2) AS ok`, [
        role,
        op.toUpperCase(),
      ])
    ).rows[0].ok;
    if (!granted) reasons.push(`The ${role} role has no ${op.toUpperCase()} privilege on storage.objects.`);
    if (op !== 'insert' && !existing) reasons.push('The object does not exist.');
    if (op === 'insert' && existing)
      reasons.push('An object with this name already exists (an upload needs x-upsert).');

    const policies = (
      await db.query<{
        policyname: string;
        cmd: string;
        roles: string[];
        permissive: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT policyname, cmd, roles::text[] AS roles, permissive, qual, with_check FROM pg_policies
          WHERE schemaname = 'storage' AND tablename = 'objects' ORDER BY policyname`,
      )
    ).rows;
    const row = existing ?? {
      id: '00000000-0000-0000-0000-000000000000',
      bucket_id: bucket,
      name,
      owner: claims.sub ?? null,
      size: 1,
      mime_type: 'application/octet-stream',
      sha256: '',
      created_at: new Date(),
      updated_at: new Date(),
    };
    type Result = {
      policy: string;
      cmd: string;
      roles: string[];
      permissive: string;
      applies: boolean;
      using?: { expression: string; passes: boolean | string } | null;
      check?: { expression: string; passes: boolean | string } | null;
    };
    const results: Result[] = [];
    for (const p of policies) {
      const applies =
        (p.cmd === 'ALL' || p.cmd.toLowerCase() === op) && (p.roles.includes('public') || p.roles.includes(role));
      if (!applies) {
        results.push({ policy: p.policyname, cmd: p.cmd, roles: p.roles, permissive: p.permissive, applies: false });
        continue;
      }
      const using = op === 'insert' ? null : p.qual;
      const check = op === 'insert' || op === 'update' ? (p.with_check ?? (op === 'update' ? p.qual : null)) : null;
      results.push({
        policy: p.policyname,
        cmd: p.cmd,
        roles: p.roles,
        permissive: p.permissive,
        applies: true,
        using: using ? { expression: using, passes: await evaluate(using, row, claims) } : null,
        check: check ? { expression: check, passes: await evaluate(check, row, claims) } : null,
      });
    }
    const relevant = results.filter((r) => r.applies);
    const pass = (r: Result) => r.applies && (r.using?.passes ?? true) === true && (r.check?.passes ?? true) === true;
    const permissiveOk = relevant.some((r) => r.permissive === 'PERMISSIVE' && pass(r));
    const restrictiveOk = relevant.filter((r) => r.permissive === 'RESTRICTIVE').every(pass);
    let verdict = role === 'service_role' || (granted && permissiveOk && restrictiveOk);
    if (op !== 'insert' && !existing) verdict = false;
    if (role !== 'service_role') {
      if (!relevant.some((r) => r.permissive === 'PERMISSIVE'))
        reasons.push(`No permissive policy applies to ${op} for ${role}.`);
      else if (!permissiveOk) reasons.push('No permissive policy allows it.');
      if (!restrictiveOk) reasons.push('A restrictive policy forbids it.');
      if (verdict)
        reasons.push(
          `Allowed by: ${relevant
            .filter((r) => r.permissive === 'PERMISSIVE' && pass(r))
            .map((r) => r.policy)
            .join(', ')}.`,
        );
    }
    if (bucketRow.public && op === 'select')
      reasons.push('The bucket is public: anyone can download through /object/public/ regardless of policies.');
    const confirmed = await attempt(op, bucket, name, claims);
    return {
      bucket,
      name,
      operation: op,
      as: { role, user_id: claims.sub ?? null, email: claims.email ?? null },
      allowed: verdict,
      confirmed_by_test: confirmed,
      reasons,
      policies: results,
    };
  });

  async function claimsOf(userId: unknown, role: unknown): Promise<Claims> {
    if (userId) {
      const id = String(userId);
      if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(400, 'Invalid user_id');
      const u = (
        await db.query(
          `SELECT id, email, phone, app_metadata, user_metadata, is_anonymous FROM auth.users WHERE id = $1`,
          [id],
        )
      ).rows[0];
      if (!u) throw new ApiError(404, 'User not found', 'not_found');
      return {
        role: 'authenticated',
        sub: u.id,
        email: u.email,
        phone: u.phone,
        app_metadata: u.app_metadata,
        user_metadata: u.user_metadata,
        is_anonymous: u.is_anonymous,
        aal: 'aal1',
      };
    }
    const r = String(role ?? 'anon');
    if (!['anon', 'authenticated', 'service_role'].includes(r))
      throw new ApiError(400, 'role must be anon, authenticated or service_role');
    return { role: r as Claims['role'] };
  }

  /** Evaluate a policy expression against `row` with `claims`, read-only, rolled back. */
  async function evaluate(expr: string, row: Record<string, unknown>, claims: Claims): Promise<boolean | string> {
    const c: pg.PoolClient = await db.pool.connect();
    try {
      await c.query('BEGIN READ ONLY');
      await c.query(`SET LOCAL statement_timeout = '2s'`);
      await c.query(
        `SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
        [JSON.stringify(claims), claims.sub ?? ''],
      );
      const r = await c.query<{ ok: boolean | null }>(
        `SELECT (${expr}) AS ok FROM (SELECT (jsonb_populate_record(NULL::storage.objects, $1::jsonb)).*) AS objects`,
        [JSON.stringify(row)],
      );
      return r.rows[0]?.ok === true;
    } catch (e) {
      return `error: ${(e as Error).message}`;
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  }

  /** Try the operation as the user and roll it back: does the database agree? */
  async function attempt(op: string, bucket: string, name: string, claims: Claims): Promise<boolean> {
    class Rollback extends Error {}
    let ok = false;
    try {
      await db.asUser(claims, async (c) => {
        if (op === 'select')
          ok = !!(await c.query(`SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name]))
            .rowCount;
        else if (op === 'delete')
          ok = !!(await c.query(`DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name]))
            .rowCount;
        else if (op === 'update')
          ok = !!(
            await c.query(`UPDATE storage.objects SET updated_at = now() WHERE bucket_id = $1 AND name = $2`, [
              bucket,
              name,
            ])
          ).rowCount;
        else {
          await c.query(
            `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256) VALUES ($1, $2, 1, 'application/octet-stream', '')`,
            [bucket, name],
          );
          ok = true;
        }
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) ok = false;
    }
    return ok;
  }
}
