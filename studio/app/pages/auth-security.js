// @ts-check
/**
 * Authentication → Sign-in security and Email templates (design 11): signing keys with rotation,
 * trusted third-party issuers, hooks and CAPTCHA status, and the auth email templates.
 */
import { api } from '../api.js';
import { confirmDialog, empty, h, icon, pageHeader, replace, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/** Tabs shared by the Authentication pages. @param {'users' | 'security' | 'templates'} active */
export function authTabs(active) {
  /** @type {[string, string, string][]} */
  const tabs = [
    ['users', 'Users', '#/auth'],
    ['security', 'Sign-in security', '#/auth/~security'],
    ['templates', 'Email templates', '#/auth/~templates'],
  ];
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'Authentication' },
    tabs.map(([id, label, href]) =>
      h('a', { href, class: ['tab', id === active && 'active'], 'aria-current': id === active ? 'page' : null }, label),
    ),
  );
}

/** @param {string[]} params */
export async function authAdminPage(params) {
  return params[0] === 'templates' ? templatesPage() : securityPage();
}

async function securityPage() {
  const [overview, keys] = await Promise.all([
    api.get('/admin/v1/auth/security'),
    api.get('/admin/v1/auth/signing-keys'),
  ]);
  /** @param {() => Promise<unknown>} fn @param {string} message */
  const act = (fn, message) => async () => {
    try {
      await fn();
      toast(message);
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const statusBadge = (/** @type {string} */ s) =>
    h(
      'span',
      { class: ['badge', s === 'current' ? 'good' : s === 'revoked' ? 'bad' : s === 'standby' ? 'accent' : ''] },
      s,
    );

  const keyTable = keys.length
    ? h(
        'div',
        { class: 'grid-wrap' },
        h(
          'table',
          { class: 'grid' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ['Key id', 'Algorithm', 'State', 'Created', 'Active since', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            keys.map((/** @type {any} */ k) =>
              h(
                'tr',
                null,
                h('td', null, h('code', null, k.kid)),
                h('td', null, k.algorithm),
                h('td', null, statusBadge(k.status)),
                h('td', null, when(k.created_at)),
                h('td', null, k.activated_at ? when(k.activated_at) : '—'),
                h(
                  'td',
                  { class: 'row-actions' },
                  k.status === 'standby' || k.status === 'previous'
                    ? h(
                        'button',
                        {
                          class: 'secondary small',
                          onclick: act(
                            () => api.post(`/admin/v1/auth/signing-keys/${k.kid}/activate`),
                            'Signing key activated',
                          ),
                        },
                        'Use for signing',
                      )
                    : null,
                  k.status === 'standby' || k.status === 'previous'
                    ? h(
                        'button',
                        {
                          class: 'danger-ghost small',
                          onclick: async () => {
                            if (
                              await confirmDialog(
                                `Revoke key ${k.kid.slice(0, 8)}…? Access tokens it signed stop working at once; their users sign in again.`,
                                'Revoke key',
                              )
                            )
                              await act(() => api.post(`/admin/v1/auth/signing-keys/${k.kid}/revoke`), 'Key revoked')();
                          },
                        },
                        'Revoke',
                      )
                    : null,
                ),
              ),
            ),
          ),
        ),
      )
    : empty('No signing keys: access tokens are signed with the shared secret (HS256).');

  const hooks = overview.hooks;
  const yes = (/** @type {unknown} */ on, /** @type {string} */ text = 'on') =>
    on ? h('span', { class: 'badge good' }, text) : h('span', { class: 'badge' }, 'off');

  return h(
    'div',
    null,
    pageHeader(
      'Authentication',
      [
        overview.signing.mode === 'asymmetric'
          ? h(
              'button',
              {
                class: 'secondary',
                onclick: async () => {
                  if (
                    await confirmDialog(
                      'Go back to signing with the shared secret? Existing signing keys keep verifying until revoked.',
                      'Use shared secret',
                    )
                  )
                    await act(
                      () => api.post('/admin/v1/auth/signing-keys/deactivate'),
                      'Signing with the shared secret',
                    )();
                },
              },
              'Use the shared secret',
            )
          : null,
        h(
          'button',
          {
            onclick: act(
              () => api.post('/admin/v1/auth/signing-keys', { algorithm: 'ES256' }),
              'Standby key created (ES256)',
            ),
          },
          icon('plus'),
          'New signing key',
        ),
      ],
      'How access tokens are signed and verified, and what runs during sign-in',
    ),
    authTabs('security'),
    h(
      'div',
      { class: 'stats compact' },
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'stat-value' }, overview.signing.algorithm),
        h('div', { class: 'stat-label' }, overview.signing.mode === 'asymmetric' ? 'signing key' : 'shared secret'),
      ),
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'stat-value' }, String(overview.third_party_issuers.length)),
        h('div', { class: 'stat-label' }, 'trusted issuers'),
      ),
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'stat-value' }, overview.hooks.captcha ?? 'off'),
        h('div', { class: 'stat-label' }, 'CAPTCHA'),
      ),
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'stat-value' }, `${Math.round(overview.access_token_ttl_seconds / 60)} min`),
        h('div', { class: 'stat-label' }, 'access token lifetime'),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Signing keys'),
      h(
        'p',
        { class: 'muted' },
        'Rotate without signing anyone out: create a key (it is published right away), use it for signing, and revoke the previous one once its tokens have expired. Verifiers read public keys from ',
        h('code', null, overview.jwks_url),
        '.',
      ),
      keyTable,
    ),
    h(
      'section',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Third-party sign-in'),
        overview.third_party_issuers.length
          ? h(
              'ul',
              { class: 'plain' },
              overview.third_party_issuers.map((/** @type {any} */ i) =>
                h(
                  'li',
                  null,
                  h('code', null, i.issuer),
                  i.audience ? h('span', { class: 'muted' }, ` · audience ${i.audience}`) : null,
                ),
              ),
            )
          : h(
              'p',
              { class: 'muted' },
              'None. Trust Clerk, Auth0, Firebase and other providers with AUTH_THIRD_PARTY_ISSUERS.',
            ),
        h(
          'p',
          { class: 'fine' },
          'Their tokens are always signed-in users (role authenticated), never privileged roles.',
        ),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Hooks and CAPTCHA'),
        h(
          'table',
          { class: 'kv' },
          h('tr', null, h('th', null, 'Before user created'), h('td', null, yes(hooks.before_user_created))),
          h('tr', null, h('th', null, 'Before user login'), h('td', null, yes(hooks.before_user_login))),
          h('tr', null, h('th', null, 'Send email'), h('td', null, yes(hooks.send_email))),
          h('tr', null, h('th', null, 'CAPTCHA'), h('td', null, yes(hooks.captcha, hooks.captcha ?? ''))),
          h(
            'tr',
            null,
            h('th', null, 'Session revocation'),
            h('td', null, h('span', { class: 'badge good' }, 'instant')),
          ),
        ),
        h('p', { class: 'fine' }, 'Hooks and CAPTCHA are configured with AUTH_HOOK_* and AUTH_CAPTCHA_* settings.'),
      ),
    ),
  );
}

