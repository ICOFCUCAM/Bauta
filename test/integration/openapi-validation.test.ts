import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { VALIDATED_TAGS, validatedBodies } from '../../src/openapi-validation.js';
import { freshServer, newIp } from './helpers.js';

// M5.5: request bodies of the validated route groups are checked against the OpenAPI spec.
let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_openapi_validation');
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
};
const typeOf = (x: Schema) => [x.type].flat().filter((t) => t && t !== 'null')[0];
const WRONG: Record<string, unknown> = {
  string: 12345,
  integer: 'not a number',
  number: 'not a number',
  boolean: 'yes',
  array: { not: 'a list' },
  object: 'not an object',
};
const RIGHT: Record<string, unknown> = { string: 'x', integer: 1, number: 1, boolean: true, array: [], object: {} };
/** A body that is right except for one field of the wrong type, and that field, or undefined. */
function wrong(schema: Schema): [Record<string, unknown>, string] | undefined {
  const root = schema.anyOf ? schema.anyOf.find((x) => typeOf(x) === 'object') : schema;
  const props = Object.entries(root?.properties ?? {});
  const body: Record<string, unknown> = {};
  for (const name of root?.required ?? []) {
    const p = root!.properties?.[name];
    const t = p && typeOf(p);
    if (!t || p.anyOf || p.properties) return undefined; // a nested required shape: skip this operation
    body[name] = RIGHT[t];
  }
  for (const [name, p] of props) {
    if (p.anyOf || [p.type].flat().length > 2) continue; // several types allowed: no single wrong one
    const t = typeOf(p);
    if (t && t in WRONG) return [{ ...body, [name]: WRONG[t] }, name];
  }
  return undefined;
}

test('every validated operation refuses a body with a wrongly typed field, naming it', async () => {
  const bodies = validatedBodies();
  assert.ok(bodies.size >= 50, `${bodies.size} operations`);
  let checked = 0;
  for (const [key, schema] of bodies) {
    const bad = wrong(schema as Schema);
    if (!bad) continue;
    const [payload, field] = bad;
    const [method, path] = key.split(' ');
    const r = await s.app.inject({
      method: method as 'POST',
      url: path.replace(/\{[^}]+\}/g, 'x1'),
      remoteAddress: newIp(),
      headers: { apikey: service },
      payload,
    });
    assert.equal(r.statusCode, 400, `${key} ${JSON.stringify(payload)}: ${r.body}`);
    const e = r.json();
    assert.equal(e.error, 'validation_failed', key);
    assert.ok(e.message.includes(field), `${key}: ${e.message}`);
    checked++;
  }
  assert.ok(checked >= 40, `${checked} checked`);
});

test('a valid body, and no body at all, reach the handler as before', async () => {
  const key = { apikey: service };
  const ok = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/deployments',
    remoteAddress: newIp(),
    headers: key,
    payload: { version: '1.2.3', status: 'succeeded', source: 'external' },
  });
  assert.equal(ok.statusCode, 201, ok.body);
  // Unknown fields are not removed or refused; the handler decides, as it did before validation.
  const extra = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/deployments',
    remoteAddress: newIp(),
    headers: key,
    payload: { version: '1.2.4', status: 'succeeded', source: 'external', note_from_a_newer_deployer: true },
  });
  assert.equal(extra.statusCode, 201, extra.body);
  // No body: the handler's own answer, not a schema error.
  const none = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/deployments',
    remoteAddress: newIp(),
    headers: key,
  });
  assert.notEqual(none.json().error, 'validation_failed');
});

test('domain rules stay with the handler and keep its error codes', async () => {
  // The spec lists the statuses, but the handler refuses an unknown one, as it did before validation.
  const r = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/deployments',
    remoteAddress: newIp(),
    headers: { apikey: service },
    payload: { version: '1.0.0', status: 'exploded', source: 'external' },
  });
  assert.equal(r.statusCode, 400);
  assert.notEqual(r.json().error, 'validation_failed');
  assert.match(r.json().message, /status must be one of/);
});

test('groups outside the list are not validated by schema', async () => {
  assert.ok(!VALIDATED_TAGS.has('Auth') && !VALIDATED_TAGS.has('REST') && !VALIDATED_TAGS.has('Storage'));
  const keys = [...validatedBodies().keys()];
  assert.ok(!keys.some((k) => /\/(auth|rest|storage)\/v1\//.test(k)), keys.join('\n'));
});
