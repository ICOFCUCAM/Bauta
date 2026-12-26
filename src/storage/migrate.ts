import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { ObjectBackend } from './backends.js';

export interface CopyReport {
  /** Files listed in the database (current files and previous versions). */
  objects: number;
  copied: number;
  /** Already in the destination with the right contents (a resumed copy). */
  skipped: number;
  /** Files missing from the source, as `bucket/name`. */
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
 * Files encrypted by BautaBase are copied as stored: their recorded checksum is of the plaintext,
 * so their stored bytes are compared before and after instead. Safe to run again: files already
 * copied are skipped. The source is never modified.
 */
export async function copyStorage(
  pool: pg.Pool,
  from: ObjectBackend,
  to: ObjectBackend,
  progress: (done: number, total: number) => void = () => {},
): Promise<CopyReport> {
  const { rows } = await pool.query<{
    id: string;
    bucket_id: string;
    name: string;
    mime_type: string;
    sha256: string;
    encryption: string | null;
  }>(
    `SELECT id, bucket_id, name, mime_type, sha256, encryption FROM storage.objects
     UNION ALL
     SELECT id, bucket_id, name, mime_type, sha256, encryption FROM storage.object_versions
     ORDER BY 2, 1`,
  );
  const r: CopyReport = { objects: rows.length, copied: 0, skipped: 0, missing: [], corrupt: [], bytes: 0 };
  let done = 0;
  for (const o of rows) {
    const label = `${o.bucket_id}/${o.name}`;
    const existing = await to.read(o.bucket_id, o.id);
    if (existing && !o.encryption && sha256(existing) === o.sha256) {
      r.skipped++;
      progress(++done, rows.length);
      continue;
    }
    const source = await from.read(o.bucket_id, o.id);
    const want = o.encryption ? (source ? sha256(source) : null) : o.sha256;
    if (existing && want && sha256(existing) === want) r.skipped++;
    else if (!source) r.missing.push(label);
    else if (sha256(source) !== want) r.corrupt.push(label);
    else {
      await to.put(o.bucket_id, o.id, source, o.mime_type);
      const back = await to.read(o.bucket_id, o.id);
      if (!back || sha256(back) !== want) throw new Error(`${label} did not arrive intact at ${to.description}`);
      r.copied++;
      r.bytes += source.length;
    }
    progress(++done, rows.length);
  }
  return r;
}
