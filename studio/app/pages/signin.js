// @ts-check
import { api, ApiError, COOKIE_SESSION } from '../api.js';
import { h, icon, replace, toast } from '../dom.js';

/**
 * Signing in to Studio: team members with email, password and TOTP; or an access token / the
 * service key. Also accepting an invitation and setting up MFA.
 */

/** @param {HTMLElement} root @param {...any} children */
function card(root, ...children) {
  replace(
    root,
    h(
      'main',
      { class: 'login login-split' },
      // What this is, beside the form; hidden on narrow screens.
      h(
        'aside',
        { class: 'login-brand', 'aria-hidden': 'true' },
        h('div', { class: 'brand big' }, h('span', { class: 'logo' }, icon('shield')), 'BautaBase'),
        h(
          'div',
          { class: 'login-pitch' },
          h('h2', null, 'Your backend, on your own server.'),
          h(
            'ul',
            null,
            [
              ['database', 'PostgreSQL, Auth, Storage, Realtime and Edge Functions'],
              ['shield', 'Sentinel watches every request and blocks attacks'],
              ['clipboard', 'Every administrative action in a signed audit log'],
            ].map(([ic, t]) => h('li', null, icon(/** @type {any} */ (ic)), t)),
          ),
        ),
        h('p', { class: 'login-foot' }, location.host),
      ),
      h(
        'div',
        { class: 'login-side' },
        h(
          'div',
          { class: 'card login-card' },
          h('div', { class: 'brand big' }, h('span', { class: 'logo' }, icon('shield')), 'BautaBase Studio'),
          ...children,
        ),
      ),
    ),
  );
  /** @type {HTMLElement | null} */ (root.querySelector('input'))?.focus();
}

/** @param {unknown} e */
const message = (e) => (e instanceof ApiError ? e.message : `Could not connect: ${/** @type {Error} */ (e).message}`);

/**
 * @param {HTMLElement} root
 * @param {() => Promise<void>} done  called once signed in
 * @param {{ error?: string; email?: string; mode?: 'email' | 'key'; notice?: string }} [opts]
 */
