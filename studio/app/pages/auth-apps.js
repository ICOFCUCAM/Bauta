// @ts-check
/**
 * Authentication → OAuth apps and SSO (gap batch 6): apps that sign their users in with this
 * project's accounts (BautaBase as an OAuth 2.1 / OpenID Connect provider), and SAML identity providers
 * that sign company users in by email domain.
 */
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, openIfLinked, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { authTabs } from './auth-security.js';

/** @param {string} text */
const copy = (text) => navigator.clipboard?.writeText(text).then(() => toast('Copied'));

/** A value to copy, shown with its button. @param {string} label @param {string} value */
const copyRow = (label, value) =>
  h(
    'tr',
    null,
    h('th', null, label),
    h(
      'td',
      null,
      h(
        'div',
        { class: 'copy-row' },
        h('code', { class: 'key' }, value),
        h('button', { class: 'ghost small', 'aria-label': `Copy ${label}`, onclick: () => copy(value) }, 'Copy'),
      ),
    ),
  );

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

/** Shown once after creating an app or a new secret. @param {any} app */
function showSecret(app) {
  return dialog('Copy the client secret', (close) =>
    h(
      'div',
      { class: 'stack' },
      h(
        'p',
        null,
        'This is the only time the secret is shown. Store it with the app’s server configuration; never ship it in a browser or mobile app.',
      ),
      h('table', { class: 'kv' }, copyRow('Client ID', app.client_id), copyRow('Client secret', app.client_secret)),
      h('div', { class: 'actions' }, h('button', { onclick: () => close(true) }, 'Done')),
    ),
  );
}

/** @param {string} text */
const uriList = (text) =>
  text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

// ---------------------------------------------------------------------------- OAuth apps

