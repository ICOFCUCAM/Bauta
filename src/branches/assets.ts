import { createHash } from 'node:crypto';
import { SecretBox } from '../auth/mfa.js';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { parseFunctionDeploy } from '../functions/routes.js';
import { FunctionRuntime, type FunctionRow } from '../functions/runtime.js';
import { ApiError } from '../rest/query.js';
import { SETTING_BY_KEY, decodeSetting, encodeSetting } from '../settings/catalog.js';
import { FunctionSecretBox } from '../functions/secret-key.js';
import type { SettingsStore } from '../settings/store.js';

/**
 * What a branch carries besides its database (batch 9 theme 8): Edge Functions, function secrets
 * and runtime settings. The branch keeps its own copies in its database's bauta tables, so they
 * are changed on the branch without touching main, compared with main, brought in from main
 * (sync) and merged into main with the schema.
 *
 * Who changed what is decided as for the schema: each item's fingerprint as main had it when the
 * branch was made (or last synced or merged) is the common ancestor. A change on the branch is an
 * item whose fingerprint moved from that ancestor; changed on both sides (differently) is a
 * conflict. Secret values are never returned: they only take part through their fingerprints.
 */

export type AssetKind = 'function' | 'secret' | 'setting';
export interface AssetChange {
  kind: AssetKind;
  name: string;
  action: 'create' | 'update' | 'delete';
  /** Functions: which parts differ from main ('source', 'settings'). */
  fields?: string[];
  /** Settings that aren't secret: the value on each side (null: not stored there). */
  branch_value?: unknown;
  main_value?: unknown;
  secret?: boolean;
}
export type Fingerprints = Record<string, string>;

interface Q {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}
interface Item {
  kind: AssetKind;
  name: string;
  hash: string;
  row: Record<string, any>;
  /** Secrets and settings: the value, decrypted. */
  plain?: string;
}

const SECRET_RE = /^[A-Z_][A-Z0-9_]{0,62}$/;
const FN_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const FN_SETTINGS = ['verify_jwt', 'timeout_ms', 'memory_mb', 'allowed_hosts', 'service_key', 'warm_instances'];
/** Settings added later: part of a function's fingerprint only when set, so earlier fingerprints still match. */
const FN_LIMITS = ['cpu_ms', 'cpu_ms_per_minute'];
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);
const keyOf = (kind: AssetKind, name: string) => `${kind}:${name}`;

export class BranchAssets {
  private fnBox: FunctionSecretBox;
  private settingsBox: SecretBox;

  constructor(
    private db: Database,
    cfg: Config,
    private runtime: FunctionRuntime,
    private settings: SettingsStore,
  ) {
    this.fnBox = new FunctionSecretBox(cfg);
    this.settingsBox = new SecretBox(cfg.vaultKey, 'runtime-settings');
  }

  private open(box: { open(s: string): Buffer }, sealed: string): string | undefined {
    try {
      return box.open(sealed).toString('utf8');
    } catch {
      return undefined;
    }
  }

  /** Every function, secret and stored setting of one database, with its fingerprint. */
  async read(q: Q): Promise<Map<string, Item>> {
    const out = new Map<string, Item>();
    const fns = await q.query(
      `SELECT name, source, hash, version, verify_jwt, timeout_ms, memory_mb, allowed_hosts, service_key,
              warm_instances, lockfile, cpu_ms, cpu_ms_per_minute, updated_at FROM bauta.functions ORDER BY name`,
    );
    for (const r of fns.rows)
      out.set(keyOf('function', r.name), {
        kind: 'function',
        name: r.name,
        hash: sha([
          r.source,
          ...FN_SETTINGS.map((k) => r[k] ?? null),
          ...(FN_LIMITS.some((k) => r[k] !== null && r[k] !== undefined) ? FN_LIMITS.map((k) => r[k] ?? null) : []),
        ]),
        row: r,
      });
    const secrets = await q.query(
      `SELECT name, value_enc, description, functions, version, updated_at FROM bauta.function_secrets ORDER BY name`,
    );
    for (const r of secrets.rows) {
      const plain = this.open(this.fnBox, r.value_enc);
      out.set(keyOf('secret', r.name), {
        kind: 'secret',
        name: r.name,
        hash: sha([plain ?? `sealed:${r.value_enc}`, r.description, r.functions]),
        row: r,
        plain,
      });
    }
    const settings = await q.query(
      `SELECT key, value, secret, updated_at, updated_by FROM bauta.settings ORDER BY key`,
    );
    for (const r of settings.rows) {
      if (!SETTING_BY_KEY.has(r.key)) continue;
      const plain = r.secret ? this.open(this.settingsBox, r.value) : (r.value as string);
      out.set(keyOf('setting', r.key), {
        kind: 'setting',
        name: r.key,
        hash: sha(plain ?? `sealed:${r.value}`),
        row: r,
        plain,
      });
    }
    return out;
  }

