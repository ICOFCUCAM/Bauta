import { readFile, writeFile } from 'node:fs/promises';
import { CliError, bold, cyan, dim, green, red, yellow, type Io } from './out.js';

/**
 * Declarative project config (transformation plan, phase E1): `bauta config plan | apply | export`.
 *
 * `bauta.config.json` in the repository describes the project: settings (auth providers, email,
 * limits...), storage buckets, cron jobs and database webhooks. `plan` compares it with the project
 * and lists what would change; `apply` makes those changes through the same admin API Studio uses
 * (so every change is checked, permitted and audited the same way); `export` writes the project's
 * current state as a starting file.
 *
 * Secrets never go in the file: write `"${env:NAME}"` and the value is read from the environment
 * where the command runs. Nothing is deleted unless the file asks for it with `"prune"`, and buckets
 * are never deleted (they hold files).
 */

export const CONFIG_FILE = 'bauta.config.json';

type Req = <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>;
type Json = Record<string, unknown>;

export interface ProjectFile {
  settings?: Record<string, unknown>;
  buckets?: Record<string, Json>;
  cron?: Record<string, Json>;
  webhooks?: Record<string, Json>;
  /** Remove cron jobs and webhooks that the file doesn't list. */
  prune?: { cron?: boolean; webhooks?: boolean };
}

export interface Action {
  op: 'create' | 'update' | 'delete' | 'replace';
  kind: 'setting' | 'bucket' | 'cron' | 'webhook';
  name: string;
  /** Field by field: [current, proposed]. */
  changes: Record<string, [unknown, unknown]>;
  note?: string;
  /** Sent every time because the stored value can't be read back (secrets, webhook headers). */
  blind?: boolean;
  steps: { method: string; path: string; body?: unknown }[];
}

const BUCKET_FIELDS = [
  'public',
  'file_size_limit',
  'allowed_mime_types',
  'versioning',
  'quota_bytes',
  'quota_objects',
  'user_quota_bytes',
  'transform_presets_only',
  'replicate',
  'encrypted',
];
const CRON_FIELDS = ['schedule', 'command', 'timeout_sec', 'enabled'];
const WEBHOOK_FIELDS = [
  'url',
  'events',
  'enabled',
  'max_attempts',
  'backoff_seconds',
  'max_backoff_seconds',
  'timeout_ms',
];
const SECTIONS = new Set(['$schema', 'settings', 'buckets', 'cron', 'webhooks', 'prune']);

/** Replace `${env:NAME}` with the environment's value, anywhere in the file. */
export function resolveEnv(v: unknown, env: NodeJS.ProcessEnv = process.env, at = ''): unknown {
  if (typeof v === 'string')
    return v.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
      const val = env[name];
      if (val === undefined) throw new CliError(`${at || 'The config file'} uses \${env:${name}}, which is not set.`);
      return val;
    });
  if (Array.isArray(v)) return v.map((x, i) => resolveEnv(x, env, `${at}[${i}]`));
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveEnv(x, env, at ? `${at}.${k}` : k)]));
  return v;
}

/** Read and check the file's shape (values are checked by the server). */
export async function readProjectFile(path: string, env: NodeJS.ProcessEnv = process.env): Promise<ProjectFile> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    const code = (e as { code?: string }).code;
    throw new CliError(
      code === 'ENOENT' ? `No ${path}` : `${path} is not valid JSON: ${(e as Error).message}`,
      code === 'ENOENT' ? 'Create one with `bauta config export`.' : undefined,
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CliError(`${path} must hold a JSON object`);
  for (const k of Object.keys(raw)) if (!SECTIONS.has(k)) throw new CliError(`${path}: unknown section "${k}"`);
  const f = raw as ProjectFile;
  for (const s of ['settings', 'buckets', 'cron', 'webhooks'] as const)
    if (f[s] !== undefined && (typeof f[s] !== 'object' || Array.isArray(f[s] as unknown)))
      throw new CliError(`${path}: "${s}" must be an object keyed by name`);
  return resolveEnv(f, env) as ProjectFile;
}

const norm = (v: unknown): unknown => {
  if (Array.isArray(v)) return [...v].map(norm).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (v === undefined) return null;
  // Postgres bigints arrive as strings: "1048576" and 1048576 are the same size.
  if (typeof v === 'string' && /^-?\d{1,15}$/.test(v)) return Number(v);
  return v;
};
const same = (a: unknown, b: unknown) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

