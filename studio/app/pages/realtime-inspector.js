// @ts-check
/**
 * Realtime channel inspector: join a channel from the browser as the anon role, a chosen user or
 * the service role, watch its broadcasts, presence and database changes live, and send your own.
 */
import { api } from '../api.js';
import { empty, formDialog, h, icon, pageHeader, replace, toast } from '../dom.js';
import { reportError } from '../main.js';

const MAX_MESSAGES = 500;

/** Tabs shared by the realtime pages. @param {'overview' | 'inspector' | 'policies' | 'settings'} active */
export function realtimeTabs(active) {
  const tabs = [
    ['overview', 'Overview', '#/realtime'],
    ['inspector', 'Inspector', '#/realtime/inspector'],
    ['policies', 'Policies', '#/realtime/policies'],
    ['settings', 'Settings', '#/settings/~realtime'],
  ];
  return h(
    'nav',
    { class: 'tabs', 'aria-label': 'Realtime sections' },
    tabs.map(([id, label, href]) =>
      h('a', { href, class: id === active ? 'active' : '', 'aria-current': id === active ? 'page' : undefined }, label),
    ),
  );
}

/** @type {WebSocket | null} */
let openSocket = null;
// Leaving the page closes the inspector's connection.
window.addEventListener('hashchange', () => {
  if (openSocket && !location.hash.startsWith('#/realtime/inspector')) {
    openSocket.close(1000);
    openSocket = null;
  }
});

