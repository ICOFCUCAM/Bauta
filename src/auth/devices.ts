import { createHmac, hkdfSync } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import { audit, requireService, requireUser, type Ctx } from '../context.js';
import type { Telemetry } from '../observability/telemetry.js';
import { ApiError } from '../rest/query.js';
import type { Sentinel } from '../sentinel/index.js';
import { userActor, writeAuthAudit } from './audit-trail.js';
import type { Aal } from './session.js';
import type { SecurityNotices } from './notices.js';
import type { DbLike, UserRow } from './users.js';

/**
 * Device trust and sign-in risk.
 *
 * A device is a browser or app a user signs in from. The app sends a long-lived random identifier
 * of its own in the X-Device-Id header (kept in local storage, for example); BautaBase stores only an
 * HMAC of it, so the table can't be used to recognise a device elsewhere. Without the header (any
 * Supabase client as it is) the device is told apart by its user agent instead, and marked
 * unidentified. Each session records its device; signing a device out ends its sessions.
 *
 * A new sign-in is risky when it comes from a device or IP network (/24 for IPv4, /48 for IPv6)
 * the user hasn't signed in from, or after failed attempts on the account. Only once the user has
 * a device on record: the first sign-in after an upgrade, or after sign-up, is not risky. It is
 * recorded in Sentinel, telemetry and the audit trail, and AUTH_SIGNIN_RISK_ACTION decides the rest.
 */

/** The request header that carries the app's device identifier. */
export const DEVICE_HEADER = 'x-device-id';
/** IP networks remembered per device. */
const MAX_NETWORKS = 20;

export interface SignInDevice {
  deviceId: string | null;
  /** The device was not on record for this user before this sign-in. */
  isNew: boolean;
  /** The session must pass MFA (aal2) before its tokens work outside the MFA endpoints. */
  stepUp: boolean;
  /** What was new about it, whatever AUTH_SIGNIN_RISK_SIGNALS says (for the user's risk score). */
  novel?: { device: boolean; network: boolean };
}

interface DeviceRow {
  id: string;
  fingerprint: string;
  networks: string[];
}

/** The device identifier the client sent, if it is a usable one. */
export function deviceIdOf(req: FastifyRequest | undefined): string | null {
  const raw = req?.headers[DEVICE_HEADER];
  const v = typeof raw === 'string' ? raw.trim() : '';
  return /^[\x21-\x7e]{8,200}$/.test(v) ? v : null;
}