function diffFields(current: Json, wanted: Json, fields: string[]) {
  const changes: Record<string, [unknown, unknown]> = {};
  for (const f of fields) if (f in wanted && !same(current[f], wanted[f])) changes[f] = [current[f] ?? null, wanted[f]];
  return changes;
}
const pick = (o: Json, fields: string[]) => Object.fromEntries(fields.filter((f) => f in o).map((f) => [f, o[f]]));

/** What applying the file would change. Reads only. */
export async function planConfig(req: Req, file: ProjectFile): Promise<Action[]> {
  const actions: Action[] = [];

  if (file.settings && Object.keys(file.settings).length) {
    const d = await req<{
      changes: { key: string; current: unknown; proposed: unknown; restart: boolean }[];
      problems: { key: string; message: string }[];
      conflicts: { message: string }[] | string[];
      editable: boolean;
    }>('POST', '/admin/v1/settings/diff', { values: file.settings });
    if (d.problems.length)
      throw new CliError(`Settings: ${d.problems.map((p) => `${p.key}: ${p.message}`).join('; ')}`);
    if (d.conflicts.length)
      throw new CliError(`Settings: ${d.conflicts.map((c) => (typeof c === 'string' ? c : c.message)).join('; ')}`);
    if (d.changes.length) {
      if (!d.editable)
        throw new CliError('Settings are managed in the environment on this installation (SETTINGS_EDITABLE=false).');
      for (const c of d.changes)
        actions.push({
          op: 'update',
          kind: 'setting',
          name: c.key,
          changes: { value: [c.current, c.proposed] },
          note:
            c.current === '(secret)'
              ? 'a secret: sent every time, it can’t be compared'
              : c.restart
                ? 'takes effect after a restart'
                : undefined,
          blind: c.current === '(secret)',
          steps: [],
        });
      // One request for every setting, so they are checked together.
      actions[actions.length - 1].steps.push({
        method: 'PATCH',
        path: '/admin/v1/settings',
        body: { values: Object.fromEntries(d.changes.map((c) => [c.key, file.settings![c.key]])) },
      });
    }
  }

  if (file.buckets) {
    const have = await req<Json[]>('GET', '/storage/v1/bucket');
    const byName = new Map(have.map((b) => [String(b.id ?? b.name), b]));
    for (const [name, want] of Object.entries(file.buckets)) {
      const cur = byName.get(name);
      const body = pick(want, [...BUCKET_FIELDS, 'type']);
      if (!cur) {
        actions.push({
          op: 'create',
          kind: 'bucket',
          name,
          changes: Object.fromEntries(Object.entries(body).map(([k, v]) => [k, [null, v]])),
          steps: [{ method: 'POST', path: '/storage/v1/bucket', body: { id: name, ...body } }],
        });
        continue;
      }
      const changes = diffFields(cur, want, BUCKET_FIELDS);
      if (Object.keys(changes).length)
        actions.push({
          op: 'update',
          kind: 'bucket',
          name,
          changes,
          steps: [
            {
              method: 'PUT',
              path: `/storage/v1/bucket/${encodeURIComponent(name)}`,
              body: Object.fromEntries(Object.keys(changes).map((k) => [k, want[k]])),
            },
          ],
        });
    }
  }

  if (file.cron || file.prune?.cron) {
    const { jobs } = await req<{ jobs: Json[] }>('GET', '/admin/v1/database/cron');
    const byName = new Map(jobs.map((j) => [String(j.name), j]));
    for (const [name, want] of Object.entries(file.cron ?? {})) {
      const cur = byName.get(name);
      if (!cur) {
        actions.push({
          op: 'create',
          kind: 'cron',
          name,
          changes: Object.fromEntries(Object.entries(pick(want, CRON_FIELDS)).map(([k, v]) => [k, [null, v]])),
          steps: [{ method: 'POST', path: '/admin/v1/database/cron', body: { name, ...pick(want, CRON_FIELDS) } }],
        });
        continue;
      }
      const changes = diffFields(cur, want, CRON_FIELDS);
      if (Object.keys(changes).length)
        actions.push({
          op: 'update',
          kind: 'cron',
          name,
          changes,
          steps: [
            {
              method: 'PATCH',
              path: `/admin/v1/database/cron/${cur.id}`,
              body: Object.fromEntries(Object.keys(changes).map((k) => [k, want[k]])),
            },
          ],
        });
    }
    if (file.prune?.cron)
      for (const [name, cur] of byName)
        if (!file.cron?.[name])
          actions.push({
            op: 'delete',
            kind: 'cron',
            name,
            changes: {},
            steps: [{ method: 'DELETE', path: `/admin/v1/database/cron/${cur.id}` }],
          });
  }

  if (file.webhooks || file.prune?.webhooks) {
    const hooks = await req<Json[]>('GET', '/webhooks/v1/hooks');
    const byName = new Map(hooks.map((w) => [String(w.name), w]));
    for (const [name, want] of Object.entries(file.webhooks ?? {})) {
      const cur = byName.get(name);
      const createBody = { name, ...pick(want, [...WEBHOOK_FIELDS, 'table', 'headers']) };
      const create = { method: 'POST', path: '/webhooks/v1/hooks', body: createBody };
      if (!cur) {
        actions.push({
          op: 'create',
          kind: 'webhook',
          name,
          changes: Object.fromEntries(
            Object.entries(pick(want, ['table', ...WEBHOOK_FIELDS])).map(([k, v]) => [k, [null, v]]),
          ),
          note: 'its signing secret is shown once, when it is created',
          steps: [create],
        });
        continue;
      }
      const table = `${cur.table_schema}.${cur.table_name}`;
      const wantTable = String(want.table ?? '');
      if (wantTable && wantTable !== table && wantTable !== cur.table_name) {
        actions.push({
          op: 'replace',
          kind: 'webhook',
          name,
          changes: { table: [table, wantTable] },
          note: 'a webhook’s table can’t change: it is removed and made again, with a new signing secret',
          steps: [{ method: 'DELETE', path: `/webhooks/v1/hooks/${cur.id}` }, create],
        });
        continue;
      }
      const changes = diffFields(cur, want, WEBHOOK_FIELDS);
      // Headers can hold secrets and are not shown back, so ones in the file are always sent.
      const onlyHeaders = want.headers !== undefined && !Object.keys(changes).length;
      if (want.headers !== undefined) changes.headers = ['(not shown)', '(from the file)'];
      if (Object.keys(changes).length)
        actions.push({
          op: 'update',
          kind: 'webhook',
          name,
          changes,
          blind: onlyHeaders,
          steps: [
            {
              method: 'PATCH',
              path: `/webhooks/v1/hooks/${cur.id}`,
              body: Object.fromEntries(Object.keys(changes).map((k) => [k, want[k]])),
            },
          ],
        });
    }
    if (file.prune?.webhooks)
      for (const [name, cur] of byName)
        if (!file.webhooks?.[name])
          actions.push({
            op: 'delete',
            kind: 'webhook',
            name,
            changes: {},
            steps: [{ method: 'DELETE', path: `/webhooks/v1/hooks/${cur.id}` }],
          });
  }
  return actions;
}

