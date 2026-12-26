import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Permission } from '../admin/access.js';
import { audit, requireService, requireUser, type Ctx } from '../context.js';
import { header, tarStream, type TarEntry } from '../backup/tar.js';
import { ident } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { hiddenSchema, readOnlySchema } from '../rest/studio-schemas.js';
import type { StorageEngine } from '../storage/engine.js';
import { writeAuthAudit } from './audit-trail.js';

/**
 * Data-subject requests for a project's end users: an export of what BautaBase holds about one user,
 * and erasure. Besides the auth and storage records BautaBase keeps itself, the project's own tables
 * are covered through the columns that hold a user id: those with a foreign key to auth.users
 * (found without configuration) and those an admin maps (bauta.data_subject_columns), each with
 * what erasure does to the matching rows: delete them, set the column to null, anonymise text
 * columns, or keep them.
 *
 * Erasure is planned first (a dry run that changes nothing and returns a fingerprint), then run
 * with the fingerprint and the user's email (or phone, or id) typed as confirmation. Every database
 * change runs in one transaction; stored files are deleted after it commits. The erasure record and
 * its audit entry hold an erasure id and counts, never the user's id or email.
 */

export type ColumnAction = 'delete' | 'set_null' | 'anonymise' | 'keep';
const ACTIONS: ColumnAction[] = ['delete', 'set_null', 'anonymise', 'keep'];
/** Column types that can hold a user id. */
const ID_TYPE = /^(uuid|text|character varying(\(\d+\))?)$/;
const TEXT_TYPE = /^(text|character varying(\(\d+\))?|citext)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Rows exported per column; more are counted and the export says it was cut short. */
const MAX_ROWS = 10_000;
const ERASED = '[erased]';

const internal = (schema: string) => hiddenSchema(schema) || readOnlySchema(schema);

export interface ColumnMapping {
  table_schema: string;
  table_name: string;
  column_name: string;
  action: ColumnAction;
  anonymise_columns: string[];
  note: string | null;
}

/** A column that holds a user id, with what erasure does to the rows that match. */
export interface Target {
  schema: string;
  table: string;
  column: string;
  type: string;
  nullable: boolean;
  /** foreign_key: found from a foreign key to auth.users; mapping: saved by an admin; both. */
  source: 'foreign_key' | 'mapping' | 'both';
  /** The foreign key's ON DELETE rule, if any. */
  on_delete: 'cascade' | 'set_null' | 'set_default' | 'restrict' | 'no_action' | null;
  mapping: ColumnMapping | null;
  /** What happens: the mapping's action, or the foreign key's when it is not mapped (or kept). */
  effect: 'delete' | 'set_null' | 'set_default' | 'anonymise' | 'keep';
  /** Done by BautaBase (mapping) or by the database when the user row is deleted (foreign key). */
  by: 'bauta' | 'foreign_key' | null;
  /** The table's text columns, for choosing what to anonymise. */
  text_columns: string[];
  /** Why erasure can't run with this column as it is. */
  problem: string | null;
}

const ON_DELETE: Record<string, Target['on_delete']> = {
  c: 'cascade',
  n: 'set_null',
  d: 'set_default',
  r: 'restrict',
  a: 'no_action',
};

/** Every column that holds a user id: foreign keys to auth.users(id) and the saved mapping. */
interface Queryable {
  query<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]): Promise<pg.QueryResult<R>>;
}