  static fingerprints(items: Map<string, Item>): Fingerprints {
    return Object.fromEntries([...items].map(([k, v]) => [k, v.hash]));
  }

  async fingerprintsOf(q: Q) {
    return BranchAssets.fingerprints(await this.read(q));
  }

  /** Copy main's functions, secrets and stored settings into a branch database (replacing its own). */
  async copyInto(branch: Q, only?: Set<string>) {
    const main = await this.read(this.db);
    const keys = only ?? new Set([...main.keys(), ...(await this.read(branch)).keys()]);
    for (const k of keys) {
      const item = main.get(k);
      const [kind, name] = [k.slice(0, k.indexOf(':')) as AssetKind, k.slice(k.indexOf(':') + 1)];
      if (!item) await this.removeOn(branch, kind, name);
      else await this.writeOn(branch, item);
    }
    return BranchAssets.fingerprints(main);
  }

  private async removeOn(q: Q, kind: AssetKind, name: string) {
    if (kind === 'function') await q.query(`DELETE FROM bauta.functions WHERE name = $1`, [name]);
    else if (kind === 'secret') await q.query(`DELETE FROM bauta.function_secrets WHERE name = $1`, [name]);
    else await q.query(`DELETE FROM bauta.settings WHERE key = $1`, [name]);
  }

  /** Write an item as it is somewhere else (sealed values are copied as they are: same server keys). */
  private async writeOn(q: Q, item: Item) {
    const r = item.row;
    if (item.kind === 'function')
      await q.query(
        `INSERT INTO bauta.functions (name, source, hash, version, verify_jwt, timeout_ms, memory_mb, allowed_hosts,
                                      service_key, warm_instances, lockfile, cpu_ms, cpu_ms_per_minute)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (name) DO UPDATE SET source = EXCLUDED.source, hash = EXCLUDED.hash,
           version = GREATEST(bauta.functions.version + 1, EXCLUDED.version), verify_jwt = EXCLUDED.verify_jwt,
           timeout_ms = EXCLUDED.timeout_ms, memory_mb = EXCLUDED.memory_mb, allowed_hosts = EXCLUDED.allowed_hosts,
           service_key = EXCLUDED.service_key, warm_instances = EXCLUDED.warm_instances,
           lockfile = EXCLUDED.lockfile, cpu_ms = EXCLUDED.cpu_ms, cpu_ms_per_minute = EXCLUDED.cpu_ms_per_minute,
           updated_at = now()`,
        [
          r.name,
          r.source,
          r.hash,
          r.version,
          r.verify_jwt,
          r.timeout_ms,
          r.memory_mb,
          r.allowed_hosts,
          r.service_key,
          r.warm_instances ?? 0,
          r.lockfile ?? null,
          r.cpu_ms ?? null,
          r.cpu_ms_per_minute ?? null,
        ],
      );
    else if (item.kind === 'secret')
      await q.query(
        `INSERT INTO bauta.function_secrets (name, value_enc, description, functions, version) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (name) DO UPDATE SET value_enc = EXCLUDED.value_enc, description = EXCLUDED.description,
           functions = EXCLUDED.functions, version = bauta.function_secrets.version + 1, updated_at = now()`,
        [r.name, r.value_enc, r.description ?? '', r.functions ?? null, r.version ?? 1],
      );
    else
      await q.query(
        `INSERT INTO bauta.settings (key, value, secret, updated_at, updated_by) VALUES ($1, $2, $3, now(), $4)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, secret = EXCLUDED.secret, updated_at = now(),
           updated_by = EXCLUDED.updated_by`,
        [r.key, r.value, r.secret, r.updated_by ?? null],
      );
  }