/** The network an address belongs to: a /24 for IPv4, a /48 for IPv6. */
export function networkOf(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v4 = ip.startsWith('::ffff:') && isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
  if (isIPv4(v4)) return `${v4.split('.').slice(0, 3).join('.')}.0/24`;
  if (!isIPv6(ip)) return null;
  const [head, tail = ''] = ip.split('%')[0].split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${groups
    .slice(0, 3)
    .map((g) => parseInt(g || '0', 16).toString(16))
    .join(':')}::/48`;
}

const fingerprintKey = (secret: string) => Buffer.from(hkdfSync('sha256', secret, 'bauta', 'device-fingerprint', 32));

export class DeviceTrust {
  private keys: Buffer[];

  constructor(
    private cfg: Config,
    private deps: {
      sentinel: Sentinel;
      notices: SecurityNotices;
      telemetry: () => Telemetry | undefined;
      log: FastifyBaseLogger;
    },
  ) {
    // During a JWT secret rotation, devices recorded under the previous secret are still recognised.
    const prev = cfg.jwtSecretPrevious;
    this.keys = [cfg.jwtSecret, ...(prev && prev !== cfg.jwtSecret ? [prev] : [])].map(fingerprintKey);
  }

  /** The request's device fingerprints: under the current secret first. */
  private fingerprints(req: FastifyRequest) {
    const id = deviceIdOf(req);
    const ua = String(req.headers['user-agent'] ?? '').slice(0, 300);
    const input = id ? `id:${id}` : `ua:${ua}`;
    return { fps: this.keys.map((k) => createHmac('sha256', k).update(input).digest('hex')), identified: !!id };
  }

  /** A new sign-in: record the device, judge the risk and apply AUTH_SIGNIN_RISK_ACTION. */
  async signIn(client: DbLike, user: UserRow, req: FastifyRequest, method: string, aal: Aal): Promise<SignInDevice> {
    const d = this.cfg.auth.devices;
    const ip = req.ip ?? null;
    const net = networkOf(ip);
    const ua = String(req.headers['user-agent'] ?? '').slice(0, 300) || null;
    const account = user.email ?? user.phone;
    const failures = account ? this.deps.sentinel.recentLoginFailures(account) : 0;
    if (account) this.deps.sentinel.clearRecentLoginFailures(account);

    let deviceId: string | null = null;
    let isNew = false;
    let prior = false;
    let knownNetwork = true;
    if (d.tracking) {
      const { fps, identified } = this.fingerprints(req);
      const rows = (
        await client.query(`SELECT id, fingerprint, networks FROM auth.devices WHERE user_id = $1`, [user.id])
      ).rows as DeviceRow[];
      prior = rows.length > 0;
      knownNetwork = !net || rows.some((r) => r.networks.includes(net));
      const known = rows.find((r) => fps.includes(r.fingerprint));
      isNew = !known;
      const networks = [...(known?.networks ?? []).filter((n) => n !== net), ...(net ? [net] : [])].slice(
        -MAX_NETWORKS,
      );
      deviceId = (
        known
          ? await client.query(
              `UPDATE auth.devices SET fingerprint = $2, identified = $3, last_seen_at = now(), ip = $4,
                      user_agent = $5, networks = $6 WHERE id = $1 RETURNING id`,
              [known.id, fps[0], identified, ip, ua, networks],
            )
          : await client.query(
              `INSERT INTO auth.devices (user_id, fingerprint, identified, ip, user_agent, networks)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT (user_id, fingerprint) DO UPDATE SET last_seen_at = now(), ip = EXCLUDED.ip
               RETURNING id`,
              [user.id, fps[0], identified, ip, ua, networks],
            )
      ).rows[0].id as string;
    }
    const novel = { device: prior && isNew, network: prior && !knownNetwork };
    if (user.is_anonymous) return { deviceId, isNew, stepUp: false };

    const signals = [
      ...(prior && isNew ? ['new_device'] : []),
      ...(prior && !knownNetwork ? ['new_network'] : []),
      ...(failures >= d.riskFailures ? ['recent_failures'] : []),
    ].filter((s) => d.riskSignals.includes(s));
    if (!signals.length) return { deviceId, isNew, stepUp: false, novel };

    // The outcome: step-up needs a verified factor; without one (or already at aal2) the user is told.
    let action: 'none' | 'notify' | 'mfa' = d.riskAction;
    if (action === 'mfa') {
      const factors =
        aal === 'aal2'
          ? 0
          : (
              await client.query(
                `SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified'`,
                [user.id],
              )
            ).rows[0].n;
      if (!factors) action = aal === 'aal2' ? 'none' : 'notify';
    }

    const detail = { user_id: user.id, device_id: deviceId, signals, action, method, ...(failures && { failures }) };
    this.deps.sentinel.record({
      ip: ip ?? '',
      kind: 'risky_sign_in',
      category: 'account_takeover',
      severity: signals.includes('recent_failures') ? 3 : 2,
      method: req.method,
      path: req.url.split('?')[0],
      detail,
    });
    this.deps.telemetry()?.log({
      service: 'auth',
      level: 'warn',
      event: 'auth.risky_sign_in',
      request_id: req.id,
      method: req.method,
      path: req.url.split('?')[0].slice(0, 300),
      user_id: user.id,
      ip,
      user_agent: ua,
      message: `Risky sign-in (${signals.join(', ')}): ${action === 'mfa' ? 'MFA required' : action}`,
      data: detail,
    });
    await writeAuthAudit(client, this.cfg, req, {
      action: 'risky_sign_in',
      logType: 'account',
      ...userActor(user),
      traits: { signals, outcome: action, ...(deviceId && { device_id: deviceId }) },
    });
    if (action === 'notify') this.deps.notices.send(user, 'new_sign_in', { ip, userAgent: ua, reasons: signals }, true);
    return { deviceId, isNew, stepUp: action === 'mfa', novel };
  }

  /**
   * Is this request from the session's device? null when the request carries no device id (then
   * only its user agent tells, and the risk engine compares that).
   */
  async matches(client: DbLike, deviceId: string, req: FastifyRequest): Promise<boolean | null> {
    if (!this.cfg.auth.devices.tracking || !deviceIdOf(req)) return null;
    const { fps } = this.fingerprints(req);
    const r = await client.query(`SELECT fingerprint, identified FROM auth.devices WHERE id = $1`, [deviceId]);
    if (!r.rows[0]?.identified) return null;
    return fps.includes(String(r.rows[0].fingerprint));
  }

  /** A refresh: the device was seen again, perhaps on another network. */
  async seen(client: DbLike, deviceId: string, req: FastifyRequest) {
    if (!this.cfg.auth.devices.tracking) return;
    const net = networkOf(req.ip);
    await client.query(
      `UPDATE auth.devices SET last_seen_at = now(), ip = $2,
              networks = CASE WHEN $3::text IS NULL OR $3 = ANY (networks) THEN networks
                              ELSE (array_append(networks, $3))[greatest(1, cardinality(networks) + 2 - $4):] END
        WHERE id = $1`,
      [deviceId, req.ip ?? null, net, MAX_NETWORKS],
    );
  }
}

