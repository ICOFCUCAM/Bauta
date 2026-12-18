// @ts-check
/**
 * Policies for Storage (storage.objects, grouped by bucket) and Realtime (realtime.messages, the
 * table private channels are authorized against), each with templates for its own needs. Saving
 * goes through the Database page's review step, so every change shows its SQL first.
 */
import { api } from '../api.js';
import { empty, formDialog, h, icon, pageHeader, qi } from '../dom.js';
import { badge, change, code, grid, lit, sqlName } from './database.js';
import { policyForm } from './database-more.js';
import { storageTabs } from './storage-admin.js';
import { realtimeTabs } from './realtime-inspector.js';

/**
 * @typedef {{ id: string; label: string; command: string; roles: string; using?: string; check?: string }} Template
 */

/** {b} is the bucket id as a SQL literal. @type {Template[]} */
export const STORAGE_POLICY_TEMPLATES = [
  {
    id: 'public-read',
    label: 'Anyone can download files',
    command: 'SELECT',
    roles: 'anon, authenticated',
    using: 'bucket_id = {b}',
  },
  {
    id: 'signed-in-read',
    label: 'Signed-in users can download files',
    command: 'SELECT',
    roles: 'authenticated',
    using: 'bucket_id = {b}',
  },
  {
    id: 'signed-in-upload',
    label: 'Signed-in users can upload files',
    command: 'INSERT',
    roles: 'authenticated',
    check: 'bucket_id = {b}',
  },
  {
    id: 'own-folder',
    label: 'Users manage files in a folder named after their user id',
    command: 'ALL',
    roles: 'authenticated',
    using: 'bucket_id = {b} AND (storage.foldername(name))[1] = (select auth.uid())::text',
    check: 'bucket_id = {b} AND (storage.foldername(name))[1] = (select auth.uid())::text',
  },
  {
    id: 'own-update',
    label: 'Users replace files they uploaded',
    command: 'UPDATE',
    roles: 'authenticated',
    using: 'bucket_id = {b} AND owner = (select auth.uid())',
    check: 'bucket_id = {b} AND owner = (select auth.uid())',
  },
  {
    id: 'own-delete',
    label: 'Users delete files they uploaded',
    command: 'DELETE',
    roles: 'authenticated',
    using: 'bucket_id = {b} AND owner = (select auth.uid())',
  },
  {
    id: 'images-only',
    label: 'Signed-in users upload images only',
    command: 'INSERT',
    roles: 'authenticated',
    check: "bucket_id = {b} AND lower(storage.extension(name)) IN ('jpg', 'jpeg', 'png', 'webp', 'gif', 'avif')",
  },
  { id: 'blank', label: 'Blank policy', command: 'SELECT', roles: 'authenticated', using: 'bucket_id = {b}' },
];

/** {topic} is "realtime.topic() LIKE <pattern>" when a topic pattern is given, otherwise true. @type {Template[]} */
export const REALTIME_POLICY_TEMPLATES = [
  {
    id: 'receive-broadcast',
    label: 'Signed-in users receive broadcasts',
    command: 'SELECT',
    roles: 'authenticated',
    using: "realtime.messages.extension = 'broadcast' AND {topic}",
  },
  {
    id: 'send-broadcast',
    label: 'Signed-in users send broadcasts',
    command: 'INSERT',
    roles: 'authenticated',
    check: "realtime.messages.extension = 'broadcast' AND {topic}",
  },
  {
    id: 'presence-listen',
    label: 'Signed-in users see who is present',
    command: 'SELECT',
    roles: 'authenticated',
    using: "realtime.messages.extension = 'presence' AND {topic}",
  },
  {
    id: 'presence-track',
    label: 'Signed-in users share their presence',
    command: 'INSERT',
    roles: 'authenticated',
    check: "realtime.messages.extension = 'presence' AND {topic}",
  },
  {
    id: 'own-topic',
    label: 'Users join only their own topic (user:<their id>)',
    command: 'SELECT',
    roles: 'authenticated',
    using: "realtime.topic() = 'user:' || (select auth.uid())::text",
  },
  {
    id: 'room-members',
    label: 'Members of a room join room:<room id> (uses a membership table)',
    command: 'SELECT',
    roles: 'authenticated',
    using:
      "EXISTS (SELECT 1 FROM public.room_members m WHERE m.user_id = (select auth.uid()) AND realtime.topic() = 'room:' || m.room_id::text)",
  },
  { id: 'blank', label: 'Blank policy', command: 'SELECT', roles: 'authenticated', using: '{topic}' },
];

