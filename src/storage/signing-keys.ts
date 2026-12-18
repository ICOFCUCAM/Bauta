import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SecretBox } from '../auth/mfa.js';
import { audit, requireService, type Ctx } from '../context.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';

/**
 * Keys that sign storage URLs: signed download URLs, signed image URLs and signed upload URLs
 * (gap batch 8).
 *
 * A key moves standby → current → previous → revoked, like the auth signing keys:
 * - the **current** key signs new URLs;
 * - **previous** keys still verify the URLs they signed, until revoked;
 * - **revoking** a key makes every URL it signed stop working at once (a leaked link, say).
 *
 * The key `legacy` is BAUTA_JWT_SECRET, which signed every URL before these keys existed; URLs it
 * signed carry no key id. Secrets are stored encrypted with a key derived from BAUTA_JWT_SECRET.
 */

export type StorageKeyStatus = 'standby' | 'current' | 'previous' | 'revoked';

export interface StorageKeyInfo {
  kid: string;
  status: StorageKeyStatus;
  description: string | null;
  created_by: string | null;
  created_at: Date;
  activated_at: Date | null;
  retired_at: Date | null;
  revoked_at: Date | null;
}

export const LEGACY_KID = 'legacy';

export class StorageKeyRing {
  private keys = new Map<string, { status: StorageKeyStatus; secret: Uint8Array }>();
  private currentKid = LEGACY_KID;
  private box: SecretBox;
  /** Called after a change, so other servers reload. */
  onChange?: () => void;

  constructor(
    private db: Database,
    private jwtSecret: string,
  ) {
    this.box = new SecretBox(jwtSecret, 'storage-url-signing-keys');
  }

  async load() {
    const { rows } = await this.db.query<{ kid: string; status: StorageKeyStatus; secret: string | null }>(
      `SELECT kid, status, secret FROM bauta.storage_signing_keys WHERE status IN ('current', 'previous')`,
    );
    const next = new Map<string, { status: StorageKeyStatus; secret: Uint8Array }>();
    let current: string | undefined;
    for (const r of rows) {
      let secret: Uint8Array;
      if (r.kid === LEGACY_KID) secret = new TextEncoder().encode(this.jwtSecret);
      else {
        try {
          secret = this.box.open(r.secret!);
        } catch {
          continue; // sealed with another JWT secret: unusable here
        }
      }
      next.set(r.kid, { status: r.status, secret });
      if (r.status === 'current') current = r.kid;
    }
    this.keys = next;
    // No usable current key (a fresh database before the migration ran, say): sign with the JWT secret.
    this.currentKid = current ?? LEGACY_KID;
  }

  /** The key that signs new URLs. `kid` is undefined for the legacy key, so old verifiers still accept it. */
  signer(): { kid?: string; secret: Uint8Array } {
    const k = this.keys.get(this.currentKid);
    if (!k || this.currentKid === LEGACY_KID) return { secret: k?.secret ?? new TextEncoder().encode(this.jwtSecret) };
    return { kid: this.currentKid, secret: k.secret };
  }

  /** The secret that verifies a URL signed by `kid` (no kid: the legacy key), if it still may. */
  verifier(kid: string | undefined): Uint8Array | undefined {
    return this.keys.get(kid ?? LEGACY_KID)?.secret;
  }

  async list(): Promise<StorageKeyInfo[]> {
    return (
      await this.db.query<StorageKeyInfo>(
        `SELECT kid, status, description, created_by, created_at, activated_at, retired_at, revoked_at
           FROM bauta.storage_signing_keys
          ORDER BY CASE status WHEN 'current' THEN 0 WHEN 'standby' THEN 1 WHEN 'previous' THEN 2 ELSE 3 END,
                   created_at DESC`,
      )
    ).rows;
  }

  async create(description: string, by: string): Promise<StorageKeyInfo> {
    const kid = `sk_${randomBytes(8).toString('hex')}`;
    const { rows } = await this.db.query<StorageKeyInfo>(
      `INSERT INTO bauta.storage_signing_keys (kid, secret, description, created_by) VALUES ($1, $2, $3, $4)
       RETURNING kid, status, description, created_by, created_at, activated_at, retired_at, revoked_at`,
      [kid, this.box.seal(randomBytes(32)), description || null, by],
    );
    return rows[0];
  }

  /** Start signing with a standby or previous key; the current one becomes previous (and keeps verifying). */
  async activate(kid: string) {
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query(`SELECT status FROM bauta.storage_signing_keys WHERE kid = $1 FOR UPDATE`, [kid]);
      if (!rows[0]) throw new ApiError(404, 'Signing key not found', 'not_found');
      if (rows[0].status === 'revoked') throw new ApiError(409, 'A revoked key cannot sign again', 'key_revoked');
      if (rows[0].status === 'current') {
        await c.query('ROLLBACK');
        return;
      }
      await c.query(
        `UPDATE bauta.storage_signing_keys SET status = 'previous', retired_at = now() WHERE status = 'current'`,
      );
      await c.query(
        `UPDATE bauta.storage_signing_keys SET status = 'current', activated_at = now(), retired_at = NULL WHERE kid = $1`,
        [kid],
      );
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await this.changed();
  }

  /** Stop a key verifying: every URL it signed stops working. The current key can't be revoked. */
  async revoke(kid: string) {
    const { rows } = await this.db.query(`SELECT status FROM bauta.storage_signing_keys WHERE kid = $1`, [kid]);
    if (!rows[0]) throw new ApiError(404, 'Signing key not found', 'not_found');
    if (rows[0].status === 'current')
      throw new ApiError(409, 'Activate another key first: the current key signs new URLs', 'key_in_use');
    await this.db.query(
      `UPDATE bauta.storage_signing_keys SET status = 'revoked', revoked_at = coalesce(revoked_at, now()) WHERE kid = $1`,
      [kid],
    );
    await this.changed();
  }

  private async changed() {
    await this.load();
    this.onChange?.();
  }
}

export function storageKeyRoutes(app: FastifyInstance, ctx: Ctx, ring: StorageKeyRing) {
  app.get('/admin/v1/storage/signing-keys', async (req) => {
    await requireService(ctx, req);
    return ring.list();
  });

  app.post('/admin/v1/storage/signing-keys', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { description?: unknown; activate?: unknown };
    const description = typeof b.description === 'string' ? b.description.trim().slice(0, 200) : '';
    const key = await ring.create(description, String(admin.actor ?? admin.sub ?? admin.role));
    if (b.activate === true) await ring.activate(key.kid);
    await audit(ctx, req, admin, 'storage.signing_key.create', key.kid, { activate: b.activate === true });
    reply.code(201);
    return (await ring.list()).find((k) => k.kid === key.kid);
  });

  app.post('/admin/v1/storage/signing-keys/:kid/activate', async (req) => {
    const admin = await requireService(ctx, req);
    const { kid } = req.params as { kid: string };
    await ring.activate(kid);
    await audit(ctx, req, admin, 'storage.signing_key.activate', kid);
    return ring.list();
  });

  app.post('/admin/v1/storage/signing-keys/:kid/revoke', async (req) => {
    const admin = await requireService(ctx, req);
    const { kid } = req.params as { kid: string };
    await ring.revoke(kid);
    await audit(ctx, req, admin, 'storage.signing_key.revoke', kid);
    return ring.list();
  });
}
