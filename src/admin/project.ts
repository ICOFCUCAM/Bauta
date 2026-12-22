import { createHash } from 'node:crypto';
import { resolve4, resolve6, resolveCname } from 'node:dns/promises';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import type { Coordinator } from '../coordination.js';
import type { LicenceService } from '../licensing/service.js';
import { ApiError } from '../rest/query.js';
import { guardedFetch } from '../storage/outbound.js';
import { VERSION } from '../version.js';

/** Exit code of a requested restart (EX_TEMPFAIL): supervisors restart on it, even "on-failure" ones. */
export const RESTART_EXIT_CODE = 75;

/**
 * Settings → General (gap batch 9): what the project is called, its installation id, and a
 * graceful restart of its servers. A restart drains requests like a SIGTERM and exits with
 * RESTART_EXIT_CODE; the supervisor (Docker restart policy, systemd, Kubernetes) starts it again,
 * so it is only offered when SERVER_RESTART_ENABLED says one is there.
 */
export function projectRoutes(app: FastifyInstance, ctx: Ctx, coordinator: Coordinator, licences: LicenceService) {
  /** Restart this server once the answer has gone out; servers asked together restart in turn. */
  const restartSoon = (delayMs: number) => {
    const t = setTimeout(() => ctx.restart?.(), delayMs);
    t.unref();
  };

  coordinator.on((m) => {
    if (m.type !== 'restart' || !ctx.cfg.restartEnabled || !ctx.restart) return;
    // Spread the servers out so some are always serving while the others come back.
    restartSoon(1000 + Math.floor(Math.random() * Math.max(1, coordinator.servers) * 5000));
  });

  app.get('/admin/v1/project', async (req) => {
    await requireService(ctx, req);
    return {
      name: ctx.cfg.projectName || null,
      installation_id: await licences.installationId(),
      version: VERSION,
      env: ctx.cfg.env,
      servers: coordinator.servers,
      node_id: coordinator.nodeId,
      started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      restart_available: ctx.cfg.restartEnabled && Boolean(ctx.restart),
      paused: ctx.cfg.maintenance,
    };
  });

  // Custom domains (item 456): a domain points at this installation when this marker, fetched
  // over HTTPS at the domain, is ours. A hash, so the installation id itself stays private.
  let markerValue: Promise<string> | undefined;
  const marker = () =>
    (markerValue ??= licences.installationId().then(
      (id) => createHash('sha256').update(`bauta-domain:${id}`).digest('hex').slice(0, 32),
      (e) => {
        markerValue = undefined;
        throw e;
      },
    ));
  // The check fetches a domain an administrator types: private addresses are refused like webhooks'.
  const probe = guardedFetch(ctx.cfg.webhooks.allowPrivateNetworks, ctx.cfg.env === 'production');
  app.get('/.well-known/bauta-instance', async () => ({ instance: await marker() }));

  /** Check a domain: its DNS records, and whether HTTPS at it reaches this installation. */
  app.post('/admin/v1/project/domain/check', async (req) => {
    await requireService(ctx, req);
    const domain = String((req.body as { domain?: unknown } | undefined)?.domain ?? '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '');
    if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))
      throw new ApiError(400, 'Enter a domain name, like api.example.com', 'invalid_domain');
    const quiet = <T>(p: Promise<T[]>) => p.catch(() => [] as T[]);
    const [a, aaaa, cname] = await Promise.all([
      quiet(resolve4(domain)),
      quiet(resolve6(domain)),
      quiet(resolveCname(domain)),
    ]);
    let https: { ok: boolean; status?: number; ours?: boolean; error?: string };
    try {
      const r = await probe(`https://${domain}/.well-known/bauta-instance`, { signal: AbortSignal.timeout(8000) });
      const body = r.ok ? ((await r.json().catch(() => null)) as { instance?: string } | null) : null;
      https = { ok: r.ok, status: r.status, ours: body?.instance === (await marker()) };
    } catch (e) {
      const c = (e as { cause?: { code?: string; message?: string } }).cause;
      https = { ok: false, error: c?.code ?? c?.message ?? (e as Error).message };
    }
    const current = ctx.cfg.connect.apiUrl ? new URL(ctx.cfg.connect.apiUrl).hostname : null;
    return {
      domain,
      dns: { a, aaaa, cname },
      resolves: a.length + aaaa.length + cname.length > 0,
      https,
      active: Boolean(https.ours),
      in_use: current === domain,
    };
  });

  app.post('/admin/v1/restart', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const body = (req.body ?? {}) as { scope?: unknown; confirm?: unknown };
    const scope = body.scope ?? 'all';
    if (scope !== 'all' && scope !== 'this') throw new ApiError(400, 'scope must be "all" or "this"');
    if (body.confirm !== 'restart')
      throw new ApiError(400, 'Requests in flight finish first, then the servers restart: send confirm "restart"');
    if (!ctx.cfg.restartEnabled || !ctx.restart)
      throw new ApiError(
        409,
        'Restarting from Studio is off: set SERVER_RESTART_ENABLED=true once a supervisor (Docker restart policy, systemd, Kubernetes) starts the server again after it exits',
        'restart_unavailable',
      );
    await audit(ctx, req, claims, 'project.restart', null, { scope, node: coordinator.nodeId });
    if (scope === 'all') await coordinator.publish({ type: 'restart' });
    restartSoon(500);
    return reply.code(202).send({ restarting: scope === 'all' ? coordinator.servers : 1, scope });
  });
}
