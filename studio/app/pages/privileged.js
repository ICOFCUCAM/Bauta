// @ts-check
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * Privileged access (transformation plan, phase B): requests to approve, elevations and
 * break-glass in force, asking for access, and which operations need a second member's approval.
 */

const ROLES = ['admin', 'developer', 'security', 'read_only', 'billing'];

/** @param {any} r */
function describe(r) {
  if (r.kind === 'approval')
    return h(
      'span',
      null,
      h('code', null, `${r.method} ${r.path}`),
      // Approved for one exact request: what it does (the SQL, the token, the release).
      r.detail ? h('pre', { class: 'privileged-detail' }, String(r.detail)) : null,
    );
  if (r.kind === 'elevation') return h('span', null, `Role `, h('strong', null, r.role), ` for ${r.minutes} minutes`);
  return h('strong', null, `Break-glass for ${r.minutes} minutes`);
}

/** @type {Record<string, string>} */
const STATUS_CLASS = {
  pending: 'warn',
  approved: 'good',
  active: 'bad',
  used: '',
  rejected: '',
  cancelled: '',
  ended: '',
  expired: '',
};

/** @param {any} r */
const statusBadge = (r) =>
  h(
    'span',
    { class: ['badge', r.kind === 'elevation' && r.status === 'active' ? 'warn' : STATUS_CLASS[r.status]] },
    r.status,
  );

/** @param {() => Promise<unknown>} fn @param {string} done */
const act = (fn, done) => async () => {
  try {
    await fn();
    toast(done);
    await refresh();
  } catch (e) {
    reportError(e);
  }
};

