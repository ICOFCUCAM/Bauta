import type { FastifyInstance, FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import { branchContext, currentBranch, onMain, type Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { SchemaCache } from '../rest/schema.js';
import type { Branches } from './service.js';

/**
 * Studio's branch switcher: with `x-bauta-branch: <name>`, the routes that work on the database's
 * objects and rows (the SQL editor, the table editor and the REST API it uses, the Database pages,
 * migrations) run on that branch's database. Everything else (Auth, Storage, Functions, logs,
 * settings, the audit log) stays on main, whatever the header says.
 *
 * Only administrators (the service key, secret keys, Studio members and admin tokens) may name a
 * branch: anyone else naming one is refused, so a branch's data never leaks through the API.
 */

/** The routes that follow the switcher: method-agnostic, matched against the route's pattern. */
const SCOPED = [
  /^\/admin\/v1\/sql$/,
  /^\/admin\/v1\/schema$/,
  /^\/admin\/v1\/migrations(\/rollback)?$/,
  /^\/admin\/v1\/database\/(snapshot|check|explain|functions|triggers|indexes|views|types|policies|policies\/test|comment|column-privileges|event-triggers|large-objects|maintenance|query-performance|query-performance\/reset|preview|extensions|schemas|sequences|publications|statistics|export|storage|roles|roles\/:name\/privileges)$/,
  /^\/rest\/v1(\/.*)?$/,
];
export const followsBranch = (url: string) => SCOPED.some((r) => r.test(url));

const NAME = /^[a-z][a-z0-9-]{0,39}$/;

interface Open {
  db: Database;
  schema: SchemaCache;
}

export class BranchScopes {
  private open = new Map<string, Promise<Open>>();

  constructor(
    private branches: Branches,
    private make: (database: string) => { db: Database; schema: SchemaCache },
  ) {}

  /** The branch's database and schema, opened on first use. */
  async get(name: string): Promise<Open> {
    if (!NAME.test(name)) throw new ApiError(400, 'x-bauta-branch must be a branch name', 'invalid_branch');
    let o = this.open.get(name);
    if (!o) {
      o = (async () => {
        const b = await this.branches.get(name).catch((e: unknown) => {
          throw e instanceof ApiError && e.status === 404
            ? new ApiError(404, `No branch ${name}: it was deleted, or merged and cleaned up`, 'branch_not_found')
            : e;
        });
        const made = this.make(b.database);
        await made.schema.load();
        return made;
      })();
      this.open.set(name, o);
      o.catch(() => this.open.delete(name));
    }
    return o;
  }

  /** Close a branch's connections (deleted, reset or synced: its database was replaced). */
  async forget(name: string) {
    const o = this.open.get(name);
    this.open.delete(name);
    if (o) await o.then((x) => x.db.close()).catch(() => {});
  }

  async close() {
    await Promise.all([...this.open.keys()].map((n) => this.forget(n)));
  }
}

/** The schema cache of the request's branch, when it runs on one. */
export const branchSchema = () => currentBranch()?.schema as SchemaCache | undefined;

/**
 * Wraps every route that follows the switcher (register before the routes). `isAdmin` says
 * whether the caller may work on branches; it runs before the handler, outside the branch.
 */
export function branchSwitcher(
  app: FastifyInstance,
  scopes: BranchScopes,
  isAdmin: (req: FastifyRequest) => Promise<boolean>,
) {
  app.addHook('onRoute', (route: RouteOptions) => {
    if (!followsBranch(route.url)) return;
    const handler = route.handler as (this: unknown, req: FastifyRequest, reply: FastifyReply) => unknown;
    route.handler = async function (this: unknown, req: FastifyRequest, reply: FastifyReply) {
      const h = req.headers['x-bauta-branch'];
      const name = (Array.isArray(h) ? h[0] : h)?.trim();
      if (!name || name === 'main') return handler.call(this, req, reply);
      if (!(await isAdmin(req)))
        throw new ApiError(403, 'Only administrators can work on a branch', 'branch_not_allowed');
      const b = await scopes.get(name);
      reply.header('x-bauta-branch', name);
      // What runs once the answer is sent (Sentinel, metrics, access logs) belongs to main.
      const send = reply.send.bind(reply);
      reply.send = ((payload?: unknown) => onMain(() => send(payload))) as typeof reply.send;
      return branchContext.run({ name, db: b.db, schema: b.schema }, () => handler.call(this, req, reply));
    };
  });
}
