// @ts-check
/**
 * API (gap batch 7): API keys (publishable and secret, legacy JWT keys), API docs generated from
 * the database, a GraphQL explorer, and webhooks for project events.
 */
import { api } from '../api.js';
import { explorerPage } from './api-explorer.js';
import {
  codeEditorKeys,
  confirmDialog,
  copyText,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  openIfLinked,
  pageHeader,
  replace,
  toast,
  when,
} from '../dom.js';
import { refresh, reportError } from '../main.js';
import { matches, shortcutLabel } from '../shortcuts.js';

/** @param {string} text */
const copy = (text) => void copyText(text);

/** @param {'keys' | 'docs' | 'explorer' | 'graphql' | 'events'} active */
function apiTabs(active) {
  /** @type {[string, string, string, boolean][]} */
  const tabs = [
    ['keys', 'API keys', '#/api', true],
    ['docs', 'API docs', '#/api/~docs', true],
    ['explorer', 'Try it', '#/api/~explorer', true],
    ['graphql', 'GraphQL', '#/api/~graphql', api.can('data:read')],
    ['events', 'Event webhooks', '#/api/~events', api.can('webhooks:read')],
  ];
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'API' },
    tabs
      .filter(([, , , ok]) => ok)
      .map(([id, label, href]) =>
        h(
          'a',
          { href, class: ['tab', id === active && 'active'], 'aria-current': id === active ? 'page' : null },
          label,
        ),
      ),
  );
}

/** @param {string[]} params */
export async function apiPage(params = []) {
  if (params[0] === 'docs') return docsPage();
  if (params[0] === 'explorer')
    return h(
      'div',
      null,
      pageHeader('API', null, 'Send requests to your API as the public, as one of your users, or with full access'),
      apiTabs('explorer'),
      await explorerPage(),
    );
  if (params[0] === 'graphql') return graphqlPage();
  if (params[0] === 'webhooks' && params[1]) return webhookPage(params[1]);
  if (params[0] === 'events' || params[0] === 'webhooks') return eventsPage();
  return keysPage();
}

/** @param {string} value */
const copyRow = (value) =>
  h(
    'div',
    { class: 'copy-row' },
    h('code', { class: 'key' }, value),
    h('button', { class: 'ghost', onclick: () => copy(value) }, 'Copy'),
  );

/** A secret shown once. @param {string} title @param {string} value @param {string} note */
function showOnce(title, value, note) {
  return dialog(title, (close) =>
    h(
      'div',
      { class: 'form' },
      h('p', { class: 'callout warn' }, note),
      copyRow(value),
      h('footer', null, h('button', { type: 'button', onclick: () => close(undefined) }, 'Done')),
    ),
  );
}

// ---------------------------------------------------------------------------- keys

/**
 * JWT secret rotation (item 479). The secret is the root key of what BautaBase seals (stored settings
 * included), so the new one goes in the environment of every server; re-sealing what is stored
 * with it is the same as `rotate-jwt-secret`, and runs here with a confirmation and an audit entry.
 */
