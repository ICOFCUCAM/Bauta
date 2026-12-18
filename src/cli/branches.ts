import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MIGRATION_NAME_RE } from '../db/migrate.js';
import { bold, CliError, dim, green, red, table, yellow, type Io } from './out.js';
import { DIR, type Project } from './project.js';
import type { Target } from './target.js';

/**
 * `bauta branch` (design 10): database branches on the local stack or the linked server.
 * Merging writes the migration into bauta/migrations, so the repository stays the source of
 * truth, and applies it to main.
 */

interface Branch {
  name: string;
  database: string;
  with_data: boolean;
  created_at: string;
  expires_at: string | null;
  merged_as: string | null;
  bytes: number | null;
  connection: string;
}

interface Compare {
  branch_changes: { action: string; object: string; risk: string }[];
  main_changes: { action: string; object: string }[];
  conflicts: { object: string; branch: string; main: string }[];
  risk: string;
  migration: { up: string; down: string | null } | null;
  assets?: {
    branch_changes: AssetChange[];
    main_changes: AssetChange[];
  };
}
interface AssetChange {
  kind: string;
  name: string;
  action: string;
  fields?: string[];
}
const assetLine = (a: AssetChange) =>
  `${a.action} ${a.kind} ${a.name}${a.fields?.length ? dim(` (${a.fields.join(', ')})`) : ''}`;

const mb = (n: number | null) => (n === null ? '' : `${(n / 1048576).toFixed(1)} MB`);

async function nextName(p: Project, description: string) {
  const slug = description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  if (!slug) throw new CliError('Describe the merge, e.g. `bauta branch merge feature-x add_tags`');
  const existing = existsSync(p.migrationsDir)
    ? (await readdir(p.migrationsDir)).map((f) => MIGRATION_NAME_RE.exec(f)?.[1]).filter(Boolean)
    : [];
  return `${String(Math.max(0, ...existing.map(Number)) + 1).padStart(4, '0')}_${slug}.sql`;
}

