import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit, type Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { ROLES, customRoleNames } from './access.js';
import type { MemberService } from './members.js';

/**
 * SCIM 2.0 (RFC 7643, 7644) provisioning (M6.15, D-9). An identity provider (Okta, Entra ID,
 * OneLogin, JumpCloud...) keeps BautaBase's people in step with its directory:
 *
 * - /scim/v2: the project's users (auth.users). Groups become `app_metadata.groups`, in every
 *   access token, so RLS policies can use them.
 * - /admin/scim/v2: Studio members (bauta.admin_members). Groups map to roles through mappings an
 *   owner sets in Studio; the identity provider never picks a role, can't make an owner, and can't
 *   change or remove an owner. New members start as invited and become active at their first
 *   single sign-on.
 *
 * Each base takes only its own bearer tokens (bauta.scim_tokens, kept as SHA-256 hashes).
 */

export type Target = 'users' | 'members';
const BASE: Record<Target, string> = { users: '/scim/v2', members: '/admin/scim/v2' };
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const TOKEN_PREFIX = 'bauta_scim_';
const MAX_PAGE = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: string,
  ) {
    super(message);
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : undefined);

// ------------------------------------------------------------------ filters

/** `attr eq "value"` (the filters identity providers send to find an existing account). */
export function parseFilter(filter: unknown, allowed: string[]): { attr: string; value: string } | null {
  if (filter === undefined || filter === '') return null;
  const m = /^\s*([A-Za-z.]+)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(String(filter));
  if (!m) throw new ScimError(400, 'Only "<attribute> eq \\"value\\"" filters are supported', 'invalidFilter');
  const attr = allowed.find((a) => a.toLowerCase() === m[1].toLowerCase());
  if (!attr) throw new ScimError(400, `Filtering on ${m[1]} is not supported`, 'invalidFilter');
  return { attr, value: m[2].replace(/\\(.)/g, '$1') };
}

function page(q: Record<string, unknown>) {
  const start = Math.max(1, Math.trunc(Number(q.startIndex ?? 1)) || 1);
  const raw = q.count === undefined ? 100 : Math.trunc(Number(q.count));
  const count = Math.min(MAX_PAGE, Math.max(0, Number.isFinite(raw) ? raw : 100));
  return { start, count };
}

// ------------------------------------------------------------------ user fields from SCIM

interface UserInput {
  userName?: string;
  externalId?: string | null;
  givenName?: string | null;
  familyName?: string | null;
  formatted?: string | null;
  displayName?: string | null;
  active?: boolean;
}

const str = (v: unknown, what: string, max = 500): string | null => {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string' || v.length > max) throw new ScimError(400, `${what} must be a string`, 'invalidValue');
  return v;
};

function primaryEmail(emails: unknown): string | undefined {
  if (!Array.isArray(emails)) return undefined;
  const list = emails as { value?: unknown; primary?: unknown }[];
  const e = list.find((x) => x?.primary === true) ?? list[0];
  return typeof e?.value === 'string' ? e.value : undefined;
}

/** A whole resource (POST, PUT). */
function userFromResource(b: Record<string, unknown>): UserInput {
  const name = (b.name ?? {}) as Record<string, unknown>;
  const userName = str(b.userName, 'userName') ?? primaryEmail(b.emails);
  const out: UserInput = {
    userName: userName ?? undefined,
    externalId: str(b.externalId, 'externalId'),
    givenName: str(name.givenName, 'name.givenName', 200),
    familyName: str(name.familyName, 'name.familyName', 200),
    formatted: str(name.formatted, 'name.formatted', 200),
    displayName: str(b.displayName, 'displayName', 200),
  };
  if (b.active !== undefined) out.active = asBool(b.active);
  return out;
}

/** Some identity providers send "False" for false. */
function asBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && /^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  throw new ScimError(400, 'active must be true or false', 'invalidValue');
}

/** PATCH operations on a user (RFC 7644 3.5.2): the paths identity providers use. */
function userFromPatch(ops: { op: string; path?: string; value?: unknown }[]): UserInput {
  const out: UserInput = {};
  const set = (path: string, value: unknown, remove: boolean) => {
    const p = path.replace(/^urn:ietf:params:scim:schemas:core:2\.0:User:/i, '').toLowerCase();
    const v = remove ? null : value;
    if (p === 'active') out.active = remove ? false : asBool(v);
    else if (p === 'username') out.userName = str(v, 'userName') ?? undefined;
    else if (p === 'externalid') out.externalId = str(v, 'externalId');
    else if (p === 'displayname') out.displayName = str(v, 'displayName', 200);
    else if (p === 'name.givenname') out.givenName = str(v, 'name.givenName', 200);
    else if (p === 'name.familyname') out.familyName = str(v, 'name.familyName', 200);
    else if (p === 'name.formatted') out.formatted = str(v, 'name.formatted', 200);
    else if (p === 'name' && v && typeof v === 'object') {
      const n = v as Record<string, unknown>;
      if ('givenName' in n) out.givenName = str(n.givenName, 'name.givenName', 200);
      if ('familyName' in n) out.familyName = str(n.familyName, 'name.familyName', 200);
      if ('formatted' in n) out.formatted = str(n.formatted, 'name.formatted', 200);
    } else if (p === 'emails' || /^emails\[.*\]\.value$/.test(p) || p === 'emails.value') {
      const e = Array.isArray(v) ? primaryEmail(v) : typeof v === 'string' ? v : undefined;
      if (e) out.userName = e;
    } else throw new ScimError(400, `Changing ${path} is not supported`, 'invalidPath');
  };
  for (const o of ops) {
    const op = String(o.op ?? '').toLowerCase();
    if (!['add', 'replace', 'remove'].includes(op)) throw new ScimError(400, `Unknown op ${o.op}`, 'invalidSyntax');
    if (o.path) set(o.path, o.value, op === 'remove');
    else if (o.value && typeof o.value === 'object' && op !== 'remove')
      for (const [k, v] of Object.entries(o.value as Record<string, unknown>))
        if (k !== 'schemas') set(k, v, false);
        else throw new ScimError(400, 'A patch without a path needs an object value', 'invalidSyntax');
  }
  return out;
}

