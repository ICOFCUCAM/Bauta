import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';

/**
 * Notebooks (gap batch 8): markdown and SQL cells in one document, with the last result of each
 * SQL cell kept beside it, so an investigation (or a runbook) reads top to bottom with its
 * answers. Private to their owner or shared with the team, like saved queries.
 *
 * Saving runs nothing. Studio runs a SQL cell through /admin/v1/sql (with that endpoint's
 * permissions: read-only cells need sql:read, the rest sql:write) and stores what came back.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CELL_ID = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_CELLS = 200;
const MAX_ROWS = 500;
const MAX_BYTES = 5_000_000;

export interface Cell {
  id: string;
  type: 'markdown' | 'sql';
  source: string;
  read_only?: boolean;
  result?: CellResult | null;
}

export interface CellResult {
  ran_at: string;
  duration_ms: number;
  error?: { message: string; code?: string; hint?: string; detail?: string; position?: string } | null;
  results?: { command: string; row_count: number | null; columns: string[]; rows: unknown[][]; truncated?: boolean }[];
}

const str = (v: unknown, max: number) => typeof v === 'string' && v.length <= max;

function validResult(r: unknown, i: number): CellResult | null {
  if (r === null || r === undefined) return null;
  const x = r as Record<string, unknown>;
  const bad = (what: string): never => {
    throw new ApiError(400, `cells[${i}].result: ${what}`);
  };
  if (typeof x !== 'object') bad('must be an object');
  if (!str(x.ran_at, 40) || Number.isNaN(Date.parse(x.ran_at as string))) bad('ran_at must be a timestamp');
  if (typeof x.duration_ms !== 'number' || x.duration_ms < 0) bad('duration_ms must be a number');
  const out: CellResult = { ran_at: x.ran_at as string, duration_ms: Math.round(x.duration_ms as number) };
  if (x.error) {
    const e = x.error as Record<string, unknown>;
    if (!str(e.message, 10_000)) bad('error.message is required');
    out.error = {
      message: e.message as string,
      ...(str(e.code, 10) && { code: e.code as string }),
      ...(str(e.hint, 10_000) && { hint: e.hint as string }),
      ...(str(e.detail, 10_000) && { detail: e.detail as string }),
      ...((str(e.position, 10) || typeof e.position === 'number') && { position: String(e.position) }),
    };
  }
  if (x.results !== undefined) {
    if (!Array.isArray(x.results) || x.results.length > 50) bad('results: up to 50');
    out.results = (x.results as Record<string, unknown>[]).map((s) => {
      if (!s || typeof s !== 'object') bad('each result must be an object');
      if (!Array.isArray(s.columns) || s.columns.length > 1000 || s.columns.some((c) => !str(c, 200)))
        bad('columns must be names');
      if (!Array.isArray(s.rows) || s.rows.some((row) => !Array.isArray(row))) bad('rows must be arrays');
      const rows = s.rows as unknown[][];
      return {
        command: str(s.command, 40) ? (s.command as string) : '',
        row_count: typeof s.row_count === 'number' ? s.row_count : null,
        columns: s.columns as string[],
        rows: rows.slice(0, MAX_ROWS),
        truncated: s.truncated === true || rows.length > MAX_ROWS,
      };
    });
  }
  return out;
}

export function validCells(v: unknown): Cell[] {
  if (!Array.isArray(v)) throw new ApiError(400, 'cells must be an array');
  if (v.length > MAX_CELLS) throw new ApiError(400, `At most ${MAX_CELLS} cells`);
  const seen = new Set<string>();
  const cells = v.map((c, i): Cell => {
    const x = (c ?? {}) as Record<string, unknown>;
    if (typeof x.id !== 'string' || !CELL_ID.test(x.id))
      throw new ApiError(400, `cells[${i}].id: up to 40 letters, digits, - and _`);
    if (seen.has(x.id)) throw new ApiError(400, `cells[${i}].id is repeated`);
    seen.add(x.id);
    if (x.type !== 'markdown' && x.type !== 'sql') throw new ApiError(400, `cells[${i}].type: markdown or sql`);
    if (!str(x.source, 200_000)) throw new ApiError(400, `cells[${i}].source: text up to 200000 characters`);
    return x.type === 'sql'
      ? {
          id: x.id,
          type: 'sql',
          source: x.source as string,
          read_only: x.read_only !== false,
          result: validResult(x.result, i),
        }
      : { id: x.id, type: 'markdown', source: x.source as string };
  });
  if (Buffer.byteLength(JSON.stringify(cells)) > MAX_BYTES)
    throw new ApiError(413, 'The notebook is too large (5 MB with its results); clear some results');
  return cells;
}

/** The notebook as Markdown: text cells as they are, SQL in fenced blocks, results as tables. */
export function toMarkdown(nb: { name: string; description: string | null; cells: Cell[] }) {
  const esc = (v: unknown) =>
    (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v))
      .replace(/\|/g, '\\|')
      .replace(/\r?\n/g, ' ');
  const out = [`# ${nb.name}`, ''];
  if (nb.description) out.push(nb.description, '');
  for (const c of nb.cells) {
    if (c.type === 'markdown') {
      out.push(c.source.trim(), '');
      continue;
    }
    out.push('```sql', c.source.trim(), '```', '');
    const r = c.result;
    if (!r) continue;
    if (r.error) {
      out.push(`> Error: ${r.error.message}`, '');
      continue;
    }
    for (const s of r.results ?? []) {
      if (!s.columns.length) {
        out.push(`_${s.command || 'Done'}${s.row_count !== null ? ` (${s.row_count})` : ''}_`, '');
        continue;
      }
      const rows = s.rows.slice(0, 100);
      out.push(`| ${s.columns.map(esc).join(' | ')} |`, `| ${s.columns.map(() => '---').join(' | ')} |`);
      for (const row of rows) out.push(`| ${row.map(esc).join(' | ')} |`);
      if (s.rows.length > rows.length || s.truncated)
        out.push('', `_${s.row_count ?? s.rows.length} rows; the first ${rows.length} shown._`);
      out.push('');
    }
    out.push(`_Ran ${r.ran_at} in ${r.duration_ms} ms._`, '');
  }
  return `${out.join('\n').trim()}\n`;
}