async function jwtSecretCard() {
  /** @type {any} */
  const s = await api.get('/admin/v1/jwt-secret').catch(() => null);
  if (!s) return null;
  const owner = api.me?.kind === 'service_key' || api.me?.member?.role === 'owner';
  const pending = s.pending.reduce((/** @type {number} */ n, /** @type {any} */ p) => n + p.pending, 0);
  const run = async (/** @type {boolean} */ dryRun) => {
    const v = dryRun
      ? { grace: '7' }
      : await formDialog(
          'Re-seal stored secrets',
          [
            {
              name: 'grace',
              label: 'Grace period (days)',
              type: 'number',
              value: 7,
              hint: 'How long BAUTA_JWT_SECRET_PREVIOUS stays set: tokens signed with the old secret keep working until then.',
            },
            { name: 'confirm', label: 'Type reseal to confirm', required: true },
          ],
          'Re-seal',
          {
            intro:
              'Every stored value sealed with the previous secret (MFA secrets, signing keys, stored settings, vault secrets…) is re-sealed with the current one, in one transaction per database. A value that opens with neither key stops it, and nothing changes.',
            validate: (x) => (x.confirm === 'reseal' ? undefined : 'Type reseal to confirm'),
          },
        );
    if (!v) return;
    try {
      const r = await api.post('/admin/v1/jwt-secret/reseal', {
        ...(dryRun ? { dry_run: true } : { confirm: 'reseal' }),
        grace_days: Number(v.grace),
      });
      const count = r.databases.reduce(
        (/** @type {number} */ n, /** @type {any} */ d) =>
          n + d.stores.reduce((/** @type {number} */ m, /** @type {any} */ x) => m + x.resealed, 0) + (d.vault ?? 0),
        0,
      );
      toast(
        dryRun
          ? `Dry run: ${count} value(s) would be re-sealed; nothing was changed`
          : `${count} value(s) re-sealed. Remove BAUTA_JWT_SECRET_PREVIOUS after ${new Date(r.grace_until).toLocaleDateString()}.`,
        r.failed.length ? 'error' : 'ok',
      );
      if (!dryRun) refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    { class: 'card', 'data-card': 'jwt-secret' },
    h('h2', null, 'JWT secret'),
    h(
      'p',
      { class: 'muted' },
      'BAUTA_JWT_SECRET signs the legacy keys and users’ tokens (unless a signing key does) and is the root key of everything BautaBase stores sealed. It lives in the environment, not here, because the stored settings are sealed with it too.',
    ),
    h(
      'ol',
      { class: 'steps' },
      h(
        'li',
        null,
        'On every server: set BAUTA_JWT_SECRET to a new random value (at least 32 characters) and BAUTA_JWT_SECRET_PREVIOUS to the old one, then restart. Both keep working.',
      ),
      h(
        'li',
        null,
        'Re-seal the stored secrets with the new one (below, or ',
        h('code', null, 'rotate-jwt-secret'),
        ' on the server).',
      ),
      h(
        'li',
        null,
        'After the grace period, remove BAUTA_JWT_SECRET_PREVIOUS and restart. The legacy anon and service_role keys change with the secret: update apps that still use them.',
      ),
    ),
    h(
      'dl',
      { class: 'kv' },
      h('dt', null, 'Previous secret'),
      h(
        'dd',
        null,
        s.previous_set || s.vault_previous_set
          ? h('span', { class: 'badge warn' }, 'set: a rotation is under way')
          : h('span', { class: 'badge' }, 'not set'),
      ),
      h('dt', null, 'Still sealed with the previous key'),
      h('dd', { 'data-part': 'pending' }, s.previous_set || s.vault_previous_set ? String(pending) : '—'),
      h('dt', null, 'Last re-seal'),
      h(
        'dd',
        null,
        s.last_rotation
          ? `${when(s.last_rotation.rotated_at)} by ${s.last_rotation.actor}; grace period until ${new Date(s.last_rotation.grace_until).toLocaleString()}${s.grace_over ? ' (over: remove BAUTA_JWT_SECRET_PREVIOUS)' : ''}`
          : 'never',
      ),
    ),
    owner && (s.previous_set || s.vault_previous_set)
      ? h(
          'div',
          { class: 'toolbar' },
          h('button', { class: 'secondary', onclick: () => run(true) }, 'Dry run'),
          h(
            'button',
            { class: 'danger', 'data-action': 'reseal', onclick: () => run(false) },
            'Re-seal stored secrets',
          ),
        )
      : owner
        ? h('p', { class: 'fine' }, 'Re-sealing is offered once BAUTA_JWT_SECRET_PREVIOUS is set (step 1).')
        : h('p', { class: 'fine' }, 'Only an owner can re-seal stored secrets.'),
  );
}

async function keysPage() {
  const origin = location.origin;
  const canManage = api.can('access:manage');
  const [keys, legacy] = await Promise.all([
    api.get('/admin/v1/api-keys'),
    api.get('/admin/v1/keys').catch(() => ({ anon_key: null })),
  ]);
  /** @type {any[]} */
  const items = keys.items;
  const live = items.filter((k) => !k.revoked_at);
  const revoked = items.filter((k) => k.revoked_at);

  const create = async (/** @type {'publishable' | 'secret'} */ kind) => {
    const v = await formDialog(
      kind === 'secret' ? 'New secret key' : 'New publishable key',
      [
        {
          name: 'name',
          label: 'Name',
          required: true,
          placeholder: kind === 'secret' ? 'backend' : 'web',
          hint: 'Lowercase letters, digits, - and _',
        },
        { name: 'description', label: 'Description', placeholder: 'Where it is used' },
      ],
      'Create key',
      {
        validate: (x) =>
          /^[a-z0-9][a-z0-9_-]{0,63}$/.test(x.name) ? undefined : 'Use lowercase letters, digits, - and _',
      },
    );
    if (!v) return;
    try {
      const key = await api.post('/admin/v1/api-keys', { kind, ...v });
      if (key.secret)
        await showOnce(
          `Secret key “${key.name}”`,
          key.secret,
          'Copy it now: it is shown only once. Keep it on your servers; it can do anything and bypasses row level security.',
        );
      else toast(`Created ${key.name}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const revoke = async (/** @type {any} */ k) => {
    if (!(await confirmDialog(`Revoke the ${k.kind} key “${k.name}”? Apps using it stop working at once.`, 'Revoke')))
      return;
    try {
      await api.del(`/admin/v1/api-keys/${k.id}`);
      toast(`Revoked ${k.name}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  /** Make a new key of the same kind and name; the old one is revoked now or once servers move. */
  const rotate = async (/** @type {any} */ k) => {
    const v = await formDialog(
      `Rotate “${k.name}”`,
      [
        {
          name: 'revoke_old',
          label: 'Revoke the old key now',
          type: 'checkbox',
          hint: 'Leave this off to move your servers to the new key first, then revoke the old one here.',
        },
      ],
      'Make the new key',
    );
    if (!v) return;
    try {
      const r = await api.post(`/admin/v1/api-keys/${k.id}/rotate`, { revoke_old: !!v.revoke_old });
      await showOnce(
        `New secret key “${r.key.name}”`,
        r.key.secret,
        r.old.revoked_at
          ? 'Copy it now: it is shown only once. The old key no longer works.'
          : 'Copy it now: it is shown only once. The old key keeps working until you revoke it.',
      );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const clearLeak = async (/** @type {any} */ k) => {
    if (!(await confirmDialog(`Mark “${k.name}” as not leaked? Only do this if the sighting was yours.`, 'Not a leak')))
      return;
    try {
      await api.post(`/admin/v1/api-keys/${k.id}/clear-leak`);
      toast(`${k.name} is no longer marked leaked`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const leakNote = (/** @type {any} */ k) =>
    k.leaked_at
      ? h(
          'div',
          { class: 'fine', 'data-leaked': k.id },
          h('span', { class: 'badge bad' }, 'Leaked'),
          ' ',
          k.leak_source === 'browser'
            ? `Sent from a browser page${k.leak_url ? ` on ${k.leak_url}` : ''} ${when(k.leaked_at)}.`
            : `Reported by a secret scanner ${when(k.leaked_at)}${k.leak_url ? ` (${k.leak_url})` : ''}.`,
          k.replaced_by ? ' Replaced: revoke it once your servers use the new key.' : ' Rotate it.',
        )
      : k.replaced_by
        ? h(
            'div',
            { class: 'fine' },
            h('span', { class: 'badge warn' }, 'Replaced'),
            ' Revoke it once your servers use the new key.',
          )
        : null;

  /** @param {'publishable' | 'secret'} kind */
  const table = (kind) => {
    const rows = live.filter((k) => k.kind === kind);
    if (!rows.length) return empty(kind === 'secret' ? 'No secret keys yet.' : 'No publishable keys.');
    return h(
      'div',
      { class: 'grid-wrap' },
      h(
        'table',
        { class: 'grid', 'aria-label': `${kind} keys` },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            ['Name', 'Key', 'Last used', 'Created', ''].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          rows.map((k) =>
            h(
              'tr',
              null,
              h(
                'td',
                null,
                h('strong', null, k.name),
                k.description ? h('div', { class: 'fine' }, k.description) : null,
                leakNote(k),
              ),
              h(
                'td',
                null,
                k.value
                  ? h(
                      'span',
                      { class: 'copy-row' },
                      h('code', null, `${k.value.slice(0, 26)}…`),
                      h('button', { class: 'ghost small', onclick: () => copy(k.value) }, 'Copy'),
                    )
                  : h('code', null, `${k.prefix}…`),
              ),
              h('td', null, k.last_used_at ? when(k.last_used_at) : 'Never'),
              h('td', { title: k.created_by }, when(k.created_at)),
              h(
                'td',
                { class: 'row-actions' },
                canManage && k.kind === 'secret' && !k.replaced_by
                  ? h('button', { class: k.leaked_at ? 'small' : 'ghost small', onclick: () => rotate(k) }, 'Rotate')
                  : null,
                canManage && k.leaked_at
                  ? h('button', { class: 'ghost small', onclick: () => clearLeak(k) }, 'Not a leak')
                  : null,
                canManage ? h('button', { class: 'ghost small danger', onclick: () => revoke(k) }, 'Revoke') : null,
              ),
            ),
          ),
        ),
      ),
    );
  };

  const publishable = live.find((k) => k.kind === 'publishable')?.value ?? '<publishable key>';
  const snippet = `import { createClient } from '@bauta/client';

const bauta = createClient('${origin}', '${publishable}');
const { data, error } = await bauta.from('todos').select('*');`;

  /** @param {string} title @param {'publishable' | 'secret'} kind @param {string} label */
  const head = (title, kind, label) =>
    h(
      'div',
      { class: 'card-head' },
      h('h2', null, title),
      canManage ? h('button', { class: 'secondary', onclick: () => create(kind) }, icon('plus'), label) : null,
    );

  return h(
    'div',
    null,
    pageHeader('API', null, 'Connect your apps: the project URL, keys and documentation'),
    apiTabs('keys'),
    h('div', { class: 'card' }, h('h2', null, 'Project URL'), copyRow(origin)),
    h(
      'div',
      { class: 'card' },
      head('Publishable keys', 'publishable', 'New publishable key'),
      h(
        'p',
        { class: 'muted' },
        'Safe in browsers and apps: they act as the anon role, so row level security decides what they can do.',
      ),
      table('publishable'),
    ),
    h(
      'div',
      { class: 'card' },
      head('Secret keys', 'secret', 'New secret key'),
      h(
        'p',
        { class: 'muted' },
        'For your servers only: they act as service_role and bypass row level security. BautaBase refuses them from browser pages on other sites. Give each server its own key, so one can be revoked without touching the others.',
      ),
      table('secret'),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Legacy JWT keys'),
      keys.legacy_enabled
        ? [
            h(
              'p',
              { class: 'muted' },
              'The anon and service_role JWTs still work. Once your apps use the keys above, turn them off in the API settings.',
            ),
            legacy.anon_key ? [h('h3', null, 'anon'), copyRow(legacy.anon_key)] : null,
            api.me?.kind === 'service_key'
              ? h('button', { class: 'secondary', onclick: () => api.key && copy(api.key) }, 'Copy service_role key')
              : api.me?.member?.role === 'owner'
                ? h(
                    'button',
                    {
                      class: 'secondary',
                      'data-action': 'reveal-service-role',
                      onclick: async () => {
                        const ok = await confirmDialog(
                          'The service_role key bypasses row level security. Keep it on servers only. The reveal is recorded in the audit log.',
                          'Reveal and copy',
                        );
                        if (!ok) return;
                        try {
                          const r = await api.post('/admin/v1/api-keys/legacy/service-role', { confirm: 'reveal' });
                          copy(r.service_role_key);
                        } catch (e) {
                          reportError(e);
                        }
                      },
                    },
                    'Reveal service_role key',
                  )
                : null,
          ]
        : h(
            'p',
            { class: 'callout' },
            'Turned off: the anon and service_role JWTs are refused. Signed-in users’ tokens keep working.',
          ),
      api.can('security:read') ? h('p', null, h('a', { href: '#/settings/~api' }, 'API settings')) : null,
    ),
    api.can('security:read') ? await jwtSecretCard() : null,
    revoked.length
      ? h(
          'details',
          { class: 'card' },
          h('summary', null, `Revoked keys (${revoked.length})`),
          h(
            'ul',
            { class: 'plain' },
            revoked.map((k) =>
              h(
                'li',
                null,
                h('code', null, `${k.prefix}…`),
                ` ${k.name}, revoked ${when(k.revoked_at)} by ${k.revoked_by}`,
              ),
            ),
          ),
        )
      : null,
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Client'),
      h('pre', null, snippet),
      h('button', { class: 'ghost', onclick: () => copy(snippet) }, 'Copy'),
    ),
  );
}

// ---------------------------------------------------------------------------- docs

/** @param {string} title @param {string} code @param {string} [note] */
const example = (title, code, note = '') =>
  h(
    'section',
    { class: 'doc-example' },
    h('h3', null, title),
    note ? h('p', { class: 'muted' }, note) : null,
    h('pre', null, code),
    h('button', { class: 'ghost small', onclick: () => copy(code) }, 'Copy'),
  );

/** @param {string} type */
const sampleValue = (type) =>
  /int|numeric|real|double/.test(type) ? 0 : type === 'boolean' ? false : /json/.test(type) ? {} : 'value';

/**
 * Authentication docs (sign up, sign in by password, code or link, OAuth, sessions, MFA,
 * the signed-in user), in JavaScript or curl, with the project URL and publishable key filled in.
 * @param {{ origin: string; key: string; lang: string; enabled: Record<string, boolean> }} o
 */
function authDoc({ origin, key, lang, enabled }) {
  const js = lang === 'js';
  const curl = (/** @type {string} */ m, /** @type {string} */ path, /** @type {string} */ body = '', token = false) =>
    `curl -X ${m} '${origin}${path}' \\\n  -H "apikey: ${key}"` +
    (token ? ` \\\n  -H "Authorization: Bearer $ACCESS_TOKEN"` : '') +
    (body ? ` \\\n  -H "Content-Type: application/json" \\\n  -d '${body}'` : '');
  const providers = Object.entries(enabled)
    .filter(
      ([p, on]) => on && !['email', 'phone', 'anonymous_users', 'saml', 'web3_ethereum', 'web3_solana'].includes(p),
    )
    .map(([p]) => p);
  const provider = providers[0] ?? 'github';
  /** @param {string} t */
  const section = (t) => h('h3', { class: 'section-title' }, t);
  return h(
    'div',
    { 'data-docs': 'auth' },
    h('h2', null, 'Authentication'),
    h(
      'p',
      null,
      'Sign users up and in, keep their session, and add a second factor. Requests use the publishable key; a signed-in user’s requests also carry their access token, which the client library sends and refreshes for you.',
    ),
    Object.keys(enabled).length
      ? h(
          'p',
          { class: 'muted', 'data-enabled-methods': '' },
          'Turned on here: ',
          ['email', ...providers, enabled.phone ? 'phone' : null, enabled.anonymous_users ? 'anonymous' : null]
            .filter(Boolean)
            .join(', '),
          '. ',
          h('a', { href: '#/auth/~settings' }, 'Authentication settings'),
        )
      : null,
    section('Sign up'),
    js
      ? example(
          'With email and password',
          `const { data, error } = await bauta.auth.signUp({\n  email: 'someone@example.com',\n  password: 'a long passphrase',\n  options: { data: { name: 'Ada' } },\n});\n// data.session is null while the email address waits for confirmation.`,
        )
      : example(
          'With email and password',
          curl(
            'POST',
            '/auth/v1/signup',
            JSON.stringify({ email: 'someone@example.com', password: 'a long passphrase' }),
          ),
        ),
    section('Sign in'),
    js
      ? [
          example(
            'Email and password',
            `const { data, error } = await bauta.auth.signInWithPassword({\n  email: 'someone@example.com',\n  password: 'a long passphrase',\n});`,
          ),
          example(
            'One-time code or magic link',
            `await bauta.auth.signInWithOtp({ email: 'someone@example.com' });\n// Then, with the 6-digit code from the email:\nconst { data, error } = await bauta.auth.verifyOtp({\n  email: 'someone@example.com',\n  token: '123456',\n  type: 'email',\n});`,
            'The email has both a link and a code. The link signs in on the device it is opened on.',
          ),
          enabled.phone
            ? example(
                'Phone (SMS code)',
                `await bauta.auth.signInWithOtp({ phone: '+15555550100' });\nconst { data, error } = await bauta.auth.verifyOtp({ phone: '+15555550100', token: '123456', type: 'sms' });`,
              )
            : null,
          example(
            `With ${provider}`,
            `await bauta.auth.signInWithOAuth({\n  provider: '${provider}',\n  options: { redirectTo: 'https://app.example.com/auth/callback' },\n});\n// On the callback page (PKCE):\nconst { data, error } = await bauta.auth.exchangeCodeForSession(\n  new URL(location.href).searchParams.get('code'),\n);`,
            providers.length
              ? `Providers turned on: ${providers.join(', ')}.`
              : 'Turn providers on under Authentication → Settings.',
          ),
          enabled.anonymous_users
            ? example('Anonymously', `const { data, error } = await bauta.auth.signInAnonymously();`)
            : null,
          example('With a passkey', `const { data, error } = await bauta.auth.signInWithPasskey();`),
        ]
      : [
          example(
            'Email and password',
            curl(
              'POST',
              '/auth/v1/token?grant_type=password',
              JSON.stringify({ email: 'someone@example.com', password: 'a long passphrase' }),
            ),
            'Returns access_token, refresh_token, expires_in and the user.',
          ),
          example(
            'Send a one-time code or magic link',
            curl('POST', '/auth/v1/otp', JSON.stringify({ email: 'someone@example.com' })),
          ),
          example(
            'Verify the code',
            curl(
              'POST',
              '/auth/v1/verify',
              JSON.stringify({ email: 'someone@example.com', token: '123456', type: 'email' }),
            ),
          ),
          example(
            `With ${provider}`,
            `# Open in a browser; it comes back to redirect_to with a code (PKCE) or tokens.\n${origin}/auth/v1/authorize?provider=${provider}&redirect_to=https://app.example.com/auth/callback`,
          ),
        ],
    section('Sessions'),
    js
      ? [
          example(
            'The current session and changes to it',
            `const { data: { session } } = await bauta.auth.getSession();\n\nbauta.auth.onAuthStateChange((event, session) => {\n  // SIGNED_IN, SIGNED_OUT, TOKEN_REFRESHED, USER_UPDATED, PASSWORD_RECOVERY\n});`,
            'The client refreshes the access token before it expires.',
          ),
          example('Sign out', `await bauta.auth.signOut(); // or { scope: 'global' } for every device`),
        ]
      : [
          example(
            'Refresh the session',
            curl(
              'POST',
              '/auth/v1/token?grant_type=refresh_token',
              JSON.stringify({ refresh_token: '<refresh token>' }),
            ),
          ),
          example('Sign out', curl('POST', '/auth/v1/logout?scope=local', '', true)),
        ],
    section('The signed-in user'),
    js
      ? [
          example('Get the user', `const { data: user, error } = await bauta.auth.getUser();`),
          example(
            'Update the user',
            `await bauta.auth.updateUser({ data: { name: 'Ada Lovelace' } });\nawait bauta.auth.updateUser({ password: 'a new passphrase' });\nawait bauta.auth.updateUser({ email: 'new@example.com' }); // confirmed by email`,
          ),
          example(
            'Reset a forgotten password',
            `await bauta.auth.resetPasswordForEmail('someone@example.com', {\n  redirectTo: 'https://app.example.com/reset',\n});\n// On that page, after the PASSWORD_RECOVERY event:\nawait bauta.auth.updateUser({ password: 'a new passphrase' });`,
          ),
        ]
      : [
          example('Get the user', curl('GET', '/auth/v1/user', '', true)),
          example(
            'Update the user',
            curl('PUT', '/auth/v1/user', JSON.stringify({ data: { name: 'Ada Lovelace' } }), true),
          ),
          example(
            'Reset a forgotten password',
            curl('POST', '/auth/v1/recover', JSON.stringify({ email: 'someone@example.com' })),
          ),
        ],
    section('Two-factor authentication'),
    js
      ? example(
          'Authenticator app (TOTP)',
          `// Enroll: show data.totp.uri as a QR code.\nconst { data } = await bauta.auth.mfa.enroll({ factorType: 'totp' });\nawait bauta.auth.mfa.challengeAndVerify({ factorId: data.id, code: '123456' });\n\n// At sign-in, when the user has a factor:\nconst { data: aal } = await bauta.auth.mfa.getAuthenticatorAssuranceLevel();\nif (aal.next_level === 'aal2' && aal.current_level !== 'aal2') {\n  const { data: factors } = await bauta.auth.mfa.listFactors();\n  await bauta.auth.mfa.challengeAndVerify({ factorId: factors[0].id, code: '123456' });\n}`,
          "Policies can require it: (auth.jwt() ->> 'aal') = 'aal2'.",
        )
      : [
          example('Enroll', curl('POST', '/auth/v1/factors', JSON.stringify({ factor_type: 'totp' }), true)),
          example('Challenge', curl('POST', '/auth/v1/factors/<factor id>/challenge', '', true)),
          example(
            'Verify',
            curl(
              'POST',
              '/auth/v1/factors/<factor id>/verify',
              JSON.stringify({ challenge_id: '<challenge id>', code: '123456' }),
              true,
            ),
          ),
        ],
  );
}

/**
 * User management docs: the admin API, which needs a secret key and belongs on a server.
 * @param {{ origin: string; lang: string }} o
 */
function usersDoc({ origin, lang }) {
  const js = lang === 'js';
  const curl = (/** @type {string} */ m, /** @type {string} */ path, /** @type {string} */ body = '') =>
    `curl -X ${m} '${origin}${path}' \\\n  -H "apikey: $BAUTA_SECRET_KEY"` +
    (body ? ` \\\n  -H "Content-Type: application/json" \\\n  -d '${body}'` : '');
  const id = '<user id>';
  /** @param {string} t */
  const section = (t) => h('h3', { class: 'section-title' }, t);
  return h(
    'div',
    { 'data-docs': 'users' },
    h('h2', null, 'User management'),
    h(
      'p',
      { class: 'callout warn' },
      'These calls need a secret key, which can do anything: use them on a server or in an Edge Function, never in a browser or app. ',
      h('a', { href: '#/api/~keys' }, 'API keys'),
    ),
    js
      ? example(
          'A client with the secret key',
          `import { createClient } from '@bauta/client';\n\nconst admin = createClient('${origin}', process.env.BAUTA_SECRET_KEY);\n// The session lives in memory only: nothing is stored.`,
        )
      : null,
    section('List and find users'),
    js
      ? [
          example('List users', `const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 50 });`),
          example('Get a user', `const { data: user } = await admin.auth.admin.getUserById('${id}');`),
        ]
      : [
          example('List users', curl('GET', '/auth/v1/admin/users?page=1&per_page=50')),
          example('Get a user', curl('GET', `/auth/v1/admin/users/${id}`)),
        ],
    section('Create, invite and link'),
    js
      ? [
          example(
            'Create a user',
            `const { data: user, error } = await admin.auth.admin.createUser({\n  email: 'someone@example.com',\n  password: 'a long passphrase',\n  email_confirm: true,\n  user_metadata: { name: 'Ada' },\n});`,
          ),
          example(
            'Invite by email',
            `await admin.auth.admin.inviteUserByEmail('someone@example.com', {\n  redirectTo: 'https://app.example.com/welcome',\n});`,
          ),
          example(
            'Generate a sign-in link',
            `const { data } = await admin.auth.admin.generateLink({\n  type: 'magiclink', // signup, recovery, invite, email_change\n  email: 'someone@example.com',\n});\n// data.action_link: send it your own way.`,
          ),
        ]
      : [
          example(
            'Create a user',
            curl(
              'POST',
              '/auth/v1/admin/users',
              JSON.stringify({ email: 'someone@example.com', password: 'a long passphrase', email_confirm: true }),
            ),
          ),
          example('Invite by email', curl('POST', '/auth/v1/invite', JSON.stringify({ email: 'someone@example.com' }))),
          example(
            'Generate a sign-in link',
            curl(
              'POST',
              '/auth/v1/admin/generate_link',
              JSON.stringify({ type: 'magiclink', email: 'someone@example.com' }),
            ),
          ),
        ],
    section('Change, ban and delete'),
    js
      ? [
          example(
            'Update metadata',
            `await admin.auth.admin.updateUserById('${id}', {\n  app_metadata: { plan: 'pro' }, // users can't change app_metadata themselves\n});`,
          ),
          example(
            'Ban and unban',
            `await admin.auth.admin.updateUserById('${id}', { ban_duration: 24 * 3600 }); // seconds\nawait admin.auth.admin.updateUserById('${id}', { ban_duration: 'none' });`,
            'A ban ends the user’s sessions and refuses sign-ins until it expires.',
          ),
          example('Delete a user', `const { error } = await admin.auth.admin.deleteUser('${id}');`),
        ]
      : [
          example(
            'Update metadata',
            curl('PUT', `/auth/v1/admin/users/${id}`, JSON.stringify({ app_metadata: { plan: 'pro' } })),
          ),
          example('Ban for a day', curl('PUT', `/auth/v1/admin/users/${id}`, JSON.stringify({ ban_duration: 86400 }))),
          example('Delete a user', curl('DELETE', `/auth/v1/admin/users/${id}`)),
        ],
    h(
      'p',
      null,
      'You can also do all of this by hand under ',
      h('a', { href: '#/auth' }, 'Authentication → Users'),
      '.',
    ),
  );
}

async function docsPage() {
  const origin = location.origin;
  const [schema, keys] = await Promise.all([
    api.get('/admin/v1/schema'),
    api.get('/admin/v1/api-keys').catch(() => ({ items: [] })),
  ]);
  const key =
    keys.items.find((/** @type {any} */ k) => k.kind === 'publishable' && !k.revoked_at)?.value ?? '<publishable key>';
  /** @type {any[]} */
  const tables = schema.tables;
  /** @type {any[]} */
  const fns = schema.functions;
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const lang = params.get('lang') === 'curl' ? 'curl' : 'js';
  const selected = params.get('t') ?? 'intro';
  const link = (/** @type {string} */ t, /** @type {string} */ l = lang) =>
    `#/api/~docs?t=${encodeURIComponent(t)}&lang=${l}`;

  /** @param {any} t */
  const tableDoc = (t) => {
    /** @type {any[]} */
    const cols = t.columns;
    const pk = t.primary_key?.[0] ?? cols[0]?.name ?? 'id';
    const first = cols.find((c) => !t.primary_key?.includes(c.name))?.name ?? pk;
    const body = Object.fromEntries(
      cols
        .filter((c) => !c.default && !c.generated && !c.identity)
        .slice(0, 4)
        .map((c) => [c.name, sampleValue(c.type)]),
    );
    const js = (/** @type {string} */ s) => `const { data, error } = await bauta\n  .from('${t.name}')\n  ${s}`;
    const curl = (/** @type {string} */ m, /** @type {string} */ q, /** @type {string} */ b = '') =>
      `curl -X ${m} '${origin}/rest/v1/${t.name}${q}' \\\n  -H "apikey: ${key}"` +
      (b ? ` \\\n  -H "Content-Type: application/json" \\\n  -d '${b}'` : '');
    const view = t.kind === 'view';
    return h(
      'div',
      null,
      h(
        'h2',
        null,
        t.name,
        ' ',
        h('span', { class: 'badge' }, t.kind),
        ' ',
        h(
          'a',
          {
            class: 'button ghost small',
            href: `#/api/~explorer?method=GET&path=${encodeURIComponent(`/rest/v1/${t.name}?select=*&limit=10`)}`,
          },
          icon('play'),
          'Try it',
        ),
      ),
      t.comment ? h('p', null, t.comment) : null,
      t.rls_enabled || view
        ? null
        : h(
            'p',
            { class: 'callout warn' },
            'Row level security is off: anyone with the publishable key can read and change every row.',
          ),
      h(
        'div',
        { class: 'grid-wrap' },
        h(
          'table',
          { class: 'grid compact' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Column', 'Type', 'Required', 'Default', 'Description'].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            cols.map((c) =>
              h(
                'tr',
                null,
                h('td', null, h('code', null, c.name)),
                h('td', null, c.type),
                h('td', null, c.nullable || c.default || c.identity || c.generated ? '' : 'yes'),
                h('td', null, c.default ? h('code', null, c.default) : ''),
                h('td', null, c.comment ?? ''),
              ),
            ),
          ),
        ),
      ),
      lang === 'js'
        ? [
            example('Read rows', js(`.select('*')\n  .limit(10)`)),
            example(
              'Filter',
              js(
                `.select('${cols
                  .slice(0, 3)
                  .map((c) => c.name)
                  .join(', ')}')\n  .eq('${first}', 'value')`,
              ),
            ),
            view ? null : example('Insert', js(`.insert(${JSON.stringify(body)})\n  .select()`)),
            view ? null : example('Update', js(`.update({ ${first}: 'new value' })\n  .eq('${pk}', 1)`)),
            view ? null : example('Delete', js(`.delete()\n  .eq('${pk}', 1)`)),
            t.realtime
              ? example(
                  'Listen to changes',
                  `bauta\n  .channel('${t.name}-changes')\n  .on('postgres_changes', { event: '*', schema: 'public', table: '${t.name}' }, (payload) =>\n    console.log(payload),\n  )\n  .subscribe();`,
                )
              : null,
          ]
        : [
            example('Read rows', curl('GET', '?select=*&limit=10')),
            example('Filter', curl('GET', `?${first}=eq.value`)),
            view ? null : example('Insert', curl('POST', '', JSON.stringify(body))),
            view ? null : example('Update', curl('PATCH', `?${pk}=eq.1`, JSON.stringify({ [first]: 'new value' }))),
            view ? null : example('Delete', curl('DELETE', `?${pk}=eq.1`)),
          ],
    );
  };

  /** @param {any} f */
  const fnDoc = (f) => {
    /** @type {any[]} */
    const args = f.args ?? [];
    const sample = JSON.stringify(Object.fromEntries(args.map((a) => [a.name, sampleValue(a.type)])));
    return h(
      'div',
      null,
      h('h2', null, f.name, ' ', h('span', { class: 'badge' }, 'function')),
      h(
        'p',
        { class: 'muted' },
        'Arguments: ',
        args.length ? args.map((a) => `${a.name} ${a.type}`).join(', ') : 'none',
      ),
      lang === 'js'
        ? example('Call', `const { data, error } = await bauta.rpc('${f.name}', ${sample});`)
        : example(
            'Call',
            `curl -X POST '${origin}/rest/v1/rpc/${f.name}' \\\n  -H "apikey: ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '${sample}'`,
          ),
    );
  };

  // Sign-in methods turned on, for the Auth page (best effort: the page works without them).
  /** @type {Record<string, boolean>} */
  const enabled =
    selected === 'auth'
      ? await fetch(`${origin}/auth/v1/settings`, { headers: { apikey: key } })
          .then((r) => (r.ok ? r.json() : { external: {} }))
          .then((j) => j.external ?? {})
          .catch(() => ({}))
      : {};
  const authPage = () => authDoc({ origin, key, lang, enabled });
  const usersPage = () => usersDoc({ origin, lang });

  const [kind, name] = selected.split(/:(.*)/s);
  const doc =
    kind === 'table' ? tables.find((t) => t.name === name) : kind === 'rpc' ? fns.find((f) => f.name === name) : null;
  const intro = h(
    'div',
    null,
    h('h2', null, 'Introduction'),
    h(
      'p',
      null,
      'Every table, view and function in the public schema is an API endpoint. These pages are generated from your database and change with it.',
    ),
    example(
      'Install and connect',
      `npm install @bauta/client\n\nimport { createClient } from '@bauta/client';\nconst bauta = createClient('${origin}', '${key}');`,
    ),
    h(
      'p',
      null,
      'Send the publishable key as the apikey header; signed-in users add their access token as a Bearer token. Errors come back as JSON with code, message and request_id.',
    ),
  );
  /** @param {string} t @param {string} label */
  const navLink = (t, label) => h('a', { href: link(t), class: selected === t ? 'active' : '' }, label);

  return h(
    'div',
    null,
    pageHeader(
      'API',
      h(
        'div',
        { class: 'toolbar' },
        h('a', { class: ['button', lang === 'js' ? 'secondary' : 'ghost'], href: link(selected, 'js') }, 'JavaScript'),
        h('a', { class: ['button', lang === 'curl' ? 'secondary' : 'ghost'], href: link(selected, 'curl') }, 'curl'),
        h(
          'a',
          { class: 'button ghost', href: '/openapi.json', target: '_blank', rel: 'noopener noreferrer' },
          'OpenAPI document',
        ),
      ),
      'Documentation generated from your schema',
    ),
    apiTabs('docs'),
    h(
      'div',
      { class: 'docs-layout' },
      h(
        'nav',
        { class: 'docs-nav', 'aria-label': 'API resources' },
        navLink('intro', 'Introduction'),
        navLink('auth', 'Authentication'),
        navLink('users', 'User management'),
        h('h4', null, 'Tables and views'),
        tables.length ? tables.map((t) => navLink(`table:${t.name}`, t.name)) : h('p', { class: 'fine' }, 'None yet'),
        h('h4', null, 'Functions'),
        fns.length ? fns.map((f) => navLink(`rpc:${f.name}`, f.name)) : h('p', { class: 'fine' }, 'None'),
      ),
      h(
        'div',
        { class: 'card docs-body' },
        doc
          ? kind === 'table'
            ? tableDoc(doc)
            : fnDoc(doc)
          : selected === 'auth'
            ? authPage()
            : selected === 'users'
              ? usersPage()
              : intro,
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- GraphQL

const TYPE_REF = 'kind name ofType { kind name ofType { kind name ofType { kind name } } }';
const INTROSPECT = `query { __schema { queryType { name } mutationType { name } types { kind name description fields { name description args { name type { ${TYPE_REF} } } type { ${TYPE_REF} } } } } }`;
const GQL_KEY = 'bauta.studio.graphql';

/** @param {any} t @returns {string} */
const typeName = (t) =>
  !t ? '' : t.kind === 'NON_NULL' ? `${typeName(t.ofType)}!` : t.kind === 'LIST' ? `[${typeName(t.ofType)}]` : t.name;
/** @param {any} t @returns {string} */
const baseName = (t) => (!t ? '' : (t.name ?? baseName(t.ofType)));

async function graphqlPage() {
  let saved = { query: '', variables: '' };
  try {
    saved = JSON.parse(sessionStorage.getItem(GQL_KEY) ?? 'null') ?? saved;
  } catch {
    /* none */
  }
  const firstTable = (await api.get('/admin/v1/schema').catch(() => ({ tables: [] }))).tables[0]?.name;
  const starter = firstTable
    ? `query {\n  ${firstTable}Collection(first: 10) {\n    edges {\n      node {\n        __typename\n      }\n    }\n  }\n}`
    : '{\n  __typename\n}';
  const query = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { class: 'code', rows: 14, spellcheck: false, 'aria-label': 'GraphQL query' }, saved.query || starter)
  );
  const variables = /** @type {HTMLTextAreaElement} */ (
    h(
      'textarea',
      { class: 'code', rows: 4, spellcheck: false, 'aria-label': 'Variables (JSON)', placeholder: '{ }' },
      saved.variables,
    )
  );
  codeEditorKeys(query);
  codeEditorKeys(variables);
  const result = h('pre', { class: 'gql-result', 'aria-live': 'polite' }, 'Run a query to see the result.');
  const status = h('span', { class: 'fine' });
  const explorer = h('div', { class: 'gql-explorer' }, h('p', { class: 'fine' }, 'Loading the schema…'));

  const run = async () => {
    let vars;
    try {
      vars = variables.value.trim() ? JSON.parse(variables.value) : undefined;
    } catch {
      replace(result, 'Variables must be JSON.');
      return;
    }
    try {
      sessionStorage.setItem(GQL_KEY, JSON.stringify({ query: query.value, variables: variables.value }));
    } catch {
      /* private mode */
    }
    const started = performance.now();
    replace(status, 'Running…');
    try {
      /** @type {Response} */
      const res = await api.request('POST', '/graphql/v1', {
        body: { query: query.value, variables: vars },
        as: 'response',
      });
      const text = await res.text();
      let out = text;
      try {
        out = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* not JSON */
      }
      replace(result, out);
      replace(
        status,
        `HTTP ${res.status} · ${Math.round(performance.now() - started)} ms${api.acting() ? ' · as the user you are acting as' : ''}`,
      );
    } catch (e) {
      replace(result, /** @type {Error} */ (e).message);
      replace(status, '');
    }
  };
  query.addEventListener('keydown', (e) => {
    if (matches('run', e)) {
      e.preventDefault();
      void run();
    }
  });

  // The schema explorer: the root types first, then any type by following a field.
  void (async () => {
    try {
      const r = await api.request('POST', '/graphql/v1', { body: { query: INTROSPECT } });
      if (r.errors?.length) throw new Error(r.errors[0].message);
      /** @type {Map<string, any>} */
      const types = new Map(
        r.data.__schema.types
          .filter((/** @type {any} */ t) => !t.name.startsWith('__'))
          .map((/** @type {any} */ t) => [t.name, t]),
      );
      /** @type {string[]} */
      const roots = [r.data.__schema.queryType?.name, r.data.__schema.mutationType?.name].filter(Boolean);
      /** @param {string} name */
      const show = (name) => {
        const t = types.get(name);
        if (!t) return;
        replace(
          explorer,
          h(
            'div',
            { class: 'toolbar' },
            roots.map((n) =>
              h('button', { class: n === name ? 'secondary small' : 'ghost small', onclick: () => show(n) }, n),
            ),
          ),
          h('h3', null, t.name, ' ', h('span', { class: 'badge' }, t.kind)),
          t.description ? h('p', { class: 'muted' }, t.description) : null,
          t.fields
            ? h(
                'ul',
                { class: 'plain gql-fields' },
                t.fields.map((/** @type {any} */ f) =>
                  h(
                    'li',
                    null,
                    h('code', null, f.name),
                    f.args?.length
                      ? h(
                          'span',
                          { class: 'fine' },
                          `(${f.args.map((/** @type {any} */ a) => `${a.name}: ${typeName(a.type)}`).join(', ')})`,
                        )
                      : null,
                    ': ',
                    types.get(baseName(f.type))?.fields
                      ? h(
                          'a',
                          {
                            href: '#',
                            onclick: (/** @type {Event} */ e) => {
                              e.preventDefault();
                              show(baseName(f.type));
                            },
                          },
                          typeName(f.type),
                        )
                      : h('span', null, typeName(f.type)),
                    f.description ? h('div', { class: 'fine' }, f.description) : null,
                  ),
                ),
              )
            : h('p', { class: 'fine' }, 'A scalar or enum.'),
        );
      };
      show(roots[0]);
    } catch (e) {
      replace(
        explorer,
        h('p', { class: 'fine' }, `The schema explorer needs introspection: ${/** @type {Error} */ (e).message}`),
      );
    }
  })();

  return h(
    'div',
    null,
    pageHeader('API', null, 'Try GraphQL queries against your data'),
    apiTabs('graphql'),
    h(
      'div',
      { class: 'gql-layout' },
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', null, 'Query'), h('button', { onclick: run }, icon('play'), 'Run')),
        query,
        h('details', null, h('summary', null, 'Variables'), variables),
        h(
          'p',
          { class: 'fine' },
          `${shortcutLabel('run')} runs the query. Queries use your Studio credential, or the user you are acting as.`,
        ),
      ),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', null, 'Result'), status), result),
      h('div', { class: 'card' }, h('h2', null, 'Schema'), explorer),
    ),
  );
}

// ---------------------------------------------------------------------------- event webhooks

/** Create or edit an event webhook. @param {any} hook @param {string[]} known event names seen so far */
async function editWebhook(hook, known = []) {
  const v = await formDialog(
    hook ? `Edit ${hook.name}` : 'New event webhook',
    [
      { name: 'name', label: 'Name', required: true, value: hook?.name },
      {
        name: 'url',
        label: 'Endpoint URL',
        required: true,
        type: 'url',
        value: hook?.url,
        placeholder: 'https://example.com/bauta-events',
      },
      {
        name: 'events',
        label: 'Events',
        required: true,
        value: hook?.events.join(', ') ?? '*',
        hint: `Comma-separated: an event name, a group such as member.* or api_key.*, or * for every event.${known.length ? ` Seen so far: ${known.slice(0, 12).join(', ')}${known.length > 12 ? '…' : ''}` : ''}`,
      },
      { name: 'enabled', label: 'Enabled', type: 'checkbox', value: hook ? hook.enabled : true },
    ],
    hook ? 'Save' : 'Create webhook',
  );
  if (!v) return;
  const body = {
    ...v,
    events: String(v.events)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
  try {
    if (hook) {
      await api.patch(`/admin/v1/project-webhooks/${hook.id}`, body);
      toast('Saved');
    } else {
      const created = await api.post('/admin/v1/project-webhooks', body);
      await showOnce(
        'Signing secret',
        created.secret,
        'Copy it now: it is shown only once. Your endpoint checks the webhook-signature header with it.',
      );
    }
    refresh();
  } catch (e) {
    reportError(e);
  }
}

/** @param {any} hook */
async function testWebhook(hook) {
  try {
    const r = await api.post(`/admin/v1/project-webhooks/${hook.id}/test`);
    toast(r.ok ? `Delivered: HTTP ${r.status} in ${r.duration_ms} ms` : `Failed: ${r.error}`, r.ok ? 'ok' : 'error');
  } catch (e) {
    reportError(e);
  }
}

/** @param {any} hook @param {any} d */
async function redeliverWebhook(hook, d) {
  try {
    await api.post(`/admin/v1/project-webhooks/${hook.id}/deliveries/${d.id}/redeliver`);
    toast('Queued again');
  } catch (e) {
    reportError(e);
  }
}

/** @param {any} hook */
async function rotateWebhookSecret(hook) {
  if (
    !(await confirmDialog(`Replace the signing secret of ${hook.name}? The old one stops working at once.`, 'Replace'))
  )
    return;
  try {
    const r = await api.post(`/admin/v1/project-webhooks/${hook.id}/rotate-secret`);
    await showOnce('New signing secret', r.secret, 'Copy it now and update your endpoint: it is shown only once.');
  } catch (e) {
    reportError(e);
  }
}

/** @param {any} hook @param {() => void} [after] */
async function removeWebhook(hook, after = refresh) {
  if (!(await confirmDialog(`Delete the webhook ${hook.name} and its delivery log?`))) return;
  try {
    await api.del(`/admin/v1/project-webhooks/${hook.id}`);
    after();
  } catch (e) {
    reportError(e);
  }
}

/**
 * One event webhook endpoint (#/api/~webhooks/<id>, gap 482/518): its settings, the last 7 days,
 * and its deliveries (?status=failed|pending|delivered), each with its payload and a redeliver.
 * @param {string} id
 */
async function webhookPage(id) {
  const status = new URLSearchParams(location.hash.split('?')[1] ?? '').get('status') ?? '';
  const [hook, list] = await Promise.all([
    api.get(`/admin/v1/project-webhooks/${encodeURIComponent(id)}`),
    api.get(`/admin/v1/project-webhooks/${encodeURIComponent(id)}/deliveries`, {
      limit: 100,
      ...(status && { status }),
    }),
  ]);
  const canWrite = api.can('webhooks:write');
  const self = `#/api/~webhooks/${hook.id}`;
  /** @type {any[]} */
  const items = list.items;
  const filter = h(
    'nav',
    { class: 'tabs', 'aria-label': 'Delivery status' },
    [
      ['', 'All'],
      ['failed', 'Failed'],
      ['pending', 'Pending'],
      ['delivered', 'Delivered'],
    ].map(([v, label]) =>
      h(
        'a',
        {
          href: v ? `${self}?status=${v}` : self,
          class: ['tab', v === status && 'active'],
          'aria-current': v === status ? 'page' : null,
        },
        label,
      ),
    ),
  );
  return h(
    'div',
    { 'data-webhook': hook.id },
    pageHeader(
      hook.name,
      canWrite
        ? [
            h('button', { class: 'secondary', onclick: () => testWebhook(hook).then(refresh) }, 'Send test'),
            h('button', { class: 'secondary', onclick: () => editWebhook(hook) }, 'Edit'),
            h('button', { class: 'secondary', onclick: () => rotateWebhookSecret(hook) }, 'New secret'),
            h(
              'button',
              {
                class: 'danger',
                onclick: () =>
                  removeWebhook(hook, () => {
                    location.hash = '#/api/~events';
                  }),
              },
              'Delete',
            ),
          ]
        : null,
      'Event webhook',
    ),
    apiTabs('events'),
    h('p', null, h('a', { href: '#/api/~events' }, '← All event webhooks')),
    h(
      'div',
      { class: 'card' },
      h(
        'dl',
        { class: 'kv' },
        ...[
          ['Endpoint', h('code', null, hook.url)],
          ['Events', hook.events.map((/** @type {string} */ e) => h('code', { class: 'tag' }, e))],
          ['State', hook.enabled ? h('span', { class: 'badge good' }, 'on') : h('span', { class: 'badge' }, 'off')],
          [
            'Last 7 days',
            `${hook.last_7_days?.delivered ?? 0} delivered · ${hook.last_7_days?.failed ?? 0} failed · ${hook.last_7_days?.pending ?? 0} pending`,
          ],
          ['Created', when(hook.created_at)],
        ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
      ),
    ),
    h('h2', null, 'Deliveries'),
    filter,
    items.length
      ? h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'aria-label': 'Deliveries' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['When', 'Event', 'Status', 'Attempts', 'Result', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              items.map((d) =>
                h(
                  'tr',
                  { 'data-delivery': d.id },
                  h('td', null, when(d.created_at)),
                  h(
                    'td',
                    null,
                    h(
                      'details',
                      null,
                      h('summary', null, h('code', null, d.event)),
                      h('pre', { class: 'code' }, JSON.stringify(d.payload, null, 2)),
                    ),
                  ),
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      { class: ['badge', d.status === 'delivered' ? 'good' : d.status === 'failed' ? 'bad' : ''] },
                      d.status,
                    ),
                  ),
                  h('td', null, String(d.attempts)),
                  h('td', { class: 'fine' }, d.last_error ?? (d.last_status ? `HTTP ${d.last_status}` : '')),
                  h(
                    'td',
                    null,
                    canWrite && d.status !== 'pending'
                      ? h(
                          'button',
                          { class: 'ghost small', onclick: () => redeliverWebhook(hook, d).then(refresh) },
                          'Redeliver',
                        )
                      : null,
                  ),
                ),
              ),
            ),
          ),
        )
      : empty(status ? `No ${status} deliveries.` : 'No deliveries yet.'),
  );
}

async function eventsPage() {
  const [hooks, facets] = await Promise.all([
    api.get('/admin/v1/project-webhooks'),
    api.can('audit:read') ? api.get('/sentinel/v1/audit-log/facets').catch(() => ({ actions: [] })) : { actions: [] },
  ]);
  const canWrite = api.can('webhooks:write');
  /** @type {any[]} */
  const items = hooks.items;
  /** @type {string[]} */
  const known = facets.actions.map((/** @type {any} */ a) => a.action);
  if (canWrite) openIfLinked(() => editWebhook(null, known));

  return h(
    'div',
    null,
    pageHeader(
      'API',
      canWrite ? h('button', { onclick: () => editWebhook(null, known) }, icon('plus'), 'New event webhook') : null,
      'Get told about changes to the project',
    ),
    apiTabs('events'),
    h(
      'p',
      { class: 'muted' },
      'Every action in the audit log is also an event: a member invited, a key revoked, a backup restored, a setting changed. Deliveries are signed (Standard Webhooks headers), retried with backoff for about an hour, and never sent to private addresses. For changes to your data, use database webhooks.',
    ),
    items.length === 0
      ? empty('No event webhooks yet.')
      : h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'aria-label': 'Event webhooks' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Name', 'Endpoint', 'Events', 'Last 7 days', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              items.map((w) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('a', { href: `#/api/~webhooks/${w.id}` }, h('strong', null, w.name)),
                    w.enabled ? null : h('span', { class: 'badge' }, 'off'),
                  ),
                  h('td', null, h('code', null, w.url)),
                  h(
                    'td',
                    null,
                    w.events.map((/** @type {string} */ e) => h('code', { class: 'tag' }, e)),
                  ),
                  h(
                    'td',
                    { class: 'fine' },
                    `${w.last_7_days?.delivered ?? 0} delivered · ${w.last_7_days?.failed ?? 0} failed · ${w.last_7_days?.pending ?? 0} pending`,
                  ),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h('a', { class: 'button ghost small', href: `#/api/~webhooks/${w.id}` }, 'Deliveries'),
                    canWrite
                      ? [
                          h('button', { class: 'ghost small', onclick: () => testWebhook(w) }, 'Send test'),
                          h('button', { class: 'ghost small', onclick: () => editWebhook(w, known) }, 'Edit'),
                          h('button', { class: 'ghost small', onclick: () => rotateWebhookSecret(w) }, 'New secret'),
                          h('button', { class: 'ghost small danger', onclick: () => removeWebhook(w) }, 'Delete'),
                        ]
                      : null,
                  ),
                ),
              ),
            ),
          ),
        ),
    h(
      'details',
      { class: 'card' },
      h('summary', null, 'Checking a delivery’s signature'),
      h(
        'pre',
        null,
        `// Node.js: the signature is base64 HMAC-SHA256 of "<webhook-id>.<webhook-timestamp>.<body>"
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, headers, body) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signed = \`\${headers['webhook-id']}.\${headers['webhook-timestamp']}.\${body}\`;
  const expected = 'v1,' + createHmac('sha256', key).update(signed).digest('base64');
  return headers['webhook-signature']
    .split(' ')
    .some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}`,
      ),
    ),
  );
}
