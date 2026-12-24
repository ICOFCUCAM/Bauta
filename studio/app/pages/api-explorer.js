// @ts-check
import { api } from '../api.js';
import { copyText, h, icon } from '../dom.js';
import { reportError } from '../main.js';

/**
 * API explorer (transformation plan, phase E2): send a request to the project's own REST API and see
 * exactly what an app would get, as the public (publishable key), as one of the app's users (a
 * read-only impersonation, audited) or with Studio's own access, which bypasses row level security.
 */

/** @typedef {{ method: string; path: string; body?: string; note: string }} Preset */

/** @param {any} schema @returns {[string, Preset[]][]} */
function presets(schema) {
  /** @type {[string, Preset[]][]} */
  const groups = [];
  const tables = /** @type {any[]} */ (schema.tables);
  for (const t of tables) {
    const cols = /** @type {any[]} */ (t.columns);
    const pk = t.primary_key?.[0] ?? cols[0]?.name ?? 'id';
    const sample = Object.fromEntries(
      cols
        .filter((c) => !c.default && !c.generated && !c.identity)
        .slice(0, 4)
        .map((c) => [c.name, /int|numeric|real|double/.test(c.type) ? 0 : /bool/.test(c.type) ? false : '']),
    );
    /** @type {Preset[]} */
    const list = [{ method: 'GET', path: `/rest/v1/${t.name}?select=*&limit=10`, note: 'Read rows' }];
    if (t.kind !== 'view')
      list.push(
        { method: 'POST', path: `/rest/v1/${t.name}`, body: JSON.stringify(sample, null, 2), note: 'Insert a row' },
        {
          method: 'PATCH',
          path: `/rest/v1/${t.name}?${pk}=eq.`,
          body: JSON.stringify(sample, null, 2),
          note: 'Change rows',
        },
        { method: 'DELETE', path: `/rest/v1/${t.name}?${pk}=eq.`, note: 'Delete rows' },
      );
    groups.push([t.name, list]);
  }
  const fns = /** @type {any[]} */ (schema.functions);
  if (fns.length)
    groups.push([
      'Functions',
      fns.map((f) => ({
        method: 'POST',
        path: `/rest/v1/rpc/${f.name}`,
        body: JSON.stringify(Object.fromEntries((f.args ?? []).map((/** @type {any} */ a) => [a.name, null])), null, 2),
        note: `Call ${f.name}`,
      })),
    ]);
  return groups;
}

/**
 * A path on this project's own REST, storage, GraphQL, functions or auth API, on this origin.
 * @param {string} p
 */
export function apiPath(p) {
  if (!/^\/(rest|storage|graphql|functions|auth)\/v1(\/|\?|$)/.test(p)) return false;
  try {
    return new URL(p, location.origin).origin === location.origin;
  } catch {
    return false;
  }
}

