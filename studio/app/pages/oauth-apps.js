// @ts-check
/**
 * Access → OAuth apps (batch 9 theme 6): apps an owner registers so that members can sign in to
 * them with their Studio account (authorization code with PKCE), like Claude.ai or ChatGPT do for
 * MCP. An app only gets the permissions it was registered with, the member approved and the
 * member's role allows. The client secret is shown once.
 */
import { api } from '../api.js';
import { confirmDialog, copyText, dialog, empty, h, icon, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * @typedef {{ id: string; client_id: string; name: string; description: string | null; client_uri: string | null;
 *   redirect_uris: string[]; scopes: string[]; confidential: boolean; created_by: string | null; created_at: string;
 *   secret_rotated_at: string | null; last_used_at: string | null; connections: number }} App
 * @typedef {{ items: App[]; endpoints: Record<string, string>; permissions: string[] }} Apps
 */

/** The section on the Access page, for members with access:manage. */
export async function oauthAppsSection() {
  /** @type {Apps} */
  const data = await api.get('/admin/v1/oauth-apps');
  return h(
    'section',
    { class: 'stack', 'data-section': 'oauth-apps' },
    h('h2', { class: 'section-title' }, 'OAuth apps'),
    h(
      'p',
      { class: 'muted' },
      'Your own tools and integrations can let a member sign in with their Studio account instead of a pasted token. Each app asks only for the permissions you allow it, and members see them before they approve.',
    ),
    h(
      'div',
      { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => void edit(data, null) }, icon('plus'), 'Register app'),
    ),
    data.items.length
      ? h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'data-oauth-apps': '' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, 'App'),
                h('th', null, 'Client id'),
                h('th', null, 'Permissions'),
                h('th', null, 'Connections'),
                h('th', null, 'Last used'),
                h('th', null, ''),
              ),
            ),
            h(
              'tbody',
              null,
              data.items.map((a) =>
                h(
                  'tr',
                  { 'data-app': a.name },
                  h(
                    'td',
                    null,
                    h('strong', null, a.name),
                    a.confidential ? null : h('span', { class: 'badge' }, 'public'),
                    a.description ? h('div', { class: 'fine' }, a.description) : null,
                  ),
                  h(
                    'td',
                    null,
                    h('code', null, a.client_id),
                    ' ',
                    h('button', { class: 'link', onclick: () => void copyText(a.client_id, 'Copied') }, 'Copy'),
                  ),
                  h('td', { class: 'fine' }, a.scopes.join(', ')),
                  h('td', null, String(a.connections)),
                  h('td', null, a.last_used_at ? when(a.last_used_at) : '—'),
                  h(
                    'td',
                    { class: 'actions' },
                    h('button', { class: 'ghost', onclick: () => void edit(data, a) }, 'Edit'),
                    a.confidential
                      ? h('button', { class: 'ghost', onclick: () => void rotate(a) }, 'New secret')
                      : null,
                    h('button', { class: 'ghost danger', onclick: () => void remove(a) }, 'Delete'),
                  ),
                ),
              ),
            ),
          ),
        )
      : empty('No apps registered.'),
    h(
      'details',
      { class: 'card' },
      h('summary', null, 'Endpoints for your app'),
      h(
        'dl',
        { class: 'kv' },
        ...Object.entries({
          'Authorization URL': data.endpoints.authorization,
          'Token URL': data.endpoints.token,
          'Revocation URL': data.endpoints.revocation,
          'Server metadata': data.endpoints.metadata,
        }).flatMap(([k, v]) => [h('dt', null, k), h('dd', null, h('code', null, v))]),
      ),
      h(
        'p',
        { class: 'fine' },
        'Authorization code flow with PKCE (S256). scope lists permission names separated by spaces (empty: all the app may ask for). Confidential apps send their secret with HTTP Basic or client_secret in the body. Tokens last an hour; refresh tokens rotate on every use.',
      ),
    ),
  );
}

/** @param {{ client_secret: string; client_id: string; name: string }} r */
function showSecret(r) {
  return dialog(`${r.name}: client secret`, (close) =>
    h(
      'div',
      { class: 'stack' },
      h(
        'p',
        { class: 'callout warn' },
        'Copy the secret now: it is shown only once. Keep it on your server, never in a browser or mobile app.',
      ),
      h('dl', { class: 'kv' }, h('dt', null, 'Client id'), h('dd', null, h('code', null, r.client_id))),
      h('code', { class: 'secret', 'data-client-secret': '' }, r.client_secret),
      h(
        'footer',
        null,
        h(
          'button',
          { class: 'secondary', onclick: () => void copyText(r.client_secret, 'Secret copied') },
          'Copy secret',
        ),
        h('button', { onclick: () => close() }, 'Done'),
      ),
    ),
  );
}