  /**
   * The branch's changes and main's since the common ancestor, and the conflicts. `base` is main
   * at the branch's creation (or last sync or merge); `branchBase` is the branch right after its
   * last merge, when the two differ.
   */
  async compare(branch: Q, base: Fingerprints | null, branchBase: Fingerprints | null) {
    const [main, mine] = [await this.read(this.db), await this.read(branch)];
    const ancestor = base ?? {};
    const changesOf = (from: Fingerprints, now: Map<string, Item>) => {
      const out: string[] = [];
      for (const k of new Set([...Object.keys(from), ...now.keys()])) if (from[k] !== now.get(k)?.hash) out.push(k);
      return out;
    };
    const describe = (k: string, from: Fingerprints, now: Map<string, Item>): AssetChange => {
      const item = now.get(k);
      const [kind, name] = [k.slice(0, k.indexOf(':')) as AssetKind, k.slice(k.indexOf(':') + 1)];
      const c: AssetChange = { kind, name, action: !from[k] ? 'create' : !item ? 'delete' : 'update' };
      const m = main.get(k);
      const b = mine.get(k);
      if (kind === 'function' && m && b) {
        c.fields = [];
        if (m.row.source !== b.row.source) c.fields.push('source');
        if (FN_SETTINGS.some((f) => JSON.stringify(m.row[f]) !== JSON.stringify(b.row[f]))) c.fields.push('settings');
      }
      if (kind === 'setting') {
        const def = SETTING_BY_KEY.get(name);
        c.secret = def?.type === 'secret';
        if (def && !c.secret) {
          c.branch_value = b ? decodeSetting(def, b.plain) : null;
          c.main_value = m ? decodeSetting(def, m.plain) : null;
        }
      }
      return c;
    };
    const mainKeys = changesOf(ancestor, main);
    const onMain = new Set(mainKeys);
    // The same result on both sides is already on main: neither a conflict nor merged again.
    const branchKeys = changesOf(branchBase ?? ancestor, mine).filter((k) => main.get(k)?.hash !== mine.get(k)?.hash);
    return {
      branch_changes: branchKeys.map((k) => describe(k, branchBase ?? ancestor, mine)),
      main_changes: mainKeys.map((k) => describe(k, ancestor, main)),
      conflicts: branchKeys
        .filter((k) => onMain.has(k))
        .map((k) => ({
          object: `${k.replace(':', ' ')}`,
          kind: k.slice(0, k.indexOf(':')) as AssetKind,
          name: k.slice(k.indexOf(':') + 1),
          branch: describe(k, branchBase ?? ancestor, mine).action,
          main: describe(k, ancestor, main).action,
        })),
      main,
      mine,
      mainKeys,
      branchKeys,
    };
  }

  /** Bring main's changes into the branch (sync); returns main's fingerprints, the new ancestor. */
  async pull(branch: Q, keys: string[]) {
    return this.copyInto(branch, new Set(keys));
  }

  // ------------------------------------------------------------------ the branch's own copies

  async functions(branch: Q) {
    return (
      await branch.query(
        `SELECT name, hash, version, verify_jwt, timeout_ms, memory_mb, allowed_hosts, service_key, warm_instances,
                cpu_ms, cpu_ms_per_minute, octet_length(source) AS size, updated_at FROM bauta.functions ORDER BY name`,
      )
    ).rows;
  }

  async functionOf(branch: Q, name: string) {
    const r = (await branch.query(`SELECT * FROM bauta.functions WHERE name = $1`, [name])).rows[0];
    if (!r) throw new ApiError(404, `No function ${name} on this branch`, 'function_not_found');
    return r;
  }

