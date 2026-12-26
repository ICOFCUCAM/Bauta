import { createHash } from 'node:crypto';
import type { S3Target } from '../config.js';
import type { Database } from '../db/index.js';
import { nextRun, parseCron } from '../functions/cron.js';
import { S3Client, S3Error } from '../storage/s3.js';
import { verifyAuthAudit } from '../auth/audit-chain.js';
import { chainHead, verifyChain } from './audit-chain.js';
import { verifyAnchorSignature, type AuditSigner } from './audit-proof.js';

/**
 * Audit chain heads anchored outside the database (M2.9, D-20). Both audit chains, the admin
 * audit log (bauta.audit_log) and the auth audit trail (auth.audit_log_entries), are hash chains:
 * changing or removing an entry breaks them, but someone who can write to the database could
 * rebuild a whole chain with fresh hashes. An anchor stops that. On a schedule, BautaBase signs both
 * chain heads and writes them to a bucket with S3 Object Lock, as a new object with a retention
 * date: until then nobody, the bucket's own keys included, can change or delete it (COMPLIANCE
 * mode; in GOVERNANCE mode a user with a special permission can).
 *
 * Every check reads the newest anchor back from the bucket (not from the database), checks its
 * signature, and walks both chains: the entries it names must still have the hashes it recorded.
 * A rebuilt or rolled-back chain fails that, and raises a critical posture finding.
 *
 * OPALAVA gets the admin chain head too, in every signed batch it is sent (`auditHead`,
 * docs/protocols/bauta-opalava-1.md), so a connected installation has a second record of it.
 */
export interface AnchorConfig {
  target: S3Target | null;
  /** Cron (UTC) for writing anchors, or null for never. */
  schedule: string | null;
  /** How often the chains are checked against the newest anchor (cron, UTC), or null for never. */
  checkSchedule: string | null;
  lockMode: 'COMPLIANCE' | 'GOVERNANCE';
  retainDays: number;
}

export interface AnchorDoc {
  v: 1;
  kind: 'audit-anchor';
  created_at: string;
  admin: { last_id: string; hash: string; entries: number; base_id: string; base_hash: string } | null;
  auth: { last_pos: string; hash: string; base_pos: string; base_hash: string } | null;
  /** The anchor written before this one, so a gap in the series shows. */
  previous: { key: string; sha256: string } | null;
  key_id: string;
  public_key: string;
}

export interface AnchorRecord {
  id: string;
  created_at: string;
  kind: 'write' | 'check';
  trigger: 'scheduled' | 'manual';
  ok: boolean | null;
  object_key: string | null;
  admin_last_id: string | null;
  admin_hash: string | null;
  auth_last_pos: string | null;
  auth_hash: string | null;
  lock_mode: string | null;
  locked_until: string | null;
  detail: Record<string, unknown>;
  error: string | null;
}

export interface CheckProblem {
  what: 'anchor' | 'admin' | 'auth' | 'lock';
  detail: string;
}

const DAY = 86_400_000;
/** Anchors this recent, besides the newest, are compared on every check. */
const RECENT_DAYS = 7;