export async function explorerPage() {
  const [schema, keys] = await Promise.all([
    api.get('/admin/v1/schema'),
    api.get('/admin/v1/api-keys').catch(() => ({ items: [] })),
  ]);
  const publishable =
    keys.items.find((/** @type {any} */ k) => k.kind === 'publishable' && !k.revoked_at)?.value ??
    (await api
      .get('/admin/v1/keys')
      .then((/** @type {any} */ k) => k.anon_key)
      .catch(() => null));
  const groups = presets(schema);

  const method = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Method' },
      ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].map((m) => h('option', { value: m }, m)),
    )
  );
  const path = /** @type {HTMLInputElement} */ (
    h('input', {
      'aria-label': 'Path',
      class: 'mono',
      value: groups[0]?.[1][0].path ?? '/rest/v1/',
      spellcheck: 'false',
    })
  );
  const body = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { 'aria-label': 'Body', class: 'mono', rows: 6, spellcheck: 'false', placeholder: '{ }' })
  );
  const prefer = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Prefer' },
      [
        ['', 'Default response'],
        ['return=representation', 'Return the changed rows'],
        ['count=exact', 'Count rows (Content-Range)'],
        ['return=representation,count=exact', 'Both'],
      ].map(([v, l]) => h('option', { value: v }, l)),
    )
  );
  const as = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Send as' },
      h('option', { value: 'anon' }, 'The public (publishable key)'),
      api.can('users:impersonate') ? h('option', { value: 'user' }, 'One of your users (read-only)') : null,
      h('option', { value: 'studio' }, 'Your Studio access (bypasses row level security)'),
    )
  );
  const userEmail = /** @type {HTMLInputElement} */ (
    h('input', { 'aria-label': 'User email', type: 'email', placeholder: 'user@example.com' })
  );
  const userRow = h('label', { class: 'field', hidden: true }, h('span', null, 'User'), userEmail);
  as.addEventListener('change', () => {
    userRow.hidden = as.value !== 'user';
  });
  const result = h('div', { class: 'explorer-result' });
  const snippet = h('pre', { class: 'code explorer-curl' });
  /** @type {{ email: string; token: string; until: number } | null} */
  let userToken = null;

  const showSnippet = () => {
    const key = as.value === 'anon' ? (publishable ?? '$BAUTA_PUBLISHABLE_KEY') : '$BAUTA_KEY';
    const lines = [`curl -X ${method.value} '${location.origin}${path.value}'`, `  -H "apikey: ${key}"`];
    if (as.value === 'user') lines.push('  -H "Authorization: Bearer $USER_ACCESS_TOKEN"');
    if (prefer.value) lines.push(`  -H "Prefer: ${prefer.value}"`);
    if (body.value.trim() && method.value !== 'GET' && method.value !== 'DELETE')
      lines.push('  -H "Content-Type: application/json"', `  -d '${body.value.trim().replace(/'/g, "'\\''")}'`);
    snippet.textContent = lines.join(' \\\n');
  };
  for (const el of [method, path, body, prefer, as]) el.addEventListener('input', showSnippet);
  as.addEventListener('change', showSnippet);
  method.addEventListener('change', showSnippet);
  prefer.addEventListener('change', showSnippet);

  /** @param {Preset} p */
  const choose = (p) => {
    method.value = p.method;
    path.value = p.path;
    body.value = p.body ?? '';
    showSnippet();
    path.focus();
  };

  const userAccess = async () => {
    const email = userEmail.value.trim().toLowerCase();
    if (!email) throw new Error('Enter the email of the user to act as.');
    if (userToken && userToken.email === email && userToken.until > Date.now() / 1000 + 30) return userToken.token;
    const found = await api.get('/auth/v1/admin/users', { query: { filter: email, per_page: 5 } });
    const list = /** @type {any[]} */ (found.users ?? found);
    const u = list.find((x) => String(x.email).toLowerCase() === email);
    if (!u) throw new Error(`No user with the email ${email}.`);
    const imp = await api.post(`/auth/v1/admin/users/${u.id}/impersonate`, {
      reason: 'API explorer in Studio',
      minutes: 15,
      read_only: true,
    });
    userToken = { email, token: imp.access_token, until: imp.expires_at };
    return userToken.token;
  };

  const send = async () => {
    send_.disabled = true;
    result.replaceChildren(h('p', { class: 'muted' }, 'Sending…'));
    try {
      // Only this project's own APIs: a path like //other.example would send the key to another site.
      if (!apiPath(path.value))
        throw new Error('The path must be one of this project’s APIs, such as /rest/v1/<table>.');
      /** @type {Record<string, string>} */
      const headers = {};
      if (prefer.value) headers.prefer = prefer.value;
      let anonymous = true;
      if (as.value === 'anon') {
        if (!publishable) throw new Error('This project has no publishable key. Create one under API keys.');
        headers.apikey = publishable;
      } else if (as.value === 'user') {
        if (!publishable) throw new Error('This project has no publishable key. Create one under API keys.');
        headers.apikey = publishable;
        headers.authorization = `Bearer ${await userAccess()}`;
      } else anonymous = false;
      const text = body.value.trim();
      const withBody = text && method.value !== 'GET' && method.value !== 'DELETE';
      if (withBody) {
        try {
          JSON.parse(text);
        } catch {
          throw new Error('The body is not valid JSON.');
        }
        headers['content-type'] = 'application/json';
      }
      const started = performance.now();
      /** @type {Response} */
      const res = await api.request(method.value, path.value, {
        anonymous,
        headers,
        raw: withBody ? text : undefined,
        as: 'response',
      });
      const ms = Math.round(performance.now() - started);
      const raw = await res.text();
      let pretty = raw;
      try {
        pretty = JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        /* not JSON */
      }
      const shown = ['content-type', 'content-range', 'x-request-id', 'ratelimit-remaining', 'location'];
      result.replaceChildren(
        h(
          'div',
          { class: 'row explorer-status' },
          h('span', { class: ['badge', res.ok ? 'good' : 'bad'] }, `${res.status} ${res.statusText}`),
          h('span', { class: 'muted' }, `${ms} ms · ${raw.length.toLocaleString()} bytes`),
        ),
        h(
          'dl',
          { class: 'explorer-headers' },
          shown
            .filter((k) => res.headers.get(k))
            .flatMap((k) => [h('dt', null, k), h('dd', { class: 'mono' }, /** @type {string} */ (res.headers.get(k)))]),
        ),
        h('pre', { class: 'code explorer-body' }, pretty || '(empty)'),
      );
    } catch (e) {
      result.replaceChildren(h('p', { class: 'callout bad' }, /** @type {Error} */ (e).message));
      if (!(e instanceof Error) || /** @type {any} */ (e).status) reportError(e);
    } finally {
      send_.disabled = false;
    }
  };
  const send_ = /** @type {HTMLButtonElement} */ (h('button', { onclick: () => void send() }, icon('play'), 'Send'));
  path.addEventListener('keydown', (e) => {
    if (/** @type {KeyboardEvent} */ (e).key === 'Enter') void send();
  });
  // #/api/~explorer?method=GET&path=/rest/v1/… (from the API docs' Try it) fills in the request.
  const wanted = new URLSearchParams(location.hash.split('?').slice(1).join('?'));
  const wantedPath = wanted.get('path');
  if (wantedPath && apiPath(wantedPath)) {
    path.value = wantedPath;
    const m = (wanted.get('method') ?? 'GET').toUpperCase();
    if (['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(m)) method.value = m;
  }
  showSnippet();

  return h(
    'div',
    { class: 'explorer' },
    h(
      'nav',
      { class: 'explorer-presets', 'aria-label': 'Endpoints' },
      groups.length ? null : h('p', { class: 'muted' }, 'No tables in the API schema yet.'),
      groups.map(([name, list]) =>
        h(
          'details',
          { open: groups.length < 6 },
          h('summary', null, name),
          list.map((p) =>
            h(
              'button',
              { class: 'ghost small', onclick: () => choose(p) },
              h('span', { class: `method m-${p.method.toLowerCase()}` }, p.method),
              p.note,
            ),
          ),
        ),
      ),
    ),
    h(
      'section',
      { class: 'card explorer-form' },
      h('div', { class: 'row explorer-line' }, method, path, send_),
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'field' }, h('span', null, 'Send as'), as),
        userRow,
        h('label', { class: 'field' }, h('span', null, 'Prefer'), prefer),
      ),
      h('label', { class: 'field' }, h('span', null, 'Body (JSON)'), body),
      result,
      h(
        'details',
        null,
        h('summary', null, 'The same request with curl'),
        snippet,
        h(
          'button',
          { class: 'ghost small', onclick: () => void copyText(snippet.textContent ?? '') },
          icon('copy'),
          'Copy',
        ),
      ),
      h(
        'p',
        { class: 'muted fine' },
        'Acting as a user starts a 15-minute read-only impersonation, recorded in the audit log. Your Studio access is never shown in the curl line.',
      ),
    ),
  );
}
