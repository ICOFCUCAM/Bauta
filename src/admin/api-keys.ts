import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Claims, Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';

/**
 * Publishable and secret API keys (gap batch 7). Opaque strings in place of the JWT anon and
 * service_role keys: any number of them, each named, each revocable on its own, and a secret key
 * that leaks can be replaced without changing the JWT secret (which would sign everyone out).
 *
 * - `bauta_publishable_…` acts as the anon role. Safe in browsers and apps.
 * - `bauta_secret_…` acts as service_role. Servers only: refused from other sites' pages.
 */

export const PUBLISHABLE_PREFIX = 'bauta_publishable_';
export const SECRET_PREFIX = 'bauta_secret_';
const KEY_RE = /^bauta_(publishable|secret)_[A-Za-z0-9_-]{43}$/;
/** last_used_at is written at most this often per key. */
const TOUCH_MS = 60_000;

export type ApiKeyKind = 'publishable' | 'secret';

export interface ApiKey {
  id: string;
  kind: ApiKeyKind;
  name: string;
  description: string | null;
  prefix: string;
  /** Publishable keys only. */
  value: string | null;
  created_by: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  /** Secret keys: when it was seen where it should not be (a browser page, a scanner report). */
  leaked_at: string | null;
  leak_source: string | null;
  leak_url: string | null;
  replaced_by: string | null;
}

/** One finding from a secret scanner, in the shape GitHub secret scanning sends. */
export interface LeakReport {
  token: string;
  type?: string;
  url?: string;
  source?: string;
}

export const isApiKey = (t: string | undefined): t is string =>
  !!t && (t.startsWith(PUBLISHABLE_PREFIX) || t.startsWith(SECRET_PREFIX));

const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const COLUMNS = `id, kind, name, description, prefix, value, created_by, created_at, last_used_at, revoked_at, revoked_by,
                 leaked_at, leak_source, leak_url, replaced_by`;
const row = (r: Record<string, unknown>): ApiKey => ({
  id: r.id as string,
  kind: r.kind as ApiKeyKind,
  name: r.name as string,
  description: (r.description as string | null) ?? null,
  prefix: r.prefix as string,
  value: (r.value as string | null) ?? null,
  created_by: r.created_by as string,
  created_at: iso(r.created_at as Date)!,
  last_used_at: iso(r.last_used_at as Date | null),
  revoked_at: iso(r.revoked_at as Date | null),
  revoked_by: (r.revoked_by as string | null) ?? null,
  leaked_at: iso((r.leaked_at as Date | null) ?? null),
  leak_source: (r.leak_source as string | null) ?? null,
  leak_url: (r.leak_url as string | null) ?? null,
  replaced_by: (r.replaced_by as string | null) ?? null,
});

/**
 * The keys a server gives its own Edge Functions, derived from the JWT secret. The deploy CLI, which
 * has the secret too, uses the secret one when legacy JWT keys are turned off.
 */
export function internalApiKeys(jwtSecret: string) {
  const derive = (label: string) =>
    createHmac('sha256', jwtSecret).update(`bauta-api-key:${label}`).digest('base64url');
  return {
    publishable: PUBLISHABLE_PREFIX + derive('internal-publishable'),
    secret: SECRET_PREFIX + derive('internal-secret'),
  };
}

export class ApiKeyStore {
  /** Active keys by hash. */
  private active = new Map<string, { id: string; kind: ApiKeyKind }>();
  private touched = new Map<string, number>();
  /** Keys this server gives its own Edge Functions; derived from the JWT secret, never listed. */
  readonly internal: { publishable: string; secret: string };
  /** Tell the other servers the keys changed. */
  onChange: () => void = () => {};

  constructor(
    private db: Database,
    jwtSecret: string,
  ) {
    this.internal = internalApiKeys(jwtSecret);
  }

  /** Load the active keys; a new project gets a default publishable key. */
  async load() {
    const { rows } = await this.db.query(`SELECT id, kind, key_hash FROM bauta.api_keys WHERE revoked_at IS NULL`);
    this.active = new Map(rows.map((r) => [r.key_hash as string, { id: r.id as string, kind: r.kind as ApiKeyKind }]));
    this.active.set(hash(this.internal.publishable), { id: 'internal', kind: 'publishable' });
    this.active.set(hash(this.internal.secret), { id: 'internal', kind: 'secret' });
  }

  async ensureDefault() {
    const any = await this.db.query(`SELECT 1 FROM bauta.api_keys WHERE kind = 'publishable' LIMIT 1`);
    if (!any.rowCount) await this.create('publishable', 'default', 'Created with the project', 'system');
  }

  /** Claims for a key, or a 401. */
  resolve(token: string): Claims {
    if (!KEY_RE.test(token)) throw new ApiError(401, 'Invalid API key', 'invalid_api_key');
    const k = this.active.get(hash(token));
    if (!k) throw new ApiError(401, 'Invalid or revoked API key', 'invalid_api_key');
    if (k.id !== 'internal') {
      const now = Date.now();
      if (now - (this.touched.get(k.id) ?? 0) > TOUCH_MS) {
        this.touched.set(k.id, now);
        void this.db
          .query(`UPDATE bauta.api_keys SET last_used_at = now() WHERE id = $1`, [k.id])
          .catch(() => this.touched.delete(k.id));
      }
    }
    return {
      role: k.kind === 'secret' ? 'service_role' : 'anon',
      api_key: k.id,
      api_key_kind: k.kind,
    } as unknown as Claims;
  }

