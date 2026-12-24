import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Jwt } from '../auth/jwt.js';
import { VERSION } from '../version.js';
import {
  deployFunctions,
  functionLogs,
  invokeFunction,
  listFunctions,
  listSecrets,
  newFunction,
  setSecrets,
  unsetSecrets,
  promoteFunction,
  testFunction,
} from './functions.js';
import { dbReset, dbSeed, dbUrl, init, start, status, stopStack } from './local.js';
import {
  diffMigrations,
  generateMigration,
  listMigrationStatus,
  migrateDown,
  migrateUp,
  newMigration,
  pullMigration,
  schemaDiff,
  schemaExport,
} from './migrations.js';
import { authStatus, importSupabaseUsers, usersCommand } from './users.js';
import { auditCommand } from './audit.js';
import { branchCommand } from './branches.js';
import { compatCommand } from './compat.js';
import { ciInit, templatesList } from './ci.js';
import { bold, CliError, consoleIo, dim, green, red, yellow, type Io } from './out.js';
import { CONFIG_FILE, configCommand } from './config.js';
import { findProject, localDatabaseUrl, readLink, readToken, saveToken, writeLink } from './project.js';
import { migrateCommand } from './migrate.js';
import { login } from './login.js';
import { apiRequest, resolveTarget } from './target.js';
import { copy, createBucket, deleteBucket, listBuckets, listFiles, remove as removeFiles } from './storage.js';

