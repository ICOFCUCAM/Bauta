import { randomBytes } from 'node:crypto';

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required environment variable ${name}`);
}

function int(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer`);
  return n;
}

export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  jwtSecret: string;
  jwtSecretIsEphemeral: boolean;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  storageDir: string;
  maxUploadBytes: number;
  sentinel: {
    enabled: boolean;
    /** Anomaly score at which a request is rejected. */
    blockScore: number;
    /** Requests per IP per minute before throttling. */
    rateLimitPerMin: number;
    /** Failed logins per IP (or per account) within 15 min before lockout. */
    bruteForceThreshold: number;
    /** Seconds an IP stays blocked after automatic blocking. */
    blockSeconds: number;
    /** Optional URL of a JSON rule feed, checked periodically for new attack signatures. */
    ruleFeedUrl?: string;
    /** Ed25519 public key (PEM) the feed must be signed with. Required when a feed URL is set. */
    ruleFeedPublicKey?: string;
    ruleFeedIntervalSec: number;
    auditIntervalSec: number;
    trustProxy: boolean;
    /** IPs never rate-limited or blocked (e.g. your monitoring). */
    allowlist: string[];
  };
}

export function loadConfig(): Config {
  const jwtSecretRaw = process.env.STOPALAVA_JWT_SECRET;
  const jwtSecret = jwtSecretRaw && jwtSecretRaw.length > 0 ? jwtSecretRaw : randomBytes(48).toString('base64url');
  return {
    port: int('PORT', 8000),
    host: env('HOST', '0.0.0.0'),
    databaseUrl: env('DATABASE_URL', 'postgres://postgres@127.0.0.1:5432/postgres'),
    jwtSecret,
    jwtSecretIsEphemeral: !jwtSecretRaw,
    accessTokenTtlSec: int('ACCESS_TOKEN_TTL', 3600),
    refreshTokenTtlSec: int('REFRESH_TOKEN_TTL', 60 * 60 * 24 * 30),
    storageDir: env('STORAGE_DIR', './storage-data'),
    maxUploadBytes: int('MAX_UPLOAD_BYTES', 50 * 1024 * 1024),
    sentinel: {
      enabled: env('SENTINEL_ENABLED', 'true') !== 'false',
      blockScore: int('SENTINEL_BLOCK_SCORE', 5),
      rateLimitPerMin: int('SENTINEL_RATE_LIMIT_PER_MIN', 600),
      bruteForceThreshold: int('SENTINEL_BRUTE_FORCE_THRESHOLD', 10),
      blockSeconds: int('SENTINEL_BLOCK_SECONDS', 900),
      ruleFeedUrl: process.env.SENTINEL_RULE_FEED_URL || undefined,
      ruleFeedPublicKey: process.env.SENTINEL_RULE_FEED_PUBLIC_KEY || undefined,
      ruleFeedIntervalSec: int('SENTINEL_RULE_FEED_INTERVAL', 3600),
      auditIntervalSec: int('SENTINEL_AUDIT_INTERVAL', 900),
      trustProxy: env('TRUST_PROXY', 'false') === 'true',
      allowlist: env('SENTINEL_ALLOWLIST', '').split(',').map((s) => s.trim()).filter(Boolean),
    },
  };
}
