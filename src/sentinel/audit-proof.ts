import { createHash, createHmac, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { publicKeyFromRaw, rawFromPublicKey } from '../licensing/format.js';
import { entryHash, type ChainEntry } from './audit-chain.js';

/**
 * Exports and archives of the audit log that can be checked offline (BEFORE-STRIPE P5,
 * docs/security.md#verifying-an-export). A file holds entries with every field the hash covers,
 * written exactly as hashed, and ends with a proof: how many entries, the first entry's prev_hash
 * and the last entry's hash, a digest over every entry's hash in id order, the chain head when the
 * file was made, and an Ed25519 signature by the installation's audit signing key.
 *
 *   NDJSON: one entry per line, then {"bauta_audit_proof": {...}, "signature": "..."}
 *   CSV:    a header, one entry per row, then a row whose first cell is #bauta-audit-proof
 *
 * `bauta audit verify --export <file>` recomputes every entry's hash, the links between entries
 * when the range is contiguous, the digest and the signature, without the server.
 */

export const PROOF_KEY = 'bauta_audit_proof';
export const CSV_PROOF = '#bauta-audit-proof';
const DOMAIN = 'bauta-audit-proof-v1\n';
const COLS = ['id', 'at', 'actor', 'action', 'target', 'ip', 'request_id', 'detail', 'prev_hash', 'hash'] as const;

export interface AuditProof {
  v: 1;
  kind: 'export' | 'archive';
  created_at: string;
  /** The search that selected the entries (exports); absent for archives. */
  filters?: Record<string, string>;
  /** Which stream an archive holds. */
  stream?: string;
  entries: number;
  first: { id: string; prev_hash: string } | null;
  last: { id: string; hash: string } | null;
  /** Every entry follows the one before it: nothing in the range is left out. */
  contiguous: boolean;
  /** sha256 over each entry's hash, in id order, one per line. */
  digest: string;
  /** The chain head when the file was made. */
  head: { last_id: string; hash: string } | null;
  key_id: string;
  public_key: string;
}

/** The installation's audit signing key: Ed25519, derived from the server secret, never stored. */
export class AuditSigner {
  readonly keyId: string;
  readonly publicKey: string;
  private key: KeyObject;

  constructor(secret: string) {
    const seed = createHmac('sha256', secret).update('bauta-audit-signing-key-v1').digest();
    // PKCS#8 wrapping of a raw Ed25519 seed (RFC 8410).
    const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
    this.key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    this.publicKey = rawFromPublicKey(createPublicKey(this.key));
    this.keyId = keyIdOf(this.publicKey);
  }

  /** Make the proof for entries (any order) and sign it. */
  prove(
    rows: ChainEntry[],
    meta: Pick<AuditProof, 'kind' | 'filters' | 'stream' | 'head'>,
  ): { proof: AuditProof; signature: string } {
    const asc = [...rows].sort((a, b) => cmpId(a.id, b.id));
    const proof: AuditProof = {
      v: 1,
      kind: meta.kind,
      created_at: new Date().toISOString(),
      ...(meta.filters ? { filters: meta.filters } : {}),
      ...(meta.stream ? { stream: meta.stream } : {}),
      entries: asc.length,
      first: asc.length ? { id: asc[0].id, prev_hash: asc[0].prev_hash ?? '' } : null,
      last: asc.length ? { id: asc[asc.length - 1].id, hash: asc[asc.length - 1].hash ?? '' } : null,
      contiguous: asc.every((e, i) => i === 0 || e.prev_hash === asc[i - 1].hash),
      digest: digestOf(asc),
      head: meta.head,
      key_id: this.keyId,
      public_key: this.publicKey,
    };
    return {
      proof,
      signature: sign(null, Buffer.from(DOMAIN + JSON.stringify(proof)), this.key).toString('base64url'),
    };
  }

  /** Sign an audit anchor (src/sentinel/audit-anchor.ts), under its own domain string. */
  signAnchor(doc: object): string {
    return sign(null, Buffer.from(ANCHOR_DOMAIN + JSON.stringify(doc)), this.key).toString('base64url');
  }
}

const ANCHOR_DOMAIN = 'bauta-audit-anchor-v1\n';

/** Check an anchor's signature against a raw Ed25519 public key (base64url, as `publicKey`). */
export function verifyAnchorSignature(doc: object, signature: string, publicKey: string): boolean {
  try {
    return verify(
      null,
      Buffer.from(ANCHOR_DOMAIN + JSON.stringify(doc)),
      publicKeyFromRaw(publicKey),
      Buffer.from(signature, 'base64url'),
    );
  } catch {
    return false;
  }
}

export const keyIdOf = (publicKey: string) =>
  `audit-${createHash('sha256').update(publicKey).digest('hex').slice(0, 16)}`;

const cmpId = (a: string, b: string) => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

const digestOf = (asc: ChainEntry[]) =>
  createHash('sha256')
    .update(asc.map((e) => `${e.hash}\n`).join(''))
    .digest('hex');

// ---------------------------------------------------------------------------- writing

/** One entry as an NDJSON line: detail parsed for reading, detail_text exactly as hashed. */
export function ndjsonLine(e: ChainEntry): string {
  return JSON.stringify({
    id: e.id,
    at: e.at,
    actor: e.actor,
    action: e.action,
    target: e.target,
    ip: e.ip,
    request_id: e.request_id,
    detail: e.detail === null ? null : JSON.parse(e.detail),
    detail_text: e.detail,
    prev_hash: e.prev_hash,
    hash: e.hash,
  });
}

export function proofLine(p: { proof: AuditProof; signature: string }): string {
  return JSON.stringify({ [PROOF_KEY]: p.proof, signature: p.signature });
}

export function toNdjson(rows: ChainEntry[], p?: { proof: AuditProof; signature: string }): string {
  return [...rows.map(ndjsonLine), ...(p ? [proofLine(p)] : [])].map((l) => `${l}\n`).join('');
}

/**
 * A CSV cell. Null is an empty cell and an empty string is "", so the two hash differently. A value
 * starting with = + - @ tab, CR or ' gets a leading ', so spreadsheets don't run it as a formula;
 * the verifier removes exactly one.
 */
function cell(v: string | null): string {
  if (v === null) return '';
  let t = v;
  if (/^[=+\-@\t\r']/.test(t)) t = `'${t}`;
  return t === '' || /[",\n\r]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t;
}

export function toCsv(rows: ChainEntry[], p?: { proof: AuditProof; signature: string }): string {
  const lines = [COLS.join(','), ...rows.map((r) => COLS.map((c) => cell(r[c])).join(','))];
  if (p) lines.push(`${CSV_PROOF},${cell(proofLine(p))}`);
  return lines.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------- reading

/** RFC 4180 rows; each cell remembers whether it was quoted (an empty quoted cell is "", not null). */
function parseCsv(text: string): { v: string; q: boolean }[][] {
  const rows: { v: string; q: boolean }[][] = [];
  let row: { v: string; q: boolean }[] = [];
  let i = 0;
  while (i < text.length) {
    let v = '';
    let q = false;
    if (text[i] === '"') {
      q = true;
      i++;
      for (;;) {
        if (i >= text.length) throw new Error('A quoted CSV cell is not closed');
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            v += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        v += text[i++];
      }
    } else {
      while (i < text.length && text[i] !== ',' && text[i] !== '\r' && text[i] !== '\n') v += text[i++];
    }
    row.push({ v, q });
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '\r') i++;
    if (text[i] === '\n') i++;
    rows.push(row);
    row = [];
  }
  return rows;
}

export interface ExportCheck {
  ok: boolean;
  format: 'ndjson' | 'csv';
  kind: AuditProof['kind'] | null;
  entries: number;
  first: AuditProof['first'];
  last: AuditProof['last'];
  contiguous: boolean;
  head: AuditProof['head'];
  filters?: Record<string, string>;
  stream?: string;
  signature: { ok: boolean; key_id: string | null; pinned: boolean; reason?: string };
  anchor?: { id: string; hash: string; ok: boolean; reason?: string };
  /** What does not fit, entry by entry. */
  problems: { id: string | null; reason: string }[];
}

/**
 * Check an export or archive file offline. With `publicKey` (the installation's audit signing key,
 * kept from GET /sentinel/v1/audit-log/signing-key), the signature must be by that key; without
 * it, the key named in the file is used and the result says the key was not pinned.
 */
export function verifyExport(
  content: Buffer | string,
  opts: { publicKey?: string; anchor?: { id: string; hash: string } } = {},
): ExportCheck {
  let buf = typeof content === 'string' ? Buffer.from(content) : content;
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const problems: ExportCheck['problems'] = [];
  const entries: ChainEntry[] = [];
  let proofRaw: unknown;
  let signature: string | undefined;
  const format: ExportCheck['format'] = text.trimStart().startsWith('{') ? 'ndjson' : 'csv';

  if (format === 'ndjson') {
    const lines = text.split('\n').filter((l) => l.trim());
    lines.forEach((line, n) => {
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(line);
      } catch {
        problems.push({ id: null, reason: `Line ${n + 1} is not JSON` });
        return;
      }
      if (PROOF_KEY in o) {
        if (proofRaw !== undefined) problems.push({ id: null, reason: 'The file has more than one proof' });
        proofRaw = o[PROOF_KEY];
        signature = typeof o.signature === 'string' ? o.signature : undefined;
        if (n !== lines.length - 1) problems.push({ id: null, reason: 'Lines follow the proof' });
        return;
      }
      const str = (k: string) => (o[k] === null || o[k] === undefined ? null : String(o[k]));
      const e: ChainEntry = {
        id: String(o.id),
        at: String(o.at),
        actor: str('actor'),
        action: str('action'),
        target: str('target'),
        ip: str('ip'),
        request_id: str('request_id'),
        detail: str('detail_text'),
        prev_hash: str('prev_hash'),
        hash: str('hash'),
      };
      // The readable detail must say the same as the hashed text.
      let same = false;
      try {
        same = isDeepStrictEqual(e.detail === null ? null : JSON.parse(e.detail), o.detail ?? null);
      } catch {
        same = false;
      }
      if (!same) problems.push({ id: e.id, reason: 'detail does not match detail_text: the entry was edited' });
      entries.push(e);
    });
  } else {
    let rows: { v: string; q: boolean }[][];
    try {
      rows = parseCsv(text);
    } catch (e) {
      rows = [];
      problems.push({ id: null, reason: (e as Error).message });
    }
    const header = rows.shift()?.map((c) => c.v);
    if (!header || COLS.some((c, i) => header[i] !== c))
      problems.push({ id: null, reason: `The CSV header is not ${COLS.join(',')}` });
    rows.forEach((r, n) => {
      if (r[0]?.v === CSV_PROOF) {
        try {
          const o = JSON.parse(unprefix(r[1]?.v ?? ''));
          proofRaw = o[PROOF_KEY];
          signature = o.signature;
        } catch {
          problems.push({ id: null, reason: 'The proof row is damaged' });
        }
        if (n !== rows.length - 1) problems.push({ id: null, reason: 'Rows follow the proof' });
        return;
      }
      if (r.length !== COLS.length) {
        problems.push({ id: r[0]?.v ?? null, reason: `Row ${n + 2} has ${r.length} cells instead of ${COLS.length}` });
        return;
      }
      const v = (i: number) => (r[i].v === '' && !r[i].q ? null : unprefix(r[i].v));
      entries.push({
        id: v(0) ?? '',
        at: v(1) ?? '',
        actor: v(2),
        action: v(3),
        target: v(4),
        ip: v(5),
        request_id: v(6),
        detail: v(7),
        prev_hash: v(8),
        hash: v(9),
      });
    });
  }

  // Every entry's own hash.
  const asc = entries.filter((e) => /^\d{1,19}$/.test(e.id));
  if (asc.length !== entries.length) problems.push({ id: null, reason: 'An entry has no valid id' });
  asc.sort((a, b) => cmpId(a.id, b.id));
  for (let i = 0; i < asc.length; i++) {
    const e = asc[i];
    if (i && e.id === asc[i - 1].id) problems.push({ id: e.id, reason: 'The entry appears twice' });
    if (!e.prev_hash || e.hash !== entryHash(e.prev_hash, e))
      problems.push({ id: e.id, reason: 'The entry was changed: its hash does not match its fields' });
  }
  const contiguous = asc.every((e, i) => i === 0 || e.prev_hash === asc[i - 1].hash);

  const proof = proofRaw as AuditProof | undefined;
  let sig: ExportCheck['signature'] = { ok: false, key_id: null, pinned: false, reason: 'The file has no proof' };
  if (!proof || typeof proof !== 'object') {
    problems.push({ id: null, reason: 'The file has no proof: it was cut short or the proof was removed' });
  } else {
    // The proof must describe exactly these entries.
    if (proof.entries !== asc.length)
      problems.push({ id: null, reason: `The proof is for ${proof.entries} entries, the file holds ${asc.length}` });
    if (proof.digest !== digestOf(asc))
      problems.push({ id: null, reason: 'The entries are not the ones the proof covers (added, removed or replaced)' });
    const first = asc[0];
    const last = asc[asc.length - 1];
    if (
      (proof.first?.id ?? null) !== (first?.id ?? null) ||
      (proof.first?.prev_hash ?? null) !== (first?.prev_hash ?? null) ||
      (proof.last?.id ?? null) !== (last?.id ?? null) ||
      (proof.last?.hash ?? null) !== (last?.hash ?? null)
    )
      problems.push({ id: null, reason: 'The first or last entry is not the one the proof names' });
    if (proof.contiguous && !contiguous) {
      const gap = asc.find((e, i) => i > 0 && e.prev_hash !== asc[i - 1].hash);
      problems.push({ id: gap?.id ?? null, reason: 'The range is contiguous in the proof, but an entry is missing' });
    }
    // The signature, by the pinned key if one was given.
    try {
      const key = opts.publicKey ?? proof.public_key;
      if (opts.publicKey && opts.publicKey !== proof.public_key)
        sig = { ok: false, key_id: proof.key_id, pinned: true, reason: 'Signed by a different key than the one given' };
      else if (!signature) sig = { ok: false, key_id: proof.key_id, pinned: !!opts.publicKey, reason: 'No signature' };
      else {
        const good = verify(
          null,
          Buffer.from(DOMAIN + JSON.stringify(proof)),
          publicKeyFromRaw(key),
          Buffer.from(signature, 'base64url'),
        );
        sig = good
          ? { ok: true, key_id: keyIdOf(key), pinned: !!opts.publicKey }
          : { ok: false, key_id: proof.key_id, pinned: !!opts.publicKey, reason: 'The signature does not match' };
      }
    } catch (e) {
      sig = { ok: false, key_id: proof.key_id ?? null, pinned: !!opts.publicKey, reason: (e as Error).message };
    }
    if (!sig.ok) problems.push({ id: null, reason: `Signature: ${sig.reason}` });
  }

  let anchor: ExportCheck['anchor'];
  if (opts.anchor) {
    const hit = asc.find((e) => e.id === opts.anchor!.id);
    anchor = !hit
      ? { ...opts.anchor, ok: false, reason: 'No entry in the file has this id' }
      : hit.hash === opts.anchor.hash
        ? { ...opts.anchor, ok: true }
        : { ...opts.anchor, ok: false, reason: `The entry's hash is ${hit.hash}` };
    if (!anchor.ok) problems.push({ id: opts.anchor.id, reason: `Anchor: ${anchor.reason}` });
  }

  return {
    ok: problems.length === 0,
    format,
    kind: proof?.kind ?? null,
    entries: asc.length,
    first: asc.length ? { id: asc[0].id, prev_hash: asc[0].prev_hash ?? '' } : null,
    last: asc.length ? { id: asc[asc.length - 1].id, hash: asc[asc.length - 1].hash ?? '' } : null,
    contiguous,
    head: proof?.head ?? null,
    ...(proof?.filters ? { filters: proof.filters } : {}),
    ...(proof?.stream ? { stream: proof.stream } : {}),
    signature: sig,
    ...(anchor ? { anchor } : {}),
    problems,
  };
}

const unprefix = (v: string) => (v.startsWith("'") ? v.slice(1) : v);
