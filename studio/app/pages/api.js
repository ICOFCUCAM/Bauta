// @ts-check
import { api } from '../api.js';
import { h, icon, pageHeader, toast } from '../dom.js';
import { reportError } from '../main.js';

/** @param {string} text */
function copy(text) {
  navigator.clipboard?.writeText(text).then(
    () => toast('Copied'),
    () => toast('Copy failed', 'error'),
  );
}

export async function apiPage() {
  const origin = location.origin;
  // The anon key is public by design; the service key is the one Studio already holds.
  const anonKey = await api.request('GET', '/admin/v1/keys', { as: 'json' }).then(
    (/** @type {any} */ r) => r.anon_key,
    () => null,
  );

  const downloadTypes = async () => {
    try {
      const text = await api.request('GET', '/rest/v1/_types', { as: 'text' });
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      const a = h('a', { href: url, download: 'database.types.ts' });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      reportError(e);
    }
  };

  const snippet = `import { createClient } from '@stopalava/client';

const stopalava = createClient('${origin}', '${anonKey ?? '<anon key>'}');
const { data, error } = await stopalava.from('todos').select('*');`;

  return h(
    'div',
    null,
    pageHeader('API & keys', null, 'Connect your apps'),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Project URL'),
      h(
        'div',
        { class: 'copy-row' },
        h('code', null, origin),
        h('button', { class: 'ghost', onclick: () => copy(origin) }, 'Copy'),
      ),
      h('h2', null, 'anon key'),
      h('p', { class: 'muted' }, 'Safe to use in browsers and apps: row level security decides what it can do.'),
      anonKey
        ? h(
            'div',
            { class: 'copy-row' },
            h('code', { class: 'key' }, anonKey),
            h('button', { class: 'ghost', onclick: () => copy(anonKey) }, 'Copy'),
          )
        : h('p', null, 'Unavailable'),
      h('h2', null, 'service_role key'),
      h(
        'p',
        { class: 'muted' },
        'Bypasses row level security and can do anything. Keep it on your servers only, never in a browser or app. For people and automation, prefer access tokens (Access page).',
      ),
      api.me?.kind === 'service_key'
        ? h('button', { class: 'secondary', onclick: () => api.key && copy(api.key) }, 'Copy service_role key')
        : h(
            'p',
            null,
            'You signed in with an access token. The service key is available on the server: ',
            h('code', null, 'npm run keys'),
            '.',
          ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Client'),
      h('pre', null, snippet),
      h('button', { class: 'ghost', onclick: () => copy(snippet) }, 'Copy'),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Reference'),
      h(
        'div',
        { class: 'toolbar' },
        h('button', { class: 'secondary', onclick: downloadTypes }, icon('download'), 'TypeScript types'),
        h(
          'a',
          { class: 'button secondary', href: '/openapi.json', target: '_blank', rel: 'noopener noreferrer' },
          'OpenAPI document',
        ),
      ),
    ),
  );
}
