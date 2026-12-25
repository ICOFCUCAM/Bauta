import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { Branches } from './service.js';
import { listMasks, setMasks, STRATEGIES, suggestions } from './masking.js';

/** Database branches (design 10). */
export function branchRoutes(app: FastifyInstance, ctx: Ctx, branches: Branches) {
  const who = (c: { actor?: unknown; sub?: unknown; role: string }) => String(c.actor ?? c.sub ?? c.role);

  app.get('/admin/v1/branches', async (req) => {
    await requireService(ctx, req);
    return branches.list();
  });

  // Masking rules for branches made with data (M6.7): kept on main, applied to every copy.
  app.get('/admin/v1/branches/masking', async (req) => {
    await requireService(ctx, req);
    return {
      rules: await listMasks(ctx.db),
      strategies: STRATEGIES,
      suggestions: await suggestions(ctx.db),
    };
  });

  app.put('/admin/v1/branches/masking', async (req) => {
    const admin = await requireService(ctx, req);
    const rules = await setMasks(ctx.db.pool, (req.body as { rules?: unknown } | null)?.rules, who(admin));
    await audit(ctx, req, admin, 'branch.masking', null, {
      rules: rules.map((r) => `${r.schema}.${r.table}.${r.column}:${r.strategy}`),
    });
    return { rules };
  });

  app.post('/admin/v1/branches', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { name?: unknown; with_data?: unknown; hours?: unknown };
    if (typeof b.name !== 'string') throw new ApiError(400, 'name is required');
    const r = await branches.create(b.name, {
      withData: b.with_data === true,
      hours: b.hours === undefined ? undefined : Number(b.hours),
      createdBy: who(admin),
    });
    await audit(ctx, req, admin, 'branch.create', b.name, { with_data: b.with_data === true });
    return reply.code(201).send(r);
  });

  app.get('/admin/v1/branches/:name/diff', async (req) => {
    await requireService(ctx, req);
    return branches.compare((req.params as { name: string }).name);
  });

  app.post('/admin/v1/branches/:name/merge', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const b = (req.body ?? {}) as { migration_name?: unknown; allow_danger?: unknown };
    if (b.migration_name !== undefined && b.migration_name !== null && typeof b.migration_name !== 'string')
      throw new ApiError(400, 'migration_name: NNNN_description.sql');
    const r = await branches.merge(name, {
      migrationName: (b.migration_name as string | null | undefined) ?? undefined,
      allowDanger: b.allow_danger === true,
      appliedBy: who(admin),
      // Functions, secrets and settings reach main through main's own admin API, as the caller.
      applyAssets: async (calls) => {
        const done: string[] = [];
        for (const call of calls) {
          const res = await app.inject({
            method: call.method,
            url: call.url,
            headers: {
              ...(req.headers.authorization && { authorization: req.headers.authorization }),
              ...(req.headers.apikey && { apikey: req.headers.apikey as string }),
              ...(req.headers.cookie && { cookie: req.headers.cookie }),
              'content-type': 'application/json',
            },
            remoteAddress: req.ip,
            ...(call.payload && { payload: call.payload }),
          });
          if (res.statusCode >= 300) {
            const err = (res.json() ?? {}) as { message?: string; code?: string };
            throw new ApiError(
              res.statusCode,
              `Merging ${call.key.replace(/:/g, ' ').replace(/,/g, ', ')} failed: ${err.message ?? res.statusCode}${
                done.length ? ` (already merged: ${done.join(', ')}; merge again to finish)` : ''
              }`,
              err.code ?? 'merge_failed',
            );
          }
          done.push(call.key.replace(/:/g, ' ').replace(/,/g, ', '));
        }
      },
    });
    if (r.migration) await ctx.schema.load();
    await audit(ctx, req, admin, 'branch.merge', name, {
      migration: r.migration,
      changes: r.changes,
      assets: r.asset_changes.map((x) => `${x.action} ${x.kind} ${x.name}`),
    });
    return r;
  });

  // ------------------------------------------------------------------ the branch's functions, secrets and settings

  const assets = () => {
    if (!branches.assets) throw new ApiError(503, 'Branch functions and settings are not available', 'unavailable');
    return branches.assets;
  };
  /** Run `fn` against the branch's database (404 for an unknown branch). */
  const onBranch = async <T>(name: string, fn: (c: Parameters<Parameters<Branches['onBranch']>[1]>[0]) => Promise<T>) =>
    branches.onBranch((await branches.get(name)).database, fn);

  app.get('/admin/v1/branches/:name/functions', async (req) => {
    await requireService(ctx, req);
    return onBranch((req.params as { name: string }).name, (c) => assets().functions(c));
  });

  app.get('/admin/v1/branches/:name/functions/:fn', async (req) => {
    await requireService(ctx, req);
    const p = req.params as { name: string; fn: string };
    return onBranch(p.name, (c) => assets().functionOf(c, p.fn));
  });

  /** Main's and the branch's version of one function, side by side. */
  app.get('/admin/v1/branches/:name/functions/:fn/diff', async (req) => {
    await requireService(ctx, req);
    const p = req.params as { name: string; fn: string };
    return onBranch(p.name, (c) => assets().functionDiff(c, p.fn));
  });

  app.put('/admin/v1/branches/:name/functions/:fn', async (req) => {
    const admin = await requireService(ctx, req);
    const p = req.params as { name: string; fn: string };
    const r = await onBranch(p.name, (c) =>
      assets().deployFunction(c, p.fn, (req.body ?? {}) as Record<string, unknown>),
    );
    await audit(ctx, req, admin, 'branch.function.deploy', `${p.name}/${p.fn}`, { version: r.version, hash: r.hash });
    return r;
  });

  app.delete('/admin/v1/branches/:name/functions/:fn', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const p = req.params as { name: string; fn: string };
    await onBranch(p.name, (c) => assets().deleteFunction(c, p.fn));
    await audit(ctx, req, admin, 'branch.function.delete', `${p.name}/${p.fn}`);
    return reply.code(204).send();
  });

  app.get('/admin/v1/branches/:name/secrets', async (req) => {
    await requireService(ctx, req);
    return onBranch((req.params as { name: string }).name, (c) => assets().secrets(c));
  });

  app.put('/admin/v1/branches/:name/secrets/:secret', async (req) => {
    const admin = await requireService(ctx, req);
    const p = req.params as { name: string; secret: string };
    const body = (req.body ?? {}) as { value?: unknown; description?: unknown; functions?: unknown };
    const r = await onBranch(p.name, (c) => assets().setSecret(c, p.secret, body));
    await audit(ctx, req, admin, 'branch.secret.set', `${p.name}/${p.secret}`, {
      functions: r.functions,
      value_changed: body.value !== undefined,
    });
    return r;
  });

  app.delete('/admin/v1/branches/:name/secrets/:secret', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const p = req.params as { name: string; secret: string };
    await onBranch(p.name, (c) => assets().deleteSecret(c, p.secret));
    await audit(ctx, req, admin, 'branch.secret.delete', `${p.name}/${p.secret}`);
    return reply.code(204).send();
  });

  app.get('/admin/v1/branches/:name/settings', async (req) => {
    await requireService(ctx, req);
    return onBranch((req.params as { name: string }).name, (c) => assets().settingsOf(c));
  });

  /** {"values": {"SETTING": value | null}}: checked together, like a change on main. */
  app.patch('/admin/v1/branches/:name/settings', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const body = (req.body ?? {}) as { values?: unknown };
    if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values))
      throw new ApiError(400, 'Send {"values": {"SETTING": value}}; null removes it from the branch');
    const keys = await onBranch(name, (c) =>
      assets().setSettings(c, body.values as Record<string, unknown>, who(admin)),
    );
    await audit(ctx, req, admin, 'branch.settings.update', name, { keys });
    return { changed: keys };
  });

  app.get('/admin/v1/branches/:name/connect', async (req) => {
    await requireService(ctx, req);
    return branches.connection((req.params as { name: string }).name);
  });

  app.post('/admin/v1/branches/:name/reset', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const r = await branches.reset(name);
    await audit(ctx, req, admin, 'branch.reset', name);
    return r;
  });

  app.post('/admin/v1/branches/:name/sync', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const r = await branches.sync(name);
    await audit(ctx, req, admin, 'branch.sync', name, { applied: r.applied.length });
    return r;
  });

  /** Open (or edit) the branch's merge request. */
  app.put('/admin/v1/branches/:name/review', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const b = (req.body ?? {}) as { title?: unknown; notes?: unknown };
    if (typeof b.title !== 'string' || !b.title.trim() || b.title.length > 200)
      throw new ApiError(400, 'title: 1 to 200 characters');
    if (b.notes !== undefined && b.notes !== null && (typeof b.notes !== 'string' || b.notes.length > 20_000))
      throw new ApiError(400, 'notes: up to 20000 characters');
    const r = await branches.openReview(name, {
      title: b.title.trim(),
      notes: (b.notes as string | null | undefined) || null,
      by: who(admin),
    });
    await audit(ctx, req, admin, 'branch.review', name, { title: b.title.trim() });
    return r;
  });

  app.delete('/admin/v1/branches/:name/review', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    await branches.closeReview(name);
    await audit(ctx, req, admin, 'branch.review_close', name);
    return reply.code(204).send();
  });

  app.delete('/admin/v1/branches/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    await branches.remove(name);
    await audit(ctx, req, admin, 'branch.delete', name);
    return reply.code(204).send();
  });
}
