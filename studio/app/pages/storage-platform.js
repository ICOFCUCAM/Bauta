// @ts-check
import { api } from '../api.js';
import { bytes, confirmDialog, copyText, empty, formDialog, h, icon, pageHeader, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { storageTabs } from './storage-admin.js';

/** Storage platform pages (gap batch 8): vector buckets, analytics buckets, URL signing keys. */

const query = () => new URLSearchParams(location.hash.split('?')[1] ?? '');
const go = (/** @type {string} */ hash) => {
  location.hash = hash;
};
/** @param {string} op @param {object} body */
const vec = (op, body = {}) => api.post(`/storage/v1/vector/${op}`, body);

/** A code sample with a copy button. @param {string} label @param {string} code */
function sample(label, code) {
  return h(
    'div',
    { class: 'doc-example' },
    h(
      'div',
      { class: 'card-head' },
      h('strong', null, label),
      h('button', { class: 'ghost', type: 'button', onclick: () => void copyText(code) }, 'Copy'),
    ),
    h('pre', { class: 'code' }, code),
  );
}

// ---------------------------------------------------------------------------- vector buckets

export async function vectorsPage() {
  const q = query();
  const bucket = q.get('bucket');
  if (bucket)
    return q.get('index') ? vectorIndexPage(bucket, /** @type {string} */ (q.get('index'))) : vectorBucketPage(bucket);
  const { vectorBuckets } = await vec('ListVectorBuckets', { maxResults: 1000 });
  const create = async () => {
    const v = await formDialog(
      'New vector bucket',
      [{ name: 'name', label: 'Name', placeholder: 'embeddings', required: true }],
      'Create',
      {
        validate: (/** @type {any} */ x) =>
          /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(x.name)
            ? undefined
            : 'Use 3-63 lowercase letters, digits and hyphens, starting and ending with a letter or digit.',
      },
    );
    if (!v) return;
    try {
      await vec('CreateVectorBucket', { vectorBucketName: v.name });
      toast(`Vector bucket ${v.name} created`);
      go(`#/storage/~vectors?bucket=${encodeURIComponent(v.name)}`);
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      api.can('storage:write') ? h('button', { onclick: create }, icon('plus'), 'New vector bucket') : null,
      'Embeddings with metadata, searched by similarity',
    ),
    storageTabs('vectors'),
    vectorBuckets.length === 0
      ? empty(
          'No vector buckets yet. A vector bucket holds indexes of embeddings; your server code adds vectors and finds the nearest ones with a secret key.',
        )
      : h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Bucket', 'Indexes', 'Vectors', 'Created'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              vectorBuckets.map((/** @type {any} */ b) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h(
                      'a',
                      { href: `#/storage/~vectors?bucket=${encodeURIComponent(b.vectorBucketName)}` },
                      b.vectorBucketName,
                    ),
                  ),
                  h('td', null, String(b.indexCount)),
                  h('td', null, b.vectorCount.toLocaleString()),
                  h('td', null, when(new Date(b.creationTime * 1000).toISOString())),
                ),
              ),
            ),
          ),
        ),
    vectorSamples('embeddings', 'documents', 1536),
  );
}

/** @param {string} bucket @param {string} index @param {number} dim */
function vectorSamples(bucket, index, dim) {
  const js = `import { createClient } from '@supabase/supabase-js'

// Server-side only: vector buckets take a secret key.
const supabase = createClient(BAUTA_URL, BAUTA_SECRET_KEY)
const idx = supabase.storage.vectors.from('${bucket}').index('${index}')

await idx.putVectors({
  vectors: [{ key: 'doc-1', data: { float32: embedding /* ${dim} numbers */ }, metadata: { lang: 'en' } }],
})
const { data } = await idx.queryVectors({
  queryVector: { float32: queryEmbedding },
  topK: 5,
  filter: { lang: 'en' },
  returnDistance: true,
  returnMetadata: true,
})`;
  const curl = `curl -X POST "$BAUTA_URL/storage/v1/vector/QueryVectors" \\
  -H "apikey: $BAUTA_SECRET_KEY" -H "content-type: application/json" \\
  -d '{"vectorBucketName":"${bucket}","indexName":"${index}","queryVector":{"float32":[...]},"topK":5,"returnDistance":true}'`;
  return h(
    'section',
    { class: 'card' },
    h('h2', null, 'Use from your server'),
    h(
      'p',
      { class: 'muted' },
      'Filters take $eq, $ne, $gt, $gte, $lt, $lte, $in, $nin, $exists, $and and $or. With pgvector installed in the database, queries use an HNSW index; without it, distances are computed exactly in SQL.',
    ),
    sample('JavaScript', js),
    sample('curl', curl),
  );
}

