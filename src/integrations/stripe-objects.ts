/**
 * The Stripe objects the Stripe Sync Engine keeps, and how each becomes a table: the whole object
 * is kept in `raw`, and the fields people query most are generated columns read from it, so a
 * row is always exactly what Stripe sent and the columns can never disagree with it.
 */

type Col = [name: string, type: string, expr: string];

const text = (f: string): Col => [f, 'text', `raw->>'${f}'`];
const bool = (f: string): Col => [f, 'boolean', `(raw->>'${f}')::boolean`];
const big = (f: string): Col => [f, 'bigint', `(raw->>'${f}')::bigint`];
const num = (f: string): Col => [f, 'numeric', `(raw->>'${f}')::numeric`];
const time = (f: string): Col => [f, 'timestamptz', `to_timestamp((raw->>'${f}')::double precision)`];
/** A reference to another object: its id, whether Stripe sent the id or the expanded object. */
const ref = (f: string): Col => [f, 'text', `coalesce(raw->'${f}'->>'id', raw->>'${f}')`];

export interface StripeObject {
  /** Stripe's `object` value. */
  object: string;
  table: string;
  label: string;
  /** List endpoint for a backfill (null: kept from webhooks only). */
  list: string | null;
  /** Extra list parameters, e.g. every subscription rather than only active ones. */
  params?: Record<string, string>;
  columns: Col[];
}

export const STRIPE_OBJECTS: StripeObject[] = [
  {
    object: 'customer',
    table: 'customers',
    label: 'Customers',
    list: '/v1/customers',
    columns: [
      text('email'),
      text('name'),
      text('phone'),
      text('description'),
      text('currency'),
      big('balance'),
      bool('delinquent'),
    ],
  },
  {
    object: 'product',
    table: 'products',
    label: 'Products',
    list: '/v1/products',
    columns: [text('name'), bool('active'), text('description'), ref('default_price'), text('type')],
  },
  {
    object: 'price',
    table: 'prices',
    label: 'Prices',
    list: '/v1/prices',
    columns: [
      ref('product'),
      bool('active'),
      text('currency'),
      big('unit_amount'),
      text('type'),
      text('nickname'),
      text('lookup_key'),
      ['recurring_interval', 'text', `raw->'recurring'->>'interval'`],
      ['recurring_interval_count', 'int', `(raw->'recurring'->>'interval_count')::int`],
    ],
  },
  {
    object: 'subscription',
    table: 'subscriptions',
    label: 'Subscriptions',
    list: '/v1/subscriptions',
    params: { status: 'all' },
    columns: [
      ref('customer'),
      text('status'),
      text('currency'),
      bool('cancel_at_period_end'),
      time('current_period_start'),
      time('current_period_end'),
      time('canceled_at'),
      time('cancel_at'),
      time('trial_start'),
      time('trial_end'),
      ref('latest_invoice'),
      ref('default_payment_method'),
    ],
  },
  {
    object: 'subscription_item',
    table: 'subscription_items',
    label: 'Subscription items',
    list: null,
    columns: [
      text('subscription'),
      ['price', 'text', `raw->'price'->>'id'`],
      ['product', 'text', `coalesce(raw->'price'->'product'->>'id', raw->'price'->>'product')`],
      big('quantity'),
    ],
  },
  {
    object: 'invoice',
    table: 'invoices',
    label: 'Invoices',
    list: '/v1/invoices',
    columns: [
      ref('customer'),
      ref('subscription'),
      text('status'),
      text('number'),
      text('currency'),
      big('amount_due'),
      big('amount_paid'),
      big('amount_remaining'),
      big('total'),
      time('period_start'),
      time('period_end'),
      time('due_date'),
      text('hosted_invoice_url'),
    ],
  },
  {
    object: 'charge',
    table: 'charges',
    label: 'Charges',
    list: '/v1/charges',
    columns: [
      ref('customer'),
      ref('payment_intent'),
      ref('invoice'),
      big('amount'),
      big('amount_refunded'),
      text('currency'),
      text('status'),
      bool('paid'),
      bool('refunded'),
      text('failure_code'),
    ],
  },
  {
    object: 'payment_intent',
    table: 'payment_intents',
    label: 'Payment intents',
    list: '/v1/payment_intents',
    columns: [
      ref('customer'),
      ref('invoice'),
      ref('payment_method'),
      big('amount'),
      big('amount_received'),
      text('currency'),
      text('status'),
    ],
  },
  {
    object: 'payment_method',
    table: 'payment_methods',
    label: 'Payment methods',
    // Stripe lists payment methods per customer only; they arrive from webhooks.
    list: null,
    columns: [
      ref('customer'),
      text('type'),
      ['card_brand', 'text', `raw->'card'->>'brand'`],
      ['card_last4', 'text', `raw->'card'->>'last4'`],
    ],
  },
  {
    object: 'setup_intent',
    table: 'setup_intents',
    label: 'Setup intents',
    list: '/v1/setup_intents',
    columns: [ref('customer'), ref('payment_method'), text('status'), text('usage')],
  },
  {
    object: 'refund',
    table: 'refunds',
    label: 'Refunds',
    list: '/v1/refunds',
    columns: [ref('charge'), ref('payment_intent'), big('amount'), text('currency'), text('status'), text('reason')],
  },
  {
    object: 'dispute',
    table: 'disputes',
    label: 'Disputes',
    list: '/v1/disputes',
    columns: [ref('charge'), ref('payment_intent'), big('amount'), text('currency'), text('status'), text('reason')],
  },
  {
    object: 'coupon',
    table: 'coupons',
    label: 'Coupons',
    list: '/v1/coupons',
    columns: [
      text('name'),
      num('percent_off'),
      big('amount_off'),
      text('currency'),
      text('duration'),
      bool('valid'),
      big('times_redeemed'),
    ],
  },
  {
    object: 'promotion_code',
    table: 'promotion_codes',
    label: 'Promotion codes',
    list: '/v1/promotion_codes',
    columns: [
      text('code'),
      ['coupon', 'text', `raw->'coupon'->>'id'`],
      ref('customer'),
      bool('active'),
      big('times_redeemed'),
    ],
  },
  {
    object: 'checkout.session',
    table: 'checkout_sessions',
    label: 'Checkout sessions',
    list: '/v1/checkout/sessions',
    columns: [
      ref('customer'),
      ref('subscription'),
      ref('payment_intent'),
      text('mode'),
      text('status'),
      text('payment_status'),
      big('amount_total'),
      text('currency'),
      text('client_reference_id'),
    ],
  },
  {
    object: 'credit_note',
    table: 'credit_notes',
    label: 'Credit notes',
    list: '/v1/credit_notes',
    columns: [ref('invoice'), ref('customer'), big('total'), text('currency'), text('status'), text('reason')],
  },
  {
    object: 'tax_id',
    table: 'tax_ids',
    label: 'Tax IDs',
    list: '/v1/tax_ids',
    columns: [ref('customer'), text('type'), text('value'), text('country')],
  },
  {
    object: 'plan',
    table: 'plans',
    label: 'Plans',
    list: '/v1/plans',
    columns: [
      ref('product'),
      bool('active'),
      big('amount'),
      text('currency'),
      text('interval'),
      big('interval_count'),
      text('nickname'),
    ],
  },
];

