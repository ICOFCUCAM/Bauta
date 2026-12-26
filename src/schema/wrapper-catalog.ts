/**
 * Supabase Wrappers (batch 9 theme 8): the foreign data wrappers of the `wrappers` extension
 * (https://github.com/supabase/wrappers), set up from Studio the way Supabase's dashboard does —
 * a form per service, secrets stored in the vault, and tables chosen from the objects each
 * service offers instead of typed options.
 *
 * Each entry names the handler and validator functions the extension provides; BautaBase creates the
 * FOREIGN DATA WRAPPER from them. Wasm wrappers (Paddle, Snowflake, Cal.com...) all use
 * `wasm_fdw_handler` and load their package from the wrappers project's releases, pinned to a
 * version and checksum. Option names follow the wrappers documentation.
 */

export interface CatalogField {
  name: string;
  label: string;
  required?: boolean;
  /** Stored in the vault; the option holds the secret's id. */
  vault?: boolean;
  default?: string;
  hint?: string;
}

/** A table the service offers: its options and the columns to start from. */
export interface CatalogObject {
  label: string;
  /** Options set for every table of this object. */
  options: Record<string, string>;
  /** Options asked for (a collection name, a key...). */
  ask?: CatalogField[];
  /** `name type` per line, to start from. */
  columns: string;
}

export interface HostedWrapper {
  id: string;
  label: string;
  description: string;
  /** The FOREIGN DATA WRAPPER created for it. */
  fdw: string;
  handler: string;
  validator: string;
  /** Oldest `wrappers` extension version that has it. */
  minVersion: string;
  server: CatalogField[];
  objects: CatalogObject[];
  /** IMPORT FOREIGN SCHEMA: the remote schema to import, and options it takes. */
  import?: { schema: string; schemaLabel?: string; options?: CatalogField[] };
  /** The wasm package (wasm wrappers only). */
  wasm?: { name: string; version: string; checksum: string; file: string };
  docs: string;
}

const DOCS = 'https://supabase.com/docs/guides/database/extensions/wrappers';
const ROWID: CatalogField = {
  name: 'rowid_column',
  label: 'Row id column (for inserts, updates and deletes)',
  hint: 'Leave empty for read-only',
};
const ATTRS = 'id text\nattrs jsonb';
/** Objects that all read as `id` plus the whole object in `attrs`. */
const simple = (list: [string, string][], columns = ATTRS, ask: CatalogField[] = []): CatalogObject[] =>
  list.map(([label, object]) => ({ label, options: { object }, columns, ask }));
const apiKey = (label = 'API key'): CatalogField => ({ name: 'api_key_id', label, required: true, vault: true });
const apiUrl = (url: string): CatalogField => ({ name: 'api_url', label: 'API URL', default: url });
const wasm = (id: string, version: string, checksum: string) => ({
  name: `supabase:${id}-fdw`,
  version,
  checksum,
  file: `https://github.com/supabase/wrappers/releases/download/wasm_${id.replace(/-/g, '_')}_fdw_v${version}/${id}_fdw.wasm`,
});
const AWS = (prefix = 'vault_'): CatalogField[] => [
  { name: `${prefix}access_key_id`, label: 'Access key ID', required: true, vault: true },
  { name: `${prefix}secret_access_key`, label: 'Secret access key', required: true, vault: true },
];