  /** Main's and the branch's version of one function, to compare. */
  async functionDiff(branch: Q, name: string) {
    const pick = (r: Record<string, any> | undefined) =>
      r
        ? {
            source: r.source,
            version: r.version,
            ...Object.fromEntries([...FN_SETTINGS, ...FN_LIMITS].map((k) => [k, r[k] ?? null])),
          }
        : null;
    const [m, b] = await Promise.all([
      this.db.query(`SELECT * FROM bauta.functions WHERE name = $1`, [name]),
      branch.query(`SELECT * FROM bauta.functions WHERE name = $1`, [name]),
    ]);
    if (!m.rows[0] && !b.rows[0]) throw new ApiError(404, `No function ${name} on the branch or main`);
    return { name, main: pick(m.rows[0]), branch: pick(b.rows[0]) };
  }

  /** Deploy to the branch: checked and its dependencies prepared exactly like a deploy to main. */
  async deployFunction(branch: Q, name: string, body: Record<string, unknown>) {
    if (!FN_NAME_RE.test(name)) throw new ApiError(400, 'Function names: lowercase letters, digits, - and _ (max 63)');
    const existing = (await branch.query(`SELECT * FROM bauta.functions WHERE name = $1`, [name])).rows[0] as
      FunctionRow | undefined;
    const fn = parseFunctionDeploy(name, body, existing);
    const lockfile = await this.runtime.prepare(fn);
    const { rows } = await branch.query(
      `INSERT INTO bauta.functions (name, source, hash, verify_jwt, timeout_ms, memory_mb, allowed_hosts, service_key, warm_instances,
                                    lockfile, cpu_ms, cpu_ms_per_minute)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (name) DO UPDATE SET source = EXCLUDED.source, hash = EXCLUDED.hash, verify_jwt = EXCLUDED.verify_jwt,
         timeout_ms = EXCLUDED.timeout_ms, memory_mb = EXCLUDED.memory_mb, allowed_hosts = EXCLUDED.allowed_hosts,
         service_key = EXCLUDED.service_key, warm_instances = EXCLUDED.warm_instances, lockfile = EXCLUDED.lockfile,
         cpu_ms = EXCLUDED.cpu_ms, cpu_ms_per_minute = EXCLUDED.cpu_ms_per_minute,
         version = bauta.functions.version + 1, updated_at = now()
       RETURNING name, hash, version, verify_jwt, timeout_ms, memory_mb, allowed_hosts, service_key, warm_instances,
                 cpu_ms, cpu_ms_per_minute, updated_at`,
      [
        fn.name,
        fn.source,
        fn.hash,
        fn.verify_jwt,
        fn.timeout_ms,
        fn.memory_mb,
        fn.allowed_hosts,
        fn.service_key,
        fn.warm_instances,
        lockfile,
        fn.cpu_ms,
        fn.cpu_ms_per_minute,
      ],
    );
    return { ...rows[0], created: !existing, dependencies: FunctionRuntime.dependencies(lockfile).length };
  }