export function signInScreen(root, done, opts = {}) {
  const err = h('p', { class: 'error', role: 'alert' }, opts.error ?? '');
  const fail = (/** @type {unknown} */ e) => replace(err, message(e));

  if (opts.mode === 'key') {
    const key = /** @type {HTMLInputElement} */ (
      h('input', {
        type: 'password',
        name: 'key',
        placeholder: 'stp_pat_… or eyJhbGciOi…',
        autocomplete: 'off',
        required: true,
        'aria-label': 'Access token or service role key',
      })
    );
    card(
      root,
      h(
        'form',
        {
          class: 'stack',
          onsubmit: async (/** @type {Event} */ e) => {
            e.preventDefault();
            api.save(key.value.trim());
            try {
              // In the audit log; a service-key sign-in is also flagged as a security event.
              await api.post('/admin/v1/me/sign-in', {});
              await done();
            } catch (x) {
              api.clear();
              replace(
                err,
                x instanceof ApiError && (x.status === 401 || x.status === 403)
                  ? x.code === 'service_key_interactive_disabled'
                    ? message(x)
                    : 'That is not a valid access token or service_role key.'
                  : message(x),
              );
            }
          },
        },
        h(
          'p',
          { class: 'muted' },
          'Sign in with an access token, or the project’s service_role key for emergencies (',
          h('code', null, 'npm run keys'),
          ').',
        ),
        key,
        err,
        h('button', { type: 'submit' }, 'Sign in'),
        h(
          'button',
          { type: 'button', class: 'ghost', onclick: () => signInScreen(root, done, { mode: 'email' }) },
          'Sign in with email instead',
        ),
        h(
          'p',
          { class: 'fine' },
          'The key stays in this browser tab only and is cleared when you close it. Use Studio only on trusted devices.',
        ),
      ),
    );
    return;
  }

  const email = /** @type {HTMLInputElement} */ (
    h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true, value: opts.email ?? '' })
  );
  const password = /** @type {HTMLInputElement} */ (
    h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true })
  );
  const sso = h('div', { class: 'stack' });
  card(
    root,
    h(
      'form',
      {
        class: 'form',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          try {
            // The session comes back as an HttpOnly cookie, never into this page's scripts.
            const r = await api.request('POST', '/admin/v1/session', {
              body: { email: email.value, password: password.value },
              headers: { 'x-bauta-studio': 'cookie' },
              anonymous: true,
            });
            api.save(r.access_token ?? COOKIE_SESSION);
            if (r.mfa === 'pending') return codeScreen(root, done);
            if (r.mfa === 'setup') return mfaSetupScreen(root, done, true);
            await done();
          } catch (x) {
            api.clear();
            fail(x);
          }
        },
      },
      opts.notice ? h('p', { class: 'callout' }, opts.notice) : null,
      h('label', null, h('span', null, 'Email'), email),
      h('label', null, h('span', null, 'Password'), password),
      err,
      h('button', { type: 'submit' }, 'Sign in'),
      h(
        'button',
        { type: 'button', class: 'ghost', onclick: () => forgotScreen(root, done, email.value) },
        'Forgot your password?',
      ),
      sso,
      h(
        'button',
        { type: 'button', class: 'ghost', onclick: () => signInScreen(root, done, { mode: 'key' }) },
        'Use an access token or the service key',
      ),
    ),
  );
  // Single sign-on, when the project has it: a plain link, so the browser follows the redirects.
  api
    .request('GET', '/admin/v1/session/options', { anonymous: true })
    .then((/** @type {any} */ o) => {
      if (o?.sso)
        replace(
          sso,
          h('a', { class: 'button secondary', href: '/admin/v1/session/sso' }, o.sso.label),
          h('p', { class: 'fine' }, `For ${o.sso.domains.join(', ')} accounts.`),
        );
    })
    .catch(() => {});
}

/** Forgot password: ask for a reset link by email. @param {HTMLElement} root @param {() => Promise<void>} done @param {string} prefill */
function forgotScreen(root, done, prefill) {
  const email = /** @type {HTMLInputElement} */ (
    h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true, value: prefill })
  );
  const err = h('p', { class: 'error', role: 'alert' });
  card(
    root,
    h(
      'form',
      {
        class: 'form',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          try {
            await api.request('POST', '/admin/v1/session/reset', { body: { email: email.value }, anonymous: true });
            signInScreen(root, done, {
              email: email.value,
              notice: 'If that email belongs to a member, a reset link is on its way. It works once, for an hour.',
            });
          } catch (x) {
            replace(err, message(x));
          }
        },
      },
      h('h2', null, 'Reset your password'),
      h(
        'p',
        { class: 'muted' },
        'We’ll email you a link to choose a new password. Two-factor authentication still applies.',
      ),
      h('label', null, h('span', null, 'Email'), email),
      err,
      h('button', { type: 'submit' }, 'Send reset link'),
      h('button', { type: 'button', class: 'ghost', onclick: () => signInScreen(root, done) }, 'Back to sign in'),
    ),
  );
}

/**
 * Choose a new password from a reset link.
 * @param {HTMLElement} root @param {string} token @param {() => Promise<void>} done
 */
