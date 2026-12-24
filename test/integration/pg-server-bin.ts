import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * A directory with PostgreSQL's server programs (initdb, pg_ctl) as well as pg_basebackup, for tests
 * that run clusters of their own. PG_BIN_DIR comes first, but in CI it points at the client-only
 * PostgreSQL 17 tools used for backups, so the newest installed server under /usr/lib/postgresql is
 * used instead. Empty when there is none.
 */
export function pgServerBin(): string {
  const full = (dir: string) => ['initdb', 'pg_ctl', 'pg_basebackup'].every((p) => existsSync(path.join(dir, p)));
  const fromEnv = process.env.PG_BIN_DIR ?? '';
  if (fromEnv && full(fromEnv)) return fromEnv;
  const root = '/usr/lib/postgresql';
  if (!existsSync(root)) return '';
  const majors = readdirSync(root)
    .filter((v) => /^\d+$/.test(v))
    .sort((a, b) => Number(b) - Number(a));
  for (const v of majors) if (full(path.join(root, v, 'bin'))) return path.join(root, v, 'bin');
  return '';
}
