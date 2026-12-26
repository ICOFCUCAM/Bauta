// @ts-check
/**
 * Settings → General (gap batch 9): the project's identity, restarting its servers, and the
 * settings as a file (config as code): export it, compare a file with the settings in effect,
 * then apply only what differs.
 */
import { api } from '../api.js';
import { confirmDialog, copyText, dialog, formDialog, h, replace, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { download } from './database.js';
import { pgVersionCard } from './pg-upgrade.js';
import { commandBlock, projectList, removeProjectCommand } from './projects.js';

/**
 * @typedef {{ name: string | null; installation_id: string; version: string; env: string; servers: number;
 *   node_id: string; started_at: string; restart_available: boolean; paused?: boolean }} Project
 * @typedef {{ key: string; label: string; section: string; current: any; proposed: any; restart: boolean }} Change
 * @typedef {{ changes: Change[]; unchanged: number; problems: { key: string; message: string }[];
 *   conflicts: string[]; editable: boolean }} Diff
 */

const show = (/** @type {any} */ v) =>
  v === null || v === undefined || v === ''
    ? h('span', { class: 'muted' }, 'not set')
    : h('code', null, Array.isArray(v) ? v.join(', ') : String(v));

/** The cards under the General settings form. */
export async function generalCards() {
  /** @type {Project} */
  const p = await api.get('/admin/v1/project');
  const list = await projectList();
  return [identityCard(p), domainCard(), restartCard(p), configFileCard(), pauseCard(p), deleteCard(list)];
}

/** @param {Project} p */
function identityCard(p) {
  const row = (/** @type {string} */ label, /** @type {any} */ value) =>
    h('tr', null, h('th', { scope: 'row' }, label), h('td', null, value));
  return h(
    'section',
    { class: 'card stack', 'data-card': 'project' },
    h('h2', null, 'Project'),
    h(
      'div',
      { class: 'grid-wrap' },
      h(
        'table',
        { class: 'grid' },
        h(
          'tbody',
          null,
          row('Name', p.name ?? h('span', { class: 'muted' }, `${location.host} (set Project name above)`)),
          row(
            'Installation id',
            h(
              'span',
              null,
              h('code', { 'data-installation-id': '' }, p.installation_id),
              ' ',
              h(
                'button',
                { class: 'ghost', onclick: () => void copyText(p.installation_id, 'Installation id copied') },
                'Copy',
              ),
            ),
          ),
          row('Version', `v${p.version} (${p.env})`),
          row('Servers running', String(p.servers)),
          row('This server started', when(p.started_at)),
        ),
      ),
    ),
    h('p', { class: 'muted' }, 'The installation id identifies this installation in licences and support requests.'),
  );
}

/**
 * Custom domain (item 456): point a domain at this server, check it reaches this installation
 * over HTTPS, then make it the address apps are given (CONNECT_API_URL).
 */
function domainCard() {
  const input = /** @type {HTMLInputElement} */ (
    h('input', { type: 'text', placeholder: 'api.example.com', 'aria-label': 'Custom domain', autocomplete: 'off' })
  );
  const result = h('div', { 'data-part': 'domain-result' });
  const yes = (/** @type {boolean} */ ok, /** @type {string} */ text) =>
    h('li', null, h('span', { class: ['badge', ok ? 'good' : 'bad'] }, ok ? 'yes' : 'no'), ' ', text);
  const check = async () => {
    try {
      const r = await api.post('/admin/v1/project/domain/check', { domain: input.value });
      const records = [...r.dns.cname.map((/** @type {string} */ c) => `CNAME ${c}`), ...r.dns.a, ...r.dns.aaaa];
      replace(
        result,
        h(
          'ul',
          { class: 'checks' },
          yes(
            r.resolves,
            r.resolves ? `DNS: ${records.join(', ')}` : `DNS: ${r.domain} has no A, AAAA or CNAME record yet`,
          ),
          yes(
            r.https.ok,
            r.https.ok
              ? `HTTPS answers at https://${r.domain}`
              : `HTTPS at https://${r.domain}: ${r.https.error ?? `status ${r.https.status}`}`,
          ),
          yes(r.active, r.active ? 'It reaches this installation' : 'It does not reach this installation yet'),
        ),
        r.in_use
          ? h('p', { class: 'callout good' }, `Apps are given https://${r.domain}.`)
          : r.active
            ? h(
                'button',
                {
                  onclick: async () => {
                    try {
                      await api.patch('/admin/v1/settings', { values: { CONNECT_API_URL: `https://${r.domain}` } });
                      toast(`Apps are now given https://${r.domain}`);
                      refresh();
                    } catch (e) {
                      reportError(e);
                    }
                  },
                },
                `Use https://${r.domain} for apps`,
              )
            : null,
      );
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    { class: 'card' },
    h('h2', null, 'Custom domain'),
    h(
      'ol',
      { class: 'steps' },
      h(
        'li',
        null,
        'Add a DNS record for the domain: an A (and AAAA) record with this server’s public address, or a CNAME to its current name.',
      ),
      h(
        'li',
        null,
        'Serve it over HTTPS. With ',
        h('code', null, 'bauta deploy init'),
        ', set ',
        h('code', null, 'BAUTA_DOMAIN'),
        ' in the deployment’s .env and run ',
        h('code', null, 'docker compose up -d caddy'),
        ': Caddy gets the certificate by itself. Behind another proxy or load balancer, add the domain and its certificate there.',
      ),
      h(
        'li',
        null,
        'Check it below, then use it: Connect, the snippets and the client setup then give apps this address.',
      ),
      h(
        'li',
        null,
        'If users sign in with OAuth, SSO or magic links, update each provider’s callback URL and Authentication → Settings → Site URL.',
      ),
    ),
    h(
      'form',
      {
        class: 'inline',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          void check();
        },
      },
      input,
      h('button', { type: 'submit', class: 'secondary' }, 'Check domain'),
    ),
    result,
  );
}

/**
 * Pausing (maintenance mode): app traffic stops, nothing is deleted.
 * @param {Project} p
 */
function pauseCard(p) {
  const setPaused = async (/** @type {boolean} */ on) => {
    const ok = await confirmDialog(
      on
        ? 'Apps get 503 from the Data API, Auth, Storage, Realtime, Edge Functions and GraphQL until you resume. Studio, the service key, secret keys and admin tokens keep working. Nothing is deleted.'
        : 'Apps can use the project again.',
      on ? 'Pause project' : 'Resume project',
    );
    if (!ok) return;
    try {
      await api.patch('/admin/v1/settings', { values: { MAINTENANCE_MODE: on } });
      toast(on ? 'Project paused' : 'Project resumed');
      document.dispatchEvent(new Event('bauta:settings-saved'));
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    { class: 'card stack', 'data-card': 'pause' },
    h('h2', null, 'Pause project'),
    p.paused
      ? h('p', { class: 'callout warn' }, 'The project is paused: apps get 503 (project_paused).')
      : h('p', null, 'Pausing stops app traffic without stopping the servers or deleting anything.'),
    h(
      'div',
      { class: 'toolbar' },
      p.paused
        ? h('button', { onclick: () => void setPaused(false) }, 'Resume project')
        : h('button', { class: 'danger', onclick: () => void setPaused(true) }, 'Pause project'),
    ),
  );
}

/** @param {Project} p */
function restartCard(p) {
  const restart = async (/** @type {'all' | 'this'} */ scope) => {
    const ok = await confirmDialog(
      scope === 'all'
        ? `Every server (${p.servers}) finishes the requests it is answering, then restarts, one after another. Realtime clients reconnect on their own.`
        : 'This server finishes the requests it is answering, then restarts. Realtime clients reconnect on their own.',
      'Restart',
    );
    if (!ok) return;
    try {
      const r = await api.post('/admin/v1/restart', { scope, confirm: 'restart' });
      toast(`Restarting ${r.restarting} server${r.restarting === 1 ? '' : 's'}. Studio reconnects when it is back.`);
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    { class: 'card stack', 'data-card': 'restart' },
    h('h2', null, 'Restart'),
    h(
      'p',
      null,
      'Settings marked "restart" take effect when the servers start again. A restart drains requests first, like a deploy.',
    ),
    p.restart_available
      ? h(
          'div',
          { class: 'toolbar' },
          h(
            'button',
            { class: 'danger', onclick: () => void restart('all') },
            p.servers > 1 ? 'Restart all servers' : 'Restart server',
          ),
          p.servers > 1
            ? h('button', { class: 'secondary', onclick: () => void restart('this') }, 'Restart this server')
            : null,
        )
      : h(
          'p',
          { class: 'callout warn' },
          'Restarting from Studio is off. Set SERVER_RESTART_ENABLED=true where a supervisor starts the server again after it exits: the Docker Compose file does (restart: unless-stopped), as do systemd (Restart=on-failure) and Kubernetes.',
        ),
  );
}

function configFileCard() {
  const exportFile = async (/** @type {boolean} */ defaults) => {
    try {
      const file = await api.get(`/admin/v1/settings/export${defaults ? '?defaults=true' : ''}`);
      download('bauta-settings.json', `${JSON.stringify(file, null, 2)}\n`, 'application/json');
    } catch (e) {
      reportError(e);
    }
  };
  const input = /** @type {HTMLInputElement} */ (
    h('input', { type: 'file', accept: 'application/json,.json', 'aria-label': 'Settings file', hidden: true })
  );
  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    /** @type {any} */
    let file;
    try {
      file = JSON.parse(await f.text());
    } catch {
      toast('That file is not JSON', 'error');
      return;
    }
    try {
      /** @type {Diff} */
      const diff = await api.post('/admin/v1/settings/diff', file);
      await reviewDialog(file.values, diff);
    } catch (e) {
      reportError(e);
    }
  });
  return h(
    'section',
    { class: 'card stack', 'data-card': 'config-file' },
    h('h2', null, 'Settings file'),
    h(
      'p',
      null,
      'Keep the settings in your repository next to the migrations, and set up another project the same way. Secret values are never exported; the file lists which secrets are set.',
    ),
    h(
      'div',
      { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => void exportFile(false) }, 'Export changed settings'),
      h('button', { class: 'ghost', onclick: () => void exportFile(true) }, 'Export all settings'),
      h('button', { class: 'secondary', onclick: () => input.click() }, 'Compare and apply a file…'),
      input,
    ),
  );
}