/** A URL's login and query can hold tokens: they are not printed (CI logs are often shared). */
export function redact(v: unknown): unknown {
  if (typeof v === 'string' && /^https?:\/\//i.test(v))
    try {
      const u = new URL(v);
      if (!u.username && !u.password && !u.search) return v;
      return `${u.protocol}//${u.username || u.password ? '…@' : ''}${u.host}${u.pathname}${u.search ? '?…' : ''}`;
    } catch {
      return v;
    }
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x)]));
  return v;
}
const show = (v: unknown) => (v === null || v === undefined ? dim('(none)') : JSON.stringify(redact(v)));

export function printPlan(io: Io, actions: Action[]) {
  if (!actions.length) {
    io.out(green('The project matches the file: nothing to change.'));
    return;
  }
  const sign = { create: green('+'), update: yellow('~'), delete: red('-'), replace: red('±') };
  for (const a of actions) {
    io.out(`${sign[a.op]} ${bold(a.kind)} ${cyan(a.name)}${a.op === 'update' ? '' : dim(` (${a.op})`)}`);
    for (const [k, [from, to]] of Object.entries(a.changes))
      io.out(`    ${a.kind === 'setting' ? '' : `${k}: `}${show(from)} → ${show(to)}`);
    if (a.note) io.out(dim(`    ${a.note}`));
  }
  const n = (op: Action['op']) => actions.filter((a) => a.op === op).length;
  io.out(`\n${n('create')} to create, ${n('update')} to change, ${n('replace')} to replace, ${n('delete')} to delete.`);
}

