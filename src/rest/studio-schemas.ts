import type { Database } from '../db/index.js';

/**
 * Schemas the Studio table editor can open besides the ones the REST API exposes (gap batch 9).
 *
 * BautaBase's own schemas hold credentials, keys and audit history, so they never open here (the SQL
 * editor reaches them). Platform schemas open read-only: their rows are managed by BautaBase or by an
 * extension, and editing them by hand breaks it.
 */
const HIDDEN = new Set(['information_schema', 'bauta', 'sentinel', 'vault', 'pgsodium', 'pgsodium_masks']);
const READ_ONLY = new Set(['auth', 'storage', 'realtime', 'cron', 'pgmq', 'extensions', 'net', 'graphql']);

export const hiddenSchema = (name: string) => HIDDEN.has(name) || name.startsWith('pg_');
export const readOnlySchema = (name: string) => READ_ONLY.has(name);

export interface StudioSchema {
  name: string;
  /** Served by the REST API (API_SCHEMAS). */
  exposed: boolean;
  /** Managed by BautaBase or an extension: browse only. */
  read_only: boolean;
  tables: number;
}

/** Every schema the table editor can open, with how many tables and views each holds. */
export async function studioSchemas(db: Database, exposed: string[]): Promise<StudioSchema[]> {
  const { rows } = await db.query<{ name: string; tables: number }>(
    `SELECT n.nspname AS name,
            (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r','p','v','m')) AS tables
       FROM pg_namespace n
      WHERE n.nspname NOT LIKE 'pg\\_%' ORDER BY n.nspname`,
  );
  return rows
    .filter((r) => !hiddenSchema(r.name))
    .map((r) => ({
      name: r.name,
      exposed: exposed.includes(r.name),
      read_only: readOnlySchema(r.name),
      tables: r.tables,
    }))
    .sort((a, b) => Number(b.exposed) - Number(a.exposed) || a.name.localeCompare(b.name));
}