/** Show what a file changes; apply only the differences. @param {Record<string, any>} values @param {Diff} diff */
function reviewDialog(values, diff) {
  return dialog('Apply settings file', (close) => {
    const blocking = diff.problems.length > 0 || diff.conflicts.length > 0 || !diff.editable;
    const apply = async () => {
      try {
        const r = await api.patch('/admin/v1/settings', {
          values: Object.fromEntries(diff.changes.map((c) => [c.key, values[c.key]])),
        });
        toast(
          r.restart_required.length
            ? `Applied. ${r.restart_required.join(', ')} take effect after a restart.`
            : `Applied ${diff.changes.length} change${diff.changes.length === 1 ? '' : 's'}. In effect on every server.`,
        );
        close();
        document.dispatchEvent(new Event('bauta:settings-saved'));
        await refresh();
      } catch (e) {
        reportError(e);
      }
    };
    return h(
      'div',
      { class: 'stack', 'data-diff': '' },
      h(
        'p',
        null,
        diff.changes.length
          ? `${diff.changes.length} setting${diff.changes.length === 1 ? '' : 's'} would change; ${diff.unchanged} already match.`
          : `Nothing to change: all ${diff.unchanged} settings in the file already match.`,
      ),
      diff.problems.length
        ? h(
            'div',
            { class: 'callout bad', role: 'alert' },
            h('strong', null, 'The file has problems:'),
            h(
              'ul',
              null,
              diff.problems.map((p) => h('li', null, h('code', null, p.key), ` ${p.message}`)),
            ),
          )
        : null,
      diff.conflicts.length
        ? h(
            'div',
            { class: 'callout bad', role: 'alert' },
            h(
              'ul',
              null,
              diff.conflicts.map((c) => h('li', null, c)),
            ),
          )
        : null,
      diff.editable
        ? null
        : h('p', { class: 'callout warn' }, 'Settings are managed in the environment here (SETTINGS_EDITABLE=false).'),
      diff.changes.length
        ? h(
            'div',
            { class: 'grid-wrap' },
            h(
              'table',
              { class: 'grid' },
              h(
                'thead',
                null,
                h('tr', null, h('th', null, 'Setting'), h('th', null, 'Now'), h('th', null, 'In the file')),
              ),
              h(
                'tbody',
                null,
                diff.changes.map((c) =>
                  h(
                    'tr',
                    { 'data-key': c.key },
                    h(
                      'td',
                      null,
                      c.label,
                      ' ',
                      h('code', { class: 'muted' }, c.key),
                      c.restart ? h('span', { class: 'badge' }, 'restart') : null,
                    ),
                    h('td', null, show(c.current)),
                    h(
                      'td',
                      null,
                      c.proposed === null ? h('span', { class: 'muted' }, 'reset to environment') : show(c.proposed),
                    ),
                  ),
                ),
              ),
            ),
          )
        : null,
      h(
        'footer',
        null,
        h('button', { class: 'secondary', onclick: () => close() }, 'Cancel'),
        diff.changes.length
          ? h(
              'button',
              { class: 'primary', disabled: blocking, onclick: () => void apply() },
              `Apply ${diff.changes.length} change${diff.changes.length === 1 ? '' : 's'}`,
            )
          : null,
      ),
    );
  });
}