function checkEmail(e: string | undefined) {
  if (!e || !EMAIL.test(e)) throw new ScimError(400, 'userName must be an email address', 'invalidValue');
  return e.toLowerCase();
}

// ------------------------------------------------------------------ the stores

interface Row {
  id: string;
  email: string;
  given_name: string | null;
  family_name: string | null;
  formatted: string | null;
  display_name: string | null;
  active: boolean;
  role?: string;
  status?: string;
  external_id: string | null;
  created_at: Date;
  updated_at: Date | null;
}

/** People of one target: auth.users or bauta.admin_members, in the same shape. */
const SELECT: Record<Target, string> = {
  users: `SELECT u.id, u.email, u.user_metadata->>'given_name' AS given_name, u.user_metadata->>'family_name' AS family_name,
                 u.user_metadata->>'full_name' AS formatted, u.user_metadata->>'display_name' AS display_name,
                 NOT (u.banned_until IS NOT NULL AND u.banned_until > now()) AS active,
                 i.external_id, u.created_at, u.updated_at
            FROM auth.users u LEFT JOIN bauta.scim_identities i ON i.target = 'users' AND i.local_id = u.id
           WHERE u.email IS NOT NULL AND NOT u.is_anonymous`,
  members: `SELECT m.id, m.email, NULL AS given_name, NULL AS family_name, m.name AS formatted, m.name AS display_name,
                   m.status <> 'disabled' AS active, m.role, m.status, i.external_id, m.created_at, NULL::timestamptz AS updated_at
              FROM bauta.admin_members m LEFT JOIN bauta.scim_identities i ON i.target = 'members' AND i.local_id = m.id
             WHERE true`,
};

