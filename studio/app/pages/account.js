// @ts-check
import { api } from '../api.js';
import { confirmDialog, copyText, dialog, empty, formDialog, h, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError, setUpMfa } from '../main.js';

/** A team member's own account: role, two-factor authentication, password and sessions. */
export async function accountPage() {
  const me = api.me;
  if (me?.kind !== 'member' || !me.member) {
    return h(
      'div',
      null,
      pageHeader('Account', null),
      empty('You are signed in with an access token or the service key, not as a team member.'),
    );
  }
  const [sessions, recovery, connections] = await Promise.all([
    api.get('/admin/v1/me/sessions'),
    api.get('/admin/v1/me/recovery-codes').catch(() => ({ total: 0, left: 0 })),
    api.get('/admin/v1/me/mcp-connections').catch(() => ({ items: [] })),
  ]);

  const newCodes = async () => {
    if (
      recovery.total &&
      !(await confirmDialog('Make new recovery codes? The ones you have stop working.', 'Make new codes'))
    )
      return;
    try {
      const r = await api.post('/admin/v1/me/recovery-codes');
      const text = r.codes.join('\n');
      await dialog('Your recovery codes', (close) =>
        h(
          'div',
          { class: 'form' },
          h(
            'p',
            { class: 'callout warn' },
            'Save them somewhere safe now (a password manager): they are shown only once. Each works once, in place of a code from your authenticator app.',
          ),
          h('pre', { class: 'recovery-codes' }, text),
          h(
            'footer',
            null,
            h('button', { type: 'button', class: 'secondary', onclick: () => void copyText(text) }, 'Copy'),
            h('button', { type: 'button', onclick: () => close(undefined) }, 'Done'),
          ),
        ),
      );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const disconnect = async (/** @type {any} */ c) => {
    if (!(await confirmDialog(`Disconnect ${c.app}? It loses access at once.`, 'Disconnect'))) return;
    try {
      await api.del(`/admin/v1/me/mcp-connections/${c.id}`);
      toast(`Disconnected ${c.app}`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const changePassword = async () => {
    const v = await formDialog(
      'Change your password',
      [
        { name: 'current_password', label: 'Current password', type: 'password', required: true },
        { name: 'password', label: 'New password', type: 'password', required: true, hint: 'Your other sessions end.' },
      ],
      'Change password',
    );
    if (!v) return;
    try {
      await api.put('/admin/v1/me/password', v);
      toast('Password changed; other sessions ended');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    pageHeader('Account', null, me.member.email),
    h(
      'div',
      { class: 'card' },
      h(
        'dl',
        { class: 'kv' },
        ...[
          ['Name', me.name ?? '—'],
          ['Email', me.member.email],
          ['Role', h('span', { class: 'badge' }, me.member.role.replace('_', ' '))],
          ['Permissions', `${me.permissions.length}`],
        ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
      ),
      h(
        'div',
        { class: 'toolbar' },
        h('button', { class: 'secondary', onclick: changePassword }, 'Change password…'),
        h('button', { class: 'secondary', onclick: () => setUpMfa() }, 'Set up two-factor authentication…'),
      ),
      h(
        'p',
        { class: 'fine' },
        'Setting up two-factor authentication again replaces your current authenticator. Lost your device? Ask an owner or admin to reset it.',
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Recovery codes'),
      h(
        'p',
        { class: 'muted' },
        recovery.total
          ? `${recovery.left} of ${recovery.total} left. Use one to sign in when you don’t have your authenticator app.`
          : 'One-time codes to sign in if you lose your authenticator app. Set up two-factor authentication first.',
      ),
      h(
        'button',
        { class: 'secondary', onclick: newCodes },
        recovery.total ? 'Make new codes…' : 'Make recovery codes…',
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Connected AI apps'),
      h(
        'p',
        { class: 'muted' },
        'Apps such as Claude or ChatGPT you allowed to use the MCP server as you. They never get more than your role allows.',
      ),
      connections.items.length
        ? h(
            'ul',
            { class: 'plain stack' },
            connections.items.map((/** @type {any} */ c) =>
              h(
                'li',
                null,
                h('strong', null, c.app),
                ` · ${c.read_only ? 'read only' : 'full access'} · connected ${when(c.created_at)}`,
                c.last_used_at ? ` · last used ${when(c.last_used_at)}` : '',
                ' ',
                h('button', { class: 'ghost', onclick: () => disconnect(c) }, 'Disconnect'),
              ),
            ),
          )
        : empty('No apps connected.'),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Sessions'),
      h('p', { class: 'muted' }, 'Sessions end after an hour without use, and 12 hours after signing in.'),
      h(
        'ul',
        { class: 'plain stack' },
        sessions.map((/** @type {any} */ s) =>
          h(
            'li',
            null,
            s.current ? h('span', { class: 'badge good' }, 'this session') : null,
            ` ${s.user_agent || 'unknown browser'} · ${s.ip ?? ''} · signed in ${when(s.created_at)} · last used ${when(s.last_seen_at)} `,
            s.aal === 'aal2' ? h('span', { class: 'badge' }, '2FA') : null,
            s.current
              ? null
              : h(
                  'button',
                  {
                    class: 'ghost',
                    onclick: async () => {
                      if (!(await confirmDialog('End this session?', 'End session'))) return;
                      try {
                        await api.del(`/admin/v1/me/sessions/${s.id}`);
                        refresh();
                      } catch (e) {
                        reportError(e);
                      }
                    },
                  },
                  'End',
                ),
          ),
        ),
      ),
    ),
  );
}

/**
 * An AI app asks to connect to the MCP server as this member (gap batch 7). Reached from the app
 * through /admin/v1/oauth/authorize; the member approves full or read-only access, or declines.
 */
export async function mcpConsentPage() {
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const error = q.get('error');
  const request = q.get('request');
  if (error || !request)
    return h(
      'div',
      null,
      pageHeader('Connect an app', null),
      h(
        'div',
        { class: 'card error-card' },
        h('h2', null, 'This connection can’t go ahead'),
        h('p', null, error ?? 'The request is missing.'),
      ),
    );
  if (api.me?.kind !== 'member')
    return h(
      'div',
      null,
      pageHeader('Connect an app', null),
      empty('Sign in as a team member (not with a token or the service key) to connect an app.'),
    );
  const info = await api.get('/admin/v1/me/mcp-authorize', { request });
  const readOnly = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'checkbox',
      name: 'read_only',
      checked: info.scope === 'mcp:read',
      disabled: info.scope === 'mcp:read',
    })
  );
  const decide = async (/** @type {boolean} */ approve) => {
    try {
      const r = await api.post('/admin/v1/me/mcp-authorize', { request, approve, read_only: readOnly.checked });
      location.href = r.redirect;
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader('Connect an app', null, api.me.member?.email),
    h(
      'div',
      { class: 'card consent' },
      h('h2', null, `${info.client.name} wants to use this project`),
      h(
        'p',
        null,
        'It will use the MCP server as you, ',
        h('strong', null, api.me.member?.email),
        ` (${info.role.replace('_', ' ')}), and return to `,
        h('code', null, info.client.redirect_host),
        '.',
      ),
      info.client.client_uri ? h('p', { class: 'fine' }, 'App website: ', info.client.client_uri) : null,
      h('label', { class: 'check' }, readOnly, h('span', null, 'Read only: look, but change nothing')),
      h(
        'details',
        null,
        h('summary', null, 'What it may do'),
        h('p', { class: 'fine' }, (readOnly.checked ? info.permissions.read_only : info.permissions.full).join(', ')),
      ),
      h(
        'p',
        { class: 'fine' },
        'Only connect apps you trust. You can disconnect it at any time from your account page. Writes through MCP also depend on the server allowing them.',
      ),
      h(
        'div',
        { class: 'toolbar' },
        h('button', { onclick: () => decide(true) }, 'Allow'),
        h('button', { class: 'secondary', onclick: () => decide(false) }, 'Deny'),
      ),
    ),
  );
}