/** @param {string} bucket */
async function vectorBucketPage(bucket) {
  const { indexes } = await vec('ListIndexes', { vectorBucketName: bucket, maxResults: 1000 });
  const create = async () => {
    const v = await formDialog(
      'New index',
      [
        { name: 'name', label: 'Name', placeholder: 'documents', required: true },
        {
          name: 'dimension',
          label: 'Dimensions (as your embedding model makes them)',
          type: 'number',
          value: '1536',
          required: true,
        },
        {
          name: 'metric',
          label: 'Distance',
          type: 'select',
          options: ['cosine', 'euclidean', 'dotproduct'],
          value: 'cosine',
        },
        { name: 'nonFilterable', label: 'Metadata keys never used in filters, comma-separated (optional)' },
      ],
      'Create',
      {
        validate: (/** @type {any} */ x) => {
          if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(x.name))
            return 'Use 3-63 lowercase letters, digits, dots and hyphens.';
          const d = Number(x.dimension);
          if (!Number.isInteger(d) || d < 1 || d > 4096) return 'Dimensions must be from 1 to 4096.';
          return undefined;
        },
      },
    );
    if (!v) return;
    try {
      await vec('CreateIndex', {
        vectorBucketName: bucket,
        indexName: v.name,
        dataType: 'float32',
        dimension: Number(v.dimension),
        distanceMetric: v.metric,
        metadataConfiguration: {
          nonFilterableMetadataKeys: String(v.nonFilterable ?? '')
            .split(',')
            .map((/** @type {string} */ k) => k.trim())
            .filter(Boolean),
        },
      });
      toast(`Index ${v.name} created`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const removeBucket = async () => {
    if (!(await confirmDialog(`Delete the vector bucket ${bucket}?`, 'Delete'))) return;
    try {
      await vec('DeleteVectorBucket', { vectorBucketName: bucket });
      toast('Vector bucket deleted');
      go('#/storage/~vectors');
    } catch (e) {
      reportError(e);
    }
  };
  const write = api.can('storage:write');
  return h(
    'div',
    null,
    pageHeader(
      bucket,
      write
        ? [
            h('button', { onclick: create }, icon('plus'), 'New index'),
            h(
              'button',
              {
                class: 'ghost',
                onclick: removeBucket,
                disabled: indexes.length > 0,
                title: indexes.length ? 'Delete its indexes first' : undefined,
              },
              'Delete bucket',
            ),
          ]
        : null,
      h('a', { href: '#/storage/~vectors' }, '← Vector buckets'),
    ),
    storageTabs('vectors'),
    indexes.length === 0
      ? empty('No indexes. An index holds vectors of one size, compared with one distance.')
      : h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Index', 'Dimensions', 'Distance', 'Vectors', 'Not filterable', 'Created', ''].map((x) =>
                  h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              indexes.map((/** @type {any} */ i) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h(
                      'a',
                      {
                        href: `#/storage/~vectors?bucket=${encodeURIComponent(bucket)}&index=${encodeURIComponent(i.indexName)}`,
                      },
                      i.indexName,
                    ),
                  ),
                  h('td', null, String(i.dimension)),
                  h('td', null, i.distanceMetric),
                  h('td', null, i.vectorCount.toLocaleString()),
                  h('td', null, i.metadataConfiguration.nonFilterableMetadataKeys.join(', ') || '—'),
                  h('td', null, when(new Date(i.creationTime * 1000).toISOString())),
                  h(
                    'td',
                    { class: 'row-actions' },
                    write
                      ? h(
                          'button',
                          {
                            class: 'ghost',
                            onclick: async () => {
                              if (
                                !(await confirmDialog(
                                  `Delete the index ${i.indexName} and its ${i.vectorCount} vectors? This cannot be undone.`,
                                  'Delete',
                                ))
                              )
                                return;
                              try {
                                await vec('DeleteIndex', { vectorBucketName: bucket, indexName: i.indexName });
                                refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Delete',
                        )
                      : null,
                  ),
                ),
              ),
            ),
          ),
        ),
    vectorSamples(bucket, indexes[0]?.indexName ?? 'documents', indexes[0]?.dimension ?? 1536),
  );
}

