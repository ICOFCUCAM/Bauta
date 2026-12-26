import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bold, CliError, dim, green, type Io } from './out.js';
import { newSecret } from './project.js';
import { limits, pinnable } from './deploy.js';

/**
 * `bauta deploy add-standby`: a streaming standby of the deployment's database that BautaBase can
 * fail over to (docs/database.md#failover). It runs the same postgres image as the primary, so
 * nothing new is installed. On the same server it protects against the database container or its
 * volume failing; with --primary-ip and --standby-ip it goes on a second server, over a private
 * network, and also survives losing the first server.
 */

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const SLOT = 'bauta_standby';

/** Run once in the primary's container: the replication role, slot, rewind support and grants. */
export const PREPARE_PRIMARY = `#!/bin/sh
# Prepares the primary for a standby. Run once:  docker compose exec -T db sh /standby/prepare-primary.sh
# Safe to run again. Afterwards restart the database once (wal_log_hints): docker compose restart db
set -eu
: "\${REPLICATION_PASSWORD:?REPLICATION_PASSWORD is not set (see .env)}"
psql -v ON_ERROR_STOP=1 --username postgres --dbname postgres <<SQL
DO \\$\\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'replicator') THEN CREATE ROLE replicator LOGIN REPLICATION; END IF;
END \\$\\$;
ALTER ROLE replicator PASSWORD '$REPLICATION_PASSWORD';
SELECT pg_create_physical_replication_slot('${SLOT}')
  WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = '${SLOT}');
-- Lets a failed primary rejoin as a standby without a full copy (pg_rewind).
ALTER SYSTEM SET wal_log_hints = on;
-- A standby that is gone for good can't fill the disk with WAL kept for it.
ALTER SYSTEM SET max_slot_wal_keep_size = '10GB';
-- BautaBase sees whether the standby still hears the primary, and can promote it.
GRANT pg_read_all_stats TO bauta;
GRANT EXECUTE ON FUNCTION pg_promote(boolean, integer) TO bauta;
SELECT pg_reload_conf();
SQL
grep -q '^host replication replicator ' "$PGDATA/pg_hba.conf" ||
  echo 'host replication replicator all scram-sha-256' >> "$PGDATA/pg_hba.conf"
psql --username postgres --dbname postgres -qc 'SELECT pg_reload_conf()' >/dev/null
echo 'Primary ready for a standby. Restart it once: docker compose restart db'
`;

/** The standby's entrypoint: copy the primary on first start, then follow it. */
export const START_STANDBY = `#!/bin/sh
# db-standby's start: on first start it copies the primary, then follows it (streaming replication).
set -eu
# The postgres image runs commands as postgres with gosu (Debian, current Alpine) or su-exec (older Alpine).
if command -v gosu >/dev/null 2>&1; then AS_PG=gosu; else AS_PG=su-exec; fi
export PGDATA=/var/lib/postgresql/data
: "\${PRIMARY_HOST:?}" "\${REPLICATION_PASSWORD:?}"
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  mkdir -p "$PGDATA"
  chown postgres:postgres "$PGDATA"
  chmod 700 "$PGDATA"
  until PGPASSWORD="$REPLICATION_PASSWORD" "$AS_PG" postgres pg_basebackup -h "$PRIMARY_HOST" -p "\${PRIMARY_PORT:-5432}" \\
      -U replicator -D "$PGDATA" -R -X stream -S ${SLOT} -c fast; do
    echo "db-standby: can't copy $PRIMARY_HOST yet (has standby/prepare-primary.sh run there?); retrying in 10s"
    find "$PGDATA" -mindepth 1 -delete
    sleep 10
  done
  echo "db-standby: copied $PRIMARY_HOST; following it"
fi
exec docker-entrypoint.sh postgres
`;