export function notebookRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const who = (c: { actor?: unknown; sub?: unknown; role: string }) => String(c.actor ?? c.sub ?? c.role);
  /** A notebook this person may see: their own, or shared. */
  const visible = async (id: string, me: string) => {
    if (!UUID.test(id)) throw new ApiError(404, 'No such notebook', 'not_found');
    const r = (await db.query(`SELECT * FROM bauta.notebooks WHERE id = $1 AND (owner = $2 OR shared)`, [id, me]))
      .rows[0];
    if (!r) throw new ApiError(404, 'No such notebook', 'not_found');
    return r as {
      id: string;
      name: string;
      description: string | null;
      cells: Cell[];
      shared: boolean;
      owner: string;
      updated_at: Date;
    };
  };
  const meta = (b: Record<string, unknown>, partial: boolean) => {
    const out: Record<string, unknown> = {};
    if (!partial || b.name !== undefined) {
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 200)
        throw new ApiError(400, 'name: 1 to 200 characters');
      out.name = b.name.trim();
    }
    if (b.description !== undefined) {
      if (b.description !== null && !str(b.description, 2000))
        throw new ApiError(400, 'description: up to 2000 characters');
      out.description = b.description || null;
    }
    if (b.shared !== undefined) {
      if (typeof b.shared !== 'boolean') throw new ApiError(400, 'shared must be true or false');
      out.shared = b.shared;
    }
    if (b.cells !== undefined) out.cells = JSON.stringify(validCells(b.cells));
    return out;
  };

  app.get('/admin/v1/notebooks', async (req) => {
    const me = who(await requireService(ctx, req));
    const q = (req.query as { q?: string }).q;
    const values: unknown[] = [me];
    let cond = '(owner = $1 OR shared)';
    if (q) {
      values.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      cond += ` AND (name ILIKE $2 OR description ILIKE $2 OR cells::text ILIKE $2)`;
    }
    return (
      await db.query(
        `SELECT id, name, description, shared, owner, created_at, updated_at, updated_by,
                jsonb_array_length(cells) AS cells,
                (SELECT count(*)::int FROM jsonb_array_elements(cells) c WHERE c->>'type' = 'sql') AS sql_cells
           FROM bauta.notebooks WHERE ${cond} ORDER BY updated_at DESC LIMIT 500`,
        values,
      )
    ).rows;
  });

  app.post('/admin/v1/notebooks', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const me = who(admin);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const v = meta(b, false);
    const count = (await db.query(`SELECT count(*)::int AS n FROM bauta.notebooks WHERE owner = $1`, [me])).rows[0].n;
    if (count >= 500) throw new ApiError(409, 'At most 500 notebooks per person', 'too_many');
    const cells =
      v.cells ??
      JSON.stringify([
        { id: 'intro', type: 'markdown', source: `# ${v.name}\n\nWhat this notebook is for.` },
        { id: 'q1', type: 'sql', source: 'select now();', read_only: true, result: null },
      ]);
    const r = (
      await db.query(
        `INSERT INTO bauta.notebooks (name, description, cells, shared, owner, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING *`,
        [v.name, v.description ?? null, cells, v.shared ?? false, me],
      )
    ).rows[0];
    if (v.shared) await audit(ctx, req, admin, 'notebook.share', r.id, { name: v.name });
    return reply.code(201).send(r);
  });

  app.get('/admin/v1/notebooks/:id', async (req) => {
    const me = who(await requireService(ctx, req));
    const nb = await visible((req.params as { id: string }).id, me);
    return { ...nb, mine: nb.owner === me };
  });

  app.get('/admin/v1/notebooks/:id/markdown', async (req, reply) => {
    const me = who(await requireService(ctx, req));
    const nb = await visible((req.params as { id: string }).id, me);
    const file = `${nb.name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'notebook'}.md`;
    return reply
      .type('text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename="${file}"`)
      .send(toMarkdown(nb));
  });

  /**
   * Save. Anyone who can see a shared notebook may edit its cells; only the owner may share or
   * unshare it. `version` (the updated_at it was loaded at) refuses to overwrite someone else's
   * newer save.
   */
  app.put('/admin/v1/notebooks/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const me = who(admin);
    const cur = await visible((req.params as { id: string }).id, me);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const v = meta(b, true);
    if (v.shared !== undefined && cur.owner !== me)
      throw new ApiError(403, 'Only its owner can share or unshare a notebook', 'not_owner');
    if (b.version !== undefined && new Date(String(b.version)).getTime() !== new Date(cur.updated_at).getTime())
      throw new ApiError(409, 'Someone else saved this notebook since you opened it; reload it first', 'stale');
    const keys = Object.keys(v);
    if (!keys.length) throw new ApiError(400, 'Nothing to change');
    const r = (
      await db.query(
        `UPDATE bauta.notebooks SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}, updated_at = clock_timestamp(),
                updated_by = $2 WHERE id = $1 RETURNING *`,
        [cur.id, me, ...keys.map((k) => v[k])],
      )
    ).rows[0];
    if (v.shared !== undefined && v.shared !== cur.shared)
      await audit(ctx, req, admin, v.shared ? 'notebook.share' : 'notebook.unshare', cur.id, { name: r.name });
    return r;
  });

  app.post('/admin/v1/notebooks/:id/duplicate', async (req, reply) => {
    const me = who(await requireService(ctx, req));
    const cur = await visible((req.params as { id: string }).id, me);
    const r = (
      await db.query(
        `INSERT INTO bauta.notebooks (name, description, cells, shared, owner, updated_by)
         VALUES ($1, $2, $3, false, $4, $4) RETURNING *`,
        [`${cur.name} (copy)`.slice(0, 200), cur.description, JSON.stringify(cur.cells), me],
      )
    ).rows[0];
    return reply.code(201).send(r);
  });

  app.delete('/admin/v1/notebooks/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const me = who(admin);
    const cur = await visible((req.params as { id: string }).id, me);
    if (cur.owner !== me) throw new ApiError(403, 'Only its owner can delete a notebook', 'not_owner');
    await db.query(`DELETE FROM bauta.notebooks WHERE id = $1`, [cur.id]);
    if (cur.shared) await audit(ctx, req, admin, 'notebook.delete', cur.id, { name: cur.name });
    return reply.code(204).send();
  });
}