/** Browse an index's vectors and find the nearest ones to any of them. @param {string} bucket @param {string} index */
async function vectorIndexPage(bucket, index) {
  const ix = { vectorBucketName: bucket, indexName: index };
  const q = query();
  const [{ index: info }, page] = await Promise.all([
    vec('GetIndex', ix),
    vec('ListVectors', { ...ix, maxResults: 50, returnMetadata: true, nextToken: q.get('after') || undefined }),
  ]);
  const results = h('div', { 'aria-live': 'polite' });
  const filterInput = /** @type {HTMLInputElement} */ (
    h('input', { placeholder: '{"lang": "en"}', 'aria-label': 'Metadata filter (JSON)' })
  );
  const similar = async (/** @type {string} */ key) => {
    let filter;
    try {
      filter = filterInput.value.trim() ? JSON.parse(filterInput.value) : undefined;
    } catch {
      toast('The filter is not valid JSON', 'error');
      return;
    }
    try {
      const { vectors } = await vec('GetVectors', { ...ix, keys: [key], returnData: true });
      if (!vectors.length) return;
      const r = await vec('QueryVectors', {
        ...ix,
        queryVector: vectors[0].data,
        topK: 10,
        filter,
        returnDistance: true,
        returnMetadata: true,
      });
      results.replaceChildren(
        h('h2', null, `Nearest to ${key}`),
        h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Key', 'Distance', 'Metadata'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            r.vectors.map((/** @type {any} */ v) =>
              h(
                'tr',
                null,
                h('td', null, h('code', null, v.key)),
                h('td', null, v.distance.toFixed(4)),
                h('td', null, h('code', null, JSON.stringify(v.metadata))),
              ),
            ),
          ),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      `${bucket} / ${index}`,
      null,
      h('a', { href: `#/storage/~vectors?bucket=${encodeURIComponent(bucket)}` }, `← ${bucket}`),
    ),
    storageTabs('vectors'),
    h(
      'div',
      { class: 'stats' },
      stat('Dimensions', String(info.dimension)),
      stat('Distance', info.distanceMetric),
      stat('Not filterable', info.metadataConfiguration.nonFilterableMetadataKeys.join(', ') || 'none'),
    ),
    h('label', { class: 'inline' }, h('span', null, 'Filter for “Find similar”'), filterInput),
    page.vectors.length === 0
      ? empty('No vectors in this index yet. Add them with PutVectors from your server.')
      : h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Key', 'Metadata', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              page.vectors.map((/** @type {any} */ v) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('code', null, v.key)),
                  h('td', null, h('code', null, JSON.stringify(v.metadata))),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h('button', { class: 'ghost', onclick: () => similar(v.key) }, 'Find similar'),
                  ),
                ),
              ),
            ),
          ),
        ),
    page.nextToken
      ? h(
          'p',
          null,
          h(
            'a',
            {
              href: `#/storage/~vectors?bucket=${encodeURIComponent(bucket)}&index=${encodeURIComponent(index)}&after=${encodeURIComponent(page.nextToken)}`,
            },
            'Next 50 →',
          ),
        )
      : null,
    results,
  );
}

// ---------------------------------------------------------------------------- analytics buckets

export async function analyticsBucketsPage() {
  const name = query().get('bucket');
  if (name) return analyticsBucketPage(name);
  const buckets = await api.get('/admin/v1/storage/analytics-buckets');
  const create = async () => {
    const v = await formDialog(
      'New analytics bucket',
      [{ name: 'name', label: 'Name (the warehouse name engines use)', placeholder: 'lake', required: true }],
      'Create',
      {
        validate: (/** @type {any} */ x) =>
          /^[a-z0-9][a-z0-9_-]{1,62}$/.test(x.name)
            ? undefined
            : 'Use 2-63 lowercase letters, digits, hyphens and underscores.',
      },
    );
    if (!v) return;
    try {
      await api.post('/admin/v1/storage/analytics-buckets', { name: v.name });
      toast(`Analytics bucket ${v.name} created`);
      go(`#/storage/~analytics?bucket=${encodeURIComponent(v.name)}`);
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      api.can('storage:write') ? h('button', { onclick: create }, icon('plus'), 'New analytics bucket') : null,
      'Apache Iceberg tables for DuckDB, Spark, Trino and other engines',
    ),
    storageTabs('analytics'),
    buckets.length === 0
      ? empty(
          'No analytics buckets yet. An analytics bucket stores Apache Iceberg tables: engines write Parquet files to it and BautaBase keeps the catalog.',
        )
      : h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Bucket', 'Namespaces', 'Tables', 'Files', 'Created'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              buckets.map((/** @type {any} */ b) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('a', { href: `#/storage/~analytics?bucket=${encodeURIComponent(b.name)}` }, b.name)),
                  h('td', null, String(b.namespaces)),
                  h('td', null, String(b.tables)),
                  h('td', null, bytes(Number(b.size_bytes))),
                  h('td', null, when(b.created_at)),
                ),
              ),
            ),
          ),
        ),
  );
}