export function resetScreen(root, token, done) {
  const pw = /** @type {HTMLInputElement} */ (
    h('input', { type: 'password', name: 'password', autocomplete: 'new-password', required: true, minlength: 8 })
  );
  const pw2 = /** @type {HTMLInputElement} */ (
    h('input', { type: 'password', name: 'password2', autocomplete: 'new-password', required: true })
  );
  const err = h('p', { class: 'error', role: 'alert' });
  card(
    root,
    h(
      'form',
      {
        class: 'form',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          if (pw.value !== pw2.value) return replace(err, 'The passwords do not match.');
          try {
            const r = await api.request('POST', '/admin/v1/session/reset/complete', {
              body: { token, password: pw.value },
              anonymous: true,
            });
            window.history.replaceState(null, '', location.pathname);
            signInScreen(root, done, { email: r.email, notice: 'Your password is changed. Sign in with it.' });
          } catch (x) {
            replace(err, message(x));
          }
        },
      },
      h('h2', null, 'Choose a new password'),
      h('p', { class: 'muted' }, 'Every session you have open will be signed out.'),
      h('label', null, h('span', null, 'New password'), pw),
      h('label', null, h('span', null, 'Repeat the password'), pw2),
      err,
      h('button', { type: 'submit' }, 'Change password'),
    ),
  );
}

/**
 * A new email address is confirmed from the link sent to it (batch 9 theme 6). Every session ends,
 * so the member signs in again with the new address.
 * @param {HTMLElement} root @param {string} token @param {() => Promise<void>} done
 */
export function emailChangeScreen(root, token, done) {
  const err = h('p', { class: 'error', role: 'alert' });
  card(
    root,
    h(
      'form',
      {
        class: 'form',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          try {
            const r = await api.request('POST', '/admin/v1/session/email-change', { body: { token }, anonymous: true });
            window.history.replaceState(null, '', location.pathname);
            signInScreen(root, done, { email: r.email, notice: 'Your email address is changed. Sign in with it.' });
          } catch (x) {
            replace(err, message(x));
          }
        },
      },
      h('h2', null, 'Confirm your new email address'),
      h(
        'p',
        { class: 'muted' },
        'You sign in to Studio with it from now on. Every session you have open is signed out.',
      ),
      err,
      h('button', { type: 'submit' }, 'Confirm address'),
    ),
  );
}

/**
 * Back from single sign-on: trade the one-time code for a session.
 * @param {HTMLElement} root @param {string} code @param {() => Promise<void>} done
 */
export async function ssoReturn(root, code, done) {
  window.history.replaceState(null, '', location.pathname);
  try {
    const r = await api.request('POST', '/admin/v1/session/sso/exchange', {
      body: { code },
      headers: { 'x-bauta-studio': 'cookie' },
      anonymous: true,
    });
    api.save(r.access_token ?? COOKIE_SESSION);
    if (r.mfa === 'pending') return codeScreen(root, done);
    if (r.mfa === 'setup') return mfaSetupScreen(root, done, true);
    await done();
  } catch (x) {
    api.clear();
    signInScreen(root, done, { error: message(x) });
  }
}

/** The TOTP step of signing in. @param {HTMLElement} root @param {() => Promise<void>} done */
function codeScreen(root, done) {
  const code = /** @type {HTMLInputElement} */ (
    h('input', {
      name: 'code',
      autocomplete: 'one-time-code',
      maxlength: 11,
      required: true,
    })
  );
  const err = h('p', { class: 'error', role: 'alert' });
  card(
    root,
    h(
      'form',
      {
        class: 'form',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          try {
            await api.post('/admin/v1/session/mfa', { code: code.value });
            await done();
          } catch (x) {
            if (x instanceof ApiError && (x.status === 401 || x.status === 429)) {
              api.clear();
              return signInScreen(root, done, { error: x.status === 429 ? x.message : 'Sign in again.' });
            }
            replace(err, message(x));
            code.value = '';
            code.focus();
          }
        },
      },
      h('p', null, 'Enter the 6-digit code from your authenticator app.'),
      h('p', { class: 'fine' }, 'Lost your phone? Enter one of your recovery codes instead (like abcde-12345).'),
      h('label', null, h('span', null, 'Code'), code),
      err,
      h('button', { type: 'submit' }, 'Verify'),
    ),
  );
}

/**
 * Set up TOTP (required for owners and admins in production, or from the Account page).
 * @param {HTMLElement} root @param {() => Promise<void>} done @param {boolean} required
 */
