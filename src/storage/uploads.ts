import { createHash, randomBytes } from 'node:crypto';
import type { Claims, Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { ObjectRow, StorageEngine } from './engine.js';

/**
 * Uploads in parts (design 06), shared by resumable uploads (TUS) and S3 multipart uploads.
 * Parts are stored in the object backend under the reserved bucket ".uploads", and listed in
 * storage.upload_parts, so a client may send each part to a different server. Completing an
 * upload streams the parts, in order, through the storage engine: the usual checks (RLS, bucket
 * rules, quotas, encryption, versioning) apply to the whole file.
 */

export const PARTS_BUCKET = '.uploads';

export interface UploadRow {
  id: string;
  kind: 'tus' | 's3';
  bucket_id: string;
  name: string;
  claims: Claims;
  owner: string | null;
  upsert: boolean;
  length: string | null;
  offset: string;
  mime_type: string;
  cache_control: string | null;
  metadata: Record<string, string>;
  created_at: Date;
  expires_at: Date;
}

export class UploadStore {
  constructor(
    private db: Database,
    readonly engine: StorageEngine,
    /** Read on use: STORAGE_MAX_RESUMABLE_BYTES applies without a restart. */
    private maxBytesOf: () => number,
  ) {}

  async create(u: {
    kind: 'tus' | 's3';
    bucket: string;
    name: string;
    claims: Claims;
    owner?: string | null;
    upsert: boolean;
    length?: number;
    mime: string;
    cacheControl: string | null;
    metadata?: Record<string, string>;
  }): Promise<UploadRow> {
    if (u.length !== undefined && u.length > this.maxBytesOf())
      throw new ApiError(413, `Uploads are limited to ${this.maxBytesOf()} bytes`, 'too_large');
    // An id that can't be guessed: it is the upload's address.
    const id = randomBytes(24).toString('hex');
    const r = await this.db.query<UploadRow>(
      `INSERT INTO storage.uploads (id, kind, bucket_id, name, claims, owner, upsert, length, mime_type, cache_control, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [
        id,
        u.kind,
        u.bucket,
        u.name,
        u.claims,
        u.owner ?? (u.claims.sub as string | undefined) ?? null,
        u.upsert,
        u.length ?? null,
        u.mime,
        u.cacheControl,
        u.metadata ?? {},
      ],
    );
    return r.rows[0];
  }

  async get(id: string, kind: 'tus' | 's3'): Promise<UploadRow | null> {
    if (!/^[0-9a-f]{48}$/.test(id)) return null;
    const u = (await this.db.query<UploadRow>(`SELECT * FROM storage.uploads WHERE id = $1 AND kind = $2`, [id, kind]))
      .rows[0];
    if (!u) return null;
    if (u.expires_at.getTime() < Date.now()) {
      await this.abort(u);
      throw new ApiError(410, 'This upload has expired', 'upload_expired');
    }
    return u;
  }

  /** Store part `n` (replacing an earlier attempt at the same part). Returns its size and checksums. */
  async putPart(u: UploadRow, n: number, body: AsyncIterable<Buffer | Uint8Array>, maxSize: number) {
    const sha = createHash('sha256');
    const md5 = createHash('md5');
    let size = 0;
    const counted = (async function* () {
      for await (const chunk of body) {
        const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += c.length;
        if (size > maxSize) throw new ApiError(413, 'The upload is larger than announced', 'too_large');
        sha.update(c);
        md5.update(c);
        yield c;
      }
    })();
    const key = `${u.id}.${n}`;
    await this.engine.store.putStream(PARTS_BUCKET, key, counted, 'application/octet-stream');
    const part = { size, sha256: sha.digest('hex'), md5: md5.digest('hex') };
    await this.db.query(
      `INSERT INTO storage.upload_parts (upload_id, part_number, size, sha256, md5) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (upload_id, part_number) DO UPDATE SET size = $3, sha256 = $4, md5 = $5, created_at = now()`,
      [u.id, n, size, part.sha256, part.md5],
    );
    return part;
  }

  async parts(u: UploadRow) {
    return (
      await this.db.query<{ part_number: number; size: string; sha256: string; md5: string; created_at: Date }>(
        `SELECT part_number, size, sha256, md5, created_at FROM storage.upload_parts WHERE upload_id = $1 ORDER BY part_number`,
        [u.id],
      )
    ).rows;
  }

  /**
   * Assemble the parts (all of them, or those listed, in that order) into the object, as the
   * uploader. The upload and its parts are removed afterwards, also when the write is refused.
   */
  async complete(u: UploadRow, claims: Claims, only?: number[], ip?: string): Promise<ObjectRow> {
    const all = await this.parts(u);
    const chosen = only ? only.map((n) => all.find((p) => p.part_number === n)) : all;
    if (chosen.some((p) => !p)) throw new ApiError(400, 'A listed part was not uploaded', 'invalid_part');
    const parts = chosen as typeof all;
    const size = parts.reduce((s, p) => s + Number(p.size), 0);
    const store = this.engine.store;
    const id = u.id;
    const body = (async function* () {
      for (const p of parts) {
        const s = await store.get(PARTS_BUCKET, `${id}.${p.part_number}`);
        if (!s) throw new ApiError(500, `Part ${p.part_number} is missing from storage`, 'part_missing');
        for await (const c of s) yield c as Buffer;
      }
    })();
    try {
      return await this.engine.write({
        claims,
        bucket: u.bucket_id,
        name: u.name,
        body,
        size,
        mime: u.mime_type,
        cacheControl: u.cache_control,
        upsert: u.upsert,
        owner: u.owner,
        maxBytes: this.maxBytesOf(),
        inspect: { ip },
      });
    } finally {
      await this.abort(
        u,
        all.map((p) => p.part_number),
      );
    }
  }

  /** Remove an upload and its stored parts. */
  async abort(u: UploadRow, partNumbers?: number[]) {
    const numbers = partNumbers ?? (await this.parts(u)).map((p) => p.part_number);
    await this.db.query(`DELETE FROM storage.uploads WHERE id = $1`, [u.id]);
    for (const n of numbers) await this.engine.store.delete(PARTS_BUCKET, `${u.id}.${n}`).catch(() => {});
  }

  /** Remove expired uploads (run periodically). */
  async cleanup(): Promise<number> {
    const expired = (await this.db.query<UploadRow>(`SELECT * FROM storage.uploads WHERE expires_at < now() LIMIT 100`))
      .rows;
    for (const u of expired) await this.abort(u);
    return expired.length;
  }

  /** Is the caller the one who started the upload? */
  static sameUploader(u: UploadRow, c: Claims) {
    // Same role, same user, and the same acting credential (S3 keys and access tokens all act as
    // the service role, so the key or token itself must match too).
    return (
      u.claims.role === c.role &&
      (u.claims.sub ?? null) === (c.sub ?? null) &&
      (u.claims.actor ?? null) === (c.actor ?? null)
    );
  }
}