export async function targets(db: Queryable): Promise<Target[]> {
  const fks = (
    await db.query<{ schema: string; table: string; column: string; deltype: string }>(
      `SELECT n.nspname AS schema, c.relname AS table, a.attname AS column, con.confdeltype AS deltype
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = con.conkey[1]
         JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = con.confkey[1]
        WHERE con.contype = 'f' AND con.confrelid = 'auth.users'::regclass
          AND array_length(con.conkey, 1) = 1 AND ra.attname = 'id'`,
    )
  ).rows.filter((r) => !internal(r.schema));
  const maps = (
    await db.query<ColumnMapping>(
      `SELECT table_schema, table_name, column_name, action, anonymise_columns, note
         FROM bauta.data_subject_columns ORDER BY 1, 2, 3`,
    )
  ).rows;
  const key = (s: string, t: string, c: string) => JSON.stringify([s, t, c]);
  const all = new Map<
    string,
    { schema: string; table: string; column: string; deltype?: string; map?: ColumnMapping }
  >();
  for (const f of fks) all.set(key(f.schema, f.table, f.column), { ...f });
  for (const m of maps) {
    const k = key(m.table_schema, m.table_name, m.column_name);
    all.set(k, {
      ...(all.get(k) ?? { schema: m.table_schema, table: m.table_name, column: m.column_name }),
      map: m,
    });
  }
  const cols = (
    await db.query<{ schema: string; table: string; column: string; type: string; nullable: boolean }>(
      `SELECT n.nspname AS schema, c.relname AS table, a.attname AS column,
              format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
          AND (n.nspname, c.relname) IN (SELECT x->>0, x->>1 FROM jsonb_array_elements($1::jsonb) x)
        ORDER BY a.attnum`,
      [JSON.stringify([...all.values()].map((t) => [t.schema, t.table]))],
    )
  ).rows;
  const out: Target[] = [];
  for (const t of all.values()) {
    const tableCols = cols.filter((c) => c.schema === t.schema && c.table === t.table);
    const col = tableCols.find((c) => c.column === t.column);
    const onDelete = t.deltype ? ON_DELETE[t.deltype] : null;
    const m = t.map ?? null;
    let effect: Target['effect'];
    let by: Target['by'];
    if (m && m.action !== 'keep') {
      effect = m.action;
      by = 'bauta';
    } else if (onDelete === 'cascade' || onDelete === 'set_null' || onDelete === 'set_default') {
      effect = onDelete === 'cascade' ? 'delete' : onDelete;
      by = 'foreign_key';
    } else {
      effect = 'keep';
      by = null;
    }
    let problem: string | null = null;
    if (!col) problem = 'The table or column no longer exists';
    else if (!ID_TYPE.test(col.type)) problem = `A ${col.type} column can't hold a user id`;
    else if ((effect === 'set_null' || effect === 'anonymise') && by === 'bauta' && !col.nullable)
      problem = `The column is NOT NULL, so it can't be set to null; choose delete or anonymise another way`;
    else if (effect === 'keep' && (onDelete === 'restrict' || onDelete === 'no_action'))
      problem = 'Its foreign key stops the user from being deleted: map the column to delete, set null or anonymise';
    else if (m?.action === 'anonymise') {
      const bad = m.anonymise_columns.filter((a) => !tableCols.some((c) => c.column === a && TEXT_TYPE.test(c.type)));
      if (bad.length) problem = `Not text columns of the table: ${bad.join(', ')}`;
    }
    out.push({
      schema: t.schema,
      table: t.table,
      column: t.column,
      type: col?.type ?? 'unknown',
      nullable: col?.nullable ?? true,
      source: t.deltype && m ? 'both' : t.deltype ? 'foreign_key' : 'mapping',
      on_delete: onDelete,
      mapping: m,
      effect,
      by,
      text_columns: tableCols.filter((c) => TEXT_TYPE.test(c.type) && c.column !== t.column).map((c) => c.column),
      problem,
    });
  }
  return out.sort((a, b) => `${a.schema}.${a.table}.${a.column}`.localeCompare(`${b.schema}.${b.table}.${b.column}`));
}

const where = (t: Target) => `${ident(t.column)} = $1::${t.type === 'uuid' ? 'uuid' : 'text'}`;
const from = (t: Target) => `${ident(t.schema)}.${ident(t.table)}`;

/** The user's row as exported: never the password hash. */
const USER_SECRETS = ['password_hash'];

