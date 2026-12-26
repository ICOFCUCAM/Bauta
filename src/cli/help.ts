import { VERSION } from '../version.js';

/**
 * The CLI's help: printed by `bauta help`, and shown as the command reference on Studio's CLI page
 * (GET /admin/v1/cli), so the two cannot differ. `bold` styles the headings (a terminal's, or none).
 */
export function cliHelp(bold: (s: string) => string = (s) => s): string {
  return `${bold('bauta')} ${VERSION}: develop and manage BautaBase projects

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
               [--dir folder]    ...from another folder, e.g. a Supabase project's supabase/migrations
  migration down --yes           Roll back the last migration with its NNNN_name.down.sql
  migration validate             Same as up --dry-run, and fails when the migrations break API clients
                                 (--allow-breaking to accept that)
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
                                 (--target-db: the BautaBase database; default the local stack's)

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
  opalava rotate-key             Replace BautaBase's signing key for OPALAVA
  opalava disconnect --yes       Disconnect and lift every restriction OPALAVA caused

${bold('Operations')}
  doctor [--remote] [--env-file f]  Diagnose an installation: database, migrations, security, disks, tools
                                 (--env-file: check settings offline, e.g. before the first start)
  gates [--remote] [--json] [--accept id,…] [--strict]
                                 Deployment security gates: is this installation production-ready?
                                 (exit 1 when a gate fails; --strict: when any gate is not pass)
  evidence export [--remote] [--from d] [--to d] [--out f]   A signed compliance evidence pack for a period
  sandbox profile <apparmor|seccomp>   Print a BautaBase container profile, for the host to install
  sandbox verify [--json]        In the BautaBase container: check its profiles and the Edge Functions sandbox
                                 (default: the last 90 days; owners and admins)
  evidence verify <pack> [--fingerprint hex]   Check a pack offline: signature, key and every file
  deploy init --domain d [--email e] [--pitr] [--clamav] [--embeddings] [--yes]  A secure production deployment (Docker + HTTPS)
  deploy add-project <name> --domain d [--site-url u] [--memory 1g] [--db-memory 1g] [--pitr] [--unlisted] [--dir deploy]
                                 Another project on the same server: its own database and BautaBase, one Caddy
  deploy projects [--dir deploy] The projects on this server (and refresh the list Studio shows)
  deploy pin [dir] [--pull]      Pin PostgreSQL, Caddy and ClamAV to the digests this server has
  deploy remove-project <name> --yes [--confirm-name <name>] [--no-backup] [--last] [--dir deploy]
                                 Delete one project: final backup to removed/, then its containers,
                                 volumes, files and Caddy site (refused without --yes and the name)
  deploy add-standby [--dir deploy] [--primary-ip a --standby-ip b]
                                 A standby database BautaBase can fail over to (same server, or a second one)
  deploy add-standby --refresh-scripts [--dir deploy]
                                 Rewrite only the standby's scripts with this version's (after an upgrade)
  deploy add-app-server --app-ip a [--primary-ip b] [--port 8000] [--dir deploy]
                                 Another server running BautaBase on the same database; Caddy balances over both
  upgrade --to X.Y.Z [--dir deploy]   Verify the signed release and the licence, backup, rehearsal on a copy,
                                      switch, automatic rollback [--manifest file|url] [--allow-downgrade]
                                      [--allow-unsigned: development deployments only]
  upgrade --to X.Y.Z --all-servers   Then every app server (app-server-<ip>/), one at a time, over SSH
                                      [--ssh-user root]
  upgrade --rollback [--restore-data] Undo the last upgrade (and restore its safety backup)

${bold('Other')}
  types [--lang l] [--out file]  Types for your database: typescript (default), python, dart, swift, kotlin, csharp
  keys                           The local anon and service keys

${bold('Project as code')}
  config plan [--remote] [-f file] [--check]   Compare bauta.config.json with the project (settings, buckets,
                                 cron jobs, webhooks); --check exits 1 if anything would change
  config apply [--remote] [-f file] --yes     Make the changes the plan lists
  config export [--remote] [-o file]          Write the project as a starting bauta.config.json
  version

Add ${bold('--remote')} to act on the linked project instead of the local stack.
In CI, BAUTA_URL and BAUTA_TOKEN replace \`link\`.`;
}

export interface CliSection {
  title: string;
  /** Text after the heading, such as "(local stack, or the linked project with --remote)". */
  note: string;
  commands: { usage: string; description: string }[];
}

/** The help as sections of commands, for Studio. Continuation lines join the command above. */
export function cliReference(): { version: string; summary: string; sections: CliSection[]; footer: string[] } {
  const lines = cliHelp().split('\n');
  const summary = lines[0];
  const sections: CliSection[] = [];
  const footer: string[] = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    if (!line.startsWith(' ')) {
      const m = /^(.+?)(?:\s{2,}(.*))?$/.exec(line)!;
      if (sections.length && /^(Add|In CI)\b/.test(line)) {
        footer.push(line.trim());
        continue;
      }
      sections.push({ title: m[1].trim(), note: (m[2] ?? '').trim(), commands: [] });
      continue;
    }
    const cur = sections.at(-1);
    if (!cur) continue;
    // "  usage<2+ spaces>description", or a continuation indented past the usage column.
    const cmd = /^ {2}(\S.*?)(?:\s{2,}(.*))?$/.exec(line);
    if (cmd && !/^ {3,}/.test(line)) cur.commands.push({ usage: cmd[1].trim(), description: (cmd[2] ?? '').trim() });
    else if (cur.commands.length) {
      const last = cur.commands.at(-1)!;
      const t = line.trim();
      // An indented line that is another form of the command above ("[--allow-danger]  ...").
      const alt = /^(\[.*?\]|--\S+.*?)\s{2,}(.*)$/.exec(t);
      if (alt) last.description += `${last.description ? ' ' : ''}${alt[1]} ${alt[2]}`;
      else last.description += `${last.description ? ' ' : ''}${t}`;
    }
  }
  return { version: VERSION, summary, sections, footer };
}
