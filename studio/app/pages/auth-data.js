// @ts-check
/**
 * Data-subject requests: Authentication → user → Export data / Erase user, and Authentication →
 * Data requests, where the columns of the project's tables that hold a user id are mapped to what
 * erasure does to their rows. Columns with a foreign key to auth.users are found without a mapping.
 */
import { api } from '../api.js';
import { bytes, dialog, empty, h, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { authTabs } from './auth-security.js';
import { download } from './security-ops.js';

const ACTIONS = ['delete', 'set_null', 'anonymise', 'keep'];

/** @param {string} effect @param {string | null} by */
const effectText = (effect, by) =>
  ({
    delete: 'Rows deleted',
    set_null: 'Column set to null',
    set_default: 'Column set to its default',
    anonymise: 'Text anonymised, column set to null',
    keep: 'Kept',
  })[effect] + (by === 'foreign_key' ? ' (by the foreign key)' : '');

/** Export a user's data: JSON, or a tar archive that also holds their files. @param {string} id */
export async function exportUser(id) {
  const withFiles = await dialog('Export data', (close) =>
    h(
      'div',
      null,
      h(
        'p',
        null,
        'Everything BautaBase holds about this user: their account (without the password hash), login providers, MFA factors, sessions, audit trail entries, the files they own, and their rows in tables found by foreign key or mapped under Data requests.',
      ),
      h('p', { class: 'muted' }, 'The export is recorded in the audit log.'),
      h(
        'footer',
        null,
        h('button', { class: 'secondary', onclick: () => close(false) }, 'JSON'),
        api.can('storage:read') ? h('button', { onclick: () => close(true) }, 'Archive with files (.tar)') : null,
      ),
    ),
  );
  if (withFiles === undefined) return;
  await download(
    `/admin/v1/auth/users/${encodeURIComponent(id)}/export`,
    withFiles ? { files: 'true' } : {},
    `user-${id}.${withFiles ? 'tar' : 'json'}`,
  );
}

/** @param {any} plan */
function planView(plan) {
  return h(
    'div',
    { 'data-part': 'erase-plan' },
    h('h3', null, 'Tables'),
    plan.tables.length
      ? h(
          'table',
          { class: 'table' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Column', 'What happens', 'Rows'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            plan.tables.map((/** @type {any} */ t) =>
              h(
                'tr',
                null,
                h('td', null, h('code', null, `${t.schema}.${t.table}.${t.column}`)),
                h(
                  'td',
                  null,
                  effectText(t.effect, t.by),
                  t.anonymise_columns.length
                    ? h('span', { class: 'muted' }, ` (${t.anonymise_columns.join(', ')})`)
                    : '',
                ),
                h('td', null, String(t.rows)),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No table columns hold user ids.'),
    h('h3', null, 'Account and files'),
    h(
      'ul',
      { class: 'plain' },
      h('li', null, `Sessions ended: ${plan.auth.sessions}`),
      h(
        'li',
        null,
        `Deleted with the user: ${plan.auth.identities} login providers, ${plan.auth.factors} MFA factors, ${plan.auth.passkeys} passkeys`,
      ),
      h('li', null, `Impersonation records deleted: ${plan.auth.impersonations}`),
      h('li', null, `Auth audit trail entries kept without the user's details: ${plan.auth.audit_entries_redacted}`),
      h(
        'li',
        null,
        `Files deleted: ${plan.storage.objects}, with ${plan.storage.versions} older versions (${bytes(plan.storage.bytes)})`,
      ),
      plan.storage.buckets_owned
        ? h('li', null, `Buckets no longer owned by them: ${plan.storage.buckets_owned}`)
        : null,
      h(
        'li',
        { class: 'muted' },
        `Admin audit log entries naming the user (append-only, not changed): ${plan.auth.admin_audit_entries_kept}`,
      ),
    ),
    plan.blockers.length
      ? h(
          'div',
          { class: 'callout bad', role: 'alert' },
          h('b', null, 'Erasure can’t run yet:'),
          h(
            'ul',
            null,
            plan.blockers.map((/** @type {string} */ b) => h('li', null, b)),
          ),
          h('a', { href: '#/auth/~data' }, 'Map columns under Data requests'),
        )
      : null,
    h(
      'p',
      { class: 'callout warn' },
      'Backups and point-in-time recovery archives taken before now still hold this user’s data until they expire. Restoring one brings it back.',
    ),
  );
}

/** Dry run, show exactly what will change, then erase with the user's email typed. @param {string} id */
export async function eraseUser(id) {
  /** @type {any} */
  let plan;
  try {
    plan = await api.post(`/admin/v1/auth/users/${encodeURIComponent(id)}/erase`, { dry_run: true });
  } catch (e) {
    return reportError(e);
  }
  const input = /** @type {HTMLInputElement} */ (
    h('input', { autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Confirmation' })
  );
  const go = /** @type {HTMLButtonElement} */ (h('button', { class: 'danger', disabled: true }, 'Erase user'));
  input.addEventListener('input', () => {
    go.disabled = plan.blockers.length > 0 || input.value.trim() !== plan.confirm_with;
  });
  const ok = await dialog('Erase user', (close) => {
    go.onclick = () => close(true);
    return h(
      'div',
      null,
      h('p', null, 'This dry run changed nothing. Erasing runs these changes in one transaction and can’t be undone.'),
      planView(plan),
      h(
        'label',
        { class: 'stack' },
        h('span', null, 'Type ', h('code', null, plan.confirm_with), ' to confirm'),
        input,
      ),
      h('footer', null, h('button', { class: 'secondary', onclick: () => close(false) }, 'Cancel'), go),
    );
  });
  if (!ok) return;
  try {
    const r = await api.post(`/admin/v1/auth/users/${encodeURIComponent(id)}/erase`, {
      fingerprint: plan.fingerprint,
      confirm: input.value.trim(),
    });
    toast(
      r.file_errors
        ? `User erased (erasure ${r.erasure_id}); ${r.file_errors} stored files couldn’t be deleted, see the server log`
        : `User erased (erasure ${r.erasure_id})`,
      r.file_errors ? 'error' : 'ok',
    );
    location.hash = '#/auth';
  } catch (e) {
    reportError(e);
  }
}

/** Authentication → Data requests: the column mapping and past erasures. */
export async function dataRequestsPage() {
  const [{ columns, self_export }, erasures] = await Promise.all([
    api.get('/admin/v1/auth/data-subject/columns'),
    api.get('/admin/v1/auth/erasures').catch(() => []),
  ]);
  const canEdit = api.can('data:write');
  /** @type {{ t: any, action: HTMLSelectElement, anon: HTMLInputElement[] }[]} */
  const rows = [];

  const save = async (/** @type {any[]} */ extra = []) => {
    const list = rows
      .filter((r) => r.action.value !== 'default')
      .map((r) => ({
        table_schema: r.t.schema,
        table_name: r.t.table,
        column_name: r.t.column,
        action: r.action.value,
        anonymise_columns: r.anon.filter((c) => c.checked).map((c) => c.value),
      }));
    try {
      await api.put('/admin/v1/auth/data-subject/columns', { columns: [...list, ...extra] });
      toast('Mapping saved');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const add = async () => {
    const schema = /** @type {HTMLInputElement} */ (h('input', { value: 'public', 'aria-label': 'Schema' }));
    const table = /** @type {HTMLInputElement} */ (h('input', { 'aria-label': 'Table' }));
    const column = /** @type {HTMLInputElement} */ (h('input', { 'aria-label': 'Column' }));
    const action = /** @type {HTMLSelectElement} */ (
      h(
        'select',
        { 'aria-label': 'Action' },
        ACTIONS.filter((a) => a !== 'anonymise').map((a) => h('option', { value: a }, a)),
      )
    );
    const ok = await dialog('Map a column', (close) =>
      h(
        'div',
        { class: 'form' },
        h(
          'p',
          { class: 'muted' },
          'A uuid or text column that holds a user id. To anonymise, save it first, then pick its text columns.',
        ),
        h('label', null, 'Schema', schema),
        h('label', null, 'Table', table),
        h('label', null, 'Column', column),
        h('label', null, 'On erasure', action),
        h(
          'footer',
          null,
          h('button', { class: 'secondary', onclick: () => close(false) }, 'Cancel'),
          h('button', { onclick: () => close(true) }, 'Add'),
        ),
      ),
    );
    if (ok)
      await save([
        {
          table_schema: schema.value.trim(),
          table_name: table.value.trim(),
          column_name: column.value.trim(),
          action: action.value,
        },
      ]);
  };

  const table = columns.length
    ? h(
        'table',
        { class: 'table', 'data-part': 'subject-columns' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            ['Column', 'Found by', 'On erasure', 'Anonymise', 'Status'].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          columns.map((/** @type {any} */ t) => {
            const fk = t.source !== 'mapping';
            const action = /** @type {HTMLSelectElement} */ (
              h(
                'select',
                { 'aria-label': `On erasure: ${t.table}.${t.column}`, disabled: !canEdit },
                fk
                  ? h(
                      'option',
                      { value: 'default', selected: !t.mapping },
                      `Foreign key (${String(t.on_delete).replace('_', ' ')})`,
                    )
                  : null,
                ACTIONS.map((a) => h('option', { value: a, selected: t.mapping?.action === a }, a.replace('_', ' '))),
              )
            );
            const anon = t.text_columns.map(
              (/** @type {string} */ c) =>
                /** @type {HTMLInputElement} */ (
                  h('input', {
                    type: 'checkbox',
                    value: c,
                    checked: t.mapping?.anonymise_columns?.includes(c),
                    disabled: !canEdit,
                    'aria-label': `Anonymise ${c}`,
                  })
                ),
            );
            rows.push({ t, action, anon });
            return h(
              'tr',
              null,
              h(
                'td',
                null,
                h('code', null, `${t.schema}.${t.table}.${t.column}`),
                h('span', { class: 'muted' }, ` ${t.type}`),
              ),
              h('td', null, t.source === 'both' ? 'Foreign key, mapped' : fk ? 'Foreign key' : 'Mapping'),
              h('td', null, action),
              h(
                'td',
                null,
                anon.length
                  ? anon.map((/** @type {HTMLInputElement} */ c) => h('label', { class: 'check' }, c, ` ${c.value}`))
                  : h('span', { class: 'muted' }, '—'),
              ),
              h(
                'td',
                null,
                t.problem
                  ? h('span', { class: 'badge bad' }, t.problem)
                  : h('span', { class: 'muted' }, effectText(t.effect, t.by)),
              ),
            );
          }),
        ),
      )
    : empty('No columns hold user ids yet: none have a foreign key to auth.users, and none are mapped.');

  return h(
    'div',
    { class: 'page' },
    pageHeader('Authentication', null, 'Export and erase what the project holds about one user'),
    authTabs('data'),
    h(
      'section',
      { class: 'card', 'data-card': 'subject-columns' },
      h('h2', null, 'Columns that hold a user id'),
      h(
        'p',
        { class: 'muted' },
        'Exports include every row these columns match. Erasure does what each says, after a dry run, in one transaction with deleting the user. Map columns without a foreign key (for example a text column with the user id) so they are covered too.',
      ),
      table,
      canEdit
        ? h(
            'div',
            { class: 'actions' },
            h('button', { class: 'secondary', onclick: add }, 'Map a column'),
            columns.length ? h('button', { onclick: () => save() }, 'Save mapping') : null,
          )
        : null,
    ),
    h(
      'section',
      { class: 'card', 'data-card': 'subject-coverage' },
      h('h2', null, 'What is and isn’t covered'),
      h(
        'ul',
        null,
        h(
          'li',
          null,
          'Covered: the auth user, login providers, MFA factors, passkeys, sessions, the auth audit trail, files the user owns (with older versions), and the columns above.',
        ),
        h(
          'li',
          null,
          'Not covered: backups and point-in-time recovery archives (kept until they expire), request logs and security events (kept for their retention period), and the append-only admin audit log.',
        ),
        h(
          'li',
          null,
          `Self-service export (GET /auth/v1/user/export) is ${self_export ? 'on' : 'off'}; set AUTH_SELF_EXPORT to change it.`,
        ),
      ),
    ),
    h(
      'section',
      { class: 'card', 'data-card': 'erasures' },
      h('h2', null, 'Erasures'),
      erasures.length
        ? h(
            'table',
            { class: 'table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['When', 'Erasure id', 'By', 'Files not deleted'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              erasures.map((/** @type {any} */ e) =>
                h(
                  'tr',
                  null,
                  h('td', null, when(e.started_at)),
                  h('td', null, h('code', null, e.id)),
                  h('td', null, e.created_by ?? ''),
                  h('td', null, String(e.file_errors)),
                ),
              ),
            ),
          )
        : empty('No users erased yet.'),
    ),
  );
}