/** After a failover: the old primary becomes a standby of the new one. */
export const REJOIN = `#!/bin/sh
# Makes a former primary a standby of the new primary, after a failover (docs/database.md#failover).
#   docker compose stop db
#   docker compose run --rm --no-deps -e PRIMARY_HOST=db-standby --entrypoint sh db /standby/rejoin.sh
#   docker compose up -d db
# Its data is rewound to where the new primary took over (pg_rewind): writes it made after that,
# which the new primary never received, are discarded. Add -e FORCE_COPY=1 to copy the new
# primary from scratch instead if pg_rewind can't.
set -eu
# The postgres image runs commands as postgres with gosu (Debian, current Alpine) or su-exec (older Alpine).
if command -v gosu >/dev/null 2>&1; then AS_PG=gosu; else AS_PG=su-exec; fi
export PGDATA=/var/lib/postgresql/data
: "\${PRIMARY_HOST:?set PRIMARY_HOST to the new primary}" "\${POSTGRES_PASSWORD:?}" "\${REPLICATION_PASSWORD:?}"
PORT="\${PRIMARY_PORT:-5432}"
export PGPASSWORD="$POSTGRES_PASSWORD"
psql -h "$PRIMARY_HOST" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -qc \\
  "SELECT pg_create_physical_replication_slot('${SLOT}') WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = '${SLOT}')"
if [ "\${FORCE_COPY:-}" = 1 ]; then
  find "$PGDATA" -mindepth 1 -delete
  PGPASSWORD="$REPLICATION_PASSWORD" "$AS_PG" postgres pg_basebackup -h "$PRIMARY_HOST" -p "$PORT" -U replicator \\
    -D "$PGDATA" -R -X stream -S ${SLOT} -c fast
else
  if ! "$AS_PG" postgres pg_rewind -D "$PGDATA" -P \\
      --source-server="host=$PRIMARY_HOST port=$PORT user=postgres password=$POSTGRES_PASSWORD dbname=postgres"; then
    echo "pg_rewind failed: run again with -e FORCE_COPY=1 to copy the new primary instead (replaces this server's data)"
    exit 1
  fi
  "$AS_PG" postgres sh -c "cat >> '$PGDATA/postgresql.auto.conf'" <<CONF
primary_conninfo = 'host=$PRIMARY_HOST port=$PORT user=replicator password=$REPLICATION_PASSWORD'
primary_slot_name = '${SLOT}'
CONF
  "$AS_PG" postgres touch "$PGDATA/standby.signal"
fi
echo "Done: start it with docker compose up -d (it follows $PRIMARY_HOST)"
`;

const standbyService = (o: { primaryHost: string; ports?: string; ownStack?: boolean }) => `  db-standby:
    # A streaming copy of the database, ready to take over (docs/database.md#failover).
    image: ${pinnable('POSTGRES')}
${limits('STANDBY', '2g', '2', 1024)}    restart: unless-stopped
    entrypoint: ['/bin/sh', '/standby/start.sh']
    environment:
      PRIMARY_HOST: ${o.primaryHost}
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?}
      REPLICATION_PASSWORD: \${REPLICATION_PASSWORD:?}
    volumes:
      - db-standby-data:/var/lib/postgresql/data
      - ./standby:/standby:ro
${o.ownStack ? '' : '    depends_on:\n      db:\n        condition: service_healthy\n'}    healthcheck:
      test: ['CMD', 'pg_isready', '-U', 'postgres']
      interval: 5s
      retries: 20
    shm_size: 256mb
${o.ports ? `    ports:\n      - '${o.ports}'\n` : ''}`;

export interface AddStandbyOptions {
  dir: string;
  /** This server's private IP: the database is published there for a standby on another server. */
  primaryIp?: string;
  /** The other server's private IP, where the standby will listen. */
  standbyIp?: string;
  /** On a folder that already has a standby: rewrite only the scripts in standby/ with this version's. */
  refreshScripts?: boolean;
}

