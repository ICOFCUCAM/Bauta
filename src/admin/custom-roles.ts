import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import {
  CUSTOM_ROLE_EXCLUDED,
  isBuiltInRole,
  PERMISSIONS,
  SERVICE_KEY_ACTOR,
  setCustomRoles,
  type Permission,
} from './access.js';

/**
 * Custom roles (transformation plan, phase D2): roles built from BautaBase's permission list and
 * assigned to members like the built-in ones. They can't hold access:manage or licence:manage,
 * so a custom role never lets its members widen their own access. Changes reach every server
 * within 30 seconds (and this one at once).
 */

const NAME_RE = /^[a-z][a-z0-9_]{2,30}$/;

export async function loadCustomRoles(db: Database) {
  const r = await db.query<{ name: string; permissions: string[] }>(`SELECT name, permissions FROM bauta.custom_roles`);
  setCustomRoles(r.rows);
}

function checkPermissions(v: unknown): Permission[] {
  if (!Array.isArray(v) || !v.length) throw new ApiError(400, 'permissions must be a non-empty list');
  const out = [...new Set(v.map(String))];
  for (const p of out) {
    if (!(PERMISSIONS as readonly string[]).includes(p)) throw new ApiError(400, `Unknown permission ${p}`);
    if (CUSTOM_ROLE_EXCLUDED.includes(p as Permission))
      throw new ApiError(
        400,
        `${p} is only for owners and admins: a custom role can’t hold it`,
        'permission_not_allowed',
      );
  }
  return out as Permission[];
}

export function customRoleRoutes(app: FastifyInstance, ctx: Ctx) {
  const actor = async (req: Parameters<typeof requireService>[1]) => {
    await requireService(ctx, req);
    return req.adminActor ?? SERVICE_KEY_ACTOR;
  };
  const changed = async () => {
    await loadCustomRoles(ctx.db);
    ctx.access.forgetAll();
  };

  app.get('/admin/v1/roles', async (req) => {
    await actor(req);
    const rows = (
      await ctx.db.query(
        `SELECT r.name, r.description, r.permissions, r.created_by, r.created_at, r.updated_at,
                (SELECT count(*)::int FROM bauta.admin_members m WHERE m.role = r.name) AS members
           FROM bauta.custom_roles r ORDER BY r.name`,
      )
    ).rows;
    return { roles: rows, excluded: CUSTOM_ROLE_EXCLUDED };
  });

  app.post('/admin/v1/roles', async (req, reply) => {
    const a = await actor(req);
    const b = (req.body ?? {}) as { name?: unknown; description?: unknown; permissions?: unknown };
    const name = String(b.name ?? '');
    if (!NAME_RE.test(name) || isBuiltInRole(name))
      throw new ApiError(400, 'name must be 3 to 31 lowercase letters, digits or _, and not a built-in role');
    const permissions = checkPermissions(b.permissions);
    const description = b.description ? String(b.description).slice(0, 300) : null;
    const r = await ctx.db.query(
      `INSERT INTO bauta.custom_roles (name, description, permissions, created_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING RETURNING *`,
      [name, description, permissions, a.label],
    );
    if (!r.rowCount) throw new ApiError(409, `A role named ${name} exists`, 'role_exists');
    await changed();
    await audit(ctx, req, { role: 'service_role', actor: a.label }, 'role.create', name, { permissions });
    return reply.code(201).send(r.rows[0]);
  });

  app.patch('/admin/v1/roles/:name', async (req) => {
    const a = await actor(req);
    const name = (req.params as { name: string }).name;
    const b = (req.body ?? {}) as { description?: unknown; permissions?: unknown };
    const permissions = b.permissions === undefined ? null : checkPermissions(b.permissions);
    const r = await ctx.db.query(
      `UPDATE bauta.custom_roles SET permissions = coalesce($2, permissions),
              description = CASE WHEN $3 THEN $4 ELSE description END, updated_at = now()
        WHERE name = $1 RETURNING *`,
      [name, permissions, b.description !== undefined, b.description ? String(b.description).slice(0, 300) : null],
    );
    if (!r.rowCount) throw new ApiError(404, 'Role not found', 'role_not_found');
    await changed();
    await audit(ctx, req, { role: 'service_role', actor: a.label }, 'role.update', name, { permissions });
    return r.rows[0];
  });

  app.delete('/admin/v1/roles/:name', async (req, reply) => {
    const a = await actor(req);
    const name = (req.params as { name: string }).name;
    try {
      const r = await ctx.db.query(`DELETE FROM bauta.custom_roles WHERE name = $1`, [name]);
      if (!r.rowCount) throw new ApiError(404, 'Role not found', 'role_not_found');
    } catch (e) {
      if ((e as { code?: string }).code === '23503')
        throw new ApiError(409, 'Members have this role: give them another role first', 'role_in_use');
      throw e;
    }
    await changed();
    await audit(ctx, req, { role: 'service_role', actor: a.label }, 'role.delete', name, {});
    return reply.code(204).send();
  });
}