  async deleteFunction(branch: Q, name: string) {
    const r = await branch.query(`DELETE FROM bauta.functions WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, `No function ${name} on this branch`, 'function_not_found');
  }

  async secrets(branch: Q) {
    return (
      await branch.query(
        `SELECT name, description, functions, version, updated_at FROM bauta.function_secrets ORDER BY name`,
      )
    ).rows;
  }

  async setSecret(branch: Q, name: string, body: { value?: unknown; description?: unknown; functions?: unknown }) {
    if (!SECRET_RE.test(name) || /^(BAUTA_|DENO_)/.test(name))
      throw new ApiError(400, 'Secret names: A-Z, 0-9 and _; BAUTA_ and DENO_ prefixes are reserved');
    const current = (await branch.query(`SELECT * FROM bauta.function_secrets WHERE name = $1`, [name])).rows[0];
    if (body.value === undefined && !current) throw new ApiError(400, 'value is required for a new secret');
    if (body.value !== undefined && (typeof body.value !== 'string' || body.value.length > 16_384))
      throw new ApiError(400, 'value must be a string up to 16 KB');
    let scope: string[] | null = current?.functions ?? null;
    if (body.functions !== undefined) {
      if (body.functions === null) scope = null;
      else if (
        !Array.isArray(body.functions) ||
        body.functions.some((n) => typeof n !== 'string' || !FN_NAME_RE.test(n))
      )
        throw new ApiError(400, 'functions must be a list of function names, or null for all functions');
      else scope = body.functions.length ? [...new Set(body.functions as string[])] : null;
    }
    const description =
      body.description === undefined ? (current?.description ?? '') : String(body.description).slice(0, 300);
    const sealed =
      body.value === undefined ? current.value_enc : this.fnBox.seal(Buffer.from(body.value as string, 'utf8'));
    await branch.query(
      `INSERT INTO bauta.function_secrets (name, value_enc, description, functions) VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE SET value_enc = EXCLUDED.value_enc, description = EXCLUDED.description,
         functions = EXCLUDED.functions,
         version = bauta.function_secrets.version + CASE WHEN bauta.function_secrets.value_enc = EXCLUDED.value_enc THEN 0 ELSE 1 END,
         updated_at = now()`,
      [name, sealed, description, scope],
    );
    return { name, functions: scope, created: !current };
  }

  async deleteSecret(branch: Q, name: string) {
    const r = await branch.query(`DELETE FROM bauta.function_secrets WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, `No secret ${name} on this branch`);
  }

