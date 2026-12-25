// @ts-check
import { api } from '../api.js';
import {
  bytes,
  codeEditorKeys,
  confirmDialog,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  pageHeader,
  replace,
  toast,
  when,
  emptyArt,
  copyText,
  openIfLinked,
  stat,
} from '../dom.js';
import { barChart } from '../charts.js';
import { refresh, reportError } from '../main.js';

import { FUNCTION_TEMPLATES } from './function-templates.js';

/**
 * A function's outbound policy in words.
 * @param {{ egress: string, allowed_hosts: string[] | null, default_outbound: string }} f
 */
function egressLabel(f) {
  if (f.egress === 'none') return 'none (only this project’s API)';
  if (f.egress === 'allow_list') return (f.allowed_hosts ?? []).join(', ');
  return `project default (${f.default_outbound === 'none' ? 'none' : 'any public host'})`;
}

export async function functionsPage() {
  const [{ available, functions, sandbox }, secrets, variables] = await Promise.all([
    api.get('/admin/v1/functions'),
    api.get('/admin/v1/function-secrets'),
    api.get('/admin/v1/function-variables'),
  ]);

  const scopeOf = (/** @type {string} */ text) =>
    text.trim()
      ? text
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
      : null;
  /** @param {any} [current] */
  const setVariable = async (current) => {
    const v = await formDialog(
      current ? `Edit ${current.name}` : 'Add variable',
      [
        ...(current
          ? []
          : [
              {
                name: 'name',
                label: 'Name',
                required: true,
                placeholder: 'APP_REGION',
                hint: 'A-Z, 0-9 and _. Available as an environment variable.',
              },
            ]),
        { name: 'value', label: 'Value', required: true, value: current?.value ?? '' },
        { name: 'description', label: 'Description', value: current?.description ?? '' },
        {
          name: 'functions',
          label: 'Only for these functions (comma-separated; empty = all)',
          value: (current?.functions ?? []).join(', '),
        },
      ],
      'Save',
    );
    if (!v) return;
    const name = current?.name ?? v.name;
    try {
      await api.put(`/admin/v1/function-variables/${encodeURIComponent(name)}`, {
        value: v.value,
        description: v.description,
        functions: scopeOf(v.functions),
      });
      toast(`Variable ${name} saved`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const create = async () => {
    const v = await newFunctionDialog();
    if (!v) return;
    const path = `/admin/v1/functions/${encodeURIComponent(v.name)}`;
    try {
      // Deploying is an upsert: never replace a live function with the template.
      const { functions } = /** @type {{ functions: { name: string }[] }} */ (await api.get('/admin/v1/functions'));
      const exists = functions.some((f) => f.name === v.name);
      if (exists) {
        toast(`A function named ${v.name} already exists; opened it instead`, 'error');
        location.hash = `#/functions/${encodeURIComponent(v.name)}`;
        return;
      }
      await api.put(path, { source: v.template.source, ...(v.template.serviceKey ? { service_key: true } : {}) });
      toast(
        v.template.secrets?.length
          ? `Function ${v.name} deployed. Set ${v.template.secrets.join(', ')} under Secrets before calling it.`
          : `Function ${v.name} deployed`,
      );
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
          hint: 'A-Z, 0-9 and _. Available as an environment variable.',
        },
        { name: 'value', label: 'Value', type: 'password', required: true },
        { name: 'description', label: 'Description', placeholder: 'What it is for, who issued it' },
        {
          name: 'functions',
          label: 'Only for these functions (comma-separated; empty = all)',
          placeholder: functions
            .map((/** @type {any} */ f) => f.name)
            .slice(0, 3)
            .join(', '),
        },
      ],
      'Save',
    );
    if (!v) return;
    try {
      await api.put(`/admin/v1/function-secrets/${encodeURIComponent(v.name)}`, {
        value: v.value,
        description: v.description,
        functions: v.functions.trim()
          ? v.functions
              .split(',')
              .map((/** @type {string} */ x) => x.trim())
              .filter(Boolean)
          : null,
      });
      toast(`Secret ${v.name} saved`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  if (available) openIfLinked(create);
  return h(
    'div',
    null,
    pageHeader('Edge Functions', h('button', { onclick: create, disabled: !available }, icon('plus'), 'New function'), [
      'Server-side code in a locked-down Deno sandbox, at /functions/v1/<name>. To run functions on a schedule, on a table change or from a queue, with SQL and HTTP steps between them, use ',
      h('a', { href: '#/workflows' }, 'Workflows'),
      '.',
    ]),
    !available
      ? h(
          'div',
          { class: 'callout bad' },
          sandbox?.mode === 'bubblewrap' && !sandbox.active
            ? `FUNCTIONS_SANDBOX=bubblewrap, but the OS sandbox does not work here (${sandbox.reason}), so functions are disabled.`
            : 'Deno was not found on this server, so functions are disabled. Install the `deno` npm package or set DENO_PATH.',
        )
      : sandbox && !sandbox.active && sandbox.mode !== 'off'
        ? h(
            'div',
            { class: 'callout warn' },
            `Functions run without the OS sandbox (Deno's permissions only): ${sandbox.reason}. See docs/functions.md, "OS sandbox".`,
          )
        : null,
    sandbox?.active
      ? h(
          'p',
          { class: 'fine' },
          `OS sandbox: on (bubblewrap, user ${sandbox.uid}, at most ${sandbox.rlimits.open_files} open files and ${sandbox.rlimits.file_size_mb} MB files).`,
        )
      : null,
    functions.length === 0
      ? emptyArt(
          'functions',
          'No functions yet. Deploy one to run server-side code with versions, secrets, schedules and tests.',
        )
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
                  h(
                    'td',
                    null,
                    `${f.timeout_ms / 1000}s · ${f.memory_mb} MB · ${f.effective_cpu_ms} ms CPU${f.warm_instances ? ` · ${f.warm_now}/${f.warm_instances} warm` : ''}`,
                  ),
                  h('td', null, egressLabel(f)),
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
      'Encrypted at rest and write-only: values are never shown again. BAUTA_URL and BAUTA_ANON_KEY are always available.',
    ),
    secrets.length === 0
      ? empty('No secrets.')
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
                ['Secret', 'Available to', 'Version', 'Changed', 'Last given to a call', ''].map((x) =>
                  h('th', null, x),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              secrets.map((/** @type {any} */ s) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('code', null, s.name),
                    s.description ? h('div', { class: 'muted fine' }, s.description) : null,
                  ),
                  h(
                    'td',
                    null,
                    s.functions
                      ? s.functions.map((/** @type {string} */ f) => h('span', { class: 'badge' }, f))
                      : 'all functions',
                  ),
                  h('td', null, `v${s.version}`),
                  h('td', null, when(s.updated_at)),
                  h('td', null, s.last_used_at ? when(s.last_used_at) : h('span', { class: 'muted' }, 'never')),
                  h(
                    'td',
                    { class: 'row-actions' },
                    s.previous_versions.length
                      ? h(
                          'button',
                          {
                            class: 'ghost small',
                            onclick: async () => {
                              const prev = s.previous_versions[0];
                              if (
                                !(await confirmDialog(
                                  `Restore the value of ${s.name} from v${prev}? The current value is kept as v${s.version}.`,
                                  'Restore',
                                ))
                              )
                                return;
                              try {
                                await api.post(`/admin/v1/function-secrets/${encodeURIComponent(s.name)}/rollback`, {
                                  version: prev,
                                });
                                toast(`${s.name} restored from v${prev}`);
                                refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          `Restore v${s.previous_versions[0]}`,
                        )
                      : null,
                    h(
                      'button',
                      {
                        class: 'ghost small',
                        'aria-label': `Delete secret ${s.name}`,
                        onclick: async () => {
                          if (!(await confirmDialog(`Delete secret ${s.name} and its earlier versions?`))) return;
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
            ),
          ),
        ),
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Variables'),
      h('button', { class: 'secondary', onclick: () => setVariable() }, icon('plus'), 'Add variable'),
    ),
    h(
      'p',
      { class: 'muted' },
      'Configuration that is not secret, such as a region or a feature flag: stored and shown in clear. Put keys and passwords in Secrets.',
    ),
    variables.length === 0
      ? empty('No variables.')
      : h(
          'div',
          { class: 'grid-wrap' },
          h(
            'table',
            { class: 'grid', 'aria-label': 'Variables' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Variable', 'Value', 'Available to', 'Changed', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              variables.map((/** @type {any} */ v) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('code', null, v.name),
                    v.description ? h('div', { class: 'muted fine' }, v.description) : null,
                  ),
                  h('td', null, h('code', null, v.value)),
                  h(
                    'td',
                    null,
                    v.functions
                      ? v.functions.map((/** @type {string} */ f) => h('span', { class: 'badge' }, f))
                      : 'all functions',
                  ),
                  h('td', null, when(v.updated_at)),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h(
                      'button',
                      { class: 'ghost small', 'aria-label': `Edit variable ${v.name}`, onclick: () => setVariable(v) },
                      'Edit',
                    ),
                    h(
                      'button',
                      {
                        class: 'ghost small',
                        'aria-label': `Delete variable ${v.name}`,
                        onclick: async () => {
                          if (!(await confirmDialog(`Delete variable ${v.name}?`))) return;
                          try {
                            await api.del(`/admin/v1/function-variables/${encodeURIComponent(v.name)}`);
                            toast('Variable deleted');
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
            ),
          ),
        ),
  );
}

/** @param {string[]} params */
export async function functionPage(params) {
  const name = params[0];
  const [fn, logs, schedules] = await Promise.all([
    api.get(`/admin/v1/functions/${encodeURIComponent(name)}`),
    api.get(`/admin/v1/functions/${encodeURIComponent(name)}/logs`, { limit: 30 }),
    api.get(`/admin/v1/functions/${encodeURIComponent(name)}/schedules`),
  ]);

  const editor = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { class: 'sql-editor', spellcheck: 'false', 'aria-label': 'Function source' }, fn.source)
  );
  codeEditorKeys(editor);
  const status = h('span', { class: 'muted' }, `v${fn.version}`);

  const deploy = async () => {
    replace(status, 'Deploying…');
    try {
      const source = editor.value;
      const r = await api.put(`/admin/v1/functions/${encodeURIComponent(name)}`, { source });
      fn.source = source; // what is live now (Settings redeploys exactly this)
      replace(status, `v${r.version} deployed`);
      toast(`Deployed v${r.version}`);
    } catch (e) {
      replace(status, 'Deploy failed');
      reportError(e);
    }
  };

  const settings = async () => {
    const v = await formDialog(
      'Function settings',
      [
        {
          name: 'verify_jwt',
          label: 'Require an API key or user token to invoke',
          type: 'checkbox',
          value: fn.verify_jwt,
        },
        {
          name: 'timeout',
          label: 'Timeout (seconds, max 150; includes streaming the response)',
          type: 'number',
          value: fn.timeout_ms / 1000,
        },
        { name: 'memory', label: 'Memory (MB, 32–1024)', type: 'number', value: fn.memory_mb },
        {
          name: 'warm',
          label: 'Warm instances (0–10): processes kept ready for faster starts while the function is in use',
          type: 'number',
          value: fn.warm_instances ?? 0,
        },
        {
          name: 'cpu',
          label: 'CPU time per invocation (ms, 10–150000; empty = server default)',
          type: 'number',
          value: fn.cpu_ms ?? '',
          placeholder: String(fn.effective_cpu_ms),
          hint: 'A run that uses more CPU time than this is stopped (546).',
        },
        {
          name: 'cpu_minute',
          label: 'CPU time per minute across invocations (ms; 0 = no budget; empty = server default)',
          type: 'number',
          value: fn.cpu_ms_per_minute ?? '',
          placeholder: String(fn.effective_cpu_ms_per_minute),
          hint: 'Counted per server. Once spent, calls get 429 until the minute is over.',
        },
        {
          name: 'egress',
          label: 'Outbound policy',
          type: 'select',
          options: ['default', 'none', 'allow_list'],
          value: fn.egress,
          hint: `default: the project default (${fn.default_outbound === 'none' ? 'no outside hosts' : 'any public host'}) · none: only this project’s API · allow_list: only the hosts below`,
        },
        {
          name: 'hosts',
          label: 'Allowed hosts, for allow_list (comma-separated)',
          value: (fn.allowed_hosts ?? []).join(', '),
          placeholder: 'api.stripe.com, *.example.com',
        },
        {
          name: 'service_key',
          label: 'Give this function the service_role key (bypasses RLS: only if needed)',
          type: 'checkbox',
          value: fn.service_key,
        },
      ],
      'Save',
      {
        validate: (/** @type {Record<string, any>} */ x) =>
          x.egress === 'allow_list' && !x.hosts.trim() ? 'List at least one host for allow_list' : undefined,
      },
    );
    if (!v) return;
    const hosts = v.hosts
      .split(',')
      .map((/** @type {string} */ s) => s.trim())
      .filter(Boolean);
    const optional = (/** @type {string} */ x) => (String(x).trim() === '' ? null : Number(x));
    const changes = {
      verify_jwt: v.verify_jwt,
      timeout_ms: Math.round(Number(v.timeout) * 1000),
      memory_mb: Number(v.memory),
      warm_instances: Number(v.warm || 0),
      cpu_ms: optional(v.cpu),
      cpu_ms_per_minute: optional(v.cpu_minute),
      egress: v.egress,
      allowed_hosts: v.egress === 'allow_list' ? hosts : v.egress === 'none' ? [] : null,
      service_key: v.service_key,
    };
    try {
      // The deployed code, not the editor's draft: saving settings must not deploy unsaved edits.
      const draft = editor.value !== fn.source;
      const saved = await api.put(`/admin/v1/functions/${encodeURIComponent(name)}`, {
        source: fn.source,
        ...changes,
      });
      if (draft) {
        // Keep the draft in the editor (re-rendering the page would discard it).
        Object.assign(fn, saved);
        toast('Settings saved; your undeployed edits are still in the editor');
      } else {
        toast('Settings saved');
        refresh();
      }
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
  const logPanel = h('div', { class: 'stack' });
  const inv = invocationHistory(name, logPanel);
  inv.render(logs, null);
  /** The log row is written just after the response; poll briefly until it shows up. */
  const refreshLogs = async (/** @type {number} */ known) => {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const page = await inv.fetch(undefined);
      if (page.rows.length && page.rows[0].id !== known) return inv.render(page.rows, page.next);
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
      // Show the body as it streams in (e.g. text/event-stream or AI output).
      const summary = h('strong', null, `${res.status} · streaming…`);
      const out = h('pre', null, '');
      replace(result, h('div', { class: ['callout', res.ok ? 'good' : 'bad'] }, summary), out);
      if (res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          out.append(decoder.decode(value, { stream: true }));
        }
      }
      replace(summary, `${res.status} · ${Math.round(performance.now() - t0)} ms`);
      void refreshLogs(known);
    } catch (e) {
      replace(result, h('div', { class: 'callout bad' }, /** @type {Error} */ (e).message));
    }
  };

  // Tabs (M4.7): each part of the function has its own address (?tab=), and switching only shows
  // and hides, so unsaved code in the editor is kept.
  const TABS = [
    ['code', 'Code and test'],
    ['metrics', 'Metrics'],
    ['schedules', 'Schedules'],
    ['versions', 'Versions'],
    ['previews', 'Previews and tests'],
    ['dependencies', 'Dependencies'],
    ['settings', 'Settings'],
  ];
  const wanted = new URLSearchParams(location.hash.split('?')[1] ?? '').get('tab') ?? 'code';
  let current = TABS.some(([id]) => id === wanted) ? wanted : 'code';
  const base = `#/functions/${encodeURIComponent(name)}`;
  /** @type {HTMLElement[]} */
  const panes = [];
  /** @param {string} id @param {...any} kids */
  const tab = (id, ...kids) => {
    const el = h(
      'section',
      { class: 'fn-pane stack', 'data-tab': id, role: 'tabpanel', hidden: id !== current },
      ...kids,
    );
    panes.push(el);
    return el;
  };
  const show = (/** @type {string} */ id) => {
    current = id;
    for (const p of panes) p.hidden = p.dataset.tab !== id;
    for (const a of tabBar.querySelectorAll('a'))
      a.setAttribute('aria-selected', String(a.getAttribute('data-tab') === id));
    window.history.replaceState(null, '', id === 'code' ? base : `${base}?tab=${id}`);
  };
  const tabBar = h(
    'nav',
    { class: 'tabs fn-tabs', role: 'tablist', 'aria-label': `${name} sections` },
    TABS.map(([id, label]) =>
      h(
        'a',
        {
          href: id === 'code' ? base : `${base}?tab=${id}`,
          role: 'tab',
          'data-tab': id,
          'aria-selected': String(id === current),
          onclick: (/** @type {MouseEvent} */ ev) => {
            if (ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
            ev.preventDefault();
            show(id);
          },
        },
        label,
      ),
    ),
  );
  /** The function's configuration, read-only, with the button that edits it. */
  const settingsCard = () =>
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Settings'),
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Address'),
        h('dd', null, h('code', null, `${location.origin}/functions/v1/${name}`)),
        h('dt', null, 'Callers'),
        h('dd', null, fn.verify_jwt ? 'Need a key or a signed-in user' : 'Public'),
        h('dt', null, 'Service key'),
        h('dd', null, fn.service_key ? 'Given to the function' : 'Not given'),
        h('dt', null, 'Outbound'),
        h('dd', null, egressLabel(fn)),
        h('dt', null, 'CPU per run'),
        h('dd', null, `${fn.effective_cpu_ms} ms`),
        fn.timeout_ms ? h('dt', null, 'Time limit') : null,
        fn.timeout_ms ? h('dd', null, `${fn.timeout_ms} ms`) : null,
        h('dt', null, 'Warm instances'),
        h('dd', null, String(fn.warm_instances ?? 0)),
        fn.memory_mb ? h('dt', null, 'Memory') : null,
        fn.memory_mb ? h('dd', null, `${fn.memory_mb} MB`) : null,
      ),
      h('button', { class: 'secondary', onclick: settings }, 'Edit settings'),
    );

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
        ` · outbound: ${egressLabel(fn)}`,
        ` · CPU ${fn.effective_cpu_ms} ms per run`,
        fn.effective_cpu_ms_per_minute
          ? `, ${fn.cpu_used_this_minute_ms} of ${fn.effective_cpu_ms_per_minute} ms used this minute`
          : '',
      ),
    ),
    tabBar,
    tab(
      'code',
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
        h('div', { class: 'card' }, h('h2', null, 'Invocations'), inv.toolbar, logPanel, inv.more),
      ),
    ),
    tab('metrics', metricsCard(name)),
    tab('schedules', schedulesCard(name, schedules)),
    tab('versions', versionsCard(name)),
    tab('previews', previewsCard(name)),
    tab('dependencies', dependenciesCard(name)),
    tab('settings', settingsCard()),
  );
}

/**
 * Filterable invocation history: time range, status, trigger and text search, newest first,
 * paged with the server's x-next-before-id header.
 * @param {string} name @param {HTMLElement} panel
 */
function invocationHistory(name, panel) {
  const range = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Time range' },
      [
        ['', 'Any time'],
        ['1', 'Last hour'],
        ['24', 'Last 24 hours'],
        ['168', 'Last 7 days'],
      ].map(([v, l]) => h('option', { value: v }, l)),
    )
  );
  const status = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Status' },
      [
        ['', 'Any status'],
        ['2xx', '2xx'],
        ['3xx', '3xx'],
        ['4xx', '4xx'],
        ['5xx', '5xx'],
        ['error', 'Errors'],
      ].map(([v, l]) => h('option', { value: v }, l)),
    )
  );
  const trigger = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Trigger' },
      [
        ['', 'Any trigger'],
        ['http', 'HTTP'],
        ['schedule', 'Scheduled'],
        ['preview', 'Preview'],
      ].map(([v, l]) => h('option', { value: v }, l)),
    )
  );
  const search = /** @type {HTMLInputElement} */ (
    h('input', { type: 'search', 'aria-label': 'Search invocations', placeholder: 'Search path, error, output' })
  );
  // Offered when more than one server ran the function in the last 30 days.
  const server = /** @type {HTMLSelectElement} */ (
    h('select', { 'aria-label': 'Invocations from server', hidden: true }, h('option', { value: '' }, 'Any server'))
  );
  void api
    .get(`/admin/v1/functions/${encodeURIComponent(name)}/stats`, { range: '30d' })
    .then((/** @type {any} */ r) => {
      const nodes = /** @type {{ node: string }[]} */ (r.nodes ?? []);
      if (nodes.length < 2) return;
      server.append(...nodes.map((n) => h('option', { value: n.node }, n.node)));
      server.hidden = false;
    })
    .catch(() => {});
  /** @type {string | null} */
  let next = null;
  const more = /** @type {HTMLButtonElement} */ (
    h('button', { class: 'secondary', hidden: true, onclick: () => load(true) }, 'Load more')
  );
  const filtered = () => Boolean(range.value || status.value || trigger.value || server.value || search.value.trim());
  /** @param {string | undefined} before */
  const fetchPage = async (before) => {
    const res = await api.request('GET', `/admin/v1/functions/${encodeURIComponent(name)}/logs`, {
      as: 'response',
      query: {
        limit: 30,
        since: range.value ? new Date(Date.now() - Number(range.value) * 3_600_000).toISOString() : undefined,
        status: status.value,
        trigger: trigger.value,
        node: server.value || undefined,
        q: search.value.trim(),
        before_id: before,
      },
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.message ?? res.statusText);
    return { rows: /** @type {any[]} */ (body), next: res.headers.get('x-next-before-id') };
  };
  /** @param {any[]} rows @param {string | null} cursor @param {boolean} [append] */
  const render = (rows, cursor, append = false) => {
    next = cursor;
    more.hidden = !next;
    if (!append) {
      panel.replaceChildren();
      if (!rows.length) panel.append(empty(filtered() ? 'No invocations match these filters.' : 'No invocations yet.'));
    }
    panel.append(...rows.map(logEntry));
  };
  /** @param {boolean} [append] */
  const load = async (append = false) => {
    try {
      const page = await fetchPage(append ? (next ?? undefined) : undefined);
      render(page.rows, page.next, append);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  for (const el of [range, status, trigger, server]) el.addEventListener('change', () => load());
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => load(), 300);
  });
  const toolbar = h('div', { class: 'toolbar' }, range, status, trigger, server, search);
  return { toolbar, more, render, fetch: fetchPage, filtered };
}

