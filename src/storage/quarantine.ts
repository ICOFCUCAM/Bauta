import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { UploadRejected } from '../sentinel/uploads.js';
import type { ObjectRow, StorageEngine } from './engine.js';

/**
 * Upload quarantine. With SENTINEL_UPLOAD_QUARANTINE on, a file Sentinel refuses (malware found
 * by ClamAV, or content that contradicts its type) is kept instead of discarded: its contents go
 * to the reserved backend area ".quarantine" (as stored: encrypted when the bucket encrypts) and a
 * row to bauta.storage_quarantine. No API role can read either. The uploader still gets the
 * refusal; an administrator (storage:quarantine) lists and inspects the files, then releases one
 * into its bucket or deletes it.
 */

export const QUARANTINE_BUCKET = '.quarantine';

/** Refusals a file can be quarantined for (not a scan that could not run). */
export const quarantinable = (e: UploadRejected) => e.code === 'malware_detected' || e.code === 'content_rejected';

export interface QuarantineRow {
  id: string;
  bucket_id: string;
  name: string;
  owner: string | null;
  uploader: string | null;
  size: string;
  mime_type: string;
  sha256: string;
  encryption: string | null;
  kind: 'malware_detected' | 'content_rejected' | 'opalava_decision';
  reason: string;
  signature: string | null;
  detected: string | null;
  ip: string | null;
  created_at: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUMNS = `id, bucket_id, name, owner, uploader, size, mime_type, sha256, encryption, kind, reason, signature,
  detected, host(ip) AS ip, created_at`;

export class Quarantine {
  constructor(
    private db: Database,
    private engine: StorageEngine,
  ) {}

  /** Record a refused file whose contents the engine has put under QUARANTINE_BUCKET/`id`. */
  async keep(f: {
    id: string;
    bucket: string;
    name: string;
    mime: string;
    size: number;
    sha256: string;
    encryption: string | null;
    owner: string | null;
    uploader: string | null;
    ip?: string;
    rejection: UploadRejected;
  }) {
    const finding = f.rejection.finding;
    await this.db.query(
      `INSERT INTO bauta.storage_quarantine
         (id, bucket_id, name, owner, uploader, size, mime_type, sha256, encryption, kind, reason, signature, detected, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        f.id,
        f.bucket,
        f.name,
        f.owner && UUID.test(f.owner) ? f.owner : null,
        f.uploader,
        f.size,
        f.mime,
        f.sha256,
        f.encryption,
        f.rejection.code,
        finding?.reason ?? f.rejection.message,
        finding?.signature ?? null,
        finding?.detected ?? null,
        f.ip && f.ip !== 'internal' ? f.ip : null,
      ],
    );
    await this.db.query(
      `INSERT INTO bauta.audit_log (actor, action, target, ip, detail) VALUES ('sentinel', 'storage.quarantine', $1, $2, $3)`,
      [
        `${f.bucket}/${f.name}`,
        f.ip && f.ip !== 'internal' ? f.ip : null,
        { id: f.id, kind: f.rejection.code, reason: finding?.reason, uploader: f.uploader, size: f.size },
      ],
    );
  }

  async list(q: { bucket?: string; kind?: string; limit?: number } = {}): Promise<QuarantineRow[]> {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 1000);
    return (
      await this.db.query<QuarantineRow>(
        `SELECT ${COLUMNS} FROM bauta.storage_quarantine
          WHERE ($1::text IS NULL OR bucket_id = $1) AND ($2::text IS NULL OR kind = $2)
          ORDER BY created_at DESC LIMIT ${limit}`,
        [q.bucket ?? null, q.kind ?? null],
      )
    ).rows;
  }

  async get(id: string): Promise<QuarantineRow> {
    const row = UUID.test(id)
      ? (await this.db.query<QuarantineRow>(`SELECT ${COLUMNS} FROM bauta.storage_quarantine WHERE id = $1`, [id]))
          .rows[0]
      : undefined;
    if (!row) throw new ApiError(404, 'Quarantined file not found', 'not_found');
    return row;
  }

  /**
   * Store the file in its bucket after all (under `name`, by default the one it was uploaded as),
   * as its uploader's file, without the checks that refused it. The bucket's other rules (size,
   * types, quota, encryption, versioning) apply as to any write.
   */
  async release(id: string, opts: { name?: string; upsert?: boolean } = {}): Promise<ObjectRow> {
    const q = await this.get(id);
    const body = await this.engine.open({
      bucket_id: QUARANTINE_BUCKET,
      id: q.id,
      size: q.size,
      encryption: q.encryption,
    });
    if (!body) throw new ApiError(500, 'The quarantined file’s contents are missing from storage', 'not_found');
    const row = await this.engine.write({
      claims: { role: 'service_role' },
      bucket: q.bucket_id,
      name: opts.name ?? q.name,
      body,
      size: Number(q.size),
      mime: q.mime_type,
      upsert: opts.upsert === true,
      owner: q.owner,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    await this.discard(q.id);
    return row;
  }

  /** Delete a quarantined file for good. */
  async remove(id: string): Promise<QuarantineRow> {
    const q = await this.get(id);
    await this.discard(q.id);
    return q;
  }

  private async discard(id: string) {
    await this.db.query(`DELETE FROM bauta.storage_quarantine WHERE id = $1`, [id]);
    await this.engine.store.delete(QUARANTINE_BUCKET, id).catch(() => {});
  }
}
