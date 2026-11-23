// @ts-check
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, icon, pageHeader, replace, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

const TEMPLATE = `// Runs in a sandbox: no files, no env except declared secrets, and
// outbound fetch only to public hosts (or this function's allowed_hosts).
Deno.serve(async (req) => {
  const { name = 'world' } = req.method === 'POST' ? await req.json() : {};
  return Response.json({ message: \`Hello, \${name}!\` });
});
`;

export async function functionsPage() {
  const [{ available, functions }, secrets] = await Promise.all([
    api.get('/admin/v1/functions'),
    api.get('/admin/v1/function-secrets'),
  ]);

  const create = async () => {
    const v = await formDialog(
      'New function',
      [
        {
          name: 'name',
          label: 'Name',
          required: true,
          placeholder: 'hello-world',
          hint: 'Lowercase letters, digits, - and _',
        },
      ],
      'Create',
    );
    if (!v) return;
    try {
      await api.put(`/admin/v1/functions/${encodeURIComponent(v.name)}`, { source: TEMPLATE });
      toast(`Function ${v.name} deployed`);
      location.hash = `#/functions/${encodeURIComponent(v.name)}`;
    } catch (e) {
      reportError(e);
    }
  };

  const setSecret = async () => {
    const v = await formDialog(
      'Set secret',
      [
        {
          name: 'name',
          label: 'Name',
          required: true,
          placeholder: 'STRIPE_API_KEY',
          hint: 'A-Z, 0-9 and _. Available to all functions as an environment variable.',
        },
        { name: 'value', label: 'Value', type: 'password', required: true },
      ],
      'Save',
    );
    if (!v) return;
    try {
      await api.put(`/admin/v1/function-secrets/${encodeURIComponent(v.name)}`, { value: v.value });
      toast(`Secret ${v.name} saved`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    pageHeader(
      'Edge Functions',
      h('button', { onclick: create, disabled: !available }, icon('plus'), 'New function'),
      'Server-side code in a locked-down Deno sandbox, at /functions/v1/<name>',
    ),
    !available
      ? h(
          'div',
          { class: 'callout bad' },
          'Deno was not found on this server, so functions are disabled. Install the `deno` npm package or set DENO_PATH.',
        )
      : null,
    functions.length === 0
      ? empty('No functions yet.')
      : h(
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
                ['Name', 'Version', 'Auth', 'Limits', 'Outbound', 'Updated'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              functions.map((/** @type {any} */ f) =>
                h(
                  'tr',
                  { class: 'clickable', onclick: () => (location.hash = `#/functions/${encodeURIComponent(f.name)}`) },
                  h(
                    'td',
                    null,
                    h('a', { href: `#/functions/${encodeURIComponent(f.name)}` }, f.name),
                    f.service_key
                      ? h('span', { class: 'badge warn', title: 'Has the service_role key' }, 'service key')
                      : null,
                  ),
                  h('td', null, `v${f.version}`),
                  h(
                    'td',
                    null,
                    f.verify_jwt
                      ? h('span', { class: 'badge good' }, 'key required')
                      : h('span', { class: 'badge warn' }, 'public'),
                  ),
                  h('td', null, `${f.timeout_ms / 1000}s · ${f.memory_mb} MB`),
                  h('td', null, f.allowed_hosts ? f.allowed_hosts.join(', ') : 'any public host'),
                  h('td', null, when(f.updated_at)),
                ),
              ),
            ),
          ),
        ),
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Secrets'),
      h('button', { class: 'secondary', onclick: setSecret }, icon('plus'), 'Set secret'),
    ),
    h(
      'p',
      { class: 'muted' },
      'Encrypted at rest and write-only: values are never shown again. STOPALAVA_URL and STOPALAVA_ANON_KEY are always available.',
    ),
    secrets.length === 0
      ? empty('No secrets.')
      : h(
          'ul',
          { class: 'plain card' },
          secrets.map((/** @type {any} */ s) =>
            h(
              'li',
              { class: 'row-between' },
              h(
                'span',
                null,
                h('code', null, s.name),
                h('span', { class: 'muted' }, ` · updated ${when(s.updated_at)}`),
              ),
              h(
                'button',
                {
                  class: 'ghost',
                  'aria-label': `Delete secret ${s.name}`,
                  onclick: async () => {
                    if (!(await confirmDialog(`Delete secret ${s.name}?`))) return;
                    try {
                      await api.del(`/admin/v1/function-secrets/${encodeURIComponent(s.name)}`);
                      toast('Secret deleted');
                      refresh();
                    } catch (e) {
                      reportError(e);
                    }
                  },
                },
                icon('trash'),
              ),
            ),
          ),
        ),
  );
}