const HELP = `${bold('bauta')} ${VERSION}: develop and manage Bauta projects

${bold('Local development')}
  init [dir] [--name n]          Create bauta/ (config, migrations, functions, seed, .env)
  start [--verbose]              Start the local stack: PostgreSQL (Docker or DATABASE_URL), API, Studio,
                                 and deploy functions as you edit them
  stop [--delete-data]           Stop the local database (and delete it)
  status                         What is running
  db reset [--force]             Recreate the local database, apply migrations, load seed.sql
  db seed                        Run bauta/seed.sql
  db url                         Print the local database URL

${bold('Migrations')}  (local stack, or the linked project with --remote)
  migration new <description>    Create bauta/migrations/NNNN_description.sql
  migration list                 Applied, pending and changed migrations
  migration up [--dry-run]       Apply pending migrations (--dry-run: check, then roll back)
               [--allow-danger]  ...including ones that drop data (refused otherwise)
  migration down --yes           Roll back the last migration with its NNNN_name.down.sql
  migration validate             Same as up --dry-run
  migration diff                 Drift: differences between the database and your migrations
  migration drift                The same, as changes with their risk (what migration pull writes)
  migration pull <description>   Write changes made in Studio or SQL as a migration (+ down)
  migration generate <desc>      Write a migration from bauta/schema/*.sql (declarative)

${bold('Branches')}  (isolated copies of the database)
  branch list                    Branches, their size and expiry
  branch create <name> [--with-data] [--hours n]   Copy the schema (and app data) into a branch
  branch diff <name>             What changed on the branch and on main, and conflicts
  branch merge <name> [description] [--allow-danger]   Apply the branch's changes (schema as a migration, functions, secrets, settings) to main
  branch deploy <name> <function> <file>   Deploy an Edge Function to the branch only
  branch secret <name> KEY=value | KEY --unset   Set or remove a function secret on the branch
  branch delete <name> --yes

${bold('Templates and CI')}
  init --template <app> --framework <fw>   Start from a template (bauta templates lists them)
  templates                      Project templates and framework starters
  ci github|gitlab [--preview-branches]   A pipeline: check migrations on PRs, deploy on merge

${bold('Moving from Supabase')}
  compat [dir] [--json]          Which Supabase features a project uses, and how each works here
  migrate inspect                What a Supabase project holds (--source postgres://… or SUPABASE_DB_URL)
  migrate plan                   The ordered steps and blockers, written to --dir (supabase-migration)
  migrate auth [--sessions]      Users, passwords, identities and MFA (auth import-supabase)
  migrate database [--dry-run] [--allow-gaps]   App schemas, data, functions, RLS policies, grants
  migrate storage [--s3-endpoint u --s3-access-key-id k]   Buckets, storage policies, files (resumes)
  migrate validate               Compare rows, policies, functions, grants, files; non-zero on a difference
  migrate cutover                The final delta and the URLs and keys to switch (changes nothing)
                                 (--target-db: the Bauta database; default the local stack's)

${bold('Users and auth')}
  users list [search] [--json]   Users, with their status and last sign-in
  users create <email> [--password p] [--confirm]   Create a user
  users invite <email>           Send an invitation e-mail
  users link <email> [--type magiclink|recovery]    A one-time sign-in link
  users ban <user> [--hours n] / users unban <user>  (<user>: e-mail or id)
  users delete <user> --yes      Delete a user and their sessions
  auth status                    How sign-in is configured
  auth import-supabase [postgres://…] [--sessions] [--dry-run]   Copy a Supabase project's users,
                                 passwords, login links and MFA (the URL may be in SUPABASE_DB_URL)

${bold('Schema')}
  schema diff [--declared]       Changes from your migrations to the database (or to bauta/schema)
  schema export [--format f] [--out file]  Documentation: markdown, mermaid, dbml or json

${bold('Edge Functions')}
  functions new <name>           Create bauta/functions/<name>
  functions list                 Local and deployed functions
  functions deploy [names...]    Deploy (all by default); settings come from function.json,
                                 dependencies are pinned by deno.lock, tests come from tests.json
                                 [--as-preview] deploy as previews beside production instead
  functions test <name> [--preview id]   Run the function's tests (tests.json or saved)
  functions promote <name> <preview-id> [--skip-tests]   Deploy a preview after its tests pass
  functions invoke <name> [--data json] [--method M] [--path /x] [--header "k: v"] [--jwt token]
  functions logs <name> [--limit n]
  secrets list | set NAME=value... [--env-file f] | unset NAME...

${bold('Storage')}  (paths in storage: ss:///bucket/path)
  storage buckets                List buckets
  storage bucket create <name> [--public] | delete <name>
  storage ls ss:///bucket[/folder] [-r]
  storage cp <from> <to> [-r] [--upsert]   Upload or download (large files resume)
  storage rm ss:///bucket/path...

${bold('Remote project')}
  login --url <url> [--name n]   Sign in through Studio: approve a code, get a scoped token
  link --url <url> [--token stp_pat_…]   Link this repository to a project (token: Studio → Access)
  unlink
  whoami                         The credential in use and its permissions
  audit verify [--anchor id:hash] [--archives] [--json]   Check the audit log's hash chain (and a kept anchor)
  audit verify --export <file> [--public-key k] [--anchor id:hash]   Check an export or archive offline
  opalava connect <url> <enrollment-token> [--name n]   Connect to OPALAVA (shows both fingerprints)
  opalava status [--json]        The OPALAVA connection: keys, last batch and poll, spool, decisions
  opalava confirm [<keyId> <fingerprint>]   Confirm an OPALAVA key after comparing its fingerprint
  opalava rotate-key             Replace Bauta's signing key for OPALAVA
  opalava disconnect --yes       Disconnect and lift every restriction OPALAVA caused

${bold('Operations')}
  doctor [--remote] [--env-file f]  Diagnose an installation: database, migrations, security, disks, tools
                                 (--env-file: check settings offline, e.g. before the first start)
  gates [--remote] [--json] [--accept id,…] [--strict]
                                 Deployment security gates: is this installation production-ready?
                                 (exit 1 when a gate fails; --strict: when any gate is not pass)
  evidence export [--remote] [--from d] [--to d] [--out f]   A signed compliance evidence pack for a period
                                 (default: the last 90 days; owners and admins)
  evidence verify <pack> [--fingerprint hex]   Check a pack offline: signature, key and every file
  deploy init --domain d [--email e] [--pitr] [--clamav] [--yes]   A secure production deployment (Docker + HTTPS)
  deploy add-project <name> --domain d [--site-url u] [--memory 1g] [--db-memory 1g] [--pitr] [--unlisted] [--dir deploy]
                                 Another project on the same server: its own database and Bauta, one Caddy
  deploy projects [--dir deploy] The projects on this server (and refresh the list Studio shows)
  deploy remove-project <name> --yes [--confirm-name <name>] [--no-backup] [--last] [--dir deploy]
                                 Delete one project: final backup to removed/, then its containers,
                                 volumes, files and Caddy site (refused without --yes and the name)
  deploy add-standby [--dir deploy] [--primary-ip a --standby-ip b]
                                 A standby database Bauta can fail over to (same server, or a second one)
  deploy add-app-server --app-ip a [--primary-ip b] [--port 8000] [--dir deploy]
                                 Another server running Bauta on the same database; Caddy balances over both
  upgrade --to X.Y.Z [--dir deploy]   Verify the signed release and the licence, backup, rehearsal on a copy,
                                      switch, automatic rollback [--manifest file|url] [--allow-downgrade]
                                      [--allow-unsigned: development deployments only]
  upgrade --rollback [--restore-data] Undo the last upgrade (and restore its safety backup)

${bold('Other')}
  types [--out file]             TypeScript types for your database
  keys                           The local anon and service keys

${bold('Project as code')}
  config plan [--remote] [-f file] [--check]   Compare bauta.config.json with the project (settings, buckets,
                                 cron jobs, webhooks); --check exits 1 if anything would change
  config apply [--remote] [-f file] --yes     Make the changes the plan lists
  config export [--remote] [-o file]          Write the project as a starting bauta.config.json
  version

Add ${bold('--remote')} to act on the linked project instead of the local stack.
In CI, BAUTA_URL and BAUTA_TOKEN replace \`link\`.`;