/** The cards under the Database settings form: encryption, the certificate and the password. */
export async function databaseCards() {
  /** @type {any} */
  const [t, p, v] = await Promise.all([
    api.get('/admin/v1/database/tls').catch(() => null),
    api.get('/admin/v1/database/pooler').catch(() => null),
    api.can('backups:read') ? pgVersionCard().catch(() => null) : Promise.resolve(null),
  ]);
  return [v, poolerCard(p), tlsCard(t), passwordCard()];
}

/** The built-in connection pooler: its ports and, per pool, clients and server connections. @param {any} p */
function poolerCard(p) {
  const reconnect = async (/** @type {string} */ id) => {
    try {
      await api.post(`/admin/v1/database/pooler/pools/${id}/reconnect`);
      toast('Idle server connections closed: they reopen when needed');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const port = (/** @type {number | null} */ n) => (n ? String(n) : 'off');
  return h(
    'section',
    { class: 'card stack', 'data-card': 'pooler' },
    h('h2', null, 'Connection pooler'),
    !p
      ? h('p', null, 'The pooler state could not be loaded.')
      : !p.enabled
        ? h(
            'p',
            null,
            'The built-in pooler is off. Set POOLER_PORT (transaction mode, e.g. 6543) and POOLER_SESSION_PORT (session mode) and restart: apps then share a few database connections. ',
            h('a', { href: '/docs/database#connection-pooler', target: '_blank', rel: 'noopener' }, 'How it works'),
          )
        : [
            h(
              'p',
              null,
              `Transaction mode on port ${port(p.ports.transaction)}, session mode on port ${port(p.ports.session)}`,
              p.tls ? ', TLS offered' : ', no TLS (set POOLER_TLS_CERT and POOLER_TLS_KEY)',
              `. Up to ${p.settings.pool_size} server connections per role and database, ${p.settings.max_client_connections} clients in all. `,
              h('a', { href: '#/connect?method=direct' }, 'Connection strings'),
            ),
            h(
              'div',
              { class: 'stats' },
              stat('Clients', String(p.clients)),
              stat('Server connections', String(p.pools.reduce((n, x) => n + x.servers.total, 0))),
              stat('Failed logins', String(p.auth_failures), p.auth_failures ? 'warn' : undefined),
            ),
            p.pools.length
              ? h(
                  'div',
                  { class: 'grid-wrap' },
                  h(
                    'table',
                    { class: 'grid', 'aria-label': 'Pools' },
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        [
                          'Role',
                          'Database',
                          'Mode',
                          'Clients',
                          'Waiting',
                          'Server connections',
                          'Transactions',
                          'Avg wait',
                          'Timeouts',
                          '',
                        ].map((c) => h('th', { scope: 'col' }, c)),
                      ),
                    ),
                    h(
                      'tbody',
                      null,
                      p.pools.map((/** @type {any} */ x) =>
                        h(
                          'tr',
                          null,
                          h('td', null, x.user),
                          h('td', null, x.database),
                          h('td', null, x.mode),
                          h('td', null, `${x.clients.active} active / ${x.clients.total}`),
                          h('td', { class: x.clients.waiting ? 'warn' : '' }, String(x.clients.waiting)),
                          h('td', null, `${x.servers.active} busy, ${x.servers.idle} idle`),
                          h('td', null, x.transactions.toLocaleString()),
                          h('td', null, `${x.avg_wait_ms} ms`),
                          h('td', { class: x.timeouts ? 'warn' : '' }, String(x.timeouts)),
                          h(
                            'td',
                            null,
                            h(
                              'button',
                              {
                                class: 'secondary small',
                                onclick: () => void reconnect(x.id),
                                title: 'Close idle server connections',
                              },
                              'Reconnect',
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                )
              : h('p', { class: 'muted' }, 'No client has connected through the pooler since the server started.'),
            bansView(p.bans ?? []),
          ],
  );
}

/** Banned IPs: addresses with recent failed pooler logins; 20 in 5 minutes bans one for 15 minutes. @param {any[]} bans */
function bansView(bans) {
  const unban = async (/** @type {string} */ ip) => {
    try {
      await api.del(`/admin/v1/database/pooler/bans/${encodeURIComponent(ip)}`);
      toast(`${ip} can connect again`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    { class: 'stack', 'data-part': 'banned-ips' },
    h('h3', null, 'Banned IPs'),
    h(
      'p',
      { class: 'muted' },
      'Addresses that failed to log in through the pooler. After 20 failures in 5 minutes an address is banned for 15 minutes. Each server keeps its own list. ',
      h('a', { href: '#/observability/~logs?service=pooler' }, 'Pooler logs'),
    ),
    bans.length
      ? h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'aria-label': 'Banned IPs' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Address', 'Failed logins', 'First failure', 'Status', ''].map((c) => h('th', { scope: 'col' }, c)),
              ),
            ),
            h(
              'tbody',
              null,
              bans.map((/** @type {any} */ b) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('code', null, b.ip)),
                  h('td', null, String(b.failures)),
                  h('td', null, new Date(b.since).toLocaleString()),
                  h(
                    'td',
                    { class: b.banned_until ? 'warn' : '' },
                    b.banned_until ? `Banned until ${new Date(b.banned_until).toLocaleTimeString()}` : 'Watching',
                  ),
                  h(
                    'td',
                    null,
                    h(
                      'button',
                      { class: 'secondary small', onclick: () => void unban(b.ip) },
                      b.banned_until ? 'Unban' : 'Clear',
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No address is banned.'),
  );
}

/** @param {any} t */
function tlsCard(t) {
  const downloadCert = async () => {
    try {
      const r = await api.request('GET', '/admin/v1/database/tls/certificate', {
        as: 'response',
        query: { format: 'pem' },
      });
      download('database-ca.pem', await r.text(), 'application/x-pem-file');
    } catch (e) {
      reportError(e);
    }
  };
  const on = (/** @type {boolean} */ b) => h('span', { class: ['badge', b ? 'good' : 'warn'] }, b ? 'Yes' : 'No');
  return h(
    'section',
    { class: 'card stack', 'data-card': 'tls' },
    h('h2', null, 'SSL / TLS'),
    t
      ? h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid' },
            h(
              'tbody',
              null,
              h('tr', null, h('th', { scope: 'row' }, 'Server offers TLS (ssl)'), h('td', null, on(t.server.ssl))),
              h(
                'tr',
                null,
                h('th', { scope: 'row' }, 'BautaBase’s connection is encrypted'),
                h('td', null, on(t.connection.encrypted), t.connection.protocol ? ` ${t.connection.protocol}` : ''),
              ),
              h(
                'tr',
                null,
                h('th', { scope: 'row' }, 'sslmode in DATABASE_URL'),
                h('td', null, show(t.connection.sslmode)),
              ),
              h(
                'tr',
                null,
                h('th', { scope: 'row' }, 'Clients without TLS'),
                h(
                  'td',
                  null,
                  String(t.unencrypted_clients),
                  ' ',
                  h('a', { href: '#/database/~connections' }, 'See connections'),
                ),
              ),
            ),
          ),
        )
      : null,
    h(
      'p',
      null,
      'Apps that connect to the database directly can check its identity with sslmode=verify-full and the certificate as sslrootcert.',
    ),
    h(
      'div',
      { class: 'toolbar' },
      h(
        'button',
        { class: 'secondary', disabled: !t?.server.ssl, onclick: () => void downloadCert() },
        'Download certificate',
      ),
    ),
    t && !t.server.ssl
      ? h('p', { class: 'muted' }, 'The database server has ssl off, so there is no certificate to download.')
      : null,
  );
}

function passwordCard() {
  const rotate = async () => {
    // Supabase lets you type a password or generate one; empty generates a strong one here too.
    const v = await formDialog(
      'Reset database password',
      [
        {
          name: 'password',
          label: 'New password',
          type: 'password',
          hint: 'Leave empty to generate a strong one. 16 to 128 printable characters, no spaces.',
        },
      ],
      'Reset password',
      {
        validate: (vals) =>
          vals.password && !/^[\x21-\x7e]{16,128}$/.test(String(vals.password))
            ? 'A password must be 16 to 128 printable characters, without spaces'
            : undefined,
        intro:
          'BautaBase switches to the new database password at once and keeps it in DATABASE_PASSWORD_FILE. Anything else that connects with this role (psql, other servers, tools) needs the new password; restart the other servers afterwards.',
      },
    );
    if (!v) return;
    const typed = String(v.password ?? '');
    try {
      const r = await api.post('/admin/v1/database/password', { confirm: 'rotate', password: typed || undefined });
      await dialog('New database password', (close) =>
        h(
          'div',
          { class: 'stack' },
          h('p', null, `The password of ${r.role}. It is shown only now.`),
          h('code', { class: 'secret', 'data-new-password': '' }, r.password),
          h(
            'footer',
            null,
            h('button', { class: 'secondary', onclick: () => void copyText(r.password, 'Password copied') }, 'Copy'),
            h('button', { class: 'primary', onclick: () => close() }, 'Done'),
          ),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    { class: 'card stack', 'data-card': 'db-password' },
    h('h2', null, 'Database password'),
    h(
      'p',
      null,
      'Reset the password of the role BautaBase connects as. The new one is tested before it is kept, and put back if a new connection fails. Needs DATABASE_PASSWORD_FILE on a persistent volume.',
    ),
    h(
      'div',
      { class: 'toolbar' },
      h('button', { class: 'danger', onclick: () => void rotate() }, 'Reset database password'),
    ),
  );
}

/**
 * Settings → Team access (batch 9 theme 6): who still lacks two-factor authentication, and a check
 * of the single sign-on identity provider before members depend on it.
 * @param {{ sections: { id: string; settings: { key: string; value: any }[] }[] }} data
 */
export async function teamCards(data) {
  const value = (/** @type {string} */ key) =>
    data.sections.flatMap((s) => s.settings).find((s) => s.key === key)?.value ?? null;
  /** @type {any[] | null} */
  const members = api.can('access:manage') ? await api.get('/admin/v1/members').catch(() => null) : null;
  return [
    mfaCard(members, Boolean(value('ADMIN_REQUIRE_MFA'))),
    ssoCard(value('ADMIN_SSO_ISSUER'), Boolean(value('ADMIN_SSO_SAML_METADATA'))),
  ];
}

/** @param {any[] | null} members @param {boolean} required */
function mfaCard(members, required) {
  const strict = (/** @type {string} */ role) => required && (role === 'owner' || role === 'admin');
  const without = (members ?? []).filter((m) => m.status !== 'disabled' && !m.mfa);
  return h(
    'section',
    { class: 'card stack', 'data-card': 'team-mfa' },
    h('h2', null, 'Two-factor authentication'),
    members === null
      ? h('p', { class: 'muted' }, 'Seeing who has set it up needs the access:manage permission.')
      : without.length === 0
        ? h(
            'p',
            { 'data-mfa-all': '' },
            `All ${members.length} member${members.length === 1 ? ' has' : 's have'} set it up.`,
          )
        : [
            h(
              'p',
              null,
              `${without.length} of ${members.length} member${members.length === 1 ? '' : 's'} without it.`,
              required ? ' Owners and admins among them must set it up at their next sign-in.' : '',
            ),
            h(
              'div',
              { class: 'grid-wrap' },
              h(
                'table',
                { class: 'grid', 'data-mfa-missing': '' },
                h('thead', null, h('tr', null, h('th', null, 'Member'), h('th', null, 'Role'), h('th', null, ''))),
                h(
                  'tbody',
                  null,
                  without.map((m) =>
                    h(
                      'tr',
                      { 'data-member': m.email },
                      h('td', null, m.name ? `${m.name} (${m.email})` : m.email),
                      h('td', null, m.role),
                      h(
                        'td',
                        null,
                        strict(m.role)
                          ? h('span', { class: 'badge warn' }, 'required')
                          : m.status === 'invited'
                            ? h('span', { class: 'badge' }, 'invited')
                            : null,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
    h('div', { class: 'toolbar' }, h('a', { class: 'button secondary', href: '#/access' }, 'Manage members')),
  );
}

/**
 * @param {string | null} issuer
 * @param {boolean} saml SAML metadata is set (M6.15)
 */
function ssoCard(issuer, saml) {
  const result = h('div', { class: 'stack', 'data-sso-result': '' });
  const row = (/** @type {string} */ label, /** @type {any} */ value) =>
    h('tr', null, h('th', { scope: 'row' }, label), h('td', null, value));
  const copyable = (/** @type {string} */ v) =>
    h(
      'span',
      null,
      h('code', null, v),
      ' ',
      h('button', { class: 'link', onclick: () => void copyText(v, 'Copied') }, 'Copy'),
    );
  /** SAML: check the saved metadata; nothing is fetched. */
  const testSaml = async () => {
    try {
      const r = await api.post('/admin/v1/settings/test-sso', {});
      replace(
        result,
        r.ok
          ? h('p', { class: 'callout good' }, `The SAML metadata of ${r.entity_id} reads correctly.`)
          : h('p', { class: 'callout bad' }, `SAML metadata: ${r.error}`),
        r.ok
          ? h(
              'table',
              { class: 'kv' },
              h(
                'tbody',
                null,
                row('Sign-in page', h('code', null, r.sso_url)),
                row('Signing certificates', String(r.certificates)),
                row('BautaBase’s metadata URL', copyable(r.metadata_url)),
                row('Assertion consumer (ACS) URL', copyable(r.acs_url)),
              ),
            )
          : null,
      );
    } catch (e) {
      reportError(e);
    }
  };
  const test = async () => {
    if (saml) return testSaml();
    const v = await formDialog(
      'Test the identity provider',
      [
        {
          name: 'issuer',
          label: 'Issuer URL',
          value: issuer ?? '',
          required: true,
          placeholder: 'https://login.example.com',
          hint: 'BautaBase fetches its OpenID discovery document. Nothing is saved.',
        },
      ],
      'Test',
    );
    if (!v) return;
    try {
      const r = await api.post('/admin/v1/settings/test-sso', { issuer: v.issuer });
      replace(
        result,
        r.ok
          ? h('p', { class: 'callout good' }, `${r.issuer} answered in ${r.ms} ms.`)
          : h('p', { class: 'callout bad' }, `${r.issuer}: ${r.error}`),
        h(
          'table',
          { class: 'kv' },
          h(
            'tbody',
            null,
            r.ok ? row('Sign-in page', h('code', null, r.authorization_endpoint)) : null,
            r.ok ? row('Token endpoint', h('code', null, r.token_endpoint)) : null,
            r.ok ? row('Signing keys', h('code', null, r.jwks_uri)) : null,
            row('Redirect URL to register', copyable(r.redirect_url)),
          ),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'section',
    { class: 'card stack', 'data-card': 'team-sso' },
    h('h2', null, 'Single sign-on'),
    h(
      'p',
      null,
      issuer || saml
        ? `Members sign in through ${saml ? 'your SAML identity provider' : issuer}. Existing members keep their password and two-factor sign-in.`
        : 'Off. Fill in the single sign-on fields above to let members sign in with your company’s identity provider: an OpenID Connect issuer URL, or SAML metadata. Test it first.',
    ),
    result,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => void test() }, 'Test identity provider…'),
    ),
  );
}

/**
 * Delete project (item 460). Deleting runs Docker on the server (a final backup, then the
 * containers, volumes, files and Caddy site go), so it is done there with
 * `bauta deploy remove-project`: the Studio inside a project cannot remove its own server, and no
 * Studio deletes another project. This card gives the real steps and the exact command.
 * @param {import('./projects.js').ProjectList | null} list
 */
function deleteCard(list) {
  const current = list?.projects.find((x) => x.current);
  const several = Boolean(list?.configured && current);
  const name = current?.name ?? '<name>';
  return h(
    'section',
    { class: 'card stack', 'data-card': 'delete-project' },
    h('h2', null, 'Delete project'),
    h(
      'p',
      null,
      'Deleting removes the project’s database, files, Edge Functions, backups and secrets from the server. It is done on the server, where Docker runs: Studio cannot delete the server it runs on.',
    ),
    h(
      'ol',
      { class: 'steps' },
      h('li', null, 'Pause the project above, so apps stop writing while the last copy is taken.'),
      h(
        'li',
        null,
        'Export the settings (Settings file, above) if you may run the project again, and tell your app’s users.',
      ),
      several
        ? h(
            'li',
            null,
            'On the server, run this in the folder that holds the deployment. It refuses without --yes and the project’s name, takes a final backup to deploy/removed/ (database, roles, files, functions, backups, env files), then removes the containers, volumes, files and Caddy site and reloads Caddy. The other projects are not touched.',
            commandBlock('On the server', removeProjectCommand(name)),
          )
        : h(
            'li',
            null,
            'On the server: if this project was added with bauta deploy add-project, run ',
            h('code', null, removeProjectCommand(name)),
            '. For a single bauta deploy init server, take a backup and download it (',
            h('a', { href: '#/backups' }, 'Backups'),
            '), then ',
            h('code', null, 'docker compose down --volumes'),
            ' in the deployment folder removes the containers and their data.',
          ),
      h(
        'li',
        null,
        'Move the final backup off the server (it holds the project’s secrets), remove the domain’s DNS record, and delete any S3 bucket the project used where it is hosted.',
      ),
    ),
    several
      ? h(
          'p',
          { class: 'muted' },
          `This project is ${name} in the deployment’s project list. remove-project refuses the deployment’s first project (main) and, unless you add --last, its last one.`,
        )
      : null,
  );
}
