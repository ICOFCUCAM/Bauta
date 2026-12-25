import type { FastifyInstance } from 'fastify';
import {
  execute,
  getOperationAST,
  GraphQLError,
  NoSchemaIntrospectionCustomRule,
  parse,
  specifiedRules,
  validate,
  type DocumentNode,
  type ExecutionResult,
  type GraphQLSchema,
} from 'graphql';
import { claimsFor, type Ctx } from '../context.js';
import { ownerMode, type Database } from '../db/index.js';
import { replicaRetryable } from '../db/replicas.js';
import { ApiError } from '../rest/query.js';
import { buildGraphqlSchema, depthLimit, type GqlContext } from './schema.js';

/** POST /graphql/v1 (design 10): the GraphQL API, with the same keys and RLS as the REST API. */
export function graphqlRoutes(app: FastifyInstance, ctx: Ctx) {
  const { cfg, db, schema } = ctx;
  let built: { version: number; schema: GraphQLSchema } | undefined;

  const current = () => {
    if (!built || built.version !== schema.version)
      built = { version: schema.version, schema: buildGraphqlSchema(schema) };
    return built.schema;
  };

  class Rollback extends Error {
    constructor(public result: ExecutionResult) {
      super('rollback');
    }
  }

  const fail = (errors: readonly GraphQLError[] | GraphQLError[]) => ({
    data: null,
    errors: errors.map((e) => ({
      message: e.message,
      ...(e.locations ? { locations: e.locations } : {}),
      ...(e.path ? { path: e.path } : {}),
    })),
  });

  app.post('/graphql/v1', async (req, reply) => {
    if (!cfg.graphql.enabled)
      throw new ApiError(404, 'The GraphQL API is turned off (GRAPHQL_ENABLED=false)', 'not_found');
    const claims = await claimsFor(ctx, req);
    const b = (req.body ?? {}) as { query?: unknown; variables?: unknown; operationName?: unknown };
    if (typeof b.query !== 'string' || !b.query.trim()) throw new ApiError(400, 'query is required');
    if (b.query.length > 100_000) throw new ApiError(413, 'The query is too large');
    // A schema created after start-up shows up within seconds (the cache reloads on misses).
    if (!schema.tables.size) await schema.load();
    const gqlSchema = current();
    let document: DocumentNode;
    try {
      document = parse(b.query);
    } catch (e) {
      return reply.send(fail([e as GraphQLError]));
    }
    const rules = [
      ...specifiedRules,
      depthLimit,
      ...(cfg.graphql.introspection ? [] : [NoSchemaIntrospectionCustomRule]),
    ];
    const errors = validate(gqlSchema, document, rules);
    if (errors.length) return reply.send(fail(errors));
    const operationName = typeof b.operationName === 'string' ? b.operationName : undefined;
    const op = getOperationAST(document, operationName);
    if (!op) return reply.send(fail([new GraphQLError('Name the operation to run (operationName)')]));
    if (op.operation === 'subscription')
      return reply.send(fail([new GraphQLError('Subscriptions are not supported; use Realtime')]));
    const variables =
      b.variables && typeof b.variables === 'object' ? (b.variables as Record<string, unknown>) : undefined;
    try {
      const run = (via: Database) =>
        via.asUser(claims, async (client) => {
          const r = await execute({
            schema: gqlSchema,
            document,
            variableValues: variables,
            operationName,
            contextValue: { client, batches: new Map() } satisfies GqlContext,
          });
          // A mutation is all or nothing: any error rolls the whole request back.
          if (op.operation === 'mutation' && r.errors?.length) throw new Rollback(r);
          // Resolver errors come back in the result; on a replica, one the primary could answer
          // (connection lost, recovery conflict, a write) is thrown so the router falls back.
          if (via !== db) {
            // A GraphQLError a resolver throws is the caller's mistake, not the replica's.
            const retry = r.errors
              ?.map((e) => e.originalError)
              .find((e) => e && !(e instanceof GraphQLError) && replicaRetryable(e));
            if (retry) throw retry;
          }
          return r;
        });
      // A query only reads, so a healthy read replica may answer it (M6.5); mutations and Studio's
      // owner requests stay on the primary.
      const replicas = ctx.replicas;
      const result =
        op.operation === 'query' && replicas && !ownerMode(claims)
          ? await replicas.read(replicas.route(req, reply), reply, run)
          : await run(db);
      return reply.send(
        result.errors
          ? {
              ...result,
              errors: result.errors.map((e) => ({ message: e.message, locations: e.locations, path: e.path })),
            }
          : result,
      );
    } catch (e) {
      if (e instanceof Rollback) return reply.send(fail(e.result.errors ?? []));
      throw e;
    }
  });
}
