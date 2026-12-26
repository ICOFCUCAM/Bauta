import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { VERSION } from '../version.js';

/**
 * Deployment history and named environments (M4.6).
 *
 * A deployment is recorded when a server starts on a version this project has not run before,
 * when `bauta upgrade` finishes, or when an external deployer reports one (the owner chose
 * "DeployPro calls BautaBase": DeployPro posts here after its own build). GitHub deploy runs are listed
 * with them. Nothing is inferred: each row is something that happened.
 */

const STATUSES = ['running', 'succeeded', 'failed', 'rolled_back', 'aborted'] as const;
const SOURCES = ['upgrade', 'external'] as const;
const MAX_DETAIL = 16_384;

/** Record a start on a version (and release) this project has not run before. Best effort. */
export async function recordStartup(ctx: Ctx, node: string) {
  const release = process.env.BAUTA_RELEASE || VERSION;
  const c = await ctx.db.pool.connect();
  try {
    await c.query('BEGIN');
    // One server records it, however many start at once.
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('bauta.deployments.startup'))`);
    await c.query(
      `INSERT INTO bauta.deployments (version, release, previous_version, source, status, node, finished_at)
       SELECT $1, $2, (SELECT version FROM bauta.deployments ORDER BY started_at DESC, id DESC LIMIT 1),
              'startup', 'succeeded', $3, now()
        WHERE NOT EXISTS (SELECT 1 FROM bauta.deployments WHERE version = $1 AND coalesce(release, '') = $2)`,
      [VERSION, release, node],
    );
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    ctx.log.warn(`deployments: could not record the start: ${(e as Error).message}`);
  } finally {
    c.release();
  }
}

const iso = (v: unknown, what: string) => {
  if (v === undefined || v === null) return null;
  const d = new Date(String(v));
  if (!Number.isFinite(d.getTime())) throw new ApiError(400, `${what} must be a date`);
  return d;
};

export function deploymentRoutes(app: FastifyInstance, ctx: Ctx, node: string) {
  const { db, cfg } = ctx;
  const who = (c: { actor?: unknown; sub?: unknown; role: string }) => String(c.actor ?? c.sub ?? c.role);

  app.addHook('onReady', async () => {
    await recordStartup(ctx, node);
  });

  app.get('/admin/v1/deployments', async (req) => {
    await requireService(ctx, req);
    const q = req.query as { limit?: string };
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 500);
    const own = (
      await db.query(
        `SELECT id::text, version, release, previous_version, source, status, node, actor, detail, started_at, finished_at
           FROM bauta.deployments ORDER BY started_at DESC, id DESC LIMIT $1`,
        [limit],
      )
    ).rows;
    // Migrations GitHub deployed on merge, when the repository is connected.
    const github =
      (
        await db
          .query(
            `SELECT 'github:' || id AS id, coalesce(left(sha, 12), ref) AS version, ref AS release, NULL AS previous_version,
                    'github' AS source,
                    CASE status WHEN 'success' THEN 'succeeded' WHEN 'failure' THEN 'failed'
                                WHEN 'skipped' THEN 'aborted' ELSE 'running' END AS status,
                    NULL AS node, NULL AS actor,
                    jsonb_build_object('title', title, 'pull_request', pull_request) AS detail, started_at, finished_at
               FROM bauta.github_runs WHERE kind = 'deploy' ORDER BY started_at DESC LIMIT $1`,
            [limit],
          )
          .catch(() => null)
      )?.rows ?? [];
    const rows = [...own, ...github]
      .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime())
      .slice(0, limit);
    return { current: { version: VERSION, release: process.env.BAUTA_RELEASE || VERSION }, deployments: rows };
  });

  /**
   * An upgrade or an external deployer reports a deployment. `id` in the body updates one it
   * reported earlier (a "running" row it now finishes).
   */
  app.post('/admin/v1/deployments', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const status = String(b.status ?? '');
    if (!(STATUSES as readonly string[]).includes(status))
      throw new ApiError(400, `status must be one of ${STATUSES.join(', ')}`);
    const detail = b.detail ?? {};
    if (typeof detail !== 'object' || Array.isArray(detail) || detail === null)
      throw new ApiError(400, 'detail must be an object');
    if (JSON.stringify(detail).length > MAX_DETAIL) throw new ApiError(400, 'detail is limited to 16 kB');
    const finished = iso(b.finished_at, 'finished_at') ?? (status === 'running' ? null : new Date());
    if (b.id !== undefined) {
      if (!/^\d{1,18}$/.test(String(b.id))) throw new ApiError(400, 'id must be a deployment id');
      const r = await db.query(
        `UPDATE bauta.deployments SET status = $2, detail = detail || $3::jsonb, finished_at = $4
          WHERE id = $1 AND source <> 'startup' RETURNING id::text, version, status`,
        [String(b.id), status, JSON.stringify(detail), finished],
      );
      if (!r.rowCount) throw new ApiError(404, 'Deployment not found');
      await audit(ctx, req, admin, 'deployment.update', r.rows[0].version, { id: r.rows[0].id, status });
      return r.rows[0];
    }
    const version = String(b.version ?? '').trim();
    if (!version || version.length > 100) throw new ApiError(400, 'version is required (up to 100 characters)');
    const release = b.release === undefined || b.release === null ? null : String(b.release).slice(0, 200);
    const source = String(b.source ?? 'external');
    if (!(SOURCES as readonly string[]).includes(source))
      throw new ApiError(400, `source must be one of ${SOURCES.join(', ')}`);
    const previous = b.previous_version === undefined ? null : String(b.previous_version).slice(0, 100);
    const started = iso(b.started_at, 'started_at') ?? new Date();
    const r = await db.query(
      `INSERT INTO bauta.deployments (version, release, previous_version, source, status, actor, detail, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text, version, status`,
      [version, release, previous, source, status, who(admin), JSON.stringify(detail), started, finished],
    );
    await audit(ctx, req, admin, 'deployment.record', version, { id: r.rows[0].id, source, status });
    return reply.code(201).send(r.rows[0]);
  });

  /**
   * Named environments for Studio's selector: this project, the linked projects the owner labelled
   * with an environment, and open branches as previews. Switching goes to that project's Studio;
   * nothing is shared between them.
   */
  app.get('/admin/v1/environments', async (req) => {
    await requireService(ctx, req);
    const self = { name: cfg.env, kind: 'project', url: cfg.auth.externalUrl, current: true };
    const linked =
      (
        await db
          .query<{ name: string; url: string; environment: string }>(
            `SELECT name, url, environment FROM bauta.org_projects
              WHERE revoked_at IS NULL AND environment IS NOT NULL ORDER BY environment, name`,
          )
          .catch(() => null)
      )?.rows ?? [];
    const previews =
      (
        await db
          .query<{ name: string }>(`SELECT name FROM bauta.branches WHERE merged_at IS NULL ORDER BY created_at`)
          .catch(() => null)
      )?.rows ?? [];
    return {
      current: self,
      environments: [
        self,
        ...linked.map((p) => ({ name: p.environment, kind: 'project', project: p.name, url: p.url, current: false })),
        ...previews.map((b) => ({ name: `preview/${b.name}`, kind: 'branch', branch: b.name, current: false })),
      ],
    };
  });

  /** Label a linked project with the environment it serves. */
  app.patch('/admin/v1/org/projects/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Project not found');
    const b = (req.body ?? {}) as { environment?: unknown };
    const env = b.environment === null || b.environment === '' ? null : String(b.environment ?? '');
    if (env !== null && !/^[a-z][a-z0-9-]{0,31}$/.test(env))
      throw new ApiError(400, 'environment must be a lowercase name such as production, staging or development');
    const r = await db.query(
      `UPDATE bauta.org_projects SET environment = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING name, environment`,
      [id, env],
    );
    if (!r.rowCount) throw new ApiError(404, 'Project not found');
    await audit(ctx, req, admin, 'org.project_environment', r.rows[0].name, { environment: env });
    return r.rows[0];
  });
}
