// @ts-check
import { api } from '../api.js';
import { confirmDialog, dialog, empty, formDialog, h, icon, pageHeader, toast, when } from '../dom.js';
import { canSee, refresh, reportError } from '../main.js';

/**
 * Licence (BEFORE-STRIPE L1, L2, L7): this installation's identity, the licence activated on it,
 * its status and history. Activation is offline: the licence file is verified on this server, and
 * nothing about the installation or its data is sent anywhere. An expired or missing licence never
 * stops the backend.
 */

const STATE = {
  unlicensed: ['No licence', 'warn'],
  not_yet_valid: ['Not yet valid', 'warn'],
  active: ['Active', 'good'],
  expiring: ['Expiring soon', 'warn'],
  grace: ['In grace period', 'warn'],
  expired: ['Expired', 'bad'],
};

const ACTION = {
  activated: 'Licence activated',
  renewed: 'Licence renewed',
  deactivated: 'Licence removed',
  expiring: 'Expiring within 30 days',
  grace: 'Expired; grace period started',
  expired: 'Grace period ended',
  sentinel_enabled: 'Sentinel turned on',
  sentinel_disabled: 'Sentinel turned off',
  sentinel_changed: 'Sentinel entitlement changed',
  sentinel_transition: 'Sentinel kept for 30 days after the upgrade',
};

/** Why Sentinel runs or not (src/licensing/sentinel.ts). */
const SENTINEL = {
  licensed: ['Running', 'good'],
  cloud: ['Running (cloud)', 'good'],
  transition: ['Running until the bridge ends', 'warn'],
  unlicensed: ['Off', 'warn'],
  expired: ['Off', 'bad'],
  not_yet_valid: ['Off', 'warn'],
};

/** @param {string} text */
function copy(text) {
  navigator.clipboard?.writeText(text).then(
    () => toast('Installation id copied'),
    () => toast('Copy failed: select the id and copy it', 'error'),
  );
}

/** @param {number|null} n */
const limit = (n) => (n === null ? 'Unlimited' : String(n));
/** @param {string} iso */
const day = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

export async function licencePage() {
  const [r, events, support, docs] = await Promise.all([
    api.get('/admin/v1/licence'),
    api.get('/admin/v1/licence/events'),
    api
      .get('/admin/v1/overview')
      .then((o) => o.support_url ?? null)
      .catch(() => null),
    api.get('/admin/v1/documents').catch(() => ({ items: [] })),
  ]);
  const manage = canSee('licence:manage');
  const [label, tone] = STATE[/** @type {keyof typeof STATE} */ (r.state)] ?? [r.state, 'warn'];
  const l = r.licence;

  const activate = async () => {
    const v = await formDialog(
      l ? 'Renew or replace the licence' : 'Activate a licence',
      [
        {
          name: 'licence',
          label: 'Licence',
          type: 'textarea',
          required: true,
          placeholder: '-----BEGIN BAUTA LICENCE-----\n…\n-----END BAUTA LICENCE-----',
          hint: 'Paste the whole block from your licence file, including both marker lines. It is checked on this server; nothing is sent anywhere.',
        },
      ],
      'Activate',
    );
    if (!v) return;
    try {
      const out = await api.put('/admin/v1/licence', { licence: v.licence });
      toast(`Licence ${out.licence.id} activated (${out.licence.plan})`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  const remove = async () => {
    if (
      !(await confirmDialog(
        'Remove the licence from this installation? Your backend keeps running. Do this before moving the licence to new infrastructure.',
        'Remove licence',
      ))
    )
      return;
    try {
      await api.del('/admin/v1/licence');
      toast('Licence removed');
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  return h(
    'div',
    null,
    pageHeader(
      'Licence',
      manage
        ? [
            h(
              'button',
              { class: 'primary', onclick: activate },
              icon('upload'),
              l ? ' Renew or replace' : ' Activate licence',
            ),
            l ? h('button', { class: 'ghost', onclick: remove }, 'Remove') : null,
          ]
        : [],
      'Your BautaBase licence for this installation. Checked on this server: it works offline and never shares your data.',
    ),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'row-between' },
        h('h2', null, 'Status'),
        h('span', { class: ['badge', tone], role: 'status' }, label),
      ),
      ...r.warnings.map((/** @type {string} */ w) => h('p', { class: 'muted' }, w)),
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Installation id'),
        h(
          'dd',
          null,
          h('code', null, r.installation_id),
          ' ',
          h(
            'button',
            { class: 'ghost small', onclick: () => copy(r.installation_id), 'aria-label': 'Copy installation id' },
            icon('copy'),
          ),
        ),
        h('dt', null, 'Updates and security patches'),
        h('dd', null, r.updates_authorised ? 'Authorised' : 'Not authorised'),
        ...(l
          ? [
              ['Licensee', l.licensee],
              ['Plan', `${l.plan[0].toUpperCase()}${l.plan.slice(1)} (${l.edition})`],
              ['Licence id', h('code', null, l.id)],
              ['Valid', `${day(l.starts_at)} to ${day(l.expires_at)}`],
              ['Grace period', `${l.grace_days} days, until ${day(r.grace_ends_at)}`],
              ['Updates covered until', day(l.updates_until)],
              ['Activated', `${when(l.activated_at)} by ${l.activated_by}`],
            ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])
          : []),
      ),
      l
        ? null
        : h(
            'p',
            { class: 'muted' },
            'Development and evaluation need no licence. For production, send this installation id with your order: you receive a licence file to activate here, or with ',
            h('code', null, 'node dist/index.js licence activate <file>'),
            ' on the server.',
          ),
    ),
    r.sentinel ? sentinelCard(r.sentinel) : null,
    updatesCard(),
    l
      ? h(
          'div',
          { class: 'card' },
          h('h2', null, 'Entitlements'),
          h(
            'dl',
            { class: 'kv' },
            ...[
              ['Production installations', String(l.entitlements.production_installations)],
              ['Projects', limit(l.entitlements.projects)],
              ['Studio team members', limit(l.entitlements.studio_members)],
              ['Features', l.entitlements.features.length ? l.entitlements.features.join(', ') : 'Standard'],
              [
                'Installations on this licence',
                h(
                  'span',
                  null,
                  ...l.installations.map((/** @type {string} */ i) => h('div', null, h('code', null, i))),
                ),
              ],
            ].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
          ),
        )
      : null,
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'History'),
      events.length === 0
        ? empty('No licence activity yet.')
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
                  h('th', null, 'When'),
                  h('th', null, 'What'),
                  h('th', null, 'Licence'),
                  h('th', null, 'By'),
                ),
              ),
              h(
                'tbody',
                null,
                events.map((/** @type {any} */ e) =>
                  h(
                    'tr',
                    null,
                    h('td', null, when(e.at)),
                    h('td', null, ACTION[/** @type {keyof typeof ACTION} */ (e.action)] ?? e.action),
                    h('td', null, e.licence_id ? h('code', null, e.licence_id) : '—'),
                    h('td', null, e.actor),
                  ),
                ),
              ),
            ),
          ),
    ),
    documentsCard(support, docs.items),
  );
}