export async function oauthAppsPage() {
  const { clients, server: discovery } = await api.get('/auth/v1/admin/oauth/clients');

  const create = async () => {
    const r = await formDialog(
      'New OAuth app',
      [
        { name: 'client_name', label: 'Name', required: true, placeholder: 'Notes app' },
        {
          name: 'redirect_uris',
          label: 'Redirect URLs',
          type: 'textarea',
          required: true,
          placeholder: 'https://notes.example/callback',
          hint: 'One per line. https, http://localhost for development, or an app scheme such as com.example.app:/callback.',
        },
        {
          name: 'client_type',
          label: 'Type',
          type: 'select',
          options: ['confidential', 'public'],
          value: 'confidential',
          hint: 'Confidential: a server that keeps a secret. Public: a browser, mobile or command-line app (PKCE, no secret).',
        },
        { name: 'client_uri', label: 'Website (optional)', placeholder: 'https://notes.example' },
        { name: 'logo_uri', label: 'Logo URL (optional)', placeholder: 'https://notes.example/logo.png' },
      ],
      'Create app',
      { validate: (v) => (uriList(v.redirect_uris).length ? undefined : 'Add at least one redirect URL') },
    );
    if (!r) return;
    try {
      const app = await api.post('/auth/v1/admin/oauth/clients', {
        client_name: r.client_name,
        redirect_uris: uriList(r.redirect_uris),
        client_type: r.client_type,
        ...(r.client_uri && { client_uri: r.client_uri }),
        ...(r.logo_uri && { logo_uri: r.logo_uri }),
      });
      if (app.client_secret) await showSecret(app);
      else toast('App created');
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };

  /** @param {any} c */
  const edit = async (c) => {
    const r = await formDialog(
      `Edit ${c.client_name}`,
      [
        { name: 'client_name', label: 'Name', required: true, value: c.client_name },
        {
          name: 'redirect_uris',
          label: 'Redirect URLs',
          type: 'textarea',
          required: true,
          value: c.redirect_uris.join('\n'),
        },
        { name: 'client_uri', label: 'Website', value: c.client_uri ?? '' },
        { name: 'logo_uri', label: 'Logo URL', value: c.logo_uri ?? '' },
      ],
      'Save',
    );
    if (!r) return;
    await act(
      () =>
        api.put(`/auth/v1/admin/oauth/clients/${c.client_id}`, {
          client_name: r.client_name,
          redirect_uris: uriList(r.redirect_uris),
          client_uri: r.client_uri || null,
          logo_uri: r.logo_uri || null,
        }),
      'App saved',
    )();
  };

  /** @param {any} c */
  const regenerate = async (c) => {
    if (
      !(await confirmDialog(`Make a new secret for ${c.client_name}? The old one stops working at once.`, 'New secret'))
    )
      return;
    try {
      await showSecret(await api.post(`/auth/v1/admin/oauth/clients/${c.client_id}/regenerate_secret`));
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };

  /** @param {any} c */
  const remove = async (c) => {
    if (
      !(await confirmDialog(
        `Delete ${c.client_name}? Its users are signed out of it and it can’t sign anyone in again.`,
        'Delete app',
      ))
    )
      return;
    await act(() => api.del(`/auth/v1/admin/oauth/clients/${c.client_id}`), 'App deleted')();
  };

  const table = clients.length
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
              ['Name', 'Client ID', 'Type', 'Redirect URLs', 'Users', 'Created', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            clients.map((/** @type {any} */ c) =>
              h(
                'tr',
                null,
                h(
                  'td',
                  null,
                  c.client_name,
                  c.registration_type === 'dynamic' ? h('span', { class: 'badge' }, 'self-registered') : null,
                ),
                h(
                  'td',
                  null,
                  h(
                    'div',
                    { class: 'copy-row' },
                    h('code', null, c.client_id),
                    h(
                      'button',
                      {
                        class: 'ghost small',
                        'aria-label': `Copy client ID of ${c.client_name}`,
                        onclick: () => copy(c.client_id),
                      },
                      'Copy',
                    ),
                  ),
                ),
                h(
                  'td',
                  null,
                  h('span', { class: ['badge', c.client_type === 'public' ? '' : 'accent'] }, c.client_type),
                ),
                h(
                  'td',
                  null,
                  c.redirect_uris.map((/** @type {string} */ u) => h('div', null, h('code', null, u))),
                ),
                h('td', null, String(c.users)),
                h('td', null, when(c.created_at)),
                h(
                  'td',
                  { class: 'row-actions' },
                  h('button', { class: 'secondary small', onclick: () => edit(c) }, 'Edit'),
                  c.client_type === 'confidential'
                    ? h('button', { class: 'secondary small', onclick: () => regenerate(c) }, 'New secret')
                    : null,
                  h(
                    'button',
                    { class: 'danger-ghost small', 'aria-label': `Delete ${c.client_name}`, onclick: () => remove(c) },
                    'Delete',
                  ),
                ),
              ),
            ),
          ),
        ),
      )
    : empty('No OAuth apps yet. Add one to let another app sign its users in with this project’s accounts.');

  openIfLinked(create);
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Authentication',
      [h('button', { onclick: create }, 'New OAuth app')],
      'Users, sign-in methods and the rules they follow.',
    ),
    authTabs('oauth-apps'),
    discovery
      ? h(
          'div',
          { class: 'card' },
          h('h2', null, 'OAuth server'),
          h(
            'p',
            { class: 'fine' },
            'Apps use the authorization code flow with PKCE. Your site shows the consent screen at ',
            h('code', null, '/oauth/consent'),
            ' (AUTH_OAUTH_SERVER_AUTHORIZATION_PATH) and calls the authorization endpoints.',
          ),
          h(
            'table',
            { class: 'kv' },
            copyRow('Issuer', discovery.issuer),
            copyRow('Discovery URL', `${discovery.issuer}/.well-known/openid-configuration`),
            copyRow('Authorization endpoint', discovery.authorization_endpoint),
            copyRow('Token endpoint', discovery.token_endpoint),
            h('tr', null, h('th', null, 'Scopes'), h('td', null, discovery.scopes_supported.join(', '))),
            h(
              'tr',
              null,
              h('th', null, 'Dynamic registration'),
              h(
                'td',
                null,
                discovery.registration_endpoint
                  ? h('span', { class: 'badge good' }, 'on')
                  : h('span', { class: 'badge' }, 'off'),
              ),
            ),
          ),
          discovery.scopes_supported.includes('openid')
            ? null
            : h(
                'p',
                { class: 'callout' },
                'OpenID Connect (ID tokens) needs an asymmetric signing key: activate one under Sign-in security.',
              ),
        )
      : h(
          'p',
          { class: 'callout' },
          'The OAuth server is off, so these apps can’t sign anyone in. Turn it on in ',
          h('a', { href: '#/auth/~settings' }, 'Settings → OAuth server'),
          '.',
        ),
    h('div', { class: 'card' }, h('h2', null, 'Apps'), table),
  );
}

// ---------------------------------------------------------------------------- SSO

