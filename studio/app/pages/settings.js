// @ts-check
/**
 * Settings changed at runtime (gap batch 2): Authentication settings (sign-ups, URLs, emails, SMS,
 * sessions, attack protection, MFA, passkeys, hooks, third-party auth, providers) and project
 * settings (API, Storage, Realtime, logs, AI). Values are stored by the server on top of the
 * environment; "Reset" returns a setting to its environment value.
 */
import { api } from '../api.js';
import { formDialog, h, icon, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { authTabs } from './auth-security.js';
import { databaseCards, generalCards, teamCards } from './project-general.js';

/**
 * @typedef {{ key: string; label: string; help: string | null; type: string; options: string[] | null;
 *   min: number | null; max: number | null; unit: string | null; placeholder: string | null; restart: boolean;
 *   value: any; is_set: boolean; source: 'stored' | 'environment' | 'default'; updated_at: string | null;
 *   updated_by: string | null; pending_restart: boolean }} Setting
 * @typedef {{ id: string; title: string; description: string; settings: Setting[] }} Section
 */

const PROJECT_TABS = /** @type {[string, string][]} */ ([
  ['general', 'General'],
  ['database', 'Database'],
  ['backups', 'Backups'],
  ['team', 'Team access'],
  ['api', 'API'],
  ['network', 'Network restrictions'],
  ['storage', 'Storage'],
  ['realtime', 'Realtime'],
  ['logs', 'Logs'],
  ['ai', 'AI assistant'],
]);

/** Authentication → Settings. */
export async function authSettingsPage() {
  const data = await api.get('/admin/v1/settings?section=auth');
  return h(
    'div',
    { class: 'page' },
    pageHeader('Authentication', null, 'Users, sign-in methods and the rules they follow.'),
    authTabs('settings'),
    settingsView(data, '#/auth/~settings'),
  );
}

/** Settings → Project settings (#/settings/~api, ~storage, ...). @param {string[]} params */
export async function projectSettingsPage(params) {
  const tab = PROJECT_TABS.some(([id]) => id === params[0]) ? params[0] : 'general';
  const [data, extra] = await Promise.all([
    api.get(`/admin/v1/settings?section=${tab}`),
    tab === 'general' ? generalCards() : tab === 'database' ? databaseCards() : Promise.resolve(null),
  ]);
  const cards = extra ?? (tab === 'team' ? await teamCards(data) : []);
  return h(
    'div',
    { class: 'page' },
    pageHeader('Project settings', null, 'Changes apply to every server at once unless marked "restart".'),
    h(
      'nav',
      { class: 'tabs', 'aria-label': 'Project settings' },
      PROJECT_TABS.map(([id, label]) =>
        h(
          'a',
          {
            href: `#/settings/~${id}`,
            class: ['tab', id === tab && 'active'],
            'aria-current': id === tab ? 'page' : null,
          },
          label,
        ),
      ),
    ),
    settingsView(data, `#/settings/~${tab}`),
    cards,
  );
}

/**
 * Sections on the left, the chosen section's form on the right.
 * @param {{ editable: boolean; sections: Section[] }} data @param {string} base
 */
function settingsView(data, base) {
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const sections = data.sections.filter((s) => s.settings.length);
  const current = sections.find((s) => s.id === q.get('s')) ?? sections[0];
  if (!current) return h('div', { class: 'empty' }, 'No settings here.');
  const providers = sections.filter((s) => s.id.startsWith('auth.providers.'));
  const others = sections.filter((s) => !s.id.startsWith('auth.providers.'));
  const link = (/** @type {Section} */ s, /** @type {any} */ extra = null) =>
    h(
      'a',
      {
        href: `${base}?s=${encodeURIComponent(s.id)}`,
        class: ['settings-nav-item', s.id === current.id && 'active'],
        'aria-current': s.id === current.id ? 'page' : null,
      },
      h('span', null, s.title),
      extra,
    );
  const enabled = (/** @type {Section} */ s) =>
    s.settings.find((x) => x.key.endsWith('_ENABLED'))?.value === true &&
    s.settings.some((x) => x.key.endsWith('_CLIENT_ID') && x.value);
  const envBtn = envNamesToggle();
  if (sections.length === 1)
    return h(
      'div',
      { class: ['settings-single', showEnv() && 'show-env'] },
      h('div', { class: 'settings-bar' }, envBtn),
      sectionForm(current, data.editable),
    );
  const onCount = providers.filter(enabled).length;
  const inProviders = providers.includes(current);
  return h(
    'div',
    { class: ['settings-layout', showEnv() && 'show-env'] },
    h(
      'div',
      { class: 'settings-bar' },
      h(
        'nav',
        { class: 'settings-nav', 'aria-label': 'Sections' },
        others.map((s) => link(s)),
        providers.length
          ? h(
              'details',
              { class: 'settings-providers', open: inProviders || null },
              h(
                'summary',
                { class: ['settings-nav-item', inProviders && 'active'] },
                h('span', null, 'Sign-in providers'),
                h('span', { class: ['badge', onCount ? 'good' : ''] }, `${onCount} on`),
              ),
              h(
                'div',
                { class: 'settings-providers-list' },
                providers.map((s) =>
                  link(s, h('span', { class: ['badge', enabled(s) ? 'good' : ''] }, enabled(s) ? 'On' : 'Off')),
                ),
              ),
            )
          : null,
      ),
      envBtn,
    ),
    sectionForm(current, data.editable),
  );
}

const ENV_NAMES = 'bauta.studio.envNames';
const showEnv = () => {
  try {
    return localStorage.getItem(ENV_NAMES) === '1';
  } catch {
    return false;
  }
};

/** Settings show plain names; the environment variable behind each one is a click away. */
function envNamesToggle() {
  const btn = h(
    'button',
    {
      type: 'button',
      class: 'ghost small env-toggle',
      'aria-pressed': String(showEnv()),
      title: 'Show the environment variable behind each setting',
      onclick: () => {
        const on = !showEnv();
        try {
          localStorage.setItem(ENV_NAMES, on ? '1' : '0');
        } catch {
          /* private mode */
        }
        btn.setAttribute('aria-pressed', String(on));
        btn.closest('.settings-layout, .settings-single')?.classList.toggle('show-env', on);
      },
    },
    icon('code'),
    'Variable names',
  );
  return btn;
}

/** @param {Section} section @param {boolean} editable */
function sectionForm(section, editable) {
  /** @type {Map<string, () => { changed: boolean; value: any }>} */
  const readers = new Map();
  /** @type {Record<string, null>} */
  const resets = {};

  const save = async (/** @type {Record<string, any>} */ values) => {
    try {
      const r = await api.patch('/admin/v1/settings', { values });
      document.dispatchEvent(new Event('bauta:settings-saved'));
      toast(
        r.restart_required.length
          ? `Saved. ${r.restart_required.join(', ')} take${r.restart_required.length === 1 ? 's' : ''} effect after a restart.`
          : 'Saved. In effect on every server.',
      );
      await refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const fields = section.settings.map((s) => {
    const id = `set-${s.key}`;
    const control = fieldControl(s, id, editable);
    readers.set(s.key, control.read);
    const sourceBadge =
      s.source === 'stored'
        ? h(
            'span',
            { class: 'badge accent', title: `Changed by ${s.updated_by ?? '?'} ${when(s.updated_at)}` },
            'Changed',
          )
        : s.source === 'environment'
          ? h('span', { class: 'badge', title: `From the ${s.key} environment variable` }, 'Environment')
          : null;
    return h(
      'div',
      { class: ['setting-row', s.type === 'bool' && 'setting-bool'], 'data-setting': s.key },
      h(
        'div',
        { class: 'setting-text' },
        h('label', { for: id }, s.label),
        s.help && h('p', { class: 'fine' }, s.help),
        h(
          'p',
          { class: 'setting-meta' },
          h('code', null, s.key),
          sourceBadge,
          s.restart &&
            h(
              'span',
              { class: ['badge', s.pending_restart ? 'warn' : ''] },
              s.pending_restart ? 'Restart pending' : 'Needs restart',
            ),
          s.source === 'stored' && editable
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'link',
                  onclick: () => save({ [s.key]: null }),
                  title: 'Remove the stored value and use the environment (or the default) again',
                },
                'Reset',
              )
            : null,
        ),
      ),
      h('div', { class: 'setting-control' }, control.el, s.unit && h('span', { class: 'unit' }, s.unit)),
    );
  });

  const form = h(
    'form',
    {
      class: 'card settings-card',
      onsubmit: (/** @type {Event} */ e) => {
        e.preventDefault();
        /** @type {Record<string, any>} */
        const values = { ...resets };
        for (const [key, read] of readers) {
          const r = read();
          if (r.changed) values[key] = r.value;
        }
        if (!Object.keys(values).length) return toast('Nothing changed');
        void save(values);
      },
    },
    h('header', null, h('h2', null, section.title), h('p', { class: 'fine' }, section.description)),
    editable
      ? null
      : h(
          'p',
          { class: 'callout' },
          'Settings on this installation come from the environment only (SETTINGS_EDITABLE=false).',
        ),
    fields,
    h(
      'footer',
      null,
      section.id === 'auth.email' && editable
        ? h('button', { type: 'button', class: 'secondary', onclick: () => testEmail() }, 'Send test email')
        : null,
      editable ? h('button', { type: 'submit' }, 'Save changes') : null,
    ),
  );
  return form;
}

/**
 * One input per setting type, and how to read whether it changed.
 * @param {Setting} s @param {string} id @param {boolean} editable
 * @returns {{ el: HTMLElement; read: () => { changed: boolean; value: any } }}
 */
function fieldControl(s, id, editable) {
  const disabled = !editable;
  switch (s.type) {
    case 'bool': {
      const el = /** @type {HTMLInputElement} */ (
        h('input', { id, type: 'checkbox', role: 'switch', class: 'switch', checked: s.value === true, disabled })
      );
      return { el, read: () => ({ changed: el.checked !== (s.value === true), value: el.checked }) };
    }
    case 'int':
    case 'number': {
      const el = /** @type {HTMLInputElement} */ (
        h('input', {
          id,
          type: 'number',
          value: s.value ?? '',
          min: s.min ?? undefined,
          max: s.max ?? undefined,
          step: s.type === 'int' ? 1 : 'any',
          disabled,
        })
      );
      return {
        el,
        read: () => ({ changed: el.value !== '' && Number(el.value) !== s.value, value: Number(el.value) }),
      };
    }
    case 'enum': {
      const el = /** @type {HTMLSelectElement} */ (
        h(
          'select',
          { id, disabled },
          (s.options ?? []).map((o) => h('option', { value: o, selected: o === (s.value ?? '') }, o || '(none)')),
        )
      );
      return { el, read: () => ({ changed: el.value !== (s.value ?? ''), value: el.value }) };
    }
    case 'list': {
      const now = (Array.isArray(s.value) ? s.value : []).join('\n');
      const el = /** @type {HTMLTextAreaElement} */ (
        h('textarea', { id, rows: 3, placeholder: s.placeholder ?? 'One per line', disabled }, now)
      );
      const norm = (/** @type {string} */ t) =>
        t
          .split(/[\n,]/)
          .map((x) => x.trim())
          .filter(Boolean);
      return {
        el,
        read: () => ({ changed: norm(el.value).join('\n') !== norm(now).join('\n'), value: norm(el.value) }),
      };
    }
    case 'secret': {
      // Secrets are never sent back: an empty box keeps the current value.
      const el = /** @type {HTMLInputElement} */ (
        h('input', {
          id,
          type: 'password',
          autocomplete: 'new-password',
          placeholder: s.is_set ? '•••••••• (set; type to replace)' : (s.placeholder ?? 'Not set'),
          disabled,
        })
      );
      return { el, read: () => ({ changed: el.value !== '', value: el.value }) };
    }
    case 'json':
    case 'text': {
      const now =
        s.type === 'json' && s.value !== null && typeof s.value !== 'string'
          ? JSON.stringify(s.value, null, 2)
          : (s.value ?? '');
      const el = /** @type {HTMLTextAreaElement} */ (
        h(
          'textarea',
          { id, rows: s.type === 'json' ? 5 : 3, placeholder: s.placeholder ?? '', disabled, spellcheck: false },
          now,
        )
      );
      return { el, read: () => ({ changed: el.value.trim() !== String(now).trim(), value: el.value }) };
    }
    default: {
      const el = /** @type {HTMLInputElement} */ (
        h('input', {
          id,
          type: s.type === 'url' ? 'url' : 'text',
          value: s.value ?? '',
          placeholder: s.placeholder ?? '',
          disabled,
          autocomplete: 'off',
        })
      );
      return { el, read: () => ({ changed: el.value !== (s.value ?? ''), value: el.value }) };
    }
  }
}

async function testEmail() {
  const v = await formDialog(
    'Send a test email',
    [{ name: 'to', label: 'Send to', type: 'email', required: true, placeholder: 'you@example.com' }],
    'Send',
  );
  if (!v) return;
  try {
    const r = await api.post('/admin/v1/settings/test-email', { to: v.to });
    toast(
      r.mode === 'smtp'
        ? `Test email sent to ${v.to}.`
        : `No SMTP server is set: the email was written to the server log (${r.mode}).`,
    );
  } catch (e) {
    reportError(e);
  }
}