export async function mfaSetupScreen(root, done, required) {
  const err = h('p', { class: 'error', role: 'alert' });
  /** @type {{ secret: string; uri: string; qr_code?: string }} */
  let setup;
  try {
    setup = await api.post('/admin/v1/me/mfa', {});
  } catch (x) {
    api.clear();
    return signInScreen(root, done, { error: message(x) });
  }
  const code = /** @type {HTMLInputElement} */ (
    h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true })
  );
  card(
    root,
    h(
      'form',
      {
        class: 'form',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          try {
            await api.post('/admin/v1/me/mfa/verify', { code: code.value });
            toast('Two-factor authentication is on');
            await done();
          } catch (x) {
            replace(err, message(x));
          }
        },
      },
      h('h2', null, 'Set up two-factor authentication'),
      required
        ? h('p', { class: 'muted' }, 'Your role requires a code from an authenticator app at every sign-in.')
        : null,
      h(
        'ol',
        { class: 'steps' },
        h(
          'li',
          null,
          'Scan this QR code with your authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy…):',
          setup.qr_code
            ? h('img', {
                class: 'mfa-qr',
                src: setup.qr_code,
                width: 200,
                height: 200,
                alt: 'QR code for adding BautaBase Studio to an authenticator app',
              })
            : null,
          h(
            'details',
            { class: 'mfa-manual' },
            h('summary', null, 'Can’t scan it?'),
            h(
              'p',
              { class: 'muted' },
              'On a phone, ',
              h('a', { href: setup.uri }, 'open it in your authenticator app'),
              '. Or type this key in (letters A–Z and digits 2–7 only: a 0 is the letter O, a 1 is the letter I):',
            ),
            h(
              'div',
              { class: 'copy-row' },
              h('code', { class: 'key', 'data-secret': '' }, setup.secret.replace(/(.{4})/g, '$1 ').trim()),
            ),
          ),
        ),
        h('li', null, 'Enter the 6-digit code it shows.'),
      ),
      h('label', null, h('span', null, 'Code'), code),
      err,
      h('button', { type: 'submit' }, 'Turn on'),
      required ? null : h('button', { type: 'button', class: 'ghost', onclick: () => done() }, 'Cancel'),
    ),
  );
}

/**
 * Accept an invitation: choose a name and password, then sign in.
 * @param {HTMLElement} root @param {string} token @param {() => Promise<void>} done
 */
export function acceptScreen(root, token, done) {
  const name = /** @type {HTMLInputElement} */ (h('input', { name: 'name', autocomplete: 'name' }));
  const pw = /** @type {HTMLInputElement} */ (
    h('input', { type: 'password', name: 'password', autocomplete: 'new-password', required: true, minlength: 8 })
  );
  const pw2 = /** @type {HTMLInputElement} */ (
    h('input', { type: 'password', name: 'password2', autocomplete: 'new-password', required: true })
  );
  const err = h('p', { class: 'error', role: 'alert' });
  card(
    root,
    h(
      'form',
      {
        class: 'form',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          if (pw.value !== pw2.value) return replace(err, 'The passwords do not match.');
          try {
            const m = await api.request('POST', '/admin/v1/invites/accept', {
              body: { token, name: name.value, password: pw.value },
              anonymous: true,
            });
            window.history.replaceState(null, '', location.pathname);
            signInScreen(root, done, { email: m.email, notice: 'Welcome! Sign in with your new password.' });
          } catch (x) {
            replace(err, message(x));
          }
        },
      },
      h('h2', null, 'Join the project'),
      h(
        'p',
        { class: 'muted' },
        'You were invited to administer this BautaBase project. Choose your name and a password.',
      ),
      h('label', null, h('span', null, 'Your name'), name),
      h('label', null, h('span', null, 'Password'), pw),
      h('label', null, h('span', null, 'Repeat the password'), pw2),
      err,
      h('button', { type: 'submit' }, 'Join'),
    ),
  );
}
