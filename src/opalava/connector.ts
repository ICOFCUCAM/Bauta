import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Ctx } from '../context.js';
import type { Coordinator } from '../coordination.js';
import { SecretBox } from '../auth/mfa.js';
import { revokeImpersonation } from '../auth/admin-security.js';
import { ApiError } from '../rest/query.js';
import { chainHead } from '../sentinel/audit-chain.js';
import { QUARANTINE_BUCKET, type Quarantine } from '../storage/quarantine.js';
import type { StorageEngine } from '../storage/engine.js';
import { validateWebhookUrl } from '../webhooks/index.js';
import { VERSION } from '../version.js';
import type { Enforcer, RestrictionRow } from './enforce.js';
import {
  feedbackEvent,
  fromAudit,
  fromAuthAudit,
  fromSentinel,
  postureEvent,
  userRefOf,
  type AuditRow,
  type ProtocolEvent,
  type SentinelRow,
} from './events.js';
import {
  ACTIONS,
  canonical,
  checkDecision,
  isTimestamp,
  displayFingerprint,
  fingerprint,
  generateKeyPair,
  KEY_ID,
  overlaps,
  parseNet,
  parsePublicKey,
  PRIVATE_RANGES,
  privateKeyFromDer,
  PROTOCOL,
  signPayload,
  TEST_KEY_FINGERPRINTS,
  UUID,
  verifySignature,
  type Action,
  type CheckResult,
  type DecisionPayload,
  type Net,
  type SignedMessage,
} from './protocol.js';

/**
 * The OPALAVA connector, BautaBase's side of protocol bauta-opalava/1 (docs/security.md#opalava-connector).
 *
 * BautaBase makes every connection: it enrolls, sends events and fetches decisions; OPALAVA never
 * calls BautaBase. Off until an owner connects. Collecting, sending, fetching and expiring run on the
 * leader only, from a timer, never in a request. Every decision is checked (protocol §6.2), stored
 * with its outcome, and applied only for action classes the owner switched to automatic, or by an
 * admin from the Security decisions inbox; never before the owner has confirmed OPALAVA's key
 * fingerprints. Every restriction expires on its own.
 */

const BASE = '/integration/v1/backend-sources';
const MAX_BATCH_EVENTS = 500;
/** Below the protocol's 1 MiB, leaving room for the envelope. */
const MAX_BATCH_BYTES = 1_000_000;
const HEARTBEAT_MS = 4 * 60_000;
const TICK_MS = 1_000;
const SOURCE_BATCH = 2_000;
const FETCH_TIMEOUT_MS = 15_000;

/** Decisions that never reached BautaBase's checks for the content: their ids are not trusted. */
const UNAUTHENTIC: CheckResult[] = ['protocol_mismatch', 'unknown_key', 'bad_signature', 'wrong_installation'];

/**
 * Where a checked decision goes. A valid one is never applied, or offered, before its notBefore
 * (§6.2): inside the 5-minute grace it waits, like a not_yet_valid one, and is checked again.
 */
function statusFor(result: CheckResult, notBefore: unknown, now: number): 'held' | 'waiting' | 'inbox' | 'rejected' {
  if (result === 'held') return 'held';
  if (result === 'not_yet_valid') return 'waiting';
  if (result !== 'valid') return 'rejected';
  return typeof notBefore === 'string' && Date.parse(notBefore) > now ? 'waiting' : 'inbox';
}
/** Actions that put a restriction in force until it expires. */
const EXPIRING: Action[] = ['block_ip', 'rate_limit', 'require_mfa', 'suspend_export'];
/** The classes an owner can switch to automatic (recommendations are only ever shown). */
export const AUTO_CLASSES: Action[] = ACTIONS.filter((a) => a !== 'recommend');

interface ConnRow {
  url: string;
  name: string;
  installation_id: string;
  tenant_id: string | null;
  status: 'active' | 'revoked';
  key_id: string;
  public_key: string;
  private_key_sealed: string;
  credential_sealed: string;
  pseudonym_key_sealed: string;
  auto_apply: string[];
  next_sequence: string;
  dropped: string;
  pending_batch: SignedMessage<EventsPayload> | null;
  pending_ids: string[] | null;
  poll_after: string;
  last_sequence: string;
  cursors: Cursors;
  failures: number;
  retry_after: Date | null;
  last_batch_at: Date | null;
  last_batch_sequence: string | null;
  last_batch_error: string | null;
  last_poll_at: Date | null;
  last_poll_error: string | null;
  last_posture_at: Date | null;
  connected_by: string | null;
  connected_at: Date;
  revoked_at: Date | null;
}

interface Cursors {
  sentinel?: string;
  audit?: string;
  authAt?: string;
}

interface EventsPayload {
  protocol: string;
  kind: 'events';
  installationId: string;
  keyId: string;
  sequence: number;
  sentAt: string;
  events: ProtocolEvent[];
  dropped: number;
  auditHead: { id: number; hash: string } | null;
}

interface KeyRow {
  key_id: string;
  public_key: string;
  fingerprint: string;
  source: 'enrollment' | 'announced';
  decision_id: string | null;
  expires_at: Date | null;
  added_at: Date;
  confirmed_at: Date | null;
  confirmed_by: string | null;
}

export interface DecisionRow {
  id: string;
  decision_id: string | null;
  sequence: string | null;
  key_id: string | null;
  action: string | null;
  scope: Record<string, unknown> | null;
  reason: string | null;
  case_ref: string | null;
  issued_at: Date | null;
  not_before: Date | null;
  expires_at: Date | null;
  message: SignedMessage<DecisionPayload>;
  received_at: Date;
  check_result: string;
  status: 'held' | 'waiting' | 'inbox' | 'applied' | 'dismissed' | 'rejected' | 'expired' | 'lifted';
  detail: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  lifted_at: Date | null;
}

/** A decision BautaBase refuses for its own reasons (reported as local_policy). */
class LocalPolicy extends Error {}

const nowIso = () => new Date().toISOString();
const keyIdFor = () => `bauta-${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString('hex')}`;

export class OpalavaConnector {
  private box: SecretBox;
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastSend = 0;
  private lastPoll = 0;
  private batchLimit = MAX_BATCH_EVENTS;
  /** Set by the server: may this server run the connector's jobs? */
  runsHere: () => boolean = () => true;
  /** Set by the server: the posture document (bauta gates). */
  posture?: () => Promise<{ result: string; summary: Record<string, number> }>;

  constructor(
    private ctx: Ctx,
    private deps: {
      enforcer: Enforcer;
      coordinator?: Coordinator;
      fetch: typeof fetch;
      storage?: StorageEngine;
      quarantine?: Quarantine;
    },
  ) {
    this.box = new SecretBox(ctx.cfg.vaultKey, 'opalava-connector');
  }

  private get db() {
    return this.ctx.db;
  }
  private get cfg() {
    return this.ctx.cfg.opalava;
  }
  private get production() {
    return this.ctx.cfg.env === 'production';
  }

