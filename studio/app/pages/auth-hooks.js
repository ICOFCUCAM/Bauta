// @ts-check
/**
 * Authentication → Hooks: pick a hook, then point it at a Postgres function or an HTTPS endpoint
 * (signed with the hook secret). Saved as runtime settings (AUTH_HOOK_*), so a change applies at
 * once, on every server, and is in the audit log. #/auth/~hooks?hook=<id> opens one hook's form.
 */
import { api } from '../api.js';
import { copyText, formDialog, h, icon, pageHeader, toast } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { authTabs } from './auth-security.js';

/**
 * The hooks BautaBase calls, in the order they run, with the SQL template that implements each.
 * @type {{ id: string; key: string; label: string; what: string; template?: string }[]}
 */
export const AUTH_HOOKS = [
  {
    id: 'before_user_created',
    key: 'AUTH_HOOK_BEFORE_USER_CREATED',
    label: 'Before user created',
    what: 'Allow or refuse a new account before it is created.',
    template: 'hook-before-user-created',
  },
  {
    id: 'before_user_login',
    key: 'AUTH_HOOK_BEFORE_USER_LOGIN',
    label: 'Before user login',
    what: 'Allow or refuse a sign-in after the credentials are checked.',
  },
  {
    id: 'custom_access_token',
    key: 'AUTH_HOOK_CUSTOM_ACCESS_TOKEN',
    label: 'Custom access token',
    what: 'Add or change claims in every access token.',
    template: 'hook-custom-claims',
  },
  {
    id: 'password_verification_attempt',
    key: 'AUTH_HOOK_PASSWORD_VERIFICATION_ATTEMPT',
    label: 'Password verification attempt',
    what: 'Told of every password check; can refuse and sign the user out.',
    template: 'hook-password-verification',
  },
  {
    id: 'mfa_verification_attempt',
    key: 'AUTH_HOOK_MFA_VERIFICATION_ATTEMPT',
    label: 'MFA verification attempt',
    what: 'Told of every MFA code check; can refuse.',
    template: 'hook-mfa-verification',
  },
  {
    id: 'send_email',
    key: 'AUTH_HOOK_SEND_EMAIL',
    label: 'Send email',
    what: 'Send auth emails yourself instead of through SMTP.',
    template: 'hook-send-email',
  },
  {
    id: 'send_sms',
    key: 'AUTH_HOOK_SEND_SMS',
    label: 'Send SMS',
    what: 'Send one-time codes by SMS (or WhatsApp) yourself instead of through the SMS provider.',
    template: 'hook-send-sms',
  },
];

const FN = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
const KINDS = ['Postgres function', 'HTTPS endpoint'];

/** A random signing secret (32 bytes, base64url), made in the browser. */
function newSecret() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Configure one hook: Postgres function or HTTPS endpoint (with the shared signing secret).
 * @param {(typeof AUTH_HOOKS)[number]} hook @param {string} current @param {boolean} secretSet
 */
