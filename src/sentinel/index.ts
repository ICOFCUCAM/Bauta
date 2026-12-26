import { readFile } from 'node:fs/promises';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { Coordinator, CoordinationMessage } from '../coordination.js';
import { MemoryBackend, SharedCounters } from './counters.js';
import { compileRules, inspect, validateRule, type CompiledRule, type RuleDef, type Match } from './rules.js';
import { redact } from '../observability/telemetry.js';

export interface SecurityEvent {
  ip: string;
  kind: string;
  rule_id?: string | null;
  category?: string | null;
  severity: number;
  method?: string | null;
  path?: string | null;
  detail?: Record<string, unknown>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface ProxyStats {
  since: number;
  requests: number;
  /** Requests with X-Forwarded-For from a private address while TRUST_PROXY is off. */
  untrusted: number;
  untrustedPeer?: string;
  /** Requests with X-Forwarded-For from a public address while TRUST_PROXY=true. */
  spoofable: number;
  spoofablePeer?: string;
}
const newProxyStats = (): ProxyStats => ({ since: Date.now(), requests: 0, untrusted: 0, spoofable: 0 });

/** Loopback, private, link-local, carrier-grade NAT and unique-local addresses. */
export function isPrivateAddress(ip: string): boolean {
  const a = ip.replace(/^::ffff:/, '').toLowerCase();
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (m) {
    const [x, y] = [Number(m[1]), Number(m[2])];
    return (
      x === 10 ||
      x === 127 ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 169 && y === 254) ||
      (x === 100 && y >= 64 && y <= 127)
    );
  }
  return a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
}
const REPUTATION_WINDOW = 10 * MINUTE;
const LOGIN_WINDOW = 15 * MINUTE;
const SCAN_WINDOW = 5 * MINUTE;
const SCAN_DISTINCT_404 = 25;
const MAX_TRACKED_IPS = 100_000;
const MAX_EVENT_BUFFER = 5_000;

/**
 * Sentinel: the self-defending layer. It combines
 *  - signature rules (bundled + signed remote feed + custom) against known attack tricks,
 *  - behavioural detection for tricks no signature knows yet (scanning, spraying, floods,
 *    token replay, schema probing), and
 *  - automatic, expiring IP blocks shared across instances through the database.
 * Counters are shared between servers (SharedCounters), and blocks and rule changes reach the
 * other servers at once through the Coordinator (design 03).
 */
export type RuleMode = 'observe' | 'enforce' | 'off';
export interface RuleException {
  id: number;
  ruleId: string;
  pathPrefix: string | null;
  ip: string | null;
}

/**
 * Raw bodies (Buffers) are inspected when they are text: Edge Functions receive JSON, forms and
 * text unparsed. Storage uploads are file contents: the upload checks (uploads.ts) inspect those
 * instead. Binary types are not inspected.
 */
const TEXT_BODY =
  /^(application\/(json|[\w.+-]+\+json|x-www-form-urlencoded|xml|[\w.+-]+\+xml|graphql|javascript)|text\/)/i;
function textBody(req: FastifyRequest): string {
  if ((req.routeOptions.url ?? '').startsWith('/storage/')) return '';
  if (!TEXT_BODY.test(String(req.headers['content-type'] ?? ''))) return '';
  return (req.body as Buffer).toString('utf8');
}

/** A body too long to inspect whole: its start and its end, where payloads usually sit. */
export function headAndTail(body: string, max: number): string {
  if (body.length <= max) return body;
  const half = Math.floor(max / 2);
  return `${body.slice(0, half)}\n${body.slice(-half)}`;
}

