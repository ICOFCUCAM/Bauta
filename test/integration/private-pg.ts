/**
 * A throwaway PostgreSQL cluster for tests that need server settings the shared test server
 * does not have (shared_preload_libraries, a small max_connections). Needs PostgreSQL's server programs.
 */
import { execFileSync } from 'node:child_process';
import { chmod, chown, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';
import { pgServerBin } from './pg-server-bin.js';

const BIN = pgServerBin();
/** Why private-cluster tests are skipped here, or false when they can run. */
export const noPrivateCluster: string | false = !BIN && 'no PostgreSQL server programs (initdb, pg_ctl) installed';

export interface PrivateCluster {
  url: string;
  port: number;
  /** A fresh database on the cluster and a BautaBase server on it. */
  server(dbName: string, overrides?: Record<string, string>): Promise<Server>;
  stop(): Promise<void>;
}

export async function privateCluster(port: number, settings: Record<string, string>): Promise<PrivateCluster> {
  const root = userInfo().uid === 0;
  const as = (cmd: string, args: string[]) =>
    execFileSync(root ? 'runuser' : cmd, root ? ['-u', 'postgres', '--', cmd, ...args] : args, {
      stdio: 'pipe',
    }).toString();
  const work = await mkdtemp(path.join(tmpdir(), 'bauta-privpg-'));
  await chmod(work, 0o755);
  if (root) await chown(work, Number(execFileSync('id', ['-u', 'postgres']).toString()), 0);
  const data = path.join(work, 'pg');
  as(path.join(BIN, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust']);
  const opts = [`-p ${port}`, '-k /tmp', ...Object.entries(settings).map(([k, v]) => `-c ${k}=${v}`)].join(' ');
  as(path.join(BIN, 'pg_ctl'), ['-D', data, '-o', opts, '-l', `${data}.log`, '-w', 'start']);
  const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
  const servers: Server[] = [];
  return {
    url,
    port,
    async server(dbName, overrides = {}) {
      const admin = new pg.Client({ connectionString: url });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${dbName}`);
      await admin.end();
      Object.assign(process.env, {
        DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/${dbName}`,
        BAUTA_JWT_SECRET: 'test-secret-Kq8#vN2$pL5@wR9!zX3&mT6^bY1*cF4-hJ7',
        STORAGE_DIR: `/tmp/bauta-test-storage-${dbName}`,
        SENTINEL_AUDIT_INTERVAL: '3600',
        MAIL_TRANSPORT: 'memory',
        BACKUP_DIR: `/tmp/bauta-test-backups-${dbName}`,
        BACKUP_SCHEDULE: 'off',
        ...overrides,
      });
      const s = await createServer(loadConfig(), { logger: false });
      servers.push(s);
      return s;
    },
    async stop() {
      for (const s of servers) await s.close().catch(() => {});
      try {
        as(path.join(BIN, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop']);
      } catch {
        /* not running */
      }
      await rm(work, { recursive: true, force: true });
    },
  };
}