/** A policy name such as avatars_own_folder, within Postgres' 63-byte limit. @param {string} scope @param {string} id */
const policyName = (scope, id) =>
  [scope, id]
    .map((x) =>
      x
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, ''),
    )
    .filter(Boolean)
    .join('_')
    .slice(0, 63);

/** The bucket a storage policy is about, from its bucket_id = '…' condition. @param {any} p */
export function bucketOf(p) {
  const m = /bucket_id\s*=\s*'((?:[^']|'')*)'/.exec(`${p.using ?? ''} ${p.with_check ?? ''}`);
  return m ? m[1].replaceAll("''", "'") : null;
}

/** The policy grid shared by both pages. @param {string} table "schema.table" @param {any[]} list */
function policyGrid(table, list) {
  const [s, t] = table.split('.');
  return grid(
    ['Policy', 'For', 'Roles', 'USING', 'WITH CHECK', ''],
    list.map((p) => [
      h('span', null, p.name, p.permissive ? null : [' ', badge('restrictive')]),
      p.command,
      p.roles.join(', '),
      p.using ? code(p.using) : '—',
      p.with_check ? code(p.with_check) : '—',
      h(
        'div',
        { class: 'row-actions' },
        h('button', { class: 'ghost small', onclick: () => policyForm(table, p) }, 'Edit'),
        h(
          'button',
          {
            class: 'ghost small',
            'aria-label': `Drop ${p.name}`,
            onclick: () => change(`Drop ${p.name}`, `DROP POLICY ${qi(p.name)} ON ${sqlName(s, t)};`),
          },
          icon('trash'),
        ),
      ),
    ]),
  );
}

/** @param {string} table @param {Template} tpl @param {string} name @param {(x: string) => string} fill */
const fromTemplate = (table, tpl, name, fill) =>
  policyForm(table, {
    name,
    command: tpl.command,
    roles: tpl.roles.split(',').map((r) => r.trim()),
    using: fill(tpl.using ?? ''),
    with_check: fill(tpl.check ?? ''),
    permissive: true,
    isNew: true,
  });

// ---------------------------------------------------------------------------- storage

/** @param {string[]} buckets @param {string | null} bucket */
async function newStoragePolicy(buckets, bucket) {
  const v = await formDialog(
    bucket ? `New policy for ${bucket}` : 'New storage policy',
    [
      ...(bucket ? [] : [{ name: 'bucket', label: 'Bucket', type: 'select', options: buckets }]),
      {
        name: 'template',
        label: 'Start from',
        type: 'select',
        options: STORAGE_POLICY_TEMPLATES.map((t) => t.label),
      },
    ],
    'Next',
  );
  if (!v) return;
  const b = bucket ?? String(v.bucket);
  const tpl = STORAGE_POLICY_TEMPLATES.find((t) => t.label === v.template) ?? STORAGE_POLICY_TEMPLATES[0];
  await fromTemplate('storage.objects', tpl, tpl.id === 'blank' ? '' : policyName(b, tpl.id), (x) =>
    x.replaceAll('{b}', lit(b)),
  );
}

