import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Storage platform (gap batch 8): URL signing keys, vector buckets, analytics buckets (Iceberg catalog). */
let s: Server;
let service: string;
let hasPgvector = false;

before(async () => {
  s = await freshServer('bauta_test_storage_buckets_keys');
  service = await s.ctx.jwt.serviceKey;
  hasPgvector = (await s.ctx.db.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)).rowCount === 1;
});

after(async () => {
  await s?.close();
});

const call = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    headers: { apikey: service, ...headers },
    ...(payload !== undefined && { payload: payload as object }),
    remoteAddress: newIp(),
  });

// ------------------------------------------------------------------------------ signing keys

test('storage URL signing keys: rotate, old links keep working until their key is revoked', async () => {
  assert.equal((await call('POST', '/storage/v1/bucket', { name: 'docs' })).statusCode, 200);
  const up = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/docs/report.txt',
    headers: { apikey: service, 'content-type': 'text/plain' },
    payload: 'quarterly numbers',
    remoteAddress: newIp(),
  });
  assert.equal(up.statusCode, 200, up.body);
  const sign = async () => {
    const r = await call('POST', '/storage/v1/object/sign/docs/report.txt', { expiresIn: 600 });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().signedURL as string;
  };
  const fetchSigned = async (url: string) =>
    (await s.app.inject({ method: 'GET', url, remoteAddress: newIp() })).statusCode;

  // Before any rotation: the legacy key (BAUTA_JWT_SECRET) signs, without a key id.
  let keys = (await call('GET', '/admin/v1/storage/signing-keys')).json();
  assert.deepEqual(
    keys.map((k: { kid: string; status: string }) => [k.kid, k.status]),
    [['legacy', 'current']],
  );
  const legacyUrl = await sign();
  const header = JSON.parse(Buffer.from(legacyUrl.split('token=')[1].split('.')[0], 'base64url').toString());
  assert.equal(header.kid, undefined);
  assert.equal(await fetchSigned(legacyUrl), 200);

  // A new key, activated: new links carry its id; old links still work.
  const created = await call('POST', '/admin/v1/storage/signing-keys', {
    description: 'December rotation',
    activate: true,
  });
  assert.equal(created.statusCode, 201, created.body);
  const kid = created.json().kid as string;
  assert.match(kid, /^sk_[0-9a-f]{16}$/);
  assert.equal(created.json().status, 'current');
  const newUrl = await sign();
  assert.equal(JSON.parse(Buffer.from(newUrl.split('token=')[1].split('.')[0], 'base64url').toString()).kid, kid);
  assert.equal(await fetchSigned(newUrl), 200);
  assert.equal(await fetchSigned(legacyUrl), 200, 'previous keys still verify');

  // The current key can't be revoked; the legacy one can, and its links stop working.
  assert.equal((await call('POST', `/admin/v1/storage/signing-keys/${kid}/revoke`)).statusCode, 409);
  assert.equal((await call('POST', '/admin/v1/storage/signing-keys/legacy/revoke')).statusCode, 200);
  assert.equal(await fetchSigned(legacyUrl), 403);
  assert.equal(await fetchSigned(newUrl), 200);

  // Signed upload URLs use the same keys.
  const upSign = await call('POST', '/storage/v1/object/upload/sign/docs/incoming.txt');
  assert.equal(upSign.statusCode, 200, upSign.body);
  const upUrl = new URL(upSign.json().url, 'http://x');
  const put = await s.app.inject({
    method: 'PUT',
    url: `/storage/v1/object/upload/sign/docs/incoming.txt?token=${upUrl.searchParams.get('token')}`,
    headers: { 'content-type': 'text/plain' },
    payload: 'hello',
    remoteAddress: newIp(),
  });
  assert.equal(put.statusCode, 200, put.body);

  // Rotating again, then revoking the first key, cancels its links.
  const second = (await call('POST', '/admin/v1/storage/signing-keys', { activate: true })).json().kid;
  assert.equal(await fetchSigned(newUrl), 200);
  await call('POST', `/admin/v1/storage/signing-keys/${kid}/revoke`);
  assert.equal(await fetchSigned(newUrl), 403);
  assert.equal(await fetchSigned(await sign()), 200);
  // A revoked key can't come back.
  assert.equal((await call('POST', `/admin/v1/storage/signing-keys/${kid}/activate`)).statusCode, 409);
  keys = (await call('GET', '/admin/v1/storage/signing-keys')).json();
  assert.deepEqual(
    keys.map((k: { kid: string; status: string }) => [k.kid, k.status]),
    [
      [second, 'current'],
      [kid, 'revoked'],
      ['legacy', 'revoked'],
    ].sort((a, b) => (a[1] === 'current' ? -1 : b[1] === 'current' ? 1 : 0)),
  );
  // The secrets never leave the server.
  assert.ok(!JSON.stringify(keys).includes('secret'));
  const log = await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'storage.signing_key.%'`);
  assert.ok(log.rowCount! >= 4);
});

// ------------------------------------------------------------------------------ vector buckets

const vec = (op: string, body: object, key = service) =>
  s.app.inject({
    method: 'POST',
    url: `/storage/v1/vector/${op}`,
    headers: { apikey: key },
    payload: body,
    remoteAddress: newIp(),
  });

const MOVIES = [
  { key: 'alien', data: { float32: [0.9, 0.1, 0.0] }, metadata: { genre: 'scifi', year: 1979 } },
  { key: 'arrival', data: { float32: [0.8, 0.3, 0.1] }, metadata: { genre: 'scifi', year: 2016 } },
  { key: 'amelie', data: { float32: [0.0, 0.2, 0.95] }, metadata: { genre: 'romance', year: 2001 } },
  { key: 'heat', data: { float32: [0.2, 0.9, 0.1] }, metadata: { genre: 'crime', year: 1995, director: 'mann' } },
];

async function vectorSuite(bucket: string, afterPut?: () => Promise<void>) {
  assert.equal((await vec('CreateVectorBucket', { vectorBucketName: bucket })).statusCode, 200);
  assert.equal((await vec('CreateVectorBucket', { vectorBucketName: bucket })).statusCode, 409);
  const ci = await vec('CreateIndex', {
    vectorBucketName: bucket,
    indexName: 'movies',
    dataType: 'float32',
    dimension: 3,
    distanceMetric: 'cosine',
    metadataConfiguration: { nonFilterableMetadataKeys: ['director'] },
  });
  assert.equal(ci.statusCode, 200, ci.body);
  const ix = { vectorBucketName: bucket, indexName: 'movies' };
  assert.equal((await vec('PutVectors', { ...ix, vectors: MOVIES })).statusCode, 200);
  await afterPut?.();

  // Nearest first, with distances.
  const q = await vec('QueryVectors', {
    ...ix,
    queryVector: { float32: [1, 0.2, 0] },
    topK: 3,
    returnDistance: true,
    returnMetadata: true,
  });
  assert.equal(q.statusCode, 200, q.body);
  const hits = q.json().vectors;
  assert.deepEqual(
    hits.map((h: { key: string }) => h.key),
    ['alien', 'arrival', 'heat'],
  );
  assert.ok(hits[0].distance < hits[1].distance && hits[1].distance < hits[2].distance);
  assert.ok(Math.abs(hits[0].distance - (1 - (0.9 + 0.02) / (Math.sqrt(0.82) * Math.sqrt(1.04)))) < 1e-4);
  assert.equal(hits[0].metadata.genre, 'scifi');
  assert.equal(q.json().distanceMetric, 'cosine');

  // Filters.
  const f = async (filter: object) =>
    (await vec('QueryVectors', { ...ix, queryVector: { float32: [1, 0.2, 0] }, topK: 10, filter }))
      .json()
      .vectors.map((h: { key: string }) => h.key);
  assert.deepEqual(await f({ genre: 'scifi' }), ['alien', 'arrival']);
  assert.deepEqual(await f({ year: { $gte: 2000 } }), ['arrival', 'amelie']);
  assert.deepEqual(await f({ genre: { $in: ['romance', 'crime'] } }), ['heat', 'amelie']);
  assert.deepEqual(await f({ $or: [{ year: { $lt: 1980 } }, { genre: 'romance' }] }), ['alien', 'amelie']);
  assert.deepEqual(await f({ genre: { $ne: 'scifi' }, year: { $lt: 2000 } }), ['heat']);
  assert.deepEqual(await f({ director: { $exists: true } }).catch(() => 'refused'), 'refused');
  const bad = await vec('QueryVectors', { ...ix, queryVector: { float32: [1, 0] }, topK: 1 });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().message, /2 dimensions; the index has 3/);
  assert.equal(
    (await vec('QueryVectors', { ...ix, queryVector: { float32: [1, 0, 0] }, filter: { director: 'mann' } }))
      .statusCode,
    400,
    'non-filterable keys are refused',
  );

  // Get, list (paged and segmented), overwrite, delete.
  const g = await vec('GetVectors', { ...ix, keys: ['heat', 'nope'], returnData: true, returnMetadata: true });
  assert.deepEqual(g.json().vectors, [
    { key: 'heat', data: { float32: [0.2, 0.9, 0.1] }, metadata: MOVIES[3].metadata },
  ]);
  const p1 = (await vec('ListVectors', { ...ix, maxResults: 3 })).json();
  assert.equal(p1.vectors.length, 3);
  const p2 = (await vec('ListVectors', { ...ix, maxResults: 3, nextToken: p1.nextToken })).json();
  assert.deepEqual(
    [...p1.vectors, ...p2.vectors].map((v: { key: string }) => v.key),
    ['alien', 'amelie', 'arrival', 'heat'],
  );
  assert.equal(p2.nextToken, undefined);
  const segs = await Promise.all(
    [0, 1].map(async (i) => (await vec('ListVectors', { ...ix, segmentCount: 2, segmentIndex: i })).json().vectors),
  );
  assert.equal(segs[0].length + segs[1].length, 4);
  await vec('PutVectors', { ...ix, vectors: [{ key: 'heat', data: { float32: [1, 0.2, 0] }, metadata: {} }] });
  assert.equal((await f({})).at(0), 'heat', 'an overwrite replaces the vector');
  await vec('DeleteVectors', { ...ix, keys: ['heat'] });
  assert.equal((await f({})).length, 3);

  // Lists and descriptions.
  const info = (await vec('GetIndex', ix)).json().index;
  assert.deepEqual(
    [info.dimension, info.distanceMetric, info.metadataConfiguration.nonFilterableMetadataKeys],
    [3, 'cosine', ['director']],
  );
  const lb = (await vec('ListVectorBuckets', {})).json().vectorBuckets;
  assert.ok(
    lb.some(
      (b: { vectorBucketName: string; vectorCount: number }) => b.vectorBucketName === bucket && b.vectorCount === 3,
    ),
  );
  assert.equal((await vec('ListIndexes', { vectorBucketName: bucket })).json().indexes[0].vectorCount, 3);

  // A bucket with indexes can't be deleted; an empty one can.
  assert.equal((await vec('DeleteVectorBucket', { vectorBucketName: bucket })).statusCode, 409);
  assert.equal((await vec('DeleteIndex', ix)).statusCode, 200);
  assert.equal((await vec('DeleteVectorBucket', { vectorBucketName: bucket })).statusCode, 200);
  assert.equal((await vec('GetVectorBucket', { vectorBucketName: bucket })).statusCode, 404);
}

test('vector buckets without pgvector: exact distances in SQL, metadata filters, paging', async () => {
  await s.ctx.db.query(`DROP EXTENSION IF EXISTS vector CASCADE`);
  s.vectors.forget();
  await vectorSuite('plain-vectors');
});

test('vector buckets with pgvector: the same answers, through an HNSW index', async (t) => {
  if (!hasPgvector) return t.skip('pgvector is not installed on this database server');
  await s.ctx.db.query(`CREATE EXTENSION IF NOT EXISTS vector`);
  s.vectors.forget();
  await vectorSuite('hnsw-vectors', async () => {
    // An HNSW index for this vector index, and the nearest-neighbour query uses it.
    const ix = (await s.ctx.db.query(`SELECT id FROM bauta.vector_indexes WHERE bucket = 'hnsw-vectors'`)).rows[0].id;
    // The index is built concurrently in the background (M6.13): wait for that build.
    await s.vectors.indexes.settled('bauta', `vectors_hnsw_${ix}`);
    const c = await s.ctx.db.pool.connect();
    try {
      await c.query('BEGIN');
      const has = await c.query(`SELECT 1 FROM pg_indexes WHERE indexname = $1`, [`vectors_hnsw_${ix}`]);
      assert.equal(has.rowCount, 1, 'an HNSW index for this vector index');
      // The table is tiny, so make the planner show whether the HNSW index can serve the query.
      await c.query('SET LOCAL enable_seqscan = off');
      await c.query('SET LOCAL enable_bitmapscan = off');
      await c.query('SET LOCAL enable_sort = off');
      const r = await c.query(
        `EXPLAIN SELECT key FROM bauta.vectors v WHERE v.index_id = ${ix}
          ORDER BY (v.data::public.vector(3)) OPERATOR(public.<=>) ('{1,0,0}'::real[]::public.vector(3)) LIMIT 3`,
      );
      await c.query('ROLLBACK');
      assert.match(r.rows.map((x) => x['QUERY PLAN']).join('\n'), new RegExp(`vectors_hnsw_${ix}`));
    } finally {
      c.release();
    }
  });
  const idx = await s.ctx.db.query(`SELECT indexname FROM pg_indexes WHERE indexname LIKE 'vectors_hnsw_%'`);
  assert.equal(idx.rowCount, 0, 'dropped with its vector index');
});

test('vector buckets are server-side: user tokens and the anon key are refused', async () => {
  const anon = await s.ctx.jwt.anonKey;
  assert.equal((await vec('ListVectorBuckets', {}, anon)).statusCode, 403);
  const user = await s.ctx.jwt.signClaims({ sub: '00000000-0000-0000-0000-0000000000aa', role: 'authenticated' });
  assert.equal((await vec('ListVectorBuckets', {}, user)).statusCode, 403);
});

// ------------------------------------------------------------------------------ analytics buckets

const ice = (method: string, path: string, body?: unknown) =>
  s.app.inject({
    method: method as 'GET',
    url: `/storage/v1/iceberg${path}`,
    headers: { authorization: `Bearer ${service}` },
    ...(body !== undefined && { payload: body as object }),
    remoteAddress: newIp(),
  });

const SCHEMA = {
  type: 'struct',
  'schema-id': 0,
  fields: [
    { id: 7, name: 'id', required: true, type: 'long' },
    { id: 8, name: 'at', required: false, type: 'timestamptz' },
    {
      id: 9,
      name: 'tags',
      required: false,
      type: { type: 'list', 'element-id': 10, element: 'string', 'element-required': false },
    },
  ],
};

test('analytics buckets: an Iceberg REST catalog with namespaces, tables, commits and files in the bucket', async () => {
  const c = await call('POST', '/admin/v1/storage/analytics-buckets', { name: 'lake' });
  assert.equal(c.statusCode, 201, c.body);
  // An ordinary bucket is not a warehouse.
  assert.equal((await ice('GET', '/v1/config?warehouse=docs')).statusCode, 404);
  const cfg = (await ice('GET', '/v1/config?warehouse=lake')).json();
  assert.equal(cfg.overrides.prefix, 'lake');

  // Namespaces.
  assert.equal(
    (await ice('POST', '/v1/lake/namespaces', { namespace: ['sales'], properties: { owner: 'ops' } })).statusCode,
    200,
  );
  assert.equal((await ice('POST', '/v1/lake/namespaces', { namespace: ['sales'] })).statusCode, 409);
  assert.equal((await ice('POST', '/v1/lake/namespaces', { namespace: ['sales', 'eu'] })).statusCode, 200);
  assert.equal((await ice('POST', '/v1/lake/namespaces', { namespace: ['nope', 'x'] })).statusCode, 404);
  assert.deepEqual((await ice('GET', '/v1/lake/namespaces')).json().namespaces, [['sales']]);
  assert.deepEqual((await ice('GET', '/v1/lake/namespaces?parent=sales')).json().namespaces, [['sales', 'eu']]);
  assert.equal((await ice('HEAD', '/v1/lake/namespaces/sales%1Feu')).statusCode, 204);
  const props = await ice('POST', '/v1/lake/namespaces/sales/properties', {
    removals: ['owner', 'x'],
    updates: { team: 'bi' },
  });
  assert.deepEqual(props.json(), { updated: ['team'], removed: ['owner'], missing: ['x'] });

  // Create a table: fresh field ids, a metadata file in the bucket, S3 settings for engines.
  const ct = await ice('POST', '/v1/lake/namespaces/sales/tables', {
    name: 'orders',
    schema: SCHEMA,
    'partition-spec': {
      'spec-id': 0,
      fields: [{ 'source-id': 8, 'field-id': 1000, name: 'at_day', transform: 'day' }],
    },
    properties: { 'write.format.default': 'parquet' },
  });
  assert.equal(ct.statusCode, 200, ct.body);
  const t0 = ct.json();
  assert.deepEqual(
    t0.metadata.schemas[0].fields.map((f: { id: number }) => f.id),
    [1, 2, 3],
  );
  assert.equal(t0.metadata.schemas[0].fields[2].type['element-id'], 4);
  assert.equal(t0.metadata['last-column-id'], 4);
  assert.equal(t0.metadata['partition-specs'][0].fields[0]['source-id'], 2, 'partition source remapped');
  assert.equal(t0.metadata['last-partition-id'], 1000);
  assert.match(t0['metadata-location'], /^s3:\/\/lake\/sales\/orders-[0-9a-f]{8}\/metadata\/00000-.*\.metadata\.json$/);
  assert.match(t0.config['s3.endpoint'], /\/storage\/v1\/s3$/);
  const file = await s.ctx.db.query(`SELECT name FROM storage.objects WHERE bucket_id = 'lake'`);
  assert.equal(file.rowCount, 1);
  assert.equal(`s3://lake/${file.rows[0].name}`, t0['metadata-location']);

  // Commit a snapshot, as an engine does after writing data files.
  const snap = {
    'snapshot-id': 111,
    'sequence-number': 1,
    'timestamp-ms': Date.now(),
    'manifest-list': `${t0.metadata.location}/metadata/snap-111.avro`,
    summary: { operation: 'append', 'total-records': '42', 'total-data-files': '2', 'total-files-size': '9000' },
    'schema-id': 0,
  };
  const commit = (requirements: object[], updates: object[]) =>
    ice('POST', '/v1/lake/namespaces/sales/tables/orders', { requirements, updates });
  const r1 = await commit(
    [
      { type: 'assert-table-uuid', uuid: t0.metadata['table-uuid'] },
      { type: 'assert-ref-snapshot-id', ref: 'main', 'snapshot-id': null },
    ],
    [
      { action: 'add-snapshot', snapshot: snap },
      { action: 'set-snapshot-ref', 'ref-name': 'main', type: 'branch', 'snapshot-id': 111 },
    ],
  );
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(r1.json().metadata['current-snapshot-id'], 111);
  assert.equal(r1.json().metadata['metadata-log'][0]['metadata-file'], t0['metadata-location']);
  assert.match(r1.json()['metadata-location'], /\/metadata\/00001-/);

  // 64-bit snapshot ids (as engines make them) are kept exactly: a double would round this one.
  const big = '7860236321276482305';
  const raw = `{"requirements":[{"type":"assert-ref-snapshot-id","ref":"main","snapshot-id":111}],"updates":[
    {"action":"add-snapshot","snapshot":{"snapshot-id":${big},"parent-snapshot-id":111,"sequence-number":2,
     "timestamp-ms":${Date.now()},"manifest-list":"${t0.metadata.location}/metadata/snap-${big}.avro",
     "summary":{"operation":"append","total-records":"43"},"schema-id":0}},
    {"action":"set-snapshot-ref","ref-name":"main","type":"branch","snapshot-id":${big}}]}`;
  const rb = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/iceberg/v1/lake/namespaces/sales/tables/orders',
    headers: { authorization: `Bearer ${service}`, 'content-type': 'application/json' },
    payload: raw,
    remoteAddress: newIp(),
  });
  assert.equal(rb.statusCode, 200, rb.body);
  assert.match(rb.body, new RegExp(`"current-snapshot-id":${big}[,}]`));
  const reloaded = await ice('GET', '/v1/lake/namespaces/sales/tables/orders');
  assert.match(reloaded.body, new RegExp(`"snapshot-id":${big}[,}]`));
  const stored = await s.ctx.db.query(
    `SELECT metadata->>'current-snapshot-id' AS id FROM bauta.iceberg_tables WHERE name = 'orders'`,
  );
  assert.equal(stored.rows[0].id, big);

  // A concurrent writer that saw the old state loses: 409 CommitFailedException, nothing changes.
  const stale = await commit(
    [{ type: 'assert-ref-snapshot-id', ref: 'main', 'snapshot-id': null }],
    [{ action: 'set-properties', updates: { x: '1' } }],
  );
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.type, 'CommitFailedException');
  const loaded = (await ice('GET', '/v1/lake/namespaces/sales/tables/orders')).json();
  assert.equal(
    loaded['metadata-location'],
    JSON.parse(rb.body.replace(new RegExp(big, 'g'), '0'))['metadata-location'],
  );
  assert.equal(loaded.metadata.properties.x, undefined);

  // Schema evolution.
  const evolved = await commit(
    [
      { type: 'assert-current-schema-id', 'current-schema-id': 0 },
      { type: 'assert-last-assigned-field-id', 'last-assigned-field-id': 4 },
    ],
    [
      {
        action: 'add-schema',
        schema: {
          ...loaded.metadata.schemas[0],
          'schema-id': 1,
          fields: [
            ...loaded.metadata.schemas[0].fields,
            { id: 5, name: 'total', required: false, type: 'decimal(10,2)' },
          ],
        },
        'last-column-id': 5,
      },
      { action: 'set-current-schema', 'schema-id': -1 },
    ],
  );
  assert.equal(evolved.statusCode, 200, evolved.body);
  assert.equal(evolved.json().metadata['current-schema-id'], 1);
  assert.equal(evolved.json().metadata['last-column-id'], 5);

  // Studio's overview.
  const ov = (await call('GET', '/admin/v1/storage/analytics-buckets/lake')).json();
  assert.equal(ov.tables[0].records, 43);
  assert.deepEqual(
    ov.tables[0].columns.map((x: { name: string }) => x.name),
    ['id', 'at', 'tags', 'total'],
  );
  assert.equal(ov.tables[0].partitioned, true);
  const lst = (await call('GET', '/admin/v1/storage/analytics-buckets')).json();
  assert.deepEqual([lst[0].name, lst[0].namespaces, lst[0].tables], ['lake', 2, 1]);

  // Staged create, then the commit that creates it.
  const staged = await ice('POST', '/v1/lake/namespaces/sales/tables', {
    name: 'events',
    schema: SCHEMA,
    'stage-create': true,
  });
  assert.equal(staged.json()['metadata-location'], null);
  assert.equal((await ice('HEAD', '/v1/lake/namespaces/sales/tables/events')).statusCode, 404);
  const sm = staged.json().metadata;
  const created = await ice('POST', '/v1/lake/namespaces/sales/tables/events', {
    requirements: [{ type: 'assert-create' }],
    updates: [
      { action: 'assign-uuid', uuid: sm['table-uuid'] },
      { action: 'upgrade-format-version', 'format-version': 2 },
      { action: 'add-schema', schema: sm.schemas[0], 'last-column-id': sm['last-column-id'] },
      { action: 'set-current-schema', 'schema-id': -1 },
      { action: 'add-spec', spec: sm['partition-specs'][0] },
      { action: 'set-default-spec', 'spec-id': -1 },
      { action: 'add-sort-order', 'sort-order': sm['sort-orders'][0] },
      { action: 'set-default-sort-order', 'sort-order-id': -1 },
      { action: 'set-location', location: `s3://lake/sales/events` },
    ],
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().metadata['table-uuid'], sm['table-uuid']);

  // Rename, list, locations outside the bucket refused.
  assert.equal(
    (
      await ice('POST', '/v1/lake/tables/rename', {
        source: { namespace: ['sales'], name: 'events' },
        destination: { namespace: ['sales', 'eu'], name: 'clicks' },
      })
    ).statusCode,
    204,
  );
  assert.deepEqual((await ice('GET', '/v1/lake/namespaces/sales%1Feu/tables')).json().identifiers, [
    { namespace: ['sales', 'eu'], name: 'clicks' },
  ]);
  assert.equal(
    (await ice('POST', '/v1/lake/namespaces/sales/tables', { name: 'x', schema: SCHEMA, location: 's3://docs/x' }))
      .statusCode,
    400,
  );

  // A namespace with tables can't be dropped; the bucket can't be deleted while it has tables.
  assert.equal((await ice('DELETE', '/v1/lake/namespaces/sales')).statusCode, 409);
  assert.equal((await call('DELETE', '/admin/v1/storage/analytics-buckets/lake')).statusCode, 409);
  // Drop with purge deletes the table's files.
  assert.equal((await ice('DELETE', '/v1/lake/namespaces/sales/tables/orders?purgeRequested=true')).statusCode, 204);
  const left = await s.ctx.db.query(
    `SELECT name FROM storage.objects WHERE bucket_id = 'lake' AND name LIKE 'sales/orders-%'`,
  );
  assert.equal(left.rowCount, 0);
  assert.equal((await ice('GET', '/v1/lake/namespaces/sales/tables/orders')).json().error.type, 'NoSuchTableException');

  // Without a secret key: refused, in the catalog's error format.
  const anon = await s.app.inject({
    method: 'GET',
    url: '/storage/v1/iceberg/v1/lake/namespaces',
    remoteAddress: newIp(),
  });
  assert.equal(anon.statusCode, 401);
  assert.equal(anon.json().error.type, 'NotAuthorizedException');
});
