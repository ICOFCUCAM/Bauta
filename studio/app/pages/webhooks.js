// @ts-check
import { api } from '../api.js';
import {
  confirmDialog,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  pageHeader,
  toast,
  when,
  emptyArt,
  copyText,
  openIfLinked,
} from '../dom.js';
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
        h('code', null, 'x-bauta-signature'),
        ' header. It is shown only once.',
      ),
      h('pre', { class: 'secret' }, secret),
      h(
        'footer',
        null,
        h('button', { class: 'secondary', onclick: () => void copyText(secret) }, 'Copy'),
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

  openIfLinked(create);
  return h(
    'div',
    null,
    pageHeader('Webhooks', h('button', { onclick: create }, icon('plus'), 'New webhook'), [
      'Signed HTTP calls when rows change. Internal network addresses are blocked. For several steps on a change (SQL, Edge Functions, queues), use ',
      h('a', { href: '#/workflows' }, 'Workflows'),
      '.',
    ]),
    hooks.length === 0
      ? emptyArt(
          'webhooks',
          'No webhooks yet. A webhook sends signed insert, update and delete events from a table to your endpoint.',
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

  /** Replay with the server's duplicate check: confirm first when deliveries already succeeded. */
  const replay = async (/** @type {Record<string, unknown>} */ body) => {
    try {
      const dry = await api.post(`/webhooks/v1/hooks/${id}/replay`, { ...body, dry_run: true });
      if (!dry.matched) return toast('Nothing to replay');
      const dup = dry.already_delivered;
      const ok = await confirmDialog(
        dup
          ? `Replay ${dry.matched} deliver${dry.matched === 1 ? 'y' : 'ies'}? ${dup} already succeeded: the receiver gets ${dup === 1 ? 'it' : 'them'} again, marked x-bauta-replay with the same idempotency key. Only continue if the receiver deduplicates or the repeat is harmless.`
          : `Replay ${dry.matched} failed deliver${dry.matched === 1 ? 'y' : 'ies'}?`,
        'Replay',
      );
      if (!ok) return;
      const r = await api.post(`/webhooks/v1/hooks/${id}/replay`, { ...body, confirm: dup > 0 });
      toast(`${r.replayed} queued for delivery`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const editPolicy = async () => {
    const v = await formDialog(
      'Retry policy',
      [
        {
          name: 'max_attempts',
          label: 'Attempts before giving up',
          type: 'number',
          value: w.max_attempts,
          hint: '1 to 20',
        },
        {
          name: 'backoff_seconds',
          label: 'First retry after (seconds)',
          type: 'number',
          value: w.backoff_seconds,
          hint: 'Doubles after each failure',
        },
        {
          name: 'max_backoff_seconds',
          label: 'Longest wait between attempts (seconds)',
          type: 'number',
          value: w.max_backoff_seconds,
        },
        {
          name: 'timeout_ms',
          label: 'Timeout per attempt (ms)',
          type: 'number',
          value: w.timeout_ms,
          hint: '1000 to 30000',
        },
      ],
      'Save policy',
    );
    if (!v) return;
    await act(
      () =>
        api.patch(`/webhooks/v1/hooks/${id}`, Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Number(x)]))),
      'Retry policy saved',
    )();
  };

  const sendTest = async () => {
    try {
      const r = await api.post(`/webhooks/v1/hooks/${id}/test`, {});
      toast(
        r.ok ? `Test ${r.event} delivered: HTTP ${r.status} in ${r.duration_ms} ms` : `Test failed: ${r.error}`,
        r.ok ? 'ok' : 'error',
      );
    } catch (e) {
      reportError(e);
    }
  };

  const showPreview = async () => {
    try {
      const p = await api.get(`/webhooks/v1/hooks/${id}/preview`, { event: w.events[0] });
      await dialog('Payload preview', () =>
        h(
          'div',
          { class: 'stack' },
          h(
            'p',
            { class: 'muted' },
            `A ${p.body.type} on ${w.table_name}, using its newest row. Deliveries send exactly this, with their own id and timestamp.`,
          ),
          h(
            'pre',
            { class: 'code' },
            `POST ${p.url}\n${Object.entries(p.headers)
              .map(([k, v]) => `${k}: ${v}`)
              .join('\n')}`,
          ),
          h('pre', { class: 'code' }, JSON.stringify(p.body, null, 2)),
        ),
      );
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    h('p', null, h('a', { href: '#/webhooks' }, '← All webhooks')),
    pageHeader(
      w.name,
      [
        h('button', { class: 'secondary', onclick: sendTest }, 'Send test event'),
        h('button', { class: 'secondary', onclick: showPreview }, 'Preview payload'),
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
                // Leave the page instead of refreshing it: the record no longer exists.
                try {
                  await api.del(`/webhooks/v1/hooks/${id}`);
                  toast('Webhook deleted');
                  location.hash = '#/webhooks';
                } catch (e) {
                  reportError(e);
                }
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
    h(
      'section',
      { class: 'card' },
      h(
        'div',
        { class: 'row-between' },
        h('h2', null, 'Retry policy'),
        h('button', { class: 'secondary small', onclick: editPolicy }, 'Edit'),
      ),
      h(
        'p',
        { class: 'muted' },
        `Up to ${w.max_attempts} attempts, ${w.timeout_ms / 1000}s each. Retries wait ${w.backoff_seconds}s, doubling to at most ${w.max_backoff_seconds}s; then the delivery is marked dead. Every delivery carries x-bauta-idempotency-key, the same on retries and replays.`,
      ),
    ),
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Recent deliveries'),
      w.deliveries?.dead
        ? h(
            'button',
            { class: 'secondary small', onclick: () => replay({}) },
            icon('refresh'),
            `Replay ${w.deliveries.dead} dead`,
          )
        : null,
    ),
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
                  h(
                    'td',
                    null,
                    d.attempts,
                    d.replays ? h('span', { class: 'muted' }, ` · replayed ${d.replays}×`) : null,
                  ),
                  h('td', null, d.last_error ?? (d.last_status ? `HTTP ${d.last_status}` : '—')),
                  h('td', null, when(d.created_at)),
                  h(
                    'td',
                    null,
                    d.status === 'delivered'
                      ? h(
                          'button',
                          { class: 'ghost', onclick: () => replay({ ids: [d.id], statuses: ['delivered'] }) },
                          'Replay',
                        )
                      : h(
                          'button',
                          {
                            class: 'ghost',
                            onclick: act(() => api.post(`/webhooks/v1/deliveries/${d.id}/retry`), 'Retry queued'),
                          },
                          icon('refresh'),
                          'Retry',
                        ),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}