/** The time in an anchor's object name (`2026-12-24T17-37-49-071Z.json`). */
function timeOfKey(key: string): number | null {
  const m = /(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.json$/.exec(key);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : null;
}

export class AuditAnchors {
  readonly client: S3Client | null;
  private busy = false;
  /** Whether the bucket reported S3 Object Lock as enabled (null: not asked yet). */
  bucketLocked: boolean | null = null;

  constructor(
    private db: Database,
    private signer: AuditSigner,
    readonly cfg: () => AnchorConfig,
    private log: { warn: (o: object, m: string) => void; error: (o: object, m: string) => void },
  ) {
    const t = cfg().target;
    this.client = t
      ? new S3Client({
          endpoint: t.endpoint,
          region: t.region,
          bucket: t.bucket,
          accessKeyId: t.accessKeyId,
          secretAccessKey: t.secretAccessKey,
          forcePathStyle: t.forcePathStyle,
        })
      : null;
  }

  get configured() {
    return !!this.client;
  }

  get location() {
    const t = this.cfg().target;
    return t ? `s3://${t.bucket}/${t.prefix}audit-anchors/ at ${new URL(t.endpoint).host}` : null;
  }

  private get prefix() {
    return `${this.cfg().target?.prefix ?? ''}audit-anchors/`;
  }

  async history(limit = 20, kind?: 'write' | 'check'): Promise<AnchorRecord[]> {
    const { rows } = await this.db.query(
      `SELECT id::text, created_at, kind, trigger, ok, object_key, admin_last_id::text, admin_hash,
              auth_last_pos::text, auth_hash, lock_mode, locked_until, detail, error
         FROM bauta.audit_anchors WHERE ($2::text IS NULL OR kind = $2) ORDER BY id DESC LIMIT $1`,
      [Math.max(1, Math.min(limit, 200)), kind ?? null],
    );
    return rows;
  }

  private async nextFor(kind: 'write' | 'check', sched: string | null): Promise<Date | null> {
    if (!this.configured || !sched) return null;
    const last = (
      await this.db.query(
        `SELECT created_at FROM bauta.audit_anchors WHERE kind = $1 AND trigger = 'scheduled' ORDER BY id DESC LIMIT 1`,
        [kind],
      )
    ).rows[0];
    return last ? nextRun(parseCron(sched), new Date(last.created_at)) : new Date();
  }

  nextWriteAt() {
    return this.nextFor('write', this.cfg().schedule);
  }
  nextCheckAt() {
    return this.nextFor('check', this.cfg().checkSchedule);
  }

  /** Check, then write, when due (call on one server). The check comes first: it reads the anchor before this one. */
  async tick(now?: Date) {
    if (this.busy || !this.configured) return;
    // The clock is read after the due time: one never run is due "now".
    const check = await this.nextCheckAt();
    if (check && (now ?? new Date()) >= check) await this.check('scheduled');
    const write = await this.nextWriteAt();
    if (write && (now ?? new Date()) >= write) await this.write('scheduled');
  }

  /** Ask the bucket whether S3 Object Lock is enabled on it. */
  async lockEnabled(): Promise<boolean> {
    try {
      const res = await this.client!.send('GET', '', { query: { 'object-lock': '' } });
      this.bucketLocked = /<ObjectLockEnabled>\s*Enabled\s*<\/ObjectLockEnabled>/.test(await res.text());
    } catch (e) {
      if (!(e instanceof S3Error) || (e.status !== 404 && e.code !== 'ObjectLockConfigurationNotFoundError')) throw e;
      this.bucketLocked = false;
    }
    return this.bucketLocked;
  }

  /** Anchors in the bucket, oldest first (their names sort by time). */
  async list(): Promise<string[]> {
    const keys: string[] = [];
    for await (const o of this.client!.list(this.prefix)) if (o.key.endsWith('.json')) keys.push(o.key);
    return keys.sort();
  }

  private async read(key: string): Promise<{ raw: Buffer; anchor: AnchorDoc; signature: string } | null> {
    const s = await this.client!.get(key);
    if (!s) return null;
    const parts: Buffer[] = [];
    for await (const c of s) parts.push(c as Buffer);
    const raw = Buffer.concat(parts);
    const j = JSON.parse(raw.toString('utf8')) as { anchor: AnchorDoc; signature: string };
    return { raw, anchor: j.anchor, signature: j.signature };
  }

  /** Sign both chain heads and write them to the locked bucket as a new object. */
  async write(trigger: 'scheduled' | 'manual'): Promise<AnchorRecord> {
    if (!this.client) throw new Error('Audit anchors are not configured (AUDIT_ANCHOR_S3_BUCKET)');
    if (this.busy) throw new Error('An audit anchor is already being written or checked');
    this.busy = true;
    const cfg = this.cfg();
    let rec: Partial<AnchorRecord> = {};
    let error: string | null = null;
    try {
      const head = await chainHead(this.db);
      const auth = (
        await this.db.query<{ last_pos: string; hash: string; base_pos: string; base_hash: string }>(
          `SELECT last_pos::text, hash, base_pos::text, base_hash FROM auth.audit_chain_head WHERE one`,
        )
      ).rows[0];
      const keys = await this.list();
      const prevKey = keys.at(-1);
      const prev = prevKey ? await this.read(prevKey).catch(() => null) : null;
      const created = new Date();
      const doc: AnchorDoc = {
        v: 1,
        kind: 'audit-anchor',
        created_at: created.toISOString(),
        admin: head?.entries
          ? {
              last_id: head.last_id,
              hash: head.hash,
              entries: head.entries,
              base_id: head.base_id,
              base_hash: head.base_hash,
            }
          : null,
        auth: auth && auth.last_pos !== '0' ? auth : null,
        previous: prev ? { key: prevKey!, sha256: createHash('sha256').update(prev.raw).digest('hex') } : null,
        key_id: this.signer.keyId,
        public_key: this.signer.publicKey,
      };
      const body = Buffer.from(JSON.stringify({ anchor: doc, signature: this.signer.signAnchor(doc) }, null, 2));
      // A name per write that sorts by time: never an overwrite.
      const key = `${this.prefix}${doc.created_at.replace(/[:.]/g, '-')}.json`;
      const until = new Date(created.getTime() + cfg.retainDays * DAY).toISOString();
      const locked = await this.lockEnabled();
      await this.client.send('PUT', key, {
        body,
        headers: {
          'content-type': 'application/json',
          'content-md5': createHash('md5').update(body).digest('base64'),
          'if-none-match': '*',
          ...(locked ? { 'x-amz-object-lock-mode': cfg.lockMode, 'x-amz-object-lock-retain-until-date': until } : {}),
        },
      });
      // Read it back: the bytes, and the retention the bucket actually applied.
      const back = await this.client.send('HEAD', key);
      const appliedMode = back.headers.get('x-amz-object-lock-mode');
      const appliedUntil = back.headers.get('x-amz-object-lock-retain-until-date');
      const again = await this.read(key);
      if (!again || !again.raw.equals(body))
        throw new Error('The anchor read back from the bucket is not what was written');
      rec = {
        object_key: key,
        admin_last_id: doc.admin?.last_id ?? null,
        admin_hash: doc.admin?.hash ?? null,
        auth_last_pos: doc.auth?.last_pos ?? null,
        auth_hash: doc.auth?.hash ?? null,
        lock_mode: appliedMode,
        locked_until: appliedUntil,
        detail: {
          bucket_object_lock: locked,
          previous: doc.previous?.key ?? null,
          bytes: body.length,
        },
      };
      if (!appliedMode)
        error = locked
          ? 'The bucket did not apply the retention: the anchor can be changed or deleted'
          : 'S3 Object Lock is not enabled on the bucket: anchors written to it can be changed or deleted';
    } catch (e) {
      error = (e as Error).message;
      this.log.error({ err: e }, 'audit anchor: write failed');
    } finally {
      this.busy = false;
    }
    const ok = !error && !!rec.lock_mode;
    const { rows } = await this.db.query(
      `INSERT INTO bauta.audit_anchors (kind, trigger, ok, object_key, admin_last_id, admin_hash, auth_last_pos,
                                        auth_hash, lock_mode, locked_until, detail, error)
       VALUES ('write', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id::text`,
      [
        trigger,
        ok,
        rec.object_key ?? null,
        rec.admin_last_id ?? null,
        rec.admin_hash ?? null,
        rec.auth_last_pos ?? null,
        rec.auth_hash ?? null,
        rec.lock_mode ?? null,
        rec.locked_until ?? null,
        JSON.stringify(rec.detail ?? {}),
        error,
      ],
    );
    return (await this.history(1, 'write')).find((r) => r.id === rows[0].id)!;
  }

  private async checkRecent(older: string[], problems: CheckProblem[], detail: Record<string, unknown>) {
    const since = Date.now() - RECENT_DAYS * DAY;
    const recent = older.filter((k) => (timeOfKey(k) ?? 0) >= since);
    const admin = new Map<string, { hash: string; at: string }>();
    const auth = new Map<string, { hash: string; at: string }>();
    for (const k of recent) {
      const a = await this.read(k).catch(() => null);
      if (!a || a.anchor?.kind !== 'audit-anchor') {
        problems.push({ what: 'anchor', detail: `${k} could not be read as an audit anchor` });
        continue;
      }
      if (!verifyAnchorSignature(a.anchor, a.signature, a.anchor.public_key)) {
        problems.push({ what: 'anchor', detail: `${k}: the signature does not match its contents` });
        continue;
      }
      if (a.anchor.admin) admin.set(a.anchor.admin.last_id, { hash: a.anchor.admin.hash, at: a.anchor.created_at });
      if (a.anchor.auth) auth.set(a.anchor.auth.last_pos, { hash: a.anchor.auth.hash, at: a.anchor.created_at });
    }
    detail.recent_checked = recent.length;
    const compare = async (
      what: 'admin' | 'auth',
      kept: Map<string, { hash: string; at: string }>,
      sql: string,
      base: string,
    ) => {
      if (!kept.size) return;
      const { rows } = await this.db.query<{ k: string; hash: string }>(sql, [[...kept.keys()]]);
      const now = new Map(rows.map((r) => [r.k, r.hash]));
      for (const [k, v] of kept) {
        const h = now.get(k);
        if (h === undefined && BigInt(k) <= BigInt(base)) continue; // pruned into archives
        if (h === undefined)
          problems.push({ what, detail: `${k}, anchored on ${v.at}, is no longer there: entries were removed` });
        else if (h !== v.hash)
          problems.push({ what, detail: `${k} no longer has the hash anchored on ${v.at}: the history was rebuilt` });
      }
    };
    const head = await chainHead(this.db);
    await compare(
      'admin',
      admin,
      `SELECT id::text AS k, hash FROM bauta.audit_log WHERE id = ANY($1::bigint[])`,
      head?.base_id ?? '0',
    );
    const authBase =
      (await this.db.query(`SELECT base_pos::text AS b FROM auth.audit_chain_head WHERE one`)).rows[0]?.b ?? '0';
    await compare(
      'auth',
      auth,
      `SELECT chain_pos::text AS k, hash FROM auth.audit_log_entries WHERE chain_pos = ANY($1::bigint[])`,
      authBase,
    );
  }

  /**
   * Read the newest anchor back from the bucket, check its signature and its link to the one
   * before it, and check both chains against it.
   */
  async check(trigger: 'scheduled' | 'manual'): Promise<AnchorRecord> {
    if (!this.client) throw new Error('Audit anchors are not configured (AUDIT_ANCHOR_S3_BUCKET)');
    if (this.busy) throw new Error('An audit anchor is already being written or checked');
    this.busy = true;
    const problems: CheckProblem[] = [];
    let error: string | null = null;
    let key: string | null = null;
    let doc: AnchorDoc | null = null;
    const detail: Record<string, unknown> = {};
    try {
      const keys = await this.list();
      detail.anchors = keys.length;
      key = keys.at(-1) ?? null;
      if (key) {
        const a = await this.read(key);
        if (!a) throw new Error(`The anchor ${key} could not be read`);
        doc = a.anchor;
        if (doc?.kind !== 'audit-anchor' || doc.v !== 1) throw new Error(`${key} is not an audit anchor`);
        if (!verifyAnchorSignature(doc, a.signature, doc.public_key))
          problems.push({ what: 'anchor', detail: `${key}: the signature does not match its contents` });
        detail.key_current = doc.public_key === this.signer.publicKey;
        if (!detail.key_current)
          detail.key_note = 'Signed with an earlier audit signing key (the JWT secret was rotated since)';
        // The link to the previous anchor: a removed anchor breaks it (unless retention ran out).
        if (doc.previous) {
          const p = await this.read(doc.previous.key).catch(() => null);
          if (!p) detail.previous = 'not in the bucket any more (past its retention?)';
          else if (createHash('sha256').update(p.raw).digest('hex') !== doc.previous.sha256)
            problems.push({ what: 'anchor', detail: `${doc.previous.key} is not the anchor ${key} links to` });
          else detail.previous = 'links up';
        }
        const head = (await this.client.send('HEAD', key)).headers;
        detail.lock_mode = head.get('x-amz-object-lock-mode');
        if (!detail.lock_mode) problems.push({ what: 'lock', detail: `${key} has no Object Lock retention` });

        // The admin audit log.
        if (doc.admin) {
          const r = await verifyChain(this.db, { anchor: { id: doc.admin.last_id, hash: doc.admin.hash } });
          detail.admin_checked = r.checked;
          const base = r.head?.base_id ?? '0';
          if (!r.ok && r.broken) problems.push({ what: 'admin', detail: `the chain is broken: ${r.broken.reason}` });
          if (r.anchor && !r.anchor.ok)
            problems.push({
              what: 'admin',
              detail: `entry ${doc.admin.last_id} no longer has the hash anchored on ${doc.created_at}: the chain was rebuilt`,
            });
          else if (!r.anchor) {
            if (BigInt(doc.admin.last_id) <= BigInt(base)) detail.admin_anchor = 'pruned into signed archives';
            else
              problems.push({
                what: 'admin',
                detail: `entry ${doc.admin.last_id}, anchored on ${doc.created_at}, is no longer in the chain: entries were removed`,
              });
          }
        }
        // The auth audit trail.
        if (doc.auth) {
          const r = await verifyAuthAudit(this.db, { anchor: { pos: doc.auth.last_pos, hash: doc.auth.hash } });
          detail.auth_checked = r.entries;
          if (!r.ok && r.problem) problems.push({ what: 'auth', detail: `the chain is broken: ${r.problem.reason}` });
          if (r.anchor && !r.anchor.ok)
            problems.push({
              what: 'auth',
              detail: `position ${doc.auth.last_pos} no longer has the hash anchored on ${doc.created_at}: the trail was rebuilt`,
            });
          else if (!r.anchor && r.ok) {
            if (BigInt(doc.auth.last_pos) <= BigInt(r.base.pos)) detail.auth_anchor = 'pruned';
            else
              problems.push({
                what: 'auth',
                detail: `position ${doc.auth.last_pos}, anchored on ${doc.created_at}, is no longer in the trail: entries were removed`,
              });
          }
        }
        // Every other anchor of the last RECENT_DAYS too: a rebuilt chain followed by a newer anchor
        // (signed by someone who also holds the JWT secret) still fails against the older ones,
        // which are locked. One lookup per chain, not a walk.
        await this.checkRecent(keys.slice(0, -1), problems, detail);
      }
      detail.problems = problems;
    } catch (e) {
      error = (e as Error).message;
      this.log.error({ err: e }, 'audit anchor: check failed');
    } finally {
      this.busy = false;
    }
    if (problems.length) this.log.error({ problems }, 'audit anchor: the audit chains do not match the anchor');
    const ok = error ? null : key ? problems.length === 0 : null;
    const { rows } = await this.db.query(
      `INSERT INTO bauta.audit_anchors (kind, trigger, ok, object_key, admin_last_id, admin_hash, auth_last_pos,
                                        auth_hash, detail, error)
       VALUES ('check', $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text`,
      [
        trigger,
        ok,
        key,
        doc?.admin?.last_id ?? null,
        doc?.admin?.hash ?? null,
        doc?.auth?.last_pos ?? null,
        doc?.auth?.hash ?? null,
        JSON.stringify(detail),
        error ?? (key ? null : 'No anchor in the bucket yet'),
      ],
    );
    return (await this.history(1, 'check')).find((r) => r.id === rows[0].id)!;
  }
}
