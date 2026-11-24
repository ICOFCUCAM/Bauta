import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';

/**
 * Saved SQL queries (design 09): private to their owner or shared with the team, organised in
 * folders and tags, favorited per person, and linkable (Studio opens #/sql?snippet=<id>).
 * Saving a query runs nothing; running it still goes through /admin/v1/sql and its permissions.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COLUMNS = `s.id, s.name, s.sql, s.description, s.folder, s.tags, s.shared, s.owner, s.created_at, s.updated_at, s.updated_by`;

interface Body {
  name?: unknown;
  sql?: unknown;
  description?: unknown;
  folder?: unknown;
  tags?: unknown;
  shared?: unknown;
}

function validate(b: Body, partial: boolean) {
  const out: Record<string, unknown> = {};
  if (!partial || b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 200)
      throw new ApiError(400, 'name: 1 to 200 characters');
    out.name = b.name.trim();
  }
  if (!partial || b.sql !== undefined) {
    if (typeof b.sql !== 'string') throw new ApiError(400, 'sql is required');
    if (b.sql.length > 1_000_000) throw new ApiError(413, 'sql is too large');
    out.sql = b.sql;
  }
  if (b.description !== undefined) {
    if (b.description !== null && (typeof b.description !== 'string' || b.description.length > 2000))
      throw new ApiError(400, 'description: up to 2000 characters');
    out.description = b.description || null;
  }
  if (b.folder !== undefined) {
    if (b.folder !== null && (typeof b.folder !== 'string' || b.folder.length > 200))
      throw new ApiError(400, 'folder: up to 200 characters');
    out.folder = typeof b.folder === 'string' && b.folder.trim() ? b.folder.trim() : null;
  }
  if (b.tags !== undefined) {
    if (
      !Array.isArray(b.tags) ||
      b.tags.length > 20 ||
      b.tags.some((t) => typeof t !== 'string' || !t.trim() || t.length > 50)
    )
      throw new ApiError(400, 'tags: up to 20 strings of up to 50 characters');
    out.tags = [...new Set((b.tags as string[]).map((t) => t.trim().toLowerCase()))];
  }
  if (b.shared !== undefined) {
    if (typeof b.shared !== 'boolean') throw new ApiError(400, 'shared must be true or false');
    out.shared = b.shared;
  }
  return out;
}

export function snippetRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const who = (c: { actor?: unknown; sub?: unknown; role: string }) => String(c.actor ?? c.sub ?? c.role);

  /** Mine and the team's: q searches name, SQL, description and tags. */
  app.get('/admin/v1/sql/snippets', async (req) => {
    const me = who(await requireService(ctx, req));
    const { q, folder, tag, favorites } = req.query as Record<string, string | undefined>;
    const conds = ['(s.owner = $1 OR s.shared)'];
    const values: unknown[] = [me];
    if (q) {
      values.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      conds.push(
        `(s.name ILIKE $${values.length} OR s.sql ILIKE $${values.length} OR s.description ILIKE $${values.length} OR array_to_string(s.tags, ' ') ILIKE $${values.length})`,
      );
    }
    if (folder !== undefined) {
      values.push(folder || null);
      conds.push(folder ? `s.folder = $${values.length}` : 's.folder IS NULL');
      if (!folder) values.pop();
    }
    if (tag) {
      values.push(tag.toLowerCase());
      conds.push(`$${values.length} = ANY(s.tags)`);
    }
    if (favorites === 'true') conds.push('f.actor IS NOT NULL');
    const rows = (
      await db.query(
        `SELECT ${COLUMNS}, f.actor IS NOT NULL AS favorite, s.owner = $1 AS mine
           FROM stopalava.sql_snippets s
           LEFT JOIN stopalava.sql_snippet_favorites f ON f.snippet_id = s.id AND f.actor = $1
          WHERE ${conds.join(' AND ')}
          ORDER BY f.actor IS NULL, s.folder NULLS FIRST, lower(s.name) LIMIT 500`,
        values,
      )
    ).rows;
    const folders = (
      await db.query(
        `SELECT DISTINCT folder FROM stopalava.sql_snippets WHERE (owner = $1 OR shared) AND folder IS NOT NULL ORDER BY 1`,
        [me],
      )
    ).rows.map((r) => r.folder);
    return { snippets: rows, folders };
  });

  app.get('/admin/v1/sql/snippets/:id', async (req) => {
    const me = who(await requireService(ctx, req));
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'No such query', 'not_found');
    const r = (
      await db.query(
        `SELECT ${COLUMNS}, f.actor IS NOT NULL AS favorite, s.owner = $2 AS mine FROM stopalava.sql_snippets s
           LEFT JOIN stopalava.sql_snippet_favorites f ON f.snippet_id = s.id AND f.actor = $2
          WHERE s.id = $1 AND (s.owner = $2 OR s.shared)`,
        [id, me],
      )
    ).rows[0];
    // A private query of someone else is "not found", not "forbidden": its existence stays private.
    if (!r) throw new ApiError(404, 'No such query', 'not_found');
    return r;
  });

  app.post('/admin/v1/sql/snippets', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const me = who(admin);
    const v = validate((req.body ?? {}) as Body, false);
    const count = (await db.query(`SELECT count(*)::int AS n FROM stopalava.sql_snippets WHERE owner = $1`, [me]))
      .rows[0].n;
    if (count >= 2000) throw new ApiError(409, 'At most 2000 saved queries per person', 'too_many');
    const r = (
      await db.query(
        `INSERT INTO stopalava.sql_snippets (name, sql, description, folder, tags, shared, owner, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
        [v.name, v.sql, v.description ?? null, v.folder ?? null, v.tags ?? [], v.shared ?? false, me],
      )
    ).rows[0];
    if (v.shared) await audit(ctx, req, admin, 'sql.snippet.share', r.id, { name: v.name });
    return reply.code(201).send({ id: r.id });
  });

  /** The owner edits anything; anyone may edit a shared query's SQL and details, not who owns or sees it. */
  app.patch('/admin/v1/sql/snippets/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const me = who(admin);
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'No such query', 'not_found');
    const cur = (
      await db.query(`SELECT owner, shared FROM stopalava.sql_snippets WHERE id = $1 AND (owner = $2 OR shared)`, [
        id,
        me,
      ])
    ).rows[0];
    if (!cur) throw new ApiError(404, 'No such query', 'not_found');
    const v = validate((req.body ?? {}) as Body, true);
    if (v.shared !== undefined && cur.owner !== me)
      throw new ApiError(403, 'Only its owner can share or unshare a query', 'not_owner');
    const keys = Object.keys(v);
    if (!keys.length) throw new ApiError(400, 'Nothing to change');
    const sets = keys.map((k, i) => `${k} = $${i + 3}`);
    await db.query(
      `UPDATE stopalava.sql_snippets SET ${sets.join(', ')}, updated_at = now(), updated_by = $2 WHERE id = $1`,
      [id, me, ...keys.map((k) => v[k])],
    );
    if (v.shared !== undefined && v.shared !== cur.shared)
      await audit(ctx, req, admin, v.shared ? 'sql.snippet.share' : 'sql.snippet.unshare', id);
    return { id };
  });

  app.delete('/admin/v1/sql/snippets/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const me = who(admin);
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'No such query', 'not_found');
    const cur = (await db.query(`SELECT owner, shared FROM stopalava.sql_snippets WHERE id = $1`, [id])).rows[0];
    if (!cur || (cur.owner !== me && !cur.shared)) throw new ApiError(404, 'No such query', 'not_found');
    if (cur.owner !== me) throw new ApiError(403, 'Only its owner can delete a query', 'not_owner');
    await db.query(`DELETE FROM stopalava.sql_snippets WHERE id = $1`, [id]);
    return reply.code(204).send();
  });

  /** Favorite or unfavorite (per person). */
  app.put('/admin/v1/sql/snippets/:id/favorite', async (req) => {
    const me = who(await requireService(ctx, req));
    const { id } = req.params as { id: string };
    const fav = ((req.body ?? {}) as { favorite?: unknown }).favorite !== false;
    if (!UUID.test(id)) throw new ApiError(404, 'No such query', 'not_found');
    const ok = (
      await db.query(`SELECT 1 FROM stopalava.sql_snippets WHERE id = $1 AND (owner = $2 OR shared)`, [id, me])
    ).rowCount;
    if (!ok) throw new ApiError(404, 'No such query', 'not_found');
    if (fav)
      await db.query(
        `INSERT INTO stopalava.sql_snippet_favorites (snippet_id, actor) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, me],
      );
    else await db.query(`DELETE FROM stopalava.sql_snippet_favorites WHERE snippet_id = $1 AND actor = $2`, [id, me]);
    return { id, favorite: fav };
  });
}