export async function realtimeInspectorPage() {
  const role = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      { 'aria-label': 'Connect as' },
      h('option', { value: 'anon' }, 'Anonymous (anon key)'),
      h('option', { value: 'user', disabled: !api.can('users:impersonate') }, 'A signed-in user (by email or id)'),
      h(
        'option',
        { value: 'service_role', disabled: !api.can('data:write') },
        'Service role (bypasses RLS and channel policies)',
      ),
    )
  );
  const who = /** @type {HTMLInputElement} */ (
    h('input', { placeholder: 'user@example.com or user id', 'aria-label': 'User', hidden: true })
  );
  role.addEventListener('change', () => (who.hidden = role.value !== 'user'));
  const channel = /** @type {HTMLInputElement} */ (
    h('input', { placeholder: 'room-1', 'aria-label': 'Channel', value: 'room-1' })
  );
  const priv = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox' }));
  const self = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', checked: true }));

  const status = h('p', { class: 'muted' }, 'Not connected.');
  const actions = h('div', { class: 'toolbar', hidden: true });
  const presence = h('div');
  const filter = /** @type {HTMLInputElement} */ (
    h('input', { placeholder: 'Filter messages', 'aria-label': 'Filter messages' })
  );
  const paused = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox' }));
  const count = h('span', { class: 'muted' });
  const list = h('div');

  /** @type {{ at: Date; type: string; event: string; data: unknown }[]} */
  let messages = [];
  /** @type {Record<string, unknown[]>} */
  let presenceState = {};
  let topic = '';
  let seq = 0;
  /** @type {Map<string, string>} */
  const listeners = new Map();

  const renderMessages = () => {
    const f = filter.value.trim().toLowerCase();
    const shown = messages.filter(
      (m) => !f || `${m.type} ${m.event} ${JSON.stringify(m.data)}`.toLowerCase().includes(f),
    );
    replace(count, `${shown.length} of ${messages.length}`);
    replace(
      list,
      shown.length === 0
        ? empty(openSocket ? 'Waiting for messages…' : 'Join a channel to see its messages here.')
        : h(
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
                  h('th', null, 'Time'),
                  h('th', null, 'Type'),
                  h('th', null, 'Event'),
                  h('th', null, 'Payload'),
                ),
              ),
              h(
                'tbody',
                null,
                shown.map((m) =>
                  h(
                    'tr',
                    null,
                    h('td', { class: 'nowrap' }, m.at.toLocaleTimeString()),
                    h('td', null, h('span', { class: ['badge', m.type === 'error' ? 'bad' : ''] }, m.type)),
                    h('td', null, m.event),
                    h('td', null, h('pre', { class: 'code inline-json' }, JSON.stringify(m.data))),
                  ),
                ),
              ),
            ),
          ),
    );
  };
  /** @param {string} type @param {string} event @param {unknown} data */
  const record = (type, event, data) => {
    if (paused.checked) return;
    messages.unshift({ at: new Date(), type, event, data });
    if (messages.length > MAX_MESSAGES) messages.length = MAX_MESSAGES;
    renderMessages();
  };
  const renderPresence = () => {
    const keys = Object.keys(presenceState);
    replace(
      presence,
      h('h3', null, `Present (${keys.length})`),
      keys.length === 0
        ? h('p', { class: 'muted' }, 'Nobody is tracking presence on this channel.')
        : h(
            'ul',
            { class: 'plain' },
            keys.map((k) =>
              h('li', null, h('code', null, k), ' ', h('span', { class: 'muted' }, JSON.stringify(presenceState[k]))),
            ),
          ),
    );
  };

  /** @param {Record<string, unknown>} msg */
  const send = (msg) => {
    const id = String(++seq);
    openSocket?.send(JSON.stringify({ id, ...msg }));
    return id;
  };

  /** A token for the chosen role. */
  const tokenFor = async () => {
    if (role.value !== 'user')
      return (await api.post('/admin/v1/realtime/inspector-token', { role: role.value })).access_token;
    const q = who.value.trim();
    if (!q) throw new Error('Enter the user’s email or id');
    const { users } = await api.get('/auth/v1/admin/users', { filter: q, per_page: 2 });
    const user =
      users.find((/** @type {any} */ u) => u.id === q || u.email === q) ?? (users.length === 1 ? users[0] : null);
    if (!user)
      throw new Error(users.length ? 'More than one user matches; enter the exact email or id' : 'No such user');
    const imp = await api.post(`/auth/v1/admin/users/${user.id}/impersonate`, {
      reason: 'Realtime inspector in Studio',
      minutes: 15,
      read_only: true,
    });
    return imp.access_token;
  };

  const leave = () => {
    openSocket?.close(1000);
    openSocket = null;
    listeners.clear();
    actions.hidden = true;
    joinButton.disabled = false;
    replace(status, 'Not connected.');
    renderMessages();
  };

  const join = async () => {
    topic = channel.value.trim();
    if (!topic) return toast('Enter a channel name', 'error');
    joinButton.disabled = true;
    replace(status, 'Connecting…');
    let token;
    try {
      token = await tokenFor();
    } catch (e) {
      joinButton.disabled = false;
      replace(status, 'Not connected.');
      return reportError(e);
    }
    openSocket?.close(1000);
    const url = `${location.origin.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(token)}`;
    const ws = new WebSocket(url);
    openSocket = ws;
    messages = [];
    presenceState = {};
    renderPresence();
    const asLabel = role.value === 'user' ? who.value.trim() : role.value;
    ws.onopen = () =>
      send({ type: 'join', topic, config: { private: priv.checked, broadcast: { self: self.checked } } });
    ws.onmessage = (ev) => {
      /** @type {any} */
      let m;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.type === 'joined') {
        replace(
          status,
          h('span', { class: 'badge good' }, 'Joined'),
          ' ',
          h('code', null, m.topic),
          ` as ${asLabel}${m.private ? ' · private' : ''} · `,
          m.can_send ? 'can send' : h('span', { class: 'badge bad' }, 'read-only'),
        );
        actions.hidden = false;
        record('system', 'joined', { topic: m.topic, private: m.private, can_send: m.can_send });
      } else if (m.type === 'broadcast') record('broadcast', m.event, m.payload);
      else if (m.type === 'presence_state') {
        presenceState = m.state ?? {};
        renderPresence();
        record('presence', 'sync', m.state);
      } else if (m.type === 'presence_diff') {
        for (const k of Object.keys(m.leaves ?? {})) delete presenceState[k];
        Object.assign(presenceState, m.joins ?? {});
        renderPresence();
        record('presence', m.update ? 'update' : 'diff', { joins: m.joins, leaves: m.leaves });
      } else if (m.type === 'change') record('postgres_changes', `${m.event} ${m.table}`, m.record ?? m.old);
      else if (m.type === 'subscribed') record('system', 'listening', { table: listeners.get(m.id) });
      else if (m.type === 'error') record('error', m.code ?? '', m.message);
    };
    ws.onclose = (ev) => {
      if (openSocket !== ws) return;
      openSocket = null;
      actions.hidden = true;
      joinButton.disabled = false;
      replace(status, `Disconnected${ev.code !== 1000 ? ` (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})` : ''}.`);
    };
    renderMessages();
  };
  const joinButton = /** @type {HTMLButtonElement} */ (h('button', { onclick: join }, icon('play'), 'Join channel'));

  /** @param {string} text */
  const parseJson = (text) => {
    try {
      return text.trim() ? JSON.parse(text) : {};
    } catch {
      return undefined;
    }
  };
  const sendBroadcast = async () => {
    const v = await formDialog(
      `Broadcast on ${topic}`,
      [
        { name: 'event', label: 'Event', value: 'message' },
        { name: 'payload', label: 'Payload (JSON)', type: 'textarea', value: '{ "text": "hello" }' },
      ],
      'Send',
      {
        validate: (/** @type {any} */ x) =>
          parseJson(x.payload) === undefined ? 'The payload must be JSON' : undefined,
      },
    );
    if (v) send({ type: 'broadcast', topic, event: v.event, payload: parseJson(v.payload) });
  };
  const track = async () => {
    const v = await formDialog(
      'Track presence',
      [{ name: 'payload', label: 'State (JSON)', type: 'textarea', value: '{ "status": "online" }' }],
      'Track',
      {
        validate: (/** @type {any} */ x) => (parseJson(x.payload) === undefined ? 'The state must be JSON' : undefined),
      },
    );
    if (v) send({ type: 'presence', topic, event: 'track', payload: parseJson(v.payload) });
  };
  const listen = async () => {
    const v = await formDialog(
      'Listen to database changes',
      [
        { name: 'table', label: 'Table (public schema)', value: '' },
        {
          name: 'event',
          label: 'Events',
          type: 'select',
          value: '*',
          options: ['*', 'INSERT', 'UPDATE', 'DELETE'],
        },
        { name: 'filter', label: 'Filter (optional), e.g. room_id=eq.1', value: '' },
      ],
      'Listen',
      {
        validate: (/** @type {any} */ x) =>
          !x.table.trim()
            ? 'Enter a table'
            : x.filter.trim() && !/^\w+=\w+\..+$/.test(x.filter.trim())
              ? 'Filters look like column=eq.value'
              : undefined,
      },
    );
    if (!v) return;
    const f = v.filter.trim();
    const i = f.indexOf('=');
    const id = send({
      type: 'subscribe',
      table: v.table.trim(),
      events: [v.event],
      ...(f && { filter: { [f.slice(0, i)]: f.slice(i + 1) } }),
    });
    listeners.set(id, v.table.trim());
  };
  replace(
    actions,
    h('button', { class: 'secondary', onclick: sendBroadcast }, 'Send broadcast'),
    h('button', { class: 'secondary', onclick: track }, 'Track presence'),
    h('button', { class: 'secondary', onclick: listen }, 'Listen to database changes'),
    h('span', { class: 'spacer' }),
    h('button', { class: 'danger-ghost', onclick: leave }, 'Leave'),
  );
  filter.addEventListener('input', renderMessages);
  renderMessages();
  renderPresence();

  return h(
    'div',
    null,
    pageHeader('Realtime', null, 'Join a channel as any role and watch what it receives'),
    realtimeTabs('inspector'),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Join a channel'),
      h(
        'div',
        { class: 'toolbar wrap' },
        role,
        who,
        channel,
        h('label', { class: 'inline' }, priv, 'Private channel'),
        h('label', { class: 'inline' }, self, 'Receive my own broadcasts'),
        joinButton,
      ),
      h(
        'p',
        { class: 'fine' },
        'Private channels check your realtime.messages policies for the chosen role. Acting as a user starts a read-only, 15-minute impersonation that is recorded in the audit log.',
      ),
      status,
      actions,
    ),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', null, 'Messages'),
        h(
          'div',
          { class: 'toolbar' },
          filter,
          h('label', { class: 'inline' }, paused, 'Pause'),
          count,
          h(
            'button',
            {
              class: 'secondary',
              onclick: () => {
                messages = [];
                renderMessages();
              },
            },
            'Clear',
          ),
        ),
      ),
      list,
    ),
    h('div', { class: 'card' }, presence),
  );
}