export async function storagePoliciesPage() {
  const [r, buckets] = await Promise.all([
    api.get('/admin/v1/database/policies', { schema: 'storage' }),
    api.get('/storage/v1/bucket'),
  ]);
  const ids = /** @type {string[]} */ (buckets.map((/** @type {any} */ b) => b.id));
  const objects = r.policies.filter((/** @type {any} */ p) => p.table === 'objects');
  const others = r.policies.filter((/** @type {any} */ p) => p.table !== 'objects');
  /** @type {Map<string | null, any[]>} */
  const byBucket = new Map();
  for (const p of objects) {
    const b = bucketOf(p);
    byBucket.set(b, [...(byBucket.get(b) ?? []), p]);
  }
  const names = [...new Set([...ids, ...[...byBucket.keys()].filter((k) => k !== null)])].sort();
  const card = (/** @type {string | null} */ b) => {
    const list = byBucket.get(b) ?? [];
    const meta = buckets.find((/** @type {any} */ x) => x.id === b);
    return h(
      'section',
      { class: 'card policy-table', 'data-bucket': b ?? '*' },
      h(
        'header',
        { class: 'toolbar' },
        h('h3', null, b ?? 'Every bucket'),
        b === null
          ? h('span', { class: 'muted' }, 'Policies without a bucket_id condition')
          : meta
            ? meta.public
              ? badge('public', 'warn')
              : badge('private')
            : badge('no such bucket', 'bad'),
        h('span', { class: 'spacer' }),
        h(
          'button',
          { class: 'secondary small', onclick: () => newStoragePolicy(ids, b) },
          icon('plus'),
          b === null ? ' Policy' : ` Policy for ${b}`,
        ),
      ),
      meta?.public
        ? h(
            'p',
            { class: 'muted' },
            'Public bucket: anyone can download its files by URL without a policy. Uploads, changes and listing still need one.',
          )
        : null,
      list.length
        ? policyGrid('storage.objects', list)
        : h(
            'p',
            { class: 'muted' },
            b === null
              ? 'None.'
              : 'No policies: only the service role can upload, list or download (except public downloads).',
          ),
    );
  };
  return h(
    'div',
    null,
    pageHeader(
      'Storage',
      h('button', { onclick: () => newStoragePolicy(ids, null) }, icon('plus'), 'New policy'),
      'Who can upload, download, change and delete files: row level security on storage.objects',
    ),
    storageTabs('policies'),
    names.length || byBucket.has(null) ? null : empty('No buckets yet.'),
    names.map(card),
    byBucket.has(null) ? card(null) : null,
    others.length
      ? h(
          'section',
          { class: 'card' },
          h('h3', null, 'Other storage tables'),
          [...new Set(others.map((/** @type {any} */ p) => String(p.table)))].map((t) =>
            h(
              'div',
              { class: 'stack' },
              h('h4', null, `storage.${t}`),
              policyGrid(
                `storage.${t}`,
                others.filter((/** @type {any} */ p) => p.table === t),
              ),
            ),
          ),
        )
      : null,
  );
}

// ---------------------------------------------------------------------------- realtime

async function newRealtimePolicy() {
  const v = await formDialog(
    'New Realtime policy',
    [
      {
        name: 'template',
        label: 'Start from',
        type: 'select',
        options: REALTIME_POLICY_TEMPLATES.map((t) => t.label),
      },
      {
        name: 'topic',
        label: 'Only topics matching',
        placeholder: 'room:%',
        hint: 'A LIKE pattern (% matches anything). Empty: every topic.',
      },
    ],
    'Next',
  );
  if (!v) return;
  const tpl = REALTIME_POLICY_TEMPLATES.find((t) => t.label === v.template) ?? REALTIME_POLICY_TEMPLATES[0];
  const topic = String(v.topic ?? '').trim();
  const cond = topic ? `realtime.topic() LIKE ${lit(topic)}` : 'true';
  await fromTemplate('realtime.messages', tpl, tpl.id === 'blank' ? '' : policyName(topic, tpl.id), (x) =>
    x.replaceAll(' AND {topic}', topic ? ` AND ${cond}` : '').replaceAll('{topic}', cond),
  );
}

export async function realtimePoliciesPage() {
  const r = await api.get('/admin/v1/database/policies', { schema: 'realtime' });
  const list = r.policies.filter((/** @type {any} */ p) => p.table === 'messages');
  const table = r.tables.find((/** @type {any} */ t) => t.name === 'messages');
  const kinds = { SELECT: 'join and receive', INSERT: 'send', ALL: 'join, receive and send' };
  return h(
    'div',
    null,
    pageHeader(
      'Realtime',
      h('button', { onclick: newRealtimePolicy }, icon('plus'), 'New policy'),
      'Who can join private channels and send to them: row level security on realtime.messages',
    ),
    realtimeTabs('policies'),
    h(
      'div',
      { class: 'callout' },
      h(
        'p',
        null,
        'A client joining a private channel needs a SELECT policy that passes for the channel’s topic; sending a broadcast or tracking presence needs an INSERT policy. In a policy, ',
        code('realtime.topic()'),
        ' is the channel topic and ',
        code('realtime.messages.extension'),
        ' is broadcast or presence. Public channels skip these checks.',
      ),
    ),
    table && !table.rls
      ? h('p', { class: 'callout bad' }, 'Row level security is off on realtime.messages: private channels are open.')
      : null,
    h(
      'section',
      { class: 'card policy-table', 'data-table': 'realtime.messages' },
      h('h3', null, 'realtime.messages'),
      list.length
        ? [
            h(
              'p',
              { class: 'muted' },
              list
                .map(
                  (/** @type {any} */ p) =>
                    `${p.name}: ${kinds[/** @type {keyof typeof kinds} */ (p.command)] ?? p.command.toLowerCase()}`,
                )
                .join(' · '),
            ),
            policyGrid('realtime.messages', list),
          ]
        : h('p', { class: 'muted' }, 'No policies: nobody but the service role can join a private channel.'),
    ),
  );
}
