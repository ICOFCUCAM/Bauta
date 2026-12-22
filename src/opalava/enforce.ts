import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';
import type { SharedCounters } from '../sentinel/counters.js';
import { contains, parseNet, type Net } from './protocol.js';

/**
 * Restrictions in force because of OPALAVA decisions, held in memory on every server and read
 * from bauta.opalava_restrictions (reloaded on a coordination message and every 15 seconds, so a
 * server that missed one catches up). Checking a request costs nothing while there are none.
 */

/** Admin routes that hand out data in bulk: refused while suspend_export is in force. */
export const EXPORT_ROUTES = new Set([
  '/admin/v1/database/export',
  '/admin/v1/logs/export',
  '/admin/v1/settings/export',
  '/admin/v1/auth/users/:id/export',
  '/sentinel/v1/audit-log/export',
  '/sentinel/v1/events/export',
  '/sentinel/v1/incidents/:id/export',
]);

interface Expiring {
  expiresAt: number;
}
interface Block extends Expiring {
  net: Net;
}
interface Limit extends Expiring {
  id: string;
  target: 'ip' | 'user' | 'route';
  /** An address, a user id or "METHOD /route". */
  value: string;
  perMinute: number;
}

export interface RestrictionRow {
  id: string;
  action: string;
  target: Record<string, unknown>;
  expires_at: Date | null;
}

const MINUTE = 60_000;

export class Enforcer {
  private blocks: Block[] = [];
  private limits: Limit[] = [];
  private exportsUntil = 0;
  private mfa = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  /** Requests refused since start, by kind (shown in the status). */
  readonly refused = { blocked: 0, rate_limited: 0, export_suspended: 0 };

  constructor(
    private db: Database,
    private counters: SharedCounters,
    private warn: (m: string) => void,
  ) {}

  /** The user a request acts for (a verified access token), only needed for per-user limits. */
  userOf?: (req: FastifyRequest) => Promise<string | undefined>;

  async start() {
    await this.load().catch((e) => this.warn(`opalava: loading restrictions failed: ${(e as Error).message}`));
    this.timer = setInterval(() => void this.load().catch(() => {}), 15_000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async load() {
    const { rows } = await this.db.query<RestrictionRow>(
      `SELECT id::text, action, target, expires_at FROM bauta.opalava_restrictions
        WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
    );
    this.set(rows);
  }

  /** Replace the state with these rows (also used right after a change on this server). */
  set(rows: RestrictionRow[]) {
    const blocks: Block[] = [];
    const limits: Limit[] = [];
    const mfa = new Map<string, number>();
    let exportsUntil = 0;
    for (const r of rows) {
      const expiresAt = r.expires_at ? new Date(r.expires_at).getTime() : Number.MAX_SAFE_INTEGER;
      const t = r.target;
      if (r.action === 'block_ip') {
        const net = parseNet(String(t.cidr ?? ''));
        if (net) blocks.push({ net, expiresAt });
      } else if (r.action === 'rate_limit') {
        const target = t.target as Limit['target'];
        if (['ip', 'user', 'route'].includes(target))
          limits.push({ id: r.id, target, value: String(t.value), perMinute: Number(t.perMinute), expiresAt });
      } else if (r.action === 'suspend_export') exportsUntil = Math.max(exportsUntil, expiresAt);
      else if (r.action === 'require_mfa' && typeof t.userId === 'string')
        mfa.set(t.userId, Math.max(mfa.get(t.userId) ?? 0, expiresAt));
    }
    Object.assign(this, { blocks, limits, mfa, exportsUntil });
  }

  get active() {
    return this.blocks.length + this.limits.length + this.mfa.size + (this.exportsSuspended ? 1 : 0);
  }

  get exportsSuspended() {
    return this.exportsUntil > Date.now();
  }

  /** Must a session of this user pass MFA (require_mfa)? */
  mfaRequired(userId: string) {
    return (this.mfa.get(userId) ?? 0) > Date.now();
  }

  blocked(ip: string) {
    const now = Date.now();
    return this.blocks.some((b) => b.expiresAt > now && contains(b.net, ip));
  }

  register(app: FastifyInstance) {
    app.addHook('onRequest', async (req, reply) => {
      if (!this.blocks.length && !this.limits.length && !this.exportsUntil) return;
      const now = Date.now();
      const ip = req.ip;
      if (this.blocks.length && this.blocked(ip)) {
        this.refused.blocked++;
        return reply
          .code(403)
          .send({ error: 'blocked', message: 'Your address is temporarily blocked by a security decision' });
      }
      const route = req.routeOptions.url ?? '';
      if (this.exportsUntil > now && EXPORT_ROUTES.has(route)) {
        this.refused.export_suspended++;
        return reply.code(423).send({
          error: 'exports_suspended',
          message: 'Exports are suspended by a security decision; an administrator can lift it in Security decisions',
        });
      }
      if (!this.limits.length) return;
      let userId: string | undefined;
      let userLooked = false;
      for (const l of this.limits) {
        if (l.expiresAt <= now) continue;
        let key: string | null = null;
        if (l.target === 'ip' && ip === l.value) key = ip;
        else if (l.target === 'route' && `${req.method} ${route}` === l.value)
          key = ip; // per client address
        else if (l.target === 'user') {
          if (!userLooked) {
            userLooked = true;
            userId = await this.userOf?.(req).catch(() => undefined);
          }
          if (userId === l.value) key = userId;
        }
        if (key === null) continue;
        const { count, resetMs } = this.counters.hit(`opalava:${l.id}:${key}`, MINUTE);
        if (count > l.perMinute) {
          this.refused.rate_limited++;
          return reply
            .code(429)
            .header('Retry-After', String(Math.max(1, Math.ceil(resetMs / 1000))))
            .send({ error: 'rate_limited', message: 'Too many requests (limited by a security decision)' });
        }
      }
    });
  }
}
