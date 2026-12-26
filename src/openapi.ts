/**
 * OpenAPI 3.1 description of BautaBase's platform endpoints, served at
 * GET /openapi.json. A test fails if a route exists without documentation here.
 * (Your own tables are described dynamically by GET /rest/v1/ with the service key.)
 */
import { VERSION } from './version.js';
import { SITE_PAGES } from './site/serve.js';

type Op = Record<string, unknown>;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const ok = (description: string, schema?: unknown) => (schema ? { description, ...json(schema) } : { description });
const errors = (...codes: number[]) =>
  Object.fromEntries(codes.map((c) => [String(c), { $ref: `#/components/responses/E${c}` }]));
const path = (name: string, description: string) => ({
  name,
  in: 'path',
  required: true,
  description,
  schema: { type: 'string' },
});
const query = (name: string, description: string, schema: unknown = { type: 'string' }) => ({
  name,
  in: 'query',
  required: false,
  description,
  schema,
});
const body = (schema: unknown, required = true) => ({ required, ...json(schema) });

const KEY = [{ apiKey: [] }, { bearer: [] }];
const SERVICE = [{ apiKey: [] }];
const USER = [{ bearer: [] }];
const NONE: unknown[] = [];

function op(tag: string, summary: string, security: unknown[], extra: Op = {}): Op {
  return { tags: [tag], summary, security, ...extra };
}

const objectPath = [path('bucket', 'Bucket id'), path('path', 'Object name, may contain slashes')];