/** @param {string[]} params */
export async function functionPage(params) {
  const name = params[0];
  const [fn, logs] = await Promise.all([
    api.get(`/admin/v1/functions/${encodeURIComponent(name)}`),
    api.get(`/admin/v1/functions/${encodeURIComponent(name)}/logs`, { limit: 30 }),
  ]);

  const editor = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { class: 'sql-editor', spellcheck: 'false', 'aria-label': 'Function source' }, fn.source)
  );
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
    }
  });
  const status = h('span', { class: 'muted' }, `v${fn.version}`);

  const deploy = async () => {
    replace(status, 'Deploying…');
    try {
      const r = await api.put(`/admin/v1/functions/${encodeURIComponent(name)}`, { source: editor.value });
      replace(status, `v${r.version} deployed`);
      toast(`Deployed v${r.version}`);
    } catch (e) {
      replace(status, 'Deploy failed');
      reportError(e);
    }
  };

  const settings = async () => {
    const v = await formDialog('Function settings', [
      {
        name: 'verify_jwt',
        label: 'Require an API key or user token to invoke',
        type: 'checkbox',
        value: fn.verify_jwt,
      },
      { name: 'timeout', label: 'Timeout (seconds, max 60)', type: 'number', value: fn.timeout_ms / 1000 },
      { name: 'memory', label: 'Memory (MB, 32–1024)', type: 'number', value: fn.memory_mb },
      {
        name: 'hosts',
        label: 'Allowed outbound hosts (comma-separated; empty = any public host)',
        value: (fn.allowed_hosts ?? []).join(', '),
        placeholder: 'api.stripe.com, *.example.com',
      },
      {
        name: 'service_key',
        label: 'Give this function the service_role key (bypasses RLS: only if needed)',
        type: 'checkbox',
        value: fn.service_key,
      },
    ]);
    if (!v) return;
    const hosts = v.hosts
      .split(',')
      .map((/** @type {string} */ s) => s.trim())
      .filter(Boolean);
    try {
      await api.put(`/admin/v1/functions/${encodeURIComponent(name)}`, {
        source: editor.value,
        verify_jwt: v.verify_jwt,
        timeout_ms: Math.round(Number(v.timeout) * 1000),
        memory_mb: Number(v.memory),
        allowed_hosts: hosts.length ? hosts : null,
        service_key: v.service_key,
      });
      toast('Settings saved');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  // Test panel
  const method = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Method' },
      ['POST', 'GET', 'PUT', 'PATCH', 'DELETE'].map((m) => h('option', { value: m }, m)),
    )
  );
  const body = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { rows: 4, 'aria-label': 'Request body', placeholder: '{"name": "Ada"}' }, '{"name": "Ada"}')
  );
  const result = h('div');
  const logPanel = h('div');
  /** @param {any[]} list */
  const renderLogs = (list) =>
    replace(
      logPanel,
      list.length === 0 ? empty('No invocations yet.') : h('div', { class: 'stack' }, list.map(logEntry)),
    );
  renderLogs(logs);
  /** The log row is written just after the response; poll briefly until it shows up. */
  const refreshLogs = async (/** @type {number} */ known) => {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const latest = await api.get(`/admin/v1/functions/${encodeURIComponent(name)}/logs`, { limit: 30 });
      if (latest.length && latest[0].id !== known) return renderLogs(latest);
    }
  };

  const invoke = async () => {
    const known = logs[0]?.id;
    replace(result, h('div', { class: 'loading' }, 'Running…'));
    const t0 = performance.now();
    try {
      const res = await api.request(method.value, `/functions/v1/${encodeURIComponent(name)}`, {
        raw: ['GET', 'DELETE'].includes(method.value) ? undefined : body.value,
        headers: { 'content-type': 'application/json' },
        as: 'response',
      });
      const text = await res.text();
      replace(
        result,
        h(
          'div',
          { class: ['callout', res.ok ? 'good' : 'bad'] },
          h('strong', null, `${res.status} · ${Math.round(performance.now() - t0)} ms`),
        ),
        h('pre', null, text),
      );
      void refreshLogs(known);
    } catch (e) {
      replace(result, h('div', { class: 'callout bad' }, /** @type {Error} */ (e).message));
    }
  };

  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/functions' }, '← All functions')),
    pageHeader(
      name,
      [
        h('button', { class: 'secondary', onclick: settings }, 'Settings'),
        h(
          'button',
          {
            class: 'danger-ghost',
            onclick: async () => {
              if (!(await confirmDialog(`Delete function "${name}"?`))) return;
              try {
                await api.del(`/admin/v1/functions/${encodeURIComponent(name)}`);
                toast('Function deleted');
                location.hash = '#/functions';
              } catch (e) {
                reportError(e);
              }
            },
          },
          icon('trash'),
          'Delete',
        ),
      ],
      h(
        'span',
        null,
        h('code', null, `${location.origin}/functions/v1/${name}`),
        ' · ',
        fn.verify_jwt ? 'key required' : 'public',
        fn.service_key ? ' · has service key' : '',
      ),
    ),
    h(
      'div',
      { class: 'card sql-card' },
      editor,
      h(
        'div',
        { class: 'toolbar' },
        h('button', { onclick: deploy }, icon('upload'), 'Deploy'),
        h('span', { class: 'spacer' }),
        status,
      ),
    ),
    h(
      'div',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Test'),
        h(
          'div',
          { class: 'stack' },
          h(
            'div',
            { class: 'toolbar' },
            method,
            h('button', { class: 'secondary', onclick: invoke }, icon('play'), 'Invoke'),
          ),
          body,
          result,
        ),
      ),
      h('div', { class: 'card' }, h('h2', null, 'Recent invocations'), logPanel),
    ),
  );
}

/** @param {any} l */
function logEntry(l) {
  const blocked = (l.egress ?? []).filter((/** @type {any} */ e) => e.error);
  return h(
    'details',
    { class: 'log-entry' },
    h(
      'summary',
      null,
      h('span', { class: ['badge', l.status >= 500 ? 'bad' : l.status >= 400 ? 'warn' : 'good'] }, String(l.status)),
      ` ${l.method} ${l.path} · ${l.duration_ms} ms · ${when(l.at)}`,
      blocked.length ? h('span', { class: 'badge bad' }, `${blocked.length} blocked fetch`) : null,
    ),
    l.error ? h('p', { class: 'error' }, l.error) : null,
    l.logs.length
      ? h('pre', null, l.logs.map((/** @type {any} */ x) => `[${x.level}] ${x.msg}`).join('\n'))
      : h('p', { class: 'muted' }, 'No console output.'),
    l.egress.length
      ? h(
          'ul',
          { class: 'plain' },
          l.egress.map((/** @type {any} */ e) =>
            h(
              'li',
              null,
              h('code', null, e.url),
              ' → ',
              e.error ? h('span', { class: 'error' }, e.error) : String(e.status ?? ''),
            ),
          ),
        )
      : null,
  );
}