/** @param {string} name */
async function analyticsBucketPage(name) {
  const o = await api.get(`/admin/v1/storage/analytics-buckets/${encodeURIComponent(name)}`);
  const origin = location.origin;
  const catalog = `${origin}/storage/v1/iceberg`;
  const s3 = `${origin}/storage/v1/s3`;
  const remove = async () => {
    if (!(await confirmDialog(`Delete the analytics bucket ${name}?`, 'Delete'))) return;
    try {
      await api.del(`/admin/v1/storage/analytics-buckets/${encodeURIComponent(name)}`);
      toast('Analytics bucket deleted');
      go('#/storage/~analytics');
    } catch (e) {
      reportError(e);
    }
  };
  const py = `from pyiceberg.catalog import load_catalog

catalog = load_catalog("bauta", **{
    "type": "rest",
    "uri": "${catalog}",
    "warehouse": "${name}",
    "token": BAUTA_SECRET_KEY,
    "s3.endpoint": "${s3}",
    "s3.access-key-id": S3_ACCESS_KEY_ID,      # Storage → S3 & delivery
    "s3.secret-access-key": S3_SECRET_ACCESS_KEY,
    "s3.region": "us-east-1",
})
catalog.create_namespace("analytics")
table = catalog.create_table("analytics.events", schema=arrow_table.schema)
table.append(arrow_table)
print(table.scan(row_filter="country == 'NO'").to_pandas())`;
  const duck = `INSTALL iceberg; LOAD iceberg; INSTALL httpfs; LOAD httpfs;
CREATE SECRET bauta_s3 (TYPE s3, KEY_ID '<S3 access key id>', SECRET '<S3 secret>',
  ENDPOINT '${new URL(s3).host}${new URL(s3).pathname}', URL_STYLE 'path', USE_SSL ${location.protocol === 'https:'});
CREATE SECRET bauta_catalog (TYPE iceberg, TOKEN '<secret key>');
ATTACH '${name}' AS lake (TYPE iceberg, ENDPOINT '${catalog}', SECRET bauta_catalog);
SELECT count(*) FROM lake.analytics.events;`;
  const spark = `spark.sql.catalog.bauta = org.apache.iceberg.spark.SparkCatalog
spark.sql.catalog.bauta.type = rest
spark.sql.catalog.bauta.uri = ${catalog}
spark.sql.catalog.bauta.warehouse = ${name}
spark.sql.catalog.bauta.token = <secret key>
spark.sql.catalog.bauta.io-impl = org.apache.iceberg.aws.s3.S3FileIO
spark.sql.catalog.bauta.s3.endpoint = ${s3}
spark.sql.catalog.bauta.s3.path-style-access = true`;
  return h(
    'div',
    null,
    pageHeader(
      name,
      api.can('storage:write')
        ? h(
            'button',
            {
              class: 'ghost',
              onclick: remove,
              disabled: o.tables.length > 0,
              title: o.tables.length ? 'Drop its tables first' : undefined,
            },
            'Delete bucket',
          )
        : null,
      h('a', { href: '#/storage/~analytics' }, '← Analytics buckets'),
    ),
    storageTabs('analytics'),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Connection'),
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Catalog URI'),
        h('dd', null, h('code', null, catalog)),
        h('dt', null, 'Warehouse'),
        h('dd', null, h('code', null, name)),
        h('dt', null, 'Catalog token'),
        h('dd', null, 'a secret API key (API → API keys)'),
        h('dt', null, 'S3 endpoint'),
        h('dd', null, h('code', null, s3), ' — path-style, with an S3 access key'),
      ),
    ),
    h('h2', null, 'Tables'),
    o.tables.length === 0
      ? empty(
          o.namespaces.length
            ? `Namespaces: ${o.namespaces.map((/** @type {any} */ n) => n.namespace.join('.')).join(', ')}. No tables yet: create one from an engine.`
            : 'No namespaces or tables yet: connect an engine and create them.',
        )
      : h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Table', 'Columns', 'Rows', 'Data files', 'Size', 'Snapshots', 'Updated'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              o.tables.map((/** @type {any} */ t) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('code', null, `${t.namespace.join('.')}.${t.name}`),
                    t.partitioned ? h('small', { class: 'muted' }, ' partitioned') : null,
                  ),
                  h(
                    'td',
                    null,
                    t.columns
                      .map((/** @type {any} */ c) => `${c.name} ${c.type}${c.required ? ' not null' : ''}`)
                      .join(', '),
                  ),
                  h('td', null, t.records === null ? '—' : t.records.toLocaleString()),
                  h('td', null, t.data_files === null ? '—' : String(t.data_files)),
                  h('td', null, t.size_bytes === null ? '—' : bytes(t.size_bytes)),
                  h('td', null, String(t.snapshots)),
                  h('td', null, when(t.updated_at)),
                ),
              ),
            ),
          ),
        ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Connect an engine'),
      sample('PyIceberg', py),
      sample('DuckDB', duck),
      sample('Spark', spark),
    ),
  );
}