/** Compare feed versions part by part, numerically where both parts are numbers (2026.11.02 > 2026.9.30). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.\-+]/);
  const pb = b.split(/[.\-+]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '';
    const y = pb[i] ?? '';
    const nx = /^\d+$/.test(x) ? Number(x) : NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : NaN;
    const c = !Number.isNaN(nx) && !Number.isNaN(ny) ? nx - ny : x < y ? -1 : x > y ? 1 : 0;
    if (c) return Math.sign(c);
  }
  return 0;
}

export class Sentinel {
  private coreRules: CompiledRule[] = [];
  private feedRules: CompiledRule[] = [];
  private customRules: CompiledRule[] = [];
  rules: CompiledRule[] = [];
  feedVersion: string | null = null;
  feedCheckedAt: Date | null = null;
  feedError: string | null = null;
  /** Rule-feed health (design 12): last successful check and consecutive failures. */
  feedLastSuccessAt: Date | null = null;
  feedFailures = 0;
  /** Each rule's stage; a rule without one is enforced. */
  modes = new Map<string, RuleMode>();
  /** Narrow exceptions for false positives. */
  exceptions: RuleException[] = [];

  private blocks = new Map<string, { reason: string; expiresAt: number }>();
  /** Set by the server: does this request carry a valid service-role key? */
  isTrustedAdmin?: (req: FastifyRequest) => Promise<boolean>;
  /** Optional observer, e.g. for metrics. */
  onEvent?: (e: SecurityEvent) => void;
  /** Distinct missing paths per IP seen by this server; their count is shared. */
  private notFound = new Map<string, { start: number; paths: Set<string> }>();
  private coordinator?: Coordinator;
  private blockedHits = new Map<string, number>();
  private largeBodyLogged = new Map<string, number>();
  /** Bodies only partly inspected (longer than SENTINEL_INSPECT_BYTES) since start. */
  largeBodies = 0;
  private events: SecurityEvent[] = [];
  private droppedEvents = 0;
  private timers: NodeJS.Timeout[] = [];
  /**
   * The licence (src/licensing/sentinel.ts). Without an active one, Sentinel's own protections
   * (rules, behavioural detection, IP blocks) stand down; the rate limits and sign-in lockout here
   * are BautaBase's built-in protections and always run. Unset (unit tests, tools): licensed.
   */
  licence?: { readonly active: boolean; readonly advanced: boolean };
  private get licensed() {
    return this.licence?.active ?? true;
  }
  private get advancedLicensed() {
    return this.licence?.advanced ?? true;
  }

  constructor(
    private db: Database,
    private cfg: Config['sentinel'],
    private log: (msg: string, extra?: object) => void,
    /** Shared between servers; in memory when not given (one server, or tests). */
    readonly counters: SharedCounters = new SharedCounters(new MemoryBackend(), 1000),
  ) {}

  /** Apply blocks and rule changes from other servers, and tell them about ours. */
  connect(coordinator: Coordinator) {
    this.coordinator = coordinator;
    coordinator.on((m: CoordinationMessage) => {
      if (m.type === 'block') this.blocks.set(m.ip, { reason: m.reason, expiresAt: m.expiresAt });
      else if (m.type === 'unblock') this.blocks.delete(m.ip);
      else if (m.type === 'rules')
        void this.loadCustomRules()
          .then(() => this.loadOperations())
          .then(() => this.rebuildRules())
          .catch((e) => this.log(`sentinel: reloading rules failed: ${(e as Error).message}`));
    });
  }

  // ------------------------------------------------------------------ lifecycle

  async start(): Promise<void> {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const core = JSON.parse(await readFile(path.resolve(here, '..', '..', 'rules', 'core.json'), 'utf8'));
    this.coreRules = compileRules(core.rules.map(validateRule), 'core');

    const saved = await this.db.query(`SELECT version, rules FROM sentinel.rule_feed_state WHERE id = 1`);
    if (saved.rows[0]?.rules) {
      this.feedRules = compileRules(this.validList(saved.rows[0].rules), 'feed');
      this.feedVersion = saved.rows[0].version;
    }
    const health = await this.db.query(
      `SELECT last_success_at, last_error, failures FROM sentinel.rule_feed_state WHERE id = 1`,
    );
    if (health.rows[0]) {
      this.feedLastSuccessAt = health.rows[0].last_success_at;
      this.feedFailures = health.rows[0].failures;
      this.feedError = health.rows[0].failures ? health.rows[0].last_error : null;
    }
    await this.loadCustomRules();
    await this.loadOperations();
    this.rebuildRules();
    await this.syncBlocks();

    this.timers.push(setInterval(() => void this.flush(), 2_000));
    this.timers.push(setInterval(() => this.prune(), MINUTE));
    this.timers.push(setInterval(() => void this.syncBlocks(), 30_000));
    this.timers.push(setInterval(() => void this.counters.backend.cleanup().catch(() => {}), MINUTE));
    this.counters.start();
    if (this.cfg.ruleFeedUrl) {
      void this.updateFeed();
      this.timers.push(setInterval(() => void this.updateFeed(), this.cfg.ruleFeedIntervalSec * 1000));
    }
    this.timers.forEach((t) => t.unref());
  }

  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    await this.counters.stop();
    await this.flush();
  }

  /** Called again when the licence changes: feed and custom rules need Advanced Sentinel. */
  rebuildRules() {
    // Later sources override earlier ones by id: core < feed < custom.
    const byId = new Map<string, CompiledRule>();
    const extra = this.advancedLicensed ? [...this.feedRules, ...this.customRules] : [];
    for (const r of [...this.coreRules, ...extra]) byId.set(r.id, r);
    this.allRules = [...byId.values()];
    // Rules switched off are not evaluated at all.
    this.rules = this.allRules.filter((r) => this.modes.get(r.id) !== 'off');
  }

  /** Every known rule, including ones switched off. */
  allRules: CompiledRule[] = [];

  modeOf(ruleId: string): RuleMode {
    return this.modes.get(ruleId) ?? 'enforce';
  }

  /** Rule stages and false-positive exceptions, shared by every server through the database. */
  async loadOperations() {
    const [modes, exc] = await Promise.all([
      this.db.query(`SELECT rule_id, mode FROM sentinel.rule_modes`),
      this.db.query(
        `SELECT id, rule_id, path_prefix, ip FROM sentinel.rule_exceptions WHERE expires_at IS NULL OR expires_at > now()`,
      ),
    ]);
    this.modes = new Map(modes.rows.map((r) => [r.rule_id, r.mode]));
    this.exceptions = exc.rows.map((r) => ({
      id: Number(r.id),
      ruleId: r.rule_id,
      pathPrefix: r.path_prefix,
      ip: r.ip,
    }));
  }

  /** Reload rule stages and exceptions here and on every other server. */
  async operationsChanged() {
    await this.loadOperations();
    this.rebuildRules();
    void this.coordinator?.publish({ type: 'rules' });
  }

  /** Does a false-positive exception cover this match? */
  excepted(ruleId: string, path: string, ip: string) {
    return this.exceptions.some(
      (e) => e.ruleId === ruleId && (!e.pathPrefix || path.startsWith(e.pathPrefix)) && (!e.ip || e.ip === ip),
    );
  }

  /** Feed health: ok, stale (no successful check for 3 intervals), failing, or not configured. */
  feedHealth() {
    if (!this.cfg.ruleFeedUrl) return { status: 'not_configured' as const };
    const age = this.feedLastSuccessAt ? (Date.now() - new Date(this.feedLastSuccessAt).getTime()) / 1000 : null;
    const stale = age === null || age > this.cfg.ruleFeedIntervalSec * 3;
    return {
      status: this.feedFailures > 0 ? ('failing' as const) : stale ? ('stale' as const) : ('ok' as const),
      version: this.feedVersion,
      last_success_at: this.feedLastSuccessAt,
      last_checked_at: this.feedCheckedAt,
      consecutive_failures: this.feedFailures,
      error: this.feedError,
      age_seconds: age === null ? null : Math.round(age),
      signature: 'ed25519',
    };
  }

  private async saveFeedHealth(ok: boolean) {
    if (ok) {
      this.feedFailures = 0;
      this.feedLastSuccessAt = new Date();
    } else this.feedFailures++;
    await this.db
      .query(
        `INSERT INTO sentinel.rule_feed_state (id, last_success_at, last_error, last_error_at, failures)
         VALUES (1, $1, $2, CASE WHEN $2::text IS NULL THEN NULL ELSE now() END, $3)
         ON CONFLICT (id) DO UPDATE SET
           last_success_at = coalesce(EXCLUDED.last_success_at, sentinel.rule_feed_state.last_success_at),
           last_error = coalesce(EXCLUDED.last_error, sentinel.rule_feed_state.last_error),
           last_error_at = coalesce(EXCLUDED.last_error_at, sentinel.rule_feed_state.last_error_at),
           failures = EXCLUDED.failures`,
        [ok ? this.feedLastSuccessAt : null, ok ? null : this.feedError, this.feedFailures],
      )
      .catch((e) => this.log(`sentinel: saving feed health failed: ${(e as Error).message}`));
  }

  private validList(list: unknown): RuleDef[] {
    if (!Array.isArray(list)) return [];
    const ok: RuleDef[] = [];
    for (const r of list) {
      try {
        ok.push(validateRule(r));
      } catch (e) {
        this.log(`sentinel: skipping rule: ${(e as Error).message}`);
      }
    }
    return ok;
  }

  // ------------------------------------------------------------------ rule feed

  /**
   * Pull new attack signatures from the configured feed. The feed must be
   * signed with Ed25519: { "payload": "<json>", "signature": "<base64>" }.
   * Unsigned feeds are refused — otherwise whoever controls the URL (or the
   * network) could disable protection or block all your users.
   */
  async updateFeed(): Promise<{ updated: boolean; version?: string; error?: string }> {
    const url = this.cfg.ruleFeedUrl;
    if (!this.advancedLicensed)
      return { updated: false, error: 'The rule feed needs a licence with Advanced Sentinel' };
    this.feedCheckedAt = new Date();
    try {
      if (!url) throw new Error('SENTINEL_RULE_FEED_URL is not set');
      if (!this.cfg.ruleFeedPublicKey)
        throw new Error('SENTINEL_RULE_FEED_PUBLIC_KEY is required to trust a rule feed');
      // Parsed, not matched as text: http://localhost:1@evil.example/ is a request to evil.example.
      const target = new URL(url);
      const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
      if (target.username || target.password) throw new Error('Rule feed URL must not contain credentials');
      if (target.protocol !== 'https:' && !(target.protocol === 'http:' && loopback)) {
        throw new Error('Rule feed must use https');
      }
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > 1_000_000) throw new Error('feed too large');
      const { payload, signature } = JSON.parse(text);
      if (typeof payload !== 'string' || typeof signature !== 'string')
        throw new Error('feed must contain payload and signature');
      const key = createPublicKey(this.cfg.ruleFeedPublicKey.replace(/\\n/g, '\n'));
      if (!cryptoVerify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) {
        throw new Error('feed signature verification FAILED');
      }
      const parsed = JSON.parse(payload);
      if (typeof parsed.version !== 'string') throw new Error('feed payload missing version');
      // A validly signed but older feed is a rollback: replaying it would remove newer signatures
      // or weaken rules redefined since. Feeds may also carry a signed expiry.
      if (this.feedVersion && compareVersions(parsed.version, this.feedVersion) < 0)
        throw new Error(
          `feed version ${parsed.version} is older than the installed ${this.feedVersion} (rollback refused)`,
        );
      if (parsed.expires_at !== undefined && !(Date.parse(String(parsed.expires_at)) > Date.now()))
        throw new Error('feed has expired (expires_at)');
      if (parsed.version === this.feedVersion) {
        this.feedError = null;
        await this.saveFeedHealth(true);
        return { updated: false, version: parsed.version };
      }
      const defs = this.validList(parsed.rules);
      this.feedRules = compileRules(defs, 'feed');
      this.feedVersion = parsed.version;
      this.rebuildRules();
      await this.db.query(
        `INSERT INTO sentinel.rule_feed_state (id, version, fetched_at, rules) VALUES (1, $1, now(), $2)
         ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, fetched_at = EXCLUDED.fetched_at, rules = EXCLUDED.rules`,
        [parsed.version, JSON.stringify(defs)],
      );
      this.feedError = null;
      await this.saveFeedHealth(true);
      this.log(`sentinel: rule feed updated to ${parsed.version} (${defs.length} rules)`);
      this.record({
        ip: '-',
        kind: 'rule_feed_update',
        severity: 1,
        detail: { version: parsed.version, rules: defs.length },
      });
      return { updated: true, version: parsed.version };
    } catch (e) {
      this.feedError = (e as Error).message;
      await this.saveFeedHealth(false);
      this.log(`sentinel: rule feed check failed: ${this.feedError}`);
      return { updated: false, error: this.feedError };
    }
  }

  async loadCustomRules() {
    const r = await this.db.query(`SELECT rule FROM sentinel.custom_rules`);
    this.customRules = compileRules(this.validList(r.rows.map((x) => x.rule)), 'custom');
  }

  async addCustomRule(raw: unknown): Promise<RuleDef> {
    const def = validateRule(raw);
    await this.db.query(
      `INSERT INTO sentinel.custom_rules (id, rule) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET rule = EXCLUDED.rule`,
      [def.id, JSON.stringify(def)],
    );
    await this.loadCustomRules();
    this.rebuildRules();
    void this.coordinator?.publish({ type: 'rules' });
    return def;
  }

  async removeCustomRule(id: string): Promise<boolean> {
    const r = await this.db.query(`DELETE FROM sentinel.custom_rules WHERE id = $1`, [id]);
    await this.loadCustomRules();
    this.rebuildRules();
    void this.coordinator?.publish({ type: 'rules' });
    return (r.rowCount ?? 0) > 0;
  }

  // ------------------------------------------------------------------ blocking

  isAllowlisted(ip: string) {
    return this.cfg.allowlist.includes(ip);
  }

  blockedReason(ip: string): string | null {
    if (!this.licensed) return null;
    const b = this.blocks.get(ip);
    if (!b) return null;
    if (b.expiresAt < Date.now()) {
      this.blocks.delete(ip);
      return null;
    }
    return b.reason;
  }

  async block(ip: string, reason: string, seconds = this.cfg.blockSeconds) {
    if (this.isAllowlisted(ip) || ip === '-' || !this.licensed) return;
    const expiresAt = Date.now() + seconds * 1000;
    this.blocks.set(ip, { reason, expiresAt });
    this.record({ ip, kind: 'ip_blocked', severity: 4, detail: { reason, seconds } });
    this.log(`sentinel: blocked ${ip} for ${seconds}s: ${reason}`);
    void this.coordinator?.publish({ type: 'block', ip, reason, expiresAt });
    await this.db
      .query(
        `INSERT INTO sentinel.blocks (ip, reason, expires_at) VALUES ($1, $2, to_timestamp($3))
         ON CONFLICT (ip) DO UPDATE SET reason = EXCLUDED.reason, expires_at = EXCLUDED.expires_at`,
        [ip, reason, expiresAt / 1000],
      )
      .catch((e) => this.log(`sentinel: failed to persist block: ${e.message}`));
  }

  async unblock(ip: string) {
    this.blocks.delete(ip);
    this.counters.reset(`rep:${ip}`, REPUTATION_WINDOW);
    this.counters.reset(`login:ip:${ip}`, LOGIN_WINDOW);
    this.counters.reset(`rate:${ip}`, MINUTE);
    await this.db.query(`DELETE FROM sentinel.blocks WHERE ip = $1`, [ip]);
    void this.coordinator?.publish({ type: 'unblock', ip });
  }

  listBlocks() {
    const now = Date.now();
    return [...this.blocks.entries()]
      .filter(([, b]) => b.expiresAt > now)
      .map(([ip, b]) => ({ ip, reason: b.reason, expires_at: new Date(b.expiresAt).toISOString() }));
  }

  private async syncBlocks() {
    try {
      const r = await this.db.query(
        `SELECT ip, reason, extract(epoch FROM expires_at) * 1000 AS exp FROM sentinel.blocks WHERE expires_at > now()`,
      );
      const fresh = new Map<string, { reason: string; expiresAt: number }>();
      for (const row of r.rows) fresh.set(row.ip, { reason: row.reason, expiresAt: Number(row.exp) });
      // Keep in-memory blocks not yet persisted.
      for (const [ip, b] of this.blocks) if (!fresh.has(ip) && b.expiresAt > Date.now()) fresh.set(ip, b);
      this.blocks = fresh;
      await this.db.query(`DELETE FROM sentinel.blocks WHERE expires_at < now() - interval '1 day'`);
    } catch (e) {
      this.log(`sentinel: block sync failed: ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ reputation

  /** Add suspicion to an IP; enough suspicion in a short window gets it blocked. */
  addReputation(ip: string, points: number, reason: string) {
    if (this.isAllowlisted(ip) || !this.licensed) return;
    const { count: score } = this.counters.hit(`rep:${ip}`, REPUTATION_WINDOW, points);
    if (score >= this.cfg.blockScore * 3 && !this.blockedReason(ip)) {
      void this.block(ip, `reputation threshold reached (last: ${reason})`);
    }
  }

  // ------------------------------------------------------------------ login protection

  /** Returns seconds until login is allowed again, or 0. Failures count in 15-minute windows, across servers. */
  loginLockedFor(ip: string, email: string): number {
    const th = this.cfg.bruteForceThreshold;
    for (const [key, limit] of [
      [`login:ip:${ip}`, th * 3],
      [`login:acct:${email.toLowerCase()}`, th],
    ] as const) {
      const { count, resetMs } = this.counters.peek(key, LOGIN_WINDOW);
      if (count >= limit) return Math.max(1, Math.ceil(resetMs / 1000));
    }
    return 0;
  }

  recordLoginFailure(ip: string, email: string, reqInfo: { method: string; path: string }) {
    const ipFails = this.counters.hit(`login:ip:${ip}`, LOGIN_WINDOW).count;
    const acctFails = this.counters.hit(`login:acct:${email.toLowerCase()}`, LOGIN_WINDOW).count;
    // Kept through a successful sign-in, for the sign-in risk check (recentLoginFailures).
    this.counters.hit(`login:recent:${email.toLowerCase()}`, HOUR);
    this.record({ ip, kind: 'login_failed', severity: 2, ...reqInfo, detail: { email_hash: hashEmail(email) } });
    // Many accounts from one IP = credential stuffing / password spraying.
    if (ipFails >= this.cfg.bruteForceThreshold * 3) {
      void this.block(ip, 'credential stuffing / password spraying');
    } else if (acctFails === this.cfg.bruteForceThreshold) {
      this.record({ ip, kind: 'account_locked', severity: 3, ...reqInfo, detail: { email_hash: hashEmail(email) } });
      this.addReputation(ip, 3, 'brute force');
    }
  }

  recordLoginSuccess(email: string) {
    this.counters.reset(`login:acct:${email.toLowerCase()}`, LOGIN_WINDOW);
  }

  /** Failed sign-ins for an account in the current hour, successful sign-ins in between included. */
  recentLoginFailures(email: string): number {
    return this.counters.peek(`login:recent:${email.toLowerCase()}`, HOUR).count;
  }

  /** Forget them, once a sign-in has been judged on them. */
  clearRecentLoginFailures(email: string) {
    this.counters.reset(`login:recent:${email.toLowerCase()}`, HOUR);
  }

  // ------------------------------------------------------------------ events

  record(e: SecurityEvent) {
    // Security events are stored, shown in Studio and shipped to log drains: never with the
    // credentials a URL may carry (signed URL tokens, apikey=, X-Amz-Signature...).
    if (e.path) e = { ...e, path: redact(e.path) };
    if (this.events.length >= MAX_EVENT_BUFFER) {
      this.events.shift();
      this.droppedEvents++;
    }
    this.events.push(e);
    this.onEvent?.(e);
  }

  async flush() {
    if (this.events.length === 0) return;
    const batch = this.events.splice(0, this.events.length);
    try {
      await this.db.query(
        `INSERT INTO sentinel.events (ip, kind, rule_id, category, severity, method, path, detail)
         SELECT ip, kind, rule_id, category, severity, method, path, coalesce(detail, '{}')
           FROM jsonb_to_recordset($1::jsonb) AS x(ip text, kind text, rule_id text, category text,
                severity int, method text, path text, detail jsonb)`,
        [JSON.stringify(batch.map((e) => ({ ...e, path: e.path?.slice(0, 500) })))],
      );
    } catch (e) {
      this.log(`sentinel: failed to write events: ${(e as Error).message}`);
    }
  }

  private prune() {
    const now = Date.now();
    const prune = <V>(m: Map<string, V>, stale: (v: V) => boolean) => {
      for (const [k, v] of m) if (stale(v)) m.delete(k);
      // Hard cap to survive floods from huge numbers of spoofed/rotating IPs.
      if (m.size > MAX_TRACKED_IPS) m.clear();
    };
    prune(this.notFound, (n) => now - n.start > SCAN_WINDOW);
    prune(this.largeBodyLogged, (t) => now - t > MINUTE);
    for (const [ip, b] of this.blocks) if (b.expiresAt < now) this.blocks.delete(ip);
    for (const [ip, n] of this.blockedHits) {
      if (n > 0) this.record({ ip, kind: 'blocked_requests', severity: 1, detail: { count: n } });
    }
    this.blockedHits.clear();
    if (this.droppedEvents > 0) {
      this.log(`sentinel: event buffer overflow, dropped ${this.droppedEvents} events`);
      this.droppedEvents = 0;
    }
  }

  /** Count a request in a fixed, shared window; also returns seconds until the window resets. */
  private hit(key: string, windowMs: number): { count: number; resetSec: number } {
    const { count, resetMs } = this.counters.hit(key, windowMs);
    return { count, resetSec: Math.max(1, Math.ceil(resetMs / 1000)) };
  }

  // ------------------------------------------------------------------ HTTP integration

  register(app: FastifyInstance) {
    if (!this.cfg.enabled) return;

    app.addHook('onRequest', async (req, reply) => {
      this.observeProxy(req);
      const ip = req.ip;
      if (this.isAllowlisted(ip)) return;
      const reason = this.blockedReason(ip);
      if (reason) {
        this.blockedHits.set(ip, (this.blockedHits.get(ip) ?? 0) + 1);
        return deny(reply, 403, 'Your address is temporarily blocked by BautaBase Sentinel', 'blocked');
      }
      // Standard rate-limit headers (IETF draft-ietf-httpapi-ratelimit-headers) on every response.
      const { count: n, resetSec } = this.hit(`rate:${ip}`, MINUTE);
      const limit = this.cfg.rateLimitPerMin;
      reply
        .header('RateLimit-Limit', String(limit))
        .header('RateLimit-Remaining', String(Math.max(0, limit - n)))
        .header('RateLimit-Reset', String(resetSec));
      if (n > limit) {
        if (n === limit + 1) {
          this.record({ ip, kind: 'rate_limited', severity: 2, method: req.method, path: req.url });
        }
        // Blocking a flooding address is Sentinel's (block() does nothing without a licence).
        if (n > limit * 3) void this.block(ip, 'request flood');
        reply.header('Retry-After', String(resetSec));
        return deny(reply, 429, 'Too many requests', 'rate_limited');
      }
      // The route, not the raw URL: the router decodes the path, so /%61uth/v1/token reaches the
      // same handler as /auth/v1/token and must get the same, stricter limit.
      if ((req.routeOptions.url ?? '').startsWith('/auth/')) {
        const a = this.hit(`auth:${ip}`, MINUTE);
        const authLimit = Math.max(10, Math.floor(limit / 10));
        if (a.count > authLimit) {
          if (a.count === authLimit + 1) {
            this.record({ ip, kind: 'auth_rate_limited', severity: 3, method: req.method, path: req.url });
          }
          reply.header('Retry-After', String(a.resetSec));
          return deny(reply, 429, 'Too many authentication requests', 'rate_limited');
        }
      }
      // Path / query / header rules run before the body is parsed so probes are
      // rejected as cheaply as possible. The rules are Sentinel's: licensed only.
      if (!this.licensed) return;
      return this.waf(req, reply, false);
    });

    app.addHook('preHandler', async (req, reply) => {
      if (!this.licensed || this.isAllowlisted(req.ip) || req.body === undefined || req.body === null) return;
      // Admin APIs legitimately carry SQL, attack samples and rule patterns in bodies. Skip body
      // inspection there, but only for requests that prove they hold the service-role key.
      if (/^\/(sentinel|admin)\/v1\//.test(req.routeOptions.url ?? '') && (await this.isTrustedAdmin?.(req))) return;
      return this.waf(req, reply, true);
    });

    app.addHook('onResponse', async (req, reply) => {
      const ip = req.ip;
      // Behavioural detection (scanning, token guessing) is Sentinel's: licensed only.
      if (!this.licensed || this.isAllowlisted(ip) || this.blockedReason(ip)) return;
      const status = reply.statusCode;
      if (status === 404) {
        // Behavioural: many distinct missing paths = content discovery / scanning,
        // whatever tool or encoding trick the scanner uses.
        const now = Date.now();
        let n = this.notFound.get(ip);
        if (!n || now - n.start > SCAN_WINDOW) n = { start: now, paths: new Set() };
        const p = req.url.split('?')[0];
        // Each server counts the distinct paths it saw; the shared count is their sum.
        const fresh = n.paths.size < 1000 && !n.paths.has(p);
        if (fresh) n.paths.add(p);
        this.notFound.set(ip, n);
        const distinct = fresh
          ? this.counters.hit(`404:${ip}`, SCAN_WINDOW).count
          : this.counters.peek(`404:${ip}`, SCAN_WINDOW).count;
        if (distinct >= SCAN_DISTINCT_404 && !this.blockedReason(ip)) {
          this.record({
            ip,
            kind: 'scan_detected',
            category: 'recon',
            severity: 4,
            detail: { distinct_404: distinct },
          });
          void this.block(ip, 'path scanning (many distinct 404s)');
        }
      } else if (status === 401) {
        // Behavioural: token guessing / replay of stolen tokens.
        if (this.counters.hit(`401:${ip}`, SCAN_WINDOW).count >= 60 && !this.blockedReason(ip)) {
          this.record({ ip, kind: 'token_guessing', category: 'auth_bypass', severity: 4 });
          void this.block(ip, 'excessive unauthorized requests');
        }
      }
    });
  }

  /**
   * How requests reach the server, for the posture audit: through a proxy BautaBase doesn't trust
   * (every client then shares the proxy's address), or straight from the internet with an
   * X-Forwarded-For that TRUST_PROXY=true believes (clients choose their own address).
   */
  proxyStats: ProxyStats = newProxyStats();
  private proxyPrevious: ProxyStats = newProxyStats();

  private observeProxy(req: FastifyRequest) {
    const now = Date.now();
    if (now - this.proxyStats.since > HOUR) {
      this.proxyPrevious = this.proxyStats;
      this.proxyStats = newProxyStats();
    }
    const st = this.proxyStats;
    st.requests++;
    const xff = req.headers['x-forwarded-for'];
    if (!xff) return;
    const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    const trust = this.cfg.trustProxy;
    if (trust === false && isPrivateAddress(peer)) {
      st.untrusted++;
      st.untrustedPeer = peer;
    } else if (trust === true && peer && !isPrivateAddress(peer)) {
      st.spoofable++;
      st.spoofablePeer = peer;
    }
  }

  /** The last one to two hours of proxy observations. */
  proxySummary(): ProxyStats {
    const a = this.proxyPrevious;
    const b = this.proxyStats;
    return {
      since: a.requests ? a.since : b.since,
      requests: a.requests + b.requests,
      untrusted: a.untrusted + b.untrusted,
      untrustedPeer: b.untrustedPeer ?? a.untrustedPeer,
      spoofable: a.spoofable + b.spoofable,
      spoofablePeer: b.spoofablePeer ?? a.spoofablePeer,
    };
  }

  private async waf(req: FastifyRequest, reply: FastifyReply, withBody: boolean) {
    const url = req.url;
    const q = url.indexOf('?');
    const headerParts: string[] = [];
    for (const [k, v] of Object.entries(req.headers)) {
      if (k === 'authorization' || k === 'apikey' || k === 'user-agent') continue;
      headerParts.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    }
    let queryText = '';
    if (q >= 0) {
      // Inspect decoded keys and values separately so "&id=" isn't read as shell syntax.
      for (const [k, v] of new URLSearchParams(url.slice(q + 1))) queryText += `${k}\n${v}\n`;
    }
    let body = '';
    if (withBody) {
      body =
        typeof req.body === 'string'
          ? req.body
          : Buffer.isBuffer(req.body)
            ? textBody(req)
            : // Some parsers keep 64-bit integers as BigInt (the Iceberg catalog): serialize them as text.
              JSON.stringify(req.body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    }
    if (body.length > this.cfg.inspectBytes) {
      const ip = req.ip;
      if (this.cfg.largeBodies === 'reject') {
        this.record({
          ip,
          kind: 'body_too_large',
          severity: 2,
          method: req.method,
          path: url,
          detail: { bytes: body.length, limit: this.cfg.inspectBytes },
        });
        return deny(
          reply,
          413,
          `Request body is larger than the ${this.cfg.inspectBytes} bytes BautaBase Sentinel inspects`,
          'body_too_large',
        );
      }
      // Logged once a minute per address: big bulk inserts are normal, and the log must stay readable.
      const last = this.largeBodyLogged.get(ip) ?? 0;
      if (Date.now() - last > MINUTE) {
        this.largeBodyLogged.set(ip, Date.now());
        this.record({
          ip,
          kind: 'body_partly_inspected',
          severity: 1,
          method: req.method,
          path: url,
          detail: { bytes: body.length, inspected: this.cfg.inspectBytes },
        });
      }
      this.largeBodies++;
      body = headAndTail(body, this.cfg.inspectBytes);
    }
    const all: Match[] = inspect(
      this.rules,
      {
        path: withBody ? '' : q >= 0 ? url.slice(0, q) : url,
        query: withBody ? '' : queryText,
        headers: withBody ? '' : headerParts.join('\n'),
        ua: withBody ? '' : String(req.headers['user-agent'] ?? ''),
        auth: withBody ? '' : `${req.headers.authorization ?? ''} ${req.headers.apikey ?? ''}`,
        body,
      },
      this.cfg.inspectBytes,
    );
    if (all.length === 0) return;
    const ip = req.ip;
    const pathOnly = q >= 0 ? url.slice(0, q) : url;
    // False-positive exceptions drop a match; rules in observe mode are logged but don't count.
    const live = all.filter((m) => !this.excepted(m.ruleId, pathOnly, ip));
    const observed = live.filter((m) => this.modeOf(m.ruleId) === 'observe');
    const matches = live.filter((m) => this.modeOf(m.ruleId) !== 'observe');
    for (const m of observed) {
      this.record({
        ip,
        kind: 'waf_observe',
        rule_id: m.ruleId,
        category: m.category,
        severity: 1,
        method: req.method,
        path: url,
        detail: { target: m.target, rule_severity: m.severity },
      });
    }
    if (matches.length === 0) return;
    const score = matches.reduce((s, m) => s + m.severity, 0);
    const blocked = score >= this.cfg.blockScore;
    for (const m of matches) {
      this.record({
        ip,
        kind: blocked ? 'waf_block' : 'waf_detect',
        rule_id: m.ruleId,
        category: m.category,
        severity: m.severity,
        method: req.method,
        path: url,
        detail: { target: m.target, score },
      });
    }
    this.addReputation(ip, score, matches[0].ruleId);
    if (blocked) {
      return deny(reply, 403, 'Request rejected by BautaBase Sentinel', 'waf_blocked');
    }
  }
}

function deny(reply: FastifyReply, status: number, message: string, code: string) {
  return reply.code(status).send({ error: code, message });
}

function hashEmail(email: string) {
  // Store a hash, not the address, so the security log is not a PII leak.
  return createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 16);
}
