// @ts-check
import { api } from '../api.js';
import { bytes, confirmDialog, copyText, empty, h, icon, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * Compliance evidence packs (docs/compliance.md): choose a period, generate a signed pack of facts
 * collected from this installation, download it, and see the packs made before. Owners and admins
 * only. Verifying a pack needs nothing from this server: `bauta evidence verify <file>`.
 */

/** @param {string} fp */
const groups = (fp) => (fp.slice(0, 32).match(/.{4}/g) ?? []).join(' ');
/** @param {Date} d */
const day = (d) => d.toISOString().slice(0, 10);
/** @param {string} iso */
const dateOf = (iso) =>
  new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

const GATE_TONE = { pass: 'good', warn: 'warn', unknown: 'warn', fail: 'bad' };

/** @param {any} p */
async function download(p) {
  try {
    const blob = await api.request('GET', `/admin/v1/compliance/evidence/${encodeURIComponent(p.id)}/download`, {
      as: 'blob',
    });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: `bauta-evidence-${p.id}.tar.gz` });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (e) {
    reportError(e);
  }
}

export async function compliancePage() {
  const r = await api.get('/admin/v1/compliance/evidence');
  const key = r.signing_key;
  const now = new Date();
  const from = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'date',
      name: 'from',
      'aria-label': 'From',
      value: day(new Date(now.getTime() - 90 * 86_400_000)),
    })
  );
  const to = /** @type {HTMLInputElement} */ (
    h('input', { type: 'date', name: 'to', 'aria-label': 'To', value: day(now) })
  );
  const go = /** @type {HTMLButtonElement} */ (
    h('button', { type: 'submit', class: 'primary' }, icon('archive'), ' Generate pack')
  );

  const generate = async (/** @type {Event} */ e) => {
    e.preventDefault();
    if (!from.value || !to.value) return toast('Choose both dates', 'error');
    // The end date is included: the period runs to the start of the next day (UTC).
    const end = new Date(`${to.value}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    go.disabled = true;
    try {
      const p = await api.post('/admin/v1/compliance/evidence', {
        from: `${from.value}T00:00:00Z`,
        to: end.toISOString(),
      });
      toast(`Evidence pack ${p.id} generated`);
      await download(p);
      refresh();
    } catch (err) {
      reportError(err);
    } finally {
      go.disabled = false;
    }
  };

  const rotate = async () => {
    if (
      !(await confirmDialog(
        'Replace the key that signs evidence packs? Packs made before keep verifying with the key that signed them; tell your auditor the new fingerprint.',
        'Replace key',
      ))
    )
      return;
    try {
      const k = await api.post('/admin/v1/compliance/evidence/rotate-key');
      toast(`New signing key ${k.key_id}`);
      refresh();
    } catch (err) {
      reportError(err);
    }
  };

  return h(
    'div',
    null,
    pageHeader(
      'Compliance',
      [],
      'Evidence packs: facts collected from this installation for a period, signed so an auditor can check them offline. Evidence relevant to SOC 2, ISO/IEC 27001 and GDPR Article 32 controls, not a statement of compliance.',
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Generate an evidence pack'),
      h(
        'p',
        { class: 'muted' },
        'The pack holds the security gates, the posture audit, the audit log chain, members, tokens and keys (metadata only), authentication settings, row level security, encryption and backup status, Sentinel, change history and a software bill of materials. It never holds secrets, names, e-mail addresses or rows.',
      ),
      h(
        'form',
        { class: 'toolbar filters', 'aria-label': 'Evidence pack period', onsubmit: generate },
        h('label', null, 'From ', from),
        h('label', null, 'To ', to),
        go,
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'row-between' },
        h('h2', null, 'Signing key'),
        h('button', { class: 'ghost', onclick: rotate }, 'Replace key'),
      ),
      h(
        'dl',
        { class: 'kv' },
        h('dt', null, 'Key id'),
        h('dd', null, h('code', null, key.key_id)),
        h('dt', null, 'Fingerprint'),
        h(
          'dd',
          null,
          h('code', null, groups(key.fingerprint)),
          ' ',
          h(
            'button',
            {
              class: 'ghost small',
              onclick: () => copyText(key.fingerprint, 'Fingerprint copied'),
              'aria-label': 'Copy the full fingerprint',
            },
            icon('copy'),
          ),
        ),
        h('dt', null, 'Created'),
        h('dd', null, when(key.created_at)),
      ),
      h(
        'p',
        { class: 'muted' },
        'Give this fingerprint to your auditor separately from the pack. They check a pack with ',
        h('code', null, `bauta evidence verify <file> --fingerprint ${key.fingerprint.slice(0, 32)}`),
        ', or with openssl and sha256sum as VERIFY.txt in the pack explains.',
      ),
    ),
    h(
      'div',
      { class: 'card' },
      h('h2', null, 'Packs generated'),
      r.packs.length === 0
        ? empty('No evidence pack yet.')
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
                  h('th', null, 'Generated'),
                  h('th', null, 'Period'),
                  h('th', null, 'By'),
                  h('th', null, 'Gates'),
                  h('th', null, 'Audit chain'),
                  h('th', null, 'Size'),
                  h('th', null, 'Key'),
                  h('th', null, ''),
                ),
              ),
              h(
                'tbody',
                null,
                r.packs.map((/** @type {any} */ p) => {
                  const g = p.summary?.gates;
                  return h(
                    'tr',
                    null,
                    h('td', null, when(p.created_at)),
                    h(
                      'td',
                      null,
                      `${dateOf(p.period_from)} – ${dateOf(new Date(new Date(p.period_to).getTime() - 1).toISOString())}`,
                    ),
                    h('td', null, p.created_by),
                    h(
                      'td',
                      null,
                      g
                        ? h(
                            'span',
                            { class: ['badge', GATE_TONE[/** @type {keyof typeof GATE_TONE} */ (g.result)] ?? 'warn'] },
                            `${g.result} (${g.pass} pass, ${g.fail} fail)`,
                          )
                        : '—',
                    ),
                    h(
                      'td',
                      null,
                      p.summary?.audit_chain_ok === true
                        ? h('span', { class: ['badge', 'good'] }, 'intact')
                        : p.summary?.audit_chain_ok === false
                          ? h('span', { class: ['badge', 'bad'] }, 'broken')
                          : '—',
                    ),
                    h('td', null, bytes(p.size_bytes)),
                    h('td', null, h('code', { title: p.key_fingerprint }, p.key_fingerprint.slice(0, 8))),
                    h(
                      'td',
                      null,
                      p.available
                        ? h(
                            'button',
                            { class: 'ghost small', onclick: () => download(p), 'aria-label': `Download pack ${p.id}` },
                            icon('download'),
                          )
                        : h('span', { class: 'muted' }, 'archive removed'),
                    ),
                  );
                }),
              ),
            ),
          ),
    ),
  );
}