export const OBJECT_BY_TYPE = new Map(STRIPE_OBJECTS.map((o) => [o.object, o]));
export const OBJECT_BY_TABLE = new Map(STRIPE_OBJECTS.map((o) => [o.table, o]));

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** The DDL that installs the schema: one table per object, the events log, and grants. */
export function installSql(schema: string): string {
  const s = q(schema);
  const parts = [`CREATE SCHEMA ${s}`];
  for (const o of STRIPE_OBJECTS) {
    const cols = [
      'id text PRIMARY KEY',
      'raw jsonb NOT NULL',
      ...o.columns.map(([n, t, e]) => `${q(n)} ${t} GENERATED ALWAYS AS (${e}) STORED`),
      `created timestamptz GENERATED ALWAYS AS (to_timestamp((raw->>'created')::double precision)) STORED`,
      `livemode boolean GENERATED ALWAYS AS ((raw->>'livemode')::boolean) STORED`,
      `metadata jsonb GENERATED ALWAYS AS (raw->'metadata') STORED`,
      'deleted boolean NOT NULL DEFAULT false',
      // When the version kept here was current at Stripe: an older event never replaces it.
      'last_event_at timestamptz',
      'synced_at timestamptz NOT NULL DEFAULT now()',
    ];
    parts.push(`CREATE TABLE ${s}.${q(o.table)} (\n  ${cols.join(',\n  ')}\n)`);
    for (const [n] of o.columns.filter(([n]) =>
      ['customer', 'subscription', 'product', 'invoice', 'charge'].includes(n),
    ))
      parts.push(`CREATE INDEX ON ${s}.${q(o.table)} (${q(n)})`);
  }
  parts.push(`CREATE TABLE ${s}._events (
  id text PRIMARY KEY,
  type text NOT NULL,
  object_type text,
  object_id text,
  created timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('applied', 'stale', 'ignored', 'failed')),
  error text
)`);
  parts.push(`CREATE INDEX ON ${s}._events (received_at DESC)`);
  parts.push(`COMMENT ON SCHEMA ${s} IS 'Stripe objects kept by the BautaBase Stripe Sync Engine'`);
  // Like any app schema: nothing for the public API roles until the project grants it.
  parts.push(`REVOKE ALL ON SCHEMA ${s} FROM PUBLIC`);
  parts.push(`GRANT USAGE ON SCHEMA ${s} TO service_role`);
  parts.push(`GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO service_role`);
  return parts.join(';\n') + ';';
}

export const quoteIdent = q;
