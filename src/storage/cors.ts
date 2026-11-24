import type { Database } from '../db/index.js';

/** Paths that name a bucket: object downloads/uploads, image renders, resumable creations don't. */
const BUCKET_IN_PATH =
  /^\/storage\/v1\/(?:object\/(?:public|sign|authenticated|info|upload\/sign|list|versions|metadata|retention)\/|object\/|render\/image\/(?:public|sign|authenticated)\/)([a-z0-9][a-z0-9_-]{1,62})(?:[/?]|$)/;

/**
 * The path as the router sees it (percent-decoded, without the query): /storage/v1/object/public/
 * %6cocked/a.txt reaches bucket "locked", so its CORS rule must apply.
 */
export function decodedPath(url: string): string {
  const path = url.split('?')[0];
  try {
    return decodeURIComponent(path);
  } catch {
    return path; // malformed: the router refuses it anyway
  }
}

/**
 * Per-bucket CORS (design 06): a bucket with cors_origins only answers browsers from those
 * origins ("*" for any); other buckets follow CORS_ORIGINS. Settings are cached for 10 seconds.
 */
export class BucketCors {
  private cache = new Map<string, { at: number; origins: string[] | null }>();
  constructor(private db: Database) {}

  /** true: allow this origin; false: refuse it; null: the bucket has no rule (use the global setting). */
  async allows(url: string, origin: string): Promise<boolean | null> {
    const bucket = BUCKET_IN_PATH.exec(decodedPath(url))?.[1];
    if (!bucket || ['move', 'copy', 'list', 'sign'].includes(bucket)) return null;
    let hit = this.cache.get(bucket);
    if (!hit || Date.now() - hit.at > 10_000) {
      const row = (
        await this.db
          .query<{ cors_origins: string[] | null }>(`SELECT cors_origins FROM storage.buckets WHERE id = $1`, [bucket])
          .catch(() => ({ rows: [] }))
      ).rows[0];
      hit = { at: Date.now(), origins: row?.cors_origins ?? null };
      if (this.cache.size > 10_000) this.cache.clear();
      this.cache.set(bucket, hit);
    }
    if (!hit.origins) return null;
    return hit.origins.includes('*') || hit.origins.includes(origin);
  }
}
