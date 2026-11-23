// @ts-check
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, pageHeader, toast, when } from '../dom.js';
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
  const sessions = await api.get('/admin/v1/me/sessions');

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