/** Run the CLI; returns the exit code. */
export async function main(argv: string[], io: Io = consoleIo): Promise<number> {
  // `bauta --version` / `-v`, as with most tools. (After a command, --version keeps its own
  // meaning: deploy init --version <tag>.)
  if (argv[0] === '--version' || argv[0] === '-v') {
    io.out(VERSION);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        remote: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        force: { type: 'boolean' },
        name: { type: 'string' },
        verbose: { type: 'boolean' },
        'delete-data': { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        sessions: { type: 'boolean' },
        'allow-danger': { type: 'boolean' },
        unset: { type: 'boolean' },
        'with-data': { type: 'boolean' },
        template: { type: 'string' },
        framework: { type: 'string' },
        'preview-branches': { type: 'boolean' },
        password: { type: 'string' },
        confirm: { type: 'boolean' },
        hours: { type: 'string' },
        json: { type: 'boolean' },
        type: { type: 'string' },
        declared: { type: 'boolean' },
        format: { type: 'string' },
        data: { type: 'string', short: 'd' },
        method: { type: 'string', short: 'X' },
        path: { type: 'string' },
        header: { type: 'string', short: 'H', multiple: true },
        jwt: { type: 'string' },
        limit: { type: 'string' },
        'env-file': { type: 'string' },
        url: { type: 'string' },
        token: { type: 'string' },
        out: { type: 'string', short: 'o' },
        'no-watch': { type: 'boolean' },
        domain: { type: 'string' },
        email: { type: 'string' },
        'site-url': { type: 'string' },
        pitr: { type: 'boolean' },
        clamav: { type: 'boolean' },
        memory: { type: 'string' },
        'primary-ip': { type: 'string' },
        'app-ip': { type: 'string' },
        port: { type: 'string' },
        'standby-ip': { type: 'string' },
        'db-memory': { type: 'string' },
        version: { type: 'string' },
        yes: { type: 'boolean', short: 'y' },
        file: { type: 'string', short: 'f' },
        check: { type: 'boolean' },
        to: { type: 'string' },
        dir: { type: 'string' },
        rollback: { type: 'boolean' },
        'allow-unsigned': { type: 'boolean' },
        'allow-downgrade': { type: 'boolean' },
        manifest: { type: 'string' },
        'restore-data': { type: 'boolean' },
        recursive: { type: 'boolean', short: 'r' },
        upsert: { type: 'boolean' },
        public: { type: 'boolean' },
        preview: { type: 'string' },
        'as-preview': { type: 'boolean' },
        'skip-tests': { type: 'boolean' },
        anchor: { type: 'string' },
        export: { type: 'string' },
        'public-key': { type: 'string' },
        archives: { type: 'boolean' },
        source: { type: 'string' },
        'target-db': { type: 'string' },
        'allow-gaps': { type: 'boolean' },
        's3-endpoint': { type: 'string' },
        's3-region': { type: 'string' },
        's3-access-key-id': { type: 'string' },
        'replace-storage-policies': { type: 'boolean' },
        'keep-target-policies': { type: 'boolean' },
        accept: { type: 'string', multiple: true },
        strict: { type: 'boolean' },
        from: { type: 'string' },
        fingerprint: { type: 'string' },
        'confirm-name': { type: 'string' },
        'no-backup': { type: 'boolean' },
        last: { type: 'boolean' },
        unlisted: { type: 'boolean' },
      },
    });
  } catch (e) {
    io.err(red((e as Error).message));
    return 2;
  }
  const { values: o, positionals: args } = parsed;
  const [cmd, sub, ...rest] = args;
  if (!cmd || o.help || cmd === 'help') {
    io.out(HELP);
    return 0;
  }
  const remote = Boolean(o.remote);
  const project = () => findProject();
  const target = async () => resolveTarget(await project(), remote);
  try {
    switch (cmd) {
      case 'version':
        io.out(VERSION);
        break;
      case 'init':
        await init(io, { dir: sub ?? '.', name: o.name, force: o.force, template: o.template, framework: o.framework });
        break;
      case 'start':
        await start(io, { verbose: o.verbose, noWatch: o['no-watch'] });
        break;
      case 'stop':
        await stopStack(io, { deleteData: o['delete-data'] });
        break;
      case 'status':
        await status(io);
        break;
      case 'db':
        if (sub === 'reset') await dbReset(io, { force: o.force });
        else if (sub === 'seed') await dbSeed(io);
        else if (sub === 'url') await dbUrl(io);
        else throw usage('db reset | seed | url');
        break;
      case 'migration':
      case 'migrations': {
        if (sub === 'new') await newMigration(io, await project(), rest.join(' '));
        else if (sub === 'list') {
          const r = await listMigrationStatus(io, await target(), await project());
          if (r && r.problems) return 1;
        } else if (sub === 'up')
          await migrateUp(io, await target(), await project(), {
            dryRun: o['dry-run'],
            allowDanger: o['allow-danger'],
          });
        else if (sub === 'down') await migrateDown(io, await target(), { yes: o.yes });
        else if (sub === 'pull')
          await pullMigration(
            io,
            await target(),
            await project(),
            required(rest.join(' '), 'migration pull <description>'),
          );
        else if (sub === 'generate')
          await generateMigration(io, await project(), required(rest.join(' '), 'migration generate <description>'));
        else if (sub === 'validate') await migrateUp(io, await target(), await project(), { dryRun: true });
        else if (sub === 'diff') {
          const d = await diffMigrations(io, await target(), await project());
          if (d.extra.length || d.missing.length) return 1;
        } else if (sub === 'drift') {
          const d = await schemaDiff(io, await target(), await project());
          if (d.length) return 1;
        } else throw usage('migration new | list | up | down | validate | diff | drift | pull | generate');
        break;
      }
      case 'users':
      case 'user':
        await usersCommand(io, await target(), sub, rest, {
          password: o.password,
          confirm: o.confirm,
          hours: o.hours,
          yes: o.yes,
          json: o.json,
          limit: o.limit,
          type: o.type,
        });
        break;
      case 'branch':
      case 'branches':
        await branchCommand(io, await target(), project, sub, rest, {
          'with-data': o['with-data'],
          hours: o.hours,
          yes: o.yes,
          'allow-danger': o['allow-danger'],
          unset: o.unset,
        });
        break;
      case 'templates':
        templatesList(io);
        break;
      case 'ci':
        await ciInit(io, await project(), sub, { previewBranches: o['preview-branches'], force: o.force });
        break;
      case 'compat': {
        const r = await compatCommand(io, sub ?? '.', { json: o.json });
        if (r.findings.some((f) => f.rule.status === 'unsupported')) return 1;
        break;
      }
      case 'migrate':
        return await migrateCommand(
          io,
          {
            target,
            targetDb: async () => {
              const url = o['target-db'] ?? process.env.BAUTA_DATABASE_URL;
              if (url) return url;
              if (remote)
                throw new CliError(
                  'The Bauta database is needed: --target-db postgres://… or BAUTA_DATABASE_URL',
                  'Studio → Connect shows the connection string.',
                );
              return localDatabaseUrl(await project()).url;
            },
          },
          sub,
          {
            source: o.source,
            dir: o.dir,
            json: o.json,
            allowGaps: o['allow-gaps'],
            dryRun: o['dry-run'],
            sessions: o.sessions,
            s3Endpoint: o['s3-endpoint'],
            s3Region: o['s3-region'],
            s3AccessKeyId: o['s3-access-key-id'],
            replaceStoragePolicies: o['replace-storage-policies'],
            keepTargetPolicies: o['keep-target-policies'],
          },
        );
      case 'auth':
        if (sub === 'status' || sub === undefined) await authStatus(io, await target());
        else if (sub === 'import-supabase')
          await importSupabaseUsers(io, await target(), rest[0], {
            sessions: o.sessions,
            dryRun: o['dry-run'],
            json: o.json,
          });
        else throw usage('auth status | import-supabase');
        break;
      case 'schema': {
        if (sub === 'diff') {
          const d = await schemaDiff(io, await target(), await project(), { declared: !o.remote && o.declared });
          if (d.length) return 1;
        } else if (sub === 'export') await schemaExport(io, await target(), o.format ?? 'markdown', o.out);
        else throw usage('schema diff [--declared] | export [--format markdown|mermaid|dbml|json] [--out file]');
        break;
      }
      case 'functions':
      case 'function': {
        const p = await project();
        if (sub === 'new') await newFunction(io, p, required(rest[0], 'functions new <name>'));
        else if (sub === 'list') await listFunctions(io, await target(), p);
        else if (sub === 'deploy')
          await deployFunctions(io, await target(), p, rest, { preview: o['as-preview'] === true });
        else if (sub === 'test')
          await testFunction(io, await target(), p, required(rest[0], 'functions test <name>'), {
            preview: o.preview || undefined,
          });
        else if (sub === 'promote')
          await promoteFunction(
            io,
            await target(),
            required(rest[0], 'functions promote <name> <preview-id>'),
            required(rest[1], 'functions promote <name> <preview-id>'),
            o['skip-tests'] === true,
          );
        else if (sub === 'invoke')
          await invokeFunction(io, await target(), required(rest[0], 'functions invoke <name>'), {
            data: o.data,
            method: o.method,
            path: o.path,
            header: o.header,
            jwt: o.jwt,
          });
        else if (sub === 'logs')
          await functionLogs(io, await target(), required(rest[0], 'functions logs <name>'), Number(o.limit ?? 20));
        else throw usage('functions new | list | deploy | test | promote | invoke | logs');
        break;
      }
      case 'storage': {
        const t = await target();
        if (sub === 'buckets') await listBuckets(io, t);
        else if (sub === 'bucket' && rest[0] === 'create')
          await createBucket(io, t, required(rest[1], 'storage bucket create <name>'), o.public ?? false);
        else if (sub === 'bucket' && rest[0] === 'delete')
          await deleteBucket(io, t, required(rest[1], 'storage bucket delete <name>'));
        else if (sub === 'ls')
          await listFiles(io, t, required(rest[0], 'storage ls ss:///bucket'), o.recursive ?? false);
        else if (sub === 'cp')
          await copy(io, t, required(rest[0], 'storage cp <from> <to>'), required(rest[1], 'storage cp <from> <to>'), {
            recursive: o.recursive,
            upsert: o.upsert,
          });
        else if (sub === 'rm') {
          if (!rest.length) throw usage('storage rm ss:///bucket/path...');
          await removeFiles(io, t, rest);
        } else throw usage('storage buckets | bucket create|delete | ls | cp | rm');
        break;
      }
      case 'secrets':
        if (sub === 'list') await listSecrets(io, await target());
        else if (sub === 'set') await setSecrets(io, await target(), rest, o['env-file']);
        else if (sub === 'unset') await unsetSecrets(io, await target(), rest);
        else throw usage('secrets list | set NAME=value | unset NAME');
        break;
      case 'login':
        await login(io, required(o.url, 'login --url <url>'), { name: o.name });
        break;
      case 'link':
        await link(io, required(o.url, 'link --url <url> [--token stp_pat_…]'), o.token);
        break;
      case 'unlink': {
        const p = await project();
        const l = await readLink(p);
        if (l?.url) await saveToken(l.url, null);
        await writeLink(p, null);
        io.out(green('Unlinked.'));
        break;
      }
      case 'deploy': {
        if (sub === 'add-project') {
          const { addProject } = await import('./deploy-projects.js');
          await addProject(io, {
            dir: o.dir ?? 'deploy',
            name: required(rest[0], 'deploy add-project <name> --domain api.example.com'),
            domain: o.domain,
            email: o.email,
            siteUrl: o['site-url'],
            pitr: o.pitr,
            version: o.version,
            memory: o.memory,
            dbMemory: o['db-memory'],
            unlisted: o.unlisted,
          });
          break;
        }
        if (sub === 'remove-project') {
          const { removeProject } = await import('./deploy-projects.js');
          await removeProject(io, {
            dir: o.dir ?? 'deploy',
            name: required(
              rest[0],
              'deploy remove-project <name> --yes [--confirm-name <name>] [--no-backup] [--last]',
            ),
            yes: o.yes,
            confirm: o['confirm-name'],
            backup: !o['no-backup'],
            last: o.last,
          });
          break;
        }
        if (sub === 'add-standby') {
          const { addStandby } = await import('./deploy-standby.js');
          await addStandby(io, { dir: o.dir ?? 'deploy', primaryIp: o['primary-ip'], standbyIp: o['standby-ip'] });
          break;
        }
        if (sub === 'add-app-server') {
          const { addAppServer } = await import('./deploy-app-server.js');
          await addAppServer(io, {
            dir: o.dir ?? 'deploy',
            appIp: o['app-ip'],
            primaryIp: o['primary-ip'],
            port: o.port,
          });
          break;
        }
        if (sub === 'projects') {
          const { projectsCommand } = await import('./deploy-projects.js');
          await projectsCommand(io, o.dir ?? 'deploy');
          break;
        }
        if (sub !== 'init')
          throw usage(
            'deploy init --domain api.example.com [--email you@example.com] [--pitr] [--yes] | add-project <name> --domain d | remove-project <name> --yes | projects | add-standby | add-app-server --app-ip a',
          );
        const { deployInit } = await import('./deploy.js');
        await deployInit(io, {
          dir: rest[0] ?? 'deploy',
          domain: o.domain,
          email: o.email,
          siteUrl: o['site-url'],
          pitr: o.pitr,
          clamav: o.clamav,
          version: o.version,
          yes: o.yes,
        });
        break;
      }
      case 'upgrade': {
        const { existsSync } = await import('node:fs');
        const pathMod = await import('node:path');
        const { ComposeRuntime } = await import('../ops/compose-runtime.js');
        const { upgrade, rollback } = await import('../ops/upgrade.js');
        const dir = o.dir ?? (existsSync('docker-compose.yml') && existsSync('bauta.env') ? '.' : 'deploy');
        if (!existsSync(pathMod.join(dir, 'bauta.env')))
          throw new CliError(
            `No deployment in ${pathMod.resolve(dir)}.`,
            'Run this in the folder made by `bauta deploy init`, or pass --dir.',
          );
        const rt = new ComposeRuntime(pathMod.resolve(dir));
        const api = await rt.api(o.url);
        const stateFile = pathMod.join(dir, '.upgrade.json');
        if (o.rollback) {
          if (!existsSync(stateFile))
            throw new CliError('There is no upgrade to roll back (.upgrade.json is missing).');
          const st = await rollback(rt, api, stateFile, { restoreData: o['restore-data'], log: io.out });
          return st.status === 'failed' ? 1 : 0;
        }
        const { DEFAULT_RELEASES_URL, fetchRelease } = await import('../ops/release.js');
        const { IMAGE } = await import('./deploy.js');
        const to = required(o.to, 'upgrade --to X.Y.Z');
        const production = await rt.production();
        if (o['allow-unsigned'] && !production)
          io.err(yellow('--allow-unsigned: an unsigned development build is installed without verification.'));
        const st = await upgrade(rt, api, {
          to,
          force: o.force,
          stateFile,
          log: io.out,
          verify: {
            // --manifest: a release.json (and release.json.sig beside it) from a file or URL, for
            // servers that cannot reach the release downloads.
            fetch: (v) => fetchRelease(o.manifest ?? `${DEFAULT_RELEASES_URL}/v${v}/release.json`),
            image: IMAGE,
            releaseStateFile: pathMod.join(dir, '.release-state.json'),
            production,
            allowUnsigned: o['allow-unsigned'],
            allowDowngrade: o['allow-downgrade'],
          },
          licence: {
            required: production,
            source: rt.licenceSource(),
            cacheFile: pathMod.join(dir, '.licence-cache.json'),
          },
        });
        io.out('');
        const msg: Record<string, string> = {
          completed: green(`Upgraded to ${st.to}.`),
          aborted: yellow(`Upgrade aborted before anything changed: still running ${st.from}.`),
          rolled_back: yellow(`${st.to} did not start: rolled back to ${st.from}. Your data is untouched.`),
          restored: yellow(`Rolled back to ${st.from} and restored the safety backup ${st.backup}.`),
          failed: red(
            `The upgrade failed and could not be undone automatically. Safety backup: ${st.backup}. See .upgrade.json.`,
          ),
        };
        io.out(msg[st.status] ?? st.status);
        return st.status === 'completed' ? 0 : 1;
      }
      case 'doctor': {
        const { diagnoseEnv } = await import('../ops/diagnostics.js');
        const { printChecks } = await import('../ops/commands.js');
        let checks;
        if (o['env-file']) {
          // Offline: the settings a server would start with, checked before starting it.
          const { parseEnv } = await import('./project.js');
          const { readFile } = await import('node:fs/promises');
          checks = await diagnoseEnv(parseEnv(await readFile(o['env-file'], 'utf8')));
          io.out(dim(`Checking the settings in ${o['env-file']} from this machine.`));
        } else {
          const t = await target();
          const r = await t.request<{ checks: Awaited<ReturnType<typeof diagnoseEnv>>; version: string }>(
            'GET',
            '/admin/v1/diagnostics',
          );
          checks = r.checks;
          io.out(dim(`Bauta ${r.version} at ${t.url}`));
        }
        printChecks(checks, io.out);
        if (checks.some((c) => c.status === 'fail')) return 1;
        break;
      }
      case 'audit':
        return await auditCommand(io, o.export ? null : await target(), sub, {
          anchor: o.anchor,
          json: o.json,
          export: o.export,
          publicKey: o['public-key'],
          archives: o.archives,
        });
      case 'opalava': {
        const { opalavaCommand } = await import('./opalava.js');
        await opalavaCommand(io, await target(), sub, rest, { name: o.name, json: o.json, yes: o.yes });
        break;
      }
      case 'evidence': {
        const { evidenceCommand } = await import('./evidence.js');
        const { envTarget } = await import('./gates.js');
        const t = async () => (remote && envTarget()) || (await target());
        return await evidenceCommand(io, t, sub, rest, {
          from: o.from,
          to: o.to,
          out: o.out,
          fingerprint: o.fingerprint,
          json: o.json,
        });
      }
      case 'gates': {
        const { envTarget, gatesCommand } = await import('./gates.js');
        return await gatesCommand(io, (remote && envTarget()) || (await target()), {
          json: o.json,
          accept: o.accept,
          strict: o.strict,
        });
      }
      case 'whoami': {
        const t = await target();
        const me = await t.request<{ kind: string; label: string; permissions: string[] }>('GET', '/admin/v1/me');
        io.out(`${bold(me.label)} on ${t.url} ${dim(`(${t.kind})`)}`);
        io.out(dim(me.permissions.join(', ')));
        break;
      }
      case 'types': {
        const t = await target();
        const res = await fetch(`${t.url}/rest/v1/_types`, { headers: { apikey: t.key } });
        if (!res.ok) throw new CliError(`Generating types failed (${res.status})`);
        const text = await res.text();
        if (o.out) {
          await writeFile(o.out, text);
          io.err(green(`Wrote ${o.out}`));
        } else io.out(text);
        break;
      }
      case 'config': {
        const p = await project();
        const t = await resolveTarget(p, remote);
        return await configCommand(io, sub, t.request, {
          file: o.file ?? join(p.root, CONFIG_FILE),
          yes: o.yes,
          check: o.check,
          out: o.out,
          where: t.kind === 'remote' ? t.url : 'the local project',
        });
      }
      case 'keys': {
        const p = await project();
        const jwt = new Jwt(required(p.env.BAUTA_JWT_SECRET, 'a BAUTA_JWT_SECRET in bauta/.env'), 3600);
        io.out(`BAUTA_URL=http://localhost:${p.config.api.port}`);
        io.out(`BAUTA_ANON_KEY=${await jwt.anonKey}`);
        io.out(`BAUTA_SERVICE_ROLE_KEY=${await jwt.serviceKey}`);
        break;
      }
      default:
        io.err(red(`Unknown command: ${cmd}`));
        io.err(dim('Run `bauta help` for the list of commands.'));
        return 2;
    }
    return 0;
  } catch (e) {
    if (e instanceof CliError) {
      io.err(red(`Error: ${e.message}`));
      if (e.hint) io.err(dim(e.hint));
      return 1;
    }
    io.err(red(`Unexpected error: ${(e as Error).stack ?? e}`));
    return 1;
  }
}