interface StoredFile {
  id: string;
  bucket_id: string;
  name: string;
  size: string;
  mime_type: string;
  encryption: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface Plan {
  user: { id: string; email: string | null; phone: string | null };
  /** Type this to confirm the erasure. */
  confirm_with: string;
  tables: {
    schema: string;
    table: string;
    column: string;
    effect: Target['effect'];
    by: Target['by'];
    anonymise_columns: string[];
    rows: number;
  }[];
  auth: {
    sessions: number;
    identities: number;
    factors: number;
    passkeys: number;
    impersonations: number;
    /** Auth audit trail entries about the user: kept, with the user's details removed. */
    audit_entries_redacted: number;
    /** Admin audit log entries naming the user: the log is append-only and is not changed. */
    admin_audit_entries_kept: number;
  };
  storage: { objects: number; versions: number; bytes: number; buckets_owned: number };
  /** Erasure can't run while any of these remain. */
  blockers: string[];
  /** Pass it back to run exactly this plan; it changes when the data does. */
  fingerprint: string;
}

export class DataSubjects {
  constructor(
    private ctx: Ctx,
    private storage: StorageEngine,
  ) {}

  private async user(id: string) {
    if (!UUID.test(id)) throw new ApiError(404, 'User not found', 'user_not_found');
    const r = await this.ctx.db.query(`SELECT to_jsonb(u) AS u FROM auth.users u WHERE id = $1`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'User not found', 'user_not_found');
    const u = r.rows[0].u as Record<string, unknown>;
    for (const k of USER_SECRETS) delete u[k];
    return u;
  }

  private files(id: string) {
    return this.ctx.db.query<StoredFile>(
      `SELECT id, bucket_id, name, size, mime_type, encryption, created_at, updated_at
         FROM storage.objects WHERE owner = $1 ORDER BY bucket_id, name`,
      [id],
    );
  }

  /** Everything BautaBase holds about the user, as one JSON document. */
  async export(id: string) {
    const db = this.ctx.db;
    const user = await this.user(id);
    const q = async (sql: string) => (await db.query(sql, [id])).rows;
    const tables = [];
    for (const t of await targets(db)) {
      if (!ID_TYPE.test(t.type)) continue;
      const rows = (
        await db.query(`SELECT to_jsonb(x) AS row FROM ${from(t)} x WHERE ${where(t)} LIMIT ${MAX_ROWS + 1}`, [id])
      ).rows.map((r) => r.row);
      tables.push({
        schema: t.schema,
        table: t.table,
        column: t.column,
        source: t.source,
        rows: rows.slice(0, MAX_ROWS),
        truncated: rows.length > MAX_ROWS,
      });
    }
    const files = (await this.files(id)).rows;
    return {
      format: 'bauta-data-export',
      version: 1,
      exported_at: new Date().toISOString(),
      user,
      identities: await q(
        `SELECT id, provider, provider_id, email, identity_data, created_at, last_sign_in_at
           FROM auth.identities WHERE user_id = $1 ORDER BY created_at`,
      ),
      // Second factors: what they are, never their secrets.
      factors: await q(
        `SELECT id, factor_type, friendly_name, status, phone, created_at, updated_at
           FROM auth.mfa_factors WHERE user_id = $1 ORDER BY created_at`,
      ),
      passkeys: await q(
        `SELECT id, friendly_name, device_type, backed_up, transports, aaguid, created_at, last_used_at
           FROM auth.passkeys WHERE user_id = $1 ORDER BY created_at`,
      ),
      sessions: await q(
        `SELECT family AS id, min(created_at) AS created_at, max(created_at) AS refreshed_at,
                (array_agg(user_agent ORDER BY id DESC))[1] AS user_agent,
                (array_agg(ip ORDER BY id DESC))[1] AS ip, max(expires_at) AS expires_at,
                bool_and(NOT revoked) AND max(expires_at) > now() AS active
           FROM auth.refresh_tokens WHERE user_id = $1 GROUP BY family ORDER BY 2`,
      ),
      impersonations: await q(
        `SELECT id, reason, read_only, created_at, expires_at, ended_at
           FROM auth.impersonations WHERE user_id = $1 ORDER BY created_at`,
      ),
      auth_audit: await q(
        `SELECT id, payload, ip_address, created_at FROM auth.audit_log_entries
          WHERE payload->>'actor_id' = $1::text OR payload->'traits'->>'user_id' = $1::text
          ORDER BY created_at`,
      ),
      // Administrators' actions on the user: what and when (not who, which is the admin's data).
      admin_audit: await q(`SELECT action, at FROM bauta.audit_log WHERE target = $1::text ORDER BY at`),
      storage: {
        objects: files.map((f) => ({
          bucket: f.bucket_id,
          name: f.name,
          size: Number(f.size),
          mime_type: f.mime_type,
          created_at: f.created_at,
          updated_at: f.updated_at,
        })),
        versions: await q(
          `SELECT bucket_id AS bucket, name, version, size, mime_type, created_at, replaced_at
             FROM storage.object_versions WHERE owner = $1 ORDER BY bucket_id, name, version`,
        ),
      },
      tables,
      not_included: [
        'Password hashes, MFA secrets, refresh and one-time tokens (credentials, not data about the user)',
        'Request logs, traces and security events (kept for LOG_RETENTION_DAYS and SECURITY_EVENT_RETENTION_DAYS)',
        'Backups and point-in-time recovery archives',
        'Tables whose user id columns are neither a foreign key to auth.users nor mapped',
      ],
    };
  }

