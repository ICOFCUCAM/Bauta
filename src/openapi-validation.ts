/**
 * Request validation from the OpenAPI spec (M5.5). For the route groups (OpenAPI tags) listed in
 * VALIDATED_TAGS, a JSON request body is checked against the body schema the spec documents before
 * the handler runs; a body that does not match is refused with 400 validation_failed, naming the
 * field. Only the shape is checked (see STRUCTURE). Groups are added one at a time, after their documented bodies were checked against what
 * their handlers accept, so a request that worked before keeps working.
 *
 * Validation only refuses; it never rewrites a body (no defaults, no type coercion, no removing of
 * unknown fields). Groups not listed here, notably Auth, Storage and REST, which Supabase clients
 * use, are not validated by schema.
 */
import { openApiSpec } from './openapi.js';

export const VALIDATED_TAGS = new Set([
  'Deployments',
  'Organisation',
  'Workflows',
  'Webhooks',
  'Project webhooks',
  'Members',
  'Access',
  'Edge Functions',
  'Backups',
  'Settings',
]);

type Schema = Record<string, unknown>;

/** A Fastify route path as the spec writes it: `/a/:id` → `/a/{id}`, a trailing `/*` → `/{path}`. */
export const openApiPath = (url: string) => url.replace(/:([A-Za-z_]+)/g, '{$1}').replace(/\/\*$/, '/{path}');

/**
 * The keywords that are checked: the shape of the body (types, required fields, nested objects and
 * lists). Domain rules (enum, pattern, format, ranges, lengths) stay with the handlers, which refuse
 * those with their own error codes (invalid_egress, invalid_expiry, ...) as they did before.
 */
const STRUCTURE = new Set([
  'type',
  'required',
  'properties',
  'items',
  'anyOf',
  'oneOf',
  'allOf',
  'additionalProperties',
]);

/** The structural part of the schema, with every $ref to components.schemas inlined. */
function resolve(schema: unknown, components: Record<string, unknown>, seen: string[] = []): unknown {
  if (Array.isArray(schema)) return schema.map((s) => resolve(s, components, seen));
  if (!schema || typeof schema !== 'object') return schema;
  const s = schema as Schema;
  if (typeof s.$ref === 'string') {
    const name = s.$ref.replace('#/components/schemas/', '');
    if (seen.includes(name)) return {}; // a recursive schema: accept the inner value as it is
    return resolve(components[name], components, [...seen, name]);
  }
  const out: Schema = {};
  for (const [k, v] of Object.entries(s)) {
    if (!STRUCTURE.has(k)) continue;
    // properties and patternProperties map names to schemas; a property may be called "description".
    out[k] =
      k === 'properties' || k === 'patternProperties'
        ? Object.fromEntries(Object.entries(v as Schema).map(([n, p]) => [n, resolve(p, components, seen)]))
        : resolve(v, components, seen);
  }
  return out;
}

/** The schema, also accepting null (a missing body), with errors still about the real problem. */
function orNull(schema: Schema): Schema {
  if (typeof schema.type === 'string') return { ...schema, type: [schema.type, 'null'] };
  return { anyOf: [{ type: 'null' }, schema] };
}

/**
 * Body schemas by "METHOD /openapi/{path}" for the validated groups: only operations whose body is
 * JSON alone. A request without a body is left to the handler, as before.
 */
export function validatedBodies(spec: Record<string, unknown> = openApiSpec()): Map<string, Schema> {
  const components = ((spec.components as Schema)?.schemas ?? {}) as Record<string, unknown>;
  const out = new Map<string, Schema>();
  for (const [p, ops] of Object.entries(spec.paths as Record<string, Record<string, Schema>>))
    for (const [method, op] of Object.entries(ops)) {
      const rb = op.requestBody as { required?: boolean; content?: Record<string, { schema?: unknown }> } | undefined;
      if (!rb?.content || !(op.tags as string[] | undefined)?.some((t) => VALIDATED_TAGS.has(t))) continue;
      const types = Object.keys(rb.content);
      if (types.length !== 1 || types[0] !== 'application/json' || !rb.content[types[0]].schema) continue;
      const schema = resolve(rb.content[types[0]].schema, components) as Schema;
      // A request without a body reaches the handler as before (it decides whether one is needed).
      out.set(`${method.toUpperCase()} ${p}`, orNull(schema));
    }
  return out;
}