/** Invocations, errors, latency and cold starts of one function over a chosen range. @param {string} name */
function metricsCard(name) {
  const body = h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Loading…'));
  const range = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Time range' },
      [
        ['1h', 'Last hour'],
        ['24h', 'Last 24 hours'],
        ['7d', 'Last 7 days'],
        ['28d', 'Last 28 days'],
        ['30d', 'Last 30 days'],
      ].map(([v, l]) => h('option', { value: v, selected: v === '24h' }, l)),
    )
  );
  /** @param {string} iso */
  const label = (iso) => {
    const d = new Date(iso);
    return range.value === '1h' || range.value === '24h'
      ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };
  const ms = (/** @type {number | null} */ n) => (n === null || n === undefined ? '–' : `${Math.round(n)} ms`);
  /** Memory, measured in KB: "–" where it was not measured. */
  const kb = (/** @type {number | null} */ n) =>
    n === null || n === undefined
      ? '–'
      : n >= 1024
        ? `${(n / 1024).toFixed(n >= 10240 ? 0 : 1)} MB`
        : `${Math.round(n)} KB`;
  // With several servers: which one ran the invocations (the self-hosted counterpart of regions).
  const server = /** @type {HTMLSelectElement} */ (
    h('select', { 'aria-label': 'Server', hidden: true }, h('option', { value: '' }, 'All servers'))
  );
  const load = async () => {
    try {
      const r = await api.get(`/admin/v1/functions/${encodeURIComponent(name)}/stats`, {
        range: range.value,
        node: server.value || undefined,
      });
      const chosen = server.value;
      /** @type {{ node: string; invocations: number; errors: number }[]} */
      const nodes = r.nodes ?? [];
      server.hidden = nodes.length < 2 && !chosen;
      replace(
        server,
        h('option', { value: '' }, 'All servers'),
        ...nodes.map((n) =>
          h(
            'option',
            { value: n.node, selected: n.node === chosen },
            `${n.node} (${n.invocations.toLocaleString()}${n.errors ? `, ${n.errors} errors` : ''})`,
          ),
        ),
      );
      const t = r.totals;
      /** @param {string} title @param {string} key @param {(n: number) => string} fmt */
      const chart = (title, key, fmt) =>
        h(
          'div',
          { class: 'card' },
          h('h3', null, title),
          barChart(
            title,
            r.series.map((/** @type {any} */ p) => ({ label: label(p.t), value: Number(p[key]) || 0 })),
            fmt,
          ),
        );
      const count = (/** @type {number} */ n) => n.toLocaleString();
      replace(
        body,
        h(
          'div',
          { class: 'stats' },
          stat('Invocations', count(t.invocations)),
          stat(
            'Errors',
            t.invocations ? `${count(t.errors)} (${((100 * t.errors) / t.invocations).toFixed(1)}%)` : '0',
            t.errors ? 'bad' : undefined,
          ),
          stat('Median duration', ms(t.p50_ms)),
          stat('95th percentile', ms(t.p95_ms)),
          stat('Cold starts', count(t.cold_starts)),
          stat('WebSocket sessions', count(t.websockets)),
          stat('CPU time', ms(t.cpu_ms)),
          stat('CPU, 95th percentile', ms(t.p95_cpu_ms)),
          stat('Stopped at CPU limit', count(t.cpu_limited), t.cpu_limited ? 'bad' : undefined),
          stat('95th percentile, cold', ms(t.p95_cold_ms)),
          stat('95th percentile, warm', ms(t.p95_warm_ms)),
          stat('Memory, average', kb(t.avg_memory_kb)),
          stat('Memory, peak', kb(t.max_memory_kb)),
        ),
        t.invocations === 0
          ? empty('No invocations in this period.')
          : h(
              'div',
              { class: 'grid-2' },
              chart('Invocations', 'invocations', count),
              chart('Errors', 'errors', count),
              chart('Duration, 95th percentile', 'p95_ms', (n) => `${Math.round(n)} ms`),
              chart('Cold starts', 'cold_starts', count),
              chart('CPU time', 'cpu_ms', (n) => `${Math.round(n)} ms`),
              chart('Memory, peak', 'max_memory_kb', (n) => kb(n)),
            ),
        r.statuses.length
          ? h(
              'p',
              { class: 'muted' },
              'By status: ',
              r.statuses
                .map((/** @type {any} */ x) => `${x.status === 101 ? '101 (WebSocket)' : x.status} × ${x.count}`)
                .join(', '),
            )
          : null,
      );
    } catch (e) {
      replace(body, h('p', { class: 'error' }, /** @type {Error} */ (e).message));
    }
  };
  range.addEventListener('change', load);
  server.addEventListener('change', load);
  void load();
  return h(
    'div',
    { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', null, 'Metrics'), h('div', { class: 'toolbar' }, server, range)),
    body,
  );
}

