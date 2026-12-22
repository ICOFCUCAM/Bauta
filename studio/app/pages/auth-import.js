// @ts-check
/**
 * Authentication → Import: move a Supabase project's users here, with their passwords, login
 * provider links, MFA and (optionally) live sessions. A dry run first shows what would happen.
 */
import { api } from '../api.js';
import { empty, h, pageHeader, toast, when } from '../dom.js';
import { reportError } from '../main.js';
import { authTabs } from './auth-security.js';

/** @typedef {{ id: string, status: string, error: string | null, options: any, source: any, report: any, started_at: string, finished_at: string | null }} ImportJob */

/** @param {any} r @param {boolean} dry */
function reportView(r, dry) {
  /** @type {[string, unknown][]} */
  const rows = [
    ['Users read', r.users_seen ?? 0],
    [dry ? 'Would be imported' : 'Imported', r.users_imported ?? 0],
    ['Already here (skipped)', r.users_existing ?? 0],
    ['Deleted in Supabase (skipped)', r.users_deleted_skipped ?? 0],
    ['Without a password (OAuth, magic link, phone)', r.users_without_password ?? 0],
    ['Login provider links', r.identities_imported ?? 0],
    ['MFA factors', r.factors_imported ?? 0],
    ['Sessions', r.sessions_imported ?? 0],
  ];
  return h(
    'div',
    { 'data-part': 'import-report' },
    h(
      'dl',
      { class: 'stats' },
      rows.map(([k, v]) => h('div', { class: 'stat' }, h('dt', null, k), h('dd', null, String(v)))),
    ),
    r.conflicts?.length
      ? h(
          'div',
          null,
          h('h3', null, `Not imported: email or phone used by another user here (${r.conflicts.length})`),
          h(
            'ul',
            { class: 'plain' },
            r.conflicts
              .slice(0, 50)
              .map((/** @type {any} */ c) => h('li', null, h('code', null, c.id), ' ', c.email ?? '', ' — ', c.reason)),
          ),
        )
      : null,
    (r.warnings ?? []).map((/** @type {string} */ w) => h('p', { class: 'callout warn' }, w)),
  );
}

/** @param {number} n @param {string} word */
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** @param {ImportJob} j */
function statusText(j) {
  const kind = j.options?.dry_run ? 'Dry run' : 'Import';
  if (j.status === 'running') return `${kind} running: ${j.report?.users_seen ?? 0} users read…`;
  if (j.status === 'failed') return `${kind} failed: ${j.error}`;
  return `${kind} finished ${when(j.finished_at)}`;
}

export async function authImportPage() {
  /** @type {ImportJob[]} */
  const history = await api.get('/admin/v1/auth/imports').catch(() => []);
  const url = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'password',
      placeholder: 'postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres',
      'aria-label': 'Supabase connection string',
      autocomplete: 'off',
      spellcheck: 'false',
    })
  );
  const sessions = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', 'aria-label': 'Copy sessions' }));
  const live = h('div', { 'data-part': 'import-live', 'aria-live': 'polite' });

  /** @param {boolean} dry */
  const start = async (dry) => {
    if (!url.value.trim()) return toast('Paste the Supabase connection string first', 'error');
    try {
      const { id } = await api.post('/admin/v1/auth/imports', {
        type: 'supabase',
        database_url: url.value.trim(),
        sessions: sessions.checked,
        dry_run: dry,
      });
      if (!dry) url.value = '';
      for (;;) {
        /** @type {ImportJob} */
        const j = await api.get(`/admin/v1/auth/imports/${id}`);
        live.replaceChildren(h('p', { class: j.status === 'failed' ? 'callout error' : 'muted' }, statusText(j)));
        if (j.status === 'done') live.append(reportView(j.report, dry));
        if (j.status !== 'running') {
          if (j.status === 'done') toast(dry ? 'Dry run finished: nothing was written' : 'Users imported');
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    { class: 'page' },
    pageHeader('Authentication', null, 'Move users from a Supabase project, with their passwords, logins and MFA'),
    authTabs('import'),
    h(
      'section',
      { class: 'card', 'data-card': 'supabase-import' },
      h('h2', null, 'Import from Supabase'),
      h(
        'ol',
        null,
        h(
          'li',
          null,
          'In Supabase, open your project → ',
          h('b', null, 'Connect'),
          ' and copy the ',
          h('b', null, 'Session pooler'),
          ' connection string, with your database password in it.',
        ),
        h('li', null, 'Run a dry run: it reads everything and writes nothing, and lists conflicts.'),
        h(
          'li',
          null,
          'Import. Users keep their ids, so rows that reference them still match. Passwords keep working, and are rehashed the first time each user signs in here.',
        ),
      ),
      h(
        'div',
        { class: 'stack' },
        h('label', { class: 'stack field-full' }, h('span', null, 'Connection string'), url),
        h(
          'label',
          { class: 'check' },
          sessions,
          ' Copy signed-in sessions too, so apps that switch to this API keep their users signed in',
        ),
      ),
      h(
        'p',
        { class: 'muted' },
        'Only the auth schema is read; nothing in Supabase changes. The connection string is used for this run and never stored (only its host and user are). Running it again skips users already here.',
      ),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'secondary', onclick: () => start(true) }, 'Dry run'),
        h('button', { onclick: () => start(false) }, 'Import users'),
      ),
      live,
    ),
    h(
      'section',
      { class: 'card', 'data-card': 'import-history' },
      h('h2', null, 'Earlier runs'),
      history.length
        ? h(
            'table',
            { class: 'table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Started', 'From', 'Kind', 'Result'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              history.map((j) =>
                h(
                  'tr',
                  null,
                  h('td', null, when(j.started_at)),
                  h('td', null, h('code', null, `${j.source?.user ?? ''}@${j.source?.host ?? ''}`)),
                  h('td', null, j.options?.dry_run ? 'Dry run' : 'Import'),
                  h(
                    'td',
                    null,
                    j.status === 'done'
                      ? [
                          count(j.report?.users_imported ?? 0, 'user'),
                          j.report?.conflicts?.length && count(j.report.conflicts.length, 'conflict'),
                        ]
                          .filter(Boolean)
                          .join(', ')
                      : statusText(j),
                  ),
                ),
              ),
            ),
          )
        : empty('No imports yet.'),
    ),
  );
}