  start() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    while (this.running) await new Promise((r) => setTimeout(r, 20));
  }

  /** One round of the background work, when it is due (and only on the leader). */
  async tick(force = false) {
    if (this.running || !this.runsHere()) return;
    this.running = true;
    try {
      const conn = await this.connection();
      if (!conn) return;
      // Revoked by OPALAVA (§7): nothing is sent or fetched, but restrictions already applied
      // still expire on their own schedule until BautaBase disconnects.
      if (conn.status !== 'active') return void (await this.step('expire', () => this.expire()));
      const now = Date.now();
      await this.step('collect', () => this.collect(conn));
      await this.step('expire', () => this.expire());
      if (force || now - this.lastSend >= this.cfg.sendSec * 1000) {
        this.lastSend = now;
        await this.step('send', () => this.send(force));
      }
      if (force || now - this.lastPoll >= this.cfg.pollSec * 1000) {
        this.lastPoll = now;
        await this.step('poll', () => this.poll());
      }
      if (
        this.posture &&
        this.cfg.postureHours > 0 &&
        (!conn.last_posture_at || now - conn.last_posture_at.getTime() >= this.cfg.postureHours * 3_600_000)
      )
        await this.step('posture', () => this.recordPosture());
    } catch (e) {
      this.ctx.log.warn(`opalava: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Run every job now (Studio's "Sync now", the CLI and tests). */
  async syncNow() {
    while (this.running) await new Promise((r) => setTimeout(r, 20));
    await this.tick(true);
  }

  private async step(name: string, fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      this.ctx.log.warn(`opalava ${name}: ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ state

  private async connection(): Promise<ConnRow | null> {
    return (await this.db.query<ConnRow>(`SELECT * FROM bauta.opalava_connection`)).rows[0] ?? null;
  }

  private async keys(): Promise<KeyRow[]> {
    return (await this.db.query<KeyRow>(`SELECT * FROM bauta.opalava_keys ORDER BY added_at`)).rows;
  }

  private open(sealed: string) {
    return this.box.open(sealed);
  }

  private signer(conn: ConnRow) {
    return privateKeyFromDer(this.open(conn.private_key_sealed));
  }

  private credential(conn: ConnRow) {
    return this.open(conn.credential_sealed).toString('utf8');
  }

  /** The userRef of a user, remembering the mapping back for decisions. */
  private refMaker(conn: ConnRow) {
    const key = this.open(conn.pseudonym_key_sealed);
    const seen = new Map<string, string>();
    return {
      ref: (userId: string) => {
        if (!UUID.test(userId)) return undefined;
        const r = seen.get(userId) ?? userRefOf(key, userId);
        seen.set(userId, r);
        return r;
      },
      save: async () => {
        if (!seen.size) return;
        await this.db.query(
          `INSERT INTO bauta.opalava_user_refs (user_ref, user_id)
           SELECT r, u FROM unnest($1::text[], $2::uuid[]) AS x(r, u) WHERE EXISTS (SELECT 1 FROM auth.users WHERE id = u)
           ON CONFLICT (user_ref) DO NOTHING`,
          [[...seen.values()], [...seen.keys()]],
        );
      },
    };
  }

  /** Put events in the spool, dropping (and counting) the oldest beyond the bound. */
  async spool(events: (ProtocolEvent | null)[]) {
    const list = events.filter((e): e is ProtocolEvent => !!e);
    if (!list.length) return;
    const json = list.map((e) => JSON.stringify(e));
    await this.db.query(
      `INSERT INTO bauta.opalava_spool (event, bytes) SELECT e::jsonb, octet_length(e) FROM unnest($1::text[]) AS e`,
      [json],
    );
    await this.trim();
  }

  private async trim() {
    await this.db.query(
      `WITH c AS (SELECT coalesce(pending_ids, '{}') AS keep FROM bauta.opalava_connection),
            over AS (SELECT id FROM bauta.opalava_spool ORDER BY id DESC OFFSET $1),
            gone AS (DELETE FROM bauta.opalava_spool s USING over
                      WHERE s.id = over.id AND NOT s.id = ANY ((SELECT keep FROM c)::bigint[]) RETURNING 1)
       UPDATE bauta.opalava_connection SET dropped = dropped + (SELECT count(*) FROM gone)
        WHERE (SELECT count(*) FROM gone) > 0`,
      [this.cfg.spoolMaxRows],
    );
  }

  // ------------------------------------------------------------------ outbound requests

  private async call(
    conn: Pick<ConnRow, 'url'> & Partial<ConnRow>,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    credential?: string,
  ): Promise<{ status: number; json: Record<string, unknown> | null; headers: Headers }> {
    const res = await this.deps.fetch(`${conn.url}${BASE}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(credential && { 'x-opalava-source-token': credential }),
        'user-agent': `bauta/${VERSION}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    if (text.length <= 4 * 1024 * 1024)
      try {
        const v = JSON.parse(text);
        json = v && typeof v === 'object' && !Array.isArray(v) ? v : null;
      } catch {
        json = null;
      }
    return { status: res.status, json, headers: res.headers };
  }

  // ------------------------------------------------------------------ enrollment (§4)

  async connect(input: { url: unknown; enrollmentToken: unknown; name?: unknown }, by: string, req?: FastifyRequest) {
    if (await this.connection())
      throw new ApiError(409, 'Already connected to OPALAVA: disconnect first', 'opalava_connected');
    const url = validateWebhookUrl(input.url, this.ctx.cfg.webhooks.allowPrivateNetworks, this.production).replace(
      /\/+$/,
      '',
    );
    if (new URL(url).search || new URL(url).hash) throw new ApiError(400, 'The OPALAVA URL must not have a query');
    const token = typeof input.enrollmentToken === 'string' ? input.enrollmentToken.trim() : '';
    if (!token || token.length > 500 || !/^[\x21-\x7e]+$/.test(token))
      throw new ApiError(400, 'enrollmentToken is required (from OPALAVA: a BautaBase installation source)');
    const name = String(input.name ?? (this.ctx.cfg.projectName || 'BautaBase')).slice(0, 100) || 'BautaBase';
    const kp = generateKeyPair();
    const keyId = keyIdFor();
    const priv = privateKeyFromDer(kp.privateDer);
    const msg = signPayload(priv, {
      protocol: PROTOCOL,
      kind: 'enroll',
      installationId: '',
      keyId,
      enrollmentToken: token,
      publicKey: kp.publicKey,
      name,
      bautaVersion: VERSION,
    });
    let r;
    try {
      r = await this.call({ url }, 'POST', '/enroll', msg);
    } catch (e) {
      throw new ApiError(502, `OPALAVA could not be reached: ${(e as Error).message}`, 'opalava_unreachable');
    }
    if (r.status !== 201) {
      const code = typeof r.json?.error === 'string' ? r.json.error.slice(0, 60) : `http_${r.status}`;
      throw new ApiError(
        r.status === 401 ? 400 : 502,
        `OPALAVA refused the enrollment (${code})`,
        'opalava_enroll_failed',
      );
    }
    const b = r.json ?? {};
    const mine = fingerprint(kp.publicKey);
    const fail = (why: string) => {
      throw new ApiError(502, `OPALAVA's enrollment answer is not usable: ${why}`, 'opalava_enroll_failed');
    };
    if (typeof b.installationId !== 'string' || !UUID.test(b.installationId)) fail('installationId');
    if (
      typeof b.credential !== 'string' ||
      b.credential.length < 32 ||
      b.credential.length > 1024 ||
      !/^[\x21-\x7e]+$/.test(b.credential)
    )
      fail('credential');
    const returned = String(b.bautaKeyFingerprint ?? '')
      .replace(/\s+/g, '')
      .toLowerCase();
    if (returned !== mine && returned !== mine.slice(0, 32)) fail('it shows another fingerprint for BautaBase’s key');
    const keys = Array.isArray(b.opalavaKeys) ? b.opalavaKeys.slice(0, 20) : [];
    if (!keys.length) fail('no OPALAVA keys');
    const pinned: { keyId: string; publicKey: string; fp: string }[] = [];
    for (const k of keys as { keyId?: unknown; publicKey?: unknown }[]) {
      if (typeof k?.keyId !== 'string' || !KEY_ID.test(k.keyId) || !parsePublicKey(k.publicKey))
        fail('a malformed key');
      const fp = fingerprint(k.publicKey as string);
      if (this.production && TEST_KEY_FINGERPRINTS.has(fp))
        fail('it sent a protocol test key, which a production build refuses');
      pinned.push({ keyId: k.keyId as string, publicKey: k.publicKey as string, fp });
    }
    const cursors = await this.currentCursors();
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO bauta.opalava_connection (url, name, installation_id, tenant_id, key_id, public_key,
           private_key_sealed, credential_sealed, pseudonym_key_sealed, cursors, connected_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          url,
          name,
          b.installationId,
          typeof b.tenantId === 'string' ? b.tenantId.slice(0, 200) : null,
          keyId,
          kp.publicKey,
          this.box.seal(kp.privateDer),
          this.box.seal(Buffer.from(b.credential as string)),
          this.box.seal(randomBytes(32)),
          JSON.stringify(cursors),
          by,
        ],
      );
      await c.query(`DELETE FROM bauta.opalava_keys`);
      for (const k of pinned)
        await c.query(
          `INSERT INTO bauta.opalava_keys (key_id, public_key, fingerprint, source) VALUES ($1, $2, $3, 'enrollment')`,
          [k.keyId, k.publicKey, k.fp],
        );
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await this.audit('opalava.connect', url, { installation_id: b.installationId, key_id: keyId, by }, req);
    return this.status();
  }

  /** Where each event source stands now: only what happens after connecting is sent. */
  private async currentCursors(): Promise<Cursors> {
    const [s, a] = await Promise.all([
      this.db.query(`SELECT coalesce(max(id), 0)::text AS id FROM sentinel.events`),
      this.db.query(`SELECT coalesce(max(id), 0)::text AS id FROM bauta.audit_log`),
    ]);
    return { sentinel: s.rows[0].id, audit: a.rows[0].id, authAt: nowIso() };
  }

  /**
   * The owner confirms that OPALAVA's fingerprints match what OPALAVA's own screen shows. Each
   * key needs its fingerprint typed or pasted back (the first 32 hex characters are enough).
   */
  async confirm(keys: unknown, by: string, req?: FastifyRequest) {
    const conn = await this.connection();
    if (!conn) throw new ApiError(404, 'Not connected to OPALAVA', 'opalava_not_connected');
    if (!Array.isArray(keys) || !keys.length)
      throw new ApiError(400, 'keys must list {keyId, fingerprint} for each key you checked');
    const known = new Map((await this.keys()).map((k) => [k.key_id, k]));
    const confirmed: string[] = [];
    for (const k of keys as { keyId?: unknown; fingerprint?: unknown }[]) {
      const row = typeof k?.keyId === 'string' ? known.get(k.keyId) : undefined;
      if (!row) throw new ApiError(404, `No OPALAVA key ${String(k?.keyId)}`, 'opalava_key_not_found');
      const fp = String(k.fingerprint ?? '')
        .replace(/\s+/g, '')
        .toLowerCase();
      if (fp.length < 32 || !row.fingerprint.startsWith(fp))
        throw new ApiError(
          400,
          `The fingerprint for ${row.key_id} does not match: do not confirm it`,
          'fingerprint_mismatch',
        );
      if (this.production && TEST_KEY_FINGERPRINTS.has(row.fingerprint))
        throw new ApiError(400, 'A production build refuses the protocol test keys', 'test_key_refused');
      confirmed.push(row.key_id);
    }
    await this.db.query(
      `UPDATE bauta.opalava_keys SET confirmed_at = coalesce(confirmed_at, now()), confirmed_by = coalesce(confirmed_by, $2)
        WHERE key_id = ANY ($1)`,
      [confirmed, by],
    );
    await this.audit('opalava.keys.confirm', confirmed.join(','), { by }, req);
    // Decisions kept until now are checked again, now that their key may be trusted.
    await this.recheck(['held']);
    return this.status();
  }

  async setAutoApply(classes: unknown, by: string, req?: FastifyRequest) {
    if (!Array.isArray(classes) || classes.some((c) => !AUTO_CLASSES.includes(c as Action)))
      throw new ApiError(400, `classes must list action classes from: ${AUTO_CLASSES.join(', ')}`);
    const conn = await this.connection();
    if (!conn) throw new ApiError(404, 'Not connected to OPALAVA', 'opalava_not_connected');
    const list = [...new Set(classes as string[])];
    await this.db.query(`UPDATE bauta.opalava_connection SET auto_apply = $1`, [list]);
    await this.audit('opalava.auto_apply', null, { from: conn.auto_apply, to: list, by }, req);
    return { auto_apply: list };
  }

  // ------------------------------------------------------------------ disconnecting and key rotation (§7)

  async disconnect(by: string, req?: FastifyRequest) {
    const conn = await this.connection();
    if (!conn) throw new ApiError(404, 'Not connected to OPALAVA', 'opalava_not_connected');
    let told = false;
    if (conn.status === 'active') {
      try {
        const msg = signPayload(this.signer(conn), {
          protocol: PROTOCOL,
          kind: 'disconnect',
          installationId: conn.installation_id,
          keyId: conn.key_id,
          sentAt: nowIso(),
        });
        told = (await this.call(conn, 'POST', '/disconnect', msg, this.credential(conn))).status === 200;
      } catch {
        told = false;
      }
    }
    // Every restriction that came from OPALAVA goes, whether or not it could be told.
    const lifted = await this.liftWhere(`lifted_at IS NULL`, 'disconnected', false);
    await this.db.query(
      `UPDATE bauta.opalava_decisions SET status = 'dismissed', detail = 'disconnected', decided_at = now()
        WHERE status IN ('held', 'waiting', 'inbox')`,
    );
    for (const t of [
      'bauta.opalava_keys',
      'bauta.opalava_spool',
      'bauta.opalava_batches',
      'bauta.opalava_user_refs',
      'bauta.opalava_seen',
      'bauta.opalava_connection',
    ])
      await this.db.query(`DELETE FROM ${t}`);
    await this.changed();
    await this.audit('opalava.disconnect', conn.url, { told_opalava: told, lifted, by }, req);
    return { disconnected: true, told_opalava: told, lifted };
  }

  async rotateKey(by: string, req?: FastifyRequest) {
    const conn = await this.connection();
    if (!conn) throw new ApiError(404, 'Not connected to OPALAVA', 'opalava_not_connected');
    if (conn.status !== 'active') throw new ApiError(409, 'The connection was revoked by OPALAVA', 'opalava_revoked');
    const kp = generateKeyPair();
    const newKeyId = keyIdFor();
    const msg = signPayload(this.signer(conn), {
      protocol: PROTOCOL,
      kind: 'key_rotation',
      installationId: conn.installation_id,
      keyId: conn.key_id,
      newKeyId,
      newPublicKey: kp.publicKey,
      sentAt: nowIso(),
    });
    let r;
    try {
      r = await this.call(conn, 'POST', '/keys', msg, this.credential(conn));
    } catch (e) {
      throw new ApiError(502, `OPALAVA could not be reached: ${(e as Error).message}`, 'opalava_unreachable');
    }
    if (r.status === 401) await this.revoked('source_token_invalid');
    if (r.status !== 200)
      throw new ApiError(502, `OPALAVA refused the new key (HTTP ${r.status})`, 'opalava_rotate_failed');
    const fp = fingerprint(kp.publicKey);
    const shown = String(r.json?.bautaKeyFingerprint ?? '')
      .replace(/\s+/g, '')
      .toLowerCase();
    // A batch waiting to be accepted is signed again with the new key (OPALAVA accepts only it now).
    let pending = conn.pending_batch;
    const priv = privateKeyFromDer(kp.privateDer);
    if (pending) pending = signPayload(priv, { ...pending.payload, keyId: newKeyId });
    await this.db.query(
      `UPDATE bauta.opalava_connection SET key_id = $1, public_key = $2, private_key_sealed = $3, pending_batch = $4`,
      [newKeyId, kp.publicKey, this.box.seal(kp.privateDer), pending ? JSON.stringify(pending) : null],
    );
    await this.audit('opalava.key_rotation', newKeyId, { previous: conn.key_id, by }, req);
    return {
      key_id: newKeyId,
      fingerprint: fp,
      fingerprint_display: displayFingerprint(fp),
      opalava_shows_same: shown === fp || shown === fp.slice(0, 32),
    };
  }

  private async revoked(reason: string) {
    await this.db.query(
      `UPDATE bauta.opalava_connection SET status = 'revoked', revoked_at = coalesce(revoked_at, now()), last_batch_error = $1`,
      [reason],
    );
    await this.audit('opalava.revoked', null, { reason });
  }

  // ------------------------------------------------------------------ events (§5)

  /** Read what happened since the cursors from BautaBase's own records, into the spool. */
  async collect(conn: ConnRow) {
    const cur = { ...conn.cursors };
    const refs = this.refMaker(conn);
    const events: (ProtocolEvent | null)[] = [];
    const s = await this.db.query<SentinelRow>(
      `SELECT id::text, at, ip, kind, rule_id, category, severity, method, path, detail FROM sentinel.events
        WHERE id > $1::bigint ORDER BY id LIMIT ${SOURCE_BATCH}`,
      [cur.sentinel ?? '0'],
    );
    for (const r of s.rows) events.push(fromSentinel(r, refs.ref));
    if (s.rows.length) cur.sentinel = s.rows[s.rows.length - 1].id;
    const a = await this.db.query<AuditRow>(
      `SELECT id::text, at, actor, action, ip, detail FROM bauta.audit_log WHERE id > $1::bigint ORDER BY id LIMIT ${SOURCE_BATCH}`,
      [cur.audit ?? '0'],
    );
    for (const r of a.rows) events.push(fromAudit(r));
    if (a.rows.length) cur.audit = a.rows[a.rows.length - 1].id;
    const au = await this.db.query<{ at: Date; ip: string; payload: Record<string, unknown>; at_text: string }>(
      `SELECT created_at AS at, ip_address AS ip, payload,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_text
         FROM auth.audit_log_entries WHERE created_at > $1::timestamptz ORDER BY created_at LIMIT ${SOURCE_BATCH}`,
      [cur.authAt ?? nowIso()],
    );
    for (const r of au.rows) events.push(fromAuthAudit(r, refs.ref));
    if (au.rows.length) cur.authAt = au.rows[au.rows.length - 1].at_text;
    await refs.save();
    await this.spool(events);
    if (JSON.stringify(cur) !== JSON.stringify(conn.cursors))
      await this.db.query(`UPDATE bauta.opalava_connection SET cursors = $1`, [JSON.stringify(cur)]);
  }

  private async recordPosture() {
    const doc = await this.posture!();
    await this.spool([postureEvent(doc)]);
    await this.db.query(`UPDATE bauta.opalava_connection SET last_posture_at = now()`);
  }

  private async auditHead(): Promise<EventsPayload['auditHead']> {
    const h = await chainHead(this.db).catch(() => null);
    if (!h || !/^[0-9a-f]{64}$/.test(h.hash) || !h.entries) return null;
    const id = Number(h.last_id);
    return Number.isSafeInteger(id) && id > 0 ? { id, hash: h.hash } : null;
  }

  /** Send one batch: the one waiting to be accepted, or a new one (a heartbeat when empty). */
  async send(force = false) {
    let conn = await this.connection();
    if (!conn || conn.status !== 'active') return;
    if (conn.retry_after && conn.retry_after.getTime() > Date.now() && !force) return;
    if (!conn.pending_batch) {
      const { rows } = await this.db.query<{ id: string; event: ProtocolEvent; bytes: number }>(
        `SELECT id::text, event, bytes FROM bauta.opalava_spool ORDER BY id LIMIT $1`,
        [this.batchLimit],
      );
      const due = !conn.last_batch_at || Date.now() - conn.last_batch_at.getTime() >= HEARTBEAT_MS;
      if (!rows.length && !due && Number(conn.dropped) === 0) return;
      let bytes = 600;
      const take: typeof rows = [];
      for (const r of rows) {
        if (bytes + r.bytes + 1 > MAX_BATCH_BYTES) break;
        bytes += r.bytes + 1;
        take.push(r);
      }
      const dropped = Number(conn.dropped);
      const payload: EventsPayload = {
        protocol: PROTOCOL,
        kind: 'events',
        installationId: conn.installation_id,
        keyId: conn.key_id,
        sequence: Number(conn.next_sequence),
        sentAt: nowIso(),
        events: take.map((r) => r.event),
        dropped,
        auditHead: await this.auditHead(),
      };
      const signed = signPayload(this.signer(conn), payload);
      await this.db.query(
        `UPDATE bauta.opalava_connection SET pending_batch = $1, pending_ids = $2, dropped = dropped - $3`,
        [JSON.stringify(signed), take.map((r) => r.id), dropped],
      );
      conn = (await this.connection())!;
    }
    const batch = conn.pending_batch!;
    const seq = batch.payload.sequence;
    let r;
    try {
      r = await this.call(conn, 'POST', '/events', batch, this.credential(conn));
    } catch (e) {
      return this.backoff(`unreachable: ${(e as Error).message}`.slice(0, 300));
    }
    if (r.status === 200) return this.accepted(seq, batch.payload.events.length, seq + 1);
    if (r.status === 401) return this.revoked('source_token_invalid');
    if (r.status === 409 && Number.isSafeInteger(r.json?.expected) && (r.json!.expected as number) >= 1) {
      const expected = r.json!.expected as number;
      // This batch goes again under the sequence OPALAVA expects (§5). When OPALAVA is ahead (this
      // sequence was accepted with another payload, e.g. after BautaBase's database was restored), it
      // does not hold these events, and ignores any whose id it already has. When it is behind
      // (it lost batches it had accepted), the events of the lost batches are counted as dropped.
      const lost = (
        await this.db.query(
          `SELECT coalesce(sum(events), 0)::int AS n FROM bauta.opalava_batches WHERE sequence >= $1 AND sequence < $2`,
          [expected, seq],
        )
      ).rows[0].n as number;
      const resigned = signPayload(this.signer(conn), {
        ...batch.payload,
        sequence: expected,
        dropped: batch.payload.dropped + lost,
        sentAt: nowIso(),
      });
      await this.db.query(
        `UPDATE bauta.opalava_connection SET pending_batch = $1, next_sequence = $2, last_batch_error = $3`,
        [JSON.stringify(resigned), expected, `sequence_conflict: OPALAVA expected ${expected}`],
      );
      return;
    }
    if (r.status === 413) {
      // Smaller batches from now on; the events stay in the spool.
      this.batchLimit = Math.max(1, Math.floor(batch.payload.events.length / 2));
      await this.db.query(
        `UPDATE bauta.opalava_connection SET pending_batch = NULL, pending_ids = NULL, dropped = dropped + $1,
                last_batch_error = 'batch_too_large'`,
        [batch.payload.dropped],
      );
      return;
    }
    if (r.status === 429) {
      const ra = r.headers.get('retry-after') ?? '';
      const secs = /^\d+$/.test(ra) ? Number(ra) : Math.max(0, (Date.parse(ra) - Date.now()) / 1000) || 30;
      await this.db.query(
        `UPDATE bauta.opalava_connection SET retry_after = now() + make_interval(secs => $1), last_batch_error = 'rate_limited'`,
        [Math.min(Math.max(secs, 1), 3600)],
      );
      return;
    }
    if (r.status === 400) {
      // A batch OPALAVA refuses would be refused again: its events are dropped and counted.
      await this.db.query(`DELETE FROM bauta.opalava_spool WHERE id = ANY ($1::bigint[])`, [conn.pending_ids ?? []]);
      await this.db.query(
        `UPDATE bauta.opalava_connection SET pending_batch = NULL, pending_ids = NULL, dropped = dropped + $1,
                last_batch_error = $2`,
        [
          batch.payload.events.length + batch.payload.dropped,
          `invalid_batch: ${String(r.json?.message ?? r.json?.error ?? '')}`.slice(0, 300),
        ],
      );
      return;
    }
    return this.backoff(`HTTP ${r.status}`);
  }

  private async accepted(seq: number, events: number, next: number) {
    const conn = (await this.connection())!;
    await this.db.query(`DELETE FROM bauta.opalava_spool WHERE id = ANY ($1::bigint[])`, [conn.pending_ids ?? []]);
    await this.db.query(
      `INSERT INTO bauta.opalava_batches (sequence, events) VALUES ($1, $2) ON CONFLICT (sequence) DO UPDATE SET events = EXCLUDED.events, sent_at = now()`,
      [seq, events],
    );
    await this.db.query(`DELETE FROM bauta.opalava_batches WHERE sequence < $1`, [seq - 1000]);
    await this.db.query(
      `UPDATE bauta.opalava_connection SET pending_batch = NULL, pending_ids = NULL, next_sequence = $1, failures = 0,
              retry_after = NULL, last_batch_at = now(), last_batch_sequence = $2, last_batch_error = NULL`,
      [next, seq],
    );
    this.batchLimit = MAX_BATCH_EVENTS;
  }

  private async backoff(error: string) {
    await this.db.query(
      `UPDATE bauta.opalava_connection SET failures = failures + 1, last_batch_error = $1,
              retry_after = now() + make_interval(secs => least(300, 5 * power(2, least(failures, 6))::int))`,
      [error],
    );
  }

  // ------------------------------------------------------------------ decisions (§6)

  async poll() {
    const conn = await this.connection();
    if (!conn || conn.status !== 'active') return;
    let after = Number(conn.poll_after);
    let error: string | null = null;
    for (let page = 0; page < 10; page++) {
      let r;
      try {
        r = await this.call(conn, 'GET', `/decisions?after=${after}&limit=100`, undefined, this.credential(conn));
      } catch (e) {
        error = `unreachable: ${(e as Error).message}`.slice(0, 300);
        break;
      }
      if (r.status === 401) {
        await this.revoked('source_token_invalid');
        return;
      }
      if (r.status !== 200 || !Array.isArray(r.json?.decisions)) {
        error = `HTTP ${r.status}`;
        break;
      }
      const list = (r.json!.decisions as unknown[]).slice(0, 100);
      for (const m of list) {
        await this.receive(m);
        const seq = (m as SignedMessage<DecisionPayload>)?.payload?.sequence;
        if (Number.isSafeInteger(seq) && seq > after) after = seq;
      }
      await this.db.query(`UPDATE bauta.opalava_connection SET poll_after = greatest(poll_after, $1)`, [after]);
      if (list.length < 100) break;
    }
    await this.db.query(`UPDATE bauta.opalava_connection SET last_poll_at = now(), last_poll_error = $1`, [error]);
    await this.recheck(['waiting']);
  }

  /** Check one decision from OPALAVA and store it with what happens to it. */
  async receive(msg: unknown) {
    const conn = (await this.connection())!;
    const keys = await this.keys();
    const confirmed = new Map(keys.filter((k) => k.confirmed_at).map((k) => [k.key_id, k.public_key]));
    const seenIds = new Set(
      (await this.db.query(`SELECT decision_id FROM bauta.opalava_seen`)).rows.map((r) => r.decision_id as string),
    );
    const state = {
      installationId: conn.installation_id,
      lastSequence: Number(conn.last_sequence),
      seen: (id: string) => seenIds.has(id),
      now: Date.now(),
    };
    const unconfirmed = new Map(keys.filter((k) => !k.confirmed_at).map((k) => [k.key_id, k.public_key]));
    // Signed by a key BautaBase pinned but the owner has not confirmed yet: verified and held, never applied.
    const result = checkDecision(msg, {
      ...state,
      confirmedKey: (id) => confirmed.get(id),
      unconfirmedKey: (id) => unconfirmed.get(id),
    });
    const held = result === 'held';
    const m = msg as SignedMessage<DecisionPayload>;
    const d =
      m && typeof m === 'object' && m.payload && typeof m.payload === 'object' ? m.payload : ({} as DecisionPayload);
    const authentic = !UNAUTHENTIC.includes(result) && result !== 'replayed' && result !== 'sequence_regressed';
    if (authentic) {
      await this.db.query(`INSERT INTO bauta.opalava_seen (decision_id) VALUES ($1) ON CONFLICT DO NOTHING`, [
        d.decisionId,
      ]);
      await this.db.query(`UPDATE bauta.opalava_connection SET last_sequence = greatest(last_sequence, $1)`, [
        d.sequence,
      ]);
    }
    const status = statusFor(result, d.notBefore, state.now);
    const row = await this.store(m, d, authentic, result, status);
    await this.audit('opalava.decision.received', String(d.decisionId ?? '').slice(0, 100) || null, {
      action: typeof d.action === 'string' ? d.action.slice(0, 60) : null,
      result,
      held,
    });
    if (status === 'rejected') await this.feedback('decision.rejected', row, result);
    else if (status === 'inbox') await this.accept(row, conn);
    return row;
  }

  private async store(
    m: SignedMessage<DecisionPayload>,
    d: DecisionPayload,
    authentic: boolean,
    result: string,
    status: DecisionRow['status'],
  ): Promise<DecisionRow> {
    // Only real instants reach the database: '2027-02-30…' would make Postgres refuse the row.
    const ts = (v: unknown) => (isTimestamp(v) ? v : null);
    const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : null);
    let message: unknown = m;
    try {
      canonical(m);
      if (JSON.stringify(m).length > 64 * 1024) message = { truncated: true };
    } catch {
      message = { unreadable: true };
    }
    const { rows } = await this.db.query<DecisionRow>(
      `INSERT INTO bauta.opalava_decisions (decision_id, sequence, key_id, action, scope, reason, case_ref, issued_at,
         not_before, expires_at, message, check_result, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [
        str(d.decisionId, 100),
        Number.isSafeInteger(d.sequence) ? d.sequence : null,
        str(d.keyId, 64),
        str(d.action, 60),
        authentic && d.scope && typeof d.scope === 'object' ? JSON.stringify(d.scope) : null,
        authentic ? str(d.reason, 500) : null,
        authentic ? str(d.caseRef, 100) : null,
        ts(d.issuedAt),
        ts(d.notBefore),
        ts(d.expiresAt),
        JSON.stringify(message),
        result,
        status,
      ],
    );
    return rows[0];
  }

  /** A valid decision: applied now if its class is automatic, otherwise it waits in the inbox. */
  private async accept(row: DecisionRow, conn: ConnRow) {
    if (row.action !== 'recommend' && conn.auto_apply.includes(row.action!))
      await this.apply(row, 'opalava (automatic)');
  }

  /** Check decisions kept as held or waiting again: valid ones go on, others are rejected. */
  private async recheck(statuses: ('held' | 'waiting')[]) {
    const conn = await this.connection();
    if (!conn || conn.status !== 'active') return;
    const keys = await this.keys();
    const confirmed = new Map(keys.filter((k) => k.confirmed_at).map((k) => [k.key_id, k.public_key]));
    const unconfirmed = new Map(keys.filter((k) => !k.confirmed_at).map((k) => [k.key_id, k.public_key]));
    const { rows } = await this.db.query<DecisionRow>(
      `SELECT * FROM bauta.opalava_decisions WHERE status = ANY ($1) ORDER BY sequence, id`,
      [statuses],
    );
    for (const row of rows) {
      const now = Date.now();
      const result = checkDecision(row.message, {
        installationId: conn.installation_id,
        lastSequence: 0,
        seen: () => false,
        confirmedKey: (id) => confirmed.get(id),
        unconfirmedKey: (id) => unconfirmed.get(id),
        now,
        recheck: true,
      });
      const status = statusFor(result, (row.message as SignedMessage<DecisionPayload>)?.payload?.notBefore, now);
      if (status === row.status) continue;
      const { rows: up } = await this.db.query<DecisionRow>(
        `UPDATE bauta.opalava_decisions SET status = $2, check_result = $3 WHERE id = $1 AND status = $4 RETURNING *`,
        [row.id, status, result, row.status],
      );
      if (!up[0]) continue;
      if (status === 'rejected') await this.feedback('decision.rejected', up[0], result);
      else if (status === 'inbox') await this.accept(up[0], conn);
    }
  }

  // ------------------------------------------------------------------ the inbox

  async list(q: { status?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
    const { rows } = await this.db.query<DecisionRow>(
      `SELECT * FROM bauta.opalava_decisions WHERE ($1::text IS NULL OR status = $1) ORDER BY id DESC LIMIT ${limit}`,
      [q.status ?? null],
    );
    return rows.map((r) => this.view(r));
  }

  async get(id: string) {
    const row = await this.row(id);
    const restrictions = (
      await this.db.query(
        `SELECT id::text, action, target, applied_at, expires_at, lifted_at, lift_reason FROM bauta.opalava_restrictions
          WHERE decision_id = $1 ORDER BY id`,
        [row.decision_id],
      )
    ).rows;
    return { ...this.view(row), message: row.message, restrictions };
  }

  private async row(id: string): Promise<DecisionRow> {
    const row = /^\d{1,18}$/.test(id)
      ? (await this.db.query<DecisionRow>(`SELECT * FROM bauta.opalava_decisions WHERE id = $1`, [id])).rows[0]
      : UUID.test(id)
        ? (
            await this.db.query<DecisionRow>(
              `SELECT * FROM bauta.opalava_decisions WHERE decision_id = $1 ORDER BY (check_result = 'replayed'), id LIMIT 1`,
              [id],
            )
          ).rows[0]
        : undefined;
    if (!row) throw new ApiError(404, 'No such decision', 'decision_not_found');
    return row;
  }

  private view(r: DecisionRow) {
    return {
      id: r.id,
      decision_id: r.decision_id,
      sequence: r.sequence === null ? null : Number(r.sequence),
      key_id: r.key_id,
      action: r.action,
      scope: r.scope,
      reason: r.reason,
      case_ref: r.case_ref,
      issued_at: r.issued_at,
      not_before: r.not_before,
      expires_at: r.expires_at,
      received_at: r.received_at,
      check_result: r.check_result,
      status: r.status,
      detail: r.detail,
      decided_by: r.decided_by,
      decided_at: r.decided_at,
      lifted_at: r.lifted_at,
      can_apply: r.status === 'inbox' && r.action !== 'recommend',
    };
  }

  /** An admin applies a decision waiting in the inbox. */
  async applyFromInbox(id: string, by: string) {
    const row = await this.row(id);
    if (row.status !== 'inbox')
      throw new ApiError(409, `This decision is ${row.status}, not waiting in the inbox`, 'decision_not_in_inbox');
    if (row.action === 'recommend')
      throw new ApiError(400, 'A recommendation is only shown: dismiss it once read', 'decision_not_applicable');
    const conn = await this.connection();
    if (!conn || conn.status !== 'active') throw new ApiError(409, 'Not connected to OPALAVA', 'opalava_not_connected');
    // Checked again now: the key must still be confirmed and the decision still in date.
    const keys = await this.keys();
    const confirmed = new Map(keys.filter((k) => k.confirmed_at).map((k) => [k.key_id, k.public_key]));
    const result = checkDecision(row.message, {
      installationId: conn.installation_id,
      lastSequence: 0,
      seen: () => false,
      confirmedKey: (k) => confirmed.get(k),
      now: Date.now(),
      recheck: true,
    });
    if (result === 'expired') {
      await this.setStatus(row, 'expired', 'expired before it was applied');
      await this.feedback('decision.expired', row);
      throw new ApiError(409, 'This decision has expired', 'decision_expired');
    }
    if (result !== 'valid')
      throw new ApiError(409, `This decision no longer checks out (${result})`, 'decision_invalid');
    if (row.not_before && row.not_before.getTime() > Date.now())
      throw new ApiError(409, 'This decision may not be applied before its notBefore', 'decision_not_yet_valid');
    return this.view(await this.apply(row, by));
  }

  async dismiss(id: string, by: string, note?: unknown) {
    const row = await this.row(id);
    if (!['inbox', 'waiting', 'held'].includes(row.status))
      throw new ApiError(
        409,
        `This decision is ${row.status}: only waiting decisions can be dismissed`,
        'decision_not_in_inbox',
      );
    const up = await this.setStatus(row, 'dismissed', typeof note === 'string' ? note.slice(0, 500) : null, by);
    await this.feedback('decision.dismissed', row);
    await this.audit('opalava.decision.dismissed', row.decision_id, { action: row.action, by });
    return this.view(up);
  }

  private async setStatus(row: DecisionRow, status: DecisionRow['status'], detail: string | null, by?: string) {
    const { rows } = await this.db.query<DecisionRow>(
      `UPDATE bauta.opalava_decisions SET status = $2, detail = coalesce($3, detail), decided_by = coalesce($4, decided_by),
              decided_at = CASE WHEN $2 IN ('applied', 'dismissed', 'rejected') THEN now() ELSE decided_at END,
              lifted_at = CASE WHEN $2 IN ('lifted', 'expired') AND status = 'applied' THEN now() ELSE lifted_at END
        WHERE id = $1 RETURNING *`,
      [row.id, status, detail, by ?? null],
    );
    return rows[0];
  }

  // ------------------------------------------------------------------ applying (BautaBase's policy)

  private async apply(row: DecisionRow, by: string): Promise<DecisionRow> {
    const action = row.action as Action;
    const scope = row.scope ?? {};
    try {
      await this.cap(action);
      const target = await this.perform(row, action, scope);
      if (target)
        await this.db.query(
          `INSERT INTO bauta.opalava_restrictions (decision_id, action, target, expires_at) VALUES ($1, $2, $3, $4)`,
          [row.decision_id, action, JSON.stringify(target), EXPIRING.includes(action) ? row.expires_at : null],
        );
      const up = await this.setStatus(row, 'applied', null, by);
      await this.feedback('decision.applied', row);
      await this.audit('opalava.decision.applied', row.decision_id, { action, scope, by });
      if (target) await this.changed();
      return up;
    } catch (e) {
      if (!(e instanceof LocalPolicy)) throw e;
      const { rows } = await this.db.query<DecisionRow>(
        `UPDATE bauta.opalava_decisions SET status = 'rejected', check_result = 'local_policy', detail = $2,
                decided_by = $3, decided_at = now() WHERE id = $1 RETURNING *`,
        [row.id, e.message.slice(0, 500), by],
      );
      await this.feedback('decision.rejected', row, 'local_policy');
      await this.audit('opalava.decision.rejected', row.decision_id, {
        action,
        code: 'local_policy',
        why: e.message,
        by,
      });
      return rows[0];
    }
  }

  /** Local caps: at most so many blocks (and per other class) applied in the last hour. */
  private async cap(action: Action) {
    if (action === 'withdraw' || action === 'recommend') return;
    const blocks = action === 'block_ip' || action === 'rate_limit';
    const max = blocks ? this.cfg.maxBlocksPerHour : this.cfg.maxActionsPerHour;
    const classes = blocks ? ['block_ip', 'rate_limit'] : [action];
    const n = (
      await this.db.query(
        `SELECT count(*)::int AS n FROM bauta.opalava_decisions
          WHERE status IN ('applied', 'expired', 'lifted') AND action = ANY ($1) AND decided_at > now() - interval '1 hour'`,
        [classes],
      )
    ).rows[0].n as number;
    if (n >= max)
      throw new LocalPolicy(
        `${blocks ? 'OPALAVA_MAX_BLOCKS_PER_HOUR' : 'OPALAVA_MAX_ACTIONS_PER_HOUR'} reached (${max} in the last hour)`,
      );
  }

  /** Addresses no decision may block or limit. */
  private async protectedNets(): Promise<{ net: Net; why: string }[]> {
    const out: { net: Net; why: string }[] = [];
    const add = (list: readonly string[], why: string) => {
      for (const e of list) {
        const n = parseNet(e);
        if (n) out.push({ net: n, why });
      }
    };
    if (this.cfg.protectPrivate) add(PRIVATE_RANGES, 'a loopback or private range');
    const tp = this.ctx.cfg.sentinel.trustProxy;
    if (Array.isArray(tp)) {
      const named: Record<string, string[]> = {
        loopback: ['127.0.0.0/8', '::1/128'],
        linklocal: ['169.254.0.0/16', 'fe80::/10'],
        uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
      };
      add(
        tp.flatMap((e) => named[e] ?? [e]),
        'a trusted proxy (TRUST_PROXY)',
      );
    }
    add(this.ctx.cfg.sentinel.allowlist, 'SENTINEL_ALLOWLIST');
    add(this.ctx.cfg.networkAllowlist, 'NETWORK_ALLOWLIST');
    add(this.cfg.protectedRanges, 'OPALAVA_PROTECTED_RANGES');
    const tokens = await this.db
      .query(`SELECT DISTINCT unnest(allowed_cidrs) AS c FROM bauta.access_tokens`)
      .catch(() => ({ rows: [] as { c: string }[] }));
    add(
      tokens.rows.map((r) => r.c),
      'an access token’s allowed addresses',
    );
    return out;
  }

  private async checkAddress(cidr: string) {
    const net = parseNet(cidr);
    if (!net) throw new LocalPolicy('not an address');
    const hit = (await this.protectedNets()).find((p) => overlaps(p.net, net));
    if (hit) throw new LocalPolicy(`${cidr} is in ${hit.why}`);
  }

  /** The user behind a userRef; protected accounts are refused. */
  private async userFor(userRef: string): Promise<string> {
    const r = await this.db.query(
      `SELECT r.user_id::text AS id, u.email FROM bauta.opalava_user_refs r JOIN auth.users u ON u.id = r.user_id
        WHERE r.user_ref = $1`,
      [userRef],
    );
    if (!r.rows[0]) throw new LocalPolicy('no user has this userRef here');
    await this.checkUser(r.rows[0].id, r.rows[0].email);
    return r.rows[0].id;
  }

  private async checkUser(id: string, email: string | null) {
    if (this.cfg.protectedUsers.includes(id)) throw new LocalPolicy('the user is protected (OPALAVA_PROTECTED_USERS)');
    if (email) {
      const m = await this.db.query(
        `SELECT 1 FROM bauta.admin_members WHERE email = lower($1) AND role IN ('owner', 'admin') AND status = 'active'`,
        [email],
      );
      if (m.rowCount) throw new LocalPolicy('the user is a Studio owner or admin');
    }
  }

  /** Do what the decision says with BautaBase's own mechanisms; returns the restriction to record, if any. */
  private async perform(
    row: DecisionRow,
    action: Action,
    s: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    switch (action) {
      case 'block_ip': {
        await this.checkAddress(String(s.cidr));
        return { cidr: s.cidr };
      }
      case 'rate_limit': {
        const perMinute = Math.max(Number(s.perMinute), this.cfg.rateLimitFloor);
        if (s.target === 'ip') {
          await this.checkAddress(String(s.value));
          return { target: 'ip', value: s.value, perMinute };
        }
        if (s.target === 'user')
          return { target: 'user', value: await this.userFor(String(s.value)), userRef: s.value, perMinute };
        const path = String(s.value).split(' ')[1] ?? '';
        if (/^\/(admin|studio|health|sentinel|\.well-known)(\/|$)/.test(path) || path === '/openapi.json')
          throw new LocalPolicy('administration and health routes are never limited by a decision');
        return { target: 'route', value: s.value, perMinute };
      }
      case 'revoke_session': {
        const r = await this.db.query(
          `SELECT t.user_id::text AS id, u.email FROM auth.refresh_tokens t JOIN auth.users u ON u.id = t.user_id
            WHERE t.family::text = $1 LIMIT 1`,
          [s.sessionId],
        );
        if (!r.rows[0]) throw new LocalPolicy('no such session');
        await this.checkUser(r.rows[0].id, r.rows[0].email);
        await revokeImpersonation(this.ctx, String(s.sessionId), r.rows[0].id);
        return null;
      }
      case 'revoke_user_sessions': {
        const userId = await this.userFor(String(s.userRef));
        const fams = await this.db.query(
          `SELECT DISTINCT family::text AS f FROM auth.refresh_tokens WHERE user_id = $1 AND NOT revoked`,
          [userId],
        );
        for (const f of fams.rows) await revokeImpersonation(this.ctx, f.f, userId);
        return null;
      }
      case 'require_mfa':
        return { userId: await this.userFor(String(s.userRef)), userRef: s.userRef };
      case 'suspend_export':
        return {};
      case 'quarantine_object':
        return this.quarantineObject(String(s.bucket), String(s.name), row.decision_id!);
      case 'recommend':
        throw new LocalPolicy('a recommendation is only shown');
      case 'withdraw':
        await this.withdraw(String(s.decisionId));
        return null;
      case 'announce_key': {
        const pk = String(s.publicKey);
        if (!parsePublicKey(pk)) throw new LocalPolicy('not an Ed25519 public key');
        const fp = fingerprint(pk);
        if (this.production && TEST_KEY_FINGERPRINTS.has(fp))
          throw new LocalPolicy('a production build refuses the protocol test keys');
        const existing = (await this.keys()).find((k) => k.key_id === s.keyId);
        if (existing && existing.public_key !== pk) throw new LocalPolicy('another key already has this keyId');
        if (!existing)
          await this.db.query(
            `INSERT INTO bauta.opalava_keys (key_id, public_key, fingerprint, source, decision_id, expires_at)
             VALUES ($1, $2, $3, 'announced', $4, $5)`,
            [s.keyId, pk, fp, row.decision_id, row.expires_at],
          );
        return null;
      }
    }
  }

  /** Move a stored object into the upload quarantine, where an admin reviews and releases it. */
  private async quarantineObject(bucket: string, name: string, decisionId: string) {
    const engine = this.deps.storage;
    const quarantine = this.deps.quarantine;
    if (!engine || !quarantine) throw new LocalPolicy('storage is not available');
    if (bucket === QUARANTINE_BUCKET) throw new LocalPolicy('already in quarantine');
    const o = (
      await this.db.query(
        `SELECT id::text, bucket_id, name, owner::text, size, mime_type, sha256, encryption, retain_until, legal_hold
           FROM storage.objects WHERE bucket_id = $1 AND name = $2`,
        [bucket, name],
      )
    ).rows[0];
    if (!o) throw new LocalPolicy('no such object');
    if (o.legal_hold || (o.retain_until && new Date(o.retain_until).getTime() > Date.now()))
      throw new LocalPolicy('the object is under a retention lock or legal hold');
    const qid = randomUUID();
    await engine.store.copy(bucket, o.id, QUARANTINE_BUCKET, qid);
    try {
      await this.db.query(
        `INSERT INTO bauta.storage_quarantine
           (id, bucket_id, name, owner, uploader, size, mime_type, sha256, encryption, kind, reason)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, 'opalava_decision', $9)`,
        [
          qid,
          bucket,
          name,
          o.owner,
          o.size,
          o.mime_type,
          o.sha256 ?? '',
          o.encryption,
          `OPALAVA decision ${decisionId}`,
        ],
      );
      await engine.remove({ role: 'service_role', actor: 'opalava' }, bucket, [name]);
    } catch (e) {
      await this.db.query(`DELETE FROM bauta.storage_quarantine WHERE id = $1`, [qid]).catch(() => {});
      await engine.store.delete(QUARANTINE_BUCKET, qid).catch(() => {});
      throw new LocalPolicy(`could not quarantine the object: ${(e as Error).message}`);
    }
    return { bucket, name, quarantineId: qid };
  }

  /** Lift what an earlier decision did (or stop it from being applied, if it is still waiting). */
  private async withdraw(decisionId: string) {
    const targets = (
      await this.db.query<DecisionRow>(
        `SELECT * FROM bauta.opalava_decisions WHERE decision_id = $1 AND status IN ('applied', 'inbox', 'waiting', 'held')`,
        [decisionId],
      )
    ).rows;
    for (const t of targets) {
      if (t.status === 'applied') {
        await this.liftWhere(`decision_id = $2 AND lifted_at IS NULL`, 'withdrawn', true, [decisionId]);
        if (t.action === 'quarantine_object') await this.releaseQuarantine(decisionId);
      } else {
        await this.setStatus(t, 'lifted', 'withdrawn by OPALAVA before it was applied');
        await this.feedback('decision.lifted', t);
      }
    }
  }

  private async releaseQuarantine(decisionId: string) {
    const r = (
      await this.db.query(
        `SELECT target FROM bauta.opalava_restrictions WHERE decision_id = $1 AND action = 'quarantine_object'`,
        [decisionId],
      )
    ).rows[0];
    const qid = r?.target?.quarantineId;
    if (!qid || !this.deps.quarantine) return;
    await this.deps.quarantine
      .release(qid, { upsert: false })
      .catch((e) => this.ctx.log.warn(`opalava: releasing ${qid} from quarantine failed: ${(e as Error).message}`));
  }

  /**
   * Lift active restrictions matching `where` (constant SQL; values in `params` as $2...). Their decisions become lifted
   * (or expired) and OPALAVA hears of it when `feedback`. Quarantined objects stay in quarantine
   * for an admin to review (withdraw releases them). Returns how many were lifted.
   */
  private async liftWhere(
    where: string,
    reason: 'expired' | 'withdrawn' | 'disconnected',
    feedback: boolean,
    params: unknown[] = [],
  ) {
    const { rows } = await this.db.query<{ decision_id: string; action: string }>(
      `UPDATE bauta.opalava_restrictions SET lifted_at = now(), lift_reason = $1 WHERE ${where} RETURNING decision_id, action`,
      [reason, ...params],
    );
    for (const id of new Set(rows.map((r) => r.decision_id))) {
      const d = (
        await this.db.query<DecisionRow>(
          `SELECT * FROM bauta.opalava_decisions WHERE decision_id = $1 AND status = 'applied'`,
          [id],
        )
      ).rows[0];
      if (!d) continue;
      const status = reason === 'expired' ? 'expired' : 'lifted';
      await this.setStatus(d, status, reason);
      await this.audit(`opalava.decision.${status}`, id, { action: d.action, reason });
      if (feedback) await this.feedback(status === 'expired' ? 'decision.expired' : 'decision.lifted', d);
    }
    if (rows.length) await this.changed();
    return rows.length;
  }

  /** Fail-safe expiry: restrictions past their time are lifted; decisions not applied in time expire. */
  async expire() {
    await this.liftWhere(`lifted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= now()`, 'expired', true);
    const { rows } = await this.db.query<DecisionRow>(
      `UPDATE bauta.opalava_decisions SET status = 'expired', detail = 'expired before it was applied'
        WHERE status IN ('inbox', 'waiting', 'held') AND expires_at < now() RETURNING *`,
    );
    for (const d of rows) {
      await this.feedback('decision.expired', d);
      await this.audit('opalava.decision.expired', d.decision_id, { action: d.action });
    }
    // An announced key the owner never confirmed goes when its announcement expires.
    await this.db.query(
      `DELETE FROM bauta.opalava_keys WHERE source = 'announced' AND confirmed_at IS NULL AND expires_at < now()`,
    );
  }

  // ------------------------------------------------------------------ helpers

  private async feedback(
    type: 'decision.applied' | 'decision.dismissed' | 'decision.rejected' | 'decision.expired' | 'decision.lifted',
    row: Pick<DecisionRow, 'decision_id'>,
    code?: string,
  ) {
    if (!row.decision_id || !UUID.test(row.decision_id)) return;
    if (!(await this.connection())) return;
    await this.spool([feedbackEvent(type, row.decision_id, code)]);
  }

  private async audit(action: string, target: string | null, detail: Record<string, unknown>, req?: FastifyRequest) {
    await this.db
      .query(
        `INSERT INTO bauta.audit_log (actor, action, target, ip, request_id, detail) VALUES ('opalava', $1, $2, $3, $4, $5)`,
        [action, target, req?.ip ?? null, req?.id ?? null, detail],
      )
      .catch((err) => this.ctx.log.error({ err, action }, 'failed to write audit log entry'));
  }

  /** Restrictions changed: reload them here and tell the other servers. */
  private async changed() {
    const { rows } = await this.db.query<RestrictionRow>(
      `SELECT id::text, action, target, expires_at FROM bauta.opalava_restrictions
        WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
    );
    this.deps.enforcer.set(rows);
    void this.deps.coordinator?.publish({ type: 'opalava' });
  }

  // ------------------------------------------------------------------ status

  async status() {
    const conn = await this.connection();
    if (!conn) return { connected: false as const, auto_apply_classes: AUTO_CLASSES };
    const keys = await this.keys();
    const [spool, decisions, restrictions] = await Promise.all([
      this.db.query(
        `SELECT count(*)::int AS rows, coalesce(sum(bytes), 0)::bigint::text AS bytes, min(created_at) AS oldest FROM bauta.opalava_spool`,
      ),
      this.db.query(`SELECT status, count(*)::int AS n FROM bauta.opalava_decisions GROUP BY status`),
      this.db.query(
        `SELECT action, count(*)::int AS n FROM bauta.opalava_restrictions
          WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > now()) GROUP BY action`,
      ),
    ]);
    const fp = fingerprint(conn.public_key);
    return {
      connected: true as const,
      url: conn.url,
      name: conn.name,
      installation_id: conn.installation_id,
      tenant_id: conn.tenant_id,
      status: conn.status,
      revoked_at: conn.revoked_at,
      connected_at: conn.connected_at,
      connected_by: conn.connected_by,
      confirmed: keys.some((k) => k.confirmed_at),
      bauta_key: { key_id: conn.key_id, fingerprint: fp, fingerprint_display: displayFingerprint(fp) },
      opalava_keys: keys.map((k) => ({
        key_id: k.key_id,
        fingerprint: k.fingerprint,
        fingerprint_display: displayFingerprint(k.fingerprint),
        source: k.source,
        added_at: k.added_at,
        expires_at: k.expires_at,
        confirmed: !!k.confirmed_at,
        confirmed_at: k.confirmed_at,
        confirmed_by: k.confirmed_by,
      })),
      auto_apply: conn.auto_apply,
      auto_apply_classes: AUTO_CLASSES,
      events: {
        next_sequence: Number(conn.next_sequence),
        last_batch_at: conn.last_batch_at,
        last_batch_sequence: conn.last_batch_sequence === null ? null : Number(conn.last_batch_sequence),
        last_error: conn.last_batch_error,
        retry_after: conn.retry_after,
        waiting_batch: conn.pending_batch ? conn.pending_batch.payload.sequence : null,
      },
      decisions: {
        last_poll_at: conn.last_poll_at,
        last_error: conn.last_poll_error,
        last_sequence: Number(conn.last_sequence),
        by_status: Object.fromEntries(decisions.rows.map((r) => [r.status, r.n])),
      },
      spool: {
        rows: spool.rows[0].rows,
        bytes: Number(spool.rows[0].bytes),
        oldest: spool.rows[0].oldest,
        max_rows: this.cfg.spoolMaxRows,
        dropped: Number(conn.dropped),
      },
      restrictions: Object.fromEntries(restrictions.rows.map((r) => [r.action, r.n])),
      refused: this.deps.enforcer.refused,
    };
  }

  async spoolStats() {
    const s = await this.status();
    if (!s.connected) throw new ApiError(404, 'Not connected to OPALAVA', 'opalava_not_connected');
    const types = await this.db.query(
      `SELECT event->>'type' AS type, count(*)::int AS n FROM bauta.opalava_spool GROUP BY 1 ORDER BY 2 DESC`,
    );
    return { ...s.spool, by_type: Object.fromEntries(types.rows.map((r) => [r.type, r.n])) };
  }

  /** Verify a signed message against BautaBase's own current key (tests and diagnostics). */
  async verifyOwn(msg: SignedMessage) {
    const conn = await this.connection();
    return !!conn && verifySignature(conn.public_key, msg.payload, msg.signature);
  }
}