/** A schedule's run history. @param {any} s */
async function scheduleRuns(s) {
  try {
    const r = await api.get(`/admin/v1/function-schedules/${s.id}/runs`);
    await dialog(`Runs of ${s.name}`, (close) =>
      h(
        'div',
        null,
        r.runs.length
          ? h(
              'div',
              { class: 'grid-wrap' },
              h(
                'table',
                { class: 'grid compact' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    ['Started', 'Status', 'Duration', 'Error'].map((x) => h('th', null, x)),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  r.runs.map((/** @type {any} */ x) =>
                    h(
                      'tr',
                      null,
                      h('td', null, new Date(x.started_at).toLocaleString()),
                      h(
                        'td',
                        null,
                        x.status === null
                          ? h('span', { class: 'badge' }, 'running')
                          : h(
                              'span',
                              { class: ['badge', x.status < 400 && !x.error ? 'good' : 'bad'] },
                              String(x.status),
                            ),
                      ),
                      h('td', null, x.duration_ms === null ? '—' : `${x.duration_ms} ms`),
                      h('td', { class: 'error-text' }, x.error ?? ''),
                    ),
                  ),
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'It has not run yet.'),
        h('footer', null, h('button', { type: 'button', onclick: () => close() }, 'Close')),
      ),
    );
  } catch (e) {
    reportError(e);
  }
}

/** @param {string} fnName @param {any[]} schedules */
function schedulesCard(fnName, schedules) {
  /** @param {any} [s] */
  const form = (s) =>
    formDialog(
      s ? `Schedule ${s.name}` : 'New schedule',
      [
        ...(s
          ? []
          : [
              {
                name: 'name',
                label: 'Name',
                required: true,
                placeholder: 'nightly-report',
                hint: 'Lowercase, - and _',
              },
            ]),
        {
          name: 'cron',
          label: 'When (cron, UTC)',
          required: true,
          value: s?.cron ?? '0 2 * * *',
          hint: 'minute hour day month weekday, e.g. "*/15 * * * *" or "0 2 * * *"; also @hourly, @daily, @weekly',
        },
        {
          name: 'body',
          label: 'JSON body sent with each run (optional)',
          type: 'textarea',
          value: s?.body ? JSON.stringify(s.body, null, 2) : '',
        },
        {
          name: 'max_retries',
          label: 'Retries after a failure',
          type: 'number',
          value: s?.max_retries ?? 0,
          hint: '0 to 10. Each retry gets the same idempotency-key header as the first attempt.',
        },
        {
          name: 'retry_backoff_sec',
          label: 'First retry after (seconds)',
          type: 'number',
          value: s?.retry_backoff_sec ?? 30,
          hint: 'Doubles for each retry after that, up to a day',
        },
      ],
      s ? 'Save' : 'Create',
    );
  /** @param {Record<string, any>} v */
  const toBody = (v) => {
    const out = /** @type {Record<string, any>} */ ({ cron: v.cron.trim() });
    if (v.name) out.name = v.name.trim();
    out.body = v.body?.trim() ? JSON.parse(v.body) : null;
    out.max_retries = Number(v.max_retries || 0);
    out.retry_backoff_sec = Number(v.retry_backoff_sec || 30);
    return out;
  };
  const create = async () => {
    const v = await form();
    if (!v) return;
    try {
      await api.post(`/admin/v1/functions/${encodeURIComponent(fnName)}/schedules`, toBody(v));
      toast('Schedule created');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  /** @param {any} s @param {() => Promise<unknown>} action @param {string} done */
  const act = async (s, action, done) => {
    try {
      await action();
      toast(done);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    { class: 'card' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Schedules'),
      h('button', { class: 'secondary', onclick: create }, icon('plus'), 'New schedule'),
    ),
    schedules.length === 0
      ? empty('Not scheduled. Add a schedule to run this function on a timer, like every night at 2:00 UTC.')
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
                ['Name', 'When (UTC)', 'Next run', 'Last run', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              schedules.map((s) =>
                h(
                  'tr',
                  null,
                  h('td', null, s.name, s.enabled ? null : h('span', { class: 'badge warn' }, 'paused')),
                  h('td', null, h('code', null, s.cron)),
                  h('td', null, s.enabled ? when(s.next_run_at) : '—'),
                  h(
                    'td',
                    null,
                    s.last_run_at
                      ? [
                          h(
                            'span',
                            { class: ['badge', s.last_status >= 400 || s.last_error ? 'bad' : 'good'] },
                            String(s.last_status ?? '…'),
                          ),
                          ' ',
                          when(s.last_run_at),
                          s.last_error ? h('div', { class: 'error' }, s.last_error) : null,
                        ]
                      : 'never',
                  ),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h(
                      'button',
                      {
                        class: 'ghost',
                        'aria-label': `Run ${s.name} now`,
                        onclick: () =>
                          act(s, () => api.post(`/admin/v1/function-schedules/${s.id}/run`, {}), `Ran ${s.name}`),
                      },
                      icon('play'),
                      'Run now',
                    ),
                    h(
                      'button',
                      { class: 'ghost', 'aria-label': `Runs of ${s.name}`, onclick: () => scheduleRuns(s) },
                      'Runs',
                    ),
                    h(
                      'button',
                      {
                        class: 'ghost',
                        onclick: () =>
                          act(
                            s,
                            () => api.patch(`/admin/v1/function-schedules/${s.id}`, { enabled: !s.enabled }),
                            s.enabled ? 'Schedule paused' : 'Schedule resumed',
                          ),
                      },
                      s.enabled ? 'Pause' : 'Resume',
                    ),
                    h(
                      'button',
                      {
                        class: 'ghost icon-only',
                        title: 'Edit',
                        'aria-label': `Edit ${s.name}`,
                        onclick: async () => {
                          const v = await form(s);
                          if (v)
                            await act(
                              s,
                              () => api.patch(`/admin/v1/function-schedules/${s.id}`, toBody(v)),
                              'Schedule saved',
                            );
                        },
                      },
                      icon('edit'),
                    ),
                    h(
                      'button',
                      {
                        class: 'ghost icon-only',
                        title: 'Delete',
                        'aria-label': `Delete ${s.name}`,
                        onclick: async () => {
                          if (await confirmDialog(`Delete schedule "${s.name}"?`))
                            await act(s, () => api.del(`/admin/v1/function-schedules/${s.id}`), 'Schedule deleted');
                        },
                      },
                      icon('trash'),
                    ),
                  ),
                ),
              ),
            ),
          ),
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
      ` ${l.method} ${l.path} · ${l.duration_ms} ms${l.cpu_ms === null || l.cpu_ms === undefined ? '' : ` (${l.cpu_ms} ms CPU)`} · ${when(l.at)}`,
      l.trigger === 'schedule' ? [' ', h('span', { class: 'badge' }, 'scheduled')] : null,
      blocked.length ? h('span', { class: 'badge bad' }, `${blocked.length} blocked fetch`) : null,
    ),
    l.error ? h('p', { class: 'error' }, l.error) : null,
    l.node ? h('p', { class: 'muted small' }, `Server ${l.node}`) : null,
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

/** Deploy history with source view and rollback (design 11). @param {string} name */
function versionsCard(name) {
  const body = h('div', { class: 'loading' }, 'Loading versions…');
  const load = async () => {
    try {
      const versions = await api.get(`/admin/v1/functions/${encodeURIComponent(name)}/versions`);
      replace(
        body,
        h(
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
                ['Version', 'Deployed', 'Size', 'Limits', 'Outbound', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              versions.map((/** @type {any} */ v) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    `v${v.version}`,
                    v.current ? h('span', { class: 'badge good', style: { marginLeft: '6px' } }, 'live') : null,
                  ),
                  h('td', null, when(v.deployed_at)),
                  h('td', { class: 'num' }, bytes(v.bytes)),
                  h(
                    'td',
                    null,
                    `${v.settings.timeout_ms / 1000}s${v.settings.cpu_ms ? ` · ${v.settings.cpu_ms} ms CPU` : ''}`,
                  ),
                  h(
                    'td',
                    null,
                    v.settings.allowed_hosts
                      ? v.settings.allowed_hosts.length
                        ? v.settings.allowed_hosts.join(', ')
                        : 'none'
                      : h('span', { class: 'muted' }, 'default'),
                  ),
                  h(
                    'td',
                    { class: 'row-actions' },
                    h(
                      'button',
                      {
                        class: 'ghost small',
                        onclick: async () => {
                          const full = await api.get(
                            `/admin/v1/functions/${encodeURIComponent(name)}/versions/${v.version}`,
                          );
                          await dialog(`${name} v${v.version}`, () => h('pre', { class: 'code' }, full.source));
                        },
                      },
                      'View source',
                    ),
                    v.current
                      ? null
                      : h(
                          'button',
                          {
                            class: 'secondary small',
                            onclick: async () => {
                              if (
                                !(await confirmDialog(
                                  `Redeploy v${v.version} of ${name}? It becomes a new version; nothing is lost.`,
                                  'Roll back',
                                ))
                              )
                                return;
                              try {
                                const out = await api.post(
                                  `/admin/v1/functions/${encodeURIComponent(name)}/versions/${v.version}/rollback`,
                                );
                                toast(`Rolled back: v${out.version} runs v${v.version}'s code`);
                                await refresh();
                              } catch (e) {
                                reportError(e);
                              }
                            },
                          },
                          'Roll back',
                        ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    } catch (e) {
      replace(body, h('p', { class: 'muted' }, /** @type {Error} */ (e).message));
    }
  };
  void load();
  return h('section', { class: 'card', id: 'versions' }, h('h2', null, 'Versions'), body);
}

/** Previews and tests (design 12): new code beside production, promoted after its tests pass. @param {string} name */
function previewsCard(name) {
  const body = h('div', { class: 'loading' }, 'Loading…');
  const results = h('div');
  const showResults = (/** @type {any} */ r) =>
    replace(
      results,
      h(
        'div',
        { class: ['callout', r.failed ? 'bad' : 'good'] },
        h('strong', null, `${r.passed} passed, ${r.failed} failed`),
        r.target ? h('span', { class: 'muted' }, ` · ${r.target}`) : null,
        h(
          'ul',
          null,
          r.cases.map((/** @type {any} */ c) =>
            h(
              'li',
              null,
              c.passed ? '✓ ' : '✗ ',
              c.name,
              h('span', { class: 'muted' }, ` · ${c.status} · ${c.duration_ms} ms`),
              c.problems.length ? h('div', { class: 'error-text' }, c.problems.join('; ')) : null,
            ),
          ),
        ),
      ),
    );
  const runTests = async (/** @type {string | undefined} */ preview) => {
    try {
      showResults(
        await api.post(`/admin/v1/functions/${encodeURIComponent(name)}/tests/run`, preview ? { preview } : {}),
      );
    } catch (e) {
      reportError(e);
    }
  };
  const editTests = async () => {
    const cur = await api.get(`/admin/v1/functions/${encodeURIComponent(name)}/tests`);
    const sample = [{ name: 'responds', method: 'GET', path: '', expect: { status: 200 } }];
    const v = await formDialog(
      'Test cases',
      [
        {
          name: 'cases',
          label: 'Cases (JSON)',
          type: 'textarea',
          value: JSON.stringify(cur.cases.length ? cur.cases : sample, null, 2),
          hint: 'Each: name, method, path, headers, body, expect { status, body_includes, json, headers }. Run in the real sandbox.',
        },
      ],
      'Save tests',
    );
    if (!v) return;
    try {
      await api.put(`/admin/v1/functions/${encodeURIComponent(name)}/tests`, { cases: JSON.parse(v.cases) });
      toast('Tests saved');
      void load();
    } catch (e) {
      reportError(e);
    }
  };
  const load = async () => {
    try {
      const [previews, tests] = await Promise.all([
        api.get(`/admin/v1/functions/${encodeURIComponent(name)}/previews`),
        api.get(`/admin/v1/functions/${encodeURIComponent(name)}/tests`),
      ]);
      replace(
        body,
        h(
          'p',
          { class: 'muted' },
          `${tests.cases.length} saved test${tests.cases.length === 1 ? '' : 's'}. `,
          'Deploy a preview with ',
          h('code', null, `bauta functions deploy ${name} --as-preview`),
          ' or the API; it runs beside production for requests carrying its ',
          h('code', null, 'x-bauta-preview'),
          ' header.',
        ),
        previews.length === 0
          ? empty('No previews.')
          : h(
              'ul',
              { class: 'plain' },
              previews.map((/** @type {any} */ p) =>
                h(
                  'li',
                  { class: 'row-between' },
                  h(
                    'span',
                    null,
                    h('code', null, p.id.slice(0, 10)),
                    h(
                      'span',
                      { class: 'muted' },
                      ` · by ${p.created_by} ${when(p.created_at)} · expires ${when(p.expires_at)}`,
                    ),
                  ),
                  h(
                    'span',
                    { class: 'row-actions' },
                    h(
                      'button',
                      {
                        class: 'ghost small',
                        onclick: () => void copyText(p.id, 'Preview id copied'),
                      },
                      'Copy id',
                    ),
                    tests.cases.length
                      ? h('button', { class: 'ghost small', onclick: () => runTests(p.id) }, 'Run tests')
                      : null,
                    h(
                      'button',
                      {
                        class: 'small',
                        onclick: async () => {
                          if (
                            !(await confirmDialog(
                              `Promote this preview to production?${tests.cases.length ? ' Its tests run first; a failure stops it.' : ''}`,
                              'Promote',
                            ))
                          )
                            return;
                          try {
                            const r = await api.post(
                              `/admin/v1/functions/${encodeURIComponent(name)}/previews/${p.id}/promote`,
                              {},
                            );
                            toast(`Promoted as v${r.version}`);
                            refresh();
                          } catch (e) {
                            const err = /** @type {any} */ (e);
                            reportError(err);
                          }
                        },
                      },
                      'Promote',
                    ),
                    h(
                      'button',
                      {
                        class: 'danger-ghost small',
                        onclick: async () => {
                          try {
                            await api.del(`/admin/v1/functions/${encodeURIComponent(name)}/previews/${p.id}`);
                            void load();
                          } catch (e) {
                            reportError(e);
                          }
                        },
                      },
                      'Discard',
                    ),
                  ),
                ),
              ),
            ),
      );
    } catch (e) {
      replace(body, h('p', { class: 'muted' }, /** @type {Error} */ (e).message));
    }
  };
  void load();
  return h(
    'section',
    { class: 'card', id: 'previews' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Previews and tests'),
      h(
        'span',
        { class: 'row-actions' },
        h('button', { class: 'secondary small', onclick: editTests }, 'Edit tests'),
        h('button', { class: 'secondary small', onclick: () => runTests(undefined) }, icon('play'), 'Run tests'),
      ),
    ),
    body,
    results,
  );
}

/** Locked dependencies with their integrity hashes (design 12). @param {string} name */
function dependenciesCard(name) {
  const body = h('div', { class: 'loading' }, 'Loading…');
  void api
    .get(`/admin/v1/functions/${encodeURIComponent(name)}/dependencies`)
    .then((d) =>
      replace(
        body,
        d.dependencies.length === 0
          ? h('p', { class: 'muted' }, 'No npm, jsr or URL imports.')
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
                    ['Package', 'Version', 'Registry', 'Integrity'].map((x) => h('th', null, x)),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  d.dependencies.map((/** @type {any} */ x) =>
                    h(
                      'tr',
                      null,
                      h('td', null, h('code', null, x.name)),
                      h('td', null, x.version || '—'),
                      h('td', null, x.registry),
                      h(
                        'td',
                        null,
                        h('code', { class: 'fine' }, x.integrity ? `${String(x.integrity).slice(0, 24)}…` : '—'),
                      ),
                    ),
                  ),
                ),
              ),
            ),
      ),
    )
    .catch((e) => replace(body, h('p', { class: 'muted' }, e.message)));
  return h(
    'section',
    { class: 'card', id: 'dependencies' },
    h('h2', null, 'Dependencies'),
    h(
      'p',
      { class: 'muted fine' },
      'Locked at deploy with integrity hashes. Other servers and rollbacks install exactly these; a package whose content changed fails the deploy.',
    ),
    body,
  );
}

/**
 * Pick a starter (or see how to create the function from the command line) and name it.
 * @returns {Promise<{ name: string; template: import('./function-templates.js').FunctionTemplate } | undefined>}
 */
function newFunctionDialog() {
  return dialog('New function', (close) => {
    let chosen = FUNCTION_TEMPLATES[0];
    const name = /** @type {HTMLInputElement} */ (
      h('input', {
        name: 'name',
        required: true,
        placeholder: 'hello-world',
        pattern: '[a-z0-9][a-z0-9_\\-]*',
        autocomplete: 'off',
      })
    );
    const preview = h('pre', { class: 'code-preview', 'aria-label': 'Template code' }, chosen.source);
    const cards = FUNCTION_TEMPLATES.map((t) =>
      h(
        'button',
        {
          type: 'button',
          class: `template-card${t === chosen ? ' selected' : ''}`,
          'aria-pressed': String(t === chosen),
          onclick: (/** @type {Event} */ e) => {
            chosen = t;
            for (const c of /** @type {HTMLElement} */ (e.currentTarget).parentElement?.children ?? []) {
              c.classList.toggle('selected', c === e.currentTarget);
              c.setAttribute('aria-pressed', String(c === e.currentTarget));
            }
            replace(preview, t.source);
            if (!name.value || FUNCTION_TEMPLATES.some((x) => x.id === name.value)) name.value = t.id;
          },
        },
        h('strong', null, t.title),
        h('small', null, t.description),
        t.secrets?.length ? h('small', { class: 'muted' }, `Needs: ${t.secrets.join(', ')}`) : null,
      ),
    );
    const cli = h(
      'details',
      { class: 'cli-steps' },
      h('summary', null, 'Create it from the command line instead'),
      h(
        'pre',
        null,
        `bauta link --url ${location.origin} --token <access token>   # once per repository
bauta functions new hello-world      # creates bauta/functions/hello-world
bauta functions deploy hello-world   # deploys it to this server
bauta functions invoke hello-world --data '{"name":"you"}'
bauta secrets set RESEND_API_KEY=... # a secret the function can read`,
      ),
    );
    return h(
      'form',
      {
        class: 'form wide',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          close({ name: name.value.trim(), template: chosen });
        },
      },
      h('div', { class: 'template-grid', role: 'group', 'aria-label': 'Templates' }, cards),
      preview,
      h('label', null, h('span', null, 'Name'), name, h('small', null, 'Lowercase letters, digits, - and _')),
      cli,
      h(
        'footer',
        null,
        h('button', { type: 'button', class: 'secondary', onclick: () => close(undefined) }, 'Cancel'),
        h('button', { type: 'submit' }, 'Create'),
      ),
    );
  });
}