export async function addStandby(io: Io, o: AddStandbyOptions) {
  const dir = path.resolve(o.dir);
  const composePath = path.join(dir, 'docker-compose.yml');
  const envPath = path.join(dir, '.env');
  const appPath = path.join(dir, 'bauta.env');
  for (const f of [composePath, envPath, appPath])
    if (!existsSync(f))
      throw new CliError(
        `${f} is missing: add-standby works on a bauta deploy init (or add-project) folder`,
        'Use --dir deploy or --dir deploy/projects/<name>',
      );
  if (o.refreshScripts) return refreshStandbyScripts(io, dir);
  const remote = Boolean(o.primaryIp || o.standbyIp);
  if (remote && !(o.primaryIp && o.standbyIp && IPV4.test(o.primaryIp) && IPV4.test(o.standbyIp)))
    throw new CliError(
      'A standby on another server needs both --primary-ip and --standby-ip: the two servers’ private IPv4 addresses',
    );
  if (remote && o.primaryIp === o.standbyIp) throw new CliError('--primary-ip and --standby-ip must differ');
  let compose = await readFile(composePath, 'utf8');
  if (/\n {2}db-standby:\n/.test(compose) || existsSync(path.join(dir, 'standby-server')))
    throw new CliError('This deployment already has a standby (db-standby)');
  const edits: [string, string, string][] = [
    [
      'the database mounts standby/',
      '      - ./initdb:/docker-entrypoint-initdb.d:ro\n',
      '      - ./initdb:/docker-entrypoint-initdb.d:ro\n      - ./standby:/standby:ro\n',
    ],
    [
      'the database gets the replication password',
      '      BAUTA_DB_PASSWORD: ${BAUTA_DB_PASSWORD:?}\n',
      '      BAUTA_DB_PASSWORD: ${BAUTA_DB_PASSWORD:?}\n      REPLICATION_PASSWORD: ${REPLICATION_PASSWORD:?}\n',
    ],
  ];
  if (remote)
    edits.push([
      'the database listens on the private network',
      '    shm_size: 256mb\n',
      `    shm_size: 256mb\n    # Only on the private network, for the standby on ${o.standbyIp}: never a public address.\n    ports:\n      - '${o.primaryIp}:5432:5432'\n`,
    ]);
  for (const [what, from, to] of edits) {
    if (compose.split(from).length !== 2)
      throw new CliError(
        `docker-compose.yml was changed by hand (${what}), so it can't be updated safely.`,
        'See docs/database.md#failover for the changes to make by hand.',
      );
    compose = compose.replace(from, to);
  }
  if (!remote) {
    const at = compose.indexOf('\n  bauta:\n');
    const vols = compose.lastIndexOf('\nvolumes:\n');
    if (at < 0 || vols < 0) throw new CliError("docker-compose.yml was changed by hand: can't find the bauta service");
    compose = `${compose.slice(0, at + 1)}${standbyService({ primaryHost: 'db' })}\n${compose.slice(at + 1)}`;
    compose = compose.replace(/\nvolumes:\n/, '\nvolumes:\n  db-standby-data:\n');
  }
  const password = newSecret(24);
  await mkdir(path.join(dir, 'standby'), { recursive: true });
  const script = async (d: string, name: string, text: string) => {
    await writeFile(path.join(d, name), text, { mode: 0o755 });
    await chmod(path.join(d, name), 0o755);
  };
  await script(path.join(dir, 'standby'), 'prepare-primary.sh', PREPARE_PRIMARY);
  await script(path.join(dir, 'standby'), 'start.sh', START_STANDBY);
  await script(path.join(dir, 'standby'), 'rejoin.sh', REJOIN);
  await writeFile(composePath, compose);
  const env = await readFile(envPath, 'utf8');
  await writeFile(
    envPath,
    `${env.trimEnd()}\n# The standby's replication login (bauta deploy add-standby).\nREPLICATION_PASSWORD=${password}\n`,
    { mode: 0o600 },
  );
  const standbyHost = remote ? `${o.standbyIp}:5432` : 'db-standby:5432';
  const app = await readFile(appPath, 'utf8');
  await writeFile(
    appPath,
    `${app.trimEnd()}\n# Database failover (docs/database.md#failover). Set DATABASE_FAILOVER_AUTO=true to fail over\n# on its own when the primary and the standby have both lost it for DATABASE_FAILOVER_AFTER seconds.\nDATABASE_FAILOVER_HOSTS=${standbyHost}\nDATABASE_FAILOVER_AUTO=false\n`,
    { mode: 0o600 },
  );
  const written = [
    'docker-compose.yml (db-standby, database mounts standby/)',
    'standby/ (prepare-primary.sh, start.sh, rejoin.sh)',
  ];
  if (remote) {
    const other = path.join(dir, 'standby-server');
    await mkdir(path.join(other, 'standby'), { recursive: true });
    await writeFile(
      path.join(other, 'docker-compose.yml'),
      `# The standby on the second server (${o.standbyIp}), generated by \`bauta deploy add-standby\`.
# Copy this folder there, then: docker compose up -d
name: bauta-standby

services:
${standbyService({ primaryHost: o.primaryIp!, ports: `${o.standbyIp}:5432:5432`, ownStack: true })}
volumes:
  db-standby-data:
`,
    );
    const ownEnv = /^POSTGRES_PASSWORD=(.*)$/m.exec(env)?.[1] ?? '';
    await writeFile(
      path.join(other, '.env'),
      `# Same passwords as the primary's .env. Never commit this file.\nPOSTGRES_PASSWORD=${ownEnv}\nREPLICATION_PASSWORD=${password}\n`,
      { mode: 0o600 },
    );
    await chmod(path.join(other, '.env'), 0o600);
    for (const [n, t] of [
      ['start.sh', START_STANDBY],
      ['rejoin.sh', REJOIN],
      ['prepare-primary.sh', PREPARE_PRIMARY],
    ] as const)
      await script(path.join(other, 'standby'), n, t);
    written.push(`standby-server/ (copy it to ${o.standbyIp})`);
  }
  await chmod(envPath, 0o600);
  await chmod(appPath, 0o600);

  io.out(green(bold(`Added a database standby to ${dir}`)));
  for (const f of written) io.out(dim(`  + ${f}`));
  io.out(dim('  + .env (REPLICATION_PASSWORD), bauta.env (DATABASE_FAILOVER_HOSTS)'));
  io.out('');
  io.out('Next, on the server:');
  io.out(`  1. ${bold('docker compose up -d db')}  (the database mounts standby/)`);
  io.out(
    `  2. ${bold('docker compose exec -T db sh /standby/prepare-primary.sh')}, then ${bold('docker compose restart db')}`,
  );
  if (remote) {
    io.out(`  3. Copy standby-server/ to ${o.standbyIp}; there: ${bold('docker compose up -d')}`);
    io.out(`     Keep 5432 closed to the internet: the database only listens on ${o.primaryIp} and ${o.standbyIp}.`);
  } else io.out(`  3. ${bold('docker compose up -d db-standby')}  (copies the database, then follows it)`);
  io.out(`  4. ${bold('docker compose up -d bauta')}, then check Studio → Database → Failover.`);
}