async function templatesPage() {
  const data = await api.get('/admin/v1/auth/email-templates');
  const kind = new URLSearchParams(location.hash.split('?')[1] ?? '').get('kind') ?? 'signup';
  const t = data.templates.find((/** @type {any} */ x) => x.kind === kind) ?? data.templates[0];
  const labels = /** @type {Record<string, string>} */ ({
    signup: 'Confirm sign-up',
    magiclink: 'Magic link',
    recovery: 'Reset password',
    invite: 'Invitation',
    email_change: 'Change email',
  });
  const subject = /** @type {HTMLInputElement} */ (
    h('input', { value: t.subject, 'aria-label': 'Subject', oninput: () => schedule() })
  );
  const html = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { rows: 12, 'aria-label': 'HTML', class: 'mono', oninput: () => schedule() }, t.html)
  );
  const text = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { rows: 6, 'aria-label': 'Plain text', class: 'mono', oninput: () => schedule() }, t.text_body)
  );
  const preview = /** @type {HTMLIFrameElement} */ (
    h('iframe', { class: 'mail-preview', title: 'Preview', sandbox: '' })
  );
  const previewSubject = h('div', { class: 'mail-subject' });
  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(renderPreview, 300);
  };
  async function renderPreview() {
    try {
      const m = await api.post(`/admin/v1/auth/email-templates/${t.kind}/preview`, {
        subject: subject.value,
        html: html.value,
        text_body: text.value,
        frame: true,
      });
      replace(previewSubject, h('strong', null, 'Subject: '), m.subject);
      // A sandboxed frame without scripts, loaded from a single-use URL whose own policy allows the
      // email's inline styles and nothing else.
      preview.src = m.frame_url;
    } catch (e) {
      replace(previewSubject, h('span', { class: 'error-text' }, /** @type {Error} */ (e).message));
    }
  }
  void renderPreview();

  return h(
    'div',
    null,
    pageHeader(
      'Authentication',
      [
        t.custom
          ? h(
              'button',
              {
                class: 'secondary',
                onclick: async () => {
                  if (await confirmDialog(`Go back to the built-in "${labels[t.kind]}" email?`, 'Reset'))
                    try {
                      await api.del(`/admin/v1/auth/email-templates/${t.kind}`);
                      toast('Template reset');
                      await refresh();
                    } catch (e) {
                      reportError(e);
                    }
                },
              },
              'Reset to built-in',
            )
          : null,
        h(
          'button',
          {
            onclick: async () => {
              try {
                await api.put(`/admin/v1/auth/email-templates/${t.kind}`, {
                  subject: subject.value,
                  html: html.value,
                  text_body: text.value,
                });
                toast('Template saved');
                await refresh();
              } catch (e) {
                reportError(e);
              }
            },
          },
          'Save template',
        ),
      ],
      data.delivered_by === 'smtp'
        ? 'Emails are sent over SMTP with these templates'
        : 'Emails are delivered by your send-email hook',
    ),
    authTabs('templates'),
    h(
      'div',
      { class: 'chips', role: 'tablist', 'aria-label': 'Email' },
      data.templates.map((/** @type {any} */ x) =>
        h(
          'a',
          { class: ['chip', x.kind === t.kind && 'active'], href: `#/auth/~templates?kind=${x.kind}` },
          labels[x.kind],
          x.custom ? ' · custom' : '',
        ),
      ),
    ),
    h(
      'section',
      { class: 'template-editor' },
      h(
        'div',
        { class: 'stack' },
        h('label', { class: 'stack' }, h('span', null, 'Subject'), subject),
        h('label', { class: 'stack' }, h('span', null, 'HTML'), html),
        h('label', { class: 'stack' }, h('span', null, 'Plain text'), text),
        h(
          'p',
          { class: 'fine' },
          'Variables: ',
          data.variables.map((/** @type {string} */ v, /** @type {number} */ i) => [
            i ? ', ' : '',
            h('code', null, `{{ .${v} }}`),
          ]),
          '. Values are escaped in HTML. Every template must include the link or the code.',
        ),
      ),
      h('div', { class: 'stack' }, h('span', { class: 'fine' }, 'Preview with sample values'), previewSubject, preview),
    ),
  );
}