export function scimRoutes(app: FastifyInstance, ctx: Ctx, members: MemberService) {
  const { db } = ctx;
  // SCIM clients send application/scim+json.
  if (!app.hasContentTypeParser('application/scim+json'))
    app.addContentTypeParser(
      'application/scim+json',
      { parseAs: 'string', bodyLimit: 1024 * 1024 },
      (_req, b, done) => {
        try {
          done(null, b ? JSON.parse(String(b)) : {});
        } catch {
          done(new ScimError(400, 'The body is not JSON', 'invalidSyntax'), undefined);
        }
      },
    );

  const tx = async <T>(fn: (c: pg.PoolClient) => Promise<T>) => {
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  };

  /** The bearer token, which must be a live token for this base. */
  async function authorize(req: FastifyRequest, target: Target): Promise<Claims> {
    const h = String(req.headers.authorization ?? '');
    const token = /^Bearer\s+(\S+)$/i.exec(h)?.[1] ?? '';
    if (!token.startsWith(TOKEN_PREFIX)) throw new ScimError(401, 'A SCIM token is required (Authorization: Bearer)');
    const hash = sha256(token);
    const r = await db.query<{ id: string; target: Target; token_hash: string }>(
      `UPDATE bauta.scim_tokens SET last_used_at = now()
        WHERE token_hash = $1 AND revoked_at IS NULL RETURNING id, target, token_hash`,
      [hash],
    );
    const t = r.rows[0];
    if (!t || !timingSafeEqual(Buffer.from(t.token_hash), Buffer.from(hash)))
      throw new ScimError(401, 'This SCIM token is not valid');
    if (t.target !== target)
      throw new ScimError(403, `This token provisions ${t.target}: use ${BASE[t.target]}`, 'invalidToken');
    return { role: 'service_role', actor: `scim:${t.id}` };
  }

  // ------------------------------------------------------------------ resources

  const location = (req: FastifyRequest, target: Target, kind: 'Users' | 'Groups', id: string) =>
    `${ctx.cfg.auth.externalUrl.replace(/\/auth\/v1$/, '')}${BASE[target]}/${kind}/${id}`;

  async function groupsOf(target: Target, ids: string[]) {
    if (!ids.length) return new Map<string, { value: string; display: string }[]>();
    const r = await db.query<{ local_id: string; id: string; display_name: string }>(
      `SELECT gm.local_id, g.id, g.display_name FROM bauta.scim_group_members gm JOIN bauta.scim_groups g ON g.id = gm.group_id
        WHERE g.target = $1 AND gm.local_id = ANY($2::uuid[]) ORDER BY g.display_name`,
      [target, ids],
    );
    const out = new Map<string, { value: string; display: string }[]>();
    for (const x of r.rows)
      out.set(x.local_id, [...(out.get(x.local_id) ?? []), { value: x.id, display: x.display_name }]);
    return out;
  }

  function userResource(req: FastifyRequest, target: Target, u: Row, groups: { value: string; display: string }[]) {
    return {
      schemas: [USER],
      id: u.id,
      ...(u.external_id && { externalId: u.external_id }),
      userName: u.email,
      name: {
        ...(u.formatted && { formatted: u.formatted }),
        ...(u.given_name && { givenName: u.given_name }),
        ...(u.family_name && { familyName: u.family_name }),
      },
      ...(u.display_name && { displayName: u.display_name }),
      emails: [{ value: u.email, primary: true, type: 'work' }],
      active: u.active,
      groups,
      // Read-only: a member's role comes from the group mappings.
      ...(target === 'members' && { roles: [{ value: u.role, primary: true }] }),
      meta: {
        resourceType: 'User',
        created: iso(u.created_at),
        lastModified: iso(u.updated_at ?? u.created_at),
        location: location(req, target, 'Users', u.id),
      },
    };
  }

  async function getUser(target: Target, id: string, c: pg.ClientBase | typeof db = db): Promise<Row> {
    if (!UUID.test(id)) throw new ScimError(404, 'No such user');
    const alias = target === 'users' ? 'u' : 'm';
    const r = await (c as pg.ClientBase).query<Row>(`${SELECT[target]} AND ${alias}.id = $1`, [id]);
    if (!r.rows[0]) throw new ScimError(404, 'No such user');
    return r.rows[0];
  }

  async function setExternalId(c: pg.ClientBase, target: Target, id: string, externalId: string | null | undefined) {
    if (externalId === undefined) return;
    if (externalId === null)
      await c.query(`DELETE FROM bauta.scim_identities WHERE target = $1 AND local_id = $2`, [target, id]);
    else
      await c.query(
        `INSERT INTO bauta.scim_identities (target, local_id, external_id) VALUES ($1, $2, $3)
         ON CONFLICT (target, local_id) DO UPDATE SET external_id = excluded.external_id`,
        [target, id, externalId],
      );
  }

  /** Members' roles from their groups: the mapping with the lowest precedence, else '*', else read_only. */
  async function roleFor(c: pg.ClientBase, memberId: string): Promise<string> {
    const r = await c.query<{ role: string }>(
      `SELECT rm.role FROM bauta.scim_role_mappings rm
        WHERE rm.group_name = '*' OR rm.group_name IN (
          SELECT g.display_name FROM bauta.scim_group_members gm JOIN bauta.scim_groups g ON g.id = gm.group_id
           WHERE g.target = 'members' AND gm.local_id = $1)
        ORDER BY (rm.group_name = '*'), rm.precedence, rm.group_name LIMIT 1`,
      [memberId],
    );
    return r.rows[0]?.role ?? 'read_only';
  }

  /** After group changes: users get app_metadata.groups; members get their mapped role. */
  async function syncPeople(c: pg.ClientBase, target: Target, ids: string[]) {
    const changed: string[] = [];
    for (const id of new Set(ids)) {
      if (target === 'users') {
        await c.query(
          `UPDATE auth.users SET app_metadata = jsonb_set(coalesce(app_metadata, '{}'), '{groups}', coalesce((
             SELECT jsonb_agg(g.display_name ORDER BY g.display_name) FROM bauta.scim_group_members gm
               JOIN bauta.scim_groups g ON g.id = gm.group_id WHERE g.target = 'users' AND gm.local_id = $1), '[]'::jsonb)),
             updated_at = now()
           WHERE id = $1`,
          [id],
        );
        continue;
      }
      const m = (await c.query(`SELECT role FROM bauta.admin_members WHERE id = $1`, [id])).rows[0];
      if (!m || m.role === 'owner') continue;
      const role = await roleFor(c, id);
      if (role !== m.role) {
        await c.query(`UPDATE bauta.admin_members SET role = $2 WHERE id = $1`, [id, role]);
        changed.push(id);
      }
    }
    return changed;
  }

  /** Users: banned sessions end everywhere. Members: their Studio sessions end. */
  async function endSessions(target: Target, ids: string[]) {
    if (!ids.length) return;
    if (target === 'users') {
      await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = ANY($1::uuid[]) AND NOT revoked`, [
        ids,
      ]);
      await ctx.jwt.revoked?.sync().catch(() => {});
    } else for (const id of ids) await members.externalChange(id);
  }

  const ownerGuard = (u: Row) => {
    if (u.role === 'owner') throw new ScimError(403, 'Owners are managed in Studio, not by SCIM', 'mutability');
  };

  async function writeUser(target: Target, id: string | null, input: UserInput, replace: boolean) {
    const email = input.userName !== undefined ? checkEmail(input.userName) : undefined;
    return tx(async (c) => {
      let localId = id;
      let ended = false;
      if (!localId) {
        if (!email) throw new ScimError(400, 'userName is required', 'invalidValue');
        if (target === 'users') {
          const r = await c
            .query(
              `INSERT INTO auth.users (email, email_confirmed_at, user_metadata, app_metadata)
               VALUES ($1, now(), $2, $3) RETURNING id`,
              [
                email,
                JSON.stringify(
                  Object.fromEntries(
                    Object.entries({
                      given_name: input.givenName,
                      family_name: input.familyName,
                      full_name:
                        input.formatted ?? ([input.givenName, input.familyName].filter(Boolean).join(' ') || null),
                      display_name: input.displayName,
                    }).filter(([, v]) => v),
                  ),
                ),
                JSON.stringify({ provider: 'scim', providers: ['scim'], groups: [] }),
              ],
            )
            .catch(uniqueness);
          localId = r.rows[0].id;
        } else {
          const r = await c
            .query(
              `INSERT INTO bauta.admin_members (email, name, role, status, invited_by) VALUES ($1, $2, 'read_only', 'invited', 'scim')
               RETURNING id`,
              [email, input.displayName ?? input.formatted ?? null],
            )
            .catch(uniqueness);
          localId = r.rows[0].id;
          await c.query(`UPDATE bauta.admin_members SET role = $2 WHERE id = $1`, [
            localId,
            await roleFor(c, localId!),
          ]);
        }
      } else {
        const cur = await getUser(target, localId, c);
        ownerGuard(cur);
        if (target === 'users') {
          const meta: Record<string, string | null | undefined> = {
            given_name: input.givenName,
            family_name: input.familyName,
            full_name: input.formatted,
            display_name: input.displayName,
          };
          const keep = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined));
          await c
            .query(
              `UPDATE auth.users SET email = coalesce($2, email),
                      user_metadata = ${replace ? `(coalesce(user_metadata, '{}') - 'given_name' - 'family_name' - 'full_name' - 'display_name')` : `coalesce(user_metadata, '{}')`} || jsonb_strip_nulls($3::jsonb),
                      updated_at = now()
                WHERE id = $1`,
              [localId, email ?? null, JSON.stringify(keep)],
            )
            .catch(uniqueness);
        } else {
          const name = input.displayName ?? input.formatted;
          await c
            .query(
              `UPDATE bauta.admin_members SET email = coalesce($2, email), name = ${name === undefined ? 'name' : '$3'} WHERE id = $1`,
              name === undefined ? [localId, email ?? null] : [localId, email ?? null, name],
            )
            .catch(uniqueness);
          if (email && email !== cur.email) ended = true;
        }
      }
      await setExternalId(c, target, localId!, input.externalId);
      if (replace && input.active === undefined) input.active = true;
      if (input.active !== undefined) {
        if (target === 'users') {
          // Deactivated is banned for good; activating lifts only that ban, never one an
          // administrator set for a while.
          await c.query(
            input.active
              ? `UPDATE auth.users SET banned_until = NULL, updated_at = now() WHERE id = $1 AND banned_until = 'infinity'`
              : `UPDATE auth.users SET banned_until = 'infinity', updated_at = now() WHERE id = $1`,
            [localId],
          );
          if (!input.active) ended = true;
        } else {
          const cur = await getUser(target, localId!, c);
          if (!input.active && cur.status !== 'disabled') {
            await c.query(
              `UPDATE bauta.admin_members SET status = 'disabled', invite_token_hash = NULL WHERE id = $1`,
              [localId],
            );
            ended = true;
          } else if (input.active && cur.status === 'disabled') {
            // Back to active if they have signed in before, else invited again (first SSO sign-in).
            await c.query(
              `UPDATE bauta.admin_members SET status = CASE WHEN password_hash IS NOT NULL OR sso_subject IS NOT NULL
                       THEN 'active' ELSE 'invited' END WHERE id = $1`,
              [localId],
            );
          }
        }
      }
      return { id: localId!, ended };
    });
  }

  const uniqueness = (e: { code?: string }): never => {
    if (e.code === '23505') throw new ScimError(409, 'A user with this userName exists', 'uniqueness');
    throw e;
  };

  // ------------------------------------------------------------------ groups

  interface GroupRow {
    id: string;
    display_name: string;
    external_id: string | null;
    created_at: Date;
    updated_at: Date;
  }

  async function getGroup(target: Target, id: string): Promise<GroupRow> {
    if (!UUID.test(id)) throw new ScimError(404, 'No such group');
    const r = await db.query<GroupRow>(`SELECT * FROM bauta.scim_groups WHERE target = $1 AND id = $2`, [target, id]);
    if (!r.rows[0]) throw new ScimError(404, 'No such group');
    return r.rows[0];
  }

  async function groupResource(req: FastifyRequest, target: Target, g: GroupRow, withMembers = true) {
    const m = withMembers
      ? (
          await db.query<{ local_id: string; email: string }>(
            target === 'users'
              ? `SELECT gm.local_id, u.email FROM bauta.scim_group_members gm JOIN auth.users u ON u.id = gm.local_id WHERE gm.group_id = $1 ORDER BY u.email`
              : `SELECT gm.local_id, m.email FROM bauta.scim_group_members gm JOIN bauta.admin_members m ON m.id = gm.local_id WHERE gm.group_id = $1 ORDER BY m.email`,
            [g.id],
          )
        ).rows
      : [];
    return {
      schemas: [GROUP],
      id: g.id,
      displayName: g.display_name,
      ...(g.external_id && { externalId: g.external_id }),
      ...(withMembers && {
        members: m.map((x) => ({
          value: x.local_id,
          display: x.email,
          $ref: location(req, target, 'Users', x.local_id),
        })),
      }),
      meta: {
        resourceType: 'Group',
        created: iso(g.created_at),
        lastModified: iso(g.updated_at),
        location: location(req, target, 'Groups', g.id),
      },
    };
  }

  const memberIds = (v: unknown): string[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw new ScimError(400, 'members must be a list', 'invalidValue');
    return v.map((x) => {
      const id = (x as { value?: unknown })?.value;
      if (typeof id !== 'string' || !UUID.test(id))
        throw new ScimError(400, 'A member value must be a user id', 'invalidValue');
      return id;
    });
  };

  /** People must exist in this target before they join one of its groups. */
  async function checkPeople(c: pg.ClientBase, target: Target, ids: string[]) {
    if (!ids.length) return;
    const table = target === 'users' ? 'auth.users' : 'bauta.admin_members';
    const r = await c.query(`SELECT id FROM ${table} WHERE id = ANY($1::uuid[])`, [ids]);
    if (r.rowCount !== new Set(ids).size) throw new ScimError(400, 'A member is not a known user', 'invalidValue');
  }

  async function membersOf(c: pg.ClientBase, groupId: string): Promise<string[]> {
    return (await c.query(`SELECT local_id FROM bauta.scim_group_members WHERE group_id = $1`, [groupId])).rows.map(
      (r) => r.local_id,
    );
  }

  // ------------------------------------------------------------------ routes

  const send = (reply: FastifyReply, status: number, body: unknown) =>
    reply.code(status).header('content-type', 'application/scim+json; charset=utf-8').send(body);

  const handle =
    (target: Target, fn: (req: FastifyRequest, reply: FastifyReply, actor: Claims) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const actor = await authorize(req, target);
        return await fn(req, reply, actor);
      } catch (e) {
        const err =
          e instanceof ScimError
            ? e
            : e instanceof ApiError
              ? new ScimError(e.status, e.message)
              : (req.log.error(e), new ScimError(500, 'Internal error'));
        return send(reply, err.status, {
          schemas: [ERROR],
          status: String(err.status),
          detail: err.message,
          ...(err.scimType && { scimType: err.scimType }),
        });
      }
    };

  const body = (req: FastifyRequest) =>
    req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
  const patchOps = (req: FastifyRequest) => {
    const b = body(req);
    if (Array.isArray(b.schemas) && !b.schemas.includes(PATCH))
      throw new ScimError(400, `A patch has the schema ${PATCH}`, 'invalidSyntax');
    if (!Array.isArray(b.Operations) || !b.Operations.length || b.Operations.length > 100)
      throw new ScimError(400, 'Operations must list 1 to 100 operations', 'invalidSyntax');
    return b.Operations as { op: string; path?: string; value?: unknown }[];
  };

  for (const target of ['users', 'members'] as Target[]) {
    const base = BASE[target];
    app.get(
      `${base}/ServiceProviderConfig`,
      handle(target, async (_req, reply) =>
        send(reply, 200, {
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
          documentationUri: 'https://bautabase.no/docs/access#provisioning-scim',
          patch: { supported: true },
          bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
          filter: { supported: true, maxResults: MAX_PAGE },
          changePassword: { supported: false },
          sort: { supported: false },
          etag: { supported: false },
          authenticationSchemes: [
            {
              type: 'oauthbearertoken',
              name: 'Bearer token',
              description: 'A SCIM token made in Studio',
              primary: true,
            },
          ],
        }),
      ),
    );
    app.get(
      `${base}/ResourceTypes`,
      handle(target, async (_req, reply) =>
        send(reply, 200, {
          schemas: [LIST],
          totalResults: 2,
          Resources: [
            {
              schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
              id: 'User',
              name: 'User',
              endpoint: '/Users',
              schema: USER,
            },
            {
              schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
              id: 'Group',
              name: 'Group',
              endpoint: '/Groups',
              schema: GROUP,
            },
          ],
        }),
      ),
    );
    app.get(
      `${base}/Schemas`,
      handle(target, async (_req, reply) =>
        send(reply, 200, {
          schemas: [LIST],
          totalResults: 2,
          Resources: [
            {
              id: USER,
              name: 'User',
              attributes: ['userName', 'name', 'displayName', 'emails', 'active', 'externalId', 'groups'].map(
                (name) => ({ name }),
              ),
            },
            {
              id: GROUP,
              name: 'Group',
              attributes: ['displayName', 'members', 'externalId'].map((name) => ({ name })),
            },
          ],
        }),
      ),
    );

    // Users
    app.get(
      `${base}/Users`,
      handle(target, async (req, reply) => {
        const q = req.query as Record<string, unknown>;
        const f = parseFilter(q.filter, ['userName', 'externalId', 'emails.value', 'emails']);
        const { start, count } = page(q);
        const alias = target === 'users' ? 'u' : 'm';
        const where = !f ? '' : f.attr === 'externalId' ? ` AND i.external_id = $1` : ` AND ${alias}.email = lower($1)`;
        const args = f ? [f.value] : [];
        const total = (await db.query(`SELECT count(*)::int AS n FROM (${SELECT[target]}${where}) x`, args)).rows[0].n;
        const rows = (
          await db.query<Row>(
            `${SELECT[target]}${where} ORDER BY ${alias}.created_at, ${alias}.id LIMIT ${count} OFFSET ${start - 1}`,
            args,
          )
        ).rows;
        const groups = await groupsOf(
          target,
          rows.map((r) => r.id),
        );
        return send(reply, 200, {
          schemas: [LIST],
          totalResults: total,
          startIndex: start,
          itemsPerPage: rows.length,
          Resources: rows.map((r) => userResource(req, target, r, groups.get(r.id) ?? [])),
        });
      }),
    );
    app.get(
      `${base}/Users/:id`,
      handle(target, async (req, reply) => {
        const u = await getUser(target, (req.params as { id: string }).id);
        return send(reply, 200, userResource(req, target, u, (await groupsOf(target, [u.id])).get(u.id) ?? []));
      }),
    );
    const respondUser = async (req: FastifyRequest, reply: FastifyReply, status: number, id: string) => {
      const u = await getUser(target, id);
      return send(reply, status, userResource(req, target, u, (await groupsOf(target, [id])).get(id) ?? []));
    };
    app.post(
      `${base}/Users`,
      handle(target, async (req, reply, actor) => {
        const { id, ended } = await writeUser(target, null, userFromResource(body(req)), false);
        if (ended) await endSessions(target, [id]);
        await audit(ctx, req, actor, `scim.${target}.create`, id, {});
        return respondUser(req, reply, 201, id);
      }),
    );
    app.put(
      `${base}/Users/:id`,
      handle(target, async (req, reply, actor) => {
        const { id, ended } = await writeUser(
          target,
          (req.params as { id: string }).id,
          userFromResource(body(req)),
          true,
        );
        if (ended) await endSessions(target, [id]);
        await audit(ctx, req, actor, `scim.${target}.replace`, id, {});
        return respondUser(req, reply, 200, id);
      }),
    );
    app.patch(
      `${base}/Users/:id`,
      handle(target, async (req, reply, actor) => {
        const input = userFromPatch(patchOps(req));
        const { id, ended } = await writeUser(target, (req.params as { id: string }).id, input, false);
        if (ended) await endSessions(target, [id]);
        await audit(ctx, req, actor, `scim.${target}.update`, id, {
          fields: Object.keys(input),
          ...(input.active !== undefined && { active: input.active }),
        });
        return respondUser(req, reply, 200, id);
      }),
    );
    app.delete(
      `${base}/Users/:id`,
      handle(target, async (req, reply, actor) => {
        const u = await getUser(target, (req.params as { id: string }).id);
        ownerGuard(u);
        if (target === 'members') await members.externalChange(u.id);
        await tx(async (c) => {
          await c.query(`DELETE FROM bauta.scim_group_members WHERE local_id = $1`, [u.id]);
          await c.query(`DELETE FROM bauta.scim_identities WHERE target = $1 AND local_id = $2`, [target, u.id]);
          await c.query(
            target === 'users'
              ? `DELETE FROM auth.users WHERE id = $1`
              : `DELETE FROM bauta.admin_members WHERE id = $1`,
            [u.id],
          );
        });
        if (target === 'users') await ctx.jwt.revoked?.sync().catch(() => {});
        await audit(ctx, req, actor, `scim.${target}.delete`, u.id, { email: u.email });
        return reply.code(204).send();
      }),
    );

    // Groups
    app.get(
      `${base}/Groups`,
      handle(target, async (req, reply) => {
        const q = req.query as Record<string, unknown>;
        const f = parseFilter(q.filter, ['displayName', 'externalId']);
        const { start, count } = page(q);
        const where = f ? (f.attr === 'displayName' ? ` AND display_name = $2` : ` AND external_id = $2`) : '';
        const args = f ? [target, f.value] : [target];
        const total = (
          await db.query(`SELECT count(*)::int AS n FROM bauta.scim_groups WHERE target = $1${where}`, args)
        ).rows[0].n;
        const rows = (
          await db.query<GroupRow>(
            `SELECT * FROM bauta.scim_groups WHERE target = $1${where} ORDER BY display_name LIMIT ${count} OFFSET ${start - 1}`,
            args,
          )
        ).rows;
        const withMembers = !/\bmembers\b/i.test(String(q.excludedAttributes ?? ''));
        return send(reply, 200, {
          schemas: [LIST],
          totalResults: total,
          startIndex: start,
          itemsPerPage: rows.length,
          Resources: await Promise.all(rows.map((g) => groupResource(req, target, g, withMembers))),
        });
      }),
    );
    app.get(
      `${base}/Groups/:id`,
      handle(target, async (req, reply) =>
        send(reply, 200, await groupResource(req, target, await getGroup(target, (req.params as { id: string }).id))),
      ),
    );

    /** Replace a group's name and members; returns the people whose groups changed. */
    async function saveGroup(
      c: pg.ClientBase,
      id: string | null,
      g: { displayName?: string | null; externalId?: string | null; add?: string[]; remove?: string[]; set?: string[] },
    ) {
      let groupId = id;
      if (!groupId) {
        if (!g.displayName) throw new ScimError(400, 'displayName is required', 'invalidValue');
        const r = await c
          .query(`INSERT INTO bauta.scim_groups (target, display_name, external_id) VALUES ($1, $2, $3) RETURNING id`, [
            target,
            g.displayName,
            g.externalId ?? null,
          ])
          .catch((e) => {
            if (e.code === '23505') throw new ScimError(409, 'A group with this displayName exists', 'uniqueness');
            throw e;
          });
        groupId = r.rows[0].id;
      } else if (g.displayName !== undefined || g.externalId !== undefined) {
        if (g.displayName === null) throw new ScimError(400, 'displayName is required', 'invalidValue');
        await c
          .query(
            `UPDATE bauta.scim_groups SET display_name = coalesce($2, display_name),
                    external_id = CASE WHEN $4 THEN $3 ELSE external_id END, updated_at = now() WHERE id = $1`,
            [groupId, g.displayName ?? null, g.externalId ?? null, g.externalId !== undefined],
          )
          .catch((e) => {
            if (e.code === '23505') throw new ScimError(409, 'A group with this displayName exists', 'uniqueness');
            throw e;
          });
      }
      const before = await membersOf(c, groupId!);
      let after = new Set(before);
      if (g.set) after = new Set(g.set);
      for (const x of g.add ?? []) after.add(x);
      for (const x of g.remove ?? []) after.delete(x);
      await checkPeople(
        c,
        target,
        [...after].filter((x) => !before.includes(x)),
      );
      await c.query(`DELETE FROM bauta.scim_group_members WHERE group_id = $1 AND NOT (local_id = ANY($2::uuid[]))`, [
        groupId,
        [...after],
      ]);
      for (const x of after)
        await c.query(
          `INSERT INTO bauta.scim_group_members (group_id, local_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [groupId, x],
        );
      // A renamed group may change roles for all its members.
      const touched =
        g.displayName !== undefined
          ? [...new Set([...before, ...after])]
          : [...[...after].filter((x) => !before.includes(x)), ...before.filter((x) => !after.has(x))];
      return { id: groupId!, touched };
    }

    const afterGroups = async (
      req: FastifyRequest,
      actor: Claims,
      action: string,
      id: string,
      touched: string[],
      changed: string[],
    ) => {
      await endSessions(target, target === 'members' ? changed : []);
      await audit(ctx, req, actor, `scim.${target}.group.${action}`, id, {
        people: touched.length,
        roles_changed: changed.length,
      });
    };

    app.post(
      `${base}/Groups`,
      handle(target, async (req, reply, actor) => {
        const b = body(req);
        const { id, touched, changed } = await tx(async (c) => {
          const r = await saveGroup(c, null, {
            displayName: str(b.displayName, 'displayName', 200),
            externalId: str(b.externalId, 'externalId'),
            set: memberIds(b.members),
          });
          return { ...r, changed: await syncPeople(c, target, r.touched) };
        });
        await afterGroups(req, actor, 'create', id, touched, changed);
        return send(reply, 201, await groupResource(req, target, await getGroup(target, id)));
      }),
    );
    app.put(
      `${base}/Groups/:id`,
      handle(target, async (req, reply, actor) => {
        const g = await getGroup(target, (req.params as { id: string }).id);
        const b = body(req);
        const { touched, changed } = await tx(async (c) => {
          const r = await saveGroup(c, g.id, {
            displayName: str(b.displayName, 'displayName', 200),
            externalId: str(b.externalId, 'externalId'),
            set: memberIds(b.members),
          });
          return { ...r, changed: await syncPeople(c, target, r.touched) };
        });
        await afterGroups(req, actor, 'replace', g.id, touched, changed);
        return send(reply, 200, await groupResource(req, target, await getGroup(target, g.id)));
      }),
    );
    app.patch(
      `${base}/Groups/:id`,
      handle(target, async (req, reply, actor) => {
        const g = await getGroup(target, (req.params as { id: string }).id);
        const change: Parameters<typeof saveGroup>[2] = { add: [], remove: [] };
        for (const o of patchOps(req)) {
          const op = String(o.op ?? '').toLowerCase();
          const path = String(o.path ?? '');
          const filtered = /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i.exec(path);
          if (filtered && op === 'remove') change.remove!.push(filtered[1]);
          else if (/^members$/i.test(path)) {
            if (op === 'add') change.add!.push(...memberIds(o.value));
            else if (op === 'remove') {
              if (o.value === undefined) change.set = [];
              else change.remove!.push(...memberIds(o.value));
            } else if (op === 'replace') change.set = memberIds(o.value);
            else throw new ScimError(400, `Unknown op ${o.op}`, 'invalidSyntax');
          } else if (/^displayName$/i.test(path) && op !== 'remove')
            change.displayName = str(o.value, 'displayName', 200);
          else if (/^externalId$/i.test(path)) change.externalId = op === 'remove' ? null : str(o.value, 'externalId');
          else if (!path && o.value && typeof o.value === 'object' && op !== 'remove') {
            const v = o.value as Record<string, unknown>;
            if ('displayName' in v) change.displayName = str(v.displayName, 'displayName', 200);
            if ('externalId' in v) change.externalId = str(v.externalId, 'externalId');
            if ('members' in v) (op === 'add' ? change.add! : (change.set = [])).push(...memberIds(v.members));
          } else throw new ScimError(400, `Changing ${path || 'this'} is not supported`, 'invalidPath');
        }
        const { touched, changed } = await tx(async (c) => {
          const r = await saveGroup(c, g.id, change);
          return { ...r, changed: await syncPeople(c, target, r.touched) };
        });
        await afterGroups(req, actor, 'update', g.id, touched, changed);
        return send(reply, 200, await groupResource(req, target, await getGroup(target, g.id)));
      }),
    );
    app.delete(
      `${base}/Groups/:id`,
      handle(target, async (req, reply, actor) => {
        const g = await getGroup(target, (req.params as { id: string }).id);
        const { touched, changed } = await tx(async (c) => {
          const people = await membersOf(c, g.id);
          await c.query(`DELETE FROM bauta.scim_groups WHERE id = $1`, [g.id]);
          return { touched: people, changed: await syncPeople(c, target, people) };
        });
        await afterGroups(req, actor, 'delete', g.id, touched, changed);
        return reply.code(204).send();
      }),
    );
  }

  // ------------------------------------------------------------------ administration (Studio)

  app.get(
    '/admin/v1/scim/tokens',
    async () =>
      (
        await db.query(
          `SELECT id, name, target, created_by, created_at, last_used_at FROM bauta.scim_tokens
          WHERE revoked_at IS NULL ORDER BY created_at DESC`,
        )
      ).rows,
  );
  app.post('/admin/v1/scim/tokens', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 100) throw new ApiError(400, 'name is required (up to 100 characters)', 'invalid_name');
    if (b.target !== 'users' && b.target !== 'members')
      throw new ApiError(400, 'target must be users or members', 'invalid_target');
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const actor = req.adminActor;
    const by = actor?.member?.email ?? actor?.kind ?? 'service_key';
    const r = await db.query(
      `INSERT INTO bauta.scim_tokens (name, target, token_hash, created_by) VALUES ($1, $2, $3, $4)
       RETURNING id, name, target, created_by, created_at`,
      [name, b.target, sha256(token), by],
    );
    await audit(ctx, req, adminClaims(req), 'scim.token.create', r.rows[0].id, { name, target: b.target });
    // The token is shown once.
    return reply.code(201).send({ ...r.rows[0], token, base_url: BASE[b.target as Target] });
  });
  app.delete('/admin/v1/scim/tokens/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'No such token');
    const r = await db.query(
      `UPDATE bauta.scim_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING name`,
      [id],
    );
    if (!r.rowCount) throw new ApiError(404, 'No such token');
    await audit(ctx, req, adminClaims(req), 'scim.token.revoke', id, { name: r.rows[0].name });
    return reply.code(204).send();
  });

  app.get('/admin/v1/scim/role-mappings', async () => ({
    mappings: (
      await db.query(
        `SELECT group_name, role, precedence FROM bauta.scim_role_mappings ORDER BY precedence, group_name`,
      )
    ).rows,
    groups: (
      await db.query(
        `SELECT g.display_name, count(gm.local_id)::int AS members FROM bauta.scim_groups g
           LEFT JOIN bauta.scim_group_members gm ON gm.group_id = g.id WHERE g.target = 'members'
          GROUP BY g.display_name ORDER BY g.display_name`,
      )
    ).rows,
    roles: [...Object.keys(ROLES), ...customRoleNames()].filter((r) => r !== 'owner'),
  }));
  app.put('/admin/v1/scim/role-mappings', async (req) => {
    const b = (req.body ?? {}) as { mappings?: unknown };
    if (!Array.isArray(b.mappings) || b.mappings.length > 200)
      throw new ApiError(
        400,
        'mappings must be a list of up to 200 {group_name, role, precedence}',
        'invalid_mappings',
      );
    const roles = new Set([...Object.keys(ROLES), ...customRoleNames()]);
    const list = b.mappings.map((m) => {
      const x = (m ?? {}) as Record<string, unknown>;
      const group = typeof x.group_name === 'string' ? x.group_name.trim() : '';
      if (!group || group.length > 200) throw new ApiError(400, 'group_name is required', 'invalid_mappings');
      if (x.role === 'owner')
        throw new ApiError(400, 'A group can’t make owners: owners are chosen in Studio', 'owner_not_mappable');
      if (typeof x.role !== 'string' || !roles.has(x.role))
        throw new ApiError(400, `Unknown role ${String(x.role)}`, 'invalid_mappings');
      const precedence = x.precedence === undefined ? 100 : Number(x.precedence);
      if (!Number.isInteger(precedence) || precedence < 0 || precedence > 10000)
        throw new ApiError(400, 'precedence must be a whole number from 0 to 10000', 'invalid_mappings');
      return { group, role: x.role, precedence };
    });
    if (new Set(list.map((m) => m.group)).size !== list.length)
      throw new ApiError(400, 'Each group appears once', 'invalid_mappings');
    const changed = await tx(async (c) => {
      await c.query(`DELETE FROM bauta.scim_role_mappings`);
      for (const m of list)
        await c.query(`INSERT INTO bauta.scim_role_mappings (group_name, role, precedence) VALUES ($1, $2, $3)`, [
          m.group,
          m.role,
          m.precedence,
        ]);
      // Every SCIM-provisioned or grouped member's role follows the new mappings.
      const ids = (
        await c.query(
          `SELECT id FROM bauta.admin_members WHERE role <> 'owner' AND (invited_by = 'scim'
             OR id IN (SELECT gm.local_id FROM bauta.scim_group_members gm JOIN bauta.scim_groups g ON g.id = gm.group_id WHERE g.target = 'members'))`,
        )
      ).rows.map((r) => r.id);
      return syncPeople(c, 'members', ids);
    });
    await endSessions('members', changed);
    await audit(ctx, req, adminClaims(req), 'scim.role_mappings.update', null, {
      mappings: list.length,
      roles_changed: changed.length,
    });
    return { mappings: list, roles_changed: changed.length };
  });
}

function adminClaims(req: FastifyRequest): Claims {
  const a = req.adminActor;
  return { role: 'service_role', actor: a?.member ? `member:${a.member.id}` : (a?.kind ?? 'service_key') };
}