function usage(text: string) {
  return new CliError(`Usage: bauta ${text}`);
}

function required<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === '') throw new CliError(`Missing argument: ${what}`);
  return v;
}

async function link(io: Io, url: string, tokenArg?: string) {
  const p = await findProject();
  const base = url.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new CliError('The URL must start with https:// (or http:// for local tests)');
  // A token saved by `bauta login` for this URL works too.
  const token = tokenArg ?? process.env.BAUTA_TOKEN ?? (await readTokenFromStdin()) ?? (await readToken(base));
  if (!token)
    throw new CliError(
      'An access token is needed.',
      'Run `bauta login --url <url>`, or create one in Studio → Access and pass --token, set BAUTA_TOKEN, or pipe it in.',
    );
  const me = await apiRequest<{ label: string; permissions: string[] }>(base, token, 'GET', '/admin/v1/me');
  await writeLink(p, { url: base });
  await saveToken(base, token);
  io.out(green(`Linked to ${base} as ${me.label}`));
  io.out(dim(`Permissions: ${me.permissions.join(', ')}`));
  io.out(dim('The token is stored in your user config folder, not in the repository.'));
}

/** A token piped in (`echo $TOKEN | bauta link --url …`); never typed visibly at a terminal. */
async function readTokenFromStdin(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString().trim() || undefined;
}