/**
 * Sentinel and the licence: whether it runs, why, and until when. BautaBase's built-in protections
 * never depend on this.
 * @param {any} s
 */
function sentinelCard(s) {
  const [label, tone] = SENTINEL[/** @type {keyof typeof SENTINEL} */ (s.reason)] ?? [
    s.active ? 'Running' : 'Off',
    'warn',
  ];
  return h(
    'div',
    { class: 'card' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Sentinel'),
      h('span', { class: ['badge', tone], role: 'status' }, label),
    ),
    h('p', null, s.message),
    h(
      'dl',
      { class: 'kv' },
      h('dt', null, 'Protection'),
      h(
        'dd',
        null,
        s.active ? 'Signature rules, behavioural detection, IP blocks, upload inspection, posture audit' : 'Off',
      ),
      h('dt', null, 'Advanced Sentinel'),
      h('dd', null, s.advanced ? 'Included (rule feed, custom rules)' : 'Not included'),
      ...(s.stops_at && s.reason !== 'licensed' && s.reason !== 'cloud'
        ? [h('dt', null, 'Stops on'), h('dd', null, day(s.stops_at))]
        : []),
    ),
    h(
      'p',
      { class: 'fine' },
      'Built in and always on, with or without a licence: rate limits, sign-in lockout, limits per key and user, row level security, API key checks, upload limits and the audit log.',
    ),
  );
}

/**
 * Updates (BEFORE-STRIPE L6, L10): the latest signed release, read only when asked. Its signature
 * is verified on this server against the release keys built into BautaBase; the request sends nothing
 * about this installation.
 */
