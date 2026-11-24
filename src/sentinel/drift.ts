import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { KeyRing } from '../auth/keys.js';

/**
 * Configuration drift detection (design 11). The security-relevant settings of the running server,
 * as names and values with no secrets in them, can be approved as a baseline; any later difference
 * is drift, reported by the posture audit and in Studio.
 */

export type Settings = Record<string, string | number | boolean | null>;

export function securitySettings(cfg: Config, keys?: KeyRing): Settings {
  const signer = keys?.signer();
  return {
    security_profile: cfg.securityProfile,
    environment: cfg.env,
    cors_origins: [...cfg.corsOrigins].sort().join(', '),
    studio_enabled: cfg.studioEnabled,
    admin_require_mfa: cfg.adminRequireMfa,
    access_token_ttl: cfg.accessTokenTtlSec,
    refresh_token_ttl: cfg.refreshTokenTtlSec,
    signing: signer ? `${signer.algorithm} key` : 'HS256 shared secret',
    third_party_issuers:
      cfg.auth.thirdPartyIssuers
        .map((i) => i.issuer)
        .sort()
        .join(', ') || null,
    email_confirm: cfg.auth.emailConfirm,
    anonymous_sign_ins: cfg.auth.anonymousEnabled,
    captcha: cfg.auth.captcha?.provider ?? null,
    hook_before_user_created: Boolean(cfg.auth.hooks.beforeUserCreated),
    hook_before_user_login: Boolean(cfg.auth.hooks.beforeUserLogin),
    hook_send_email: Boolean(cfg.auth.hooks.sendEmail),
    custom_access_token_hook: Boolean(cfg.auth.accessTokenHook),
    sentinel_enabled: cfg.sentinel.enabled,
    sentinel_block_score: cfg.sentinel.blockScore,
    sentinel_rate_limit_per_min: cfg.sentinel.rateLimitPerMin,
    sentinel_brute_force_threshold: cfg.sentinel.bruteForceThreshold,
    sentinel_block_seconds: cfg.sentinel.blockSeconds,
    sentinel_rule_feed: Boolean(cfg.sentinel.ruleFeedUrl),
    functions_default_outbound: cfg.functions.defaultOutbound,
    webhooks_private_networks: cfg.webhooks.allowPrivateNetworks,
    security_event_retention_days: cfg.retention.securityEventDays,
    security_event_archive: cfg.retention.archiveSecurityEvents,
  };
}

export interface DriftItem {
  setting: string;
  approved: Settings[string] | undefined;
  current: Settings[string] | undefined;
}

export class DriftDetector {
  constructor(
    private db: Database,
    private cfg: Config,
    private keys?: KeyRing,
  ) {}

  current() {
    return securitySettings(this.cfg, this.keys);
  }

  async baseline(): Promise<{ settings: Settings; approved_by: string; approved_at: Date } | null> {
    const { rows } = await this.db.query(`SELECT settings, approved_by, approved_at FROM sentinel.config_baseline`);
    return rows[0] ?? null;
  }

  async approve(by: string) {
    await this.db.query(
      `INSERT INTO sentinel.config_baseline (id, settings, approved_by) VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, approved_by = EXCLUDED.approved_by, approved_at = now()`,
      [JSON.stringify(this.current()), by],
    );
  }

  /** Differences from the approved baseline; null when nothing has been approved yet. */
  async drift(): Promise<DriftItem[] | null> {
    const b = await this.baseline();
    if (!b) return null;
    const now = this.current();
    const keys = new Set([...Object.keys(b.settings), ...Object.keys(now)]);
    return [...keys]
      .filter((k) => JSON.stringify(b.settings[k] ?? null) !== JSON.stringify(now[k] ?? null))
      .map((k) => ({ setting: k, approved: b.settings[k], current: now[k] }));
  }
}