  /** The branch's stored settings, next to main's (secret values are never returned). */
  async settingsOf(branch: Q) {
    const [mine, main] = [await this.read(branch), await this.read(this.db)];
    const out = [];
    for (const [k, item] of mine) {
      if (item.kind !== 'setting') continue;
      const def = SETTING_BY_KEY.get(item.name)!;
      const secret = def.type === 'secret';
      const m = main.get(k);
      out.push({
        key: item.name,
        label: def.label,
        section: def.section,
        secret,
        value: secret ? null : decodeSetting(def, item.plain),
        main_value: secret || !m ? null : decodeSetting(def, m.plain),
        on_main: Boolean(m),
        differs: m?.hash !== item.hash,
        restart: Boolean(def.restart),
        updated_at: item.row.updated_at,
        updated_by: item.row.updated_by,
      });
    }
    // Stored on main, not on the branch: the branch removed them (they fall back to the environment).
    for (const [k, item] of main)
      if (item.kind === 'setting' && !mine.has(k)) {
        const def = SETTING_BY_KEY.get(item.name)!;
        out.push({
          key: item.name,
          label: def.label,
          section: def.section,
          secret: def.type === 'secret',
          value: null,
          main_value: def.type === 'secret' ? null : decodeSetting(def, item.plain),
          on_main: true,
          on_branch: false,
          differs: true,
          restart: Boolean(def.restart),
        });
      }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  /** Change the branch's settings: checked together like a change on main (null: back to the environment). */
  async setSettings(branch: Q, values: Record<string, unknown>, actor: string) {
    const changes: Record<string, string | null> = {};
    for (const [key, v] of Object.entries(values)) {
      const def = SETTING_BY_KEY.get(key);
      if (!def) throw new ApiError(400, `Unknown setting: ${key}`, 'unknown_setting');
      try {
        changes[key] = v === null ? null : encodeSetting(def, v);
      } catch (e) {
        throw new ApiError(400, (e as Error).message, 'invalid_setting');
      }
    }
    if (!Object.keys(changes).length) throw new ApiError(400, 'No settings to change');
    const current = new Map<string, string>();
    for (const item of (await this.read(branch)).values())
      if (item.kind === 'setting' && item.plain !== undefined) current.set(item.name, item.plain);
    const problems = this.settings.checkAgainst(current, changes);
    if (problems.length)
      throw new ApiError(422, `These settings don't work together: ${problems.join('; ')}`, 'invalid_settings');
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) await branch.query(`DELETE FROM bauta.settings WHERE key = $1`, [k]);
      else {
        const secret = SETTING_BY_KEY.get(k)!.type === 'secret';
        await branch.query(
          `INSERT INTO bauta.settings (key, value, secret, updated_at, updated_by) VALUES ($1, $2, $3, now(), $4)
           ON CONFLICT (key) DO UPDATE SET value = $2, secret = $3, updated_at = now(), updated_by = $4`,
          [k, secret ? this.settingsBox.seal(Buffer.from(v, 'utf8')) : v, secret, actor],
        );
      }
    }
    return Object.keys(changes);
  }

  // ------------------------------------------------------------------ merging into main

  /**
   * What merging the branch's changes means on main, as admin API calls (so main's own checks,
   * versions, audit and reloads apply): secrets first, then functions, then settings in one change.
   */
  plan(c: Awaited<ReturnType<BranchAssets['compare']>>) {
    const calls: { method: 'PUT' | 'DELETE' | 'PATCH'; url: string; payload?: Record<string, unknown>; key: string }[] =
      [];
    const settings: Record<string, unknown> = {};
    const settingKeys: string[] = [];
    const ordered = [...c.branchKeys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    for (const k of ordered) {
      const item = c.mine.get(k);
      const main = c.main.get(k);
      const [kind, name] = [k.slice(0, k.indexOf(':')) as AssetKind, k.slice(k.indexOf(':') + 1)];
      const enc = encodeURIComponent(name);
      if (kind === 'secret') {
        if (!item) calls.push({ method: 'DELETE', url: `/admin/v1/function-secrets/${enc}`, key: k });
        else {
          if (item.plain === undefined)
            throw new ApiError(409, `The branch's secret ${name} can't be decrypted on this server`, 'undecryptable');
          calls.push({
            method: 'PUT',
            url: `/admin/v1/function-secrets/${enc}`,
            payload: {
              ...(main?.plain === item.plain ? {} : { value: item.plain }),
              description: item.row.description,
              functions: item.row.functions,
            },
            key: k,
          });
        }
      } else if (kind === 'function') {
        if (!item) calls.push({ method: 'DELETE', url: `/admin/v1/functions/${enc}`, key: k });
        else
          calls.push({
            method: 'PUT',
            url: `/admin/v1/functions/${enc}`,
            payload: {
              source: item.row.source,
              lockfile: item.row.lockfile ?? null,
              ...Object.fromEntries(FN_SETTINGS.map((f) => [f, item.row[f]])),
            },
            key: k,
          });
      } else {
        const def = SETTING_BY_KEY.get(name)!;
        if (item && item.plain === undefined)
          throw new ApiError(409, `The branch's setting ${name} can't be decrypted on this server`, 'undecryptable');
        settings[name] = item ? decodeSetting(def, item.plain) : null;
        settingKeys.push(k);
      }
    }
    if (settingKeys.length)
      calls.push({
        method: 'PATCH',
        url: '/admin/v1/settings',
        payload: { values: settings },
        key: settingKeys.join(','),
      });
    return calls;
  }

  /** Problems the branch's setting changes would cause on main, before anything is merged. */
  checkSettings(c: Awaited<ReturnType<BranchAssets['compare']>>) {
    const changes: Record<string, string | null> = {};
    for (const k of c.branchKeys) {
      if (!k.startsWith('setting:')) continue;
      const item = c.mine.get(k);
      changes[k.slice(8)] = item ? (item.plain ?? null) : null;
    }
    return Object.keys(changes).length ? this.settings.check(changes) : [];
  }

  /** Prepare every function the merge deploys (dependencies, syntax), so a bad one stops the merge early. */
  async prepareMerge(c: Awaited<ReturnType<BranchAssets['compare']>>) {
    for (const k of c.branchKeys) {
      const item = c.mine.get(k);
      if (item?.kind !== 'function') continue;
      await this.runtime.prepare({
        name: item.name,
        hash: FunctionRuntime.hash(item.row.source),
        source: item.row.source,
        lockfile: item.row.lockfile ?? null,
      });
    }
  }
}

const rank = (k: string) => (k.startsWith('secret:') ? 0 : k.startsWith('function:') ? 1 : 2);
