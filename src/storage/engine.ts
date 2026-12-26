import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type pg from 'pg';
import type { Config } from '../config.js';
import type { Claims, Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { ObjectBackend } from './backends.js';
import { decryptRange, encrypt, Keyring, KmsKeys, LocalKeys, type KeyProvider } from './crypto.js';
import { UploadRejected, type UploadInspector, type UploadScan } from '../sentinel/uploads.js';
import { QUARANTINE_BUCKET, quarantinable, type Quarantine } from './quarantine.js';
import type { DownloadLog } from './downloads.js';

/**
 * The storage engine (design 06): the one path every write and delete takes, whether it comes from
 * the REST API, a resumable or multipart upload, the S3 API, an import or a lifecycle rule.
 *
 * A write stores the contents under a new id first, then, in one transaction run as the caller
 * (so RLS decides), inserts or updates the row: an overwrite moves the row to the new id. The
 * database then archives the previous version (versioned buckets), enforces retention locks, and
 * keeps usage counters; quotas are checked against those counters under a lock. Only after the
 * commit is the replaced file deleted (or kept, as a version). A failed transaction deletes the
 * new file, so rows and files never disagree.
 */

export interface ObjectRow {
  id: string;
  bucket_id: string;
  name: string;
  owner: string | null;
  size: string;
  mime_type: string;
  sha256: string;
  md5: string | null;
  cache_control: string | null;
  encryption: string | null;
  version: number;
  retain_until: Date | null;
  legal_hold: boolean;
  /** pending: not virus-scanned yet (owner-only); infected: a rescan found malware (service key only). */
  scan_status?: 'pending' | 'infected' | null;
  scan_note?: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * May this caller read the object's contents? A file waiting for its virus scan is its owner's
 * (and the service key's) only; one a rescan found infected, the service key's only.
 */
export function assertScanned(o: Pick<ObjectRow, 'owner' | 'scan_status'>, claims: Claims | undefined) {
  if (!o.scan_status || claims?.role === 'service_role') return;
  if (o.scan_status === 'pending' && claims?.sub && claims.sub === o.owner) return;
  throw new ApiError(
    423,
    o.scan_status === 'infected'
      ? 'This file is withheld: a virus scan found malware in it'
      : 'This file is waiting for a virus scan: only its owner can read it until then',
    o.scan_status === 'infected' ? 'malware_detected' : 'scan_pending',
  );
}

export interface BucketRow {
  id: string;
  public: boolean;
  file_size_limit: string | null;
  allowed_mime_types: string[] | null;
  versioning: boolean;
  retention_mode: 'governance' | 'compliance' | null;
  retention_days: number | null;
  quota_bytes: string | null;
  quota_objects: string | null;
  user_quota_bytes: string | null;
  cors_origins: string[] | null;
  cache_control: string | null;
  transform_presets_only: boolean;
  replicate: boolean;
  download_log: boolean;
  encrypted: boolean;
}

/**
 * A committed change to a name in a bucket. `added`: a stored file that now exists; `deleted`: a
 * stored file that was deleted (not when it was kept as a version).
 */
export type ChangeEvent = {
  bucket: BucketRow;
  name: string;
  added?: string;
  deleted?: string;
};

export interface WriteInput {
  claims: Claims;
  bucket: string;
  name: string;
  body: Buffer | AsyncIterable<Buffer | Uint8Array>;
  /** Known size (streams), checked against limits before anything is stored. */
  size?: number;
  mime: string;
  cacheControl?: string | null;
  upsert: boolean;
  /** Owner to record instead of the caller (signed upload URLs, imports). */
  owner?: string | null;
  /** Largest accepted size for this path (defaults to MAX_UPLOAD_BYTES). */
  maxBytes?: number;
  /**
   * Compare-and-swap for signed upload URLs: the write happens only if the object's current id is
   * this one (null: only if there is no object). Checked under the per-name lock.
   */
  replaces?: string | null;
  /**
   * The file comes from a client (not BautaBase itself): run Sentinel's upload checks on it. `ip` is
   * the uploader's address, for the security log.
   */
  inspect?: { ip?: string };
}

const MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;

export function normalizeMime(raw: unknown): string {
  const mime = String(raw ?? 'application/octet-stream')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!MIME_RE.test(mime)) throw new ApiError(400, 'Invalid content-type');
  return mime;
}

export function validateCacheControl(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const v = String(raw);
  if (!/^[\w\-=, ]{1,100}$/.test(v)) throw new ApiError(400, 'Invalid cache-control');
  return v;
}

/** Map database errors raised by storage triggers and constraints to API errors. */
export function storageError(e: unknown): never {
  const err = e as { code?: string; message?: string };
  if (err.code === 'SL423') throw new ApiError(423, err.message ?? 'The object is locked', 'object_locked');
  if (err.code === '23505')
    throw new ApiError(409, 'Object already exists (send x-upsert: true to overwrite)', 'duplicate');
  if (err.code === '42501') throw new ApiError(403, 'Not allowed to write to this bucket', 'forbidden');
  if (err.code === '23503') throw new ApiError(404, 'Bucket not found', 'not_found');
  throw e;
}

export function keyProviderFor(cfg: Config): KeyProvider | null {
  const e = cfg.storage.encryption;
  const providers: KeyProvider[] = [];
  if (e.kms) providers.push(new KmsKeys(e.kms));
  if (e.localKeys) providers.push(new LocalKeys(e.localKeys));
  return providers.length ? new Keyring(providers) : null;
}

export class StorageEngine {
  private listeners: ((e: ChangeEvent) => Promise<void> | void)[] = [];
  readonly keys: KeyProvider | null;

  constructor(
    private db: Database,
    private cfg: Config,
    readonly store: ObjectBackend,
    private log: { warn: (o: unknown, m?: string) => void },
  ) {
    this.keys = keyProviderFor(cfg);
  }

  /** Called after each committed change (replication, CDN purges). */
  onChange(fn: (e: ChangeEvent) => Promise<void> | void) {
    this.listeners.push(fn);
  }

  async emit(e: ChangeEvent) {
    for (const l of this.listeners) {
      try {
        await l(e);
      } catch (err) {
        this.log.warn({ err, bucket: e.bucket.id, name: e.name }, 'storage change listener failed');
      }
    }
  }

  async bucket(id: string): Promise<BucketRow> {
    const b = (await this.db.query<BucketRow>(`SELECT * FROM storage.buckets WHERE id = $1`, [id])).rows[0];
    if (!b) throw new ApiError(404, 'Bucket not found', 'not_found');
    return b;
  }

  /** Should new files in this bucket be encrypted by BautaBase? */
  private encrypts(b: BucketRow) {
    if (!(b.encrypted || this.cfg.storage.encryption.all)) return false;
    if (!this.keys)
      throw new ApiError(
        500,
        `Bucket ${b.id} is encrypted but no key is configured (STORAGE_ENCRYPTION_KEYS or STORAGE_KMS_KEY_ID)`,
        'encryption_unavailable',
      );
    return true;
  }

  /** Check the bucket's per-file rules before storing anything. */
  checkUpload(b: BucketRow, mime: string, size: number | undefined, maxBytes: number) {
    if (size !== undefined) {
      if (size > maxBytes) throw new ApiError(413, `File exceeds the ${maxBytes}-byte upload limit`, 'too_large');
      if (b.file_size_limit && size > Number(b.file_size_limit))
        throw new ApiError(413, 'File exceeds the bucket size limit', 'too_large');
    }
    if (
      b.allowed_mime_types &&
      !b.allowed_mime_types.some((m) => m === mime || (m.endsWith('/*') && mime.startsWith(m.slice(0, -1))))
    )
      throw new ApiError(415, `Content type ${mime} is not allowed in this bucket`, 'mime_not_allowed');
  }

  /** Sentinel's upload checks (content type and virus scan); set by the server. */
  inspector?: UploadInspector;
  /** Where refused files are kept when SENTINEL_UPLOAD_QUARANTINE is on; set by the server. */
  quarantine?: Quarantine;
  /** Download records and mass-download detection; set by the server. */
  downloads?: DownloadLog;

  /**
   * Store contents under a new id; returns their size and checksums. With `scan`, every chunk
   * goes through Sentinel's upload checks as it is written, and a refused file is deleted
   * before anything refers to it, or moved to quarantine (`keep`, with quarantine on).
   */
  private async storeContents(
    b: BucketRow,
    id: string,
    body: WriteInput['body'],
    mime: string,
    limit: number,
    scan: UploadScan | null,
    keep?: (e: UploadRejected, c: { size: number; sha256: string; encryption: string | null }) => Promise<void>,
  ) {
    const sha = createHash('sha256');
    const md5 = createHash('md5');
    let size = 0;
    const source: Iterable<Buffer> | AsyncIterable<Buffer | Uint8Array> = Buffer.isBuffer(body) ? [body] : body;
    const counted = (async function* () {
      for await (const chunk of source) {
        const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += c.length;
        if (size > limit) throw new ApiError(413, 'File exceeds the size limit', 'too_large');
        sha.update(c);
        md5.update(c);
        if (scan) await scan.push(c);
        yield c;
      }
    })();
    let encryption: string | null = null;
    let quarantined = false;
    /** Why the virus scan couldn't run, when the file is kept anyway (stored as pending). */
    let pending: string | null = null;
    /** Move a refused file into quarantine (`put` stores it there); a failure leaves it refused. */
    const toQuarantine = async (e: unknown, put: () => Promise<void>) => {
      if (!keep || !(e instanceof UploadRejected) || !quarantinable(e)) return;
      try {
        await put();
        await keep(e, { size, sha256: sha.digest('hex'), encryption });
        quarantined = true;
      } catch (err) {
        await this.store.delete(QUARANTINE_BUCKET, id).catch(() => {});
        this.log.warn({ err, bucket: b.id }, 'a refused file could not be quarantined');
      }
    };
    try {
      encryption = this.encrypts(b) ? this.keys!.activeRef : null;
      const stored = encryption ? encrypt(counted, this.keys!) : counted;
      if (Buffer.isBuffer(body) && !encryption) {
        for await (const _ of counted) void _; // hash and check it
        // The whole file is in memory: get the verdict before writing anything.
        const s = scan;
        scan = null;
        pending =
          (await s?.finish().catch(async (e) => {
            await toQuarantine(e, () => this.store.put(QUARANTINE_BUCKET, id, body, mime));
            throw e;
          })) || null;
        await this.store.put(b.id, id, body, mime);
      } else {
        await this.store.putStream(b.id, id, stored, encryption ? 'application/octet-stream' : mime);
        if (scan) {
          const s = scan;
          scan = null;
          pending =
            (await s.finish().catch(async (e) => {
              await toQuarantine(e, () => this.store.copy(b.id, id, QUARANTINE_BUCKET, id));
              await this.store.delete(b.id, id).catch(() => {});
              throw e;
            })) || null;
        }
      }
    } catch (e) {
      scan?.abort();
      if (e instanceof UploadRejected)
        throw new ApiError(
          422,
          quarantined ? `${e.message}. The file is kept in quarantine for an administrator to review.` : e.message,
          e.code,
        );
      throw e;
    }
    return { size, sha256: sha.digest('hex'), md5: md5.digest('hex'), encryption, pending };
  }

  async write(input: WriteInput): Promise<ObjectRow> {
    const b = await this.bucket(input.bucket);
    const maxBytes = input.maxBytes ?? this.cfg.maxUploadBytes;
    this.checkUpload(
      b,
      input.mime,
      input.size ?? (Buffer.isBuffer(input.body) ? input.body.length : undefined),
      maxBytes,
    );
    const limit = Math.min(maxBytes, b.file_size_limit ? Number(b.file_size_limit) : Infinity);
    const id = randomUUID();
    const scan = input.inspect
      ? (this.inspector?.begin(
          { bucket: b.id, name: input.name, mime: input.mime, ip: input.inspect.ip },
          input.size ?? (Buffer.isBuffer(input.body) ? input.body.length : undefined),
        ) ?? null)
      : null;
    const keep =
      scan && this.quarantine && this.inspector?.cfg.quarantine
        ? (e: UploadRejected, c: { size: number; sha256: string; encryption: string | null }) =>
            this.quarantine!.keep({
              id,
              bucket: b.id,
              name: input.name,
              mime: input.mime,
              ...c,
              owner: input.owner !== undefined ? input.owner : ((input.claims.sub as string | undefined) ?? null),
              uploader: (input.claims.actor as string | undefined) ?? input.claims.sub ?? input.claims.role ?? null,
              ip: input.inspect?.ip,
              rejection: e,
            })
        : undefined;
    const c = await this.storeContents(b, id, input.body, input.mime, limit, scan, keep);
    if (c.size === 0) {
      await this.store.delete(b.id, id);
      throw new ApiError(400, 'Empty upload', 'empty');
    }
    let replaced: ObjectRow | undefined;
    let row: ObjectRow;
    try {
      row = await this.db.asUser(input.claims, async (q) => {
        // One writer per name at a time (an overwrite reads, then updates).
        await q.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`storage:${b.id}/${input.name}`]);
        const existing = (
          await q.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [
            b.id,
            input.name,
          ])
        ).rows[0];
        if (existing && !input.upsert)
          throw new ApiError(409, 'Object already exists (send x-upsert: true to overwrite)', 'duplicate');
        if (input.replaces !== undefined && (existing?.id ?? null) !== input.replaces)
          throw new ApiError(409, 'The object changed after this upload URL was signed', 'conflict');
        const uploader = input.owner !== undefined ? input.owner : ((input.claims.sub as string | undefined) ?? null);
        const quota = (
          await q.query<{ r: string | null }>(`SELECT storage.check_quota($1, $2, $3, $4, $5) AS r`, [
            b.id,
            existing ? existing.owner : uploader,
            c.size,
            existing ? Number(existing.size) : 0,
            !existing,
          ])
        ).rows[0].r;
        if (quota) throw new ApiError(413, quota, 'quota_exceeded');
        const values = [
          b.id,
          input.name,
          c.size,
          input.mime,
          c.sha256,
          c.md5,
          input.cacheControl ?? null,
          c.encryption,
          id,
          c.pending ? 'pending' : null,
          c.pending,
        ];
        if (existing) {
          replaced = existing;
          const r = await q.query<ObjectRow>(
            `UPDATE storage.objects SET id = $9, size = $3, mime_type = $4, sha256 = $5, md5 = $6, cache_control = $7,
                    encryption = $8, scan_status = $10, scan_note = $11, scan_checked_at = NULL,
                    version = version + 1, updated_at = now()
              WHERE bucket_id = $1 AND name = $2 RETURNING *`,
            values,
          );
          if (!r.rows[0]) throw new ApiError(403, 'Not allowed to overwrite this object', 'forbidden');
          return r.rows[0];
        }
        const ownerCol = input.owner !== undefined ? ', owner' : '';
        const ownerVal = input.owner !== undefined ? ', $12' : '';
        if (input.owner !== undefined) values.push(input.owner);
        return (
          await q.query<ObjectRow>(
            `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256, md5, cache_control, encryption, id,
                                          scan_status, scan_note${ownerCol})
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11${ownerVal}) RETURNING *`,
            values,
          )
        ).rows[0];
      });
    } catch (e) {
      await this.store.delete(b.id, id).catch(() => {});
      if (e instanceof ApiError) throw e;
      // An overwrite of a name the caller can't see: the row exists but RLS hides it. Answer as a
      // refused overwrite, not "already exists", which would reveal the hidden file.
      if (input.upsert && (e as { code?: string }).code === '23505')
        throw new ApiError(403, 'Not allowed to overwrite this object', 'forbidden');
      storageError(e);
    }
    const old = replaced as ObjectRow | undefined;
    const kept = old ? await this.retire(b, old.id) : false;
    await this.emit({ bucket: b, name: row.name, added: row.id, deleted: old && !kept ? old.id : undefined });
    return row;
  }

  /**
   * After a commit that replaced or deleted `id`: keep its file if the database archived it as a
   * version, otherwise delete it. Returns whether it was kept.
   */
  private async retire(b: BucketRow, id: string): Promise<boolean> {
    const kept = (await this.db.query(`SELECT 1 FROM storage.object_versions WHERE id = $1`, [id])).rowCount! > 0;
    if (!kept) await this.store.delete(b.id, id);
    await rm(path.join(path.resolve(this.cfg.storageDir), '.transforms', b.id, id), { recursive: true, force: true });
    return kept;
  }

  /**
   * Delete a stored file whose row (object or version) is already gone, with its cached
   * transforms, and tell the listeners (replication, CDN purges). Used by user erasure.
   */
  async discard(bucketId: string, id: string, name: string): Promise<void> {
    await this.store.delete(bucketId, id);
    await rm(path.join(path.resolve(this.cfg.storageDir), '.transforms', bucketId, id), {
      recursive: true,
      force: true,
    });
    const b = (await this.db.query<BucketRow>(`SELECT * FROM storage.buckets WHERE id = $1`, [bucketId])).rows[0];
    if (b) await this.emit({ bucket: b, name, deleted: id });
  }

  /**
   * Delete objects as `claims` (RLS decides). `bypassGovernance` lets a service-role caller remove
   * objects under governance retention (never compliance or legal holds).
   */
  /**
   * Delete a previous version for good (M6.9): its row, then its stored file. Locks follow
   * versions, so a legal hold or a retention date refuses it in the database (423); governance
   * retention can be bypassed by a server-side caller. Returns the deleted row, or null.
   */
  async deleteVersion(id: string, opts: { bypassGovernance?: boolean } = {}): Promise<ObjectRow | null> {
    let row: ObjectRow | undefined;
    try {
      const q = await this.db.pool.connect();
      try {
        await q.query('BEGIN');
        if (opts.bypassGovernance) await q.query(`SELECT set_config('storage.bypass_governance', 'on', true)`);
        row = (await q.query<ObjectRow>(`DELETE FROM storage.object_versions WHERE id = $1 RETURNING *`, [id])).rows[0];
        await q.query('COMMIT');
      } catch (e) {
        await q.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        q.release();
      }
    } catch (e) {
      storageError(e);
    }
    if (!row) return null;
    await this.store.delete(row.bucket_id, row.id);
    await this.emit({ bucket: await this.bucket(row.bucket_id), name: row.name, deleted: row.id });
    return row;
  }

  async remove(
    claims: Claims,
    bucket: string,
    names: string[],
    opts: { bypassGovernance?: boolean } = {},
  ): Promise<ObjectRow[]> {
    const b = await this.bucket(bucket);
    let rows: ObjectRow[];
    try {
      rows = await this.db.asUser(claims, async (q) => {
        if (opts.bypassGovernance && claims.role === 'service_role')
          await q.query(`SELECT set_config('storage.bypass_governance', 'on', true)`);
        return (
          await q.query<ObjectRow>(`DELETE FROM storage.objects WHERE bucket_id = $1 AND name = ANY($2) RETURNING *`, [
            b.id,
            names,
          ])
        ).rows;
      });
    } catch (e) {
      storageError(e);
    }
    if (opts.bypassGovernance && claims.role === 'service_role') {
      const locked = rows.filter((r) => r.retain_until && new Date(r.retain_until).getTime() > Date.now());
      if (locked.length)
        await this.db
          .query(`INSERT INTO bauta.audit_log (actor, action, target, detail) VALUES ($1, $2, $3, $4)`, [
            (claims.actor as string | undefined) ?? claims.sub ?? claims.role,
            'storage.retention_bypass',
            b.id,
            { deleted: locked.map((r) => ({ name: r.name, retain_until: r.retain_until })) },
          ])
          .catch((err) => this.log.warn({ err }, 'audit of a retention bypass failed'));
    }
    for (const r of rows) {
      const kept = await this.retire(b, r.id);
      await this.emit({ bucket: b, name: r.name, deleted: kept ? undefined : r.id });
    }
    return rows;
  }

  /** Rename an object, optionally into another bucket. */
  async move(claims: Claims, from: string, src: string, to: string, dst: string): Promise<ObjectRow> {
    const [fb, tb] = await Promise.all([this.bucket(from), this.bucket(to)]);
    if (from !== to) {
      // Into another bucket: its rules apply as they would to an upload or a copy.
      const source = await this.db.asUser(
        claims,
        async (q) =>
          (await q.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [from, src]))
            .rows[0],
      );
      if (!source) throw new ApiError(404, 'Object not found', 'not_found');
      this.checkUpload(tb, source.mime_type, Number(source.size), Number.MAX_SAFE_INTEGER);
      // Plain contents moving into a bucket that encrypts are re-encoded (a copy), then the
      // original is removed; if it can't be, the copy is undone.
      if (source.encryption === null && this.encrypts(tb)) {
        const copied = await this.copy(claims, from, src, to, dst);
        const removed = await this.remove(claims, from, [src]).catch(async (e) => {
          await this.remove({ role: 'service_role' }, to, [dst]).catch(() => {});
          throw e;
        });
        if (!removed.length) {
          await this.remove({ role: 'service_role' }, to, [dst]).catch(() => {});
          throw new ApiError(403, 'Not allowed to remove the original object', 'forbidden');
        }
        return copied;
      }
    }
    let row: ObjectRow;
    try {
      row = await this.db.asUser(claims, async (q) => {
        if (from !== to) {
          // Checked before the row moves in: the stats trigger counts it once it has.
          const src0 = (
            await q.query<ObjectRow>(`SELECT owner, size FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [
              from,
              src,
            ])
          ).rows[0];
          if (src0) {
            const quota = (
              await q.query<{ r: string | null }>(`SELECT storage.check_quota($1, $2, $3, 0, true) AS r`, [
                to,
                src0.owner,
                src0.size,
              ])
            ).rows[0].r;
            if (quota) throw new ApiError(413, quota, 'quota_exceeded');
          }
        }
        const r = await q.query<ObjectRow>(
          `UPDATE storage.objects SET bucket_id = $3, name = $4, updated_at = now()
            WHERE bucket_id = $1 AND name = $2 RETURNING *`,
          [from, src, to, dst],
        );
        if (!r.rows[0]) throw new ApiError(404, 'Object not found', 'not_found');
        // Copy the stored file inside the transaction; delete the original only after commit.
        if (from !== to) await this.store.copy(from, r.rows[0].id, to, r.rows[0].id);
        return r.rows[0];
      });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if ((e as { code?: string }).code === '23505') throw new ApiError(409, 'Destination already exists', 'duplicate');
      storageError(e);
    }
    if (from !== to) await this.store.delete(from, row.id);
    await this.emit({ bucket: fb, name: src, deleted: from !== to ? row.id : undefined });
    await this.emit({ bucket: tb, name: dst, added: from !== to ? row.id : undefined });
    return row;
  }

  /** Copy an object (the destination gets its own stored file). */
  async copy(claims: Claims, from: string, src: string, to: string, dst: string, upsert = false): Promise<ObjectRow> {
    const source = await this.db.asUser(
      claims,
      async (q) =>
        (await q.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [from, src]))
          .rows[0],
    );
    if (!source) throw new ApiError(404, 'Object not found', 'not_found');
    const tb = await this.bucket(to);
    this.checkUpload(tb, source.mime_type, Number(source.size), Number.MAX_SAFE_INTEGER);
    // Encrypted contents carry their own wrapped key, so a byte copy stays readable. Plain contents
    // going into a bucket that encrypts are re-encoded through write().
    if (source.encryption === null && this.encrypts(tb)) {
      return this.write({
        claims,
        bucket: to,
        name: dst,
        body: (await this.open(source))!,
        size: Number(source.size),
        mime: source.mime_type,
        cacheControl: source.cache_control,
        upsert,
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
    }
    const id = randomUUID();
    await this.store.copy(from, source.id, to, id);
    let replaced: ObjectRow | undefined;
    let row: ObjectRow;
    try {
      row = await this.db.asUser(claims, async (q) => {
        await q.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`storage:${to}/${dst}`]);
        const existing = (
          await q.query<ObjectRow>(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [to, dst])
        ).rows[0];
        if (existing && !upsert) throw new ApiError(409, 'Destination already exists', 'duplicate');
        const quota = (
          await q.query<{ r: string | null }>(`SELECT storage.check_quota($1, $2, $3, $4, $5) AS r`, [
            to,
            existing?.owner ?? claims.sub ?? null,
            source.size,
            existing ? Number(existing.size) : 0,
            !existing,
          ])
        ).rows[0].r;
        if (quota) throw new ApiError(413, quota, 'quota_exceeded');
        const v = [
          to,
          dst,
          source.size,
          source.mime_type,
          source.sha256,
          source.md5,
          source.cache_control,
          source.encryption,
          id,
          // A copy of a file that isn't scanned yet (or is infected) is in the same state.
          source.scan_status ?? null,
          source.scan_note ?? null,
        ];
        if (existing) {
          replaced = existing;
          const r = await q.query<ObjectRow>(
            `UPDATE storage.objects SET id = $9, size = $3, mime_type = $4, sha256 = $5, md5 = $6, cache_control = $7,
                    encryption = $8, scan_status = $10, scan_note = $11, scan_checked_at = NULL,
                    version = version + 1, updated_at = now() WHERE bucket_id = $1 AND name = $2 RETURNING *`,
            v,
          );
          if (!r.rows[0]) throw new ApiError(403, 'Not allowed to overwrite the destination', 'forbidden');
          return r.rows[0];
        }
        return (
          await q.query<ObjectRow>(
            `INSERT INTO storage.objects (bucket_id, name, size, mime_type, sha256, md5, cache_control, encryption, id,
                                          scan_status, scan_note)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
            v,
          )
        ).rows[0];
      });
    } catch (e) {
      await this.store.delete(to, id).catch(() => {});
      if (e instanceof ApiError) throw e;
      if ((e as { code?: string }).code === '42501')
        throw new ApiError(403, 'Not allowed to write to the destination', 'forbidden');
      storageError(e);
    }
    const old = replaced as ObjectRow | undefined;
    const kept = old ? await this.retire(tb, old.id) : false;
    await this.emit({ bucket: tb, name: dst, added: row.id, deleted: old && !kept ? old.id : undefined });
    return row;
  }

  /**
   * Scan again files stored while the virus scan couldn't run (pending). Each server takes a few
   * that nobody checked in the last 10 minutes; clean ones become readable, infected ones are
   * withheld from everyone but the service key and reported to Sentinel. Returns how many it checked.
   */
  async rescanPending(limit = 5): Promise<{ checked: number; clean: number; infected: number }> {
    const out = { checked: 0, clean: 0, infected: 0 };
    const inspector = this.inspector;
    if (!inspector?.cfg.clamav) return out;
    const { rows } = await this.db.query<ObjectRow>(
      `UPDATE storage.objects SET scan_checked_at = now()
        WHERE id IN (SELECT id FROM storage.objects
                      WHERE scan_status = 'pending' AND size <= $2
                        AND (scan_checked_at IS NULL OR scan_checked_at < now() - interval '10 minutes')
                      ORDER BY scan_checked_at NULLS FIRST LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [limit, inspector.cfg.clamavMaxBytes],
    );
    for (const o of rows) {
      const body = await this.open(o).catch(() => null);
      if (!body) continue;
      const r = await inspector.rescan(body as AsyncIterable<Buffer>, Number(o.size));
      out.checked++;
      if (r.clean) {
        out.clean++;
        await this.db.query(
          `UPDATE storage.objects SET scan_status = NULL, scan_note = NULL WHERE id = $1 AND scan_status = 'pending'`,
          [o.id],
        );
      } else if (r.signature) {
        out.infected++;
        await this.db.query(`UPDATE storage.objects SET scan_status = 'infected', scan_note = $2 WHERE id = $1`, [
          o.id,
          `ClamAV found ${r.signature}`,
        ]);
        inspector.report(
          { bucket: o.bucket_id, name: o.name, mime: o.mime_type },
          {
            kind: 'malware_detected',
            severity: 5,
            reason: `ClamAV found ${r.signature} (rescan)`,
            signature: r.signature,
          },
        );
      } else {
        await this.db.query(`UPDATE storage.objects SET scan_note = $2 WHERE id = $1`, [
          o.id,
          r.error ?? 'scan failed',
        ]);
      }
    }
    return out;
  }

  /** The plaintext of a stored file (or of a byte range of it, inclusive). */
  async open(
    o: { bucket_id: string; id: string; size: string | number; encryption: string | null },
    range?: { start: number; end: number },
  ): Promise<Readable | null> {
    if (!o.encryption) return this.store.get(o.bucket_id, o.id, range);
    if (!this.keys) throw new ApiError(500, 'This file is encrypted and no decryption key is configured', 'no_key');
    return decryptRange(
      (start, end) => this.store.get(o.bucket_id, o.id, { start, end }),
      this.keys,
      Number(o.size),
      range,
    );
  }

  async readAll(o: { bucket_id: string; id: string; size: string | number; encryption: string | null }) {
    const s = await this.open(o);
    if (!s) return null;
    const chunks: Buffer[] = [];
    for await (const c of s) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  /** Run `fn` with a plain service connection (no RLS). */
  async service<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.pool.connect();
    try {
      return await fn(c);
    } finally {
      c.release();
    }
  }
}
