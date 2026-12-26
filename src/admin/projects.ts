import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { requireService, type Ctx } from '../context.js';
import { guardedFetch } from '../storage/outbound.js';
import { VERSION } from '../version.js';

/**
 * Projects and the project switcher (items 488/503). Several BautaBase projects can run on one server
 * (`bauta deploy add-project`); each is its own BautaBase, database, members and secrets. A project
 * learns about its siblings only from the deployment's project list, registry/projects.json,
 * which `bauta deploy add-project` / `remove-project` / `projects` write and mount read-only at
 * /data/deployment. That file holds names, domains and versions, nothing else; every address is
 * rebuilt here from the domain (https only), so a link can never point anywhere else. Switching
 * is a link to the other project's Studio, where people sign in with that project's own
 * accounts: no credential, session or permission crosses from one project to another.
 */

const NAME_RE = /^[a-z][a-z0-9-]{1,29}$/;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const VERSION_RE = /^[0-9A-Za-z.+-]{1,40}$/;

export interface ListedProject {
  name: string;
  domain: string;
  url: string;
  studio_url: string;
  /** The version the project list recorded (it is refreshed by `bauta deploy projects`). */
  registered_version: string | null;
  /** The version the project reports now, when it answers. */
  version: string | null;
  status: 'up' | 'not_ready' | 'unreachable';
  current: boolean;
}

/** Read the project list; entries that don't look exactly like the generated ones are skipped. */
export async function readRegistry(file: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { configured: false as const, error: code === 'ENOENT' || code === 'ENOTDIR' ? null : 'unreadable' };
  }
  const r = raw as { format?: unknown; updated_at?: unknown; projects?: unknown };
  if (r?.format !== 'bauta-projects/1' || !Array.isArray(r.projects))
    return { configured: false as const, error: 'unreadable' };
  const seen = new Set<string>();
  const projects: { name: string; domain: string; version: string | null }[] = [];
  for (const p of r.projects.slice(0, 200) as { name?: unknown; domain?: unknown; version?: unknown }[]) {
    const name = typeof p?.name === 'string' ? p.name : '';
    const domain = typeof p?.domain === 'string' ? p.domain.toLowerCase() : '';
    if (!NAME_RE.test(name) || !DOMAIN_RE.test(domain) || seen.has(name)) continue;
    seen.add(name);
    projects.push({
      name,
      domain,
      version: typeof p.version === 'string' && VERSION_RE.test(p.version) ? p.version : null,
    });
  }
  return {
    configured: true as const,
    updated_at: typeof r.updated_at === 'string' && !Number.isNaN(Date.parse(r.updated_at)) ? r.updated_at : null,
    projects,
  };
}

/** Is a sibling up? Its public /health and /health/ready, as anyone on the internet sees them. */
export async function projectStatus(
  fetcher: typeof fetch,
  domain: string,
): Promise<{ status: ListedProject['status']; version: string | null }> {
  try {
    const signal = AbortSignal.timeout(4000);
    const [h, r] = await Promise.all([
      fetcher(`https://${domain}/health`, { signal }),
      fetcher(`https://${domain}/health/ready`, { signal }),
    ]);
    const body = h.ok ? ((await h.json().catch(() => null)) as { version?: unknown; release?: unknown } | null) : null;
    await r.text().catch(() => '');
    const v = body?.release ?? body?.version;
    const version = typeof v === 'string' && VERSION_RE.test(v) ? v : null;
    if (!h.ok) return { status: 'unreachable', version: null };
    return { status: r.ok ? 'up' : 'not_ready', version };
  } catch {
    return { status: 'unreachable', version: null };
  }
}

export function projectsRoutes(app: FastifyInstance, ctx: Ctx, fetcher?: typeof fetch) {
  // Siblings are public addresses: private ones are refused like webhooks' (outside development).
  const probe = fetcher ?? guardedFetch(ctx.cfg.webhooks.allowPrivateNetworks, ctx.cfg.env === 'production');
  const cache = new Map<string, { at: number; value: ReturnType<typeof projectStatus> }>();
  const status = (domain: string) => {
    const hit = cache.get(domain);
    if (hit && Date.now() - hit.at < 30_000) return hit.value;
    const value = projectStatus(probe, domain);
    cache.set(domain, { at: Date.now(), value });
    return value;
  };
  const host = (u: string | undefined) => {
    try {
      return u ? new URL(u).hostname.toLowerCase() : null;
    } catch {
      return null;
    }
  };

  app.get('/admin/v1/projects', async (req) => {
    await requireService(ctx, req);
    const reg = await readRegistry(ctx.cfg.projectsRegistry);
    const own = new Set(
      [host(ctx.cfg.auth.externalUrl), host(ctx.cfg.connect.apiUrl)].filter((x): x is string => Boolean(x)),
    );
    if (!reg.configured)
      return {
        configured: false,
        error: reg.error,
        updated_at: null,
        current: null,
        projects: [] as ListedProject[],
      };
    const projects: ListedProject[] = await Promise.all(
      reg.projects.map(async (p) => {
        const current = own.has(p.domain);
        const live = current ? { status: 'up' as const, version: VERSION } : await status(p.domain);
        return {
          name: p.name,
          domain: p.domain,
          url: `https://${p.domain}`,
          studio_url: `https://${p.domain}/studio/`,
          registered_version: p.version,
          version: live.version,
          status: live.status,
          current,
        };
      }),
    );
    return {
      configured: true,
      error: null,
      updated_at: reg.updated_at,
      current: projects.find((p) => p.current)?.name ?? null,
      projects,
    };
  });
}
