// @ts-check
/**
 * The Stripe Sync Engine (batch 9 theme 8): Stripe objects as tables in a schema of this
 * project, backfilled from the Stripe API and kept current from Stripe's webhooks.
 */
import { api } from '../api.js';
import { confirmDialog, copyText, empty, formDialog, h, icon, pageHeader, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { badge, code, grid } from './database.js';

/** Stripe's events the engine keeps tables from: what to select when adding the endpoint. */
const EVENTS = [
  'customer.*',
  'product.*',
  'price.*',
  'plan.*',
  'coupon.*',
  'promotion_code.*',
  'customer.subscription.*',
  'invoice.*',
  'charge.*',
  'charge.dispute.*',
  'charge.refund.updated',
  'refund.*',
  'payment_intent.*',
  'payment_method.*',
  'setup_intent.*',
  'checkout.session.*',
  'credit_note.*',
  'customer.tax_id.*',
];

/** @param {() => Promise<unknown>} fn @param {string} [done] */
async function act(fn, done) {
  try {
    await fn();
    if (done) toast(done);
    await refresh();
  } catch (e) {
    reportError(e);
  }
}

async function install() {
  const v = await formDialog(
    'Install the Stripe Sync Engine',
    [
      {
        name: 'secret_key',
        label: 'Stripe secret key',
        type: 'password',
        required: true,
        placeholder: 'sk_live_… or rk_live_…',
        hint: 'A restricted key with read access is enough. It is kept sealed on the server.',
      },
      {
        name: 'webhook_secret',
        label: 'Webhook signing secret (optional now)',
        type: 'password',
        placeholder: 'whsec_…',
        hint: 'From the endpoint you add in Stripe; you can add it after installing.',
      },
      { name: 'schema', label: 'Schema', value: 'stripe', required: true },
      { name: 'backfill', label: 'Copy existing Stripe data now', type: 'checkbox', value: true },
    ],
    'Install',
  );
  if (!v) return;
  await act(() => api.post('/admin/v1/integrations/stripe-sync', v), 'Stripe Sync Engine installed');
}

export async function stripeSyncPage() {
  const st = await api.get('/admin/v1/integrations/stripe-sync');
  const write = api.can('sql:owner');
  const back = h('p', null, h('a', { href: '#/integrations' }, '← Integrations'));
  if (!st.installed)
    return h(
      'div',
      null,
      back,
      pageHeader(
        'Stripe Sync Engine',
        write ? h('button', { onclick: () => void install() }, icon('plus'), 'Install') : null,
        'Your Stripe customers, subscriptions, invoices and payments as tables, joined with your own data in SQL',
      ),
      h(
        'section',
        { class: 'card', 'data-section': 'stripe-sync-intro' },
        h('h2', null, 'How it works'),
        h(
          'ol',
          null,
          h(
            'li',
            null,
            'Installing creates a schema (',
            code('stripe'),
            ') with a table for each kind of Stripe object.',
          ),
          h(
            'li',
            null,
            'A backfill copies what is already in Stripe, 100 objects at a time; a failed run resumes where it stopped.',
          ),
          h(
            'li',
            null,
            'A webhook endpoint in Stripe keeps the tables current. Each event is applied once, and an older event never replaces newer data.',
          ),
        ),
        h(
          'p',
          { class: 'muted' },
          `Tables: ${st.objects.map((/** @type {any} */ o) => o.table).join(', ')}. Each row keeps the whole object in raw, with the common fields as columns.`,
        ),
      ),
    );
  const b = st.backfill ?? {};
  const backfill = (/** @type {boolean} */ resume) =>
    act(
      () => api.post('/admin/v1/integrations/stripe-sync/backfill', resume ? { resume: true } : {}),
      resume ? 'Backfill resumed' : 'Backfill started',
    );
  const keys = async () => {
    const v = await formDialog(
      'Change keys',
      [
        {
          name: 'secret_key',
          label: 'New Stripe secret key',
          type: 'password',
          hint: 'Leave empty to keep the current one',
        },
        {
          name: 'webhook_secret',
          label: 'New webhook signing secret',
          type: 'password',
          hint: 'Leave empty to keep the current one',
        },
      ],
      'Save',
    );
    if (!v) return;
    /** @type {Record<string, string>} */
    const body = {};
    if (v.secret_key) body.secret_key = v.secret_key;
    if (v.webhook_secret) body.webhook_secret = v.webhook_secret;
    if (Object.keys(body).length) await act(() => api.patch('/admin/v1/integrations/stripe-sync', body), 'Keys saved');
  };
  const uninstall = async () => {
    const v = await formDialog(
      'Uninstall the Stripe Sync Engine',
      [
        {
          name: 'drop',
          label: `Also drop the ${st.schema} schema and every synced row`,
          type: 'checkbox',
        },
      ],
      'Uninstall',
    );
    if (!v) return;
    if (v.drop && !(await confirmDialog(`Drop ${st.schema} and everything in it?`, 'Drop schema'))) return;
    await act(
      () => api.del(`/admin/v1/integrations/stripe-sync${v.drop ? '?drop_schema=true' : ''}`),
      'Stripe Sync Engine uninstalled',
    );
  };
  const running = b.state === 'running';
  // Follow a running backfill until it finishes.
  if (running)
    setTimeout(() => {
      if (location.hash.startsWith('#/integrations/stripe-sync')) void refresh();
    }, 2000);
  return h(
    'div',
    null,
    back,
    pageHeader(
      'Stripe Sync Engine',
      write
        ? [
            h(
              'button',
              { class: 'secondary', disabled: running, onclick: () => void backfill(false) },
              icon('refresh'),
              running ? 'Backfill running…' : 'Backfill now',
            ),
            b.state === 'failed'
              ? h('button', { class: 'secondary', onclick: () => void backfill(true) }, 'Resume backfill')
              : null,
            h('button', { class: 'ghost', onclick: () => void keys() }, 'Change keys'),
            h('button', { class: 'danger-ghost', onclick: () => void uninstall() }, 'Uninstall'),
          ]
        : null,
      `${st.account_id ?? 'Stripe account'} · ${st.livemode ? 'live mode' : 'test mode'} · key ${st.key_hint} · schema ${st.schema}`,
    ),
    h(
      'section',
      { class: 'stats' },
      stat('Rows synced', String(st.objects.reduce((/** @type {number} */ n, /** @type {any} */ o) => n + o.rows, 0))),
      stat('Events received', String(st.events_received)),
      stat('Failed events (24 h)', String(st.events_failed_24h), st.events_failed_24h ? 'bad' : ''),
      stat('Last event', st.last_event_at ? when(st.last_event_at) : 'none yet'),
    ),
    !st.webhook_secret_set
      ? h(
          'div',
          { class: 'callout warn', 'data-webhook-missing': '' },
          h('strong', null, 'Webhooks are not on yet. '),
          'Add the endpoint below in Stripe (Developers → Webhooks), then save its signing secret with Change keys.',
        )
      : null,
    b.state === 'failed'
      ? h(
          'div',
          { class: 'callout bad', 'data-backfill-failed': '' },
          h('strong', null, 'The last backfill stopped: '),
          b.error ?? 'unknown error',
          `. It copied up to ${b.current ?? '?'} ${b.cursor ?? ''}; Resume backfill continues from there.`,
        )
      : null,
    h(
      'section',
      { class: 'card', 'data-section': 'stripe-webhook' },
      h('h2', null, 'Webhook endpoint'),
      h(
        'div',
        { class: 'copy-row' },
        h('span', { class: 'muted' }, 'URL'),
        h('code', { class: 'truncate', title: st.webhook_url }, st.webhook_url),
        h(
          'button',
          { class: 'ghost small', 'aria-label': 'Copy URL', onclick: () => void copyText(st.webhook_url) },
          icon('copy'),
        ),
      ),
      h('p', { class: 'muted' }, 'Events to send (or choose all events):'),
      h(
        'p',
        null,
        EVENTS.map((e) => [code(e), ' ']),
      ),
    ),
    h(
      'section',
      { class: 'card', 'data-section': 'stripe-tables' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', null, 'Tables'),
        b.state
          ? badge(
              b.state === 'running'
                ? `backfill running: ${b.current ?? ''}`
                : b.state === 'done'
                  ? `backfilled ${when(b.finished_at)}`
                  : 'backfill failed',
              b.state === 'failed' ? 'bad' : b.state === 'done' ? 'good' : 'accent',
            )
          : null,
      ),
      grid(
        ['Table', 'Rows', 'Last synced', 'Source'],
        st.objects.map((/** @type {any} */ o) => [
          h(
            'a',
            {
              href: `#/tables/${encodeURIComponent(o.table)}?schema=${encodeURIComponent(st.schema)}`,
              'data-stripe-table': o.table,
            },
            code(`${st.schema}.${o.table}`),
          ),
          String(o.rows),
          o.last_synced_at ? when(o.last_synced_at) : '—',
          o.backfill ? 'API and webhooks' : 'webhooks',
        ]),
      ),
      h(
        'p',
        { class: 'fine' },
        'Each row has the whole object in raw (jsonb), common fields as columns, and deleted, last_event_at and synced_at. Only the service role can read the schema until you grant more.',
      ),
    ),
    h(
      'section',
      { class: 'card', 'data-section': 'stripe-events' },
      h('h2', null, 'Recent events'),
      st.events.length
        ? grid(
            ['Event', 'Type', 'Object', 'Received', 'Result'],
            st.events.map((/** @type {any} */ e) => [
              code(e.id),
              e.type,
              e.object_id ? code(e.object_id) : '',
              when(e.received_at),
              h(
                'span',
                { title: e.error ?? '' },
                badge(e.status, e.status === 'failed' ? 'bad' : e.status === 'applied' ? 'good' : ''),
              ),
            ]),
          )
        : empty('No events yet. They appear here as Stripe sends them.'),
    ),
  );
}