export async function privilegedPage() {
  const [policy, rows] = await Promise.all([
    api.get('/admin/v1/privileged/policy'),
    api.get('/admin/v1/privileged/requests'),
  ]);
  const me = api.me?.member;
  const manager = api.can('access:manage') && Boolean(me);
  const owner = me?.role === 'owner' || api.me?.kind === 'service_key';
  const pending = rows.filter((/** @type {any} */ r) => r.status === 'pending');
  const inForce = rows.filter(
    (/** @type {any} */ r) => r.status === 'active' || (r.status === 'approved' && r.kind === 'approval'),
  );
  const history = rows.filter((/** @type {any} */ r) => !pending.includes(r) && !inForce.includes(r)).slice(0, 50);

  /** @param {any} r */
  const actions = (r) => {
    const mine = me && r.requested_member === me.id;
    const out = [];
    if (r.status === 'pending' && manager && !mine) {
      out.push(
        h(
          'button',
          { class: 'small', onclick: act(() => api.post(`/admin/v1/privileged/requests/${r.id}/approve`), 'Approved') },
          'Approve',
        ),
        h(
          'button',
          {
            class: 'secondary small',
            onclick: async () => {
              const v = await formDialog(
                'Reject',
                [{ name: 'note', label: 'Note for the requester', type: 'textarea' }],
                'Reject',
              );
              if (v)
                await act(
                  () => api.post(`/admin/v1/privileged/requests/${r.id}/reject`, { note: v.note }),
                  'Rejected',
                )();
            },
          },
          'Reject',
        ),
      );
    }
    if (
      ['pending', 'approved', 'active'].includes(r.status) &&
      (mine || manager || (r.kind === 'break_glass' && !r.requested_member && api.me?.kind === 'service_key'))
    )
      out.push(
        h(
          'button',
          {
            class: 'ghost small',
            onclick: act(
              () => api.post(`/admin/v1/privileged/requests/${r.id}/end`),
              r.status === 'pending' ? 'Withdrawn' : 'Ended',
            ),
          },
          r.status === 'pending' ? 'Withdraw' : 'End now',
        ),
      );
    return out;
  };

  /** @param {any[]} list @param {boolean} [withActions] */
  const table = (list, withActions = true) =>
    h(
      'table',
      { class: 'grid' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          ['What', 'Who', 'Why', 'Status', 'Until', withActions ? '' : 'Decided by'].map((x) => h('th', null, x)),
        ),
      ),
      h(
        'tbody',
        null,
        list.map((r) =>
          h(
            'tr',
            null,
            h('td', null, describe(r)),
            h('td', null, r.requested_email ?? r.requested_by),
            h(
              'td',
              null,
              r.reason,
              r.decision_note ? h('div', { class: 'muted fine' }, `Note: ${r.decision_note}`) : null,
            ),
            h('td', null, statusBadge(r)),
            h('td', null, when(r.expires_at)),
            h('td', null, withActions ? actions(r) : (r.decided_by ?? '—')),
          ),
        ),
      ),
    );

  const ask = me
    ? [
        h(
          'button',
          {
            class: 'secondary',
            onclick: async () => {
              const v = await formDialog(
                'Ask for a role for a while',
                [
                  { name: 'role', label: 'Role', options: ROLES, value: 'admin' },
                  { name: 'minutes', label: 'For how many minutes (up to 480)', type: 'number', value: 60 },
                  { name: 'reason', label: 'Why', type: 'textarea', required: true },
                ],
                'Ask',
                { intro: 'Another owner or admin approves it; it ends by itself.' },
              );
              if (v)
                await act(
                  () =>
                    api.post('/admin/v1/privileged/requests', {
                      kind: 'elevation',
                      role: v.role,
                      minutes: Number(v.minutes),
                      reason: v.reason,
                    }),
                  'Asked',
                )();
            },
          },
          'Ask for a role for a while',
        ),
      ]
    : [];
  const glass = owner
    ? h(
        'button',
        {
          class: 'danger',
          onclick: async () => {
            const v = await formDialog(
              'Break the glass',
              [
                { name: 'reason', label: 'What is the emergency', type: 'textarea', required: true },
                { name: 'minutes', label: 'Minutes (up to 60)', type: 'number', value: 30 },
              ],
              'Break the glass',
              {
                intro:
                  'Protected operations need no approval until it ends. Every owner is emailed at once, and every use is in the audit log.',
              },
            );
            if (v)
              await act(
                () => api.post('/admin/v1/privileged/break-glass', { reason: v.reason, minutes: Number(v.minutes) }),
                'Break-glass started',
              )();
          },
        },
        'Break the glass',
      )
    : null;

  /** @type {Set<string>} */
  const chosen = new Set(
    policy.operations
      .filter((/** @type {any} */ o) => o.protected)
      .map((/** @type {any} */ o) => `${o.method} ${o.route}`),
  );
  const policyCard = h(
    'section',
    { class: 'card' },
    h('h2', null, 'Protected operations'),
    h(
      'p',
      { class: 'muted' },
      'A protected operation needs another owner or admin to approve it first (or an active break-glass). ',
      policy.approvers < 2
        ? h(
            'strong',
            null,
            `There ${policy.approvers === 1 ? 'is one owner or admin' : 'are no owners or admins'}: protection needs at least two, so that someone can approve.`,
          )
        : `${policy.approvers} owners and admins can approve.`,
      ' Removing protection is itself approved by a second person.',
    ),
    h(
      'ul',
      { class: 'checklist protected-ops' },
      policy.operations.map((/** @type {any} */ o) =>
        h(
          'li',
          null,
          h(
            'label',
            null,
            h('input', {
              type: 'checkbox',
              checked: o.protected,
              disabled: !manager,
              onchange: (/** @type {Event} */ e) => {
                const k = `${o.method} ${o.route}`;
                if (/** @type {HTMLInputElement} */ (e.target).checked) chosen.add(k);
                else chosen.delete(k);
              },
            }),
            ' ',
            o.label,
            ' ',
            h('code', { class: 'muted fine' }, `${o.method} ${o.route}`),
          ),
        ),
      ),
    ),
    manager
      ? h(
          'button',
          {
            onclick: async () => {
              if (!(await confirmDialog('Save which operations are protected?', 'Save'))) return;
              await act(
                () =>
                  api.put('/admin/v1/privileged/policy', {
                    operations: [...chosen].map((k) => ({ method: k.split(' ')[0], route: k.split(' ')[1] })),
                  }),
                'Saved',
              )();
            },
          },
          'Save',
        )
      : null,
  );

  return h(
    'div',
    null,
    pageHeader(
      'Privileged access',
      h('div', { class: 'row' }, ask, glass),
      'Approvals for dangerous operations, roles for a while, and break-glass access. Every step is in the audit log.',
    ),
    me?.elevated
      ? h('p', { class: 'callout warn' }, `You have the ${me.elevated.role} role until ${when(me.elevated.until)}.`)
      : null,
    h(
      'section',
      { class: 'card' },
      h('h2', null, `Waiting for a decision (${pending.length})`),
      pending.length ? table(pending) : empty('Nothing is waiting.'),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, `In force (${inForce.length})`),
      inForce.length ? table(inForce) : empty('No approval, elevation or break-glass is in force.'),
    ),
    policyCard,
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'History'),
      history.length ? table(history, false) : empty('Nothing yet.'),
    ),
  );
}