export async function ssoPage() {
  const data = await api.get('/auth/v1/admin/sso/providers');

  /** @param {any} [p] */
  const save = async (p) => {
    const r = await formDialog(
      p ? `Edit ${p.name ?? p.saml.entity_id}` : 'Add SAML identity provider',
      [
        { name: 'name', label: 'Name', value: p?.name ?? '', placeholder: 'Okta (Acme)' },
        {
          name: 'metadata_url',
          label: p ? 'New metadata URL (optional)' : 'Metadata URL',
          placeholder: 'https://acme.okta.com/app/…/sso/saml/metadata',
          value: '',
        },
        {
          name: 'metadata_xml',
          label: p ? 'Or paste new metadata XML (optional)' : 'Or paste the metadata XML',
          type: 'textarea',
        },
        {
          name: 'domains',
          label: 'Email domains',
          value: p ? p.domains.map((/** @type {any} */ d) => d.domain).join(', ') : '',
          placeholder: 'acme.com, acme.co.uk',
          hint: 'Users with these addresses sign in here, and the provider is trusted for them only.',
        },
        {
          name: 'attribute_mapping',
          label: 'Attribute mapping (JSON, optional)',
          type: 'textarea',
          value: p ? JSON.stringify(p.saml.attribute_mapping ?? {}, null, 2) : '',
          placeholder: '{"keys": {"name": {"name": "displayName"}}}',
        },
        ...(data.sp.encryption
          ? [
              {
                name: 'want_encrypted_assertions',
                label: 'Require encrypted assertions',
                type: 'checkbox',
                value: p?.saml.want_encrypted_assertions ?? false,
                hint: 'Responses whose assertion isn’t encrypted to BautaBase’s certificate are refused.',
              },
            ]
          : []),
      ],
      p ? 'Save' : 'Add provider',
      {
        validate: (v) => {
          if (!p && !v.metadata_url && !v.metadata_xml) return 'Give the metadata URL or paste the XML';
          if (v.attribute_mapping) {
            try {
              JSON.parse(v.attribute_mapping);
            } catch {
              return 'Attribute mapping must be JSON';
            }
          }
          return undefined;
        },
      },
    );
    if (!r) return;
    /** @type {Record<string, unknown>} */
    const body = {
      name: r.name,
      domains: r.domains
        .split(/[\s,]+/)
        .map((/** @type {string} */ d) => d.trim())
        .filter(Boolean),
      ...(r.metadata_xml ? { metadata_xml: r.metadata_xml } : r.metadata_url ? { metadata_url: r.metadata_url } : {}),
      ...(r.attribute_mapping && { attribute_mapping: JSON.parse(r.attribute_mapping) }),
      ...(data.sp.encryption && { want_encrypted_assertions: Boolean(r.want_encrypted_assertions) }),
    };
    await act(
      () =>
        p
          ? api.put(`/auth/v1/admin/sso/providers/${p.id}`, body)
          : api.post('/auth/v1/admin/sso/providers', { type: 'saml', ...body }),
      p ? 'Provider saved' : 'Provider added',
    )();
  };

  /** @param {any} p */
  const remove = async (p) => {
    if (
      !(await confirmDialog(
        `Remove ${p.name ?? p.saml.entity_id}? Its users can’t sign in with it any more (their accounts stay).`,
        'Remove provider',
      ))
    )
      return;
    await act(() => api.del(`/auth/v1/admin/sso/providers/${p.id}`), 'Provider removed')();
  };

  const table = data.items.length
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
              ['Provider', 'Entity ID', 'Domains', 'State', 'Added', ''].map((x) => h('th', null, x)),
            ),
          ),
          h(
            'tbody',
            null,
            data.items.map((/** @type {any} */ p) =>
              h(
                'tr',
                null,
                h('td', null, p.name ?? '—'),
                h('td', null, h('code', null, p.saml.entity_id)),
                h('td', null, p.domains.map((/** @type {any} */ d) => d.domain).join(', ') || '—'),
                h(
                  'td',
                  null,
                  h('span', { class: ['badge', p.disabled ? '' : 'good'] }, p.disabled ? 'disabled' : 'active'),
                ),
                h('td', null, when(p.created_at)),
                h(
                  'td',
                  { class: 'row-actions' },
                  h('button', { class: 'secondary small', onclick: () => save(p) }, 'Edit'),
                  h(
                    'button',
                    {
                      class: 'secondary small',
                      onclick: act(
                        () => api.put(`/auth/v1/admin/sso/providers/${p.id}`, { disabled: !p.disabled }),
                        p.disabled ? 'Provider enabled' : 'Provider disabled',
                      ),
                    },
                    p.disabled ? 'Enable' : 'Disable',
                  ),
                  h(
                    'button',
                    {
                      class: 'danger-ghost small',
                      'aria-label': `Remove ${p.name ?? p.saml.entity_id}`,
                      onclick: () => remove(p),
                    },
                    'Remove',
                  ),
                ),
              ),
            ),
          ),
        ),
      )
    : empty('No identity providers yet. Add your customer’s Okta, Entra ID or Google Workspace by its SAML metadata.');

  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Authentication',
      [h('button', { onclick: () => save() }, 'Add SAML provider')],
      'Users, sign-in methods and the rules they follow.',
    ),
    authTabs('sso'),
    data.enabled
      ? null
      : h(
          'p',
          { class: 'callout' },
          'SAML sign-in is off, so these providers can’t sign anyone in. Turn it on in ',
          h('a', { href: '#/auth/~settings' }, 'Settings → Single sign-on'),
          '.',
        ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Give these to the identity provider'),
      h(
        'table',
        { class: 'kv' },
        copyRow('Entity ID / metadata URL', data.sp.metadata_url),
        copyRow('ACS (reply) URL', data.sp.acs_url),
        copyRow('Single Logout URL (HTTP-Redirect)', data.sp.slo_url),
      ),
      h(
        'p',
        { class: 'fine' },
        'NameID format: email address. Assertions must be signed. ',
        data.sp.encryption
          ? 'They can be encrypted: the metadata carries BautaBase’s certificate.'
          : 'To receive encrypted assertions, give BautaBase its own key (AUTH_SAML_SP_PRIVATE_KEY and AUTH_SAML_SP_CERTIFICATE).',
      ),
    ),
    h('div', { class: 'card' }, h('h2', null, 'Identity providers'), table),
  );
}