export const HOSTED_WRAPPERS: HostedWrapper[] = [
  {
    id: 'stripe',
    label: 'Stripe',
    description: 'Customers, subscriptions, invoices and payments in your Stripe account, as tables',
    fdw: 'stripe_wrapper',
    handler: 'stripe_fdw_handler',
    validator: 'stripe_fdw_validator',
    minVersion: '0.1.0',
    server: [apiKey('Secret key (sk_...)'), apiUrl('https://api.stripe.com/v1')],
    objects: [
      ...(
        [
          ['Accounts', 'accounts', true],
          ['Balance transactions', 'balance_transactions', false],
          ['Charges', 'charges', false],
          ['Checkout sessions', 'checkout/sessions', true],
          ['Customers', 'customers', true],
          ['Disputes', 'disputes', false],
          ['Events', 'events', false],
          ['Files', 'files', false],
          ['File links', 'file_links', false],
          ['Invoices', 'invoices', false],
          ['Mandates', 'mandates', false],
          ['Meters', 'billing/meters', false],
          ['Payment intents', 'payment_intents', false],
          ['Payouts', 'payouts', false],
          ['Prices', 'prices', false],
          ['Products', 'products', true],
          ['Refunds', 'refunds', false],
          ['Setup attempts', 'setup_attempts', false],
          ['Setup intents', 'setup_intents', false],
          ['Subscriptions', 'subscriptions', true],
          ['Tokens', 'tokens', false],
          ['Top-ups', 'topups', false],
          ['Transfers', 'transfers', false],
        ] as [string, string, boolean][]
      ).map(([label, object, writable]) => ({
        label,
        options: (writable ? { object, rowid_column: 'id' } : { object }) as Record<string, string>,
        columns: ATTRS,
      })),
      {
        label: 'Balance',
        options: { object: 'balance' },
        columns: 'balance_type text\namount bigint\ncurrency text\nattrs jsonb',
      },
    ],
    import: { schema: 'stripe' },
    docs: `${DOCS}/stripe`,
  },
  {
    id: 'firebase',
    label: 'Firebase',
    description: 'Firebase Authentication users and Firestore collections',
    fdw: 'firebase_wrapper',
    handler: 'firebase_fdw_handler',
    validator: 'firebase_fdw_validator',
    minVersion: '0.1.0',
    server: [
      { name: 'project_id', label: 'Project ID', required: true },
      { name: 'sa_key_id', label: 'Service account key (JSON)', required: true, vault: true },
    ],
    objects: [
      {
        label: 'Users',
        options: {
          object: 'auth/users',
          base_url: 'https://identitytoolkit.googleapis.com/v1/projects',
          limit: '10000',
        },
        columns: 'uid text\nemail text\ncreated_at timestamp\nattrs jsonb',
      },
      {
        label: 'Firestore collection',
        options: { base_url: 'https://firestore.googleapis.com/v1beta1/projects', limit: '10000' },
        ask: [{ name: 'object', label: 'Collection', required: true, hint: 'firestore/<collection id>' }],
        columns: 'name text\ncreated_at timestamp\nupdated_at timestamp\nattrs jsonb',
      },
    ],
    docs: `${DOCS}/firebase`,
  },
  {
    id: 's3',
    label: 'AWS S3',
    description: 'CSV, JSON and Parquet files in an S3 bucket, read as tables',
    fdw: 's3_wrapper',
    handler: 's3_fdw_handler',
    validator: 's3_fdw_validator',
    minVersion: '0.1.0',
    server: [...AWS(), { name: 'aws_region', label: 'Region', required: true, default: 'us-east-1' }],
    objects: [
      {
        label: 'S3 file',
        options: {},
        ask: [
          { name: 'uri', label: 'File', required: true, hint: 's3://bucket/path/file.csv' },
          { name: 'format', label: 'Format', required: true, default: 'csv', hint: 'csv, jsonl or parquet' },
          { name: 'has_header', label: 'First line is a header (CSV)', default: 'true' },
          { name: 'compress', label: 'Compression', hint: 'gzip, bzip2, xz or zlib; empty for none' },
        ],
        columns: 'name text',
      },
    ],
    docs: `${DOCS}/s3`,
  },
  {
    id: 's3_vectors',
    label: 'AWS S3 Vectors',
    description: 'Vector indexes in an S3 vector bucket, queried with SQL',
    fdw: 's3_vectors_wrapper',
    handler: 's3_vectors_fdw_handler',
    validator: 's3_vectors_fdw_validator',
    minVersion: '0.5.6',
    server: [
      ...AWS(),
      { name: 'aws_region', label: 'Region', required: true, default: 'us-east-1' },
      { name: 'endpoint_url', label: 'Endpoint URL', hint: 'Only for an S3-compatible service' },
    ],
    objects: [],
    import: {
      schema: 's3_vectors',
      options: [{ name: 'bucket_name', label: 'Vector bucket', required: true }],
    },
    docs: `${DOCS}/s3-vectors`,
  },
  {
    id: 'clickhouse',
    label: 'ClickHouse',
    description: 'Tables in a ClickHouse database, readable and writable',
    fdw: 'clickhouse_wrapper',
    handler: 'click_house_fdw_handler',
    validator: 'click_house_fdw_validator',
    minVersion: '0.1.0',
    server: [
      {
        name: 'conn_string_id',
        label: 'Connection string',
        required: true,
        vault: true,
        hint: 'tcp://user:password@host:9000/database',
      },
    ],
    objects: [
      {
        label: 'ClickHouse table',
        options: {},
        ask: [{ name: 'table', label: 'Remote table (or a query in parentheses)', required: true }, ROWID],
        columns: 'id bigint\nname text',
      },
    ],
    docs: `${DOCS}/clickhouse`,
  },
  {
    id: 'bigquery',
    label: 'BigQuery',
    description: 'Tables in a Google BigQuery dataset',
    fdw: 'bigquery_wrapper',
    handler: 'big_query_fdw_handler',
    validator: 'big_query_fdw_validator',
    minVersion: '0.1.0',
    server: [
      { name: 'project_id', label: 'Project ID', required: true },
      { name: 'dataset_id', label: 'Dataset ID', required: true },
      { name: 'sa_key_id', label: 'Service account key (JSON)', required: true, vault: true },
    ],
    objects: [
      {
        label: 'BigQuery table',
        options: {},
        ask: [
          { name: 'table', label: 'Remote table (or a query in parentheses)', required: true },
          { name: 'location', label: 'Location', default: 'US' },
          { name: 'timeout', label: 'Timeout (ms)', default: '30000' },
          ROWID,
        ],
        columns: 'id bigint\nname text',
      },
    ],
    docs: `${DOCS}/bigquery`,
  },
  {
    id: 'airtable',
    label: 'Airtable',
    description: 'Tables and views in an Airtable base',
    fdw: 'airtable_wrapper',
    handler: 'airtable_fdw_handler',
    validator: 'airtable_fdw_validator',
    minVersion: '0.1.0',
    server: [apiKey('Personal access token')],
    objects: [
      {
        label: 'Airtable table',
        options: {},
        ask: [
          { name: 'base_id', label: 'Base ID', required: true, hint: 'app...' },
          { name: 'table_id', label: 'Table ID', required: true, hint: 'tbl...' },
          { name: 'view_id', label: 'View ID (optional)', hint: 'viw...' },
        ],
        columns: 'name text\nnotes text',
      },
    ],
    docs: `${DOCS}/airtable`,
  },
  {
    id: 'logflare',
    label: 'Logflare',
    description: 'Logflare endpoints, queried as tables',
    fdw: 'logflare_wrapper',
    handler: 'logflare_fdw_handler',
    validator: 'logflare_fdw_validator',
    minVersion: '0.1.0',
    server: [apiKey()],
    objects: [
      {
        label: 'Logflare endpoint',
        options: {},
        ask: [{ name: 'endpoint', label: 'Endpoint ID', required: true }],
        columns: 'id text\ntimestamp text\nevent_message text\n_result text',
      },
    ],
    docs: `${DOCS}/logflare`,
  },
  {
    id: 'auth0',
    label: 'Auth0',
    description: 'The users of an Auth0 tenant',
    fdw: 'auth0_wrapper',
    handler: 'auth0_fdw_handler',
    validator: 'auth0_fdw_validator',
    minVersion: '0.3.0',
    server: [
      apiKey('Management API token'),
      { name: 'url', label: 'Users URL', required: true, hint: 'https://<tenant>.<region>.auth0.com/api/v2/users' },
    ],
    objects: [
      {
        label: 'Users',
        options: { object: 'users' },
        columns: 'user_id text\nemail text\nemail_verified boolean\ncreated_at text\nupdated_at text\nname text',
      },
    ],
    docs: `${DOCS}/auth0`,
  },
  {
    id: 'cognito',
    label: 'AWS Cognito',
    description: 'The users of an AWS Cognito user pool',
    fdw: 'cognito_wrapper',
    handler: 'cognito_fdw_handler',
    validator: 'cognito_fdw_validator',
    minVersion: '0.3.0',
    server: [
      { name: 'aws_access_key_id', label: 'Access key ID', required: true },
      { name: 'api_key_id', label: 'Secret access key', required: true, vault: true },
      { name: 'region', label: 'Region', required: true },
      { name: 'user_pool_id', label: 'User pool ID', required: true },
    ],
    objects: [
      {
        label: 'Users',
        options: { object: 'users' },
        columns: 'username text\nemail text\nstatus text\ncreated_at timestamp\nattributes jsonb',
      },
    ],
    import: { schema: 'cognito' },
    docs: `${DOCS}/cognito`,
  },
  {
    id: 'redis',
    label: 'Redis',
    description: 'Lists, sets, sorted sets, hashes and streams in Redis',
    fdw: 'redis_wrapper',
    handler: 'redis_fdw_handler',
    validator: 'redis_fdw_validator',
    minVersion: '0.3.0',
    server: [
      {
        name: 'conn_url_id',
        label: 'Connection URL',
        required: true,
        vault: true,
        hint: 'redis://user:password@host:6379/0',
      },
    ],
    objects: [
      ...(
        [
          ['List', 'list', 'element text'],
          ['Set', 'set', 'element text'],
          ['Sorted set', 'zset', 'element text'],
          ['Hash', 'hash', 'key text\nvalue text'],
          ['Stream', 'stream', 'id text\nitems jsonb'],
        ] as [string, string, string][]
      ).map(([label, src_type, columns]) => ({
        label,
        options: { src_type },
        ask: [{ name: 'src_key', label: 'Key', required: true }],
        columns,
      })),
      ...(
        [
          ['Several lists', 'multi_list'],
          ['Several sets', 'multi_set'],
          ['Several hashes', 'multi_hash'],
          ['Several sorted sets', 'multi_zset'],
        ] as [string, string][]
      ).map(([label, src_type]) => ({
        label,
        options: { src_type },
        ask: [{ name: 'src_key', label: 'Key pattern', required: true, hint: 'list:*' }],
        columns: 'key text\nitems jsonb',
      })),
    ],
    docs: `${DOCS}/redis`,
  },
  {
    id: 'iceberg',
    label: 'Apache Iceberg',
    description: 'Iceberg tables in AWS S3 Tables or behind a REST catalog',
    fdw: 'iceberg_wrapper',
    handler: 'iceberg_fdw_handler',
    validator: 'iceberg_fdw_validator',
    minVersion: '0.5.3',
    server: [
      { name: 'vault_aws_access_key_id', label: 'Access key ID', vault: true },
      { name: 'vault_aws_secret_access_key', label: 'Secret access key', vault: true },
      { name: 'region_name', label: 'Region' },
      { name: 'vault_aws_s3table_bucket_arn', label: 'S3 Tables bucket ARN', vault: true, hint: 'For AWS S3 Tables' },
      { name: 'vault_token', label: 'Catalog token', vault: true, hint: 'For a REST catalog' },
      { name: 'warehouse', label: 'Warehouse', hint: 'For a REST catalog' },
      { name: 's3.endpoint', label: 'S3 endpoint', hint: 'For a REST catalog with S3-compatible storage' },
      { name: 'catalog_uri', label: 'Catalog URI', hint: 'For a REST catalog' },
    ],
    objects: [],
    import: { schema: '', schemaLabel: 'Namespace' },
    docs: `${DOCS}/iceberg`,
  },
  {
    id: 'paddle',
    label: 'Paddle',
    description: 'Customers, products and subscriptions in Paddle',
    fdw: 'paddle_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('paddle', '0.1.1', 'c5ac70bb2eef33693787b7d4efce9a83cde8d4fa40889d2037403a51263ba657'),
    server: [apiUrl('https://api.paddle.com'), apiKey()],
    objects: simple(
      [
        ['Customers', 'customers'],
        ['Products', 'products'],
        ['Prices', 'prices'],
        ['Subscriptions', 'subscriptions'],
        ['Transactions', 'transactions'],
      ],
      ATTRS,
      [ROWID],
    ),
    docs: `${DOCS}/paddle`,
  },
  {
    id: 'snowflake',
    label: 'Snowflake',
    description: 'Tables in a Snowflake warehouse',
    fdw: 'snowflake_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('snowflake', '0.1.1', '7aaafc7edc1726bc93ddc04452d41bda9e1a264a1df2ea9bf1b00b267543b860'),
    server: [
      { name: 'account_identifier', label: 'Account identifier', required: true, hint: 'MYORG-MYACCOUNT' },
      { name: 'user', label: 'User', required: true },
      { name: 'public_key_fingerprint', label: 'Public key fingerprint', required: true },
      { name: 'private_key_id', label: 'Private key (PEM)', required: true, vault: true },
    ],
    objects: [
      {
        label: 'Snowflake table',
        options: {},
        ask: [{ name: 'table', label: 'Remote table (or a query in parentheses)', required: true }, ROWID],
        columns: 'id bigint\nname text',
      },
    ],
    docs: `${DOCS}/snowflake`,
  },
  {
    id: 'cal',
    label: 'Cal.com',
    description: 'Bookings, event types and schedules in Cal.com',
    fdw: 'cal_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('cal', '0.1.0', 'bca8a82d6c5f8da0aa58011940c4ddb40bb2c909c02dd89b488289c4fff890c1'),
    server: [apiUrl('https://api.cal.com/v2'), apiKey()],
    objects: simple(
      [
        ['My profile', 'my_profile'],
        ['Event types', 'event-types'],
        ['Bookings', 'bookings'],
        ['Calendars', 'calendars'],
        ['Schedules', 'schedules'],
        ['Conferencing', 'conferencing'],
      ],
      'attrs jsonb',
    ),
    docs: `${DOCS}/cal`,
  },
  {
    id: 'calendly',
    label: 'Calendly',
    description: 'Event types, scheduled events and members in Calendly',
    fdw: 'calendly_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('calendly', '0.1.0', 'aa17f1ce2b48b5d8d6cee4f61df4d6b23e9a333c3e5c7a10cec9aae619c156b9'),
    server: [
      {
        name: 'organization',
        label: 'Organization URI',
        required: true,
        hint: 'https://api.calendly.com/organizations/...',
      },
      apiUrl('https://api.calendly.com'),
      apiKey('Personal access token'),
    ],
    objects: simple(
      [
        ['Current user', 'current_user'],
        ['Event types', 'event_types'],
        ['Groups', 'groups'],
        ['Organization memberships', 'organization_memberships'],
        ['Scheduled events', 'scheduled_events'],
      ],
      'uri text\nattrs jsonb',
    ),
    docs: `${DOCS}/calendly`,
  },
  {
    id: 'clerk',
    label: 'Clerk',
    description: 'Users, organizations and invitations in Clerk',
    fdw: 'clerk_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('clerk', '0.1.0', '613be26b59fa4c074e0b93f0db617fcd7b468d4d02edece0b1f85fdb683ebdc4'),
    server: [apiUrl('https://api.clerk.com/v1'), apiKey('Secret key')],
    objects: simple([
      ['Allow list', 'allowlist_identifiers'],
      ['Block list', 'blocklist_identifiers'],
      ['Domains', 'domains'],
      ['Invitations', 'invitations'],
      ['JWT templates', 'jwt_templates'],
      ['OAuth applications', 'oauth_applications'],
      ['Organizations', 'organizations'],
      ['Organization invitations', 'organization_invitations'],
      ['Organization memberships', 'organization_memberships'],
      ['Redirect URLs', 'redirect_urls'],
      ['SAML connections', 'saml_connections'],
      ['Users', 'users'],
    ]),
    docs: `${DOCS}/clerk`,
  },
  {
    id: 'notion',
    label: 'Notion',
    description: 'Pages, databases, blocks and users in a Notion workspace',
    fdw: 'notion_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('notion', '0.1.1', '6dea3014f462aafd0c051c37d163fe326e7650c26a7eb5d8017a30634b5a46de'),
    server: [apiUrl('https://api.notion.com/v1'), apiKey('Integration secret')],
    objects: simple([
      ['Blocks', 'block'],
      ['Pages', 'page'],
      ['Databases', 'database'],
      ['Users', 'user'],
    ]),
    docs: `${DOCS}/notion`,
  },
  {
    id: 'slack',
    label: 'Slack',
    description: 'Channels, messages, users and files in a Slack workspace',
    fdw: 'slack_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('slack', '0.1.0', '5b022b441c0007e31d792ecb1341bfffed1c29cb865eb0c7969989dff0e8fdc3'),
    server: [
      { name: 'api_token_id', label: 'Bot token (xoxb-...)', required: true, vault: true },
      { name: 'workspace', label: 'Workspace (optional)' },
    ],
    objects: (
      [
        ['Channels', 'channels', 'id text\nname text\nis_private boolean\ncreated timestamp\ncreator text'],
        [
          'Messages',
          'messages',
          'ts text\nuser_id text\nchannel_id text\ntext text\nthread_ts text\nreply_count integer',
        ],
        ['Users', 'users', 'id text\nname text\nreal_name text\nemail text\nis_admin boolean\nis_bot boolean'],
        ['User groups', 'usergroups', 'id text\nteam_id text\nname text\nhandle text\ndescription text'],
        [
          'User group members',
          'usergroup_members',
          'usergroup_id text\nusergroup_name text\nusergroup_handle text\nuser_id text',
        ],
        ['Files', 'files', 'id text\nname text\ntitle text\nmimetype text\nsize bigint\nurl_private text'],
        ['Team info', 'team-info', 'id text\nname text\ndomain text\nemail_domain text'],
      ] as [string, string, string][]
    ).map(([label, resource, columns]) => ({ label, options: { resource }, columns })),
    docs: `${DOCS}/slack`,
  },
  {
    id: 'cfd1',
    label: 'Cloudflare D1',
    description: 'Tables in a Cloudflare D1 database',
    fdw: 'cfd1_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('cfd1', '0.1.0', '783232834bb29dbd3ee6b09618c16f8a847286e63d05c54397d56c3e703fad31'),
    server: [
      { name: 'account_id', label: 'Account ID', required: true },
      { name: 'database_id', label: 'Database ID', required: true },
      { name: 'api_token_id', label: 'API token', required: true, vault: true },
    ],
    objects: [
      {
        label: 'Databases in the account',
        options: { table: '_meta_databases' },
        columns:
          'uuid text\nname text\nversion text\nnum_tables bigint\nfile_size bigint\ncreated_at text\n_attrs jsonb',
      },
      {
        label: 'D1 table',
        options: {},
        ask: [{ name: 'table', label: 'Remote table', required: true }, ROWID],
        columns: 'id bigint\nname text\n_attrs jsonb',
      },
    ],
    docs: `${DOCS}/cloudflare_d1`,
  },
  {
    id: 'hubspot',
    label: 'HubSpot',
    description: 'Companies, contacts, deals and tickets in the HubSpot CRM',
    fdw: 'hubspot_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('hubspot', '0.1.0', '2cbf39e9e28aa732a225db09b2186a2342c44697d4fa047652d358e292ba5521'),
    server: [apiUrl('https://api.hubapi.com/crm/v3'), apiKey('Private app access token')],
    objects: [
      ...simple([
        ['Companies', 'objects/companies'],
        ['Contacts', 'objects/contacts'],
        ['Deals', 'objects/deals'],
        ['Tickets', 'objects/tickets'],
        ['Products', 'objects/products'],
        ['Leads', 'objects/leads'],
        ['Partner clients', 'objects/partner_clients'],
        ['Feedback submissions', 'objects/feedback_submissions'],
        ['Goals', 'objects/goal_targets'],
      ]),
      {
        label: 'Custom object',
        options: {},
        ask: [{ name: 'object', label: 'Object', required: true, hint: 'objects/<custom object type id>' }],
        columns: ATTRS,
      },
    ],
    docs: `${DOCS}/hubspot`,
  },
  {
    id: 'orb',
    label: 'Orb',
    description: 'Customers, plans, invoices and usage in Orb billing',
    fdw: 'orb_wrapper',
    handler: 'wasm_fdw_handler',
    validator: 'wasm_fdw_validator',
    minVersion: '0.4.0',
    wasm: wasm('orb', '0.1.0', '89153a0a570257c231b78561cc909766731c828324585a5b6e2aa553902cb73a'),
    server: [apiUrl('https://api.withorb.com/v1'), apiKey()],
    objects: simple(
      [
        ['Alerts', 'alerts'],
        ['Coupons', 'coupons'],
        ['Credit notes', 'credit_notes'],
        ['Customers', 'customers'],
        ['Credits', 'credits'],
        ['Credits ledger', 'credits_ledger'],
        ['Dimensional price groups', 'dimensional_price_groups'],
        ['Event backfills', 'events_backfills'],
        ['Event volume', 'events_volume'],
        ['Invoices', 'invoices'],
        ['Items', 'items'],
        ['Metrics', 'metrics'],
        ['Plans', 'plans'],
        ['Prices', 'prices'],
        ['Subscriptions', 'subscriptions'],
      ],
      ATTRS,
      [ROWID],
    ),
    docs: `${DOCS}/orb`,
  },
];

/** The fixed options a wasm wrapper needs: where its package is and which one. */
export function wasmOptions(w: HostedWrapper): Record<string, string> {
  if (!w.wasm) return {};
  return {
    fdw_package_url: w.wasm.file,
    fdw_package_name: w.wasm.name,
    fdw_package_version: w.wasm.version,
    fdw_package_checksum: w.wasm.checksum,
  };
}

/** `0.4.0` ≥ `0.3.10`? Versions of the wrappers extension, dotted numbers. */
export function versionAtLeast(have: string, want: string) {
  const a = have.split('.').map((x) => parseInt(x, 10) || 0);
  const b = want.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}