  /** The export as a tar archive: export.json, and the user's files under files/<bucket>/<name>. */
  async exportArchive(id: string): Promise<Readable> {
    const doc = await this.export(id);
    const files = (await this.files(id)).rows;
    const json = Buffer.from(JSON.stringify(doc, null, 2));
    const storage = this.storage;
    const entryName = (f: StoredFile) => {
      const name = `files/${f.bucket_id}/${f.name}`;
      try {
        header(name, 0);
        return name;
      } catch {
        return `files/${f.bucket_id}/${f.id}`; // too long for a tar header
      }
    };
    return tarStream(
      (async function* (): AsyncGenerator<TarEntry> {
        yield { name: 'export.json', size: json.length, body: async () => json };
        for (const f of files) {
          const body = await storage.open(f);
          if (!body) continue; // the stored file is missing; the listing in export.json still has it
          yield { name: entryName(f), size: Number(f.size), body: async () => body };
        }
      })(),
    );
  }

  /** What erasing the user would change, without changing anything. */
  async plan(id: string): Promise<Plan> {
    const db = this.ctx.db;
    const user = await this.user(id);
    const count = async (sql: string) => Number((await db.query(sql, [id])).rows[0].n);
    const blockers: string[] = [];
    const tables: Plan['tables'] = [];
    for (const t of await targets(db)) {
      if (t.problem) {
        // A stale mapping is no reason to stop; a column erasure can't handle is.
        if (t.type !== 'unknown') blockers.push(`${t.schema}.${t.table}.${t.column}: ${t.problem}`);
        continue;
      }
      tables.push({
        schema: t.schema,
        table: t.table,
        column: t.column,
        effect: t.effect,
        by: t.by,
        anonymise_columns: t.effect === 'anonymise' ? (t.mapping?.anonymise_columns ?? []) : [],
        rows: await count(`SELECT count(*) AS n FROM ${from(t)} WHERE ${where(t)}`),
      });
    }
    const locked = (
      await db.query<{ bucket_id: string; name: string; legal_hold: boolean }>(
        `SELECT o.bucket_id, o.name, o.legal_hold FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id
          WHERE o.owner = $1 AND (o.legal_hold OR (o.retain_until > now() AND b.retention_mode IS DISTINCT FROM 'governance'))
          ORDER BY 1, 2 LIMIT 20`,
        [id],
      )
    ).rows;
    for (const l of locked)
      blockers.push(
        `${l.bucket_id}/${l.name}: ${l.legal_hold ? 'under a legal hold' : 'under compliance retention'}; storage can't delete it yet`,
      );
    const st = (
      await db.query(
        `SELECT (SELECT count(*) FROM storage.objects WHERE owner = $1) AS objects,
                (SELECT count(*) FROM storage.object_versions WHERE owner = $1) AS versions,
                (SELECT coalesce(sum(size), 0) FROM storage.objects WHERE owner = $1)
                  + (SELECT coalesce(sum(size), 0) FROM storage.object_versions WHERE owner = $1) AS bytes,
                (SELECT count(*) FROM storage.buckets WHERE owner = $1) AS buckets_owned`,
        [id],
      )
    ).rows[0];
    const plan: Omit<Plan, 'fingerprint'> = {
      user: { id, email: (user.email as string | null) ?? null, phone: (user.phone as string | null) ?? null },
      confirm_with: ((user.email as string | null) || (user.phone as string | null) || id) as string,
      tables,
      auth: {
        sessions: await count(
          `SELECT count(DISTINCT family) AS n FROM auth.refresh_tokens WHERE user_id = $1 AND NOT revoked AND expires_at > now()`,
        ),
        identities: await count(`SELECT count(*) AS n FROM auth.identities WHERE user_id = $1`),
        factors: await count(`SELECT count(*) AS n FROM auth.mfa_factors WHERE user_id = $1`),
        passkeys: await count(`SELECT count(*) AS n FROM auth.passkeys WHERE user_id = $1`),
        impersonations: await count(`SELECT count(*) AS n FROM auth.impersonations WHERE user_id = $1`),
        audit_entries_redacted: await count(
          `SELECT count(*) AS n FROM auth.audit_log_entries
            WHERE payload->>'actor_id' = $1::text OR payload->'traits'->>'user_id' = $1::text`,
        ),
        admin_audit_entries_kept: await count(`SELECT count(*) AS n FROM bauta.audit_log WHERE target = $1::text`),
      },
      storage: {
        objects: Number(st.objects),
        versions: Number(st.versions),
        bytes: Number(st.bytes),
        buckets_owned: Number(st.buckets_owned),
      },
      blockers,
    };
    const fingerprint = createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 32);
    return { ...plan, fingerprint };
  }

