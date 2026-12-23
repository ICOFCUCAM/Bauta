import { ConfigError, loadConfig, type Config } from '../config.js';
import type { Database } from '../db/index.js';
import { SecretBox } from '../auth/mfa.js';
import { SETTING_BY_KEY, type SettingDef } from './catalog.js';

interface Row {
  value: string;
  secret: boolean;
  updated_at: Date;
  updated_by: string | null;
}

/**
 * The parts of the configuration settings can change. Everything else (the database, the JWT
 * secret, directories...) stays as it was at boot: in development an unset BAUTA_JWT_SECRET is a
 * random one, and loading the configuration again must never replace it.
 */
const LIVE_ROOTS = [
  'auth',
  'dbPoolMax',
  'authDbPoolMax',
  'accessTokenTtlSec',
  'refreshTokenTtlSec',
  'corsOrigins',
  'networkAllowlist',
  'apiSchemas',
  'apiAggregates',
  'dataApi',
  'projectName',
  'maintenance',
  'supportUrl',
  'connect',
  'databaseRequireTls',
  'pooler',
  'adminRequireMfa',
  'adminSessionHours',
  'adminSessionIdleMinutes',
  'adminSso',
  'graphql',
  'apiKeys',
  'mcp',
  'maxUploadBytes',
  'storage',
  'images',
  'realtime',
  'observability',
  'ai',
] as const;

/**
 * Single values inside roots that also hold state changed at runtime (the backups root carries the
 * replication URL, which a failover or a password rotation rewrites): only these are copied.
 */
const LIVE_PATHS = [
  'backups.schedule',
  'backups.retentionCount',
  'backups.retentionDays',
  'backups.pitr.baseSchedule',
  'backups.pitr.retentionDays',
] as const;

/** Copy `from` into `into` keeping object identity, so services holding a sub-object see the change. */
function syncInPlace(into: Record<string, unknown>, from: Record<string, unknown>) {
  for (const k of Object.keys(into)) if (!(k in from)) delete into[k];
  for (const [k, v] of Object.entries(from)) {
    const cur = into[k];
    if (Array.isArray(v) && Array.isArray(cur)) cur.splice(0, cur.length, ...v);
    else if (isPlain(v) && isPlain(cur)) syncInPlace(cur, v);
    else into[k] = v;
  }
}
const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

export interface SettingState {
  def: SettingDef;
  /** The stored value (secrets: never returned, only whether one is stored). */
  override?: { value: string; updated_at: Date; updated_by: string | null };
  /** Whether the environment sets this variable. */
  fromEnv: boolean;
  /** The stored value differs from the one the running servers started with (restart-only settings). */
  pendingRestart: boolean;
}

/**
 * Runtime settings (gap batch 2): values stored in bauta.settings that replace environment
 * variables. Applying them loads the configuration again from the environment plus the stored
 * values, checks it, and copies it into the running configuration in place.
 */
export class SettingsStore {
  private rows = new Map<string, Row>();
  /** Values of restart-only settings when this server started: those stay in effect until a restart. */
  private bootValues = new Map<string, string | undefined>();
  private box: SecretBox;
  private env: NodeJS.ProcessEnv;
  /** Called after new values were applied, with the keys whose value changed. */
  onApplied?: (changed: string[]) => void;
  /** Settings may be changed (SETTINGS_EDITABLE); false when the environment is the only source of truth. */
  readonly editable: boolean;

  constructor(
    private db: Database,
    private cfg: Config,
    private warn: (m: string) => void,
  ) {
    this.env = (cfg as Config & { envSource?: NodeJS.ProcessEnv }).envSource ?? process.env;
    this.box = new SecretBox(cfg.vaultKey, 'runtime-settings');
    this.editable = this.env.SETTINGS_EDITABLE !== 'false';
  }

