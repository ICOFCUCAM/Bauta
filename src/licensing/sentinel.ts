import type { FastifyBaseLogger } from 'fastify';
import type { Database } from '../db/index.js';
import type { LicenceReport, LicenceService } from './service.js';

/**
 * Whether Sentinel may run on this installation (owner decision, December 2026; CONTROL-PLANE.md
 * §5.1). Sentinel is commercial: on a self-hosted installation it runs only with an active
 * licence (active, expiring or in its grace period). The Bautabase cloud runs on a licence of the
 * "cloud" edition, issued and signed like any other, so there is no setting that turns it on.
 *
 * What stops without a licence: signature rules (the WAF), behavioural detection, automatic and
 * manual IP blocks, upload inspection and virus scanning, the posture audit and the Sentinel
 * workspace. What never depends on a licence: the per-address and sign-in rate limits, account
 * lockout after failed sign-ins, limits per key and per user, row level security, API key checks,
 * upload size and type limits, the SSRF guard and the audit log.
 *
 * Advanced Sentinel (the "advanced_sentinel" feature, and every cloud licence) adds the signed
 * remote rule feed and custom rules.
 */
export type SentinelReason =
  /** An active (or expiring, or in-grace) licence. */
  | 'licensed'
  /** A licence of the cloud edition: always full Sentinel. */
  | 'cloud'
  /** An installation upgraded from a version where Sentinel needed no licence: a time-limited bridge. */
  | 'transition'
  | 'unlicensed'
  | 'expired'
  | 'not_yet_valid';

export interface SentinelEntitlement {
  active: boolean;
  advanced: boolean;
  reason: SentinelReason;
  /** When the upgrade bridge ends (null when there is none or it is over). */
  transition_ends_at: string | null;
  /** When Sentinel stops unless the licence is renewed (grace end), if known. */
  stops_at: string | null;
  message: string;
}

let grantedForTests = false;
/** For tests only: run Sentinel as if licensed. Not reachable from configuration or the API. */
export function grantSentinelForTests(on = true): void {
  grantedForTests = on;
}

const REFRESH_MS = 60_000;

export function entitlementOf(report: LicenceReport, transitionUntil: Date | null, now: number): SentinelEntitlement {
  const lic = report.licence;
  if (lic && report.licensed) {
    const cloud = lic.edition === 'cloud';
    return {
      active: true,
      advanced: cloud || lic.entitlements.features.includes('advanced_sentinel'),
      reason: cloud ? 'cloud' : 'licensed',
      transition_ends_at: null,
      stops_at: report.grace_ends_at,
      message:
        report.state === 'grace'
          ? `Sentinel is running in the licence's grace period; it stops on ${report.grace_ends_at?.slice(0, 10)} unless the licence is renewed.`
          : report.state === 'expiring'
            ? `Sentinel is licensed; the licence expires in ${report.days_left} day${report.days_left === 1 ? '' : 's'}.`
            : 'Sentinel is licensed and running.',
    };
  }
  if (transitionUntil && transitionUntil.getTime() > now) {
    const until = transitionUntil.toISOString();
    return {
      active: true,
      advanced: true,
      reason: 'transition',
      transition_ends_at: until,
      stops_at: until,
      message: `Sentinel now needs a licence on self-hosted installations. This installation was upgraded from an earlier version, so Sentinel keeps running until ${until.slice(0, 10)}. Activate a licence before then to keep it.`,
    };
  }
  const reason: SentinelReason =
    report.state === 'expired' ? 'expired' : report.state === 'not_yet_valid' ? 'not_yet_valid' : 'unlicensed';
  return {
    active: false,
    advanced: false,
    reason,
    transition_ends_at: null,
    stops_at: null,
    message:
      reason === 'expired'
        ? 'The licence has expired, so Sentinel is off. BautaBase’s built-in protections (rate limits, sign-in lockout, row level security, API key checks) keep running. Renew the licence to turn Sentinel back on.'
        : reason === 'not_yet_valid'
          ? 'The licence has not started yet, so Sentinel is off until it does. BautaBase’s built-in protections keep running.'
          : 'Sentinel needs a licence on self-hosted installations, so it is off. BautaBase’s built-in protections (rate limits, sign-in lockout, row level security, API key checks) keep running.',
  };
}

/**
 * Holds the current entitlement for the hot path (a plain field read per request) and refreshes it
 * from the database every minute, and at once after a licence is activated or removed, so every
 * server of a project follows within a minute. Changes are recorded as licence events.
 */
export class SentinelLicence {
  private state: SentinelEntitlement = {
    active: false,
    advanced: false,
    reason: 'unlicensed',
    transition_ends_at: null,
    stops_at: null,
    message: 'Checking the licence…',
  };
  private timer?: NodeJS.Timeout;
  private loaded = false;
  /** Called after a change between on and off (not on the first load). */
  onChange?: (e: SentinelEntitlement) => void;

  constructor(
    private db: Database,
    private licences: LicenceService,
    private log: FastifyBaseLogger,
    private now: () => number = Date.now,
  ) {}

  /** The entitlement as last read; cheap enough for every request. */
  get current(): SentinelEntitlement {
    if (grantedForTests)
      return {
        active: true,
        advanced: true,
        reason: 'licensed',
        transition_ends_at: null,
        stops_at: null,
        message: 'Sentinel is licensed (test run).',
      };
    return this.state;
  }
  get active(): boolean {
    return this.current.active;
  }
  get advanced(): boolean {
    return this.current.advanced;
  }

  async refresh(): Promise<SentinelEntitlement> {
    const [report, t] = await Promise.all([
      this.licences.report(),
      this.db.query<{ until: Date | null }>(
        `SELECT sentinel_transition_until AS until FROM bauta.installation LIMIT 1`,
      ),
    ]);
    const next = entitlementOf(report, t.rows[0]?.until ?? null, this.now());
    const prev = this.state;
    this.state = next;
    if (!this.loaded) {
      this.loaded = true;
      if (!next.active) this.log.warn(next.message);
      return next;
    }
    // Under the test grant the real state does not decide anything, so nothing is recorded.
    if (
      !grantedForTests &&
      (prev.active !== next.active || prev.advanced !== next.advanced || prev.reason !== next.reason)
    ) {
      await this.record(next, prev);
      this.onChange?.(next);
    }
    return next;
  }

  /** One event per change, written once even with several servers (keyed by the minute and reason). */
  private async record(next: SentinelEntitlement, prev: SentinelEntitlement) {
    const action = next.active ? (prev.active ? 'sentinel_changed' : 'sentinel_enabled') : 'sentinel_disabled';
    const level = next.active ? 'info' : 'warn';
    this.log[level]({ reason: next.reason, previous: prev.reason }, next.message);
    await this.db
      .query(
        `INSERT INTO bauta.licence_events (action, licence_id, actor, detail)
         SELECT $1, NULL, 'system', $2::jsonb
          WHERE NOT EXISTS (
            SELECT 1 FROM bauta.licence_events
             WHERE action = $1 AND actor = 'system' AND detail->>'reason' = $3 AND at > now() - interval '5 minutes')`,
        [action, JSON.stringify({ reason: next.reason, previous: prev.reason, advanced: next.advanced }), next.reason],
      )
      .catch((err) => this.log.warn({ err }, 'could not record the Sentinel licence change'));
  }

  start(): void {
    const run = () => this.refresh().catch((err) => this.log.warn({ err }, 'Sentinel licence check failed'));
    this.timer = setInterval(run, REFRESH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