/** A user's devices with their active sessions; `current` is the device of the caller's session. */
async function listDevices(db: DbLike, userId: string, current?: unknown) {
  const { rows } = await db.query(
    `SELECT d.id, d.identified, d.first_seen_at, d.last_seen_at, d.ip, d.user_agent,
            (SELECT count(DISTINCT t.family)::int FROM auth.refresh_tokens t
              WHERE t.device_id = d.id AND NOT t.revoked AND t.expires_at > now()) AS sessions
       FROM auth.devices d WHERE d.user_id = $1 ORDER BY d.last_seen_at DESC`,
    [userId],
  );
  return rows.map((r) => ({ ...r, current: !!current && r.id === current }));
}

/** Sign a device out: end its sessions, then forget it (a later sign-in from it is a new device). */
async function revokeDevice(ctx: Ctx, userId: string, deviceId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(deviceId)) throw new ApiError(404, 'Device not found', 'device_not_found');
  const c = await ctx.db.pool.connect();
  try {
    await c.query('BEGIN');
    const d = await c.query(`SELECT id FROM auth.devices WHERE id = $1 AND user_id = $2 FOR UPDATE`, [
      deviceId,
      userId,
    ]);
    if (!d.rowCount) throw new ApiError(404, 'Device not found', 'device_not_found');
    const ended = await c.query(
      `UPDATE auth.refresh_tokens SET revoked = true WHERE device_id = $1 AND NOT revoked RETURNING family`,
      [deviceId],
    );
    const families = [...new Set(ended.rows.map((r) => String(r.family)))];
    await c.query(`DELETE FROM auth.devices WHERE id = $1`, [deviceId]);
    await c.query('COMMIT');
    for (const f of families) ctx.jwt.revoked?.add(f);
    await ctx.jwt.revoked?.sync().catch(() => {});
    return families.length;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export function deviceRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/auth/v1/devices', async (req) => {
    const c = await requireUser(ctx, req);
    return listDevices(ctx.db, c.sub, c.device_id);
  });

  app.delete('/auth/v1/devices/:id', async (req, reply) => {
    const c = await requireUser(ctx, req);
    const { id } = req.params as { id: string };
    await revokeDevice(ctx, c.sub, id);
    await writeAuthAudit(ctx.db, ctx.cfg, req, {
      action: 'device_revoked',
      logType: 'account',
      actorId: c.sub,
      actorUsername: String(c.email ?? c.phone ?? ''),
      traits: { device_id: id },
    }).catch((err: Error) => ctx.log.warn(`auth audit log: ${err.message}`));
    return reply.code(204).send();
  });

  app.get('/auth/v1/admin/users/:id/devices', async (req) => {
    await requireService(ctx, req);
    const { id } = req.params as { id: string };
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'User not found', 'user_not_found');
    return listDevices(ctx.db, id);
  });

  app.delete('/auth/v1/admin/users/:id/devices/:did', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id, did } = req.params as { id: string; did: string };
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'User not found', 'user_not_found');
    const sessions = await revokeDevice(ctx, id, did);
    await audit(ctx, req, admin, 'user.device.revoke', id, { device_id: did, sessions });
    return reply.code(204).send();
  });
}
