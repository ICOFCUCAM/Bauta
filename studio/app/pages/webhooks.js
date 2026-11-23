// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/** Show a secret once, with a copy button. @param {string} secret */
function showSecret(secret) {
  return dialog('Signing secret', (close) =>
    h(
      'div',
      null,
      h(
        'p',
        null,
        'Use this secret to verify the ',
        h('code', null, 'x-stopalava-signature'),
        ' header. It is shown only once.',
      ),
      h('pre', { class: 'secret' }, secret),
      h(
        'footer',
        null,
        h(
          'button',
          { class: 'secondary', onclick: () => navigator.clipboard?.writeText(secret).then(() => toast('Copied')) },
          'Copy',
        ),
        h('button', { onclick: () => close() }, 'Done'),
      ),
    ),
  );
}

export async function webhooksPage() {
  const [hooks, schema] = await Promise.all([api.get('/webhooks/v1/hooks'), api.get('/admin/v1/schema')]);
  const tables = schema.tables
    .filter((/** @type {any} */ t) => t.kind === 'table')
    .map((/** @type {any} */ t) => t.name);

  const create = async () => {
    if (!tables.length) return reportError(new Error('Create a table first.'));
    const v = await formDialog(
      'New webhook',
      [
        {
          name: 'name',
          label: 'Name',
          required: true,
          placeholder: 'orders-to-crm',
          hint: 'Lowercase letters, digits, - and _',
        },
        { name: 'table', label: 'Table', type: 'select', options: tables },
        { name: 'insert', label: 'On INSERT', type: 'checkbox', value: true },
        { name: 'update', label: 'On UPDATE', type: 'checkbox', value: true },
        { name: 'delete', label: 'On DELETE', type: 'checkbox', value: false },
        { name: 'url', label: 'URL', type: 'url', required: true, placeholder: 'https://example.com/hooks/orders' },
        {
          name: 'headers',
          label: 'Extra headers (JSON)',
          type: 'textarea',
          value: '{}',
          hint: 'e.g. {"Authorization": "Bearer …"}',
        },
      ],
      'Create webhook',
    );
    if (!v) return;
    const events = [v.insert && 'INSERT', v.update && 'UPDATE', v.delete && 'DELETE'].filter(Boolean);
    try {
      const hook = await api.post('/webhooks/v1/hooks', {
        name: v.name,
        table: v.table,
        events,
        url: v.url,
        headers: JSON.parse(v.headers || '{}'),
      });
      await showSecret(hook.secret);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    pageHeader(
      'Webhooks',
      h('button', { onclick: create }, icon('plus'), 'New webhook'),
      'Signed HTTP calls when rows change. Internal network addresses are blocked.',
    ),
    hooks.length === 0
      ? empty('No webhooks yet.')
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
                ['Name', 'Table', 'Events', 'URL', 'Status'].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              hooks.map((/** @type {any} */ w) =>
                h(
                  'tr',
                  { class: 'clickable', onclick: () => (location.hash = `#/webhooks/${w.id}`) },
                  h('td', null, h('a', { href: `#/webhooks/${w.id}` }, w.name)),
                  h('td', null, w.table_name),
                  h(
                    'td',
                    null,
                    w.events.map((/** @type {string} */ e) => h('span', { class: 'badge' }, e)),
                  ),
                  h('td', null, h('code', null, w.url)),
                  h(
                    'td',
                    null,
                    h('span', { class: ['badge', w.enabled ? 'good' : ''] }, w.enabled ? 'enabled' : 'disabled'),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

/** @param {string[]} params */
export async function webhookPage(params) {
  const id = params[0];
  const [w, deliveries] = await Promise.all([
    api.get(`/webhooks/v1/hooks/${id}`),
    api.get(`/webhooks/v1/hooks/${id}/deliveries`, { limit: 100 }),
  ]);
  const act = (/** @type {() => Promise<unknown>} */ fn, /** @type {string} */ msg) => async () => {
    try {
      await fn();
      toast(msg);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  const tone = { delivered: 'good', pending: 'warn', dead: 'bad' };

  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/webhooks' }, '← All webhooks')),
    pageHeader(
      w.name,
      [
        h(
          'button',
          {
            class: 'secondary',
            onclick: act(
              () => api.patch(`/webhooks/v1/hooks/${id}`, { enabled: !w.enabled }),
              w.enabled ? 'Disabled' : 'Enabled',
            ),
          },
          w.enabled ? 'Disable' : 'Enable',
        ),
        h(
          'button',
          {
            class: 'secondary',
            onclick: async () => {
              if (!(await confirmDialog('Rotate the signing secret? Receivers must switch to the new one.', 'Rotate')))
                return;
              try {
                const r = await api.post(`/webhooks/v1/hooks/${id}/rotate-secret`);
                await showSecret(r.secret);
              } catch (e) {
                reportError(e);
              }
            },
          },
          'Rotate secret',
        ),
        h(
          'button',
          {
            class: 'danger',
            onclick: async () => {
              if (await confirmDialog(`Delete webhook "${w.name}"?`)) {
                await act(() => api.del(`/webhooks/v1/hooks/${id}`), 'Webhook deleted')();
                location.hash = '#/webhooks';
              }
            },
          },
          icon('trash'),
          'Delete',
        ),
      ],
      h('span', null, `${w.events.join(', ')} on ${w.table_name} → `, h('code', null, w.url)),
    ),
    h(
      'div',
      { class: 'stats compact' },
      Object.entries(w.deliveries ?? {}).map(([k, n]) =>
        h(
          'div',
          { class: ['stat', /** @type {any} */ (tone)[k]] },
          h('div', { class: 'stat-value' }, String(n)),
          h('div', { class: 'stat-label' }, k),
        ),
      ),
    ),
    h('h2', null, 'Recent deliveries'),
    deliveries.length === 0
      ? empty('No deliveries yet.')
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
                ['#', 'Event', 'Status', 'Attempts', 'Last result', 'Created', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              deliveries.map((/** @type {any} */ d) =>
                h(
                  'tr',
                  null,
                  h('td', null, d.id),
                  h('td', null, d.event.type),
                  h('td', null, h('span', { class: ['badge', /** @type {any} */ (tone)[d.status]] }, d.status)),
                  h('td', null, d.attempts),
                  h('td', null, d.last_error ?? (d.last_status ? `HTTP ${d.last_status}` : '—')),
                  h('td', null, when(d.created_at)),
                  h(
                    'td',
                    null,
                    d.status !== 'delivered'
                      ? h(
                          'button',
                          {
                            class: 'ghost',
                            onclick: act(() => api.post(`/webhooks/v1/deliveries/${d.id}/retry`), 'Retry queued'),
                          },
                          icon('refresh'),
                          'Retry',
                        )
                      : null,
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}