  async list(): Promise<ApiKey[]> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM bauta.api_keys ORDER BY revoked_at IS NOT NULL, kind, created_at`,
    );
    return rows.map(row);
  }

  /** Create a key; a secret key's value is returned here and never again. */
  async create(kindIn: unknown, nameIn: unknown, descriptionIn: unknown, by: string) {
    if (kindIn !== 'publishable' && kindIn !== 'secret')
      throw new ApiError(400, 'kind must be publishable or secret', 'validation_failed');
    const name = String(nameIn ?? '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))
      throw new ApiError(400, 'name: lowercase letters, digits, - and _ (up to 64)', 'validation_failed');
    const description = typeof descriptionIn === 'string' ? descriptionIn.trim().slice(0, 300) || null : null;
    const head = kindIn === 'secret' ? SECRET_PREFIX : PUBLISHABLE_PREFIX;
    const value = head + randomBytes(32).toString('base64url');
    const prefix = value.slice(0, head.length + 4);
    const r = await this.db.query(
      `INSERT INTO bauta.api_keys (kind, name, description, prefix, key_hash, value, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
      [kindIn, name, description, prefix, hash(value), kindIn === 'publishable' ? value : null, by],
    );
    const key = row(r.rows[0]);
    this.active.set(hash(value), { id: key.id, kind: key.kind });
    this.onChange();
    return { ...key, ...(kindIn === 'secret' && { secret: value }) };
  }

  /** Revoke a key: it stops working at once on every server. */
  async revoke(id: string, by: string): Promise<ApiKey> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'API key not found', 'not_found');
    const r = await this.db.query(
      `UPDATE bauta.api_keys SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL
       RETURNING ${COLUMNS}, key_hash`,
      [id, by],
    );
    if (!r.rowCount) throw new ApiError(404, 'API key not found or already revoked', 'not_found');
    this.active.delete(r.rows[0].key_hash);
    this.onChange();
    return row(r.rows[0]);
  }

  /**
   * Mark a secret key leaked. The first sighting is kept (when and where it was first seen);
   * returns the key when this is news, so the caller can raise it once.
   */
  async markLeaked(id: string, source: string, url: string | null): Promise<ApiKey | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const r = await this.db.query(
      `UPDATE bauta.api_keys SET leaked_at = now(), leak_source = $2, leak_url = $3
        WHERE id = $1 AND kind = 'secret' AND leaked_at IS NULL AND revoked_at IS NULL
        RETURNING ${COLUMNS}`,
      [id, source.slice(0, 100), url ? url.slice(0, 500) : null],
    );
    return r.rowCount ? row(r.rows[0]) : null;
  }

  /** Clear the mark: the sighting was a false alarm (it was a test, the page is ours). */
  async clearLeak(id: string): Promise<ApiKey> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'API key not found', 'not_found');
    const r = await this.db.query(
      `UPDATE bauta.api_keys SET leaked_at = NULL, leak_source = NULL, leak_url = NULL WHERE id = $1 RETURNING ${COLUMNS}`,
      [id],
    );
    if (!r.rowCount) throw new ApiError(404, 'API key not found', 'not_found');
    return row(r.rows[0]);
  }

  /**
   * Replace a key: a new one of the same kind and name, the old one pointing at it. The old key
   * keeps working until it is revoked (revokeOld), so servers can move to the new key first.
   */
  async rotate(id: string, by: string, revokeOld: boolean) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'API key not found', 'not_found');
    const old = await this.db.query(`SELECT ${COLUMNS} FROM bauta.api_keys WHERE id = $1 AND revoked_at IS NULL`, [id]);
    if (!old.rowCount) throw new ApiError(404, 'API key not found or already revoked', 'not_found');
    const o = row(old.rows[0]);
    if (o.replaced_by)
      throw new ApiError(
        409,
        'This key was already replaced: revoke it once your servers use the new one',
        'already_rotated',
      );
    const created = await this.create(o.kind, o.name, `Replaces ${o.prefix}…`, by);
    await this.db.query(`UPDATE bauta.api_keys SET replaced_by = $2 WHERE id = $1`, [id, created.id]);
    const revoked = revokeOld ? await this.revoke(id, by) : null;
    return { key: created, old: revoked ?? { ...o, replaced_by: created.id } };
  }

  /**
   * Findings from a secret scanner. Each token that is one of this project's keys is labelled as
   * GitHub secret scanning expects: a secret key is a true positive (and marked leaked, or
   * revoked), a publishable key a false positive (they are public). Unknown tokens are left out.
   */
  async reportLeaks(items: LeakReport[], revoke: boolean) {
    const results: { token_raw: string; token_type: string; label: 'true_positive' | 'false_positive' }[] = [];
    const leaked: { key: ApiKey; revoked: boolean; report: LeakReport }[] = [];
    for (const it of items) {
      const token = String(it.token ?? '');
      if (!KEY_RE.test(token)) continue;
      const r = await this.db.query(`SELECT ${COLUMNS} FROM bauta.api_keys WHERE key_hash = $1`, [hash(token)]);
      if (!r.rowCount) continue;
      const k = row(r.rows[0]);
      const type = String(it.type ?? `bauta_${k.kind}_key`).slice(0, 100);
      if (k.kind === 'publishable') {
        results.push({ token_raw: token, token_type: type, label: 'false_positive' });
        continue;
      }
      results.push({ token_raw: token, token_type: type, label: 'true_positive' });
      if (k.revoked_at) continue;
      const source = `scanner${it.source ? `:${String(it.source).slice(0, 80)}` : ''}`;
      const marked = (await this.markLeaked(k.id, source, it.url ? String(it.url) : null)) ?? k;
      const done = revoke ? await this.revoke(k.id, 'secret-scanner') : null;
      leaked.push({ key: done ?? marked, revoked: !!done, report: it });
    }
    return { results, leaked };
  }
}