/** Register (app = null) or change an app. @param {Apps} data @param {App | null} app */
async function edit(data, app) {
  /** @type {any} */
  const result = await dialog(app ? `Edit ${app.name}` : 'Register an OAuth app', (close) => {
    const chosen = new Set(app?.scopes ?? ['project:read']);
    const problem = h('p', { class: 'callout bad', role: 'alert', hidden: true });
    const name = /** @type {HTMLInputElement} */ (h('input', { name: 'name', required: true, value: app?.name ?? '' }));
    const description = /** @type {HTMLInputElement} */ (
      h('input', { name: 'description', value: app?.description ?? '' })
    );
    const website = /** @type {HTMLInputElement} */ (
      h('input', { name: 'client_uri', type: 'url', placeholder: 'https://', value: app?.client_uri ?? '' })
    );
    const redirects = /** @type {HTMLTextAreaElement} */ (
      h(
        'textarea',
        { name: 'redirect_uris', rows: 3, required: true, placeholder: 'https://app.example.com/callback' },
        (app?.redirect_uris ?? []).join('\n'),
      )
    );
    const confidential = /** @type {HTMLInputElement} */ (
      h('input', { type: 'checkbox', name: 'confidential', checked: true })
    );
    const boxes = data.permissions.map((p) =>
      h(
        'label',
        { class: 'check' },
        h('input', {
          type: 'checkbox',
          name: p,
          checked: chosen.has(p),
          onchange: (/** @type {Event} */ e) =>
            /** @type {HTMLInputElement} */ (e.target).checked ? chosen.add(p) : chosen.delete(p),
        }),
        h('code', null, p),
      ),
    );
    return h(
      'form',
      {
        class: 'form',
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          const body = {
            name: name.value,
            description: description.value,
            client_uri: website.value,
            redirect_uris: redirects.value.split(/\s+/).filter(Boolean),
            scopes: [...chosen],
            ...(app ? {} : { confidential: confidential.checked }),
          };
          try {
            close(
              app
                ? await api.patch(`/admin/v1/oauth-apps/${app.id}`, body)
                : await api.post('/admin/v1/oauth-apps', body),
            );
          } catch (x) {
            problem.textContent = /** @type {Error} */ (x).message;
            problem.hidden = false;
          }
        },
      },
      h('label', null, h('span', null, 'Name'), name),
      h('label', null, h('span', null, 'Description (optional)'), description),
      h('label', null, h('span', null, 'Website (optional)'), website),
      h(
        'label',
        null,
        h('span', null, 'Redirect URIs'),
        redirects,
        h('small', null, 'One per line: https, or http only for localhost.'),
      ),
      app
        ? null
        : h(
            'label',
            { class: 'check' },
            confidential,
            h('span', null, 'Confidential: the app has a server that keeps a client secret'),
          ),
      h('fieldset', { class: 'perm-list' }, h('legend', null, 'Permissions it may ask for'), boxes),
      problem,
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', class: 'ghost', onclick: () => close() }, 'Cancel'),
        h('button', { type: 'submit' }, app ? 'Save' : 'Register'),
      ),
    );
  });
  if (!result) return;
  if (result.client_secret) await showSecret(result);
  else toast(`Saved ${result.name}`);
  refresh();
}

/** @param {App} app */
async function rotate(app) {
  if (!(await confirmDialog(`Make a new secret for ${app.name}? The current one stops working at once.`, 'New secret')))
    return;
  try {
    await showSecret(await api.post(`/admin/v1/oauth-apps/${app.id}/secret`, {}));
  } catch (e) {
    reportError(e);
  }
}

/** @param {App} app */
async function remove(app) {
  const n = app.connections;
  if (
    !(await confirmDialog(
      `Delete ${app.name}?${n ? ` Its ${n} connection${n === 1 ? '' : 's'} end at once.` : ''}`,
      'Delete app',
    ))
  )
    return;
  try {
    await api.del(`/admin/v1/oauth-apps/${app.id}`);
    toast(`Deleted ${app.name}`);
    refresh();
  } catch (e) {
    reportError(e);
  }
}
