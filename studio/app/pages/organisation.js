// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, toast, when, copyText } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * The organisation (transformation plan, phase D1): this project signs its members in to the
 * organisation's other projects, and a member approves each sign-in here.
 */

/** #/org-signin?request=<id>: another project of the organisation asks who you are. */
export async function orgSigninPage() {
  const id = new URLSearchParams(location.hash.split('?')[1] ?? '').get('request') ?? '';
  if (api.me?.kind !== 'member')
    return h(
      'div',
      { class: 'page narrow' },
      pageHeader('Sign in to another project', null, ''),
      h('p', { class: 'callout warn' }, 'Sign in with your own member account (not the service key) to continue.'),
    );
  let info;
  try {
    info = await api.get(`/admin/v1/org/requests/${encodeURIComponent(id)}`);
  } catch (e) {
    return h(
      'div',
      { class: 'page narrow' },
      pageHeader('Sign in to another project', null, ''),
      h('p', { class: 'callout bad' }, /** @type {Error} */ (e).message),
    );
  }
  /** @param {'approve' | 'deny'} d */
  const decide = (d) => async () => {
    try {
      const r = await api.post(`/admin/v1/org/requests/${encodeURIComponent(id)}/${d}`);
      location.assign(r.redirect);
    } catch (e) {
      reportError(e);
    }
  };
  const host = new URL(info.project.url).host;
  return h(
    'div',
    { class: 'page narrow org-signin' },
    pageHeader('Sign in to another project', null, 'With your organisation account'),
    h(
      'section',
      { class: 'card' },
      h('h2', null, info.project.name),
      h(
        'p',
        null,
        h('code', null, host),
        ' asks to sign you in as ',
        h('strong', null, api.me.member?.email ?? ''),
        '.',
      ),
      h(
        'p',
        { class: 'muted' },
        'It receives your email, your name and your role here, once, for this sign-in. It gives you its own role and keeps its own sessions. Nothing else is shared.',
      ),
      info.allowed
        ? h(
            'div',
            { class: 'row' },
            h('button', { onclick: decide('approve') }, 'Continue to ', info.project.name),
            h('button', { class: 'secondary', onclick: decide('deny') }, 'Cancel'),
          )
        : h(
            'div',
            null,
            h('p', { class: 'callout warn' }, `Your role here doesn’t give access to ${info.project.name}.`),
            h('button', { class: 'secondary', onclick: decide('deny') }, 'Go back'),
          ),
    ),
  );
}

/** #/organisation: the organisation's projects. */
export async function organisationPage() {
  const r = await api.get('/admin/v1/org/projects');
  const manage = api.can('access:manage');
  const add = async () => {
    const v = await formDialog(
      'Add a project to the organisation',
      [
        { name: 'name', label: 'Name', required: true, placeholder: 'Shop' },
        { name: 'url', label: 'Its address', required: true, placeholder: 'https://shop.example.com' },
        {
          name: 'roles',
          label: 'Who may sign in there',
          hint: 'Roles here, separated by commas. Empty: every active member.',
          placeholder: 'owner, admin, developer',
        },
      ],
      'Add project',
    );
    if (!v) return;
    try {
      const roles = String(v.roles ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      const x = await api.post('/admin/v1/org/projects', {
        name: v.name,
        url: v.url,
        roles: roles.length ? roles : null,
      });
      await refresh();
      const lines = Object.entries(x.settings)
        .map(([k, val]) => `${k}=${val}`)
        .join('\n');
      await dialog(`Set up single sign-on on ${x.name}`, (close) =>
        h(
          'div',
          { class: 'form' },
          h(
            'p',
            null,
            'In that project’s Studio, open Settings → Team access → Single sign-on and enter these values (or set them in its environment). The secret is shown only now.',
          ),
          h('pre', { class: 'code org-settings' }, lines),
          h(
            'p',
            { class: 'muted' },
            'Also choose its email domains (* for every member of the organisation) and the role new people get there.',
          ),
          h(
            'div',
            { class: 'row' },
            h('button', { onclick: () => void copyText(lines) }, icon('copy'), 'Copy'),
            h('button', { class: 'secondary', onclick: () => close(undefined) }, 'Done'),
          ),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };
  if (manage && new URLSearchParams(location.hash.split('?')[1] ?? '').get('new') === 'true') {
    window.history.replaceState(window.history.state, '', `${location.pathname}${location.search}#/organisation`);
    setTimeout(() => void add(), 0);
  }
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Organisation',
      manage ? h('button', { onclick: add }, icon('plus'), 'Add project') : null,
      'This project is the organisation: its members sign in to the organisation’s other projects with their account and two-factor here. Each project gives them its own role and keeps its own audit log; no password, session or key is shared.',
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Sign-in provider'),
      h('p', null, 'Issuer URL for the other projects: ', h('code', null, r.issuer)),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Projects'),
      r.projects.length
        ? h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Project', 'Environment', 'Who may sign in', 'Last sign-in', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              r.projects.map((/** @type {any} */ p) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('strong', null, p.name), h('div', { class: 'muted fine' }, p.url)),
                  h(
                    'td',
                    null,
                    p.environment ? h('span', { class: 'badge' }, p.environment) : h('span', { class: 'muted' }, '—'),
                  ),
                  h('td', null, p.roles ? p.roles.join(', ') : 'Every active member'),
                  h('td', null, p.last_used_at ? when(p.last_used_at) : 'Never'),
                  h(
                    'td',
                    null,
                    manage
                      ? h(
                          'button',
                          {
                            class: 'ghost small',
                            'aria-label': `Environment of ${p.name}`,
                            onclick: async () => {
                              const v = await formDialog(
                                `Environment of ${p.name}`,
                                [
                                  {
                                    name: 'environment',
                                    label: 'Environment',
                                    value: p.environment ?? '',
                                    placeholder: 'staging',
                                    hint: 'Lower-case letters, digits and hyphens, for example production, staging or preview. Empty removes it. Studio’s environment selector lists the labelled projects.',
                                  },
                                ],
                                'Save',
                              );
                              if (!v) return;
                              try {
                                await api.patch(`/admin/v1/org/projects/${p.id}`, {
                                  environment: v.environment.trim() || null,
                                });
                                toast('Saved');
                                await refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Environment',
                        )
                      : null,
                    manage
                      ? h(
                          'button',
                          {
                            class: 'ghost small',
                            onclick: async () => {
                              if (
                                !(await confirmDialog(
                                  `Remove ${p.name}? Its members can no longer sign in through the organisation.`,
                                  'Remove',
                                ))
                              )
                                return;
                              try {
                                await api.del(`/admin/v1/org/projects/${p.id}`);
                                toast('Removed');
                                await refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Remove',
                        )
                      : null,
                  ),
                ),
              ),
            ),
          )
        : empty('No projects yet. Add one to let this project’s members sign in there.'),
    ),
  );
}
