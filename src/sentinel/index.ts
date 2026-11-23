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
export class Sentinel {
  private coreRules: CompiledRule[] = [];
  private feedRules: CompiledRule[] = [];
  private customRules: CompiledRule[] = [];
  rules: CompiledRule[] = [];
  feedVersion: string | null = null;
  feedCheckedAt: Date | null = null;
  feedError: string | null = null;

  private blocks = new Map<string, { reason: string; expiresAt: number }>();
  /** Set by the server: does this request carry a valid service-role key? */
  isTrustedAdmin?: (req: FastifyRequest) => Promise<boolean>;
  /** Optional observer, e.g. for metrics. */
  onEvent?: (e: SecurityEvent) => void;
  /** Distinct missing paths per IP seen by this server; their count is shared. */
  private notFound = new Map<string, { start: number; paths: Set<string> }>();
  private coordinator?: Coordinator;
  private blockedHits = new Map<string, number>();
  private events: SecurityEvent[] = [];
  private droppedEvents = 0;
  private timers: NodeJS.Timeout[] = [];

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
    await this.loadCustomRules();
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

  private rebuildRules() {
    // Later sources override earlier ones by id: core < feed < custom.
    const byId = new Map<string, CompiledRule>();
    for (const r of [...this.coreRules, ...this.feedRules, ...this.customRules]) byId.set(r.id, r);
    this.rules = [...byId.values()];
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
    this.feedCheckedAt = new Date();
    try {
      if (!url) throw new Error('SENTINEL_RULE_FEED_URL is not set');
      if (!this.cfg.ruleFeedPublicKey)
        throw new Error('SENTINEL_RULE_FEED_PUBLIC_KEY is required to trust a rule feed');
      if (!url.startsWith('https://') && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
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
      if (parsed.version === this.feedVersion) {
        this.feedError = null;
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
    const b = this.blocks.get(ip);
    if (!b) return null;
    if (b.expiresAt < Date.now()) {
      this.blocks.delete(ip);
      return null;
    }
    return b.reason;
  }

  async block(ip: string, reason: string, seconds = this.cfg.blockSeconds) {
    if (this.isAllowlisted(ip) || ip === '-') return;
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
    if (this.isAllowlisted(ip)) return;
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

  // ------------------------------------------------------------------ events

  record(e: SecurityEvent) {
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
      const ip = req.ip;
      if (this.isAllowlisted(ip)) return;
      const reason = this.blockedReason(ip);
      if (reason) {
        this.blockedHits.set(ip, (this.blockedHits.get(ip) ?? 0) + 1);
        return deny(reply, 403, 'Your address is temporarily blocked by Stopalava Sentinel', 'blocked');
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
        if (n > limit * 3) void this.block(ip, 'request flood');
        reply.header('Retry-After', String(resetSec));
        return deny(reply, 429, 'Too many requests', 'rate_limited');
      }
      if (req.url.startsWith('/auth/')) {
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
      // rejected as cheaply as possible.
      return this.waf(req, reply, false);
    });

    app.addHook('preHandler', async (req, reply) => {
      if (this.isAllowlisted(req.ip) || req.body === undefined || req.body === null) return;
      // Admin APIs legitimately carry SQL, attack samples and rule patterns in bodies. Skip body
      // inspection there, but only for requests that prove they hold the service-role key.
      if (/^\/(sentinel|admin)\/v1\//.test(req.url) && (await this.isTrustedAdmin?.(req))) return;
      return this.waf(req, reply, true);
    });

    app.addHook('onResponse', async (req, reply) => {
      const ip = req.ip;
      if (this.isAllowlisted(ip) || this.blockedReason(ip)) return;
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
      body = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? '' : JSON.stringify(req.body);
    }
    const matches: Match[] = inspect(this.rules, {
      path: withBody ? '' : q >= 0 ? url.slice(0, q) : url,
      query: withBody ? '' : queryText,
      headers: withBody ? '' : headerParts.join('\n'),
      ua: withBody ? '' : String(req.headers['user-agent'] ?? ''),
      auth: withBody ? '' : `${req.headers.authorization ?? ''} ${req.headers.apikey ?? ''}`,
      body,
    });
    if (matches.length === 0) return;
    const score = matches.reduce((s, m) => s + m.severity, 0);
    const ip = req.ip;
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
      return deny(reply, 403, 'Request rejected by Stopalava Sentinel', 'waf_blocked');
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
