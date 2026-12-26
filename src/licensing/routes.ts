import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { VERSION } from '../version.js';
import { LicenceError } from './format.js';
import type { LicenceReport, LicenceService } from './service.js';
import type { SentinelLicence } from './sentinel.js';
import { UpdateChecker } from './updates.js';

/**
 * Licence API (BEFORE-STRIPE L1, L2, L7):
 *
 *   GET    /admin/v1/licence         installation id, status and the active licence (project:read)
 *   PUT    /admin/v1/licence         activate or renew: { licence: "<text>" }           (licence:manage)
 *   DELETE /admin/v1/licence         remove the active licence                          (licence:manage)
 *   GET    /admin/v1/licence/events  activation history                                 (project:read)
 *   GET    /admin/v1/licence/updates latest signed release, and whether it is authorised  (project:read)
 *   GET    /admin/v1/documents       the licence and policy files that ship with BautaBase    (project:read)
 *   GET    /admin/v1/documents/:id   one of them, as plain text, from this installation    (project:read)
 */

/**
 * The repository's own licence and policy files, shipped with every installation (package files,
 * the Docker image), so Studio shows them without reaching GitHub: offline and air-gapped
 * installations included. Served exactly as written; only these files, by id.
 */
export const DOCUMENTS = [
  { id: 'licence', file: 'LICENSE', title: 'Licence (LICENSE)', what: 'the terms the source code is under' },
  {
    id: 'security',
    file: 'SECURITY.md',
    title: 'Security policy',
    what: 'supported versions, and how to report a vulnerability privately',
  },
  { id: 'code-of-conduct', file: 'CODE_OF_CONDUCT.md', title: 'Code of conduct', what: 'for contributors' },
  {
    id: 'contributing',
    file: 'CONTRIBUTING.md',
    title: 'Contributing',
    what: 'how changes are proposed and reviewed',
  },
  { id: 'client-csharp', file: 'clients/csharp/LICENSE', title: 'C# client licence', what: 'clients/csharp' },
  { id: 'client-dart', file: 'clients/dart/LICENSE', title: 'Dart client licence', what: 'clients/dart' },
  { id: 'client-kotlin', file: 'clients/kotlin/LICENSE', title: 'Kotlin client licence', what: 'clients/kotlin' },
  { id: 'client-swift', file: 'clients/swift/LICENSE', title: 'Swift client licence', what: 'clients/swift' },
] as const;

/** The installation's root: where package.json, LICENSE and the rest are. */
const installRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export function licenceRoutes(
  app: FastifyInstance,
  ctx: Ctx,
  licences: LicenceService,
  updates = new UpdateChecker(ctx.cfg.updateCheckUrl, process.env.BAUTA_RELEASE || VERSION),
  sentinel?: SentinelLicence,
) {
  /** The licence report with whether Sentinel may run (and why). */
  const withSentinel = async (report: LicenceReport, refresh = false) => {
    if (!sentinel) return report;
    const s = refresh ? await sentinel.refresh() : sentinel.current;
    return { ...report, sentinel: s };
  };
  const actorOf = (c: Record<string, unknown>) => String(c.actor ?? c.sub ?? c.role);
  const fail = (e: unknown): never => {
    if (e instanceof LicenceError) {
      throw new ApiError(e.code === 'no_licence' ? 404 : 400, e.message, e.code);
    }
    throw e;
  };

  app.get('/admin/v1/licence', async (req) => {
    await requireService(ctx, req);
    return withSentinel(await licences.report());
  });

  const readDoc = async (file: string) => {
    try {
      return await readFile(path.join(installRoot(), file), 'utf8');
    } catch {
      return null;
    }
  };
  app.get('/admin/v1/documents', async (req) => {
    await requireService(ctx, req);
    const items = [];
    for (const d of DOCUMENTS)
      items.push({ id: d.id, file: d.file, title: d.title, what: d.what, available: (await readDoc(d.file)) !== null });
    return { items };
  });
  app.get('/admin/v1/documents/:id', async (req, reply) => {
    await requireService(ctx, req);
    const d = DOCUMENTS.find((x) => x.id === (req.params as { id: string }).id);
    if (!d) throw new ApiError(404, 'No such document', 'document_not_found');
    const text = await readDoc(d.file);
    if (text === null) throw new ApiError(404, `${d.file} is not part of this installation`, 'document_not_installed');
    return reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('x-content-type-options', 'nosniff')
      .send(text);
  });

  app.put('/admin/v1/licence', async (req) => {
    const claims = await requireService(ctx, req);
    const text = (req.body as { licence?: unknown } | undefined)?.licence;
    if (typeof text !== 'string' || !text.trim() || text.length > 64_000) {
      throw new ApiError(
        400,
        'Send the licence text as { "licence": "-----BEGIN BAUTA LICENCE-----…" }',
        'invalid_request',
      );
    }
    const report = await licences.activate(text, actorOf(claims)).catch(fail);
    await audit(ctx, req, claims, 'licence.activate', report.licence?.id ?? null, {
      plan: report.licence?.plan,
      expires_at: report.licence?.expires_at,
    });
    // Sentinel follows at once on this server; the others within a minute.
    return withSentinel(report, true);
  });

  app.delete('/admin/v1/licence', async (req) => {
    const claims = await requireService(ctx, req);
    const before = await licences.report();
    const report = await licences.deactivate(actorOf(claims)).catch(fail);
    await audit(ctx, req, claims, 'licence.deactivate', before.licence?.id ?? null, {});
    return withSentinel(report, true);
  });

  app.get('/admin/v1/licence/events', async (req) => {
    await requireService(ctx, req);
    const limit = Number((req.query as { limit?: string }).limit ?? 100);
    return licences.events(Number.isFinite(limit) ? limit : 100);
  });

  // Only when asked (Studio's "Check for updates"): never in the background.
  app.get('/admin/v1/licence/updates', async (req) => {
    await requireService(ctx, req);
    const refresh = ['1', 'true'].includes(String((req.query as { refresh?: string }).refresh ?? ''));
    return updates.check(await licences.report(), refresh);
  });
}