  /** Read the stored values and apply them. At boot, before services read the configuration. */
  async load(boot = false) {
    const { rows } = await this.db.query(`SELECT key, value, secret, updated_at, updated_by FROM bauta.settings`);
    const next = new Map<string, Row>();
    for (const r of rows) {
      if (!SETTING_BY_KEY.has(r.key)) continue; // a setting removed from the catalogue
      let value = r.value as string;
      if (r.secret) {
        try {
          value = this.box.open(value).toString('utf8');
        } catch {
          this.warn(
            `settings: ${r.key} can't be decrypted (VAULT_KEY or BAUTA_JWT_SECRET changed); using the environment`,
          );
          continue;
        }
      }
      next.set(r.key, { value, secret: r.secret, updated_at: r.updated_at, updated_by: r.updated_by });
    }
    const before = this.values();
    this.rows = next;
    if (boot) {
      this.bootValues.clear();
      for (const [k, d] of SETTING_BY_KEY) if (d.restart) this.bootValues.set(k, this.rows.get(k)?.value);
    }
    const after = this.values();
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k));
    this.apply(changed, boot);
  }

  private values() {
    return new Map([...this.rows].map(([k, r]) => [k, r.value]));
  }

  /** Environment plus stored values: `live` keeps restart-only settings at their boot values. */
  private source(rows: Map<string, string>, live: boolean): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...this.env };
    for (const [k, v] of rows) {
      if (live && SETTING_BY_KEY.get(k)?.restart) continue;
      out[k] = v;
    }
    if (live)
      for (const [k, v] of this.bootValues) {
        if (v === undefined) continue;
        out[k] = v;
      }
    return out;
  }

  private apply(changed: string[], boot: boolean) {
    let fresh: Config;
    try {
      fresh = loadConfig(this.source(this.values(), true));
    } catch (e) {
      const problems = e instanceof ConfigError ? e.problems : [(e as Error).message];
      this.warn(`settings: stored values not applied: ${problems.join('; ')}`);
      return;
    }
    const target = this.cfg as unknown as Record<string, unknown>;
    const src = fresh as unknown as Record<string, unknown>;
    for (const root of LIVE_ROOTS) {
      if (isPlain(target[root]) && isPlain(src[root]))
        syncInPlace(target[root] as Record<string, unknown>, src[root] as Record<string, unknown>);
      else if (Array.isArray(target[root]) && Array.isArray(src[root]))
        (target[root] as unknown[]).splice(0, (target[root] as unknown[]).length, ...(src[root] as unknown[]));
      else target[root] = src[root];
    }
    for (const path of LIVE_PATHS) {
      const parts = path.split('.');
      const last = parts.pop()!;
      let into = target;
      let from = src;
      for (const p of parts) {
        into = into?.[p] as Record<string, unknown>;
        from = from?.[p] as Record<string, unknown>;
      }
      if (into && from) into[last] = from[last];
    }
    if (!boot && changed.length) this.onApplied?.(changed);
  }

  /**
   * Problems the given changes would cause (null removes a stored value). Only problems the
   * current settings don't already have are reported, so an unrelated environment issue
   * doesn't block every change.
   */
  check(changes: Record<string, string | null>): string[] {
    return this.checkAgainst(this.values(), changes);
  }

  /** check() against other stored values than this server's (a branch's own settings). */
  checkAgainst(current: Map<string, string>, changes: Record<string, string | null>): string[] {
    const candidate = new Map(current);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) candidate.delete(k);
      else candidate.set(k, v);
    }
    const problemsOf = (rows: Map<string, string>) => {
      try {
        loadConfig(this.source(rows, false));
        return [];
      } catch (e) {
        return e instanceof ConfigError ? e.problems : [(e as Error).message];
      }
    };
    const known = new Set(problemsOf(current));
    return problemsOf(candidate).filter((p) => !known.has(p));
  }

  /** Store changes (null: back to the environment) and apply them on this server. */
  async save(changes: Record<string, string | null>, actor: string) {
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      for (const [k, v] of Object.entries(changes)) {
        const def = SETTING_BY_KEY.get(k)!;
        if (v === null) await c.query(`DELETE FROM bauta.settings WHERE key = $1`, [k]);
        else {
          const secret = def.type === 'secret';
          const stored = secret ? this.box.seal(Buffer.from(v, 'utf8')) : v;
          await c.query(
            `INSERT INTO bauta.settings (key, value, secret, updated_at, updated_by) VALUES ($1, $2, $3, now(), $4)
             ON CONFLICT (key) DO UPDATE SET value = $2, secret = $3, updated_at = now(), updated_by = $4`,
            [k, stored, secret, actor],
          );
        }
      }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await this.load();
  }

  state(key: string): SettingState {
    const def = SETTING_BY_KEY.get(key)!;
    const row = this.rows.get(key);
    return {
      def,
      override: row && { value: row.value, updated_at: row.updated_at, updated_by: row.updated_by },
      fromEnv: this.env[key] !== undefined && this.env[key] !== '',
      pendingRestart: Boolean(def.restart) && this.bootValues.get(key) !== row?.value,
    };
  }
}
