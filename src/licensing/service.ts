import type { FastifyBaseLogger } from 'fastify';
import type { Database } from '../db/index.js';
import { LicenceError, statusOf, verifyLicence, type LicencePayload, type LicenceStatus } from './format.js';
import { trustedKeys } from './keys.js';

/** What the API, Studio and the server commands show. */
export interface LicenceReport extends LicenceStatus {
  installation_id: string;
  licence: null | {
    id: string;
    licensee: string;
    plan: string;
    edition: string;
    installations: string[];
    entitlements: LicencePayload['entitlements'];
    issued_at: string;
    starts_at: string;
    expires_at: string;
    updates_until: string;
    grace_days: number;
    activated_at: string;
    activated_by: string;
  };
}

const HOUR = 3_600_000;

/**
 * Licensing (BEFORE-STRIPE L1, L2): the installation's identity, activating and removing licences,
 * their status and history. Nothing here ever stops the backend: an expired, missing or invalid
 * licence only changes what is reported (and, later, whether updates are authorised). Licence
 * checks are local; they send nothing anywhere.
 */
export class LicenceService {
  private timer?: NodeJS.Timeout;
  private lastState?: string;

  constructor(
    private db: Database,
    private log: FastifyBaseLogger,
    private now: () => number = Date.now,
  ) {}

  async installationId(): Promise<string> {
    // The migration creates the row; this covers a database restored from before it.
    const r = await this.db.query<{ installation_id: string }>(
      `WITH ins AS (INSERT INTO stopalava.installation DEFAULT VALUES ON CONFLICT DO NOTHING RETURNING installation_id)
       SELECT installation_id FROM ins UNION ALL SELECT installation_id FROM stopalava.installation LIMIT 1`,
    );
    return r.rows[0].installation_id;
  }

  /** Verify licence text for this installation, without activating it. */
  async check(text: string): Promise<LicencePayload> {
    const payload = verifyLicence(text, trustedKeys());
    const installation = await this.installationId();
    if (!payload.installations.includes(installation)) {
      throw new LicenceError(
        'wrong_installation',
        `This licence is for another installation. This installation's id is ${installation}: send it with your order or transfer request.`,
      );
    }
    return payload;
  }

  /** Activate a licence (replacing the current one, as a renewal does). */
  async activate(text: string, actor: string): Promise<LicenceReport> {
    const payload = await this.check(text);
    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');
      const prev = await client.query<{ id: string }>(
        `UPDATE stopalava.licences SET deactivated_at = now(), deactivated_by = $1
          WHERE deactivated_at IS NULL RETURNING id`,
        [actor],
      );
      await client.query(
        `INSERT INTO stopalava.licences (id, licence, payload, activated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET licence = EXCLUDED.licence, payload = EXCLUDED.payload,
           activated_at = now(), activated_by = EXCLUDED.activated_by, deactivated_at = NULL, deactivated_by = NULL`,
        [payload.id, text.trim(), payload, actor],
      );
      const replaced = prev.rows.map((r) => r.id).filter((id) => id !== payload.id);
      await client.query(
        `INSERT INTO stopalava.licence_events (action, licence_id, actor, detail) VALUES ($1, $2, $3, $4)`,
        [
          replaced.length ? 'renewed' : 'activated',
          payload.id,
          actor,
          { plan: payload.plan, expires_at: payload.expires_at, ...(replaced.length ? { replaced } : {}) },
        ],
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    this.lastState = undefined;
    return this.report();
  }

  /** Remove the active licence (deactivation, e.g. before moving to new infrastructure). */
  async deactivate(actor: string): Promise<LicenceReport> {
    const r = await this.db.query<{ id: string }>(
      `UPDATE stopalava.licences SET deactivated_at = now(), deactivated_by = $1
        WHERE deactivated_at IS NULL RETURNING id`,
      [actor],
    );
    if (!r.rows[0]) throw new LicenceError('no_licence', 'No licence is active');
    await this.event('deactivated', r.rows[0].id, actor);
    this.lastState = undefined;
    return this.report();
  }

  private async active(): Promise<{ payload: LicencePayload; activated_at: string; activated_by: string } | null> {
    const r = await this.db.query<{ licence: string; activated_at: Date; activated_by: string }>(
      `SELECT licence, activated_at, activated_by FROM stopalava.licences WHERE deactivated_at IS NULL`,
    );
    const row = r.rows[0];
    if (!row) return null;
    // Re-verified on every read: a licence that no longer verifies (its key was withdrawn) is ignored.
    try {
      return {
        payload: verifyLicence(row.licence, trustedKeys()),
        activated_at: row.activated_at.toISOString(),
        activated_by: row.activated_by,
      };
    } catch (e) {
      this.log.warn({ err: e }, 'the active licence no longer verifies');
      return null;
    }
  }

  async report(): Promise<LicenceReport> {
    const [installation_id, act] = await Promise.all([this.installationId(), this.active()]);
    const status = statusOf(act?.payload ?? null, this.now());
    if (act && !act.payload.installations.includes(installation_id)) {
      // The database was copied to another installation identity: treat as unlicensed.
      return { installation_id, licence: null, ...statusOf(null, this.now()) };
    }
    const p = act?.payload;
    return {
      installation_id,
      ...status,
      licence: p
        ? {
            id: p.id,
            licensee: p.licensee,
            plan: p.plan,
            edition: p.edition,
            installations: p.installations,
            entitlements: p.entitlements,
            issued_at: p.issued_at,
            starts_at: p.starts_at,
            expires_at: p.expires_at,
            updates_until: p.updates_until ?? p.expires_at,
            grace_days: p.grace_days,
            activated_at: act!.activated_at,
            activated_by: act!.activated_by,
          }
        : null,
    };
  }

  async events(limit = 100) {
    const r = await this.db.query(
      `SELECT at, action, licence_id, actor, detail FROM stopalava.licence_events ORDER BY at DESC, id DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    return r.rows;
  }

  private async event(action: string, licenceId: string | null, actor: string, detail: Record<string, unknown> = {}) {
    await this.db.query(
      `INSERT INTO stopalava.licence_events (action, licence_id, actor, detail) VALUES ($1, $2, $3, $4)`,
      [action, licenceId, actor, detail],
    );
  }

  /**
   * Record state changes (expiring, grace, expired) once each, and log them. Run hourly; with
   * several servers, a change is recorded once per licence and state.
   */
  async tick(): Promise<void> {
    const r = await this.report();
    if (r.state === this.lastState) return;
    this.lastState = r.state;
    if (!r.licence || !['expiring', 'grace', 'expired'].includes(r.state)) return;
    const done = await this.db.query(
      `SELECT 1 FROM stopalava.licence_events WHERE licence_id = $1 AND action = $2 AND actor = 'system'`,
      [r.licence.id, r.state],
    );
    if (done.rowCount) return;
    await this.event(r.state, r.licence.id, 'system', { expires_at: r.licence.expires_at });
    this.log.warn({ licence: r.licence.id, state: r.state }, r.warnings[0] ?? `licence ${r.state}`);
  }

  start(): void {
    const run = () => this.tick().catch((err) => this.log.warn({ err }, 'licence check failed'));
    void run();
    this.timer = setInterval(run, HOUR);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
