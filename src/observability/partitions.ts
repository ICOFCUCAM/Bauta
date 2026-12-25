import type { Database } from '../db/index.js';

/**
 * Telemetry tables split by day (M3.7, D-18). New telemetry tables (SLO samples, error
 * occurrences) are range-partitioned on their time column, one partition per UTC day, so retention
 * drops whole days (a DROP TABLE, no row-by-row DELETE, no bloat, no vacuum). Existing tables are
 * left as they are.
 *
 * Partitions are created a few days ahead, at start and hourly. Each table also has a DEFAULT
 * partition, so a row is never refused if a day is missing (a server that was down at midnight);
 * rows that land there are deleted by time like before.
 */
export const DAY_PARTITIONED = ['slo_samples', 'error_events', 'api_breakdown'] as const;
export type DayTable = (typeof DAY_PARTITIONED)[number];

const day = (d: Date) => d.toISOString().slice(0, 10);
const suffix = (d: Date) => day(d).replace(/-/g, '');

/** Make sure today's partition and the next `ahead` days' exist. */
export async function ensureDayPartitions(db: Database, table: DayTable, ahead = 3, now = new Date()) {
  for (let i = 0; i <= ahead; i++) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i));
    const to = new Date(from.getTime() + 86_400_000);
    await db
      .query(
        `CREATE TABLE IF NOT EXISTS bauta.${table}_p${suffix(from)} PARTITION OF bauta.${table}
           FOR VALUES FROM ('${day(from)}') TO ('${day(to)}')`,
      )
      .catch((e: { code?: string }) => {
        // Another server made it at the same moment, or rows for that day sit in the default
        // partition (23514): they stay there and are pruned by time.
        if (e.code !== '42P07' && e.code !== '23514') throw e;
      });
  }
}

/** The day partitions of a table, oldest first. */
export async function dayPartitions(db: Database, table: DayTable): Promise<{ name: string; day: string }[]> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
       JOIN pg_namespace n ON n.oid = p.relnamespace
      WHERE n.nspname = 'bauta' AND p.relname = $1 ORDER BY c.relname`,
    [table],
  );
  const re = new RegExp(`^${table}_p(\\d{4})(\\d{2})(\\d{2})$`);
  return rows.flatMap((r) => {
    const m = re.exec(r.name);
    return m ? [{ name: r.name, day: `${m[1]}-${m[2]}-${m[3]}` }] : [];
  });
}

/**
 * Drop the day partitions wholly older than `keepDays`, and delete old rows from the default
 * partition. Returns the partitions dropped.
 */
export async function dropOldPartitions(
  db: Database,
  table: DayTable,
  keepDays: number,
  now = new Date(),
): Promise<string[]> {
  const cutoff = day(new Date(now.getTime() - keepDays * 86_400_000));
  const dropped: string[] = [];
  for (const p of await dayPartitions(db, table)) {
    // A day partition covers [day, day+1): it is wholly older when day+1 <= cutoff.
    if (p.day < cutoff) {
      await db.query(`DROP TABLE IF EXISTS bauta.${p.name}`);
      dropped.push(p.name);
    }
  }
  await db.query(`DELETE FROM bauta.${table}_default WHERE at < $1::date`, [cutoff]);
  return dropped;
}
