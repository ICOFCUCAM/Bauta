// @ts-check
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, icon, pageHeader, toast, when } from '../dom.js';
import { canSee, refresh, reportError } from '../main.js';

/**
 * Settings → OPALAVA and Operate → Security decisions (docs/security.md#opalava-connector).
 * BautaBase connects to OPALAVA; OPALAVA never connects to BautaBase. Decisions are applied only for the
 * classes an owner made automatic, or here by an admin, and never before the owner has confirmed
 * that OPALAVA's key fingerprints match what OPALAVA's own screen shows.
 */

/** @type {Record<string, [string, string]>} */
const STATUS = {
  held: ['Waiting for fingerprint confirmation', 'warn'],
  waiting: ['Not valid yet', 'warn'],
  inbox: ['Waiting for you', 'accent'],
  applied: ['Applied', 'good'],
  dismissed: ['Dismissed', ''],
  rejected: ['Rejected', 'bad'],
  expired: ['Expired', ''],
  lifted: ['Lifted', ''],
};

/** @type {Record<string, string>} */
const ACTIONS = {
  block_ip: 'Block an address',
  rate_limit: 'Rate limit',
  revoke_session: 'End a session',
  revoke_user_sessions: 'End all sessions of a user',
  require_mfa: 'Require MFA for a user',
  suspend_export: 'Suspend admin exports',
  quarantine_object: 'Quarantine a file',
  recommend: 'Recommendation',
  withdraw: 'Withdraw an earlier decision',
  announce_key: 'New OPALAVA signing key',
};

/** @param {string} s */
const badge = (s) => {
  const [label, tone] = STATUS[s] ?? [s, ''];
  return h('span', { class: ['badge', tone] }, label);
};

/** @param {Record<string, any> | null} scope */
const scopeText = (scope) =>
  scope
    ? Object.entries(scope)
        .map(([k, v]) => `${k}: ${String(v)}`)
        .join(', ') || '—'
    : '—';

/** @param {string} display @param {boolean} [confirmed] */
const fingerprint = (display, confirmed) =>
  h('code', { class: ['fingerprint', confirmed === false ? 'unconfirmed' : ''] }, display);

// ---------------------------------------------------------------------------- Settings → OPALAVA