async function configure(hook, current, secretSet) {
  const kind = await formDialog(
    hook.label,
    [
      {
        name: 'kind',
        label: 'Run',
        type: 'select',
        options: KINDS,
        value: /^https?:/.test(current) ? KINDS[1] : KINDS[0],
        hint: 'A function in this database (no network round trip), or your own endpoint.',
      },
    ],
    'Next',
    { intro: hook.what },
  );
  if (!kind) return;
  /** @type {Record<string, unknown>} */
  const values = {};
  if (kind.kind === KINDS[0]) {
    /** @type {any[]} */
    const fns = await api.get('/admin/v1/database/functions').catch(() => []);
    const suggestions = fns
      .filter((f) => /jsonb/.test(f.args ?? '') && /jsonb/.test(f.returns ?? '') && !/^(auth|bauta|pg_)/.test(f.schema))
      .map((f) => ({ value: `${f.schema}.${f.name}`, label: `${f.schema}.${f.name}(${f.args})` }));
    const r = await formDialog(
      `${hook.label}: Postgres function`,
      [
        {
          name: 'target',
          label: 'Function (schema.name, takes and returns jsonb)',
          value: FN.test(current) ? current : '',
          placeholder: hook.template ? `public.${hook.id}_hook` : 'public.my_hook',
          required: true,
          suggestions,
        },
      ],
      'Save hook',
      {
        intro: hook.template
          ? 'No function yet? Open the SQL template for this hook, run it, then come back.'
          : undefined,
        validate: (v) => (FN.test(String(v.target).trim()) ? undefined : 'Write it as schema.function_name'),
      },
    );
    if (!r) return;
    values[hook.key] = String(r.target).trim();
  } else {
    const r = await formDialog(
      `${hook.label}: HTTPS endpoint`,
      [
        {
          name: 'target',
          label: 'Endpoint URL',
          type: 'url',
          value: /^https?:/.test(current) ? current : '',
          placeholder: 'https://hooks.example.com/auth',
          required: true,
        },
        {
          name: 'secret',
          label: secretSet ? 'Signing secret (leave empty to keep the current one)' : 'Signing secret',
          type: 'password',
          hint: 'Shared by all HTTP auth hooks; at least 24 characters. Leave empty to have one made for you.',
        },
      ],
      'Save hook',
      {
        intro:
          'Requests carry webhook-id, webhook-timestamp and webhook-signature (v1, HMAC-SHA256 of id.timestamp.body) headers; check the signature before trusting the body.',
        validate: (v) => {
          if (!/^https?:\/\//.test(String(v.target).trim())) return 'Use an https:// URL';
          if (v.secret && String(v.secret).length < 24) return 'The secret needs at least 24 characters';
          return undefined;
        },
      },
    );
    if (!r) return;
    values[hook.key] = String(r.target).trim();
    if (r.secret) values.AUTH_HOOK_SECRET = r.secret;
    else if (!secretSet) values.AUTH_HOOK_SECRET = newSecret();
  }
  try {
    await api.patch('/admin/v1/settings', { values });
    toast(`${hook.label} hook saved`);
    // A secret made here is shown once, so the endpoint can verify requests.
    if (typeof values.AUTH_HOOK_SECRET === 'string' && kind.kind === KINDS[1])
      await copyText(String(values.AUTH_HOOK_SECRET), 'Signing secret copied');
  } catch (e) {
    reportError(e);
  }
  refresh();
}

/** @param {(typeof AUTH_HOOKS)[number]} hook */
async function turnOff(hook) {
  try {
    await api.patch('/admin/v1/settings', { values: { [hook.key]: '' } });
    toast(`${hook.label} hook turned off`);
  } catch (e) {
    reportError(e);
  }
  refresh();
}

export async function authHooksPage() {
  const data = await api.get('/admin/v1/settings?section=auth.hooks');
  /** @type {Record<string, any>} */
  const byKey = Object.fromEntries(
    data.sections.flatMap((/** @type {any} */ s) => s.settings).map((/** @type {any} */ x) => [x.key, x]),
  );
  const secretSet = Boolean(byKey.AUTH_HOOK_SECRET?.is_set);
  const editable = Boolean(data.editable);
  const valueOf = (/** @type {string} */ key) => String(byKey[key]?.value ?? '');
  const open = (/** @type {(typeof AUTH_HOOKS)[number]} */ hk) => () => configure(hk, valueOf(hk.key), secretSet);

  const pick = async () => {
    const r = await formDialog(
      'Add a hook',
      [
        {
          name: 'hook',
          label: 'Hook',
          type: 'select',
          options: AUTH_HOOKS.map((x) => x.label),
        },
      ],
      'Next',
    );
    const hk = r && AUTH_HOOKS.find((x) => x.label === r.hook);
    if (hk) await open(hk)();
  };

  // #/auth/~hooks?hook=send_sms opens that hook's form; ?new=true opens the picker.
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const linked = AUTH_HOOKS.find((x) => x.id === q.get('hook'));
  if (editable && (linked || q.get('new') === 'true')) {
    window.history.replaceState(window.history.state, '', `${location.pathname}${location.search}#/auth/~hooks`);
    setTimeout(() => void (linked ? open(linked)() : pick()), 0);
  }

  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Authentication',
      editable ? [h('button', { onclick: pick }, icon('plus'), ' Add hook')] : [],
      'Users, sign-in methods and the rules they follow.',
    ),
    authTabs('hooks'),
    editable
      ? null
      : h(
          'p',
          { class: 'callout warn' },
          'Settings are managed in the environment on this installation (SETTINGS_EDITABLE=false): set AUTH_HOOK_* there.',
        ),
    h(
      'div',
      { class: 'grid-wrap' },
      h(
        'table',
        { class: 'grid', 'data-part': 'hooks' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            ['Hook', 'Runs', 'Source', ''].map((x) => h('th', null, x)),
          ),
        ),
        h(
          'tbody',
          null,
          AUTH_HOOKS.map((hk) => {
            const v = valueOf(hk.key);
            const s = byKey[hk.key];
            return h(
              'tr',
              { 'data-hook': hk.id },
              h('td', null, h('strong', null, hk.label), h('div', { class: 'fine' }, hk.what)),
              h(
                'td',
                null,
                v
                  ? [
                      h('span', { class: 'badge good' }, /^https?:/.test(v) ? 'HTTPS' : 'Postgres'),
                      ' ',
                      h('code', null, v),
                    ]
                  : h('span', { class: 'badge' }, 'off'),
              ),
              h('td', { class: 'fine' }, s?.source ?? ''),
              h(
                'td',
                { class: 'actions' },
                hk.template
                  ? h('a', { class: 'button secondary small', href: `#/sql?template=${hk.template}` }, 'SQL template')
                  : null,
                editable
                  ? h(
                      'a',
                      { class: 'button secondary small', href: `#/auth/~hooks?hook=${hk.id}` },
                      v ? 'Change' : 'Set up',
                    )
                  : null,
                editable && v
                  ? h('button', { class: 'secondary small', onclick: () => turnOff(hk) }, 'Turn off')
                  : null,
              ),
            );
          }),
        ),
      ),
    ),
    h(
      'p',
      { class: 'fine' },
      `HTTP hook signing secret: ${secretSet ? 'set' : 'not set'}. Hooks have a 5-second time limit; a hook that fails or returns {"error": {...}} stops the action.`,
    ),
  );
}