// ---------------------------------------------------------------------------- URL signing keys

/** The "URL signing keys" section of the S3 & delivery page. */
export async function signingKeysSection() {
  const keys = await api.get('/admin/v1/storage/signing-keys');
  const manage = api.can('security:write');
  const act = async (/** @type {string} */ kid, /** @type {'activate' | 'revoke'} */ what) => {
    const message =
      what === 'revoke'
        ? kid === 'legacy'
          ? 'Revoke the legacy key? Every signed URL made before signing keys existed stops working at once.'
          : `Revoke ${kid}? Every signed URL it made stops working at once.`
        : `Sign new URLs with ${kid}? URLs signed by the current key keep working until you revoke it.`;
    if (!(await confirmDialog(message, what === 'revoke' ? 'Revoke' : 'Activate'))) return;
    try {
      await api.post(`/admin/v1/storage/signing-keys/${encodeURIComponent(kid)}/${what}`);
      toast(what === 'revoke' ? 'Key revoked' : 'Key activated');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const create = async () => {
    const v = await formDialog(
      'New URL signing key',
      [
        { name: 'description', label: 'Why (optional)', placeholder: 'Quarterly rotation' },
        { name: 'activate', label: 'Start signing with it now', type: 'checkbox', value: true },
      ],
      'Create',
    );
    if (!v) return;
    try {
      await api.post('/admin/v1/storage/signing-keys', { description: v.description, activate: v.activate });
      toast('Signing key created');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    null,
    h(
      'div',
      { class: 'card-head' },
      h('h2', null, 'URL signing keys'),
      manage ? h('button', { onclick: create }, icon('key'), 'New signing key') : null,
    ),
    h(
      'p',
      { class: 'muted' },
      'These keys sign download, image and upload URLs. Rotate by creating a key and activating it: links signed earlier keep working until you revoke their key. Revoke a key to cancel every link it signed, for example after a link leaked.',
    ),
    h(
      'div',
      { class: 'table-scroll' },
      h(
        'table',
        { class: 'grid' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            ['Key', 'Status', 'Description', 'Created', ''].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          keys.map((/** @type {any} */ k) =>
            h(
              'tr',
              { class: k.status === 'revoked' ? 'muted' : '' },
              h('td', null, h('code', null, k.kid)),
              h(
                'td',
                null,
                h(
                  'span',
                  { class: `badge ${k.status === 'current' ? 'good' : k.status === 'revoked' ? 'bad' : ''}` },
                  k.status,
                ),
              ),
              h('td', null, k.description || '—'),
              h(
                'td',
                null,
                when(k.created_at),
                k.created_by ? h('small', { class: 'muted' }, ` by ${k.created_by}`) : null,
              ),
              h(
                'td',
                { class: 'row-actions' },
                manage && (k.status === 'standby' || k.status === 'previous')
                  ? h('button', { class: 'ghost', onclick: () => act(k.kid, 'activate') }, 'Activate')
                  : null,
                manage && k.status !== 'current' && k.status !== 'revoked'
                  ? h('button', { class: 'ghost', onclick: () => act(k.kid, 'revoke') }, 'Revoke')
                  : null,
              ),
            ),
          ),
        ),
      ),
    ),
  );
}