export async function opalavaPage() {
  const s = await api.get('/admin/v1/opalava');
  const write = canSee('opalava:write');
  const act = /** @param {() => Promise<unknown>} fn @param {string} done */ (fn, done) => async () => {
    try {
      await fn();
      toast(done);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  if (!s.connected) {
    const connect = async () => {
      const v = await formDialog(
        'Connect to OPALAVA',
        [
          { name: 'url', label: 'OPALAVA address', required: true, placeholder: 'https://opalava.example.com' },
          {
            name: 'enrollment_token',
            label: 'Enrollment token',
            required: true,
            hint: 'In OPALAVA, create a "BautaBase installation" source: it shows a one-use token that expires within 24 hours.',
          },
          { name: 'name', label: 'Name shown in OPALAVA', placeholder: 'Production' },
        ],
        'Connect',
        {
          intro:
            'BautaBase makes every connection: it sends security events (metadata only) and fetches signed decisions. OPALAVA gets no credential for BautaBase.',
        },
      );
      if (!v) return;
      try {
        await api.post('/admin/v1/opalava/connect', {
          url: v.url,
          enrollment_token: v.enrollment_token,
          ...(v.name ? { name: v.name } : {}),
        });
        toast('Connected: now compare the fingerprints');
        refresh();
      } catch (e) {
        reportError(e);
      }
    };
    return h(
      'div',
      null,
      pageHeader(
        'OPALAVA',
        write ? h('button', { class: 'primary', onclick: connect }, icon('link'), ' Connect') : null,
        'Send security events to OPALAVA and receive its advice as signed, expiring decisions.',
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Not connected'),
        h(
          'p',
          { class: 'muted' },
          'Nothing is sent anywhere while BautaBase is not connected. Once connected, every decision class is off by default: decisions wait in Security decisions for an admin.',
        ),
      ),
    );
  }

  const confirmKey = /** @param {any} k */ async (k) => {
    const v = await formDialog(
      `Confirm ${k.key_id}`,
      [
        {
          name: 'fingerprint',
          label: 'The fingerprint OPALAVA’s screen shows for this key',
          required: true,
          placeholder: 'abcd 1234 …',
          hint: `Bauta has ${k.fingerprint_display}. Type or paste what OPALAVA shows; if they differ, do not confirm.`,
        },
      ],
      'They match',
    );
    if (!v) return;
    await act(
      () => api.post('/admin/v1/opalava/confirm', { keys: [{ keyId: k.key_id, fingerprint: v.fingerprint }] }),
      'Key confirmed: its decisions can now be applied',
    )();
  };

  const disconnect = async () => {
    if (
      !(await confirmDialog(
        'Disconnect from OPALAVA? BautaBase tells OPALAVA if it can, forgets the credential and OPALAVA’s keys, and lifts every restriction OPALAVA caused.',
        'Disconnect',
      ))
    )
      return;
    await act(() => api.post('/admin/v1/opalava/disconnect'), 'Disconnected')();
  };

  const autoApply = async () => {
    const v = await formDialog(
      'Apply automatically',
      s.auto_apply_classes.map((/** @type {string} */ c) => ({
        name: c,
        label: ACTIONS[c] ?? c,
        type: 'checkbox',
        value: s.auto_apply.includes(c),
      })),
      'Save',
      {
        intro:
          'Decisions of the classes ticked here are applied as soon as they arrive and check out. Every other decision waits for an admin. Local caps and protected addresses and accounts apply either way.',
      },
    );
    if (!v) return;
    await act(
      () => api.put('/admin/v1/opalava/auto-apply', { classes: Object.keys(v).filter((k) => v[k]) }),
      'Saved',
    )();
  };

  const e = s.events;
  const d = s.decisions;
  return h(
    'div',
    null,
    pageHeader(
      'OPALAVA',
      write
        ? [
            h(
              'button',
              { class: 'secondary', onclick: act(() => api.post('/admin/v1/opalava/sync'), 'Synced') },
              'Sync now',
            ),
            h('button', { class: 'ghost', onclick: autoApply }, 'Automatic classes'),
            h(
              'button',
              {
                class: 'ghost',
                onclick: act(() => api.post('/admin/v1/opalava/rotate-key'), 'BautaBase’s key replaced'),
              },
              'Rotate BautaBase’s key',
            ),
            h('button', { class: 'danger', onclick: disconnect }, 'Disconnect'),
          ]
        : [],
      `Connected to ${s.url}. Decisions: Operate → Security decisions.`,
    ),
    s.status === 'revoked'
      ? h(
          'p',
          { class: 'callout bad', role: 'alert' },
          'OPALAVA revoked this connection: nothing is sent. Disconnect to start again.',
        )
      : null,
    !s.confirmed
      ? h(
          'p',
          { class: 'callout warn', role: 'status' },
          'Compare the fingerprints below with OPALAVA’s screen and confirm them. Until then decisions are fetched and checked, but never applied or offered.',
        )
      : null,
    h(
      'div',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'BautaBase’s key'),
        h('p', { class: 'muted' }, 'OPALAVA shows this fingerprint for this installation.'),
        fingerprint(s.bauta_key.fingerprint_display),
        h('p', { class: 'fine muted' }, s.bauta_key.key_id),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'OPALAVA’s keys'),
        h('p', { class: 'muted' }, 'They must match what OPALAVA’s own screen shows.'),
        ...s.opalava_keys.map((/** @type {any} */ k) =>
          h(
            'div',
            { class: 'row-between fingerprint-row' },
            h(
              'div',
              null,
              fingerprint(k.fingerprint_display, k.confirmed),
              h('p', { class: 'fine muted' }, `${k.key_id} · ${k.source}`),
            ),
            k.confirmed
              ? h('span', { class: 'badge good' }, 'Confirmed')
              : write
                ? h('button', { class: 'primary small', onclick: () => confirmKey(k) }, icon('check'), ' Confirm')
                : h('span', { class: 'badge warn' }, 'Not confirmed'),
          ),
        ),
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Connection'),
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Status'),
        h('dd', null, h('span', { class: ['badge', s.status === 'active' ? 'good' : 'bad'] }, s.status)),
        h('dt', null, 'Installation id'),
        h('dd', null, h('code', null, s.installation_id)),
        h('dt', null, 'Connected'),
        h('dd', null, `${when(s.connected_at)} by ${s.connected_by ?? '—'}`),
        h('dt', null, 'Applied automatically'),
        h(
          'dd',
          null,
          s.auto_apply.length
            ? s.auto_apply.map((/** @type {string} */ c) => ACTIONS[c] ?? c).join(', ')
            : 'Nothing: every decision waits for an admin',
        ),
        h('dt', null, 'Last events batch'),
        h(
          'dd',
          null,
          e.last_batch_at ? `#${e.last_batch_sequence}, ${when(e.last_batch_at)}` : 'None yet',
          e.last_error ? h('span', { class: 'muted' }, ` · ${e.last_error}`) : null,
        ),
        h('dt', null, 'Last decisions fetch'),
        h('dd', null, when(d.last_poll_at), d.last_error ? h('span', { class: 'muted' }, ` · ${d.last_error}`) : null),
        h('dt', null, 'Spool'),
        h(
          'dd',
          null,
          `${s.spool.rows} of ${s.spool.max_rows} events waiting · ${s.spool.dropped} dropped since the last batch`,
        ),
        h('dt', null, 'In force'),
        h(
          'dd',
          null,
          Object.entries(s.restrictions)
            .map(([k, n]) => `${ACTIONS[k] ?? k}: ${n}`)
            .join(', ') || 'Nothing',
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------- Security decisions

/** @param {string[]} params */
export async function decisionsPage(params) {
  const id = params[0];
  if (id) return decisionPage(id);
  const [s, list] = await Promise.all([api.get('/admin/v1/opalava'), api.get('/admin/v1/opalava/decisions?limit=300')]);
  const inbox = list.filter((/** @type {any} */ d) => d.status === 'inbox');
  const held = list.filter((/** @type {any} */ d) => d.status === 'held' || d.status === 'waiting');
  const history = list.filter((/** @type {any} */ d) => !['inbox', 'held', 'waiting'].includes(d.status));
  const rows = /** @param {any[]} ds */ (ds) =>
    h(
      'div',
      { class: 'grid-wrap' },
      h(
        'table',
        { class: 'grid' },
        h(
          'thead',
          null,
          h('tr', null, ...['Received', 'Decision', 'Scope', 'Reason', 'Status'].map((c) => h('th', null, c))),
        ),
        h(
          'tbody',
          null,
          ...ds.map((d) =>
            h(
              'tr',
              null,
              h('td', null, when(d.received_at)),
              h('td', null, h('a', { href: `#/decisions/${d.id}` }, ACTIONS[d.action] ?? d.action ?? '(unreadable)')),
              h('td', null, h('code', null, scopeText(d.scope))),
              h('td', null, d.reason ?? '—'),
              h(
                'td',
                null,
                badge(d.status),
                d.status === 'rejected' ? h('span', { class: 'muted' }, ` ${d.check_result}`) : null,
              ),
            ),
          ),
        ),
      ),
    );
  return h(
    'div',
    null,
    pageHeader(
      'Security decisions',
      s.connected ? h('a', { class: 'button ghost', href: '#/opalava' }, 'OPALAVA settings') : null,
      'Advice from OPALAVA, signed and expiring. Apply or dismiss what waits for you; every step is in the audit log.',
    ),
    !s.connected ? h('div', { class: 'card' }, empty('Not connected to OPALAVA: Settings → OPALAVA.')) : null,
    h(
      'div',
      { class: 'card' },
      h('h2', null, `Waiting for you (${inbox.length})`),
      inbox.length ? rows(inbox) : empty('Nothing waiting.'),
    ),
    held.length
      ? h(
          'div',
          { class: 'card' },
          h('h2', null, `Kept for later (${held.length})`),
          h(
            'p',
            { class: 'muted' },
            'Signed with a key you have not confirmed yet, or not valid yet. They cannot be applied until then.',
          ),
          rows(held),
        )
      : null,
    h('div', { class: 'card' }, h('h2', null, 'History'), history.length ? rows(history) : empty('No decisions yet.')),
  );
}

/** @param {string} id */
async function decisionPage(id) {
  const d = await api.get(`/admin/v1/opalava/decisions/${encodeURIComponent(id)}`);
  const write = canSee('opalava:write');
  const run = /** @param {'apply' | 'dismiss'} what */ (what) => async () => {
    if (
      what === 'apply' &&
      !(await confirmDialog(`Apply this decision: ${ACTIONS[d.action] ?? d.action} (${scopeText(d.scope)})?`, 'Apply'))
    )
      return;
    try {
      const r = await api.post(`/admin/v1/opalava/decisions/${d.id}/${what}`);
      toast(
        r.status === 'rejected'
          ? `Refused by local policy: ${r.detail}`
          : r.status === 'applied'
            ? 'Applied'
            : 'Dismissed',
        r.status === 'rejected' ? 'error' : 'ok',
      );
      refresh();
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    null,
    pageHeader(
      ACTIONS[d.action] ?? d.action ?? 'Decision',
      write && ['inbox', 'held', 'waiting'].includes(d.status)
        ? [
            d.can_apply ? h('button', { class: 'primary', onclick: run('apply') }, 'Apply') : null,
            h(
              'button',
              { class: 'ghost', onclick: run('dismiss') },
              d.action === 'recommend' ? 'Mark as read' : 'Dismiss',
            ),
          ]
        : [],
      h('a', { href: '#/decisions' }, '← Security decisions'),
    ),
    h(
      'div',
      { class: 'card' },
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Status'),
        h('dd', null, badge(d.status), d.detail ? h('span', { class: 'muted' }, ` ${d.detail}`) : null),
        h('dt', null, 'Check'),
        h('dd', null, h('code', null, d.check_result)),
        h('dt', null, 'Reason'),
        h('dd', null, d.reason ?? '—'),
        h('dt', null, 'Scope'),
        h('dd', null, h('code', null, scopeText(d.scope))),
        h('dt', null, 'OPALAVA case'),
        h('dd', null, d.case_ref ?? '—'),
        h('dt', null, 'Valid'),
        h(
          'dd',
          null,
          `${d.not_before ? new Date(d.not_before).toLocaleString() : '—'} to ${d.expires_at ? new Date(d.expires_at).toLocaleString() : '—'}`,
        ),
        h('dt', null, 'Signed by'),
        h('dd', null, h('code', null, d.key_id ?? '—'), ` · sequence ${d.sequence ?? '—'}`),
        h('dt', null, 'Decision id'),
        h('dd', null, h('code', null, d.decision_id ?? '—')),
        h('dt', null, 'Decided'),
        h('dd', null, d.decided_at ? `${when(d.decided_at)} by ${d.decided_by}` : '—'),
      ),
    ),
    d.restrictions.length
      ? h(
          'div',
          { class: 'card' },
          h('h2', null, 'Restrictions'),
          ...d.restrictions.map((/** @type {any} */ r) =>
            h(
              'p',
              null,
              h('code', null, scopeText(r.target)),
              h(
                'span',
                { class: 'muted' },
                r.lifted_at
                  ? ` lifted ${when(r.lifted_at)} (${r.lift_reason})`
                  : r.expires_at
                    ? ` until ${new Date(r.expires_at).toLocaleString()}`
                    : ' until an admin releases it',
              ),
            ),
          ),
        )
      : null,
  );
}