/** Make the changes in order; stops at the first refusal (what was done before it stays done). */
export async function applyConfig(io: Io, req: Req, actions: Action[]) {
  let done = 0;
  for (const a of actions)
    for (const s of a.steps) {
      try {
        const r = await req<Json | null>(s.method, s.path, s.body);
        if (a.kind === 'webhook' && s.method === 'POST' && r && typeof r.secret === 'string')
          io.out(`${green('✓')} webhook ${a.name}: signing secret ${bold(r.secret)} (shown once)`);
      } catch (e) {
        throw new CliError(
          `${a.kind} ${a.name}: ${(e as Error).message}`,
          `${done} change${done === 1 ? '' : 's'} were made before this one. Fix the file and run \`bauta config plan\` again.`,
        );
      }
      done++;
    }
  io.out(green(`Applied ${actions.length} change${actions.length === 1 ? '' : 's'}.`));
}

/** The project as a file: settings changed from their defaults, buckets, cron jobs and webhooks. */
export async function exportConfig(req: Req): Promise<ProjectFile & { $schema: string }> {
  const settings = await req<{ values: Record<string, unknown>; secrets_set: string[] }>(
    'GET',
    '/admin/v1/settings/export',
  );
  const values = { ...settings.values };
  // Secrets are never exported: a reference to the environment stands in for each one that is set.
  for (const k of settings.secrets_set) values[k] = `\${env:${k}}`;
  const buckets = await req<Json[]>('GET', '/storage/v1/bucket');
  const { jobs } = await req<{ jobs: Json[] }>('GET', '/admin/v1/database/cron');
  const hooks = await req<Json[]>('GET', '/webhooks/v1/hooks');
  const clean = (o: Json, fields: string[]) =>
    Object.fromEntries(fields.filter((f) => o[f] !== null && o[f] !== undefined).map((f) => [f, o[f]]));
  return {
    $schema: 'https://bautabase.no/schemas/bauta.config.json',
    settings: values,
    buckets: Object.fromEntries(buckets.map((b) => [String(b.id ?? b.name), clean(b, BUCKET_FIELDS)])),
    cron: Object.fromEntries(jobs.map((j) => [String(j.name), clean(j, CRON_FIELDS)])),
    webhooks: Object.fromEntries(
      hooks.map((w) => [String(w.name), { table: w.table_name, ...clean(w, WEBHOOK_FIELDS) }]),
    ),
  };
}

export async function configCommand(
  io: Io,
  sub: string | undefined,
  req: Req,
  opts: { file: string; yes?: boolean; check?: boolean; out?: string; where: string },
): Promise<number> {
  if (sub === 'export') {
    const f = await exportConfig(req);
    const text = JSON.stringify(f, null, 2) + '\n';
    if (opts.out) {
      await writeFile(opts.out, text, { flag: opts.yes ? 'w' : 'wx' }).catch((e) => {
        if ((e as { code?: string }).code === 'EEXIST')
          throw new CliError(`${opts.out} exists`, 'Add --yes to overwrite it.');
        throw e;
      });
      io.out(green(`Wrote ${opts.out} from ${opts.where}.`));
    } else io.out(text.trimEnd());
    return 0;
  }
  if (sub !== 'plan' && sub !== 'apply') throw new CliError('Usage: bauta config plan | apply | export');
  const file = await readProjectFile(opts.file);
  const actions = await planConfig(req, file);
  io.out(dim(`${opts.file} against ${opts.where}:`));
  printPlan(io, actions);
  // --check: drift is what can be compared; secrets and headers are always sent, so they don't count.
  if (sub === 'plan') return opts.check && actions.some((a) => !a.blind) ? 1 : 0;
  if (!actions.length) return 0;
  if (!opts.yes) throw new CliError('Nothing was changed.', 'Run `bauta config apply --yes` to make these changes.');
  await applyConfig(io, req, actions);
  return 0;
}
