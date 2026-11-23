import pg from 'pg';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';

export async function freshServer(dbName: string, overrides: Record<string, string> = {}): Promise<Server> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  Object.assign(process.env, {
    DATABASE_URL: url.toString(),
    STOPALAVA_JWT_SECRET: 'test-secret-Kq8#vN2$pL5@wR9!zX3&mT6^bY1*cF4-hJ7',
    STORAGE_DIR: `/tmp/stopalava-test-storage-${dbName}`,
    SENTINEL_AUDIT_INTERVAL: '3600',
    MAIL_TRANSPORT: 'memory',
    BACKUP_DIR: `/tmp/stopalava-test-backups-${dbName}`,
    BACKUP_SCHEDULE: 'off',
    ...overrides,
  });
  return createServer(loadConfig(), { logger: false });
}

let ipCounter = 10;
/** Each test can act from its own IP so Sentinel blocks don't leak between tests. */
export function newIp() {
  ipCounter++;
  return `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}