/**
 * The scripts are written once, by add-standby; a later fix to them (such as gosu on Debian-based
 * PostgreSQL images) reaches an existing deployment only through this. Nothing but the scripts changes:
 * no password, compose file or setting.
 */
async function refreshStandbyScripts(io: Io, dir: string) {
  const folders = [path.join(dir, 'standby'), path.join(dir, 'standby-server', 'standby')].filter((d) =>
    existsSync(path.join(d, 'start.sh')),
  );
  if (!folders.length)
    throw new CliError(
      'This deployment has no standby scripts to refresh',
      'Run bauta deploy add-standby (without --refresh-scripts) to add a standby',
    );
  const scripts = [
    ['prepare-primary.sh', PREPARE_PRIMARY],
    ['start.sh', START_STANDBY],
    ['rejoin.sh', REJOIN],
  ] as const;
  for (const d of folders)
    for (const [name, text] of scripts) {
      const file = path.join(d, name);
      // Read, don't check first: a missing file is simply "updated" (no gap between check and use).
      const before = await readFile(file, 'utf8').catch(() => null);
      await writeFile(file, text, { mode: 0o755 });
      await chmod(file, 0o755);
      const changed = before !== text;
      io.out(`${changed ? 'updated  ' : 'unchanged'} ${path.relative(dir, file)}`);
    }
  if (folders.some((d) => d.includes('standby-server')))
    io.out('Copy standby-server/standby/ to the standby server again.');
  io.out('The standby uses the new start.sh the next time its container starts: docker compose restart db-standby');
}