  /** Erase the user as planned. Returns the erasure id and the counts of what changed. */
  async erase(id: string, plan: Plan, createdBy: string) {
    const erasureId = randomUUID();
    const summary: Record<string, unknown> = {};
    const tableCounts: { table: string; effect: string; rows: number }[] = [];
    const removed: { id: string; bucket_id: string; name: string }[] = [];
    const c = await this.ctx.db.pool.connect();
    try {
      await c.query('BEGIN');
      // Mapped columns first; foreign keys do their part when the user row goes.
      for (const t of await targets(c)) {
        if (t.problem || t.by !== 'bauta') continue;
        let sql: string;
        if (t.effect === 'delete') sql = `DELETE FROM ${from(t)} WHERE ${where(t)}`;
        else if (t.effect === 'set_null') sql = `UPDATE ${from(t)} SET ${ident(t.column)} = NULL WHERE ${where(t)}`;
        else {
          const sets = (t.mapping?.anonymise_columns ?? []).map((a) => `${ident(a)} = '${ERASED}'`);
          sql = `UPDATE ${from(t)} SET ${[...sets, `${ident(t.column)} = NULL`].join(', ')} WHERE ${where(t)}`;
        }
        const r = await c.query(sql, [id]);
        tableCounts.push({ table: `${t.schema}.${t.table}.${t.column}`, effect: t.effect, rows: r.rowCount ?? 0 });
      }
      for (const t of plan.tables.filter((x) => x.by === 'foreign_key'))
        tableCounts.push({ table: `${t.schema}.${t.table}.${t.column}`, effect: t.effect, rows: t.rows });
      summary.tables = tableCounts;
      // Stored files: the rows now (governance retention is bypassed, as an admin may), the files after commit.
      await c.query(`SELECT set_config('storage.bypass_governance', 'on', true)`);
      const objs = await c.query<{ id: string; bucket_id: string; name: string }>(
        `DELETE FROM storage.objects WHERE owner = $1 RETURNING id, bucket_id, name`,
        [id],
      );
      // Versioned buckets keep a deleted object as a version: those go too, with older versions.
      const vers = await c.query<{ id: string; bucket_id: string; name: string }>(
        `DELETE FROM storage.object_versions WHERE owner = $1 RETURNING id, bucket_id, name`,
        [id],
      );
      const versionIds = new Set(vers.rows.map((v) => v.id));
      removed.push(...vers.rows, ...objs.rows.filter((o) => !versionIds.has(o.id)));
      await c.query(`UPDATE storage.uploads SET owner = NULL WHERE owner = $1`, [id]);
      const buckets = await c.query(`UPDATE storage.buckets SET owner = NULL WHERE owner = $1`, [id]);
      summary.storage = { objects: objs.rowCount ?? 0, versions: vers.rowCount ?? 0, buckets: buckets.rowCount ?? 0 };
      // The auth trail keeps what happened and when, without who or from where. The trail is
      // append-only (0081); an erasure may replace exactly these, and the chain still verifies.
      await c.query(`SELECT set_config('bauta.auth_audit_erasure', 'on', true)`);
      const trail = await c.query(
        `UPDATE auth.audit_log_entries
            SET payload = json_build_object(
                  'actor_id', CASE WHEN payload->>'actor_id' = $1::text THEN '' ELSE payload->>'actor_id' END,
                  'actor_username', CASE WHEN payload->>'actor_id' = $1::text THEN '' ELSE payload->>'actor_username' END,
                  'actor_name', CASE WHEN payload->>'actor_id' = $1::text THEN '' ELSE payload->>'actor_name' END,
                  'actor_via_sso', false,
                  'action', payload->>'action',
                  'log_type', payload->>'log_type',
                  'traits', json_build_object('erasure_id', $2::text)),
                ip_address = CASE WHEN payload->>'actor_id' = $1::text THEN '' ELSE ip_address END
          WHERE payload->>'actor_id' = $1::text OR payload->'traits'->>'user_id' = $1::text`,
        [id, erasureId],
      );
      const imp = await c.query(`DELETE FROM auth.impersonations WHERE user_id = $1`, [id]);
      // Sessions end with the user row (each is recorded as revoked, so its access tokens stop at once).
      const sessions = await c.query(
        `SELECT count(DISTINCT family) AS n FROM auth.refresh_tokens WHERE user_id = $1 AND NOT revoked AND expires_at > now()`,
        [id],
      );
      const gone = await c.query(`DELETE FROM auth.users WHERE id = $1`, [id]);
      if (!gone.rowCount) throw new ApiError(404, 'User not found', 'user_not_found');
      // The revocation records name the user only to find their sessions; they are pruned anyway.
      await c.query(`UPDATE auth.session_revocations SET user_id = NULL WHERE user_id = $1`, [id]);
      summary.auth = {
        sessions_ended: Number(sessions.rows[0].n),
        identities: plan.auth.identities,
        factors: plan.auth.factors,
        passkeys: plan.auth.passkeys,
        impersonations: imp.rowCount ?? 0,
        audit_entries_redacted: trail.rowCount ?? 0,
      };
      await writeAuthAudit(c, this.ctx.cfg, undefined, {
        action: 'user_erased',
        logType: 'team',
        traits: { erasure_id: erasureId },
      });
      await c.query(`INSERT INTO bauta.erasures (id, status, summary, created_by) VALUES ($1, 'done', $2, $3)`, [
        erasureId,
        summary,
        createdBy,
      ]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      if (e instanceof ApiError) throw e;
      const err = e as { code?: string; message: string };
      if (err.code === 'SL423') throw new ApiError(409, err.message, 'object_locked');
      if (err.code === '23503')
        throw new ApiError(409, `A foreign key stops the erasure: ${err.message}`, 'erasure_blocked');
      throw e;
    } finally {
      c.release();
    }
    await this.ctx.jwt.revoked?.sync().catch(() => {});
    let fileErrors = 0;
    for (const f of removed) {
      try {
        await this.storage.discard(f.bucket_id, f.id, f.name);
      } catch (err) {
        fileErrors++;
        this.ctx.log.warn({ err, erasure: erasureId, bucket: f.bucket_id }, 'erasure: a stored file was not deleted');
      }
    }
    await this.ctx.db
      .query(`UPDATE bauta.erasures SET file_errors = $2, finished_at = now() WHERE id = $1`, [erasureId, fileErrors])
      .catch(() => {});
    return { erasure_id: erasureId, summary, file_errors: fileErrors };
  }
}

/** Members and tokens need every permission an action touches, not only the route's. */
function need(req: FastifyRequest, ...perms: Permission[]) {
  const actor = req.adminActor;
  if (!actor) return;
  for (const p of perms)
    if (!actor.permissions.has(p))
      throw new ApiError(403, `This credential lacks the ${p} permission`, 'insufficient_permission');
}

const isUserId = (id: string) => {
  if (!UUID.test(id)) throw new ApiError(404, 'User not found', 'user_not_found');
  return id;
};

const filename = (id: string, ext: string) =>
  `attachment; filename="user-${id}-${new Date().toISOString().slice(0, 10)}.${ext}"`;

/** Authentication → user → Export data / Erase user, the column mapping, and self-service export. */
export function dataSubjectRoutes(app: FastifyInstance, ctx: Ctx, storage: StorageEngine) {
  const ds = new DataSubjects(ctx, storage);

  app.get('/admin/v1/auth/users/:id/export', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = isUserId((req.params as { id: string }).id);
    const withFiles = (req.query as { files?: string }).files === 'true';
    if (withFiles) need(req, 'storage:read');
    const body = withFiles ? await ds.exportArchive(id) : await ds.export(id);
    // The record names the user (an export isn't an erasure); it says what was exported, not its contents.
    await audit(ctx, req, admin, 'user.export', id, { files: withFiles });
    reply.header('content-disposition', filename(id, withFiles ? 'tar' : 'json'));
    if (withFiles) return reply.type('application/x-tar').send(body);
    return reply.type('application/json').send(JSON.stringify(body, null, 2));
  });

