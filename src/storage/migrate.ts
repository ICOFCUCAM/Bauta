import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { ObjectBackend } from './backends.js';

export interface CopyReport {
  /** Object rows in the database. */
  objects: number;
  copied: number;
  /** Already in the destination with the right contents (a resumed copy). */
  skipped: number;
  /** Rows whose file is missing from the source, as `bucket/name`. */
  missing: string[];
  /** Files whose contents don't match the checksum recorded at upload, as `bucket/name`. */
  corrupt: string[];
  bytes: number;
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * Copy every stored file from one backend to another (design 05), e.g. from the local disk to an
 * S3 bucket before switching STORAGE_BACKEND. The database is the list of what should exist; each
 * file is checked against the SHA-256 recorded when it was uploaded, before and after copying.
 * Safe to run again: files already copied are skipped. The source is never modified.
 */
export async function copyStorage(
  pool: pg.Pool,
  from: ObjectBackend,
  to: ObjectBackend,
  progress: (done: number, total: number) => void = () => {},
): Promise<CopyReport> {
  const { rows } = await pool.query<{ id: string; bucket_id: string; name: string; mime_type: string; sha256: string }>(
    'SELECT id, bucket_id, name, mime_type, sha256 FROM storage.objects ORDER BY bucket_id, id',
  );
  const r: CopyReport = { objects: rows.length, copied: 0, skipped: 0, missing: [], corrupt: [], bytes: 0 };
  let done = 0;
  for (const o of rows) {
    const label = `${o.bucket_id}/${o.name}`;
    const existing = await to.read(o.bucket_id, o.id);
    if (existing && sha256(existing) === o.sha256) {
      r.skipped++;
    } else {
      const data = await from.read(o.bucket_id, o.id);
      if (!data) r.missing.push(label);
      else if (sha256(data) !== o.sha256) r.corrupt.push(label);
      else {
        await to.put(o.bucket_id, o.id, data, o.mime_type);
        const back = await to.read(o.bucket_id, o.id);
        if (!back || sha256(back) !== o.sha256) throw new Error(`${label} did not arrive intact at ${to.description}`);
        r.copied++;
        r.bytes += data.length;
      }
    }
    progress(++done, rows.length);
  }
  return r;
}