function updatesCard() {
  const box = h(
    'div',
    { 'data-part': 'updates' },
    h(
      'p',
      { class: 'muted' },
      'Check whether a newer signed release is available and whether your licence authorises it. Install it with ',
      h('code', null, 'bauta upgrade --to <version>'),
      ', which verifies the same signature and the licence again before changing anything.',
    ),
  );
  const check = async () => {
    try {
      const u = await api.get('/admin/v1/licence/updates?refresh=1');
      const rows = [
        ['Running', h('code', null, u.current)],
        ...(u.latest
          ? [
              ['Latest release', `${u.latest.version} (${day(u.latest.released_at)})`],
              [
                'Update available',
                u.update_available === null ? 'Unknown (development build)' : u.update_available ? 'Yes' : 'No',
              ],
              ['Authorised by your licence', u.updates_authorised ? 'Yes' : 'No'],
              ['Signature', `Verified: key ${u.latest.kid}`],
              ['Key fingerprint', h('code', null, u.latest.fingerprint)],
              ['Image', h('code', null, u.latest.reference)],
            ]
          : [['Signature', u.signature.error ? `Not verified: ${u.signature.error}` : 'Not checked']]),
      ];
      box.replaceChildren(
        h(
          'p',
          { role: 'status' },
          h(
            'span',
            { class: ['badge', u.latest && u.update_available && u.updates_authorised ? 'good' : 'warn'] },
            u.latest
              ? u.update_available
                ? u.updates_authorised
                  ? 'Update available'
                  : 'Update not authorised'
                : 'Up to date'
              : 'Not checked',
          ),
          ' ',
          u.summary,
        ),
        h('dl', { class: 'kv' }, ...rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
      );
    } catch (e) {
      reportError(e);
    }
  };
  return h(
    'div',
    { class: 'card', 'data-card': 'updates' },
    h(
      'div',
      { class: 'row-between' },
      h('h2', null, 'Updates'),
      h('button', { class: 'ghost', onclick: check }, icon('refresh'), ' Check for updates'),
    ),
    box,
  );
}

/**
 * Open one of the bundled documents (#/licence?doc=<id>): the text comes from this installation.
 * @param {{ id: string; title: string }} d
 */
async function showDocument(d) {
  try {
    const text = await api.request('GET', `/admin/v1/documents/${encodeURIComponent(d.id)}`, { as: 'text' });
    await dialog(d.title, (close) =>
      h(
        'div',
        { class: 'form', 'data-document': d.id },
        h('pre', { class: 'code document-text' }, text),
        h('footer', null, h('button', { type: 'button', onclick: () => close(undefined) }, 'Close')),
      ),
    );
  } catch (e) {
    reportError(e);
  }
}

/**
 * The documents that come with BautaBase, and where this project's team gets help. The licence and
 * policy files are served by this installation (no GitHub needed, so offline installations can
 * open them); the support contact is the operator's own (Settings → General).
 * @param {string | null} support @param {{ id: string; file: string; title: string; what: string; available: boolean }[]} docs
 */
function documentsCard(support, docs) {
  const own = docs.filter((d) => !d.id.startsWith('client-'));
  const clients = docs.filter((d) => d.id.startsWith('client-') && d.available);
  const link = (/** @type {(typeof docs)[number]} */ d) =>
    d.available
      ? h('a', { href: `#/licence?doc=${d.id}`, 'data-doc': d.id }, d.title)
      : h('span', null, d.title, h('span', { class: 'badge warn' }, `${d.file} is not in this installation`));
  // A link from elsewhere (#/licence?doc=licence) opens the document.
  const wanted = docs.find((d) => d.id === new URLSearchParams(location.hash.split('?')[1] ?? '').get('doc'));
  if (wanted?.available) {
    window.history.replaceState(window.history.state, '', `${location.pathname}${location.search}#/licence`);
    setTimeout(() => void showDocument(wanted), 0);
  }
  return h(
    'div',
    { class: 'card', 'data-card': 'documents' },
    h('h2', null, 'Documents and support'),
    h(
      'ul',
      null,
      own.map((d) => h('li', null, link(d), h('span', { class: 'muted' }, ` — ${d.what}`))),
      h(
        'li',
        null,
        'Client library licences: ',
        clients.length ? clients.map((d, i) => [i ? ', ' : '', link(d)]) : 'none in this installation',
        h(
          'span',
          { class: 'muted' },
          ' — the C#, Dart, Kotlin and Swift clients carry their own LICENSE file; the others fall under the repository’s LICENSE',
        ),
      ),
    ),
    h('h3', null, 'Support'),
    support
      ? h(
          'p',
          null,
          'For this project: ',
          h(
            'a',
            { href: support, target: '_blank', rel: 'noopener noreferrer', 'data-part': 'support' },
            support.replace(/^mailto:/, ''),
          ),
        )
      : h(
          'p',
          { class: 'muted' },
          'No support contact is set for this project. Set one in ',
          h('a', { href: '#/settings/~general' }, 'Settings → General → Support contact'),
          '.',
        ),
    h(
      'p',
      { class: 'muted' },
      'Security problems in BautaBase itself: report them privately as SECURITY.md describes, never in a public issue.',
    ),
  );
}