/** SCIM 2.0 (RFC 7644) at one base: /scim/v2 provisions the project's users, /admin/scim/v2 Studio members. */
function scimPaths(base: string, who: string): Record<string, Record<string, Op>> {
  const S = [{ scim: [] }];
  const id = [path('id', 'Resource id')];
  const resource = (kind: string) => ({
    get: op('SCIM', `One ${kind} (${who})`, S, {
      parameters: id,
      responses: { 200: ok(kind), ...errors(401, 403, 404) },
    }),
    put: op('SCIM', `Replace a ${kind} (${who})`, S, {
      parameters: id,
      requestBody: body({ type: 'object' }),
      responses: { 200: ok(kind), ...errors(400, 401, 403, 404, 409) },
    }),
    patch: op('SCIM', `Change a ${kind} with SCIM PatchOp operations (${who})`, S, {
      parameters: id,
      requestBody: body({ type: 'object', required: ['Operations'], properties: { Operations: { type: 'array' } } }),
      responses: { 200: ok(kind), ...errors(400, 401, 403, 404, 409) },
    }),
    delete: op('SCIM', `Remove a ${kind} (${who})`, S, {
      parameters: id,
      responses: { 204: { description: 'Removed' }, ...errors(401, 403, 404) },
    }),
  });
  const list = (kind: string) => ({
    get: op('SCIM', `List ${kind}s, with filter, startIndex and count (${who})`, S, {
      parameters: [
        {
          name: 'filter',
          in: 'query',
          required: false,
          schema: { type: 'string' },
          description: 'e.g. userName eq "a@b.c"',
        },
        { name: 'startIndex', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
        { name: 'count', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
      ],
      responses: { 200: ok('ListResponse'), ...errors(400, 401, 403) },
    }),
    post: op('SCIM', `Create a ${kind} (${who})`, S, {
      requestBody: body({ type: 'object' }),
      responses: { 201: ok(kind), ...errors(400, 401, 403, 409) },
    }),
  });
  const about = (summary: string) => ({
    get: op('SCIM', `${summary} (${who})`, S, { responses: { 200: ok(summary), ...errors(401, 403) } }),
  });
  return {
    [`${base}/ServiceProviderConfig`]: about('Service provider configuration'),
    [`${base}/ResourceTypes`]: about('Resource types'),
    [`${base}/Schemas`]: about('Schemas'),
    [`${base}/Users`]: list('User'),
    [`${base}/Users/{id}`]: resource('User'),
    [`${base}/Groups`]: list('Group'),
    [`${base}/Groups/{id}`]: resource('Group'),
  };
}

export function openApiSpec(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'BautaBase',
      version: VERSION,
      description:
        'Backend platform on PostgreSQL with a built-in security layer (Sentinel). ' +
        'Authenticate with the `apikey` header (project key) and, for signed-in users, `Authorization: Bearer <access_token>`.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    tags: [
      { name: 'Auth' },
      { name: 'Auth admin' },
      { name: 'REST' },
      { name: 'Storage' },
      { name: 'Realtime' },
      { name: 'Webhooks' },
      { name: 'Edge Functions' },
      { name: 'Workflows', description: 'A trigger and ordered steps, with the history of every run' },
      {
        name: 'Organisation',
        description: 'One project signs its members in to the organisation’s other projects (OpenID Connect)',
      },
      {
        name: 'Deployments',
        description: 'What was deployed when, by what, and how it went; the environments Studio can switch between',
      },
      { name: 'Admin' },
      {
        name: 'Access',
        description:
          'Scoped, expiring access tokens. Send one in `apikey` or `Authorization: Bearer` wherever the service key works; each route needs one permission.',
      },
      {
        name: 'SCIM',
        description:
          'SCIM 2.0 provisioning from an identity provider: /scim/v2 for users, /admin/scim/v2 for Studio members',
      },
      { name: 'Backups' },
      { name: 'Studio' },
      { name: 'Sentinel' },
      { name: 'Operations' },
      {
        name: 'Observability',
        description: 'Logs, traces, dashboards, alerts, log drains, health and usage (design 07).',
      },
    ],
    paths: {
      // ------------------------------------------------------------------ auth
      '/auth/v1/signup': {
        post: op('Auth', 'Create an account and start a session', KEY, {
          requestBody: body(ref('Credentials')),
          responses: { 200: ok('Session', ref('Session')), ...errors(400, 422, 429) },
        }),
      },
      '/auth/v1/token': {
        post: op('Auth', 'Sign in with a password or passkey, or exchange a refresh token', KEY, {
          parameters: [
            {
              ...query('grant_type', 'Grant type', {
                enum: ['password', 'refresh_token', 'pkce', 'passkey', 'id_token'],
              }),
              required: true,
            },
          ],
          requestBody: body({
            oneOf: [
              ref('Credentials'),
              { type: 'object', required: ['refresh_token'], properties: { refresh_token: { type: 'string' } } },
              {
                type: 'object',
                required: ['provider', 'id_token'],
                description:
                  "id_token: an ID token from the provider's own SDK (native sign-in); each token works once",
                properties: {
                  provider: { type: 'string' },
                  id_token: { type: 'string' },
                  nonce: { type: 'string', description: 'The raw nonce, if the token request used one' },
                },
              },
              {
                type: 'object',
                required: ['challenge_id', 'credential'],
                description: 'passkey: the result of navigator.credentials.get() as JSON',
                properties: { challenge_id: { type: 'string', format: 'uuid' }, credential: { type: 'object' } },
              },
            ],
          }),
          responses: { 200: ok('Session', ref('Session')), ...errors(400, 401, 403, 429) },
        }),
      },
      '/auth/v1/user': {
        get: op('Auth', 'Get the signed-in user', USER, {
          responses: { 200: ok('User', ref('User')), ...errors(401) },
        }),
        put: op('Auth', 'Update the signed-in user (a password change revokes other sessions)', USER, {
          requestBody: body({
            type: 'object',
            properties: {
              email: { type: 'string' },
              phone: { type: 'string', description: 'Confirmed by an SMS code sent to the new number' },
              password: { type: 'string' },
              data: { type: 'object' },
            },
          }),
          responses: { 200: ok('User', ref('User')), ...errors(400, 401, 422) },
        }),
      },
      '/auth/v1/logout': {
        post: op('Auth', 'Revoke this session, or all sessions with scope=global', USER, {
          parameters: [query('scope', 'local (default) or global', { enum: ['local', 'global'] })],
          responses: { 204: ok('Signed out'), ...errors(401) },
        }),
      },
      '/auth/v1/admin/users': {
        get: op('Auth admin', 'List users', SERVICE, {
          parameters: [
            query('page', 'Page, from 1', { type: 'integer' }),
            query('per_page', 'Max 1000', { type: 'integer' }),
            query('filter', 'Part of an email or phone, or the start of an id (searches all users)'),
          ],
          responses: {
            200: ok('Users', { type: 'object', properties: { users: { type: 'array', items: ref('User') } } }),
            ...errors(403),
          },
        }),
        post: op('Auth admin', 'Create a user', SERVICE, {
          requestBody: body({
            type: 'object',
            description: 'email or phone is required',
            properties: {
              email: { type: 'string', format: 'email' },
              phone: { type: 'string' },
              password: { type: 'string' },
              email_confirm: { type: 'boolean', default: true },
              phone_confirm: { type: 'boolean', default: true },
              user_metadata: { type: 'object' },
              app_metadata: { type: 'object' },
            },
          }),
          responses: { 200: ok('User', ref('User')), ...errors(403, 422) },
        }),
      },
      '/auth/v1/admin/users/{id}': {
        get: op('Auth admin', 'Get a user with identities and factors', SERVICE, {
          parameters: [path('id', 'User id (uuid)')],
          responses: { 200: ok('User', ref('User')), ...errors(403, 404) },
        }),
        put: op('Auth admin', 'Update metadata or ban/unban a user', SERVICE, {
          parameters: [path('id', 'User id (uuid)')],
          requestBody: body({
            type: 'object',
            properties: {
              user_metadata: { type: 'object' },
              app_metadata: { type: 'object' },
              email_confirm: { type: 'boolean' },
              phone: { type: ['string', 'null'] },
              phone_confirm: { type: 'boolean' },
              ban_duration: { oneOf: [{ type: 'integer', minimum: 0 }, { const: 'none' }] },
            },
          }),
          responses: { 200: ok('User', ref('User')), ...errors(400, 403, 404) },
        }),
        delete: op('Auth admin', 'Delete a user', SERVICE, {
          parameters: [path('id', 'User id (uuid)')],
          responses: { 204: ok('Deleted'), ...errors(403, 404) },
        }),
      },

      // ------------------------------------------------------------------ rest
      '/rest/v1/': {
        get: op(
          'REST',
          'Describe exposed tables and functions; with Accept: application/openapi+json, as an OpenAPI 3.1 document',
          SERVICE,
          {
            parameters: [
              {
                name: 'Accept',
                in: 'header',
                required: false,
                description: 'application/openapi+json for OpenAPI 3.1 (paths per table, view and function)',
                schema: { type: 'string' },
              },
            ],
            responses: { 200: ok('Schema, or the OpenAPI document'), ...errors(403) },
          },
        ),
      },
      '/rest/v1/_reload': {
        post: op('REST', 'Reload the schema cache', SERVICE, { responses: { 200: ok('Reloaded'), ...errors(403) } }),
      },
      '/rest/v1/{table}': {
        parameters: [path('table', 'Table or view in the public schema')],
        get: op('REST', 'Read rows', KEY, {
          description:
            'Filter with `column=op.value` (eq, neq, gt, gte, lt, lte, like, ilike, is, in, cs, cd, fts, wfts; prefix `not.`), ' +
            'and combine with `or=(...)` / `and=(...)`.',
          parameters: [
            query('select', 'Columns, e.g. id,title,alias:column'),
            query('order', 'e.g. created_at.desc.nullslast,id'),
            query('limit', 'Max 1000', { type: 'integer' }),
            query('offset', 'Rows to skip', { type: 'integer' }),
            query('or', 'e.g. (status.eq.a,priority.gt.2)'),
          ],
          responses: { 200: ok('Rows', { type: 'array', items: { type: 'object' } }), ...errors(400, 401, 403, 404) },
        }),
        head: op('REST', 'Count rows (Content-Range: */N)', KEY, { responses: { 200: ok('Count in headers') } }),
        post: op('REST', 'Insert rows (or upsert with Prefer: resolution=merge-duplicates)', KEY, {
          parameters: [query('on_conflict', 'Upsert target columns'), query('select', 'Columns to return')],
          requestBody: body({
            oneOf: [{ type: 'object' }, { type: 'array', items: { type: 'object' }, maxItems: 1000 }],
          }),
          responses: { 201: ok('Inserted'), ...errors(400, 401, 403, 404, 409, 413) },
        }),
        patch: op('REST', 'Update matching rows (a filter is required)', KEY, {
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('Updated rows'), 204: ok('Updated'), ...errors(400, 401, 403, 404) },
        }),
        delete: op('REST', 'Delete matching rows (a filter is required)', KEY, {
          responses: { 200: ok('Deleted rows'), 204: ok('Deleted'), ...errors(400, 401, 403, 404) },
        }),
      },
      '/rest/v1/rpc/{fn}': {
        parameters: [path('fn', 'SQL function in the public schema')],
        get: op('REST', 'Call a function (arguments as query parameters)', KEY, {
          responses: { 200: ok('Result'), ...errors(400, 404) },
        }),
        post: op('REST', 'Call a function (arguments as a JSON object)', KEY, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404) },
        }),
      },

      // ------------------------------------------------------------------ storage
      '/storage/v1/bucket': {
        get: op('Storage', 'List buckets visible to the caller', KEY, { responses: { 200: ok('Buckets') } }),
        post: op('Storage', 'Create a bucket', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['id'],
            properties: {
              id: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{1,62}$' },
              public: { type: 'boolean' },
              file_size_limit: { type: 'integer' },
              allowed_mime_types: { type: 'array', items: { type: 'string' } },
            },
          }),
          responses: { 200: ok('Created'), ...errors(400, 403, 409) },
        }),
      },
      '/storage/v1/bucket/{id}': {
        get: op('Storage', 'A bucket and its settings (subject to RLS)', KEY, {
          parameters: [path('id', 'Bucket id')],
          responses: { 200: ok('Bucket'), ...errors(404) },
        }),
        put: op('Storage', 'Update bucket settings', SERVICE, {
          parameters: [path('id', 'Bucket id')],
          requestBody: body({
            type: 'object',
            properties: {
              public: { type: 'boolean' },
              file_size_limit: { type: ['integer', 'null'] },
              allowed_mime_types: { type: ['array', 'null'], items: { type: 'string' } },
              versioning: { type: 'boolean' },
              retention_mode: { enum: ['governance', 'compliance', null] },
              retention_days: { type: ['integer', 'null'] },
              quota_bytes: { type: ['integer', 'null'] },
              quota_objects: { type: ['integer', 'null'] },
              user_quota_bytes: { type: ['integer', 'null'] },
              cors_origins: { type: ['array', 'null'], items: { type: 'string' } },
              cache_control: { type: ['string', 'null'] },
              transform_presets_only: { type: 'boolean' },
              replicate: { type: 'boolean' },
              encrypted: { type: 'boolean' },
              download_log: { type: 'boolean' },
            },
          }),
          responses: { 200: ok('Bucket'), ...errors(400, 403, 404) },
        }),
        delete: op('Storage', 'Delete an empty bucket', SERVICE, {
          parameters: [path('id', 'Bucket id')],
          responses: { 204: ok('Deleted'), ...errors(403, 404, 409) },
        }),
      },
      '/storage/v1/object/{bucket}/{path}': {
        parameters: objectPath,
        get: op('Storage', 'Download an object (subject to RLS)', KEY, {
          responses: { 200: ok('File bytes'), ...errors(404) },
        }),
        post: op('Storage', 'Upload an object (raw body; x-upsert: true to overwrite)', KEY, {
          requestBody: { required: true, content: { '*/*': { schema: { type: 'string', format: 'binary' } } } },
          responses: { 200: ok('Uploaded'), ...errors(400, 403, 409, 413, 415, 422) },
        }),
        put: op('Storage', 'Upload or replace an object', KEY, {
          requestBody: { required: true, content: { '*/*': { schema: { type: 'string', format: 'binary' } } } },
          responses: { 200: ok('Uploaded'), ...errors(400, 403, 413, 415, 422) },
        }),
        delete: op('Storage', 'Delete an object (subject to RLS)', KEY, {
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/storage/v1/object/public/{bucket}/{path}': {
        get: op('Storage', 'Download from a public bucket', NONE, {
          parameters: objectPath,
          responses: { 200: ok('File bytes'), ...errors(404) },
        }),
      },
      '/storage/v1/object/sign/{bucket}/{path}': {
        parameters: objectPath,
        post: op('Storage', 'Create a signed URL', KEY, {
          requestBody: body(
            { type: 'object', properties: { expiresIn: { type: 'integer', minimum: 1, maximum: 604800 } } },
            false,
          ),
          responses: {
            200: ok('Signed URL', { type: 'object', properties: { signedURL: { type: 'string' } } }),
            ...errors(400, 404),
          },
        }),
        get: op('Storage', 'Download through a signed URL', NONE, {
          parameters: [{ ...query('token', 'Signature token'), required: true }],
          responses: { 200: ok('File bytes'), ...errors(403, 404) },
        }),
      },
      '/storage/v1/object/list/{bucket}': {
        post: op('Storage', 'List objects', KEY, {
          parameters: [path('bucket', 'Bucket id')],
          requestBody: body(
            {
              type: 'object',
              properties: { prefix: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } },
            },
            false,
          ),
          responses: { 200: ok('Objects') },
        }),
      },

      // ------------------------------------------------------------------ realtime
      '/realtime/v1/websocket': {
        get: op('Realtime', 'WebSocket change feed (see docs/api.md for the message protocol)', NONE, {
          parameters: [
            { ...query('apikey', 'Project key'), required: true },
            query('access_token', 'User access token'),
          ],
          responses: { 101: ok('Switching protocols') },
        }),
      },

      // ------------------------------------------------------------------ sentinel
      '/sentinel/v1/report': {
        get: op('Sentinel', 'Threat report with recommendations', SERVICE, {
          parameters: [query('hours', 'Window, 1–720', { type: 'integer' })],
          responses: { 200: ok('Report') },
        }),
      },
      '/sentinel/v1/audit': {
        get: op('Sentinel', 'Run the security posture audit', SERVICE, { responses: { 200: ok('Findings') } }),
      },
      '/sentinel/v1/audit-log': {
        get: op('Sentinel', 'Administrative audit trail', SERVICE, {
          parameters: [
            query('action', 'e.g. user.ban, or a prefix such as member.*'),
            query('actor', 'Exact actor'),
            query('target', 'e.g. a user id'),
            query('q', 'Text anywhere, including the detail'),
            query('from', 'From this time (inclusive)'),
            query('to', 'Up to this time (exclusive)'),
            query('ip', 'An address, or a CIDR range such as 203.0.113.0/24'),
            query('outcome', 'success or failure'),
            query('before', 'Entries older than this id (paging)'),
            query('limit', 'Max 1000', { type: 'integer' }),
          ],
          responses: { 200: ok('Entries, each with its outcome') },
        }),
      },
      '/sentinel/v1/events': {
        get: op('Sentinel', 'Security event log', SERVICE, {
          parameters: [
            query('ip', 'Filter by IP'),
            query('kind', 'Filter by kind'),
            query('min_severity', '1–5', { type: 'integer' }),
            query('limit', 'Max 1000', { type: 'integer' }),
          ],
          responses: { 200: ok('Events') },
        }),
      },
      '/sentinel/v1/blocks': {
        get: op('Sentinel', 'Active IP blocks', SERVICE, { responses: { 200: ok('Blocks') } }),
        post: op('Sentinel', 'Block an IP', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['ip'],
            properties: { ip: { type: 'string' }, seconds: { type: 'integer' }, reason: { type: 'string' } },
          }),
          responses: { 200: ok('Blocked'), ...errors(400) },
        }),
      },
      '/sentinel/v1/blocks/{ip}': {
        delete: op('Sentinel', 'Unblock an IP', SERVICE, {
          parameters: [path('ip', 'IP address')],
          responses: { 204: ok('Unblocked') },
        }),
      },
      '/sentinel/v1/rules': {
        get: op('Sentinel', 'Active rules and feed status', SERVICE, { responses: { 200: ok('Rules') } }),
        post: op('Sentinel', 'Add or replace a custom rule', SERVICE, {
          requestBody: body(ref('Rule')),
          responses: { 200: ok('Rule', ref('Rule')), ...errors(400) },
        }),
      },
      '/sentinel/v1/rules/{id}': {
        delete: op('Sentinel', 'Delete a custom rule', SERVICE, {
          parameters: [path('id', 'Rule id')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/sentinel/v1/rules/update': {
        post: op('Sentinel', 'Check the signed rule feed now', SERVICE, { responses: { 200: ok('Result') } }),
      },
      '/sentinel/v1/test': {
        post: op('Sentinel', 'Dry-run the WAF against a sample', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: Object.fromEntries(['path', 'query', 'body', 'headers', 'ua', 'auth'].map((k) => [k, {}])),
          }),
          responses: { 200: ok('Matches and score') },
        }),
      },

      // ------------------------------------------------------------------ auth flows
      '/auth/v1/verify': {
        get: op(
          'Auth',
          'Email link target: verify, then redirect to the app with the session in the URL fragment',
          NONE,
          {
            parameters: [
              { ...query('token', 'Link token'), required: true },
              { ...query('type', 'signup | recovery | magiclink | invite | email_change'), required: true },
              query('redirect_to', 'Allow-listed redirect target'),
            ],
            responses: { 303: ok('Redirect') },
          },
        ),
        post: op('Auth', 'Verify a 6-digit code (with email or phone) or a link token_hash; returns a session', KEY, {
          requestBody: body({
            type: 'object',
            required: ['type'],
            properties: {
              type: {
                enum: ['email', 'signup', 'magiclink', 'recovery', 'invite', 'email_change', 'sms', 'phone_change'],
              },
              email: { type: 'string' },
              phone: { type: 'string', description: 'For type sms or phone_change' },
              token: { type: 'string' },
              token_hash: { type: 'string' },
            },
          }),
          responses: { 200: ok('Session', ref('Session')), ...errors(400, 403, 429) },
        }),
      },
      '/auth/v1/recover': {
        post: op('Auth', 'Email a password recovery link and code (never reveals whether the account exists)', KEY, {
          requestBody: body(ref('EmailRequest')),
          responses: { 200: ok('Accepted') },
        }),
      },
      '/auth/v1/otp': {
        post: op(
          'Auth',
          'Email a magic link and code, or text a code to a phone; creates the user unless create_user is false',
          KEY,
          {
            requestBody: body({
              type: 'object',
              properties: {
                email: { type: 'string', format: 'email' },
                phone: { type: 'string', description: 'E.164; needs SMS_PROVIDER' },
                channel: { enum: ['sms'] },
                create_user: { type: 'boolean' },
                data: { type: 'object' },
              },
            }),
            responses: { 200: ok('Accepted'), ...errors(422, 429, 502) },
          },
        ),
      },
      '/auth/v1/resend': {
        post: op('Auth', 'Resend a signup, email change, SMS or phone change confirmation', KEY, {
          requestBody: body({
            type: 'object',
            required: ['type'],
            properties: {
              type: { enum: ['signup', 'email_change', 'sms', 'phone_change'] },
              email: { type: 'string' },
              phone: { type: 'string' },
            },
          }),
          responses: { 200: ok('Accepted'), ...errors(429) },
        }),
      },
      '/auth/v1/sessions': {
        get: op('Auth', "List the signed-in user's active sessions", USER, { responses: { 200: ok('Sessions') } }),
      },
      '/auth/v1/sessions/{id}': {
        delete: op('Auth', 'Revoke one session', USER, {
          parameters: [path('id', 'Session id')],
          responses: { 204: ok('Revoked'), ...errors(404) },
        }),
      },
      '/auth/v1/user/export': {
        get: op('Auth', "Download the signed-in user's own data (AUTH_SELF_EXPORT; rate-limited)", USER, {
          responses: { 200: ok('Export'), ...errors(401, 404, 429) },
        }),
      },
      '/auth/v1/user/identities/authorize': {
        get: op('Auth', 'Link another sign-in provider to this account (AUTH_MANUAL_LINKING)', USER, {
          parameters: [
            query('provider', 'The provider to link'),
            query('redirect_to', 'Where to go after linking'),
            query('skip_http_redirect', 'true: return {url} instead of redirecting'),
          ],
          responses: { 200: ok('{url}'), 302: ok('To the provider'), ...errors(401, 403, 404, 422) },
        }),
      },
      '/auth/v1/user/identities/{id}': {
        delete: op('Auth', 'Unlink an OAuth identity (at least one sign-in method must remain)', USER, {
          parameters: [path('id', 'Identity id')],
          responses: { 204: ok('Unlinked'), ...errors(404, 422) },
        }),
      },
      '/auth/v1/reauthenticate': {
        post: op(
          'Auth',
          'Send the signed-in user a code to confirm a sensitive change (pass it as nonce to PUT /user)',
          USER,
          {
            responses: { 200: ok('Sent'), ...errors(401, 429) },
          },
        ),
      },
      '/auth/v1/.well-known/openid-configuration': {
        get: op('OAuth server', 'OpenID Connect discovery for apps that sign in with this project', NONE, {
          responses: { 200: ok('Discovery document'), ...errors(404) },
        }),
      },
      '/auth/v1/.well-known/oauth-authorization-server': {
        get: op('OAuth server', 'OAuth 2.0 authorization server metadata (RFC 8414)', NONE, {
          responses: { 200: ok('Metadata'), ...errors(404) },
        }),
      },
      '/auth/v1/oauth/authorize': {
        get: op(
          'OAuth server',
          'Start an app sign-in (authorization code with PKCE S256); redirects to the consent page',
          NONE,
          {
            parameters: [
              query('response_type', 'code'),
              query('client_id', 'The app'),
              query('redirect_uri', 'A registered redirect URI'),
              query('scope', 'openid, email, profile, phone'),
              query('state', 'Returned to the app'),
              query('nonce', 'Put in the ID token'),
              query('code_challenge', 'PKCE challenge (S256)'),
              query('code_challenge_method', 'S256'),
            ],
            responses: { 302: ok('To the consent page, or back to the app with an error'), ...errors(400) },
          },
        ),
      },
      '/auth/v1/oauth/authorizations/{id}': {
        get: op(
          'OAuth server',
          'The pending request for the consent screen, or redirect_url if already granted',
          USER,
          {
            parameters: [path('id', 'Authorization id')],
            responses: { 200: ok('Request details or {redirect_url}'), ...errors(401, 404) },
          },
        ),
      },
      '/auth/v1/oauth/authorizations/{id}/consent': {
        post: op('OAuth server', 'Approve or deny an app’s request; returns where to send the browser', USER, {
          parameters: [path('id', 'Authorization id')],
          requestBody: body({ type: 'object', properties: { action: { type: 'string', enum: ['approve', 'deny'] } } }),
          responses: { 200: ok('{redirect_url}'), ...errors(400, 401, 404) },
        }),
      },
      '/auth/v1/oauth/token': {
        post: op(
          'OAuth server',
          'Exchange a code (with code_verifier) or refresh token for tokens; client auth by Basic, client_secret or PKCE only',
          NONE,
          {
            responses: { 200: ok('access_token, refresh_token, scope, id_token'), ...errors(400, 401) },
          },
        ),
      },
      '/auth/v1/oauth/userinfo': {
        get: op('OAuth server', 'Claims about the user that the token’s scopes allow', USER, {
          responses: { 200: ok('Claims'), ...errors(401) },
        }),
        post: op('OAuth server', 'Claims about the user that the token’s scopes allow', USER, {
          responses: { 200: ok('Claims'), ...errors(401) },
        }),
      },
      '/auth/v1/oauth/clients/register': {
        post: op('OAuth server', 'Dynamic client registration (RFC 7591), when turned on', NONE, {
          requestBody: body({
            type: 'object',
            properties: {
              client_name: { type: 'string' },
              redirect_uris: { type: 'array', items: { type: 'string' } },
              token_endpoint_auth_method: { type: 'string' },
            },
          }),
          responses: { 201: ok('The app, with its secret for confidential apps'), ...errors(400, 403) },
        }),
      },
      '/auth/v1/user/oauth/grants': {
        get: op('OAuth server', 'Apps the user has granted access to', USER, { responses: { 200: ok('Grants') } }),
        delete: op('OAuth server', 'Revoke an app’s access and end its sessions', USER, {
          parameters: [query('client_id', 'The app')],
          responses: { 204: ok('Revoked'), ...errors(404) },
        }),
      },
      '/auth/v1/admin/oauth/clients': {
        get: op('Auth admin', 'OAuth apps, and the OAuth server’s endpoints when it is on', SERVICE, {
          responses: { 200: ok('OK') },
        }),
        post: op('Auth admin', 'Register an OAuth app; a confidential app’s secret is returned once', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              client_name: { type: 'string' },
              redirect_uris: { type: 'array', items: { type: 'string' } },
              client_type: { type: 'string', enum: ['confidential', 'public'] },
              client_uri: { type: 'string' },
              logo_uri: { type: 'string' },
            },
          }),
          responses: { 201: ok('Created'), ...errors(400) },
        }),
      },
      '/auth/v1/admin/oauth/clients/{id}': {
        get: op('Auth admin', 'An OAuth app', SERVICE, {
          parameters: [path('id', 'client_id')],
          responses: { 200: ok('OK'), ...errors(404) },
        }),
        put: op('Auth admin', 'Change an app’s name, redirect URIs, website or logo', SERVICE, {
          parameters: [path('id', 'client_id')],
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
        delete: op('Auth admin', 'Delete an app and end its sessions', SERVICE, {
          parameters: [path('id', 'client_id')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/auth/v1/admin/oauth/clients/{id}/regenerate_secret': {
        post: op('Auth admin', 'Replace a confidential app’s secret (returned once)', SERVICE, {
          parameters: [path('id', 'client_id')],
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/auth/v1/sso': {
        post: op('SSO', 'Start SAML sign-in by email domain or provider id; returns the identity provider URL', KEY, {
          requestBody: body({
            type: 'object',
            properties: {
              domain: { type: 'string' },
              provider_id: { type: 'string' },
              redirect_to: { type: 'string' },
              code_challenge: { type: 'string' },
              code_challenge_method: { type: 'string' },
            },
          }),
          responses: { 200: ok('{url}'), ...errors(400, 404) },
        }),
      },
      '/auth/v1/sso/saml/metadata': {
        get: op('SSO', 'BautaBase’s SAML service provider metadata', NONE, {
          parameters: [query('download', 'true: as a file')],
          responses: { 200: ok('XML'), ...errors(404) },
        }),
      },
      '/auth/v1/sso/saml/acs': {
        post: op('SSO', 'Assertion consumer service: the identity provider posts the signed response here', NONE, {
          responses: { 303: ok('To redirect_to with a code or tokens'), ...errors(400, 403) },
        }),
      },
      '/auth/v1/sso/saml/logout': {
        post: op('SSO', 'Sign out of BautaBase and of the identity provider (SAML Single Logout)', USER, {
          description:
            'Ends the user’s BautaBase sessions now. Returns the identity provider’s logout URL to send the browser to, or null when it has no Single Logout endpoint.',
          requestBody: body({ type: 'object', properties: { redirect_to: { type: 'string' } } }),
          responses: { 200: ok('{url}'), ...errors(401) },
        }),
      },
      '/auth/v1/sso/saml/slo': {
        get: op('SSO', 'Single Logout endpoint for the identity provider (HTTP-Redirect, signed messages only)', NONE, {
          description:
            'A LogoutRequest ends every BautaBase session of that user and is answered with a LogoutResponse; a LogoutResponse to BautaBase’s own request sends the browser to redirect_to.',
          responses: { 303: ok('To the identity provider or redirect_to'), ...errors(400, 404) },
        }),
      },
      '/auth/v1/admin/sso/providers': {
        get: op('Auth admin', 'SAML identity providers and the details to give them', SERVICE, {
          responses: { 200: ok('OK') },
        }),
        post: op(
          'Auth admin',
          'Add a SAML identity provider from metadata XML or URL, with its email domains',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['saml'] },
                name: { type: 'string' },
                metadata_xml: { type: 'string' },
                metadata_url: { type: 'string' },
                domains: { type: 'array', items: { type: 'string' } },
                attribute_mapping: { type: 'object' },
                want_encrypted_assertions: {
                  type: 'boolean',
                  description: 'Refuse assertions not encrypted to BautaBase (needs AUTH_SAML_SP_PRIVATE_KEY)',
                },
              },
            }),
            responses: { 201: ok('Created'), ...errors(400, 409) },
          },
        ),
      },
      '/auth/v1/admin/sso/providers/{id}': {
        get: op('Auth admin', 'A SAML identity provider', SERVICE, {
          parameters: [path('id', 'Provider id')],
          responses: { 200: ok('OK'), ...errors(404) },
        }),
        put: op('Auth admin', 'Change metadata, domains, attribute mapping, name, encryption, or disable it', SERVICE, {
          parameters: [path('id', 'Provider id')],
          responses: { 200: ok('OK'), ...errors(400, 404, 409) },
        }),
        delete: op('Auth admin', 'Remove a SAML identity provider', SERVICE, {
          parameters: [path('id', 'Provider id')],
          responses: { 200: ok('The removed provider'), ...errors(404) },
        }),
      },
      '/auth/v1/authorize': {
        get: op('Auth', 'Start OAuth sign-in: redirects to the provider', NONE, {
          parameters: [
            {
              ...query(
                'provider',
                'apple | azure | discord | github | gitlab | google | linkedin | slack, or a custom OpenID Connect provider',
              ),
              required: true,
            },
            query('redirect_to', 'Allow-listed redirect target'),
            query('scopes', 'Extra provider scopes'),
            query('code_challenge', 'PKCE challenge (recommended)'),
            query('code_challenge_method', 's256 | plain'),
          ],
          responses: { 302: ok('Redirect to provider'), ...errors(400) },
        }),
      },
      '/auth/v1/callback': {
        get: op('Auth', 'OAuth provider callback: redirects to the app with ?code= (PKCE) or #access_token=', NONE, {
          parameters: [query('code', 'Provider authorization code'), query('state', 'Flow state')],
          responses: { 303: ok('Redirect to app') },
        }),
        post: op('Auth', 'OAuth callback for providers that POST a form (Sign in with Apple)', NONE, {
          requestBody: {
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  properties: { code: { type: 'string' }, state: { type: 'string' }, user: { type: 'string' } },
                },
              },
            },
          },
          responses: { 303: ok('Redirect to app') },
        }),
      },
      '/auth/v1/factors': {
        get: op('Auth', 'List MFA factors', USER, { responses: { 200: ok('Factors') } }),
        post: op('Auth', 'Enroll a TOTP factor (requires aal2 if MFA is already enabled)', USER, {
          requestBody: body(
            {
              type: 'object',
              properties: {
                factor_type: { const: 'totp' },
                friendly_name: { type: 'string' },
                issuer: { type: 'string' },
              },
            },
            false,
          ),
          responses: { 200: ok('Factor with totp.secret and totp.uri'), ...errors(403, 422) },
        }),
      },
      '/auth/v1/factors/aal': {
        get: op('Auth', 'Current and next authenticator assurance level', USER, { responses: { 200: ok('AAL') } }),
      },
      '/auth/v1/factors/{id}': {
        delete: op('Auth', 'Unenroll a factor (requires aal2 for verified factors)', USER, {
          parameters: [path('id', 'Factor id')],
          responses: { 204: ok('Removed'), ...errors(403, 404) },
        }),
      },
      '/auth/v1/factors/{id}/challenge': {
        post: op('Auth', 'Create an MFA challenge', USER, {
          parameters: [path('id', 'Factor id')],
          responses: { 200: ok('Challenge'), ...errors(404) },
        }),
      },
      '/auth/v1/factors/recovery-codes': {
        post: op('Auth', 'Create 10 one-time recovery codes (shown once; replaces the old ones)', USER, {
          description: 'Needs a verified factor, and an aal2 session once the user has one.',
          responses: { 200: ok('{codes}'), ...errors(401, 403, 409) },
        }),
        get: op('Auth', 'How many recovery codes the user has, and how many are left', USER, {
          responses: { 200: ok('{total, remaining}'), ...errors(401) },
        }),
      },
      '/auth/v1/factors/recovery': {
        post: op('Auth', 'Spend a recovery code: upgrades the session to aal2', USER, {
          requestBody: body({ type: 'object', required: ['code'], properties: { code: { type: 'string' } } }),
          responses: { 200: ok('Session', ref('Session')), ...errors(401, 409, 422, 429) },
        }),
      },
      '/auth/v1/factors/{id}/verify': {
        post: op('Auth', 'Verify a TOTP code; upgrades the session to aal2', USER, {
          parameters: [path('id', 'Factor id')],
          requestBody: body({
            type: 'object',
            required: ['challenge_id', 'code'],
            properties: { challenge_id: { type: 'string' }, code: { type: 'string' } },
          }),
          responses: { 200: ok('Session', ref('Session')), ...errors(404, 422, 429) },
        }),
      },
      '/auth/v1/admin/users/{id}/factors/{factorId}': {
        delete: op('Auth admin', "Remove a user's MFA factor (lost device)", SERVICE, {
          parameters: [path('id', 'User id'), path('factorId', 'Factor id')],
          responses: { 204: ok('Removed'), ...errors(404) },
        }),
      },
      '/auth/v1/settings': {
        get: op('Auth', 'Enabled sign-in methods (email, phone, OAuth providers, passkeys)', KEY, {
          responses: { 200: ok('Settings') },
        }),
      },
      '/auth/v1/passkeys/registration/options': {
        post: op('Auth', 'Start adding a passkey: options for navigator.credentials.create()', USER, {
          description: 'Needs an aal2 session once the account has a passkey or MFA factor.',
          responses: { 200: ok('{challenge_id, options}'), ...errors(401, 403, 422) },
        }),
      },
      '/auth/v1/passkeys/registration/verify': {
        post: op('Auth', 'Finish adding a passkey', USER, {
          requestBody: body({
            type: 'object',
            required: ['challenge_id', 'credential'],
            properties: {
              challenge_id: { type: 'string', format: 'uuid' },
              credential: { type: 'object', description: 'navigator.credentials.create() result as JSON' },
              friendly_name: { type: 'string', maxLength: 100 },
            },
          }),
          responses: { 200: ok('Passkey'), ...errors(400, 401, 403, 422) },
        }),
      },
      '/auth/v1/passkeys/authentication/options': {
        post: op('Auth', 'Start a passkey sign-in: options for navigator.credentials.get()', KEY, {
          description: 'Then POST /auth/v1/token?grant_type=passkey with {challenge_id, credential}.',
          responses: { 200: ok('{challenge_id, options}') },
        }),
      },
      '/auth/v1/passkeys': {
        get: op('Auth', "List the signed-in user's passkeys", USER, { responses: { 200: ok('Passkeys') } }),
      },
      '/auth/v1/passkeys/{id}': {
        parameters: [path('id', 'Passkey id')],
        patch: op('Auth', 'Rename a passkey', USER, {
          requestBody: body({
            type: 'object',
            required: ['friendly_name'],
            properties: { friendly_name: { type: 'string' } },
          }),
          responses: { 200: ok('Passkey'), ...errors(400, 404) },
        }),
        delete: op('Auth', 'Remove a passkey (aal2 needed on protected accounts)', USER, {
          responses: { 204: ok('Removed'), ...errors(403, 404) },
        }),
      },
      '/auth/v1/admin/users/{id}/passkeys/{passkeyId}': {
        delete: op('Auth', "Remove a user's passkey (e.g. a lost device)", SERVICE, {
          parameters: [path('id', 'User id'), path('passkeyId', 'Passkey id')],
          responses: { 204: ok('Removed'), ...errors(404) },
        }),
      },
      '/auth/v1/invite': {
        post: op('Auth admin', 'Invite a user by email', SERVICE, {
          requestBody: body({
            allOf: [ref('EmailRequest'), { type: 'object', properties: { data: { type: 'object' } } }],
          }),
          responses: { 200: ok('User', ref('User')), ...errors(403, 422) },
        }),
      },
      '/auth/v1/admin/generate_link': {
        post: op('Auth admin', 'Create an email action link and code without sending it', SERVICE, {
          requestBody: body({
            allOf: [
              ref('EmailRequest'),
              {
                type: 'object',
                required: ['type'],
                properties: {
                  type: { enum: ['signup', 'recovery', 'magiclink', 'invite', 'email_change'] },
                  new_email: { type: 'string' },
                },
              },
            ],
          }),
          responses: { 200: ok('action_link and email_otp'), ...errors(403, 404) },
        }),
      },

      // ------------------------------------------------------------------ rest extras
      '/rest/v1/_types': {
        get: op('REST', 'Types for the exposed schema, in TypeScript or the language of another client', SERVICE, {
          parameters: [
            {
              name: 'lang',
              in: 'query',
              description: 'typescript (default), python, dart, swift, kotlin or csharp',
              schema: { type: 'string', enum: ['typescript', 'python', 'dart', 'swift', 'kotlin', 'csharp'] },
            },
          ],
          responses: { 200: ok('Source code (text/plain)'), ...errors(400, 403) },
        }),
      },

      // ------------------------------------------------------------------ database tools (design 08)
      '/admin/v1/database/snapshot': {
        get: op(
          'Database',
          'The schema as data: tables, columns, keys, indexes, policies, views, functions, types',
          SERVICE,
          { responses: { 200: ok('Result'), ...errors(400, 403) } },
        ),
      },
      '/admin/v1/database/export': {
        get: op('Database', 'Schema documentation as Markdown, Mermaid, DBML or JSON', SERVICE, {
          parameters: [query('format', 'markdown, mermaid, dbml or json')],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/diff': {
        post: op('Database', 'Compare two schema snapshots; returns the changes, their risk and a migration', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: { from: { type: 'object' }, to: { type: 'object' }, title: { type: 'string' } },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/check': {
        post: op('Database', 'Static risk checks of SQL statements', SERVICE, {
          requestBody: body({ type: 'object', properties: { sql: { type: 'string' } } }),
          responses: { 200: ok('Result'), ...errors(400, 403, 413) },
        }),
      },
      '/admin/v1/database/ddl': {
        post: op(
          'Database',
          'Typed schema changes: operations become quoted SQL; with apply, they run in one transaction with a lock timeout (concurrent index statements after it)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['operations'],
              properties: {
                operations: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 100,
                  items: {
                    type: 'object',
                    required: ['op'],
                    properties: {
                      op: {
                        type: 'string',
                        enum: [
                          'create_table',
                          'drop_table',
                          'rename_table',
                          'add_column',
                          'drop_column',
                          'rename_column',
                          'alter_column',
                          'create_index',
                          'drop_index',
                          'enable_rls',
                          'disable_rls',
                        ],
                      },
                      schema: { type: 'string', description: 'Defaults to public' },
                      table: { type: 'string' },
                      columns: {
                        type: 'array',
                        description: 'create_table: column specs; create_index: column names',
                      },
                      column: { description: 'add_column: a column spec; drop, rename and alter_column: its name' },
                    },
                  },
                },
                apply: { type: 'boolean', description: 'Run the changes; left out, only the SQL and its checks' },
                lock_timeout_ms: { type: 'integer', minimum: 100, maximum: 600000, description: 'Default 5000' },
              },
            }),
            responses: { 200: ok('Result'), ...errors(400, 403, 409) },
          },
        ),
      },
      '/admin/v1/database/preview': {
        post: op(
          'Database',
          'Preview what SQL would change, on a scratch copy or in a rolled-back transaction',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              properties: {
                sql: { type: 'string' },
                mode: { type: 'string' },
                lock_timeout_ms: { type: 'integer' },
                statement_timeout_ms: { type: 'integer' },
              },
            }),
            responses: { 200: ok('Result'), ...errors(400, 403, 409, 413) },
          },
        ),
      },
      '/admin/v1/database/explain': {
        post: op(
          'Database',
          'The plan of a query, with insights (analyze runs it in a rolled-back transaction)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              properties: {
                query: { type: 'string' },
                analyze: { type: 'boolean' },
                role: {
                  type: ['string', 'null'],
                  enum: ['anon', 'authenticated', null],
                  description: 'Plan the query as this API role, with its row level security; left out, as the owner',
                },
                claims: {
                  type: 'object',
                  description: 'JWT claims for the role (e.g. sub), seen by auth.uid() and auth.jwt() in policies',
                },
              },
            }),
            responses: { 200: ok('Result'), ...errors(400, 403) },
          },
        ),
      },
      '/admin/v1/database/schemas': {
        get: op('Database', 'Schemas', SERVICE, { responses: { 200: ok('Result'), ...errors(400, 403) } }),
      },
      '/admin/v1/database/functions': {
        get: op('Database', 'Functions and procedures, with their definitions and risks', SERVICE, {
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/triggers': {
        get: op('Database', 'Triggers', SERVICE, { responses: { 200: ok('Result'), ...errors(400, 403) } }),
      },
      '/admin/v1/database/indexes': {
        get: op('Database', 'Indexes with size and usage', SERVICE, {
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/views': {
        get: op('Database', 'Views and materialized views', SERVICE, {
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/types': {
        get: op('Database', 'Enums, domains, composite and range types', SERVICE, {
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/extensions': {
        get: op('Database', 'Extensions, installed and available', SERVICE, {
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/roles': {
        get: op('Database', 'Database roles', SERVICE, { responses: { 200: ok('Result'), ...errors(400, 403) } }),
      },
      '/admin/v1/database/publications': {
        get: op('Database', 'Publications', SERVICE, { responses: { 200: ok('Result'), ...errors(400, 403) } }),
      },
      '/admin/v1/database/publications/sql': {
        post: op(
          'Database',
          'The SQL that creates a publication, for review (bare table names are in public)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['name'],
              properties: {
                name: { type: 'string' },
                tables: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
                all_tables: { type: 'boolean' },
                publish: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
              },
            }),
            responses: { 200: ok('Result'), ...errors(400, 403) },
          },
        ),
      },
      '/admin/v1/database/sequences': {
        get: op('Database', 'Sequences', SERVICE, { responses: { 200: ok('Result'), ...errors(400, 403) } }),
      },
      '/admin/v1/database/storage': {
        get: op('Database', 'Database size by table: data, indexes and TOAST', SERVICE, {
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/statistics': {
        get: op('Database', 'Per-table statistics: scans, dead rows, vacuum and analyze', SERVICE, {
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/connections': {
        get: op('Database', 'Connections and what they run', SERVICE, {
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/database/roles/{name}/privileges': {
        get: op('Database', 'A role\u2019s privileges on schemas, tables and functions', SERVICE, {
          parameters: [path('name', 'Role name')],
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/database/connections/{pid}/{action}': {
        post: op('Database', 'Cancel a connection\u2019s query or terminate the connection', SERVICE, {
          parameters: [path('pid', 'Backend process id'), path('action', 'cancel or terminate')],
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/database/maintenance': {
        post: op('Database', 'VACUUM or ANALYZE a table', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: { action: { type: 'string' }, schema: { type: 'string' }, table: { type: 'string' } },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/database/comment': {
        put: op('Database', 'Describe a schema, table, view, column, function or type (COMMENT ON)', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              kind: { type: 'string' },
              schema: { type: 'string' },
              name: { type: 'string' },
              column: { type: 'string' },
              args: { type: 'string' },
              comment: { type: 'string' },
            },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/migrations/rollback': {
        post: op('Database', 'Roll back the last app migration with its down migration', SERVICE, {
          requestBody: body({ type: 'object', properties: { name: { type: 'string' }, confirm: { type: 'string' } } }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404, 409, 422) },
        }),
      },

      '/admin/v1/database/advisor': {
        get: op(
          'Database',
          'The database advisor: performance, schema, configuration and security findings (metrics:read)',
          SERVICE,
          {
            responses: { 200: ok('Result'), ...errors(403) },
          },
        ),
      },
      '/admin/v1/database/advisor/run': {
        post: op('Database', 'Run the database advisor now', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403, 409, 501) },
        }),
      },
      '/admin/v1/database/advisor/{action}': {
        post: op('Database', 'Dismiss or restore an advisor finding', SERVICE, {
          parameters: [path('action', 'dismiss or restore')],
          requestBody: body({ type: 'object', properties: { key: { type: 'string' } } }),
          responses: { 200: ok('Result'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/documents': {
        get: op('Licence', 'The licence and policy files shipped with this installation (project:read)', SERVICE, {
          responses: { 200: ok('Documents'), ...errors(403) },
        }),
      },
      '/admin/v1/documents/{id}': {
        get: op('Licence', 'One bundled document as plain text, exactly as written (project:read)', SERVICE, {
          parameters: [path('id', 'licence, security, code-of-conduct, contributing or client-<language>')],
          responses: { 200: ok('Text'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/licence': {
        get: op('Licence', 'Installation id, licence status and the active licence (project:read)', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403) },
        }),
        put: op(
          'Licence',
          'Activate or renew a licence: { licence } (licence:manage). Verified offline on this server',
          SERVICE,
          {
            requestBody: json({ type: 'object', required: ['licence'], properties: { licence: { type: 'string' } } }),
            responses: { 200: ok('Result'), ...errors(400, 403) },
          },
        ),
        delete: op('Licence', 'Remove the active licence (licence:manage)', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/licence/updates': {
        get: op(
          'Licence',
          'The latest signed release (verified against the pinned release keys), whether it is newer than this server and whether the licence authorises it. Read only when asked; ?refresh=1 reads again (project:read)',
          SERVICE,
          {
            parameters: [{ name: 'refresh', in: 'query', schema: { type: 'string' } }],
            responses: { 200: ok('Result'), ...errors(403) },
          },
        ),
      },
      '/admin/v1/licence/events': {
        get: op(
          'Licence',
          'Licence history: activations, renewals, removals, grace and expiry (project:read)',
          SERVICE,
          {
            parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
            responses: { 200: ok('Result'), ...errors(403) },
          },
        ),
      },
      '/admin/v1/connect': {
        get: op('Project', 'How to connect: API URL, public key, database connection strings (no password)', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403) },
        }),
      },
      '/admin/v1/getting-started': {
        get: op('Project', 'The first-run checklist and the infrastructure at a glance', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403) },
        }),
      },
      '/admin/v1/sql/snippets': {
        get: op('SQL', 'Saved queries: mine and shared ones (sql:read)', SERVICE, {
          parameters: [
            query('q', 'Search'),
            query('folder', 'Folder (empty: none)'),
            query('tag', 'Tag'),
            query('favorites', 'true: favorites only'),
          ],
          responses: { 200: ok('Result'), ...errors(403) },
        }),
        post: op('SQL', 'Save a query', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              sql: { type: 'string' },
              description: { type: 'string' },
              folder: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              shared: { type: 'boolean' },
            },
          }),
          responses: { 201: ok('Created'), ...errors(400, 403, 409, 413) },
        }),
      },
      '/admin/v1/sql/snippets/{id}': {
        get: op('SQL', 'A saved query', SERVICE, {
          parameters: [path('id', 'Query id')],
          responses: { 200: ok('Result'), ...errors(403, 404) },
        }),
        patch: op('SQL', 'Change a saved query', SERVICE, {
          parameters: [path('id', 'Query id')],
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              sql: { type: 'string' },
              description: { type: 'string' },
              folder: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              shared: { type: 'boolean' },
            },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
        delete: op('SQL', 'Delete a saved query (its owner)', SERVICE, {
          parameters: [path('id', 'Query id')],
          responses: { 204: ok('Deleted'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/sql/snippets/{id}/favorite': {
        put: op('SQL', 'Favorite or unfavorite a saved query', SERVICE, {
          parameters: [path('id', 'Query id')],
          requestBody: body({ type: 'object', properties: { favorite: { type: 'boolean' } } }),
          responses: { 200: ok('Result'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/ai': {
        get: op('AI', 'Whether AI assistants are configured, the model and the data policy', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403) },
        }),
      },
      '/admin/v1/ai/chats': {
        get: op('AI', 'Your saved assistant conversations, newest first', SERVICE, {
          responses: { 200: ok('{items: [{id, mode, title, messages, updated_at}]}') },
        }),
      },
      '/admin/v1/ai/chats/{id}': {
        parameters: [path('id', 'Conversation id (a UUID the client chooses)')],
        get: op('AI', 'One of your saved conversations', SERVICE, {
          responses: { 200: ok('The conversation'), ...errors(404) },
        }),
        put: op('AI', 'Save a conversation (created on first save; yours only)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['messages'],
            properties: {
              mode: { type: 'string' },
              title: { type: 'string' },
              messages: { type: 'array', items: { type: 'object' } },
            },
          }),
          responses: { 200: ok('Saved'), ...errors(400, 404, 413) },
        }),
        delete: op('AI', 'Delete one of your conversations', SERVICE, {
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/ai/chat': {
        post: op(
          'AI',
          'Ask the database assistant (modes: assistant, sql, security, policies, schema, docs, optimize)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              properties: {
                messages: {
                  type: 'array',
                  items: { type: 'object', properties: { role: { type: 'string' }, content: { type: 'string' } } },
                },
                mode: { type: 'string' },
                context: { type: 'object', properties: { sql: { type: 'string' }, table: { type: 'string' } } },
              },
            }),
            responses: { 200: ok('Reply, proposals, tools used'), ...errors(400, 403, 413, 429, 501, 502) },
          },
        ),
      },
      '/admin/v1/database/policies/test': {
        post: op('Database', 'Test row level security policies in a rolled-back transaction', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: { setup: { type: 'string' }, cases: { type: 'array', items: { type: 'object' } } },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/mcp': {
        post: op('AI', 'The MCP server (Streamable HTTP, JSON-RPC): tools and prompts for AI coding agents', SERVICE, {
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('JSON-RPC response'), 202: ok('Notification accepted'), ...errors(401, 403, 404) },
        }),
        get: op('AI', 'Not used: answers 405 (no server-to-client stream)', SERVICE, {
          responses: { 405: ok('Not allowed') },
        }),
        delete: op('AI', 'Not used: answers 405 (no sessions)', SERVICE, { responses: { 405: ok('Not allowed') } }),
      },
      '/graphql/v1': {
        post: op(
          'GraphQL',
          'GraphQL queries and mutations over the exposed schema (pg_graphql-shaped; RLS applies)',
          KEY,
          {
            requestBody: body({
              type: 'object',
              properties: {
                query: { type: 'string' },
                variables: { type: 'object' },
                operationName: { type: 'string' },
              },
            }),
            responses: { 200: ok('GraphQL result (data and/or errors)'), ...errors(400, 401, 404, 413) },
          },
        ),
      },
      '/admin/v1/branches': {
        get: op('Branches', 'Database branches with size, expiry and connection string (no password)', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403) },
        }),
        post: op(
          'Branches',
          'Create a branch: a copy of the schema (and optionally app data) in a new database',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              properties: { name: { type: 'string' }, with_data: { type: 'boolean' }, hours: { type: 'integer' } },
            }),
            responses: { 201: ok('Created'), ...errors(400, 403, 409) },
          },
        ),
      },
      '/admin/v1/branches/masking': {
        get: op(
          'Branches',
          'Masking rules for branches made with data, the strategies, and columns that look personal',
          SERVICE,
          { responses: { 200: ok('Result'), ...errors(403) } },
        ),
        put: op('Branches', 'Replace the masking rules (checked against main’s columns)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['rules'],
            properties: {
              rules: {
                type: 'array',
                maxItems: 500,
                items: {
                  type: 'object',
                  required: ['table', 'column', 'strategy'],
                  properties: {
                    schema: { type: 'string' },
                    table: { type: 'string' },
                    column: { type: 'string' },
                    strategy: { type: 'string', enum: ['null', 'redact', 'email', 'phone', 'hash', 'zero'] },
                  },
                },
              },
            },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/branches/{name}/diff': {
        get: op(
          'Branches',
          'Changes on the branch and on main since branching, conflicts, and the merge migration',
          SERVICE,
          {
            parameters: [path('name', 'Branch name')],
            responses: { 200: ok('Result'), ...errors(403, 404) },
          },
        ),
      },
      '/admin/v1/branches/{name}/merge': {
        post: op('Branches', 'Apply the branch’s changes to main as a recorded migration', SERVICE, {
          parameters: [path('name', 'Branch name')],
          requestBody: body({
            type: 'object',
            properties: { migration_name: { type: 'string' }, allow_danger: { type: 'boolean' } },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404, 409) },
        }),
      },
      '/admin/v1/branches/{name}': {
        delete: op('Branches', 'Delete a branch and its database', SERVICE, {
          parameters: [path('name', 'Branch name')],
          responses: { 204: ok('Deleted'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/branches/{name}/connect': {
        get: op('Branches', 'How to connect to the branch’s database (URI, psql, environment variables)', SERVICE, {
          parameters: [path('name', 'Branch name')],
          responses: { 200: ok('Result'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/branches/{name}/reset': {
        post: op('Branches', 'Recreate the branch from main as it is now, discarding its changes', SERVICE, {
          parameters: [path('name', 'Branch name')],
          responses: { 200: ok('Result'), ...errors(403, 404, 409) },
        }),
      },
      '/admin/v1/branches/{name}/sync': {
        post: op(
          'Branches',
          'Bring main’s changes since branching into the branch, keeping its own (refused on conflicts)',
          SERVICE,
          {
            parameters: [path('name', 'Branch name')],
            responses: { 200: ok('Result'), ...errors(403, 404, 409) },
          },
        ),
      },
      '/admin/v1/branches/{name}/review': {
        put: op('Branches', 'Open or edit the branch’s merge request', SERVICE, {
          parameters: [path('name', 'Branch name')],
          requestBody: body({ type: 'object', properties: { title: { type: 'string' }, notes: { type: 'string' } } }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
        delete: op('Branches', 'Close the branch’s merge request without merging', SERVICE, {
          parameters: [path('name', 'Branch name')],
          responses: { 204: ok('Closed'), ...errors(403, 404, 409) },
        }),
      },
      '/admin/v1/notebooks': {
        get: op('Notebooks', 'My notebooks and the team’s shared ones (q searches names and cells)', SERVICE, {
          parameters: [query('q', 'Search text')],
          responses: { 200: ok('Result'), ...errors(403) },
        }),
        post: op('Notebooks', 'Create a notebook', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              shared: { type: 'boolean' },
              cells: { type: 'array', items: { type: 'object' } },
            },
          }),
          responses: { 201: ok('Created'), ...errors(400, 403, 409, 413) },
        }),
      },
      '/admin/v1/notebooks/{id}': {
        get: op('Notebooks', 'A notebook with its cells and their last results', SERVICE, {
          parameters: [path('id', 'Notebook id')],
          responses: { 200: ok('Result'), ...errors(403, 404) },
        }),
        put: op('Notebooks', 'Save a notebook; version refuses to overwrite a newer save', SERVICE, {
          parameters: [path('id', 'Notebook id')],
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              shared: { type: 'boolean' },
              cells: { type: 'array', items: { type: 'object' } },
              version: { type: 'string' },
            },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404, 409, 413) },
        }),
        delete: op('Notebooks', 'Delete a notebook (its owner only)', SERVICE, {
          parameters: [path('id', 'Notebook id')],
          responses: { 204: ok('Deleted'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/notebooks/{id}/markdown': {
        get: op('Notebooks', 'The notebook as Markdown, with results as tables', SERVICE, {
          parameters: [path('id', 'Notebook id')],
          responses: { 200: ok('Markdown'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/notebooks/{id}/duplicate': {
        post: op('Notebooks', 'Copy a notebook into a new, private one', SERVICE, {
          parameters: [path('id', 'Notebook id')],
          responses: { 201: ok('Created'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/vault': {
        get: op('Vault', 'Vault secrets: names and descriptions (values are never returned)', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403, 501) },
        }),
        post: op('Vault', 'Store a secret, encrypted', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: { name: { type: 'string' }, secret: { type: 'string' }, description: { type: 'string' } },
          }),
          responses: { 201: ok('Created'), ...errors(400, 403, 409, 413, 501) },
        }),
      },
      '/admin/v1/vault/{id}': {
        patch: op('Vault', 'Change a secret or its description', SERVICE, {
          parameters: [path('id', 'Secret id')],
          requestBody: body({
            type: 'object',
            properties: { secret: { type: 'string' }, description: { type: 'string' } },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404, 501) },
        }),
        delete: op('Vault', 'Delete a secret', SERVICE, {
          parameters: [path('id', 'Secret id')],
          responses: { 204: ok('Deleted'), ...errors(403, 404, 501) },
        }),
      },
      '/admin/v1/queues': {
        get: op('Queues', 'Queues with their metrics', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403, 501) },
        }),
        post: op('Queues', 'Create a queue', SERVICE, {
          requestBody: body({ type: 'object', properties: { name: { type: 'string' } } }),
          responses: { 201: ok('Created'), ...errors(400, 403, 501) },
        }),
      },
      '/admin/v1/queues/{name}/messages': {
        get: op('Queues', 'Peek at waiting messages (does not change them)', SERVICE, {
          parameters: [path('name', 'Queue'), query('limit', 'At most 200')],
          responses: { 200: ok('Result'), ...errors(403, 404, 501) },
        }),
      },
      '/admin/v1/queues/{name}/send': {
        post: op('Queues', 'Send a message', SERVICE, {
          parameters: [path('name', 'Queue')],
          requestBody: body({ type: 'object', properties: { message: {}, delay: { type: 'integer' } } }),
          responses: { 200: ok('Result'), ...errors(403, 404, 501) },
        }),
      },
      '/admin/v1/queues/{name}/dead-letter': {
        get: op('Queues', "The queue's dead-letter setting, or null", SERVICE, {
          parameters: [path('name', 'Queue')],
          responses: { 200: ok('{queue_name, max_reads, dead_letter_queue} or null'), ...errors(403, 404, 501) },
        }),
        put: op('Queues', 'Set {max_reads, dead_letter_queue?}, or remove with {dead_letter: null}', SERVICE, {
          parameters: [path('name', 'Queue')],
          responses: { 200: ok('The setting'), ...errors(400, 403, 404, 501) },
        }),
      },
      '/admin/v1/queues/{name}/samples': {
        get: op('Queues', 'Depth, oldest age and dead-lettered count per minute (14 days kept)', SERVICE, {
          parameters: [path('name', 'Queue'), query('hours', 'How far back, 1–336 (default 24)', { type: 'integer' })],
          responses: { 200: ok('Samples, oldest first'), ...errors(403, 404, 501) },
        }),
      },
      '/admin/v1/queues/{name}/purge': {
        post: op('Queues', 'Delete every waiting message', SERVICE, {
          parameters: [path('name', 'Queue')],
          responses: { 200: ok('Result'), ...errors(403, 404, 501) },
        }),
      },
      '/admin/v1/queues/{name}': {
        delete: op('Queues', 'Drop a queue and its messages', SERVICE, {
          parameters: [path('name', 'Queue')],
          responses: { 204: ok('Deleted'), ...errors(403, 404, 501) },
        }),
      },
      // ------------------------------------------------------------------ observability (design 07)
      '/admin/v1/logs': {
        get: op('Observability', 'Search every service’s log (logs:read)', SERVICE, {
          parameters: [
            'since',
            'until',
            'service',
            'level',
            'event',
            'status',
            'request_id',
            'trace_id',
            'user_id',
            'ip',
            'q',
            'before_id',
            'after_id',
            'limit',
          ].map((q) => query(q, `Filter: ${q}`)),
          responses: { 200: ok('Entries, newest first (oldest first with after_id)'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/logs/histogram': {
        get: op('Observability', 'Log entries per level over time (logs:read)', SERVICE, {
          parameters: [
            query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
            query('from', 'Start (ISO date)'),
            query('to', 'End (ISO date)'),
          ],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/logs/export': {
        get: op('Observability', 'Download the filtered log as CSV or NDJSON (logs:read)', SERVICE, {
          parameters: [
            ...[
              'since',
              'until',
              'service',
              'level',
              'event',
              'status',
              'request_id',
              'trace_id',
              'user_id',
              'ip',
              'q',
              'before_id',
              'after_id',
              'limit',
            ].map((q) => query(q, `Filter: ${q}`)),
            query('format', 'csv or ndjson'),
          ],
          responses: { 200: ok('CSV or NDJSON'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/traces/{id}': {
        get: op('Observability', 'A trace (spans and log entries) by trace id or request id (logs:read)', SERVICE, {
          parameters: [path('id', 'Trace id (32 hex) or request id')],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/observability/kpis': {
        get: op(
          'Observability',
          'Service tiles for the Overview: function invocations, errors and p95; realtime connections now and at peak; webhook deliveries, queue and workflow runs; sign-ins; database cache hit, wraparound and replica lag',
          SERVICE,
          {
            parameters: [
              query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
              query('from', 'Start (ISO date)'),
              query('to', 'End (ISO date)'),
            ],
            responses: { 200: ok('Result'), ...errors(400, 403) },
          },
        ),
      },
      '/admin/v1/observability/overview': {
        get: op(
          'Observability',
          'Requests, errors and latency percentiles per service, with the previous period',
          SERVICE,
          {
            parameters: [
              query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
              query('from', 'Start (ISO date)'),
              query('to', 'End (ISO date)'),
            ],
            responses: { 200: ok('Result'), ...errors(400, 403) },
          },
        ),
      },
      '/admin/v1/observability/services/{service}': {
        get: op('Observability', 'One service: series, routes with p50–p99, status codes', SERVICE, {
          parameters: [
            path('service', 'api, auth, storage, realtime, functions, admin, security, webhooks, system'),
            ...[
              query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
              query('from', 'Start (ISO date)'),
              query('to', 'End (ISO date)'),
            ],
          ],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/observability/auth': {
        get: op('Observability', 'Sign-ups, sign-ins by method, failures, MFA, account funnel, active users', SERVICE, {
          parameters: [
            query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
            query('from', 'Start (ISO date)'),
            query('to', 'End (ISO date)'),
          ],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/observability/database': {
        get: op(
          'Observability',
          'Connections, throughput, cache, locks, running and blocked queries, top statements',
          SERVICE,
          {
            parameters: [
              query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
              query('from', 'Start (ISO date)'),
              query('to', 'End (ISO date)'),
            ],
            responses: { 200: ok('Result'), ...errors(400, 403) },
          },
        ),
      },
      '/admin/v1/observability/functions': {
        get: op('Observability', 'Invocations, errors, durations, cold starts per function', SERVICE, {
          parameters: [
            query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
            query('from', 'Start (ISO date)'),
            query('to', 'End (ISO date)'),
          ],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/observability/storage': {
        get: op(
          'Observability',
          'Storage report: objects and bytes per bucket, upload and download volume, error rate, operations, image transformation cache',
          SERVICE,
          {
            parameters: [
              query('range', '15m, 1h, 6h, 24h, 7d, 28d, 30d or 90d'),
              query('from', 'Start (ISO date)'),
              query('to', 'End (ISO date)'),
            ],
            responses: { 200: ok('Result'), ...errors(400, 403) },
          },
        ),
      },
      '/admin/v1/observability/realtime': {
        get: op('Observability', 'Connections, subscriptions and message rates', SERVICE, {
          parameters: [
            query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
            query('from', 'Start (ISO date)'),
            query('to', 'End (ISO date)'),
          ],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/observability/webhooks': {
        get: op('Observability', 'Delivery success, latency and retries per destination; the queue', SERVICE, {
          parameters: [
            query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
            query('from', 'Start (ISO date)'),
            query('to', 'End (ISO date)'),
          ],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/observability/infrastructure': {
        get: op('Observability', 'Servers: CPU, memory, event loop, disks, pools', SERVICE, {
          parameters: [
            query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
            query('from', 'Start (ISO date)'),
            query('to', 'End (ISO date)'),
          ],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/observability/performance': {
        get: op(
          'Observability',
          'Database performance advice (slow queries, missing and unused indexes, dead rows)',
          SERVICE,
          { parameters: [], responses: { 200: ok('Result'), ...errors(400, 403) } },
        ),
      },
      '/admin/v1/observability/metrics': {
        get: op('Observability', 'Metrics API: list metrics, or one as a time series', SERVICE, {
          parameters: [
            query('name', 'Metric name (omit to list)'),
            query('agg', 'avg, max or sum'),
            query('by_node', 'true: one series per server'),
            query('labels', 'JSON label filter'),
            ...[
              query('range', '15m, 1h, 6h, 24h, 7d, 30d or 90d'),
              query('from', 'Start (ISO date)'),
              query('to', 'End (ISO date)'),
            ],
          ],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/health': {
        get: op('Observability', 'Health score (0–100), checks, firing alerts and unusual error rates', SERVICE, {
          parameters: [],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/cli': {
        get: op('Platform', 'The CLI’s command reference (what `bauta help` prints), in sections', SERVICE, {
          parameters: [],
          responses: { 200: ok('Result'), ...errors(403) },
        }),
      },
      '/admin/v1/usage': {
        get: op(
          'Observability',
          'Usage for a month (requests, egress, storage, database, active users, functions)',
          SERVICE,
          { parameters: [query('month', 'YYYY-MM')], responses: { 200: ok('Result'), ...errors(400, 403) } },
        ),
      },
      '/admin/v1/support-bundle': {
        get: op(
          'Observability',
          'A sanitized .tar.gz of diagnostics, health, configuration and recent errors (security:read)',
          SERVICE,
          { responses: { 200: ok('application/gzip') } },
        ),
      },
      '/admin/v1/alerts/kinds': {
        get: op('Observability', 'Alert rule kinds and channel kinds', SERVICE, {
          parameters: [],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/alerts/rules': {
        get: op('Observability', 'Alert rules, with any firing incident', SERVICE, {
          parameters: [],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
        post: op('Observability', 'Create an alert rule (alerts:write)', SERVICE, {
          requestBody: body({ type: 'object', required: ['name', 'kind', 'threshold'] }),
          responses: { 200: ok('The rule'), ...errors(400) },
        }),
      },
      '/admin/v1/alerts/rules/{id}': {
        put: op('Observability', 'Change an alert rule', SERVICE, {
          parameters: [path('id', 'Rule id')],
          responses: { 200: ok('The rule'), ...errors(400, 404) },
        }),
        delete: op('Observability', 'Delete an alert rule', SERVICE, {
          parameters: [path('id', 'Rule id')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/alerts/evaluate': {
        post: op('Observability', 'Check every rule now', SERVICE, {
          responses: { 200: ok('Incidents opened and resolved') },
        }),
      },
      '/admin/v1/alerts/incidents': {
        get: op('Observability', 'Incidents, newest first', SERVICE, {
          parameters: [query('open', 'true: only firing')],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/alerts/silences': {
        get: op('Observability', 'Silences that have not ended (all=true: also past ones)', SERVICE, {
          parameters: [query('all', 'true: include ended silences')],
          responses: { 200: ok('Result'), ...errors(403) },
        }),
        post: op('Observability', 'Silence one rule, a severity, or every rule for a while', SERVICE, {
          requestBody: json({
            type: 'object',
            required: ['reason'],
            properties: {
              rule_id: { type: 'string', nullable: true },
              severity: { type: 'string', nullable: true, enum: ['info', 'warning', 'critical'] },
              starts_at: { type: 'string', format: 'date-time' },
              ends_at: { type: 'string', format: 'date-time' },
              duration_minutes: { type: 'integer' },
              reason: { type: 'string' },
            },
          }),
          responses: { 201: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/alerts/silences/{id}': {
        delete: op('Observability', 'End a silence now', SERVICE, {
          parameters: [path('id', 'Silence id')],
          responses: { 204: { description: 'Ended' }, ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/alerts/incidents/{id}': {
        get: op('Observability', 'An incident with its notes, acknowledgement, assignee and rule', SERVICE, {
          parameters: [path('id', 'Incident id')],
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
        patch: op('Observability', 'Assign an incident or set its runbook link', SERVICE, {
          parameters: [path('id', 'Incident id')],
          requestBody: json({
            type: 'object',
            properties: {
              assignee: { type: 'string', nullable: true },
              runbook_url: { type: 'string', nullable: true },
            },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/alerts/incidents/{id}/acknowledge': {
        post: op('Observability', 'Acknowledge an incident (and take it, when nobody is assigned)', SERVICE, {
          parameters: [path('id', 'Incident id')],
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/alerts/incidents/{id}/notes': {
        post: op('Observability', 'Add a note to an incident', SERVICE, {
          parameters: [path('id', 'Incident id')],
          requestBody: json({ type: 'object', required: ['text'], properties: { text: { type: 'string' } } }),
          responses: { 201: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/alerts/incidents/{id}/resolve': {
        post: op('Observability', 'Resolve an incident by hand', SERVICE, {
          parameters: [path('id', 'Incident id')],
          responses: { 200: ok('Result'), ...errors(400, 403, 404, 409) },
        }),
      },
      '/admin/v1/observability/breakdown': {
        get: op(
          'Observability',
          'Requests by table, credential or client: count, server errors, latency and bytes',
          SERVICE,
          {
            parameters: [
              query('by', 'table, key or client'),
              query('hours', 'Over the last … hours (default 24)'),
              query('limit', 'At most 500'),
            ],
            responses: { 200: ok('Result'), ...errors(400, 403) },
          },
        ),
      },
      '/admin/v1/observability/trace-export': {
        get: op(
          'Observability',
          'OTLP trace export: on or off, spans sent, queued, dropped and the last error',
          SERVICE,
          {
            responses: { 200: ok('Result'), ...errors(403) },
          },
        ),
      },
      '/admin/v1/errors': {
        get: op(
          'Observability',
          'Error groups: unhandled server errors and failed functions, grouped by cause',
          SERVICE,
          {
            parameters: [
              query('status', 'open, resolved or ignored'),
              query('source', 'server or function'),
              query('q', 'Search titles and culprits'),
              query('limit', 'At most 500'),
            ],
            responses: { 200: ok('Result'), ...errors(403) },
          },
        ),
      },
      '/admin/v1/errors/{fingerprint}': {
        get: op('Observability', 'An error group with its latest occurrences, traces and releases', SERVICE, {
          parameters: [path('fingerprint', 'Group fingerprint (32 hex characters)')],
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
        patch: op('Observability', 'Resolve, ignore or reopen an error group', SERVICE, {
          parameters: [path('fingerprint', 'Group fingerprint (32 hex characters)')],
          requestBody: json({
            type: 'object',
            required: ['status'],
            properties: { status: { type: 'string', enum: ['open', 'resolved', 'ignored'] } },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/slos': {
        get: op('Observability', 'Service level objectives with their error budgets and burn rates', SERVICE, {
          responses: { 200: ok('Result'), ...errors(403) },
        }),
        post: op('Observability', 'Create an SLO (availability or latency, measured from request counts)', SERVICE, {
          requestBody: json({
            type: 'object',
            required: ['name', 'kind', 'objective'],
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              service: { type: 'string', nullable: true },
              route_prefix: { type: 'string', nullable: true },
              kind: { type: 'string', enum: ['availability', 'latency'] },
              objective: { type: 'number', description: 'Percent good, e.g. 99.9' },
              latency_ms: { type: 'integer', description: 'For latency SLOs: a measured bucket bound' },
              window_days: { type: 'integer', default: 28 },
              runbook_url: { type: 'string', nullable: true },
              enabled: { type: 'boolean' },
            },
          }),
          responses: { 201: ok('Result'), ...errors(400, 403, 409) },
        }),
      },
      '/admin/v1/slos/{id}': {
        get: op('Observability', 'An SLO with its status and hourly budget history', SERVICE, {
          parameters: [path('id', 'SLO id or name'), query('hours', 'History to return (default 168)')],
          responses: { 200: ok('Result'), ...errors(403, 404) },
        }),
        patch: op('Observability', 'Change an SLO', SERVICE, {
          parameters: [path('id', 'SLO id or name')],
          requestBody: json({ type: 'object' }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404) },
        }),
        delete: op('Observability', 'Delete an SLO and its history', SERVICE, {
          parameters: [path('id', 'SLO id or name')],
          responses: { 204: { description: 'Deleted' }, ...errors(403, 404) },
        }),
      },
      '/admin/v1/slos/{id}/burn-alerts': {
        post: op('Observability', 'Add the fast (14.4× over 1h) and slow (6× over 6h) burn-rate alert rules', SERVICE, {
          requestBody: json({ type: 'object', properties: { channels: { type: 'array', items: { type: 'string' } } } }),
          parameters: [path('id', 'SLO id or name')],
          responses: { 201: ok('Result'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/alerts/channels': {
        get: op('Observability', 'Alert channels (targets are never returned)', SERVICE, {
          parameters: [],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
        post: op(
          'Observability',
          'Create a channel: email, webhook (signed), slack, discord, teams or pagerduty',
          SERVICE,
          {
            requestBody: body({ type: 'object', required: ['name', 'kind', 'target'] }),
            responses: { 200: ok('The channel (and a webhook signing secret, once)'), ...errors(400) },
          },
        ),
      },
      '/admin/v1/alerts/channels/{id}': {
        delete: op('Observability', 'Delete a channel', SERVICE, {
          parameters: [path('id', 'Channel id')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/alerts/channels/{id}/test': {
        post: op('Observability', 'Send a test message', SERVICE, {
          parameters: [path('id', 'Channel id')],
          responses: { 200: ok('Sent'), ...errors(404, 502) },
        }),
      },
      '/admin/v1/log-drains': {
        get: op('Observability', 'Log drains, with how far behind each is', SERVICE, {
          parameters: [],
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
        post: op(
          'Observability',
          'Create a log drain: http, datadog, loki, otlp or s3 (alerts:write); source logs or audit (audit also needs audit:read)',
          SERVICE,
          {
            requestBody: body({ type: 'object', required: ['name', 'kind'] }),
            responses: { 200: ok('The drain'), ...errors(400) },
          },
        ),
      },
      '/admin/v1/log-drains/{id}': {
        put: op(
          'Observability',
          'Change a drain (name, secret, config, services, min_level, actions, enabled)',
          SERVICE,
          {
            parameters: [path('id', 'Drain id')],
            responses: { 200: ok('The drain'), ...errors(400, 404) },
          },
        ),
        delete: op('Observability', 'Delete a drain', SERVICE, {
          parameters: [path('id', 'Drain id')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/log-drains/{id}/test': {
        post: op('Observability', 'Send a test entry', SERVICE, {
          parameters: [path('id', 'Drain id')],
          responses: { 200: ok('Sent'), ...errors(404, 502) },
        }),
      },
      '/status': {
        get: op('Observability', 'Public status page (STATUS_PAGE=true)', NONE, { responses: { 200: ok('HTML') } }),
      },
      '/status.json': {
        get: op('Observability', 'Public status as JSON (STATUS_PAGE=true)', NONE, {
          responses: { 200: ok('Components and public incidents') },
        }),
      },

      // ------------------------------------------------------------------ storage platform (design 06)
      '/storage/v1/bucket/{id}/empty': {
        post: op('Storage', 'Delete every file in a bucket (files under retention stay)', SERVICE, {
          parameters: [path('id', 'Bucket id')],
          responses: { 200: ok('How many files were deleted'), ...errors(403, 404) },
        }),
      },
      '/storage/v1/object/sign/{bucket}': {
        post: op('Storage', 'Signed download URLs for several objects', KEY, {
          parameters: [path('bucket', 'Bucket id')],
          requestBody: body({
            type: 'object',
            required: ['paths'],
            properties: { paths: { type: 'array', items: { type: 'string' } }, expiresIn: { type: 'integer' } },
          }),
          responses: { 200: ok('One entry per path: signedURL, or an error'), ...errors(400) },
        }),
      },
      '/storage/v1/object/{bucket}': {
        delete: op('Storage', 'Delete several objects (subject to RLS and retention)', KEY, {
          parameters: [path('bucket', 'Bucket id')],
          requestBody: body({
            type: 'object',
            required: ['prefixes'],
            properties: { prefixes: { type: 'array', items: { type: 'string' } } },
          }),
          responses: { 200: ok('The objects deleted'), ...errors(400, 423) },
        }),
      },
      '/storage/v1/object/authenticated/{bucket}/{path}': {
        get: op('Storage', 'Download an object (subject to RLS); supports Range and conditional requests', KEY, {
          parameters: objectPath,
          responses: { 200: ok('The file'), 206: ok('Part of the file'), 304: ok('Not modified'), ...errors(404, 416) },
        }),
      },
      '/storage/v1/object/versions/{bucket}/{path}': {
        get: op('Storage', 'The current object and its previous versions', SERVICE, {
          parameters: objectPath,
          responses: { 200: ok('Current object and versions') },
        }),
      },
      '/storage/v1/object/version/{id}/retention': {
        put: op('Storage', 'Set a previous version’s retention date and legal hold (locks follow versions)', SERVICE, {
          parameters: [path('id', 'Version id')],
          requestBody: body({
            type: 'object',
            properties: {
              retain_until: { type: ['string', 'null'], format: 'date-time' },
              legal_hold: { type: 'boolean' },
            },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403, 404, 423) },
        }),
      },
      '/storage/v1/object/version/{id}': {
        get: op('Storage', 'Download a previous version', SERVICE, {
          parameters: [path('id', 'Version id')],
          responses: { 200: ok('The file'), ...errors(404) },
        }),
        delete: op('Storage', 'Delete a previous version for good', SERVICE, {
          parameters: [path('id', 'Version id')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/storage/v1/object/version/{id}/restore': {
        post: op('Storage', 'Make a previous version current again', SERVICE, {
          parameters: [path('id', 'Version id')],
          responses: { 200: ok('The restored object'), ...errors(404, 423) },
        }),
      },
      '/storage/v1/object/retention/{bucket}/{path}': {
        put: op('Storage', 'Set retain_until and legal_hold (compliance retention can only be extended)', SERVICE, {
          parameters: objectPath,
          requestBody: body({
            type: 'object',
            properties: {
              retain_until: { type: ['string', 'null'], format: 'date-time' },
              legal_hold: { type: 'boolean' },
            },
          }),
          responses: { 200: ok('The object'), ...errors(400, 404, 423) },
        }),
      },
      '/storage/v1/object/metadata/{bucket}/{path}': {
        get: op('Storage', 'Duration, dimensions and codecs of a video or audio file (subject to RLS)', KEY, {
          parameters: objectPath,
          responses: { 200: ok('Media metadata'), ...errors(404, 415, 422, 501) },
        }),
      },
      '/storage/v1/presets': {
        get: op('Storage', 'Image transformation presets', SERVICE, { responses: { 200: ok('Presets') } }),
      },
      '/storage/v1/presets/{name}': {
        put: op('Storage', 'Create or replace a preset (?preset=name)', SERVICE, {
          parameters: [path('name', 'Preset name')],
          requestBody: body({
            type: 'object',
            required: ['params'],
            properties: { params: { type: 'object' }, description: { type: 'string' } },
          }),
          responses: { 200: ok('The preset'), ...errors(400) },
        }),
        delete: op('Storage', 'Delete a preset', SERVICE, {
          parameters: [path('name', 'Preset name')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/storage/v1/upload/resumable': {
        post: op(
          'Storage',
          'Start a resumable upload (TUS 1.0: Upload-Length, Upload-Metadata bucketName/objectName/contentType)',
          KEY,
          {
            responses: { 201: ok('Created; Location is the upload URL'), ...errors(400, 403, 409, 413) },
          },
        ),
      },
      '/storage/v1/upload/resumable/{id}': {
        head: op('Storage', 'How much of the upload the server has (Upload-Offset)', KEY, {
          parameters: [path('id', 'Upload id')],
          responses: { 200: ok('Upload-Offset and Upload-Length headers'), ...errors(404, 410) },
        }),
        patch: op('Storage', 'Send the next bytes (Upload-Offset, application/offset+octet-stream)', KEY, {
          parameters: [path('id', 'Upload id')],
          responses: {
            204: ok('Stored; the last chunk creates the object'),
            409: ok('Offset mismatch'),
            ...errors(404, 410, 413),
          },
        }),
        delete: op('Storage', 'Cancel the upload', KEY, {
          parameters: [path('id', 'Upload id')],
          responses: { 204: ok('Cancelled'), ...errors(404) },
        }),
      },
      ...Object.fromEntries(
        ['/storage/v1/s3', '/storage/v1/s3/{path}'].map((p) => [
          p,
          Object.fromEntries(
            ['get', 'put', 'post', 'delete'].map((m) => [
              m,
              op(
                'Storage',
                `S3-compatible API (${m.toUpperCase()}): AWS Signature V4 with an S3 access key or a user session; path-style /{bucket}/{key}`,
                NONE,
                {
                  ...(p.endsWith('{path}') ? { parameters: [path('path', 'bucket, or bucket/key')] } : {}),
                  responses: { 200: ok('S3 XML response'), 403: ok('S3 XML error') },
                },
              ),
            ]),
          ),
        ]),
      ),
      '/admin/v1/storage/settings': {
        get: op(
          'Admin',
          'Storage platform settings and health (backend, encryption, S3 API, CDN, replication)',
          SERVICE,
          { responses: { 200: ok('Settings') } },
        ),
      },
      '/admin/v1/storage/analytics': {
        get: op('Admin', 'Storage traffic, growth, usage against quotas, top buckets and users', SERVICE, {
          parameters: [
            query('days', 'Period in days (1-365)', { type: 'integer' }),
            query('bucket', 'Only this bucket'),
          ],
          responses: { 200: ok('Analytics') },
        }),
      },
      '/admin/v1/storage/logs': {
        get: op('Admin', 'Search the storage request log', SERVICE, {
          parameters: [
            'bucket',
            'name',
            'operation',
            'status',
            'ip',
            'user_id',
            'request_id',
            'since',
            'until',
            'limit',
            'before_id',
          ].map((q) => query(q, `Filter: ${q}`)),
          responses: { 200: ok('Log entries, newest first') },
        }),
      },
      '/admin/v1/storage/logs.csv': {
        get: op('Admin', 'The filtered storage request log as CSV', SERVICE, { responses: { 200: ok('CSV') } }),
      },
      '/admin/v1/storage/downloads': {
        get: op('Admin', 'Search download records (buckets with download_log)', SERVICE, {
          parameters: ['bucket', 'name', 'user_id', 'ip', 'via', 'since', 'until', 'limit', 'before_id'].map((q) =>
            query(q, `Filter: ${q}`),
          ),
          responses: { 200: ok('Downloads, newest first') },
        }),
      },
      '/admin/v1/storage/quarantine': {
        get: op('Admin', 'Files kept in quarantine (SENTINEL_UPLOAD_QUARANTINE)', SERVICE, {
          parameters: ['bucket', 'kind', 'limit'].map((q) => query(q, `Filter: ${q}`)),
          responses: { 200: ok('Quarantined files, newest first') },
        }),
      },
      '/admin/v1/storage/quarantine/{id}': {
        get: op('Admin', 'A quarantined file’s metadata (its contents are never served)', SERVICE, {
          parameters: [path('id', 'Quarantine id')],
          responses: { 200: ok('The file’s metadata'), ...errors(404) },
        }),
        delete: op('Admin', 'Delete a quarantined file', SERVICE, {
          parameters: [path('id', 'Quarantine id')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/storage/quarantine/{id}/release': {
        post: op('Admin', 'Store a quarantined file in its bucket after all', SERVICE, {
          parameters: [path('id', 'Quarantine id')],
          requestBody: body({ type: 'object', properties: { name: { type: 'string' }, upsert: { type: 'boolean' } } }),
          responses: { 200: ok('The stored object'), ...errors(400, 404, 409) },
        }),
      },
      // ------------------------------------------------------------------ OPALAVA connector
      '/admin/v1/opalava': {
        get: op(
          'Admin',
          'OPALAVA connection status: keys and fingerprints, last batch and poll, spool, decisions',
          SERVICE,
          {
            responses: { 200: ok('Status ({connected: false} when not connected)') },
          },
        ),
      },
      '/admin/v1/opalava/connect': {
        post: op('Admin', 'Connect to OPALAVA with an enrollment token (owners)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['url', 'enrollment_token'],
            properties: {
              url: { type: 'string', description: 'OPALAVA’s address' },
              enrollment_token: {
                type: 'string',
                description: 'One-use token from OPALAVA (a BautaBase installation source)',
              },
              name: { type: 'string', description: 'How OPALAVA shows this installation' },
            },
          }),
          responses: { 200: ok('Status, with both fingerprints to compare'), ...errors(400, 403, 409, 502) },
        }),
      },
      '/admin/v1/opalava/confirm': {
        post: op(
          'Admin',
          'Confirm OPALAVA key fingerprints after comparing them with OPALAVA’s screen (owners)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['keys'],
              properties: {
                keys: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['keyId', 'fingerprint'],
                    properties: {
                      keyId: { type: 'string' },
                      fingerprint: { type: 'string', description: 'At least the first 32 hex characters' },
                    },
                  },
                },
              },
            }),
            responses: { 200: ok('Status'), ...errors(400, 403, 404) },
          },
        ),
      },
      '/admin/v1/opalava/disconnect': {
        post: op(
          'Admin',
          'Disconnect: tell OPALAVA if it can be reached, forget the credential and keys, lift every OPALAVA restriction (owners)',
          SERVICE,
          {
            responses: { 200: ok('What was lifted'), ...errors(403, 404) },
          },
        ),
      },
      '/admin/v1/opalava/rotate-key': {
        post: op('Admin', 'Replace BautaBase’s signing key for OPALAVA (owners)', SERVICE, {
          responses: { 200: ok('The new key id and fingerprint'), ...errors(403, 404, 409, 502) },
        }),
      },
      '/admin/v1/compliance/evidence': {
        get: op('Admin', 'Compliance evidence packs made so far, and the signing key (owners and admins)', SERVICE, {
          parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
          responses: { 200: ok('The signing key and the packs, newest first'), ...errors(403) },
        }),
        post: op(
          'Admin',
          'Generate a signed compliance evidence pack for a period (owners and admins; audited)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              properties: {
                from: { type: 'string', format: 'date-time', description: 'Default: 90 days before to' },
                to: { type: 'string', format: 'date-time', description: 'Default: now' },
              },
            }),
            responses: {
              201: ok('The pack: id, period, hashes and signing key'),
              ...errors(400, 403),
              500: ok('Not made: a file would have held a secret or personal data (evidence_scan_failed)'),
            },
          },
        ),
      },
      '/admin/v1/compliance/evidence/{id}': {
        get: op('Admin', 'One evidence pack’s record (owners and admins)', SERVICE, {
          parameters: [path('id', 'Pack id (ev_…)')],
          responses: { 200: ok('The pack'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/compliance/evidence/{id}/download': {
        get: op('Admin', 'Download an evidence pack (.tar.gz; owners and admins; audited)', SERVICE, {
          parameters: [path('id', 'Pack id (ev_…)')],
          responses: { 200: ok('application/gzip'), ...errors(403, 404, 410) },
        }),
      },
      '/admin/v1/compliance/evidence/rotate-key': {
        post: op('Admin', 'Replace the evidence signing key (owners and admins; audited)', SERVICE, {
          responses: { 200: ok('The new key id and fingerprint'), ...errors(403) },
        }),
      },
      '/admin/v1/opalava/auto-apply': {
        put: op(
          'Admin',
          'Choose the decision classes BautaBase applies without asking (owners; all off by default)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['classes'],
              properties: { classes: { type: 'array', items: { type: 'string' } } },
            }),
            responses: { 200: ok('The classes now automatic'), ...errors(400, 403, 404) },
          },
        ),
      },
      '/admin/v1/opalava/sync': {
        post: op('Admin', 'Send events and fetch decisions now', SERVICE, { responses: { 200: ok('Status') } }),
      },
      '/admin/v1/opalava/spool': {
        get: op('Admin', 'Events waiting to be sent, by type, and how many were dropped', SERVICE, {
          responses: { 200: ok('Spool statistics'), ...errors(404) },
        }),
      },
      '/admin/v1/opalava/decisions': {
        get: op('Admin', 'Security decisions from OPALAVA, newest first', SERVICE, {
          parameters: [
            query('status', 'held, waiting, inbox, applied, dismissed, rejected, expired or lifted'),
            query('limit', 'At most 500', { type: 'integer' }),
          ],
          responses: { 200: ok('Decisions') },
        }),
      },
      '/admin/v1/opalava/decisions/{id}': {
        get: op('Admin', 'A decision, its signed message and the restrictions it caused', SERVICE, {
          parameters: [path('id', 'Decision id (UUID) or row id')],
          responses: { 200: ok('The decision'), ...errors(404) },
        }),
      },
      '/admin/v1/opalava/decisions/{id}/apply': {
        post: op(
          'Admin',
          'Apply a decision waiting in the inbox (checked again, then local caps and protections)',
          SERVICE,
          {
            parameters: [path('id', 'Decision id')],
            responses: { 200: ok('The decision: applied, or rejected with local_policy'), ...errors(400, 404, 409) },
          },
        ),
      },
      '/admin/v1/opalava/decisions/{id}/dismiss': {
        post: op('Admin', 'Dismiss a decision without applying it', SERVICE, {
          parameters: [path('id', 'Decision id')],
          requestBody: body({ type: 'object', properties: { note: { type: 'string' } } }, false),
          responses: { 200: ok('The decision'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/storage/lifecycle': {
        get: op('Admin', 'Lifecycle rules', SERVICE, { responses: { 200: ok('Rules') } }),
        post: op('Admin', 'Create a lifecycle rule (delete, move, expire_versions after N days)', SERVICE, {
          requestBody: body({ type: 'object', required: ['name', 'bucket_id', 'action', 'after_days'] }),
          responses: { 200: ok('The rule'), ...errors(400, 404) },
        }),
      },
      '/admin/v1/storage/lifecycle/{id}': {
        put: op('Admin', 'Change a lifecycle rule', SERVICE, {
          parameters: [path('id', 'Rule id')],
          responses: { 200: ok('The rule'), ...errors(400, 404) },
        }),
        delete: op('Admin', 'Delete a lifecycle rule', SERVICE, {
          parameters: [path('id', 'Rule id')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/storage/lifecycle/{id}/preview': {
        post: op('Admin', 'What a rule would change now (nothing is changed)', SERVICE, {
          parameters: [path('id', 'Rule id')],
          responses: { 200: ok('Matches and a sample') },
        }),
      },
      '/admin/v1/storage/lifecycle/run': {
        post: op('Admin', 'Run every enabled lifecycle rule now', SERVICE, {
          responses: { 200: ok('Results per rule') },
        }),
      },
      '/admin/v1/storage/replication/resync': {
        post: op('Admin', 'Queue every file of replicated buckets for the replica', SERVICE, {
          responses: { 200: ok('Files queued'), ...errors(400) },
        }),
      },
      '/admin/v1/storage/cdn/purge': {
        post: op('Admin', 'Purge a file or a whole bucket from the CDN', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['bucket'],
            properties: { bucket: { type: 'string' }, name: { type: 'string' } },
          }),
          responses: { 200: ok('Queued'), ...errors(400, 404) },
        }),
      },
      '/admin/v1/storage/imports': {
        get: op('Admin', 'Recent imports', SERVICE, { responses: { 200: ok('Import jobs') } }),
        post: op(
          'Admin',
          'Import files from URLs, an S3 bucket, or a Supabase project (runs in the background)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['type'],
              properties: { type: { enum: ['url', 's3', 'supabase'] } },
            }),
            responses: { 202: ok('Started'), ...errors(400) },
          },
        ),
      },
      '/admin/v1/storage/imports/{id}': {
        get: op('Admin', 'An import and its progress', SERVICE, {
          parameters: [path('id', 'Job id')],
          responses: { 200: ok('Job'), ...errors(404) },
        }),
      },
      '/admin/v1/storage/explain': {
        post: op(
          'Admin',
          'Explain whether a user may read, upload, replace or delete an object, policy by policy',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['bucket', 'name'],
              properties: {
                bucket: { type: 'string' },
                name: { type: 'string' },
                operation: { enum: ['select', 'insert', 'update', 'delete'] },
                user_id: { type: 'string' },
                role: { type: 'string' },
              },
            }),
            responses: { 200: ok('Verdict, reasons and each policy’s result'), ...errors(400, 404) },
          },
        ),
      },
      '/admin/v1/storage/s3-keys': {
        get: op('Admin', 'S3 access keys (secrets are never returned)', SERVICE, { responses: { 200: ok('Keys') } }),
        post: op(
          'Admin',
          'Create an S3 access key (optionally read-only or limited to buckets); the secret is shown once',
          SERVICE,
          {
            requestBody: body(
              {
                type: 'object',
                properties: {
                  description: { type: 'string' },
                  read_only: { type: 'boolean' },
                  buckets: { type: ['array', 'null'], items: { type: 'string' } },
                },
              },
              false,
            ),
            responses: { 200: ok('The key and its secret'), ...errors(400) },
          },
        ),
      },
      '/admin/v1/storage/s3-keys/{id}': {
        delete: op('Admin', 'Revoke an S3 access key', SERVICE, {
          parameters: [path('id', 'Access key id')],
          responses: { 204: ok('Revoked'), ...errors(404) },
        }),
      },
      '/storage/v1/vector/CreateVectorBucket': {
        post: op('Vector buckets', 'Create a vector bucket', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/GetVectorBucket': {
        post: op('Vector buckets', 'Describe a vector bucket', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/ListVectorBuckets': {
        post: op('Vector buckets', 'List vector buckets (with index and vector counts)', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/DeleteVectorBucket': {
        post: op('Vector buckets', 'Delete an empty vector bucket', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/CreateIndex': {
        post: op(
          'Vector buckets',
          'Create a vector index (dimension, distance metric, non-filterable metadata keys)',
          SERVICE,
          {
            requestBody: body({ type: 'object' }, false),
            responses: { 200: ok('Result'), ...errors(400, 404, 409) },
          },
        ),
      },
      '/storage/v1/vector/GetIndex': {
        post: op('Vector buckets', 'Describe a vector index', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/ListIndexes': {
        post: op('Vector buckets', 'List a bucket’s vector indexes', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/DeleteIndex': {
        post: op('Vector buckets', 'Delete a vector index and its vectors', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/PutVectors': {
        post: op('Vector buckets', 'Add or replace up to 500 vectors', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/GetVectors': {
        post: op('Vector buckets', 'Get vectors by key', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/ListVectors': {
        post: op('Vector buckets', 'List vectors, paged or in parallel segments', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/vector/QueryVectors': {
        post: op('Vector buckets', 'The nearest vectors to a query vector, optionally filtered by metadata', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/admin/v1/embeddings': {
        get: op('Semantic search', 'The embedding service and every search index, with counts', SERVICE, {
          responses: { 200: ok('Service and indexes') },
        }),
        post: op('Semantic search', 'Create a search index on a text column; queues every row', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'table', 'column'],
            properties: {
              name: { type: 'string' },
              schema: { type: 'string' },
              table: { type: 'string' },
              column: { type: 'string' },
              text_search_config: { type: 'string' },
              min_similarity: { type: 'number', minimum: 0, maximum: 1 },
            },
          }),
          responses: { 201: ok('The index'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/embeddings/{id}': {
        patch: op('Semantic search', 'Change the close-match threshold', SERVICE, {
          parameters: [path('id', 'The index id')],
          requestBody: body({
            type: 'object',
            properties: { min_similarity: { type: 'number', minimum: 0, maximum: 1 } },
          }),
          responses: { 200: ok('The threshold'), ...errors(400, 404) },
        }),
        delete: op('Semantic search', 'Delete a search index, its vectors and its indexes', SERVICE, {
          parameters: [path('id', 'The index id')],
          responses: { 204: { description: 'Deleted' }, ...errors(404) },
        }),
      },
      '/admin/v1/embeddings/{id}/reembed': {
        post: op('Semantic search', 'Queue every row to be embedded again', SERVICE, {
          parameters: [path('id', 'The index id')],
          responses: { 200: ok('Rows queued'), ...errors(404) },
        }),
      },
      '/admin/v1/embeddings/{id}/search': {
        post: op('Semantic search', 'Try a search as the project owner', SERVICE, {
          parameters: [path('id', 'The index id')],
          requestBody: body({
            type: 'object',
            required: ['query'],
            properties: {
              query: { type: 'string' },
              limit: { type: 'integer' },
              min_similarity: { type: 'number', minimum: 0, maximum: 1 },
            },
          }),
          responses: { 200: ok('Results, ranked by meaning and by words'), ...errors(400, 404) },
        }),
      },
      '/search/v1/{name}': {
        post: op(
          'Semantic search',
          "Hybrid search over an index, with the caller's role (row level security applies)",
          KEY,
          {
            parameters: [path('name', 'The index name')],
            requestBody: body({
              type: 'object',
              required: ['query'],
              properties: {
                query: { type: 'string' },
                limit: { type: 'integer' },
                min_similarity: { type: 'number', minimum: 0, maximum: 1 },
              },
            }),
            responses: { 200: ok('Results, ranked by meaning and by words'), ...errors(400, 403, 404) },
          },
        ),
      },
      '/storage/v1/vector/DeleteVectors': {
        post: op('Vector buckets', 'Delete vectors by key', SERVICE, {
          requestBody: body({ type: 'object' }, false),
          responses: { 200: ok('Result'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/iceberg/v1/config': {
        get: op('Analytics buckets (Iceberg)', 'Catalog configuration for a warehouse (an analytics bucket)', SERVICE, {
          parameters: [{ name: 'warehouse', in: 'query', required: true, schema: { type: 'string' } }],
          responses: { 200: ok('Defaults, overrides and supported endpoints'), ...errors(400, 404) },
        }),
      },
      '/storage/v1/iceberg/v1/{prefix}/namespaces': {
        get: op('Analytics buckets (Iceberg)', 'List namespaces', SERVICE, {
          parameters: [path('prefix', 'The analytics bucket (from /v1/config)')],
          responses: { 200: ok('Namespaces') },
        }),
        post: op('Analytics buckets (Iceberg)', 'Create a namespace', SERVICE, {
          parameters: [path('prefix', 'The analytics bucket (from /v1/config)')],
          requestBody: body({ type: 'object' }, true),
          responses: { 200: ok('Created'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/iceberg/v1/{prefix}/namespaces/{ns}': {
        get: op('Analytics buckets (Iceberg)', 'Load a namespace’s properties', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
          ],
          responses: { 200: ok('Namespace'), ...errors(404) },
        }),
        head: op('Analytics buckets (Iceberg)', 'Whether a namespace exists', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
          ],
          responses: { 204: ok('Exists'), ...errors(404) },
        }),
        delete: op('Analytics buckets (Iceberg)', 'Drop an empty namespace', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
          ],
          responses: { 204: ok('Dropped'), ...errors(404, 409) },
        }),
      },
      '/storage/v1/iceberg/v1/{prefix}/namespaces/{ns}/properties': {
        post: op('Analytics buckets (Iceberg)', 'Set and remove namespace properties', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
          ],
          requestBody: body({ type: 'object' }, true),
          responses: { 200: ok('Updated, removed and missing keys'), ...errors(404) },
        }),
      },
      '/storage/v1/iceberg/v1/{prefix}/namespaces/{ns}/tables': {
        get: op('Analytics buckets (Iceberg)', 'List tables', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
          ],
          responses: { 200: ok('Table identifiers'), ...errors(404) },
        }),
        post: op('Analytics buckets (Iceberg)', 'Create a table (or stage it)', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
          ],
          requestBody: body({ type: 'object' }, true),
          responses: { 200: ok('Table metadata and file settings'), ...errors(400, 404, 409) },
        }),
      },
      '/storage/v1/iceberg/v1/{prefix}/namespaces/{ns}/tables/{table}': {
        get: op('Analytics buckets (Iceberg)', 'Load a table', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
            path('table', 'Table name'),
          ],
          responses: { 200: ok('Table metadata'), ...errors(404) },
        }),
        head: op('Analytics buckets (Iceberg)', 'Whether a table exists', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
            path('table', 'Table name'),
          ],
          responses: { 204: ok('Exists'), ...errors(404) },
        }),
        post: op(
          'Analytics buckets (Iceberg)',
          'Commit changes to a table (checked against its requirements)',
          SERVICE,
          {
            parameters: [
              path('prefix', 'The analytics bucket (from /v1/config)'),
              path('ns', 'Namespace; levels joined by %1F'),
              path('table', 'Table name'),
            ],
            requestBody: body({ type: 'object' }, true),
            responses: { 200: ok('New metadata'), ...errors(400, 404, 409) },
          },
        ),
        delete: op('Analytics buckets (Iceberg)', 'Drop a table; purgeRequested=true also deletes its files', SERVICE, {
          parameters: [
            path('prefix', 'The analytics bucket (from /v1/config)'),
            path('ns', 'Namespace; levels joined by %1F'),
            path('table', 'Table name'),
            { name: 'purgeRequested', in: 'query', schema: { type: 'boolean' } },
          ],
          responses: { 204: ok('Dropped'), ...errors(404) },
        }),
      },
      '/storage/v1/iceberg/v1/{prefix}/tables/rename': {
        post: op('Analytics buckets (Iceberg)', 'Rename or move a table', SERVICE, {
          parameters: [path('prefix', 'The analytics bucket (from /v1/config)')],
          requestBody: body({ type: 'object' }, true),
          responses: { 204: ok('Renamed'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/storage/analytics-buckets': {
        get: op('Admin', 'Analytics buckets with their namespace, table and file counts', SERVICE, {
          responses: { 200: ok('Buckets') },
        }),
        post: op('Admin', 'Create an analytics bucket (a private bucket for Iceberg tables)', SERVICE, {
          requestBody: body({ type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }, true),
          responses: { 201: ok('Created'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/storage/analytics-buckets/{name}': {
        get: op('Admin', 'An analytics bucket’s namespaces and tables', SERVICE, {
          parameters: [path('name', 'Bucket')],
          responses: { 200: ok('Overview'), ...errors(404) },
        }),
        delete: op('Admin', 'Delete an analytics bucket without tables or files', SERVICE, {
          parameters: [path('name', 'Bucket')],
          responses: { 204: ok('Deleted'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/storage/signing-keys': {
        get: op('Admin', 'Keys that sign storage URLs (secrets are never returned)', SERVICE, {
          responses: { 200: ok('Keys') },
        }),
        post: op('Admin', 'Create a URL signing key, optionally activating it', SERVICE, {
          requestBody: body(
            { type: 'object', properties: { description: { type: 'string' }, activate: { type: 'boolean' } } },
            false,
          ),
          responses: { 201: ok('Created') },
        }),
      },
      '/admin/v1/storage/signing-keys/{kid}/activate': {
        post: op('Admin', 'Sign new URLs with this key; the current one keeps verifying', SERVICE, {
          parameters: [path('kid', 'Key id')],
          responses: { 200: ok('Keys'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/storage/signing-keys/{kid}/revoke': {
        post: op('Admin', 'Revoke a key: every URL it signed stops working', SERVICE, {
          parameters: [path('kid', 'Key id')],
          responses: { 200: ok('Keys'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/backups/offsite': {
        get: op('Backups', 'Backups in the off-site bucket, and whether each is also on this server', SERVICE, {
          responses: { 200: ok('Off-site backups') },
        }),
      },
      '/admin/v1/schedules': {
        get: op(
          'Platform',
          "Every schedule in one list: SQL cron, scheduled functions, workflows and BautaBase's own",
          SERVICE,
          {
            description:
              'Each row: kind, name, schedule, next run, a waiting retry, the last run and its result, retries, and failures in the last 24 hours.',
            responses: { 200: ok('{schedules}') },
          },
        ),
      },
      '/admin/v1/backups/offsite/verify': {
        post: op('Backups', 'Read every off-site copy back and check it now (runs in the background)', SERVICE, {
          responses: { 202: ok('Started'), ...errors(400) },
        }),
      },
      '/admin/v1/backups/offsite/verifications': {
        get: op('Backups', 'Off-site checks, newest first: what was checked and every problem found', SERVICE, {
          parameters: [query('limit', 'Max 200 (default 20)', { type: 'integer' })],
          responses: { 200: ok('Checks') },
        }),
      },
      '/admin/v1/backups/{id}/offsite': {
        post: op('Backups', 'Copy a backup off-site now', SERVICE, {
          parameters: [path('id', 'Backup id')],
          responses: { 200: ok('Where it was copied, or why it failed'), ...errors(400, 404, 409) },
        }),
      },
      '/admin/v1/backups/{id}/fetch': {
        post: op('Backups', 'Download an off-site backup to this server (to verify or restore it)', SERVICE, {
          parameters: [path('id', 'Backup id')],
          responses: { 200: ok('The backup'), ...errors(400, 422) },
        }),
      },

      // ------------------------------------------------------------------ storage extras
      '/storage/v1/object/info/{bucket}/{path}': {
        get: op('Storage', 'Object metadata (subject to RLS)', KEY, {
          parameters: objectPath,
          responses: { 200: ok('Object'), ...errors(404) },
        }),
      },
      ...Object.fromEntries(
        (
          [
            ['public', NONE, 'Resize/convert an image in a public bucket'],
            ['authenticated', KEY, 'Resize/convert an image (subject to RLS)'],
            ['sign', NONE, 'Resized image through a signed URL (parameters fixed by the signature)'],
          ] as const
        ).map(([kind, security, summary]) => [
          `/storage/v1/render/image/${kind}/{bucket}/{path}`,
          {
            get: op('Storage', summary, security as unknown[], {
              parameters: [
                ...objectPath,
                query('width', '1–2500', { type: 'integer' }),
                query('height', '1–2500', { type: 'integer' }),
                query('resize', 'cover | contain | fill', { enum: ['cover', 'contain', 'fill'] }),
                query('quality', '20–100', { type: 'integer' }),
                query('format', 'origin | webp | avif | jpeg | png', {
                  enum: ['origin', 'webp', 'avif', 'jpeg', 'png'],
                }),
                ...(kind === 'sign' ? [{ ...query('token', 'Signature token'), required: true }] : []),
              ],
              responses: { 200: ok('Image'), 304: ok('Not modified'), ...errors(400, 403, 404, 413, 422) },
            }),
          },
        ]),
      ),
      '/storage/v1/object/move': {
        post: op('Storage', 'Move or rename an object, optionally across buckets', KEY, {
          requestBody: body(ref('ObjectTransfer')),
          responses: { 200: ok('Moved'), ...errors(404, 409) },
        }),
      },
      '/storage/v1/object/copy': {
        post: op('Storage', 'Copy an object, optionally across buckets', KEY, {
          requestBody: body(ref('ObjectTransfer')),
          responses: { 200: ok('Copied'), ...errors(403, 404, 409) },
        }),
      },
      '/storage/v1/object/upload/sign/{bucket}/{path}': {
        parameters: objectPath,
        post: op('Storage', 'Create a signed upload URL (permission checked now; valid 2 hours)', KEY, {
          responses: { 200: ok('url and token'), ...errors(403, 409) },
        }),
        put: op('Storage', 'Upload through a signed upload URL', NONE, {
          parameters: [{ ...query('token', 'Upload token'), required: true }],
          requestBody: { required: true, content: { '*/*': { schema: { type: 'string', format: 'binary' } } } },
          responses: { 200: ok('Uploaded'), ...errors(403, 409, 413, 415) },
        }),
      },

      // ------------------------------------------------------------------ realtime extras
      '/realtime/v1/api/broadcast': {
        post: op('Realtime', 'Broadcast messages from a server (private topics need send permission)', KEY, {
          requestBody: body({
            type: 'object',
            required: ['messages'],
            properties: {
              messages: {
                type: 'array',
                maxItems: 100,
                items: {
                  type: 'object',
                  required: ['topic', 'event'],
                  properties: {
                    topic: { type: 'string' },
                    event: { type: 'string' },
                    payload: {},
                    private: { type: 'boolean' },
                  },
                },
              },
            },
          }),
          responses: { 202: ok('Sent'), ...errors(400, 403) },
        }),
      },

      // ------------------------------------------------------------------ webhooks
      '/webhooks/v1/hooks': {
        get: op('Webhooks', 'List webhooks', SERVICE, { responses: { 200: ok('Webhooks') } }),
        post: op('Webhooks', 'Create a webhook (the signing secret is returned once)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'table', 'events', 'url'],
            properties: {
              name: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,62}$' },
              table: { type: 'string' },
              events: { type: 'array', items: { enum: ['INSERT', 'UPDATE', 'DELETE'] } },
              url: { type: 'string', format: 'uri' },
              headers: { type: 'object', additionalProperties: { type: 'string' } },
            },
          }),
          responses: { 200: ok('Webhook'), ...errors(400, 409) },
        }),
      },
      '/webhooks/v1/hooks/{id}': {
        parameters: [path('id', 'Webhook id')],
        get: op('Webhooks', 'Webhook with delivery counts', SERVICE, {
          responses: { 200: ok('Webhook'), ...errors(404) },
        }),
        patch: op('Webhooks', 'Update url, events, headers or enabled', SERVICE, {
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('Webhook'), ...errors(400, 404) },
        }),
        delete: op('Webhooks', 'Delete a webhook', SERVICE, { responses: { 204: ok('Deleted'), ...errors(404) } }),
      },
      '/webhooks/v1/hooks/{id}/rotate-secret': {
        post: op('Webhooks', 'Generate a new signing secret', SERVICE, {
          parameters: [path('id', 'Webhook id')],
          responses: { 200: ok('New secret'), ...errors(404) },
        }),
      },
      '/webhooks/v1/hooks/{id}/deliveries': {
        get: op('Webhooks', 'Delivery history', SERVICE, {
          parameters: [
            path('id', 'Webhook id'),
            query('status', 'pending | delivered | dead'),
            query('limit', 'Max 500', { type: 'integer' }),
          ],
          responses: { 200: ok('Deliveries') },
        }),
      },
      '/webhooks/v1/deliveries/{id}/retry': {
        post: op('Webhooks', 'Retry a failed or dead delivery now', SERVICE, {
          parameters: [path('id', 'Delivery id')],
          responses: { 200: ok('Queued'), ...errors(404) },
        }),
      },

      // ------------------------------------------------------------------ admin (Studio)
      '/admin/v1/overview': {
        get: op('Admin', 'Project overview: counts, database, security summary, auth configuration', SERVICE, {
          responses: { 200: ok('Overview'), ...errors(403) },
        }),
      },
      '/admin/v1/project': {
        get: op(
          'Admin',
          'The project name, installation id, version and whether Studio may restart the servers',
          SERVICE,
          {
            responses: { 200: ok('Project'), ...errors(403) },
          },
        ),
      },
      '/admin/v1/projects': {
        get: op(
          'Admin',
          'The other projects on this deployment (from the project list `bauta deploy add-project` mounts read-only): names, domains, Studio links, status and version. No secrets; switching is a link to the other Studio, where you sign in there',
          SERVICE,
          {
            responses: { 200: ok('configured, current and projects[]'), ...errors(403) },
          },
        ),
      },
      '/admin/v1/restart': {
        post: op(
          'Admin',
          'Drain and restart this server or every server (needs SERVER_RESTART_ENABLED and a supervisor)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['confirm'],
              properties: {
                scope: { type: 'string', enum: ['all', 'this'] },
                confirm: { type: 'string', enum: ['restart'] },
              },
            }),
            responses: { 202: ok('Restarting'), ...errors(400, 403, 409) },
          },
        ),
      },
      // ---------------------------------------------------------------- API and access (gap batch 7)
      '/admin/v1/api-keys': {
        get: op('API keys', 'Publishable and secret API keys (secret values are never listed)', SERVICE, {
          responses: { 200: ok('Keys and whether legacy JWT keys are on'), ...errors(403) },
        }),
        post: op('API keys', 'Create a key; a secret key is returned once', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['kind', 'name'],
            properties: {
              kind: { enum: ['publishable', 'secret'] },
              name: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' },
              description: { type: 'string', maxLength: 300 },
            },
          }),
          responses: { 201: ok('The key (with `secret` for a secret key)'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/api-keys/{id}': {
        delete: op('API keys', 'Revoke a key: it stops working at once on every server', SERVICE, {
          parameters: [path('id', 'Key id')],
          responses: { 200: ok('The revoked key'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/project-webhooks': {
        get: op('Project webhooks', 'Webhooks for project events (every audited action)', SERVICE, {
          responses: { 200: ok('Webhooks with delivery counts for the last 7 days'), ...errors(403) },
        }),
        post: op('Project webhooks', 'Create a webhook; its signing secret is returned once', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'url', 'events'],
            properties: {
              name: { type: 'string', maxLength: 100 },
              url: { type: 'string', format: 'uri' },
              events: {
                type: 'array',
                items: { type: 'string' },
                description: 'Event names, prefixes like member.*, or *',
              },
              enabled: { type: 'boolean' },
            },
          }),
          responses: { 201: ok('The webhook with `secret`'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/project-webhooks/{id}': {
        get: op('Project webhooks', 'One webhook with its last 7 days (no secret)', SERVICE, {
          parameters: [path('id', 'Webhook id')],
          responses: { 200: ok('The webhook'), ...errors(403, 404) },
        }),
        patch: op('Project webhooks', 'Change a webhook', SERVICE, {
          parameters: [path('id', 'Webhook id')],
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('The webhook'), ...errors(400, 403, 404) },
        }),
        delete: op('Project webhooks', 'Delete a webhook and its deliveries', SERVICE, {
          parameters: [path('id', 'Webhook id')],
          responses: { 204: ok('Deleted'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/project-webhooks/{id}/rotate-secret': {
        post: op('Project webhooks', 'Replace the signing secret (returned once)', SERVICE, {
          parameters: [path('id', 'Webhook id')],
          responses: { 200: ok('The new secret'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/project-webhooks/{id}/test': {
        post: op('Project webhooks', 'Send a ping event now and report the answer', SERVICE, {
          parameters: [path('id', 'Webhook id')],
          responses: { 200: ok('Status, error and duration'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/project-webhooks/{id}/deliveries': {
        get: op('Project webhooks', 'Recent deliveries', SERVICE, {
          parameters: [
            path('id', 'Webhook id'),
            query('status', 'pending, delivered or failed'),
            query('limit', 'Max 200', { type: 'integer' }),
          ],
          responses: { 200: ok('Deliveries'), ...errors(403) },
        }),
      },
      '/admin/v1/project-webhooks/{id}/deliveries/{delivery}/redeliver': {
        post: op('Project webhooks', 'Send a delivery again', SERVICE, {
          parameters: [path('id', 'Webhook id'), path('delivery', 'Delivery id')],
          responses: { 202: ok('Queued'), ...errors(403, 404) },
        }),
      },
      '/sentinel/v1/audit-log/facets': {
        get: op('Sentinel', 'Actions and actors in the audit log, for filters', SERVICE, {
          responses: { 200: ok('Actions and actors with counts'), ...errors(403) },
        }),
      },
      '/sentinel/v1/audit-log/chain': {
        get: op('Sentinel', "The audit log hash chain's newest entry (an anchor to keep elsewhere)", SERVICE, {
          responses: { 200: ok('The chain head: last_id, hash, entries'), ...errors(403) },
        }),
      },
      '/sentinel/v1/audit-log/verify': {
        get: op(
          'Sentinel',
          'Recompute the audit log hash chain and report the first entry that does not fit',
          SERVICE,
          {
            parameters: [
              query('anchor_id', 'An entry id kept outside the database'),
              query('anchor_hash', 'The hash recorded for that entry'),
              query('archives', 'true: also check every archive file on this server'),
            ],
            responses: {
              200: ok('ok, checked, last, head, broken, anchor, archived, archive_files'),
              ...errors(400, 403),
            },
          },
        ),
      },
      '/sentinel/v1/audit-log/export': {
        get: op(
          'Sentinel',
          'Download audit log entries as CSV or JSON lines (up to 50,000) with a signed proof (needs audit:export)',
          SERVICE,
          {
            parameters: [
              query('format', 'csv (default) or json (NDJSON)'),
              query('proof', 'false: leave out the signed proof'),
              query('action', 'Exact, or a prefix ending in *'),
              query('actor', 'Exact actor'),
              query('target', 'Exact target'),
              query('ip', 'An address or a CIDR range'),
              query('outcome', 'success or failure'),
              query('q', 'Text anywhere, including the detail'),
              query('from', 'From this time (inclusive)'),
              query('to', 'Up to this time (exclusive)'),
            ],
            responses: { 200: ok('A file download'), ...errors(400, 403) },
          },
        ),
      },
      '/sentinel/v1/audit-log/anchors': {
        get: op(
          'Sentinel',
          'Audit anchors: the signed chain heads written to a locked bucket, and the checks against them',
          SERVICE,
          {
            parameters: [query('limit', 'Writes and checks to return (default 20)')],
            responses: {
              200: ok(
                'configured, location, schedule, check_schedule, lock_mode, retain_days, bucket_object_lock, next_write_at, next_check_at, writes, checks',
              ),
              ...errors(403),
            },
          },
        ),
        post: op('Sentinel', 'Write an audit anchor now (needs security:write)', SERVICE, {
          responses: { 200: ok('The anchor written'), ...errors(400, 403, 409) },
        }),
      },
      '/sentinel/v1/audit-log/anchors/check': {
        post: op('Sentinel', 'Check both audit chains against the newest anchor in the bucket now', SERVICE, {
          responses: { 200: ok('The check, with any problems in detail.problems'), ...errors(400, 403, 409) },
        }),
      },
      '/sentinel/v1/audit-log/signing-key': {
        get: op('Sentinel', "The installation's audit signing key (Ed25519), to check exports offline", SERVICE, {
          responses: { 200: ok('key_id, algorithm, public_key'), ...errors(403) },
        }),
      },
      '/sentinel/v1/audit-log/filters': {
        get: op('Sentinel', 'Saved audit log searches', SERVICE, { responses: { 200: ok('Saved filters') } }),
        post: op('Sentinel', 'Save an audit log search under a name', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'filters'],
            properties: {
              name: { type: 'string' },
              filters: {
                type: 'object',
                description: 'Any of q, action, actor, target, ip, outcome, from, to',
              },
            },
          }),
          responses: { 201: ok('The saved filter'), ...errors(400, 403, 409) },
        }),
      },
      '/sentinel/v1/audit-log/filters/{id}': {
        delete: op('Sentinel', 'Delete a saved audit log search', SERVICE, {
          parameters: [path('id', 'Saved filter id')],
          responses: { 204: ok('Deleted'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/session/options': {
        get: op('Members', 'What the Studio sign-in screen offers (single sign-on, password reset)', NONE, {
          responses: { 200: ok('Options') },
        }),
      },
      '/admin/v1/session/reset': {
        post: op('Members', 'Email a password reset link (the answer is the same for any email)', NONE, {
          requestBody: body({ type: 'object', required: ['email'], properties: { email: { type: 'string' } } }),
          responses: { 202: ok('Sent if the email is a member'), ...errors(400, 429, 501) },
        }),
      },
      '/admin/v1/session/email-change': {
        post: op('Members', 'Confirm a new email address with the link sent to it; every session ends', NONE, {
          requestBody: body({ type: 'object', required: ['token'], properties: { token: { type: 'string' } } }),
          responses: { 200: ok('{changed, email}'), ...errors(400, 409, 429) },
        }),
      },
      '/admin/v1/session/reset/complete': {
        post: op('Members', 'Set a new password with a reset link; every session ends', NONE, {
          requestBody: body({
            type: 'object',
            required: ['token', 'password'],
            properties: { token: { type: 'string' }, password: { type: 'string' } },
          }),
          responses: { 200: ok('Reset'), ...errors(400, 422) },
        }),
      },
      '/admin/v1/session/sso': {
        get: op('Members', 'Start single sign-on: redirects to the identity provider (OpenID Connect or SAML)', NONE, {
          responses: { 302: ok('Redirect'), ...errors(404, 502) },
        }),
      },
      '/admin/v1/session/sso/callback': {
        get: op('Members', 'Return from the identity provider: redirects to Studio with a one-time code', NONE, {
          parameters: [query('code', 'Authorization code'), query('state', 'State')],
          responses: { 302: ok('Redirect to Studio') },
        }),
      },
      '/admin/v1/session/saml/metadata': {
        get: op('Members', 'BautaBase’s SAML service provider metadata for member single sign-on', NONE, {
          responses: { 200: ok('SAML metadata XML'), ...errors(404) },
        }),
      },
      '/admin/v1/session/saml/acs': {
        post: op(
          'Members',
          'SAML assertion consumer: the identity provider posts its signed response; redirects to Studio with a one-time code',
          NONE,
          {
            requestBody: {
              required: true,
              content: {
                'application/x-www-form-urlencoded': {
                  schema: {
                    type: 'object',
                    required: ['SAMLResponse'],
                    properties: { SAMLResponse: { type: 'string' } },
                  },
                },
              },
            },
            responses: { 303: ok('Redirect to Studio') },
          },
        ),
      },
      '/admin/v1/session/sso/exchange': {
        post: op('Members', 'Trade the one-time code for a Studio session', NONE, {
          requestBody: body({ type: 'object', required: ['code'], properties: { code: { type: 'string' } } }),
          responses: { 200: ok('access_token, expires_at, mfa'), ...errors(400) },
        }),
      },
      '/admin/v1/me/recovery-codes': {
        get: op('Members', 'How many recovery codes are left', SERVICE, {
          responses: { 200: ok('total and left'), ...errors(403) },
        }),
        post: op('Members', 'New recovery codes (shown once; the old ones stop working)', SERVICE, {
          responses: { 200: ok('Ten codes'), ...errors(403, 409) },
        }),
      },
      '/.well-known/oauth-protected-resource': {
        get: op('MCP', 'Protected resource metadata for the MCP server (RFC 9728)', NONE, {
          responses: { 200: ok('Metadata') },
        }),
      },
      '/.well-known/oauth-protected-resource/mcp': {
        get: op('MCP', 'Protected resource metadata for /mcp (RFC 9728)', NONE, { responses: { 200: ok('Metadata') } }),
      },
      '/.well-known/oauth-authorization-server': {
        get: op('MCP', 'Authorization server metadata for MCP clients (RFC 8414)', NONE, {
          responses: { 200: ok('Metadata') },
        }),
      },
      '/admin/v1/oauth/register': {
        post: op('MCP', 'Register an MCP client (dynamic client registration, RFC 7591)', NONE, {
          requestBody: body({
            type: 'object',
            required: ['redirect_uris'],
            properties: {
              client_name: { type: 'string' },
              redirect_uris: { type: 'array', items: { type: 'string', format: 'uri' } },
              client_uri: { type: 'string', format: 'uri' },
            },
          }),
          responses: { 201: ok('The client'), 400: ok('OAuth error') },
        }),
      },
      '/admin/v1/oauth/authorize': {
        get: op('MCP', 'Start connecting an MCP client: redirects to the Studio consent screen', NONE, {
          parameters: [
            query('response_type', 'code'),
            query('client_id', 'From registration'),
            query('redirect_uri', 'A registered redirect URI'),
            query('code_challenge', 'PKCE S256 challenge'),
            query('code_challenge_method', 'S256'),
            query('state', 'Returned unchanged'),
            query('scope', 'mcp or mcp:read'),
            query('resource', 'This server’s /mcp URL'),
          ],
          responses: { 302: ok('Redirect') },
        }),
      },
      '/admin/v1/oauth/token': {
        post: op('MCP', 'Exchange a code (with PKCE) or a refresh token for an access token', NONE, {
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('Tokens'), 400: ok('OAuth error') },
        }),
      },
      '/admin/v1/oauth/revoke': {
        post: op('MCP', 'Revoke a refresh or access token: the connection ends (RFC 7009)', NONE, {
          requestBody: body({ type: 'object', properties: { token: { type: 'string' } } }),
          responses: { 200: ok('Always') },
        }),
      },
      '/admin/v1/me/mcp-authorize': {
        get: op('MCP', 'The connection request the member is asked to approve', SERVICE, {
          parameters: [query('request', 'From the authorize redirect')],
          responses: { 200: ok('App, scope and the permissions it would get'), ...errors(400, 403) },
        }),
        post: op('MCP', 'Approve or decline: returns where to send the browser', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['request', 'approve'],
            properties: { request: { type: 'string' }, approve: { type: 'boolean' }, read_only: { type: 'boolean' } },
          }),
          responses: { 200: ok('redirect'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/me/mcp-connections': {
        get: op('MCP', 'Apps connected to the MCP server as me', SERVICE, { responses: { 200: ok('Connections') } }),
      },
      '/admin/v1/me/mcp-connections/{id}': {
        delete: op('MCP', 'Disconnect one of my apps', SERVICE, {
          parameters: [path('id', 'Connection id')],
          responses: { 204: ok('Disconnected'), ...errors(404) },
        }),
      },
      '/admin/v1/mcp-connections': {
        get: op('MCP', 'Every member’s connected MCP apps', SERVICE, {
          responses: { 200: ok('Connections'), ...errors(403) },
        }),
      },
      '/admin/v1/mcp-connections/{id}': {
        delete: op('MCP', 'Disconnect any connected app', SERVICE, {
          parameters: [path('id', 'Connection id')],
          responses: { 204: ok('Disconnected'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/cli/device': {
        post: op('Access', 'bauta login: ask for a sign-in code to approve in Studio', NONE, {
          requestBody: body({ type: 'object', properties: { client_name: { type: 'string' } } }),
          responses: {
            201: ok('{device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval}'),
            ...errors(429),
          },
        }),
      },
      '/admin/v1/cli/device/token': {
        post: op('Access', 'bauta login: collect the access token once the code is approved', NONE, {
          description:
            'Until then: 400 with error authorization_pending, slow_down, access_denied or expired_token (RFC 8628).',
          requestBody: body({
            type: 'object',
            required: ['device_code'],
            properties: { device_code: { type: 'string' } },
          }),
          responses: { 200: ok('{access_token, token_type, expires_at, scope, member}'), ...errors(400) },
        }),
      },
      '/admin/v1/me/cli-device': {
        get: op('Access', 'A waiting CLI sign-in, by its code', SERVICE, {
          parameters: [query('code', 'The 8-letter code the CLI shows')],
          responses: {
            200: ok('{user_code, client_name, ip, created_at, permissions, suggested}'),
            ...errors(400, 403, 404),
          },
        }),
        post: op('Access', 'Approve (with permissions and lifetime) or deny a CLI sign-in', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['code', 'approve'],
            properties: {
              code: { type: 'string' },
              approve: { type: 'boolean' },
              scopes: { type: 'array', items: { type: 'string' } },
              days: { type: 'integer' },
            },
          }),
          responses: { 200: ok('{approved, token?}'), ...errors(400, 403, 404, 409) },
        }),
      },
      '/admin/v1/oauth-apps': {
        get: op('Access', 'OAuth apps registered for the admin API, with the endpoints they use', SERVICE, {
          responses: { 200: ok('{items, endpoints, permissions}'), ...errors(403) },
        }),
        post: op('Access', 'Register an OAuth app; its client secret is returned only now', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              client_uri: { type: 'string' },
              redirect_uris: { type: 'array', items: { type: 'string' } },
              scopes: { type: 'array', items: { type: 'string' } },
              confidential: { type: 'boolean' },
            },
          }),
          responses: { 201: ok('The app, with client_secret'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/oauth-apps/{id}': {
        parameters: [path('id', 'App id')],
        patch: op('Access', 'Change an app (narrowed permissions apply to its connections at once)', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              client_uri: { type: 'string' },
              redirect_uris: { type: 'array', items: { type: 'string' } },
              scopes: { type: 'array', items: { type: 'string' } },
              confidential: { type: 'boolean' },
            },
          }),
          responses: { 200: ok('The app'), ...errors(400, 403, 404) },
        }),
        delete: op('Access', 'Delete an app and end all its connections', SERVICE, {
          responses: { 204: ok('Deleted'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/oauth-apps/{id}/secret': {
        parameters: [path('id', 'App id')],
        post: op('Access', 'Make a new client secret (the old one stops working)', SERVICE, {
          responses: { 200: ok('The app, with client_secret'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/keys': {
        get: op('Admin', 'The keys apps use: the anon key (when legacy keys are on) and a publishable key', SERVICE, {
          responses: { 200: ok('Keys'), ...errors(403) },
        }),
      },
      '/admin/v1/schema': {
        get: op(
          'Admin',
          'One schema’s tables with columns, foreign keys, RLS state, policies and realtime; functions; enums; and every schema the table editor can open',
          SERVICE,
          {
            description:
              'Schemas the REST API doesn’t expose need sql:read. BautaBase’s own schemas are not listed; platform schemas (auth, storage, realtime...) are marked read_only. Studio reads and edits their rows through /rest/v1 with Accept-Profile or Content-Profile, which for those schemas also needs sql:read or sql:write and runs as the database owner.',
            parameters: [query('schema', 'The schema (default: the API’s first schema)')],
            responses: { 200: ok('Schema'), ...errors(403, 404) },
          },
        ),
      },
      '/admin/v1/me/sign-in': {
        post: op(
          'Access',
          'Record a Studio sign-in with a key (audited; a service-key sign-in is a security event)',
          SERVICE,
          {
            responses: { 200: ok('{recorded: true}'), ...errors(401) },
          },
        ),
      },
      '/admin/v1/me': {
        get: op('Access', 'The acting credential and its permissions', SERVICE, {
          description: 'Works with the service key (every permission) or any access token.',
          responses: { 200: ok('{kind, label, name, permissions, member, session_policy}'), ...errors(401) },
        }),
        patch: op('Access', 'Change your display name', SERVICE, {
          requestBody: body({ type: 'object', properties: { name: { type: 'string', maxLength: 100 } } }),
          responses: { 200: ok('The member'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/me/email': {
        post: op('Access', 'Change your email address: a confirmation link goes to the new one', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['email', 'password'],
            properties: { email: { type: 'string' }, password: { type: 'string' } },
          }),
          responses: { 202: ok('{pending_email}'), ...errors(400, 403, 409, 501) },
        }),
      },
      '/admin/v1/me/audit': {
        get: op('Access', 'Your own audit trail, newest first', SERVICE, {
          parameters: [
            query('before', 'Entries older than this id'),
            query('limit', 'At most this many (1-200, default 50)'),
            query('action', 'Actions starting with this, e.g. member.'),
          ],
          responses: { 200: ok('{actor, entries, next}'), ...errors(403) },
        }),
      },
      '/admin/v1/session': {
        post: op('Access', 'Team member sign-in with email and password', NONE, {
          description:
            'Returns a session token (stp_ses_…), sent like an access token. mfa is "pending" when a TOTP code is needed next (POST /admin/v1/session/mfa), or "setup" when MFA must be set up first.',
          requestBody: body({
            type: 'object',
            required: ['email', 'password'],
            properties: { email: { type: 'string' }, password: { type: 'string' } },
          }),
          responses: { 200: ok('{access_token, expires_at, mfa}'), ...errors(400, 429) },
        }),
        delete: op('Access', 'Sign out (end this session)', SERVICE, {
          responses: { 204: ok('Signed out'), ...errors(401) },
        }),
      },
      '/admin/v1/session/mfa': {
        post: op('Access', 'Complete sign-in with a TOTP code', SERVICE, {
          requestBody: body({ type: 'object', required: ['code'], properties: { code: { type: 'string' } } }),
          responses: { 200: ok('{expires_at}'), ...errors(400, 429) },
        }),
      },
      '/admin/v1/invites/accept': {
        post: op('Access', 'Accept an invitation: choose a name and password', NONE, {
          requestBody: body({
            type: 'object',
            required: ['token', 'password'],
            properties: { token: { type: 'string' }, name: { type: 'string' }, password: { type: 'string' } },
          }),
          responses: { 200: ok('The member'), ...errors(400, 422) },
        }),
      },
      '/admin/v1/me/mfa': {
        post: op('Access', 'Start setting up TOTP (returns the secret and otpauth URI)', SERVICE, {
          responses: { 200: ok('{secret, uri}'), ...errors(403) },
        }),
      },
      '/admin/v1/me/mfa/verify': {
        post: op('Access', 'Confirm TOTP setup with a code', SERVICE, {
          requestBody: body({ type: 'object', required: ['code'], properties: { code: { type: 'string' } } }),
          responses: { 200: ok('{mfa: true}'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/me/password': {
        put: op('Access', 'Change your password (ends your other sessions)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['current_password', 'password'],
            properties: { current_password: { type: 'string' }, password: { type: 'string' } },
          }),
          responses: { 204: ok('Changed'), ...errors(400, 403, 422) },
        }),
      },
      '/admin/v1/me/sessions': {
        get: op('Access', 'Your active sessions', SERVICE, { responses: { 200: ok('Sessions'), ...errors(403) } }),
      },
      '/admin/v1/me/sessions/{id}': {
        delete: op('Access', 'End one of your sessions', SERVICE, {
          parameters: [path('id', 'Session id')],
          responses: { 204: ok('Ended'), ...errors(404) },
        }),
      },
      '/admin/v1/scim/tokens': {
        get: op('Access', 'SCIM tokens (access:manage); never their values', SERVICE, {
          responses: { 200: ok('Tokens'), ...errors(403) },
        }),
        post: op('Access', 'Make a SCIM token for /scim/v2 (users) or /admin/scim/v2 (members); shown once', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'target'],
            properties: { name: { type: 'string' }, target: { type: 'string', enum: ['users', 'members'] } },
          }),
          responses: { 201: ok('Token'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/scim/tokens/{id}': {
        delete: op('Access', 'Revoke a SCIM token', SERVICE, {
          parameters: [path('id', 'Token id')],
          responses: { 204: { description: 'Revoked' }, ...errors(403, 404) },
        }),
      },
      '/admin/v1/scim/role-mappings': {
        get: op('Access', 'Group → role mappings for SCIM-provisioned members, and the groups seen', SERVICE, {
          responses: { 200: ok('Mappings'), ...errors(403) },
        }),
        put: op('Access', 'Replace the group → role mappings (never owner); members’ roles follow at once', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['mappings'],
            properties: {
              mappings: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['group_name', 'role'],
                  properties: {
                    group_name: { type: 'string', description: '"*" for members in no mapped group' },
                    role: { type: 'string' },
                    precedence: { type: 'integer', description: 'Lowest wins (default 100)' },
                  },
                },
              },
            },
          }),
          responses: { 200: ok('Result'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/members': {
        get: op('Access', 'Team members (access:manage)', SERVICE, {
          responses: { 200: ok('Members'), ...errors(403) },
        }),
        post: op('Access', 'Invite a member (or re-invite a pending one)', SERVICE, {
          description:
            'Emails the invitation when SMTP is set up; the link is also returned once. Only owners invite owners.',
          requestBody: body({
            type: 'object',
            required: ['email', 'role'],
            properties: {
              email: { type: 'string' },
              role: {
                type: 'string',
                description:
                  'owner, admin, developer, security, read_only, billing, or a custom role (POST /admin/v1/roles)',
              },
            },
          }),
          responses: { 201: ok('The member, with invite_url and email_sent'), ...errors(400, 403, 409) },
        }),
      },
      '/admin/v1/members/{id}': {
        patch: op('Access', 'Change a member’s role or status (active, disabled)', SERVICE, {
          parameters: [path('id', 'Member id')],
          requestBody: body({
            type: 'object',
            properties: {
              role: {
                type: 'string',
                description:
                  'owner, admin, developer, security, read_only, billing, or a custom role (POST /admin/v1/roles)',
              },
              status: { enum: ['active', 'disabled'] },
            },
          }),
          responses: { 200: ok('The member'), ...errors(400, 403, 404, 409) },
        }),
        delete: op('Access', 'Remove a member (and their sessions and tokens)', SERVICE, {
          parameters: [path('id', 'Member id')],
          responses: { 200: ok('The removed member'), ...errors(403, 404, 409) },
        }),
      },
      '/admin/v1/members/{id}/reset-mfa': {
        post: op('Access', 'Remove a member’s MFA (lost device); ends their sessions', SERVICE, {
          parameters: [path('id', 'Member id')],
          responses: { 200: ok('The member'), ...errors(403, 404) },
        }),
      },
      '/admin/v1/tokens': {
        get: op('Access', 'Access tokens, plus the permission catalog, groups, roles and limits', SERVICE, {
          responses: { 200: ok('{tokens, permissions, groups, roles, limits}'), ...errors(403) },
        }),
        post: op('Access', 'Create an access token (shown once)', SERVICE, {
          description:
            "Give scopes (permissions), a role preset, or full_access (follows the member's role; members and the service key only). A token can only grant permissions its creator has. Expiry: expires_in_days, an exact expires_at, or expires_in_days null for never (owners only).",
          requestBody: body({
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string', maxLength: 64 },
              scopes: { type: 'array', items: { type: 'string' } },
              role: {
                type: 'string',
                description:
                  'owner, admin, developer, security, read_only, billing, or a custom role (POST /admin/v1/roles)',
              },
              full_access: { type: 'boolean', default: false },
              expires_in_days: {
                anyOf: [
                  { type: 'integer', minimum: 1, maximum: 365 },
                  { type: 'null' },
                  { type: 'string', enum: ['never'] },
                ],
                default: 90,
                description: 'Days, 1 to 365; null or "never" for a token that never expires (owners only)',
              },
              expires_at: { type: 'string', format: 'date-time' },
              allowed_cidrs: { type: 'array', maxItems: 20, items: { type: 'string' } },
            },
          }),
          responses: { 201: ok('The token record, with token'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/tokens/{id}': {
        parameters: [path('id', 'Token id')],
        patch: op('Access', 'Rename a token or change the addresses it may be used from', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string', maxLength: 64 },
              allowed_cidrs: { type: 'array', maxItems: 20, items: { type: 'string' } },
            },
          }),
          responses: { 200: ok('The token'), ...errors(400, 404, 409) },
        }),
        delete: op('Access', 'Revoke an access token', SERVICE, {
          responses: { 200: ok('The revoked token'), ...errors(404) },
        }),
      },
      '/admin/v1/tokens/{id}/regenerate': {
        post: op('Access', 'A new value for a token; the old one stops now or after grace_hours', SERVICE, {
          description:
            "Only the token's own member can regenerate a member's token. Keeps name, permissions and allowed addresses.",
          parameters: [path('id', 'Token id')],
          requestBody: body({
            type: 'object',
            properties: {
              grace_hours: { type: 'integer', minimum: 0, maximum: 168, default: 0 },
              expires_in_days: {
                anyOf: [
                  { type: 'integer', minimum: 1, maximum: 365 },
                  { type: 'null' },
                  { type: 'string', enum: ['never'] },
                ],
                description: 'Days, 1 to 365; null or "never" for never (owners only)',
              },
              expires_at: { type: 'string', format: 'date-time' },
            },
          }),
          responses: { 201: ok('The new token record, with token and previous'), ...errors(400, 403, 404, 409) },
        }),
      },
      '/admin/v1/tokens/{id}/activity': {
        get: op('Access', 'Requests per day and address (30 days), and audited changes', SERVICE, {
          parameters: [path('id', 'Token id')],
          responses: { 200: ok('{token, usage, audit}'), ...errors(404) },
        }),
      },
      '/admin/v1/backups': {
        get: op('Backups', 'Backups, schedule, retention and any running operation', SERVICE, {
          responses: { 200: ok('Settings and backups') },
        }),
        post: op('Backups', 'Start a backup now (it is then test-restored when BACKUP_VERIFY is on)', SERVICE, {
          responses: { 202: ok('{status, id}: follow it with GET /admin/v1/backups/{id}'), ...errors(409) },
        }),
      },
      '/admin/v1/backups/{id}': {
        parameters: [path('id', 'Backup id, e.g. 20261123T150142Z-3f9a1c')],
        get: op('Backups', 'One backup: state, manifest, verification and restore history', SERVICE, {
          responses: { 200: ok('Backup'), ...errors(404) },
        }),
        delete: op('Backups', 'Delete a backup', SERVICE, { responses: { 204: ok('Deleted'), ...errors(404, 409) } }),
      },
      '/admin/v1/backups/{id}/verify': {
        post: op(
          'Backups',
          'Test-restore a backup into a temporary database and compare it with the manifest',
          SERVICE,
          {
            parameters: [path('id', 'Backup id')],
            responses: { 202: ok('Started'), ...errors(404, 409) },
          },
        ),
      },
      '/admin/v1/backups/{id}/restore': {
        post: op('Backups', 'Restore into a new database (default) or in place', SERVICE, {
          parameters: [path('id', 'Backup id')],
          description:
            'In place takes a safety backup, answers 503 during the restore, restores in one transaction and keeps the previous storage files. It requires confirm set to the backup id.',
          requestBody: body({
            type: 'object',
            properties: {
              mode: { enum: ['new_database', 'in_place'] },
              database: { type: 'string', description: 'new_database: name of the database to create' },
              storage_dir: { type: 'string', description: 'new_database: where to put the restored files' },
              skip_files: {
                type: 'boolean',
                description: 'new_database: restore only the database (e.g. to rehearse an upgrade)',
              },
              confirm: { type: 'string', description: 'in_place: the backup id' },
            },
          }),
          responses: { 202: ok('Started'), ...errors(400, 404, 409) },
        }),
      },
      '/admin/v1/backups/pitr': {
        get: op(
          'Backups',
          'Point-in-time recovery: WAL stream, replication slot, recoverable window, base backups, recoveries and restore points',
          SERVICE,
          { responses: { 200: ok('Status') } },
        ),
      },
      '/admin/v1/backups/pitr/base': {
        post: op('Backups', 'Take a physical base backup now', SERVICE, {
          responses: { 202: ok('{status, id}'), ...errors(409) },
        }),
      },
      '/admin/v1/backups/pitr/base/{id}': {
        delete: op('Backups', 'Delete a base backup', SERVICE, {
          parameters: [path('id', 'Base backup id')],
          responses: { 204: ok('Deleted'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/backups/pitr/points': {
        post: op('Backups', 'Create a named restore point (recovery can go back to just before it)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string', maxLength: 200 } },
          }),
          responses: { 201: ok('Restore point'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/backups/pitr/recover': {
        post: op('Backups', 'Prepare a PostgreSQL data directory recovered to a moment or a restore point', SERVICE, {
          description:
            'Nothing running is touched. Start PostgreSQL on the prepared directory to check it, then switch over (see RECOVERY.md in the directory).',
          requestBody: body({
            type: 'object',
            properties: {
              target_time: { type: 'string', format: 'date-time', description: 'ISO 8601 with a time zone' },
              point_id: { type: 'integer', description: 'Recover to just before this restore point' },
              directory: { type: 'string', description: 'Absolute path for the recovered data directory' },
            },
          }),
          responses: { 202: ok('{status, id}'), ...errors(400, 404, 409) },
        }),
      },
      '/admin/v1/backups/pitr/restore': {
        post: op(
          'Backups',
          'Restore the database as it was at a moment, into a new database or in place (needs same-version server binaries)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['mode'],
              properties: {
                target_time: { type: 'string', format: 'date-time' },
                point_id: { type: 'integer' },
                mode: { type: 'string', enum: ['new_database', 'in_place'] },
                database: { type: 'string' },
                confirm: { type: 'string', enum: ['restore'] },
              },
            }),
            responses: { 202: ok('{status, id}'), ...errors(400, 404, 409) },
          },
        ),
      },
      '/admin/v1/backups/pitr/drill': {
        post: op(
          'Backups',
          'Recovery drill: recover to a moment between two marker writes, start it, and check recovery is exact',
          SERVICE,
          { responses: { 202: ok('{status, id}'), ...errors(409) } },
        ),
      },
      '/admin/v1/backups/pitr/recoveries/{id}': {
        get: op('Backups', 'One recovery or drill', SERVICE, {
          parameters: [path('id', 'Recovery id')],
          responses: { 200: ok('Recovery'), ...errors(404) },
        }),
      },
      '/admin/v1/backups/pitr/slot': {
        delete: op('Backups', 'Drop the replication slot left after turning point-in-time recovery off', SERVICE, {
          responses: { 204: ok('Dropped'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/diagnostics': {
        get: op('Admin', 'Installation diagnostics: database, migrations, security, files, tools, services', SERVICE, {
          description:
            'Each check is ok, warn or fail, with the fix. Needs security:read. Used by `bauta doctor --remote`.',
          responses: { 200: ok('{version, checked_at, summary, checks}'), ...errors(403) },
        }),
      },
      '/admin/v1/migrations': {
        get: op('Admin', 'Applied migrations (core and app), with checksums', SERVICE, {
          responses: { 200: ok('Migrations'), ...errors(403) },
        }),
        post: op('Admin', 'Apply the project’s migrations, or check them with a rolled-back dry run', SERVICE, {
          description:
            'Used by the CLI (bauta migration up / validate). Pending migrations apply in order, each in its own transaction; editing an applied migration is refused (409).',
          requestBody: body({
            type: 'object',
            required: ['migrations'],
            properties: {
              migrations: {
                type: 'array',
                items: { type: 'object', properties: { name: { type: 'string' }, sql: { type: 'string' } } },
              },
              dry_run: { type: 'boolean' },
            },
          }),
          responses: { 200: ok('{dry_run, applied, would_apply, unchanged}'), ...errors(400, 409, 422) },
        }),
      },
      '/admin/v1/sql': {
        post: op('Admin', 'Run SQL as the database owner (audited; 30s timeout; 1000-row cap per result)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['query'],
            properties: {
              query: { type: 'string', maxLength: 100000 },
              read_only: { type: 'boolean', description: 'One statement in a READ ONLY transaction' },
            },
          }),
          responses: { 200: ok('results, or error with message/position'), ...errors(403, 413) },
        }),
      },
      '/functions/v1/{name}': {
        parameters: [path('name', 'Function name')],
        ...Object.fromEntries(
          ['get', 'post', 'put', 'patch', 'delete'].map((m) => [
            m,
            op('Edge Functions', 'Invoke a function (key required unless verify_jwt is false)', KEY, {
              description:
                'The response is streamed as the function produces it (e.g. text/event-stream). Request headers starting with x-bauta- are dropped: they are reserved for the platform.',
              responses: {
                200: ok("The function's response"),
                ...errors(401, 404),
                429: ok('The function has used its per-minute CPU budget on this server (see Retry-After)'),
                502: ok('Function crashed'),
                504: ok('Timed out'),
                546: ok('Stopped at its CPU time limit (cpu_ms)'),
              },
            }),
          ]),
        ),
      },
      '/functions/v1/{name}/{path}': {
        parameters: [path('name', 'Function name'), path('path', 'Sub-path passed to the function')],
        ...Object.fromEntries(
          ['get', 'post', 'put', 'patch', 'delete'].map((m) => [
            m,
            op('Edge Functions', 'Invoke a function with a sub-path', KEY, {
              responses: { 200: ok("The function's response") },
            }),
          ]),
        ),
      },
      '/admin/v1/functions': {
        get: op('Edge Functions', 'List functions', SERVICE, { responses: { 200: ok('Functions') } }),
      },
      '/admin/v1/functions/{name}': {
        parameters: [path('name', 'Function name')],
        get: op('Edge Functions', 'Function with source', SERVICE, {
          responses: { 200: ok('Function'), ...errors(404) },
        }),
        put: op('Edge Functions', 'Deploy (create or update) a function', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['source'],
            properties: {
              source: { type: 'string', description: 'TypeScript/JavaScript calling Deno.serve(handler)' },
              verify_jwt: { type: 'boolean' },
              timeout_ms: {
                type: 'integer',
                minimum: 100,
                maximum: 150000,
                description: 'Limit for the whole request, including a streamed body',
              },
              memory_mb: { type: 'integer', minimum: 32, maximum: 1024 },
              allowed_hosts: {
                type: ['array', 'null'],
                items: { type: 'string' },
                description: 'null: the project default; []: no outside hosts; a list: only these hosts',
              },
              egress: {
                type: 'string',
                enum: ['default', 'none', 'allow_list'],
                description: 'Outbound policy, stated explicitly (sets allowed_hosts to null, [] or the given list)',
              },
              cpu_ms: {
                type: ['integer', 'null'],
                minimum: 10,
                maximum: 150000,
                description: 'CPU time one invocation may use; null: FUNCTIONS_CPU_MS',
              },
              cpu_ms_per_minute: {
                type: ['integer', 'null'],
                minimum: 0,
                maximum: 3600000,
                description:
                  'CPU time per minute across invocations on one server; null: FUNCTIONS_CPU_MS_PER_MINUTE, 0: none',
              },
              service_key: { type: 'boolean', description: 'Inject BAUTA_SERVICE_ROLE_KEY' },
              warm_instances: {
                type: 'integer',
                minimum: 0,
                maximum: 10,
                description: 'Processes kept pre-started while the function is in use (each still serves one request)',
              },
            },
          }),
          responses: { 200: ok('Deployed'), ...errors(400, 413, 422) },
        }),
        delete: op('Edge Functions', 'Delete a function', SERVICE, {
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/functions/{name}/logs': {
        get: op(
          'Edge Functions',
          'Invocation history with console output and outbound requests, newest first',
          SERVICE,
          {
            parameters: [
              path('name', 'Function name'),
              query('since', 'From this time (ISO 8601)'),
              query('until', 'Before this time (ISO 8601)'),
              query('status', '2xx, 3xx, 4xx, 5xx, error, or a status code'),
              query('trigger', 'http, schedule or preview'),
              query('node', 'Only invocations run by this server (node id, as stats.nodes lists them)'),
              query('version', 'Function version', { type: 'integer' }),
              query('q', 'Text in the path, error, request id or console output'),
              query('before_id', 'Page: entries older than this id (from the x-next-before-id header)', {
                type: 'integer',
              }),
              query('limit', 'Max 500', { type: 'integer' }),
            ],
            responses: { 200: ok('Invocations; x-next-before-id is set when there are more'), ...errors(400) },
          },
        ),
      },
      '/admin/v1/pipelines/requirements': {
        get: op(
          'Pipelines',
          'Whether this database can run pipelines (wal_level, REPLICATION, free slots), and its publications',
          SERVICE,
          {
            responses: { 200: ok('{ready, problems, wal_level, publications, ...}') },
          },
        ),
      },
      '/admin/v1/pipelines': {
        get: op('Pipelines', 'Pipelines with status, lag behind the database and changes delivered', SERVICE, {
          responses: { 200: ok('Pipelines') },
        }),
        post: op(
          'Pipelines',
          'Copy a publication’s tables to PostgreSQL or an HTTP endpoint, then send every change',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['name', 'publication', 'destination'],
              properties: {
                name: { type: 'string' },
                publication: { type: 'string' },
                batch_size: { type: 'integer', minimum: 1, maximum: 50000 },
                destination: {
                  type: 'object',
                  description:
                    '{type: "postgres", host, port, dbname, user, password, sslmode, schema} or {type: "http", url, headers}',
                },
              },
            }),
            responses: {
              201: ok('The pipeline; an HTTP destination’s signing_secret, shown once'),
              ...errors(400, 409),
            },
          },
        ),
      },
      '/admin/v1/pipelines/{id}': {
        get: op('Pipelines', 'A pipeline with its tables (copy state, rows copied) and recent log', SERVICE, {
          parameters: [path('id', 'Pipeline id')],
          responses: { 200: ok('Pipeline'), ...errors(404) },
        }),
        delete: op(
          'Pipelines',
          'Stop a pipeline and drop its replication slot (the destination keeps its data)',
          SERVICE,
          {
            parameters: [path('id', 'Pipeline id')],
            responses: { 204: ok('Deleted'), ...errors(404, 409) },
          },
        ),
      },
      '/admin/v1/pipelines/{id}/pause': {
        post: op('Pipelines', 'Pause: changes wait in the replication slot', SERVICE, {
          parameters: [path('id', 'Pipeline id')],
          responses: { 200: ok('Pipeline'), ...errors(404) },
        }),
      },
      '/admin/v1/pipelines/{id}/resume': {
        post: op('Pipelines', 'Resume from where it stopped', SERVICE, {
          parameters: [path('id', 'Pipeline id')],
          responses: { 200: ok('Pipeline'), ...errors(404) },
        }),
      },
      '/admin/v1/pipelines/{id}/resync': {
        post: op(
          'Pipelines',
          'Start over from a fresh copy; truncate first empties the destination’s copies',
          SERVICE,
          {
            parameters: [path('id', 'Pipeline id')],
            requestBody: body({ type: 'object', properties: { truncate: { type: 'boolean' } } }),
            responses: { 200: ok('Pipeline'), ...errors(404, 409) },
          },
        ),
      },
      '/admin/v1/replicas': {
        get: op('Read replicas', 'Registered read replicas with their health, lag and the reads they served', SERVICE, {
          responses: { 200: ok('Replicas') },
        }),
        post: op('Read replicas', 'Register a standby of this database; it is checked before it is saved', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              host: { type: 'string' },
              port: { type: 'integer' },
              dbname: { type: 'string' },
              user: { type: 'string' },
              password: { type: 'string' },
              sslmode: { type: 'string', enum: ['disable', 'prefer', 'require', 'verify-full'] },
              region: { type: 'string' },
              serve_reads: { type: 'boolean' },
              max_lag_seconds: { type: 'integer', minimum: 1, maximum: 3600 },
            },
          }),
          responses: { 201: ok('Replica'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/replicas/{name}': {
        get: op('Read replicas', 'One replica', SERVICE, {
          parameters: [path('name', 'Replica name')],
          responses: { 200: ok('Replica'), ...errors(404) },
        }),
        patch: op('Read replicas', 'Change where it is, its lag limit, or whether it serves reads', SERVICE, {
          parameters: [path('name', 'Replica name')],
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              host: { type: 'string' },
              port: { type: 'integer' },
              dbname: { type: 'string' },
              user: { type: 'string' },
              password: { type: 'string' },
              sslmode: { type: 'string', enum: ['disable', 'prefer', 'require', 'verify-full'] },
              region: { type: 'string' },
              serve_reads: { type: 'boolean' },
              max_lag_seconds: { type: 'integer', minimum: 1, maximum: 3600 },
            },
          }),
          responses: { 200: ok('Replica'), ...errors(400, 404) },
        }),
        delete: op('Read replicas', 'Stop using a replica (the standby itself is left running)', SERVICE, {
          parameters: [path('name', 'Replica name')],
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/replicas/{name}/check': {
        post: op('Read replicas', 'Check its health and lag now', SERVICE, {
          parameters: [path('name', 'Replica name')],
          responses: { 200: ok('Replica'), ...errors(404) },
        }),
      },
      '/admin/v1/wrappers': {
        get: op('Wrappers', 'Wrapper kinds (installed or installable) and connections to other databases', SERVICE, {
          responses: { 200: ok('{superuser, kinds, servers}') },
        }),
        post: op('Wrappers', 'Connect a foreign database: create the extension, server and user mapping', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['kind', 'name'],
            properties: {
              kind: {
                type: 'string',
                description: 'postgres, mysql, sqlserver, oracle, sqlite, files, or other:<fdw>',
              },
              name: { type: 'string' },
              server_options: { type: 'object', additionalProperties: { type: 'string' } },
              user_options: { type: 'object', additionalProperties: { type: 'string' } },
              comment: { type: 'string' },
            },
          }),
          responses: { 201: ok('Created'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/wrappers/{server}': {
        get: op(
          'Wrappers',
          'A connection with its options (secrets hidden), user mappings and foreign tables',
          SERVICE,
          {
            parameters: [path('server', 'Connection name')],
            responses: { 200: ok('Connection'), ...errors(404) },
          },
        ),
        patch: op('Wrappers', 'Change server or credential options (an empty value removes one)', SERVICE, {
          parameters: [path('server', 'Connection name')],
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('Changed'), ...errors(400, 404) },
        }),
        delete: op('Wrappers', 'Remove a connection and its foreign tables', SERVICE, {
          parameters: [path('server', 'Connection name')],
          responses: { 204: ok('Removed'), ...errors(404) },
        }),
      },
      '/admin/v1/wrappers/{server}/test': {
        post: op('Wrappers', 'Reach the remote side and report how long it took', SERVICE, {
          parameters: [path('server', 'Connection name')],
          responses: { 200: ok('{ok, ms, detail}'), ...errors(404, 502) },
        }),
      },
      '/admin/v1/wrappers/{server}/remote': {
        get: op('Wrappers', 'The remote database’s schemas and tables (PostgreSQL connections)', SERVICE, {
          parameters: [path('server', 'Connection name')],
          responses: { 200: ok('Remote tables, with where each is imported'), ...errors(400, 404, 502) },
        }),
      },
      '/admin/v1/wrappers/{server}/import': {
        post: op('Wrappers', 'Import remote tables as foreign tables (IMPORT FOREIGN SCHEMA)', SERVICE, {
          parameters: [path('server', 'Connection name')],
          requestBody: body({
            type: 'object',
            required: ['remote_schema', 'into_schema'],
            properties: {
              remote_schema: { type: 'string' },
              tables: { type: 'array', items: { type: 'string' } },
              into_schema: { type: 'string' },
            },
          }),
          responses: { 200: ok('{imported}'), ...errors(400, 404) },
        }),
      },
      '/admin/v1/wrappers/{server}/tables': {
        post: op('Wrappers', 'Create one foreign table with its columns and options', SERVICE, {
          parameters: [path('server', 'Connection name')],
          requestBody: body({ type: 'object', required: ['schema', 'name', 'columns'] }),
          responses: { 201: ok('Created'), ...errors(400, 404) },
        }),
      },
      '/admin/v1/wrappers/{server}/tables/{schema}/{name}': {
        delete: op('Wrappers', 'Drop a foreign table (the remote table is untouched)', SERVICE, {
          parameters: [path('server', 'Connection name'), path('schema', 'Schema'), path('name', 'Table')],
          responses: { 204: ok('Dropped'), ...errors(404) },
        }),
      },
      '/admin/v1/wrappers/{server}/tables/{schema}/{name}/rows': {
        get: op('Wrappers', 'The first rows of a foreign table, read through the wrapper', SERVICE, {
          parameters: [
            path('server', 'Connection name'),
            path('schema', 'Schema'),
            path('name', 'Table'),
            query('limit', 'Max 500', { type: 'integer' }),
          ],
          responses: { 200: ok('{columns, rows}'), ...errors(404, 502) },
        }),
      },
      '/admin/v1/realtime/inspector-token': {
        post: op(
          'Realtime',
          'A token for the channel inspector: the anon key, or a 10-minute service_role token',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['role'],
              properties: { role: { enum: ['anon', 'service_role'] } },
            }),
            responses: { 200: ok('{role, access_token, expires_at}'), ...errors(400) },
          },
        ),
      },
      '/admin/v1/functions/{name}/stats': {
        get: op(
          'Edge Functions',
          'One function over time: invocations, errors, p95 latency, cold starts, status codes',
          SERVICE,
          {
            parameters: [
              path('name', 'Function name'),
              query('range', '10m to 90d, e.g. 24h (default)'),
              query('from', 'Start (ISO date), instead of range'),
              query('to', 'End (ISO date)'),
              query('node', 'Only invocations run by this server (node id)'),
            ],
            responses: {
              200: ok(
                'Totals, a series with one point per step, counts by status, and the servers (nodes) that ran it',
              ),
              ...errors(400, 404),
            },
          },
        ),
      },
      '/admin/v1/functions/{name}/versions': {
        get: op('Edge Functions', 'Deploy history (newest 50 versions), newest first', SERVICE, {
          parameters: [path('name', 'Function name')],
          responses: { 200: ok('Versions with settings, size and which one is live'), ...errors(404) },
        }),
      },
      '/admin/v1/functions/{name}/versions/{version}': {
        get: op('Edge Functions', 'One version with its source', SERVICE, {
          parameters: [path('name', 'Function name'), path('version', 'Version number')],
          responses: { 200: ok('Version'), ...errors(404) },
        }),
      },
      '/admin/v1/functions/{name}/versions/{version}/rollback': {
        post: op('Edge Functions', "Redeploy an earlier version's source and settings as a new version", SERVICE, {
          parameters: [path('name', 'Function name'), path('version', 'Version to roll back to')],
          responses: { 200: ok('Deployed; includes rolled_back_to'), ...errors(404, 422) },
        }),
      },
      '/auth/v1/.well-known/jwks.json': {
        get: op('Auth', 'Public keys that verify access tokens (JWKS)', NONE, { responses: { 200: ok('JWK set') } }),
      },
      '/admin/v1/auth/users/{id}/export': {
        get: op(
          'Auth admin',
          'Everything BautaBase holds about one user: JSON, or a tar archive with their files',
          SERVICE,
          {
            parameters: [
              path('id', 'User id'),
              {
                name: 'files',
                in: 'query',
                schema: { type: 'string', enum: ['true'] },
                description: 'Archive with files',
              },
            ],
            responses: { 200: ok('Export'), ...errors(403, 404) },
          },
        ),
      },
      '/admin/v1/auth/users/{id}/erase': {
        post: op(
          'Auth admin',
          'Plan (dry_run) or run the erasure of a user, with the plan fingerprint and typed confirmation',
          SERVICE,
          {
            parameters: [path('id', 'User id')],
            requestBody: body(
              {
                type: 'object',
                properties: {
                  dry_run: { type: 'boolean' },
                  fingerprint: { type: 'string' },
                  confirm: { type: 'string' },
                },
              },
              false,
            ),
            responses: { 200: ok('Plan or erasure result'), ...errors(400, 403, 404, 409) },
          },
        ),
      },
      '/admin/v1/auth/erasures': {
        get: op('Auth admin', 'Past erasures: erasure id and counts only', SERVICE, {
          responses: { 200: ok('Erasures') },
        }),
      },
      '/admin/v1/auth/data-subject/columns': {
        get: op(
          'Auth admin',
          'Columns that hold a user id: foreign keys to auth.users and the saved mapping',
          SERVICE,
          {
            responses: { 200: ok('Columns') },
          },
        ),
        put: op('Auth admin', 'Replace the mapping of columns that hold a user id', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['columns'],
            properties: { columns: { type: 'array', items: { type: 'object' } } },
          }),
          responses: { 200: ok('Columns'), ...errors(400) },
        }),
      },
      '/auth/v1/devices': {
        get: op('Auth', "The signed-in user's devices: first and last seen, IP address, user agent", USER, {
          responses: { 200: ok('Devices'), ...errors(401) },
        }),
      },
      '/auth/v1/devices/{id}': {
        delete: op('Auth', 'Sign a device out: its sessions end', USER, {
          parameters: [path('id', 'Device id')],
          responses: { 200: ok('Signed out'), ...errors(401, 404) },
        }),
      },
      '/auth/v1/admin/users/{id}/devices': {
        get: op('Auth admin', "A user's devices", SERVICE, {
          parameters: [path('id', 'User id')],
          responses: { 200: ok('Devices'), ...errors(404) },
        }),
      },
      '/auth/v1/admin/users/{id}/devices/{did}': {
        delete: op('Auth admin', "Sign one of a user's devices out", SERVICE, {
          parameters: [path('id', 'User id'), path('did', 'Device id')],
          responses: { 200: ok('Signed out'), ...errors(404) },
        }),
      },
      '/admin/v1/auth/risk': {
        get: op(
          'Auth admin',
          'User risk: the risk settings in effect, the riskiest users (score, level, top factors, lock and reset state) and recent risk decisions',
          SERVICE,
          { responses: { 200: ok('Risk overview'), ...errors(403) } },
        ),
      },
      '/admin/v1/auth/risk/users/{id}': {
        get: op(
          'Auth admin',
          "A user's risk: score, each factor with its weight, time and what it contributes now, sessions with their risk, and decisions",
          SERVICE,
          { parameters: [path('id', 'User id')], responses: { 200: ok('User risk'), ...errors(403, 404) } },
        ),
      },
      '/admin/v1/auth/risk/users/{id}/actions': {
        post: op(
          'Auth admin',
          'Act on a user: revoke_sessions, lock, release, password_reset, clear_password_reset or reset_score (audited)',
          SERVICE,
          {
            parameters: [path('id', 'User id')],
            requestBody: body({
              type: 'object',
              required: ['action'],
              properties: {
                action: {
                  type: 'string',
                  enum: ['revoke_sessions', 'lock', 'release', 'password_reset', 'clear_password_reset', 'reset_score'],
                },
                reason: { type: 'string', maxLength: 300 },
                lock_seconds: { type: 'integer', minimum: 0, description: 'For lock: how long (0: until released)' },
              },
            }),
            responses: { 200: ok('Action applied'), ...errors(400, 403, 404) },
          },
        ),
      },
      '/admin/v1/auth/imports': {
        get: op('Auth admin', 'Imports of users from Supabase, newest first', SERVICE, {
          responses: { 200: ok('Imports') },
        }),
        post: op(
          'Auth admin',
          "Copy users from a Supabase project's auth schema (or report what would happen)",
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['database_url'],
              properties: {
                type: { type: 'string', enum: ['supabase'] },
                database_url: { type: 'string', description: "The Supabase project's Postgres connection string" },
                sessions: { type: 'boolean', description: 'Also copy signed-in sessions' },
                dry_run: {
                  type: 'boolean',
                  description: 'Report what would happen and every conflict; change nothing',
                },
              },
            }),
            responses: { 200: ok('Dry-run report'), 202: ok('Import started'), ...errors(400, 409) },
          },
        ),
      },
      '/admin/v1/auth/imports/{id}': {
        get: op('Auth admin', 'One import: progress, counts and conflicts', SERVICE, {
          parameters: [path('id', 'Import id')],
          responses: { 200: ok('Import'), ...errors(404) },
        }),
      },
      '/admin/v1/jwt-secret': {
        get: op(
          'Admin',
          'JWT secret rotation: whether a previous secret is set, values still sealed with it, the last re-seal',
          SERVICE,
          { responses: { 200: ok('State'), ...errors(403) } },
        ),
      },
      '/admin/v1/jwt-secret/reseal': {
        post: op(
          'Admin',
          'Re-seal stored secrets with the current JWT secret, as rotate-jwt-secret does: { confirm: "reseal" } or { dry_run: true }, grace_days (owners signed in with two-factor only)',
          SERVICE,
          {
            requestBody: json({
              type: 'object',
              properties: {
                confirm: { type: 'string', enum: ['reseal'] },
                dry_run: { type: 'boolean' },
                grace_days: { type: 'integer', minimum: 1, maximum: 90 },
                force: { type: 'boolean' },
              },
            }),
            responses: { 200: ok('Report per database'), ...errors(400, 403, 409) },
          },
        ),
      },
      '/admin/v1/api-keys/legacy/service-role': {
        post: op('Admin', 'Reveal the legacy service-role key (owners signed in with two-factor only)', SERVICE, {
          responses: { 200: ok('Key'), ...errors(403) },
        }),
      },
      '/admin/v1/gates': {
        get: op(
          'Admin',
          'Deployment security gates as a JSON document (kind "bauta.gates", schema_version 1)',
          SERVICE,
          {
            parameters: [
              query('accept', 'Gate ids whose result is intended; they count as passing', {
                type: 'array',
                items: { type: 'string' },
              }),
            ],
            responses: { 200: ok('Gates') },
          },
        ),
      },
      '/admin/v1/database/pooler/bans': {
        get: op('Admin', 'Addresses the connection pooler has banned after failed logins', SERVICE, {
          responses: { 200: ok('Bans') },
        }),
      },
      '/admin/v1/database/pooler/bans/{ip}': {
        delete: op('Admin', 'Lift a pooler ban', SERVICE, {
          parameters: [path('ip', 'Banned address')],
          responses: { 200: ok('Unbanned'), ...errors(404) },
        }),
      },
      '/admin/v1/database/failover': {
        get: op('Admin', 'Primary, standbys, replication lag and failover history', SERVICE, {
          responses: { 200: ok('Failover status') },
        }),
        post: op('Admin', 'Switch over to a standby (no data lost) or promote one when the primary is down', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['target', 'mode', 'confirm'],
            properties: {
              target: { type: 'string', description: 'The standby to promote' },
              mode: { type: 'string', enum: ['switchover', 'promote'] },
              confirm: { type: 'string', description: 'Repeat the target' },
            },
          }),
          responses: { 200: ok('Done'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/project/domain/check': {
        post: op('Admin', "Check a domain's DNS records and whether HTTPS at it reaches this installation", SERVICE, {
          requestBody: body({ type: 'object', required: ['domain'], properties: { domain: { type: 'string' } } }),
          responses: { 200: ok('Result'), ...errors(400) },
        }),
      },
      '/admin/v1/logs/events': {
        post: op('Admin', 'Write your own events (up to 1000) into a log collection', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['collection', 'events'],
            properties: {
              collection: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' },
              events: { oneOf: [{ type: 'object' }, { type: 'array', items: { type: 'object' } }] },
            },
          }),
          responses: { 200: ok('Written'), 503: ok('Logging is off'), ...errors(400, 413) },
        }),
      },
      '/.well-known/bauta-instance': {
        get: op('Admin', "This installation's public marker, used by the domain check", [], {
          responses: { 200: ok('Marker') },
        }),
      },
      '/admin/v1/auth/security': {
        get: op('Auth admin', 'Signing mode, trusted issuers, hooks and CAPTCHA status', SERVICE, {
          responses: { 200: ok('Overview') },
        }),
      },
      '/admin/v1/auth/signing-keys': {
        get: op('Auth admin', 'List signing keys (public parts only)', SERVICE, { responses: { 200: ok('Keys') } }),
        post: op('Auth admin', 'Create a standby signing key; it is published in the JWKS at once', SERVICE, {
          requestBody: body(
            { type: 'object', properties: { algorithm: { type: 'string', enum: ['ES256', 'RS256'] } } },
            false,
          ),
          responses: { 201: ok('Created'), ...errors(400) },
        }),
      },
      '/admin/v1/auth/signing-keys/{kid}/activate': {
        post: op('Auth admin', 'Sign new access tokens with this key', SERVICE, {
          parameters: [path('kid', 'Key id')],
          responses: { 200: ok('Activated'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/auth/signing-keys/{kid}/revoke': {
        post: op('Auth admin', 'Revoke a key; tokens it signed stop verifying', SERVICE, {
          parameters: [path('kid', 'Key id')],
          responses: { 200: ok('Revoked'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/auth/signing-keys/deactivate': {
        post: op('Auth admin', 'Go back to signing with the shared secret (HS256)', SERVICE, {
          responses: { 200: ok('Deactivated') },
        }),
      },
      '/admin/v1/logs/sql': {
        post: op('Observability', 'Run one SELECT over the log views (as bauta_log_reader, read-only, 15 s)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['sql'],
            properties: {
              sql: { type: 'string', example: 'select service, count(*) from logs where at > :since group by 1' },
              range: { type: 'string', example: '1h' },
              from: { type: 'string', format: 'date-time' },
              to: { type: 'string', format: 'date-time' },
              limit: { type: 'integer' },
            },
          }),
          responses: { 200: ok('Columns and rows'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/logs/templates': {
        get: op('Observability', 'Log query templates and the views SQL can read', SERVICE, {
          responses: { 200: ok('Templates') },
        }),
      },
      '/admin/v1/logs/queries': {
        get: op('Observability', 'Saved log queries', SERVICE, { responses: { 200: ok('Queries') } }),
        post: op('Observability', 'Save a log query', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'sql'],
            properties: { name: { type: 'string' }, sql: { type: 'string' }, description: { type: 'string' } },
          }),
          responses: { 201: ok('Saved'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/logs/queries/{id}': {
        parameters: [path('id', 'Query id')],
        put: op('Observability', 'Change a saved log query', SERVICE, {
          responses: { 200: ok('Saved'), ...errors(404) },
        }),
        delete: op('Observability', 'Delete a saved log query', SERVICE, { responses: { 204: ok('Deleted') } }),
      },
      '/admin/v1/logs/top': {
        get: op('Observability', 'The most frequent values of a log field (group by), with errors and bytes', SERVICE, {
          parameters: [
            query('by', 'path, route, ip, user_id, status, event, service, user_agent, role or method'),
            query('range', 'Time range, e.g. 1h'),
          ],
          responses: { 200: ok('Top values') },
        }),
      },
      '/admin/v1/logs/sources': {
        get: op('Observability', 'Where PostgreSQL\u2019s server log comes from, and entries per service', SERVICE, {
          responses: { 200: ok('Sources') },
        }),
      },
      '/admin/v1/logs/sources/postgres/read': {
        post: op('Observability', 'Read PostgreSQL\u2019s server log now', SERVICE, {
          responses: { 200: ok('Stored') },
        }),
      },
      '/admin/v1/reports': {
        get: op('Observability', 'Custom reports', SERVICE, { responses: { 200: ok('Reports') } }),
        post: op('Observability', 'Create a report: blocks of metric, request or log-query charts', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              blocks: { type: 'array', items: { type: 'object' } },
            },
          }),
          responses: { 201: ok('The report'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/reports/{id}': {
        parameters: [path('id', 'Report id')],
        get: op('Observability', 'A report', SERVICE, { responses: { 200: ok('The report'), ...errors(404) } }),
        put: op('Observability', 'Change a report', SERVICE, {
          responses: { 200: ok('The report'), ...errors(400, 404) },
        }),
        delete: op('Observability', 'Delete a report', SERVICE, { responses: { 204: ok('Deleted') } }),
      },
      '/admin/v1/reports/{id}/data': {
        parameters: [path('id', 'Report id')],
        get: op('Observability', 'Every block of a report over a time range', SERVICE, {
          parameters: [query('range', 'Time range, e.g. 24h')],
          responses: { 200: ok('Blocks with data') },
        }),
      },
      '/admin/v1/database/policies': {
        get: op(
          'Database',
          'Every row level security policy, and each table\u2019s RLS state, in any schema',
          SERVICE,
          {
            parameters: [
              query('schema', 'Only this schema'),
              query('q', 'Search tables, policy names and expressions'),
            ],
            responses: { 200: ok('Policies, tables and roles') },
          },
        ),
      },
      '/admin/v1/database/event-triggers': {
        get: op('Database', 'Event triggers and the functions that can be one', SERVICE, {
          responses: { 200: ok('Event triggers') },
        }),
      },
      '/admin/v1/database/column-privileges': {
        get: op('Database', 'Which API roles may read, insert or update each column of a table', SERVICE, {
          parameters: [
            query('schema', 'Schema (public)'),
            query('table', 'Table'),
            query('role', 'Another role to include'),
          ],
          responses: { 200: ok('Columns and privileges'), ...errors(400, 404) },
        }),
      },
      '/admin/v1/database/replication': {
        get: op('Database', 'Replication slots, senders, subscriptions and WAL settings', SERVICE, {
          responses: { 200: ok('Replication') },
        }),
      },
      '/admin/v1/database/large-objects': {
        get: op('Database', 'Large objects: how many, their size and owners', SERVICE, {
          responses: { 200: ok('Large objects') },
        }),
      },
      '/admin/v1/database/settings': {
        get: op(
          'Database',
          'Database settings (timeouts, memory...), per-role overrides, server, pool and TLS',
          SERVICE,
          {
            responses: { 200: ok('Settings') },
          },
        ),
        put: op('Database', 'Set or reset a setting for the database or one role (new connections)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string' },
              value: { type: 'string', nullable: true },
              role: { type: 'string' },
            },
          }),
          responses: { 200: ok('The statement run'), ...errors(400, 404, 422) },
        }),
      },
      '/admin/v1/database/query-performance': {
        get: op('Database', 'Statements from pg_stat_statements, cache hit rates and index use', SERVICE, {
          parameters: [
            query('sort', 'total, mean, calls, rows or max', { enum: ['total', 'mean', 'calls', 'rows', 'max'] }),
            query('limit', 'Up to 500', { type: 'integer' }),
          ],
          responses: { 200: ok('Query performance') },
        }),
      },
      '/admin/v1/database/query-performance/reset': {
        post: op('Database', 'Reset pg_stat_statements', SERVICE, { responses: { 200: ok('Reset'), ...errors(409) } }),
      },
      '/admin/v1/database/roles/{name}/password': {
        post: op('Database', 'Give a login role a new password, shown once (sent as a SCRAM verifier)', SERVICE, {
          parameters: [path('name', 'Role name')],
          requestBody: body({ type: 'object', properties: { password: { type: 'string' } } }, false),
          responses: { 200: ok('The role and its password'), ...errors(400, 404, 409) },
        }),
      },
      '/admin/v1/database/cron': {
        get: op('Database', 'SQL cron jobs with their last run', SERVICE, { responses: { 200: ok('Jobs') } }),
        post: op('Database', 'Schedule SQL with a cron expression', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'schedule', 'command'],
            properties: {
              name: { type: 'string' },
              schedule: { type: 'string', example: '*/5 * * * *' },
              command: { type: 'string' },
              timeout_sec: { type: 'integer' },
              enabled: { type: 'boolean' },
            },
          }),
          responses: { 201: ok('The job'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/database/cron/{id}': {
        parameters: [path('id', 'Job id')],
        patch: op('Database', 'Change a cron job', SERVICE, { responses: { 200: ok('The job'), ...errors(400, 404) } }),
        delete: op('Database', 'Delete a cron job and its history', SERVICE, { responses: { 204: ok('Deleted') } }),
      },
      '/admin/v1/database/cron/{id}/run': {
        parameters: [path('id', 'Job id')],
        post: op('Database', 'Run a cron job now', SERVICE, { responses: { 200: ok('The run') } }),
      },
      '/admin/v1/database/cron/{id}/runs': {
        parameters: [path('id', 'Job id')],
        get: op('Database', 'A cron job\u2019s run history (newest 200)', SERVICE, {
          parameters: [query('status', 'succeeded, failed or running')],
          responses: { 200: ok('Runs') },
        }),
      },
      // Transformation plan, phases A–E.
      '/admin/v1/topology': {
        get: op(
          'Observability',
          'The installation as a map: services, databases, storage, backups, servers, with status',
          SERVICE,
          {
            responses: { 200: ok('Nodes and links') },
          },
        ),
      },
      '/admin/v1/capacity': {
        get: op(
          'Observability',
          'Free disk, connections, sizes, users and realtime: history, 30-day forecast and days left',
          SERVICE,
          {
            responses: { 200: ok('Resources with forecasts') },
          },
        ),
      },
      '/admin/v1/advisors/indexes': {
        get: op(
          'Advisors',
          'Index suggestions for the slowest statements; never builds an index (measured with hypopg when installed, otherwise not measured)',
          SERVICE,
          { responses: { 200: ok('Suggestions') } },
        ),
        post: op(
          'Advisors',
          'Index suggestions for one query, or for the workload with measure: true; without hypopg each index is tried in a rolled-back transaction',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              properties: {
                query: { type: 'string', description: 'The SELECT to analyse' },
                measure: { type: 'boolean', description: 'With no query: measure the workload’s suggestions' },
              },
            }),
            responses: { 200: ok('Suggestions'), ...errors(400) },
          },
        ),
      },
      '/sentinel/v1/baselines': {
        get: op('Sentinel', 'Behavioural baselines per credential and the anomalies found', SERVICE, {
          responses: { 200: ok('Baselines and anomalies') },
        }),
      },
      '/admin/v1/privileged/policy': {
        get: op('Access', 'Which operations need approval', SERVICE, { responses: { 200: ok('The policy') } }),
        put: op('Access', 'Protect or unprotect operations (removing protection itself needs approval)', SERVICE, {
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('The policy'), ...errors(400) },
        }),
      },
      '/admin/v1/privileged/requests': {
        get: op('Access', 'Approval and elevation requests', SERVICE, {
          parameters: [query('status', 'pending, approved, rejected, used, expired or ended')],
          responses: { 200: ok('Requests') },
        }),
        post: op('Access', 'Ask for approval of an operation, or for a time-limited role', SERVICE, {
          requestBody: body({ type: 'object' }),
          responses: { 201: ok('The request'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/privileged/requests/{id}/approve': {
        parameters: [path('id', 'Request id')],
        post: op('Access', 'Approve a request (not your own)', SERVICE, {
          responses: { 200: ok('The request'), ...errors(403, 409) },
        }),
      },
      '/admin/v1/privileged/requests/{id}/reject': {
        parameters: [path('id', 'Request id')],
        post: op('Access', 'Reject a request', SERVICE, { responses: { 200: ok('The request'), ...errors(409) } }),
      },
      '/admin/v1/privileged/requests/{id}/end': {
        parameters: [path('id', 'Request id')],
        post: op('Access', 'End an elevation or break-glass early', SERVICE, { responses: { 200: ok('The request') } }),
      },
      '/admin/v1/privileged/break-glass': {
        post: op('Access', 'Emergency access for an owner with two-factor; owners are told at once', SERVICE, {
          requestBody: body({ type: 'object', required: ['reason'], properties: { reason: { type: 'string' } } }),
          responses: { 201: ok('The break-glass session'), ...errors(400, 403) },
        }),
      },
      '/admin/v1/roles': {
        get: op('Access', 'Built-in and custom roles with their permissions', SERVICE, {
          responses: { 200: ok('Roles') },
        }),
        post: op('Access', 'Create a custom role from the permission list', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'permissions'],
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              permissions: { type: 'array', items: { type: 'string' } },
            },
          }),
          responses: { 201: ok('The role'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/roles/{name}': {
        parameters: [path('name', 'Role name')],
        patch: op('Access', 'Change a custom role', SERVICE, {
          responses: { 200: ok('The role'), ...errors(400, 404) },
        }),
        delete: op('Access', 'Delete a custom role nobody has', SERVICE, {
          responses: { 204: ok('Deleted'), ...errors(404, 409) },
        }),
      },
      '/org/v1/.well-known/openid-configuration': {
        get: op('Organisation', 'OpenID Connect discovery (only once a project is registered)', NONE, {
          responses: { 200: ok('Discovery document'), ...errors(404) },
        }),
      },
      '/org/v1/jwks': {
        get: op('Organisation', 'Public keys for the ID tokens', NONE, {
          responses: { 200: ok('JWKS'), ...errors(404) },
        }),
      },
      '/org/v1/authorize': {
        get: op('Organisation', 'Start a sign-in (code flow with PKCE S256); redirects to the approval page', NONE, {
          parameters: [
            query('client_id', 'The project'),
            query('redirect_uri', 'Exactly as registered'),
            query('response_type', 'code'),
            query('scope', 'Must include openid'),
            query('state', 'Returned unchanged'),
            query('nonce', 'Put in the ID token'),
            query('code_challenge', 'S256 challenge'),
            query('code_challenge_method', 'S256'),
          ],
          responses: { 302: ok('To the approval page'), ...errors(400) },
        }),
      },
      '/org/v1/token': {
        post: op('Organisation', 'Exchange a one-time code for an ID token (client secret and PKCE verifier)', NONE, {
          responses: { 200: ok('ID token'), ...errors(400, 401) },
        }),
      },
      '/admin/v1/org/requests/{id}': {
        parameters: [path('id', 'Sign-in request id')],
        get: op('Organisation', 'A pending sign-in: which project asks, and whether you may enter it', KEY, {
          responses: { 200: ok('The request'), ...errors(401, 404) },
        }),
      },
      '/admin/v1/org/requests/{id}/{decision}': {
        parameters: [path('id', 'Sign-in request id'), path('decision', 'approve or deny')],
        post: op('Organisation', 'Approve or deny a sign-in (a member session with two-factor)', KEY, {
          responses: { 200: ok('Where to send the browser'), ...errors(401, 403, 404, 409) },
        }),
      },
      '/admin/v1/org/projects': {
        get: op('Organisation', 'The organisation’s projects and the issuer URL', SERVICE, {
          responses: { 200: ok('Projects') },
        }),
        post: op('Organisation', 'Add a project; its client secret is shown once', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'url'],
            properties: {
              name: { type: 'string' },
              url: { type: 'string' },
              roles: { type: ['array', 'null'], items: { type: 'string' } },
            },
          }),
          responses: { 201: ok('The project, its secret and its sign-on settings'), ...errors(400, 409) },
        }),
      },
      '/admin/v1/org/projects/{id}': {
        parameters: [path('id', 'Project id')],
        delete: op('Organisation', 'Remove a project: new sign-ins stop at once', SERVICE, {
          responses: { 204: ok('Removed') },
        }),
        patch: op('Organisation', 'Label a linked project with the environment it serves (null removes it)', SERVICE, {
          requestBody: body({ type: 'object', properties: { environment: { type: ['string', 'null'] } } }),
          responses: { 200: ok('Updated'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/deployments': {
        get: op(
          'Deployments',
          'Deployment history: server starts on a new version, upgrades, deployments reported by an external deployer, and GitHub deploy runs',
          SERVICE,
          { parameters: [query('limit', '1 to 500, default 50')], responses: { 200: ok('Result'), ...errors(403) } },
        ),
        post: op(
          'Deployments',
          'Record a deployment (an upgrade or an external deployer such as DeployPro), or finish one reported earlier by passing its id',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['status'],
              properties: {
                id: { type: 'string', description: 'A deployment reported earlier, to update' },
                version: { type: 'string' },
                release: { type: 'string' },
                previous_version: { type: 'string' },
                source: { type: 'string', enum: ['upgrade', 'external'] },
                status: { type: 'string', enum: ['running', 'succeeded', 'failed', 'rolled_back', 'aborted'] },
                detail: { type: 'object', description: 'Up to 16 kB: build link, commit, steps' },
                started_at: { type: 'string', format: 'date-time' },
                finished_at: { type: 'string', format: 'date-time' },
              },
            }),
            responses: { 200: ok('Updated'), 201: ok('Recorded'), ...errors(400, 403, 404) },
          },
        ),
      },
      '/admin/v1/environments': {
        get: op(
          'Deployments',
          'Named environments for the Studio selector: this project, linked projects labelled with an environment, and open branches as previews',
          SERVICE,
          { responses: { 200: ok('Result'), ...errors(403) } },
        ),
      },
      '/admin/v1/workflows': {
        get: op('Workflows', 'Workflows with their last run and the last 24 hours', SERVICE, {
          responses: { 200: ok('Workflows') },
        }),
        post: op('Workflows', 'Create a workflow (SQL steps need sql:write)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['name', 'trigger', 'steps'],
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              trigger: { type: 'object' },
              steps: { type: 'array', items: { type: 'object' } },
              enabled: { type: 'boolean' },
              max_attempts: { type: 'integer', minimum: 1, maximum: 10 },
            },
          }),
          responses: { 201: ok('The workflow'), ...errors(400, 403, 409) },
        }),
      },
      '/admin/v1/workflows/{id}': {
        parameters: [path('id', 'Workflow id or name')],
        get: op('Workflows', 'A workflow and its newest 50 runs', SERVICE, {
          responses: { 200: ok('The workflow'), ...errors(404) },
        }),
        patch: op('Workflows', 'Change a workflow', SERVICE, {
          responses: { 200: ok('The workflow'), ...errors(400, 403, 404) },
        }),
        delete: op('Workflows', 'Delete a workflow and its runs', SERVICE, {
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/workflows/{id}/run': {
        parameters: [path('id', 'Workflow id or name')],
        post: op('Workflows', 'Run a workflow now', SERVICE, {
          requestBody: body({ type: 'object', properties: { input: {} } }, false),
          responses: { 202: ok('The run, queued'), ...errors(404) },
        }),
      },
      '/admin/v1/workflows/runs/{run}': {
        parameters: [path('run', 'Run id')],
        get: op('Workflows', 'A run with the result of each step', SERVICE, {
          responses: { 200: ok('The run'), ...errors(404) },
        }),
      },
      '/admin/v1/workflows/runs/{run}/retry': {
        parameters: [path('run', 'Run id')],
        post: op('Workflows', 'Try a failed run again from the step that failed', SERVICE, {
          responses: { 200: ok('The run'), ...errors(409) },
        }),
      },
      '/admin/v1/advisors': {
        get: op(
          'Advisors',
          'Advisor findings by type (security, performance, health) with error/warn/info counts',
          SERVICE,
          {
            parameters: [
              query('type', 'security, performance or health', { enum: ['security', 'performance', 'health'] }),
              query('level', 'error, warn or info', { enum: ['error', 'warn', 'info'] }),
            ],
            responses: { 200: ok('Counts and findings') },
          },
        ),
      },
      '/admin/v1/advisors/rules': {
        get: op('Advisors', 'Every advisor rule, whether it is on, its level and open findings', SERVICE, {
          responses: { 200: ok('Rules') },
        }),
      },
      '/admin/v1/advisors/rules/{kind}': {
        parameters: [path('kind', 'The rule, e.g. rls_disabled')],
        put: op('Advisors', 'Turn a rule on or off, or set its level (null: the default)', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              level: { type: 'string', enum: ['error', 'warn', 'info'], nullable: true },
            },
          }),
          responses: { 200: ok('The rule') },
        }),
      },
      '/admin/v1/issues': {
        get: op(
          'Advisors',
          'Open and recently resolved issues: advisor findings, alerts, Sentinel audit and incidents',
          SERVICE,
          {
            description:
              'Each issue has a category (security, performance or health); by_category counts the open ones. When the database does not answer, the list holds only the outage the advisor saw (database_unreachable: true). Firing alerts are left out while the alerts_firing rule is off.',
            parameters: [query('category', 'Only this category', { enum: ['security', 'performance', 'health'] })],
            responses: { 200: ok('Issues'), ...errors(400) },
          },
        ),
      },
      '/admin/v1/issues/{id}': {
        get: op('Advisors', 'One issue with its history, also after it was resolved', SERVICE, {
          parameters: [
            path(
              'id',
              'The issue id from the list: advisor:<key>, alert:<id>, sentinel_audit:<id> or sentinel_incident:<id>',
            ),
          ],
          responses: { 200: ok('The issue, its history and related occurrences'), ...errors(404) },
        }),
      },
      '/admin/v1/settings': {
        get: op(
          'Settings',
          'Runtime settings by section, with the values in effect (secrets are never returned)',
          SERVICE,
          {
            parameters: [query('section', 'Only this section and its sub-sections, e.g. auth or auth.providers')],
            responses: { 200: ok('Sections and settings') },
          },
        ),
        patch: op('Settings', 'Change settings; null returns a setting to its environment value', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['values'],
            properties: { values: { type: 'object', additionalProperties: true } },
          }),
          responses: { 200: ok('The changed sections and the settings that need a restart') },
        }),
      },
      '/admin/v1/settings/export': {
        get: op('Settings', 'The settings in effect as a file (secret values are never included)', SERVICE, {
          parameters: [query('defaults', 'true: also settings left at their default')],
          responses: { 200: ok('{format, version, exported_at, values, secrets_set}') },
        }),
      },
      '/admin/v1/settings/diff': {
        post: op('Settings', 'Compare a settings file with the settings in effect (changes nothing)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['values'],
            properties: { format: { type: 'string' }, values: { type: 'object', additionalProperties: true } },
          }),
          responses: { 200: ok('{changes, unchanged, problems, conflicts}'), ...errors(400) },
        }),
      },
      '/admin/v1/settings/test-email': {
        post: op('Settings', 'Send a test email with the email settings in effect', SERVICE, {
          requestBody: body({ type: 'object', required: ['to'], properties: { to: { type: 'string' } } }),
          responses: { 200: ok('Sent') },
        }),
      },
      '/admin/v1/settings/test-sso': {
        post: op(
          'Settings',
          'Check a member single sign-on identity provider: its OpenID discovery document, or its SAML metadata (given, or the metadata in use when no issuer is given)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              properties: { issuer: { type: 'string' }, saml_metadata: { type: 'string' } },
            }),
            responses: {
              200: ok(
                'OpenID: {ok, issuer, authorization_endpoint, token_endpoint, jwks_uri, redirect_url}; SAML: {ok, protocol, entity_id, sso_url, certificates, acs_url, metadata_url}; or {ok: false, error}',
              ),
              ...errors(400),
            },
          },
        ),
      },
      '/admin/v1/auth/email-templates': {
        get: op('Auth admin', 'Auth email templates and the variables they can use', SERVICE, {
          responses: { 200: ok('Templates') },
        }),
      },
      '/admin/v1/auth/email-templates/{kind}': {
        parameters: [path('kind', 'signup, recovery, magiclink, invite or email_change')],
        put: op('Auth admin', 'Save a custom template', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['subject', 'html'],
            properties: { subject: { type: 'string' }, html: { type: 'string' }, text_body: { type: 'string' } },
          }),
          responses: { 200: ok('Saved'), ...errors(400, 404) },
        }),
        delete: op('Auth admin', 'Reset to the built-in template', SERVICE, { responses: { 204: ok('Reset') } }),
      },
      '/admin/v1/auth/email-templates/{kind}/preview': {
        post: op('Auth admin', 'Render a template with sample values', SERVICE, {
          parameters: [path('kind', 'Template kind')],
          requestBody: body(
            {
              type: 'object',
              properties: { subject: { type: 'string' }, html: { type: 'string' }, text_body: { type: 'string' } },
            },
            false,
          ),
          responses: { 200: ok('Rendered subject, html and text'), ...errors(400, 404) },
        }),
      },
      '/admin/v1/auth/email-templates/frame/{token}': {
        get: op('Auth admin', 'A rendered preview for a frame (single-use token from preview with frame: true)', NONE, {
          parameters: [path('token', 'Preview token, valid once for a minute')],
          responses: { 200: ok('HTML'), ...errors(404) },
        }),
      },
      '/auth/v1/admin/users/{id}/sessions': {
        get: op('Auth admin', "A user's active sessions with device and last use", SERVICE, {
          parameters: [path('id', 'User id')],
          responses: { 200: ok('Sessions'), ...errors(404) },
        }),
      },
      '/auth/v1/admin/users/{id}/sessions/{sid}': {
        delete: op('Auth admin', 'End one session; its access tokens stop working at once', SERVICE, {
          parameters: [path('id', 'User id'), path('sid', 'Session id')],
          responses: { 204: ok('Ended'), ...errors(404) },
        }),
      },
      '/admin/v1/security/configuration': {
        get: op('Sentinel', 'Security profile, settings, and drift from the approved baseline', SERVICE, {
          responses: { 200: ok('Configuration') },
        }),
      },
      '/admin/v1/security/configuration/approve': {
        post: op('Sentinel', 'Approve the running security settings as the baseline', SERVICE, {
          responses: { 200: ok('Approved') },
        }),
      },
      '/admin/v1/retention': {
        get: op('Operations', 'Retention policies and what they would delete now', SERVICE, {
          responses: { 200: ok('Policies') },
        }),
      },
      '/admin/v1/retention/run': {
        post: op('Operations', 'Apply retention now (archive, then delete in batches)', SERVICE, {
          responses: { 200: ok('Rows deleted and archive files written') },
        }),
      },
      '/admin/v1/retention/policies/{stream}': {
        put: op('Operations', 'Set how long one audit stream is kept, and whether it is archived first', SERVICE, {
          parameters: [path('stream', 'admin_audit, auth_audit, security_events or opalava_decisions')],
          requestBody: body({
            type: 'object',
            properties: {
              keep_days: { type: ['integer', 'null'], description: '0 keeps forever; null uses the environment' },
              archive: { type: ['boolean', 'null'], description: 'Always true for admin_audit' },
            },
          }),
          responses: { 200: ok('The policy in effect'), ...errors(400, 403, 404) },
        }),
      },
      '/admin/v1/retention/legal-hold': {
        get: op('Operations', 'The legal hold on the audit streams', SERVICE, {
          responses: { 200: ok('active, reason, set_by, set_at') },
        }),
        put: op(
          'Operations',
          'Place or release the legal hold (pauses every deletion from the audit streams)',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['active'],
              properties: { active: { type: 'boolean' }, reason: { type: 'string' } },
            }),
            responses: { 200: ok('The hold'), ...errors(400, 403) },
          },
        ),
      },
      '/admin/v1/retention/archives': {
        get: op('Operations', 'Archives written by retention, newest first', SERVICE, {
          parameters: [query('limit', 'Max 1000', { type: 'integer' })],
          responses: { 200: ok('Archives') },
        }),
      },
      '/admin/v1/retention/archives/{id}/download': {
        get: op('Operations', 'Download an archive file (needs audit:export; audited)', SERVICE, {
          parameters: [path('id', 'Archive id')],
          responses: { 200: ok('The gzip file'), ...errors(403, 404, 409) },
        }),
      },
      '/webhooks/v1/hooks/{id}/replay': {
        post: op(
          'Webhooks',
          'Replay deliveries (dead by default); already-delivered ones need confirm: true',
          SERVICE,
          {
            parameters: [path('id', 'Webhook id')],
            requestBody: body(
              {
                type: 'object',
                properties: {
                  statuses: { type: 'array', items: { type: 'string', enum: ['dead', 'pending', 'delivered'] } },
                  ids: { type: 'array', items: { type: 'integer' } },
                  since: { type: 'string', format: 'date-time' },
                  until: { type: 'string', format: 'date-time' },
                  confirm: { type: 'boolean' },
                  dry_run: { type: 'boolean' },
                },
              },
              false,
            ),
            responses: { 200: ok('OK'), ...errors(400, 404, 409) },
          },
        ),
      },
      '/webhooks/v1/hooks/{id}/preview': {
        get: op('Webhooks', 'The exact body and headers a delivery would send', SERVICE, {
          parameters: [path('id', 'Webhook id'), query('event', 'INSERT, UPDATE or DELETE')],
          responses: { 200: ok('OK') },
        }),
      },
      '/webhooks/v1/preview': {
        post: op('Webhooks', 'Preview the payload of a webhook not created yet', SERVICE, {
          requestBody: body(
            {
              type: 'object',
              properties: {
                table: { type: 'string' },
                event: { type: 'string' },
                url: { type: 'string' },
                name: { type: 'string' },
                headers: { type: 'object' },
              },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400) },
        }),
      },
      '/webhooks/v1/hooks/{id}/test': {
        post: op('Webhooks', 'Send a test event now (not queued) and report the result', SERVICE, {
          parameters: [path('id', 'Webhook id')],
          requestBody: body({ type: 'object', properties: { event: { type: 'string' } } }, false),
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/function-secrets/{name}/rollback': {
        post: op('Edge Functions', 'Restore an earlier value of a secret (as a new version)', SERVICE, {
          parameters: [path('name', 'Secret name')],
          requestBody: body({ type: 'object', properties: { version: { type: 'integer' } } }, false),
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/functions/{name}/dependencies': {
        get: op('Edge Functions', 'Locked dependencies with integrity hashes', SERVICE, {
          parameters: [path('name', 'Function name')],
          responses: { 200: ok('OK') },
        }),
      },
      '/admin/v1/functions/{name}/lockfile': {
        get: op('Edge Functions', 'The Deno lockfile recorded at deploy', SERVICE, {
          parameters: [path('name', 'Function name')],
          responses: { 200: ok('OK') },
        }),
      },
      '/admin/v1/functions/{name}/previews': {
        get: op('Edge Functions', 'Active previews', SERVICE, {
          parameters: [path('name', 'Function name')],
          responses: { 200: ok('OK') },
        }),
        post: op('Edge Functions', 'Build new code as a preview beside production (x-bauta-preview header)', SERVICE, {
          parameters: [path('name', 'Function name')],
          requestBody: body(
            {
              type: 'object',
              properties: {
                source: { type: 'string' },
                lockfile: { type: 'string' },
                expires_in_hours: { type: 'integer', minimum: 1, maximum: 168 },
              },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404, 422) },
        }),
      },
      '/admin/v1/functions/{name}/previews/{id}': {
        delete: op('Edge Functions', 'Discard a preview', SERVICE, {
          parameters: [path('name', 'Function name'), path('id', 'Preview id')],
          responses: { 204: ok('Discarded'), ...errors(404) },
        }),
      },
      '/admin/v1/functions/{name}/previews/{id}/promote': {
        post: op('Edge Functions', 'Deploy a preview after its saved tests pass', SERVICE, {
          parameters: [path('name', 'Function name'), path('id', 'Preview id')],
          requestBody: body({ type: 'object', properties: { skip_tests: { type: 'boolean' } } }, false),
          responses: { 200: ok('OK'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/functions/{name}/tests': {
        get: op('Edge Functions', 'Saved test cases', SERVICE, {
          parameters: [path('name', 'Function name')],
          responses: { 200: ok('OK') },
        }),
        put: op('Edge Functions', 'Save test cases', SERVICE, {
          parameters: [path('name', 'Function name')],
          requestBody: body(
            { type: 'object', properties: { cases: { type: 'array', items: { type: 'object' } } } },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/admin/v1/functions/{name}/tests/run': {
        post: op('Edge Functions', 'Run tests against production or a preview', SERVICE, {
          parameters: [path('name', 'Function name')],
          requestBody: body(
            {
              type: 'object',
              properties: { cases: { type: 'array', items: { type: 'object' } }, preview: { type: 'string' } },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/sentinel/v1/rules/{id}/mode': {
        put: op('Sentinel', 'Set a rule stage: observe, enforce or off', SERVICE, {
          parameters: [path('id', 'Rule id')],
          requestBody: body(
            { type: 'object', properties: { mode: { type: 'string', enum: ['observe', 'enforce', 'off'] } } },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/sentinel/v1/rules/{id}/rollback': {
        post: op('Sentinel', 'Return a rule to its previous stage', SERVICE, {
          parameters: [path('id', 'Rule id')],
          responses: { 200: ok('OK'), ...errors(409) },
        }),
      },
      '/sentinel/v1/rules/simulate': {
        post: op('Sentinel', 'Run a proposed or existing rule over recorded requests', SERVICE, {
          requestBody: body(
            {
              type: 'object',
              properties: { rule: { type: 'object' }, rule_id: { type: 'string' }, hours: { type: 'integer' } },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/sentinel/v1/exceptions': {
        get: op('Sentinel', 'False-positive exceptions', SERVICE, { responses: { 200: ok('OK') } }),
        post: op('Sentinel', 'Add an exception for one rule under a path or for an IP', SERVICE, {
          requestBody: body(
            {
              type: 'object',
              properties: {
                rule_id: { type: 'string' },
                path_prefix: { type: 'string' },
                ip: { type: 'string' },
                note: { type: 'string' },
                expires_in_days: { type: 'integer' },
              },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/sentinel/v1/exceptions/{id}': {
        delete: op('Sentinel', 'Remove an exception', SERVICE, {
          parameters: [path('id', 'Exception id')],
          responses: { 204: ok('Removed'), ...errors(404) },
        }),
      },
      '/sentinel/v1/events/{id}/false-positive': {
        post: op(
          'Sentinel',
          'Mark an event as a false positive; optionally add an exception and lift the block',
          SERVICE,
          {
            parameters: [path('id', 'Event id')],
            requestBody: body(
              {
                type: 'object',
                properties: {
                  note: { type: 'string' },
                  exception: { type: 'string', enum: ['path', 'ip'] },
                  path_prefix: { type: 'string' },
                  expires_in_days: { type: 'integer' },
                  unblock: { type: 'boolean' },
                },
              },
              false,
            ),
            responses: { 200: ok('OK'), ...errors(400, 404) },
          },
        ),
      },
      '/sentinel/v1/incidents': {
        get: op('Sentinel', 'Incidents', SERVICE, {
          parameters: [query('status', 'open, investigating, contained or resolved')],
          responses: { 200: ok('OK') },
        }),
        post: op('Sentinel', 'Open an incident, optionally with an IP’s recent events', SERVICE, {
          requestBody: body(
            {
              type: 'object',
              properties: {
                title: { type: 'string' },
                severity: { type: 'integer' },
                summary: { type: 'string' },
                ip: { type: 'string' },
                event_ids: { type: 'array', items: { type: 'integer' } },
              },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400) },
        }),
      },
      '/sentinel/v1/incidents/{id}': {
        get: op('Sentinel', 'An incident with its evidence and timeline', SERVICE, {
          parameters: [path('id', 'Incident id')],
          responses: { 200: ok('OK') },
        }),
        patch: op('Sentinel', 'Change status, severity, title or summary', SERVICE, {
          parameters: [path('id', 'Incident id')],
          requestBody: body(
            {
              type: 'object',
              properties: {
                status: { type: 'string' },
                severity: { type: 'integer' },
                title: { type: 'string' },
                summary: { type: 'string' },
              },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/sentinel/v1/incidents/{id}/notes': {
        post: op('Sentinel', 'Add a note', SERVICE, {
          parameters: [path('id', 'Incident id')],
          requestBody: body({ type: 'object', properties: { body: { type: 'string' } } }, false),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/sentinel/v1/incidents/{id}/events': {
        post: op('Sentinel', 'Attach events (by id, or an IP’s recent ones)', SERVICE, {
          parameters: [path('id', 'Incident id')],
          requestBody: body(
            {
              type: 'object',
              properties: { event_ids: { type: 'array', items: { type: 'integer' } }, ip: { type: 'string' } },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/sentinel/v1/incidents/{id}/actions': {
        post: op('Sentinel', 'Containment: block an IP, recorded in the incident', SERVICE, {
          parameters: [path('id', 'Incident id')],
          requestBody: body(
            {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['block_ip'] },
                ip: { type: 'string' },
                seconds: { type: 'integer' },
              },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
      },
      '/sentinel/v1/incidents/{id}/export': {
        get: op('Sentinel', 'Export an incident as JSON', SERVICE, {
          parameters: [path('id', 'Incident id')],
          responses: { 200: ok('OK') },
        }),
      },
      '/sentinel/v1/events/export': {
        get: op('Sentinel', 'Export security events as JSON lines or CSV', SERVICE, {
          parameters: [
            query('format', 'jsonl or csv'),
            query('since', 'From (ISO date)'),
            query('until', 'Until (ISO date)'),
            query('ip', 'IP address'),
            query('kind', 'Event kind'),
            query('min_severity', '1 to 5', { type: 'integer' }),
          ],
          responses: { 200: ok('OK') },
        }),
      },
      '/sentinel/v1/audit/history': {
        get: op('Sentinel', 'Posture score history and what changed since the previous audit', SERVICE, {
          parameters: [query('days', 'Up to 400', { type: 'integer' })],
          responses: { 200: ok('OK') },
        }),
      },
      '/sentinel/v1/audit/run': {
        post: op('Sentinel', 'Run the posture audit now and record it', SERVICE, { responses: { 200: ok('OK') } }),
      },
      '/sentinel/v1/feed': {
        get: op('Sentinel', 'Rule feed health: ok, stale, failing or not configured', SERVICE, {
          responses: { 200: ok('OK') },
        }),
      },
      '/sentinel/v1/coverage': {
        get: op('Sentinel', 'Run the attack corpus against the current rules', SERVICE, {
          responses: { 200: ok('OK') },
        }),
      },
      '/admin/v1/database/password': {
        post: op(
          'Database',
          'Rotate the password BautaBase connects with (kept in DATABASE_PASSWORD_FILE); shown once',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['confirm'],
              properties: { password: { type: 'string' }, confirm: { type: 'string', enum: ['rotate'] } },
            }),
            responses: { 200: ok('{role, password, restart_recommended}'), ...errors(400, 409, 422, 502) },
          },
        ),
      },
      '/admin/v1/database/tls/certificate': {
        get: op(
          'Database',
          'The certificate chain the database server presents (sslrootcert for verify-full)',
          SERVICE,
          {
            parameters: [query('format', 'pem: the PEM file instead of JSON')],
            responses: { 200: ok('{pem, certificates}'), ...errors(409, 502) },
          },
        ),
      },
      '/admin/v1/database/pooler': {
        get: op(
          'Database',
          'The built-in connection pooler: ports, settings and each pool (clients, server connections, waits)',
          SERVICE,
          {
            responses: { 200: ok('Pooler state') },
          },
        ),
      },
      '/admin/v1/database/pooler/pools/{id}/reconnect': {
        post: op('Database', "Close a pool's idle server connections (they reopen when needed)", SERVICE, {
          parameters: [path('id', 'Pool id (from GET /admin/v1/database/pooler)')],
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/database/upgrade': {
        get: op(
          'Database',
          'Postgres major upgrades: the server version, the client tools, installed servers and every upgrade job',
          SERVICE,
          { responses: { 200: ok('{server, client_tools_major, installed_servers, databases, running, jobs}') } },
        ),
        post: op(
          'Database',
          'Start a copy to a new, empty server running a newer Postgres: roles, this database and every branch database, compared table by table (202; follow GET /admin/v1/database/upgrade/{id})',
          SERVICE,
          {
            requestBody: body({
              type: 'object',
              required: ['target_url'],
              properties: {
                target_url: { type: 'string', description: 'postgres:// URL of the new server, as a superuser' },
                read_only: {
                  type: 'boolean',
                  default: true,
                  description: 'Make the old databases read-only during the copy',
                },
              },
            }),
            responses: { 202: ok('The job'), ...errors(400, 409, 422) },
          },
        ),
      },
      '/admin/v1/database/upgrade/check': {
        post: op('Database', 'Check a new server before an upgrade; nothing is changed', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['target_url'],
            properties: { target_url: { type: 'string' } },
          }),
          responses: { 200: ok('{checks, ready}'), ...errors(400) },
        }),
      },
      '/admin/v1/database/upgrade/{id}': {
        get: op('Database', 'One upgrade job and its log from a byte offset', SERVICE, {
          parameters: [path('id', 'Upgrade id'), query('from', 'Byte offset in the log (the previous log.next)')],
          responses: { 200: ok('{job, log: {text, next, size}}'), ...errors(404) },
        }),
      },
      '/admin/v1/database/upgrade/{id}/cancel': {
        post: op('Database', 'Stop a running upgrade; the old databases become writable again', SERVICE, {
          parameters: [path('id', 'Upgrade id')],
          responses: { 200: ok('The job'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/database/upgrade/{id}/release': {
        post: op('Database', 'Make the old databases writable again after a finished upgrade', SERVICE, {
          parameters: [path('id', 'Upgrade id')],
          responses: { 200: ok('OK'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/api-keys/{id}/rotate': {
        post: op('Access', 'Replace a secret or publishable key with a new one (the old one stops at once)', SERVICE, {
          parameters: [path('id', 'Key id')],
          responses: { 200: ok('The new key, shown once'), ...errors(404) },
        }),
      },
      '/admin/v1/api-keys/{id}/clear-leak': {
        post: op('Access', 'Mark a key reported as leaked as reviewed', SERVICE, {
          parameters: [path('id', 'Key id')],
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/api-keys/report-leaks': {
        post: op('Access', 'Report keys found in public code (from a secret scanner)', SERVICE, {
          responses: { 200: ok('Which reported keys matched') },
        }),
      },
      '/admin/v1/me/preferences': {
        get: op('Members', 'Your Studio preferences (keyboard shortcuts...)', SERVICE, {
          responses: { 200: ok('Preferences') },
        }),
        put: op('Members', 'Change your Studio preferences', SERVICE, {
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('Preferences'), ...errors(400) },
        }),
      },
      '/admin/v1/integrations/stripe-sync': {
        get: op('Integrations', 'The Stripe Sync Engine: connection, tables and sync state', SERVICE, {
          responses: { 200: ok('State') },
        }),
        post: op('Integrations', 'Connect a Stripe account: its objects become tables', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              secret_key: { type: 'string' },
              webhook_secret: { type: 'string' },
              schema: { type: 'string' },
            },
          }),
          responses: { 200: ok('State'), ...errors(400, 409, 502) },
        }),
        patch: op('Integrations', 'Change the Stripe key, webhook secret or objects synced', SERVICE, {
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('State'), ...errors(400, 404) },
        }),
        delete: op('Integrations', 'Disconnect Stripe (the tables stay unless asked)', SERVICE, {
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/integrations/stripe-sync/backfill': {
        post: op('Integrations', 'Copy every Stripe object again from the API', SERVICE, {
          responses: { 200: ok('Started'), ...errors(404, 409) },
        }),
      },
      '/admin/v1/integrations/stripe-sync/refresh': {
        post: op('Integrations', 'Fetch objects changed since the last sync', SERVICE, {
          responses: { 200: ok('Started'), ...errors(404, 409) },
        }),
      },
      '/stripe/v1/webhook': {
        post: op('Integrations', "Stripe's signed webhook events for the Sync Engine", NONE, {
          responses: { 200: ok('Received'), ...errors(400) },
        }),
      },
      '/admin/v1/integrations/github': {
        get: op('Integrations', 'The GitHub connection: repository, branches and recent runs', SERVICE, {
          responses: { 200: ok('State') },
        }),
        post: op('Integrations', 'Connect a GitHub repository for preview branches and deploys', SERVICE, {
          requestBody: body({ type: 'object', properties: { repo: { type: 'string' }, token: { type: 'string' } } }),
          responses: { 200: ok('State'), ...errors(400, 409, 502) },
        }),
        patch: op('Integrations', 'Change the connection (branch, directory, token, options)', SERVICE, {
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('State'), ...errors(400, 404) },
        }),
        delete: op('Integrations', 'Disconnect the repository', SERVICE, {
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/integrations/github/webhook-secret': {
        get: op('Integrations', 'The webhook address and secret to enter in GitHub', SERVICE, {
          responses: { 200: ok('OK'), ...errors(404) },
        }),
        post: op('Integrations', 'Make a new webhook secret', SERVICE, {
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/integrations/github/deploy': {
        post: op('Integrations', "Deploy the production branch's migrations now", SERVICE, {
          responses: { 200: ok('Run'), ...errors(404, 409) },
        }),
      },
      '/github/v1/webhook': {
        post: op('Integrations', "GitHub's signed webhook events (pull requests, pushes)", NONE, {
          responses: { 200: ok('Received'), ...errors(400, 401) },
        }),
      },
      '/secret-scanning/v1/report': {
        post: op('Access', 'Signed reports of leaked keys from a secret-scanning partner', NONE, {
          responses: { 200: ok('Matches'), ...errors(400, 401) },
        }),
      },
      '/admin/v1/branches/{name}/functions': {
        get: op('Branches', "A branch's Edge Functions compared with main", SERVICE, {
          parameters: [path('name', 'Branch name')],
          responses: { 200: ok('Functions'), ...errors(404) },
        }),
      },
      '/admin/v1/branches/{name}/functions/{fn}': {
        get: op('Branches', 'One function on a branch', SERVICE, {
          parameters: [path('name', 'Branch name'), path('fn', 'Function name')],
          responses: { 200: ok('Function'), ...errors(404) },
        }),
        put: op('Branches', 'Deploy a function to a branch only', SERVICE, {
          parameters: [path('name', 'Branch name'), path('fn', 'Function name')],
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('Function'), ...errors(400, 404) },
        }),
        delete: op('Branches', 'Remove a function from a branch', SERVICE, {
          parameters: [path('name', 'Branch name'), path('fn', 'Function name')],
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/branches/{name}/functions/{fn}/diff': {
        get: op('Branches', "A function's code on the branch against main", SERVICE, {
          parameters: [path('name', 'Branch name'), path('fn', 'Function name')],
          responses: { 200: ok('Diff'), ...errors(404) },
        }),
      },
      '/admin/v1/branches/{name}/secrets': {
        get: op('Branches', "A branch's function secrets (names, never values) compared with main", SERVICE, {
          parameters: [path('name', 'Branch name')],
          responses: { 200: ok('Secrets'), ...errors(404) },
        }),
      },
      '/admin/v1/branches/{name}/secrets/{secret}': {
        put: op('Branches', 'Set a function secret on a branch only', SERVICE, {
          parameters: [path('name', 'Branch name'), path('secret', 'Secret name')],
          requestBody: body({ type: 'object', properties: { value: { type: 'string' } } }),
          responses: { 200: ok('OK'), ...errors(400, 404) },
        }),
        delete: op('Branches', 'Remove a function secret from a branch', SERVICE, {
          parameters: [path('name', 'Branch name'), path('secret', 'Secret name')],
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/admin/v1/branches/{name}/settings': {
        get: op('Branches', "A branch's stored settings compared with main", SERVICE, {
          parameters: [path('name', 'Branch name')],
          responses: { 200: ok('Settings'), ...errors(404) },
        }),
        patch: op('Branches', 'Change settings on a branch only', SERVICE, {
          parameters: [path('name', 'Branch name')],
          requestBody: body({ type: 'object' }),
          responses: { 200: ok('Settings'), ...errors(400, 404) },
        }),
      },
      '/admin/v1/database/tls': {
        get: op(
          'Database',
          'Database connection encryption: this connection, the server, clients without TLS',
          SERVICE,
          { responses: { 200: ok('OK') } },
        ),
      },
      '/auth/v1/admin/users/{id}/impersonate': {
        post: op('Auth admin', 'Act as a user: a short-lived token, read-only by default, audited', SERVICE, {
          parameters: [path('id', 'User id')],
          requestBody: body(
            {
              type: 'object',
              properties: {
                reason: { type: 'string' },
                minutes: { type: 'integer', minimum: 1, maximum: 60 },
                read_only: { type: 'boolean' },
              },
            },
            false,
          ),
          responses: { 200: ok('OK'), ...errors(400, 404, 409) },
        }),
      },
      '/auth/v1/admin/impersonations': {
        get: op('Auth admin', 'Recent impersonations', SERVICE, { responses: { 200: ok('OK') } }),
      },
      '/auth/v1/admin/impersonations/{id}/end': {
        post: op('Auth admin', 'End an impersonation; its token stops working at once', SERVICE, {
          parameters: [path('id', 'Impersonation id')],
          responses: { 200: ok('OK'), ...errors(404) },
        }),
      },
      '/auth/v1/admin/audit/verify': {
        get: op('Auth admin', "Check the Auth audit trail's hash chain from its base to its head", SERVICE, {
          responses: {
            200: ok('ok, entries, erased, unchained, base, head, and the first problem if any'),
            ...errors(),
          },
        }),
      },
      '/auth/v1/admin/audit': {
        get: op('Auth admin', 'The Auth audit trail (auth.audit_log_entries), newest first', SERVICE, {
          parameters: [
            query('user_id', 'A user: what they did, and what admins did to them'),
            query('action', 'login, logout, token_refreshed, user_signedup, user_modified, ...'),
            query('q', 'Text in the actor, action, IP or affected email'),
            query('since', 'From this time (ISO 8601)'),
            query('until', 'Before this time (ISO 8601)'),
            query('cursor', 'Page: the x-next-cursor header of the previous page'),
            query('limit', 'Max 500', { type: 'integer' }),
          ],
          responses: { 200: ok('Entries; x-next-cursor is set when there are more'), ...errors(400) },
        }),
      },
      '/admin/v1/auth/providers': {
        get: op('Auth admin', 'Configured login providers and the redirect URI to register (no secrets)', SERVICE, {
          responses: { 200: ok('OK') },
        }),
      },
      '/admin/v1/auth/providers/{name}/test': {
        post: op('Auth admin', 'Check a provider: settings, callback, endpoints, keys, credentials, scopes', SERVICE, {
          parameters: [path('name', 'Provider')],
          responses: { 200: ok('OK'), ...errors(400) },
        }),
      },
      '/admin/v1/realtime': {
        get: op('Realtime', 'This server’s realtime connections, limits and counters', SERVICE, {
          responses: { 200: ok('OK') },
        }),
      },
      '/admin/v1/realtime/connections': {
        get: op('Realtime', 'Connected clients on this server', SERVICE, { responses: { 200: ok('OK') } }),
      },
      '/admin/v1/realtime/connections/{id}': {
        delete: op('Realtime', 'Disconnect a client', SERVICE, {
          parameters: [path('id', 'Connection id')],
          responses: { 204: ok('Disconnected'), ...errors(404) },
        }),
      },
      '/admin/v1/realtime/channels': {
        get: op('Realtime', 'Channels with members on this server', SERVICE, { responses: { 200: ok('OK') } }),
      },
      '/admin/v1/realtime/log': {
        get: op('Realtime', 'Recent joins, denials, subscriptions, broadcasts and errors', SERVICE, {
          parameters: [
            query('topic', 'Channel'),
            query('conn', 'Connection id'),
            query('kind', 'Event kind'),
            query('limit', 'Up to 1000', { type: 'integer' }),
          ],
          responses: { 200: ok('OK') },
        }),
      },
      '/admin/v1/functions/{name}/schedules': {
        parameters: [path('name', 'Function name')],
        get: op('Edge Functions', "List a function's schedules", SERVICE, { responses: { 200: ok('Schedules') } }),
        post: op('Edge Functions', 'Run a function on a schedule', SERVICE, {
          requestBody: body({
            ...{
              type: 'object',
              properties: {
                name: { type: 'string' },
                cron: {
                  type: 'string',
                  description: '5-field cron in UTC, or @hourly/@daily/@weekly/@monthly/@yearly',
                },
                method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
                body: { description: 'Sent as the JSON request body' },
                enabled: { type: 'boolean' },
              },
            },
            required: ['name', 'cron'],
          }),
          responses: { 201: ok('Created'), ...errors(400, 404, 409) },
        }),
      },
      '/admin/v1/function-schedules/{id}': {
        parameters: [path('id', 'Schedule id')],
        patch: op('Edge Functions', 'Update a schedule', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              name: { type: 'string' },
              cron: { type: 'string', description: '5-field cron in UTC, or @hourly/@daily/@weekly/@monthly/@yearly' },
              method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
              body: { description: 'Sent as the JSON request body' },
              enabled: { type: 'boolean' },
            },
          }),
          responses: { 200: ok('Updated'), ...errors(400, 404) },
        }),
        delete: op('Edge Functions', 'Delete a schedule', SERVICE, {
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/function-schedules/{id}/runs': {
        get: op('Edge Functions', 'A schedule\u2019s runs, newest first (200 kept)', SERVICE, {
          parameters: [path('id', 'Schedule id')],
          responses: { 200: ok('Runs'), ...errors(404) },
        }),
      },
      '/admin/v1/function-schedules/{id}/run': {
        post: op('Edge Functions', 'Run a schedule now (its next run is unchanged)', SERVICE, {
          parameters: [path('id', 'Schedule id')],
          responses: { 200: ok('status and error'), ...errors(404) },
        }),
      },
      '/admin/v1/function-secrets': {
        get: op('Edge Functions', 'List secret names (values are never returned)', SERVICE, {
          responses: { 200: ok('Names') },
        }),
      },
      '/admin/v1/function-variables': {
        get: op('Edge Functions', 'Plain (non-secret) variables, with their values', SERVICE, {
          responses: { 200: ok('Variables') },
        }),
      },
      '/admin/v1/function-variables/{name}': {
        parameters: [path('name', 'Variable name: A-Z, 0-9 and _')],
        put: op('Edge Functions', 'Set a plain variable (its value is stored and shown in clear)', SERVICE, {
          requestBody: body({
            type: 'object',
            required: ['value'],
            properties: {
              value: { type: 'string', maxLength: 16384 },
              description: { type: 'string', maxLength: 300 },
              functions: {
                type: ['array', 'null'],
                items: { type: 'string' },
                description: 'Only these functions get it; null: every function',
              },
            },
          }),
          responses: { 200: ok('Saved'), ...errors(400, 409) },
        }),
        delete: op('Edge Functions', 'Delete a plain variable', SERVICE, {
          responses: { 204: ok('Deleted'), ...errors(404) },
        }),
      },
      '/admin/v1/function-secrets/{name}': {
        parameters: [path('name', 'Secret name')],
        put: op('Edge Functions', 'Set a secret', SERVICE, {
          requestBody: body({
            type: 'object',
            properties: {
              value: {
                type: 'string',
                maxLength: 16384,
                description: 'Needed for a new secret; a new value keeps the old one as a version',
              },
              description: { type: 'string', maxLength: 300 },
              functions: {
                type: ['array', 'null'],
                items: { type: 'string' },
                description: 'Only these functions see it; null: every function',
              },
            },
          }),
          responses: { 200: ok('Saved'), ...errors(400) },
        }),
        delete: op('Edge Functions', 'Delete a secret', SERVICE, { responses: { 204: ok('Deleted'), ...errors(404) } }),
      },
      '/': {
        get: op('Studio', 'Homepage (when HOMEPAGE_ENABLED)', NONE, { responses: { 200: ok('HTML'), ...errors(404) } }),
      },
      ...Object.fromEntries(
        Object.keys(SITE_PAGES).map((route) => [
          route,
          {
            get: op('Studio', 'Website page (when HOMEPAGE_ENABLED)', NONE, {
              responses: { 200: ok('HTML'), ...errors(404) },
            }),
          },
        ]),
      ),
      '/site/{path}': {
        get: op('Studio', 'Homepage static assets', NONE, {
          parameters: [path('path', 'Asset path')],
          responses: { 200: ok('Asset'), ...errors(404) },
        }),
      },
      '/studio': { get: op('Studio', 'Redirect to /studio/', NONE, { responses: { 302: ok('Redirect') } }) },
      '/studio/': {
        get: op('Studio', 'Studio admin dashboard (when STUDIO_ENABLED)', NONE, { responses: { 200: ok('HTML') } }),
      },
      '/studio/{path}': {
        get: op('Studio', 'Studio static assets', NONE, {
          parameters: [path('path', 'Asset path')],
          responses: { 200: ok('Asset'), ...errors(404) },
        }),
      },

      // ------------------------------------------------------------------ ops
      '/health': { get: op('Operations', 'Health and version', NONE, { responses: { 200: ok('OK') } }) },
      '/health/live': { get: op('Operations', 'Liveness probe', NONE, { responses: { 200: ok('Alive') } }) },
      ...scimPaths('/scim/v2', 'project users'),
      ...scimPaths('/admin/scim/v2', 'Studio members'),
      '/health/ready': {
        get: op('Operations', 'Readiness probe', NONE, { responses: { 200: ok('Ready'), 503: ok('Not ready') } }),
      },
      '/metrics': {
        get: op('Operations', 'Prometheus metrics', SERVICE, { responses: { 200: ok('Prometheus text format') } }),
      },
      '/openapi.json': { get: op('Operations', 'This document', NONE, { responses: { 200: ok('OpenAPI 3.1') } }) },
    },
    components: {
      securitySchemes: {
        apiKey: { type: 'apiKey', in: 'header', name: 'apikey', description: 'anon or service_role key' },
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        scim: {
          type: 'http',
          scheme: 'bearer',
          description: 'A SCIM token from /admin/v1/scim/tokens; each works only at its own base',
        },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error', 'message'],
          properties: { error: { type: 'string' }, message: { type: 'string' }, request_id: { type: 'string' } },
        },
        Credentials: {
          type: 'object',
          required: ['password'],
          description: 'email or phone, plus password',
          properties: {
            email: { type: 'string', format: 'email' },
            phone: { type: 'string', description: 'E.164, e.g. +14155550123' },
            password: { type: 'string', minLength: 8, maxLength: 256 },
            data: { type: 'object', description: 'user_metadata (signup only)' },
          },
        },
        User: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            email: { type: ['string', 'null'] },
            phone: { type: ['string', 'null'] },
            role: { type: 'string' },
            user_metadata: { type: 'object' },
            app_metadata: { type: 'object' },
            email_confirmed_at: { type: ['string', 'null'], format: 'date-time' },
            phone_confirmed_at: { type: ['string', 'null'], format: 'date-time' },
            is_anonymous: { type: 'boolean' },
            banned_until: { type: ['string', 'null'], format: 'date-time' },
            last_sign_in_at: { type: ['string', 'null'], format: 'date-time' },
            identities: { type: 'array', items: { type: 'object' } },
            factors: { type: 'array', items: { type: 'object' } },
            passkeys: { type: 'array', items: { type: 'object' } },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        Session: {
          type: 'object',
          properties: {
            access_token: { type: 'string' },
            token_type: { const: 'bearer' },
            expires_in: { type: 'integer' },
            expires_at: { type: 'integer' },
            refresh_token: { type: 'string' },
            user: ref('User'),
          },
        },
        EmailRequest: {
          type: 'object',
          required: ['email'],
          properties: { email: { type: 'string', format: 'email' }, redirect_to: { type: 'string' } },
        },
        ObjectTransfer: {
          type: 'object',
          required: ['bucketId', 'sourceKey', 'destinationKey'],
          properties: {
            bucketId: { type: 'string' },
            sourceKey: { type: 'string' },
            destinationKey: { type: 'string' },
            destinationBucket: { type: 'string' },
          },
        },
        Rule: {
          type: 'object',
          required: ['id', 'category', 'severity', 'targets', 'pattern'],
          properties: {
            id: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]{1,63}$' },
            category: { type: 'string' },
            severity: { type: 'integer', minimum: 1, maximum: 5 },
            targets: { type: 'array', items: { enum: ['path', 'query', 'body', 'headers', 'ua', 'auth'] } },
            pattern: { type: 'string', maxLength: 600 },
            description: { type: 'string' },
            mitigation: { type: 'string' },
          },
        },
      },
      responses: Object.fromEntries(
        [
          [400, 'Invalid request'],
          [401, 'Missing or invalid credentials'],
          [403, 'Forbidden (RLS, role, or blocked by Sentinel)'],
          [404, 'Not found'],
          [409, 'Conflict'],
          [413, 'Payload too large'],
          [410, 'Gone (an expired upload)'],
          [415, 'Unsupported media type'],
          [416, 'Range not satisfiable'],
          [422, 'Validation failed'],
          [423, 'Locked by retention or a legal hold'],
          [429, 'Rate limited or locked out (see Retry-After)'],
          [501, 'Not available on this server (e.g. ffmpeg missing)'],
          [502, 'An upstream service (e.g. the SMS provider) failed'],
        ].map(([code, description]) => [`E${code}`, { description, ...json(ref('Error')) }]),
      ),
    },
  };
}