export async function branchCommand(
  io: Io,
  t: Target,
  p: () => Promise<Project>,
  sub: string | undefined,
  args: string[],
  o: { 'with-data'?: boolean; hours?: string; yes?: boolean; 'allow-danger'?: boolean; unset?: boolean },
) {
  switch (sub) {
    case undefined:
    case 'list': {
      const list = await t.request<Branch[]>('GET', '/admin/v1/branches');
      if (!list.length) return io.out(dim('No branches. Create one with `bauta branch create <name>`.'));
      for (const l of table(
        list.map((b) => [
          bold(b.name),
          b.merged_as ? green(`merged as ${b.merged_as}`) : b.with_data ? 'schema + data' : 'schema',
          mb(b.bytes),
          b.expires_at ? `expires ${new Date(b.expires_at).toLocaleString()}` : dim('no expiry'),
        ]),
        ['Branch', 'Copy', 'Size', 'Expiry'],
      ))
        io.out(l);
      return list;
    }
    case 'create': {
      const name = args[0];
      if (!name) throw new CliError('branch create <name> [--with-data] [--hours n]');
      const b = await t.request<Branch>('POST', '/admin/v1/branches', {
        name,
        with_data: Boolean(o['with-data']),
        ...(o.hours !== undefined ? { hours: Number(o.hours) } : {}),
      });
      io.out(
        `${green('✓')} branch ${bold(b.name)} created ${dim(`(${b.with_data ? 'schema and app data' : 'schema only'})`)}`,
      );
      io.out(`  ${b.connection}`);
      io.out(dim(b.expires_at ? `  Expires ${new Date(b.expires_at).toLocaleString()}.` : '  Never expires.'));
      return b;
    }
    case 'diff': {
      const name = args[0];
      if (!name) throw new CliError('branch diff <name>');
      const c = await t.request<Compare>('GET', `/admin/v1/branches/${encodeURIComponent(name)}/diff`);
      const assets = c.assets ?? { branch_changes: [], main_changes: [] };
      if (!c.branch_changes.length && !assets.branch_changes.length)
        io.out(dim(`No changes on ${name} since it was created (or last merged).`));
      else {
        io.out(bold(`On ${name}:`));
        for (const ch of c.branch_changes)
          io.out(
            `  ${ch.risk === 'danger' ? red('!!') : ch.risk === 'caution' ? yellow('! ') : green('+ ')} ${ch.action} ${ch.object}`,
          );
        for (const a of assets.branch_changes)
          io.out(`  ${a.action === 'delete' && a.kind !== 'setting' ? red('!!') : green('+ ')} ${assetLine(a)}`);
      }
      if (c.main_changes.length || assets.main_changes.length) {
        io.out(bold('On main meanwhile:'));
        for (const ch of c.main_changes) io.out(`     ${ch.action} ${ch.object}`);
        for (const a of assets.main_changes) io.out(`     ${assetLine(a)}`);
      }
      for (const x of c.conflicts) io.out(red(`Conflict: ${x.object} (${x.branch} on the branch, ${x.main} on main)`));
      return c;
    }
    case 'merge': {
      const [name, ...desc] = args;
      if (!name) throw new CliError('branch merge <name> <description> [--allow-danger]');
      const c = await t.request<Compare>('GET', `/admin/v1/branches/${encodeURIComponent(name)}/diff`);
      // A description names the migration; a branch that changed only functions, secrets or settings needs none.
      if (c.migration && !desc.length) throw new CliError('branch merge <name> <description> [--allow-danger]');
      const project = c.migration ? await p() : null;
      const file = project ? await nextName(project, desc.join(' ')) : undefined;
      const r = await t.request<{
        migration: string | null;
        up: string | null;
        down: string | null;
        changes: number;
        asset_changes: AssetChange[];
      }>('POST', `/admin/v1/branches/${encodeURIComponent(name)}/merge`, {
        ...(file && { migration_name: file }),
        allow_danger: Boolean(o['allow-danger']),
      });
      if (project && file && r.up) {
        await mkdir(project.migrationsDir, { recursive: true });
        await writeFile(path.join(project.migrationsDir, file), r.up);
        if (r.down) await writeFile(path.join(project.migrationsDir, file.replace(/\.sql$/, '.down.sql')), r.down);
        io.out(`${green('✓')} merged ${bold(name)} into main as ${bold(file)} ${dim(`(${r.changes} changes)`)}`);
        io.out(dim(`  Wrote ${DIR}/migrations/${file}${r.down ? ' and its .down.sql' : ''}: commit it.`));
      } else io.out(`${green('✓')} merged ${bold(name)} into main`);
      for (const a of r.asset_changes) io.out(`  ${assetLine(a)}`);
      return r;
    }
    case 'deploy': {
      // bauta branch deploy <branch> <function> <file>: deploy a function to the branch only.
      const [name, fn, file] = args;
      if (!name || !fn || !file) throw new CliError('branch deploy <branch> <function> <file.ts>');
      const r = await t.request<{ version: number; created: boolean }>(
        'PUT',
        `/admin/v1/branches/${encodeURIComponent(name)}/functions/${encodeURIComponent(fn)}`,
        { source: await readFile(file, 'utf8') },
      );
      io.out(
        `${green('✓')} ${r.created ? 'deployed' : 'updated'} ${bold(fn)} on ${bold(name)} ${dim(`(v${r.version})`)}`,
      );
      return r;
    }
    case 'secret': {
      // bauta branch secret <branch> NAME=value | NAME --unset
      const [name, pair] = args;
      if (!name || !pair) throw new CliError('branch secret <branch> NAME=value  (or NAME --unset)');
      const eq = pair.indexOf('=');
      const key = eq < 0 ? pair : pair.slice(0, eq);
      const url = `/admin/v1/branches/${encodeURIComponent(name)}/secrets/${encodeURIComponent(key)}`;
      if (eq < 0) {
        if (!o.unset) throw new CliError('branch secret <branch> NAME=value  (or NAME --unset)');
        await t.request('DELETE', url);
        io.out(`${green('✓')} removed ${bold(key)} from ${bold(name)}`);
        return;
      }
      await t.request('PUT', url, { value: pair.slice(eq + 1) });
      io.out(`${green('✓')} set ${bold(key)} on ${bold(name)}`);
      return;
    }
    case 'delete': {
      const name = args[0];
      if (!name) throw new CliError('branch delete <name> --yes');
      if (!o.yes) throw new CliError(`This deletes the branch ${name} and its database. Run again with --yes.`);
      await t.request('DELETE', `/admin/v1/branches/${encodeURIComponent(name)}`);
      io.out(`${green('✓')} deleted ${bold(name)}`);
      return;
    }
    default:
      throw new CliError(
        'branch list | create <name> | diff <name> | merge <name> [description] | deploy <name> <function> <file> | secret <name> KEY=value | delete <name> --yes',
      );
  }
}