  app.post('/admin/v1/auth/users/:id/erase', async (req, reply) => {
    const admin = await requireService(ctx, req);
    need(req, 'users:write', 'storage:write');
    const id = isUserId((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { dry_run?: unknown; confirm?: unknown; fingerprint?: unknown };
    const plan = await ds.plan(id);
    if (b.dry_run === true) return plan;
    if (typeof b.fingerprint !== 'string' || !b.fingerprint)
      throw new ApiError(400, 'Run a dry run first and pass its fingerprint', 'dry_run_required');
    if (b.fingerprint !== plan.fingerprint)
      throw new ApiError(409, 'The data changed since the dry run: review the new plan', 'plan_changed');
    if (typeof b.confirm !== 'string' || b.confirm.trim() !== plan.confirm_with)
      throw new ApiError(400, `Type ${plan.confirm_with} to confirm`, 'confirmation_mismatch');
    if (plan.blockers.length)
      throw new ApiError(409, `Erasure can't run yet: ${plan.blockers.join('; ')}`, 'erasure_blocked');
    const createdBy = String(admin.actor ?? admin.sub ?? admin.role);
    const out = await ds.erase(id, plan, createdBy);
    // No user id or email: the erasure id and counts only.
    await audit(ctx, req, admin, 'user.erase', out.erasure_id, out.summary);
    return reply.code(200).send(out);
  });

  app.get('/admin/v1/auth/erasures', async (req) => {
    await requireService(ctx, req);
    return (
      await ctx.db.query(
        `SELECT id, status, summary, file_errors, created_by, started_at, finished_at
           FROM bauta.erasures ORDER BY started_at DESC LIMIT 100`,
      )
    ).rows;
  });

  app.get('/admin/v1/auth/data-subject/columns', async (req) => {
    await requireService(ctx, req);
    return { columns: await targets(ctx.db), self_export: ctx.cfg.auth.selfExport };
  });

  /** Replace the saved mapping (the whole list: what isn't in it is no longer mapped). */
  app.put('/admin/v1/auth/data-subject/columns', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { columns?: unknown };
    if (!Array.isArray(b.columns) || b.columns.length > 500)
      throw new ApiError(400, 'columns must be a list (at most 500)');
    const rows: ColumnMapping[] = b.columns.map((raw, i) => {
      const m = (raw ?? {}) as Record<string, unknown>;
      const str = (k: string) => {
        if (typeof m[k] !== 'string' || !m[k] || (m[k] as string).length > 63)
          throw new ApiError(400, `columns[${i}].${k} is required`);
        return m[k] as string;
      };
      const action = m.action as ColumnAction;
      if (!ACTIONS.includes(action))
        throw new ApiError(400, `columns[${i}].action must be one of ${ACTIONS.join(', ')}`);
      const anon = m.anonymise_columns ?? [];
      if (!Array.isArray(anon) || anon.some((a) => typeof a !== 'string' || !a || a.length > 63))
        throw new ApiError(400, `columns[${i}].anonymise_columns must be a list of column names`);
      if (action === 'anonymise' && !anon.length)
        throw new ApiError(400, `columns[${i}]: choose the text columns to anonymise`);
      if (m.note !== undefined && m.note !== null && (typeof m.note !== 'string' || m.note.length > 500))
        throw new ApiError(400, `columns[${i}].note must be text (at most 500 characters)`);
      const schema = str('table_schema');
      if (internal(schema)) throw new ApiError(400, `${schema} is managed by BautaBase; its columns can't be mapped`);
      return {
        table_schema: schema,
        table_name: str('table_name'),
        column_name: str('column_name'),
        action,
        anonymise_columns: action === 'anonymise' ? (anon as string[]) : [],
        note: (m.note as string | undefined) || null,
      };
    });
    // Check each column exists and can hold a user id before anything is saved.
    for (const r of rows) {
      const t = await ctx.db.query<{ type: string }>(
        `SELECT format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
          WHERE a.attrelid = to_regclass(format('%I.%I', $1::text, $2::text)) AND a.attname = $3 AND a.attnum > 0 AND NOT a.attisdropped`,
        [r.table_schema, r.table_name, r.column_name],
      );
      if (!t.rowCount)
        throw new ApiError(400, `No column ${r.table_schema}.${r.table_name}.${r.column_name}`, 'unknown_column');
      if (!ID_TYPE.test(t.rows[0].type))
        throw new ApiError(400, `${r.column_name} is ${t.rows[0].type}: a user id column is uuid or text`);
    }
    const c = await ctx.db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`DELETE FROM bauta.data_subject_columns`);
      for (const r of rows)
        await c.query(
          `INSERT INTO bauta.data_subject_columns
             (table_schema, table_name, column_name, action, anonymise_columns, note, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (table_schema, table_name, column_name) DO UPDATE
             SET action = EXCLUDED.action, anonymise_columns = EXCLUDED.anonymise_columns, note = EXCLUDED.note`,
          [
            r.table_schema,
            r.table_name,
            r.column_name,
            r.action,
            r.anonymise_columns,
            r.note,
            String(admin.actor ?? admin.sub ?? admin.role),
          ],
        );
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await audit(ctx, req, admin, 'auth.data_subject_columns', null, { columns: rows.length });
    return { columns: await targets(ctx.db), self_export: ctx.cfg.auth.selfExport };
  });

  /** Self-service: a signed-in user downloads their own data (AUTH_SELF_EXPORT, off by default). */
  app.get('/auth/v1/user/export', async (req, reply) => {
    if (!ctx.cfg.auth.selfExport) throw new ApiError(404, 'Self-service export is not enabled', 'feature_disabled');
    const c = await requireUser(ctx, req);
    await ctx.auth.risk?.sensitive(req, c, 'data_export');
    const hours = ctx.cfg.auth.selfExportIntervalHours;
    const ok = await ctx.db.query(
      `INSERT INTO bauta.self_exports (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO UPDATE SET last_at = now()
         WHERE bauta.self_exports.last_at < now() - make_interval(hours => $2)
       RETURNING last_at`,
      [c.sub, hours],
    );
    if (!ok.rowCount)
      throw new ApiError(429, `You can download your data once every ${hours} hours`, 'over_request_rate_limit');
    const doc = await ds.export(c.sub);
    reply.header('content-disposition', filename(c.sub, 'json'));
    return reply.type('application/json').send(JSON.stringify(doc, null, 2));
  });
}
