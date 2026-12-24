import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ident } from '../db/index.js';
import { nextRun, parseCron } from '../functions/cron.js';
import { ApiError } from '../rest/query.js';
import { post, validateWebhookUrl } from '../webhooks/index.js';

/**
 * Workflows (transformation plan, phase E3). A workflow is one trigger and ordered steps:
 *
 * - triggers: `manual` (Studio, the API or the CLI), `schedule` (a cron expression), `database`
 *   (rows inserted, updated or deleted in a table, queued in the same transaction) and `queue` (each
 *   message of a pgmq queue, deleted once its run has succeeded; a run that fails for good moves it
 *   to the trigger's dead-letter queue, `<queue>_dlq` unless set otherwise);
 * - steps: `function` (an Edge Function), `sql` (a statement as the database owner, with the context
 *   as $1), `http` (a POST to an address outside the server's network) and `queue` (send a message).
 *
 * Each step gets the same context: `{ trigger, input, previous, steps: { <name>: output } }`. A run
 * that fails is tried again from the step that failed, up to the workflow's attempts, with backoff.
 * Any number of servers can run workflows: runs are claimed with a lease and SKIP LOCKED.
 */

export type Trigger =
  | { type: 'manual' }
  | { type: 'schedule'; cron: string }
  | { type: 'database'; table: string; events: string[] }
  | {
      type: 'queue';
      queue: string;
      /** Where a message goes when its run fails for good; null deletes it. */
      dead_letter_queue?: string | null;
    };

export type Step =
  | { name: string; type: 'function'; function: string }
  | { name: string; type: 'sql'; query: string }
  | { name: string; type: 'http'; url: string; headers?: Record<string, string> }
  | { name: string; type: 'queue'; queue: string };

interface StepResult {
  name: string;
  type: string;
  status: 'succeeded' | 'failed';
  ms: number;
  output?: unknown;
  error?: string;
}

interface RunRow {
  id: string;
  workflow_id: string;
  trigger: string;
  input: unknown;
  attempt: number;
  steps: StepResult[];
  queue_msg_id: string | null;
  name: string;
  wf_steps: Step[];
  wf_trigger: Trigger;
  max_attempts: number;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const EVENTS = ['INSERT', 'UPDATE', 'DELETE'];
const MAX_STEPS = 20;
const LEASE_SECONDS = 300;
const OUTPUT_LIMIT = 16_384;

/** Keep a step's output small enough to store with the run. */
function clip(v: unknown): unknown {
  const s = JSON.stringify(v ?? null);
  if (s.length <= OUTPUT_LIMIT) return v ?? null;
  return { truncated: true, bytes: s.length, start: s.slice(0, 2000) };
}

/** Check a workflow's trigger and steps. Returns them normalised. */
export async function validateWorkflow(
  ctx: Ctx,
  t: unknown,
  s: unknown,
  opts: { allowPrivate: boolean; production: boolean },
): Promise<{ trigger: Trigger; steps: Step[] }> {
  if (!t || typeof t !== 'object') throw new ApiError(400, 'trigger must be an object with a type');
  const tr = t as Record<string, unknown>;
  let trigger: Trigger;
  switch (tr.type) {
    case 'manual':
      trigger = { type: 'manual' };
      break;
    case 'schedule': {
      const cron = String(tr.cron ?? '');
      try {
        parseCron(cron);
      } catch (e) {
        throw new ApiError(400, `trigger.cron: ${(e as Error).message}`);
      }
      trigger = { type: 'schedule', cron };
      break;
    }
    case 'database': {
      const table = await ctx.schema.table(String(tr.table ?? ''));
      if (!table || table.kind !== 'table') throw new ApiError(400, `Unknown table "${String(tr.table)}"`);
      const events = Array.isArray(tr.events) ? [...new Set(tr.events.map((e) => String(e).toUpperCase()))] : [];
      if (!events.length || events.some((e) => !EVENTS.includes(e)))
        throw new ApiError(400, 'trigger.events must be a non-empty subset of INSERT, UPDATE, DELETE');
      trigger = { type: 'database', table: table.name, events };
      break;
    }
    case 'queue': {
      const queue = String(tr.queue ?? '');
      if (!/^[a-z_][a-z0-9_]{0,46}$/.test(queue)) throw new ApiError(400, 'trigger.queue must be a queue name');
      // Failed messages are kept: in <queue>_dlq by default, in another queue, or deleted (false).
      const given = tr.dead_letter_queue;
      let dlq: string | null;
      if (given === false || given === null) dlq = null;
      else if (given === undefined) {
        dlq = `${queue}_dlq`;
        if (dlq.length > 47)
          throw new ApiError(
            400,
            'trigger.queue is too long for the default dead-letter queue: set trigger.dead_letter_queue',
          );
      } else {
        dlq = String(given);
        if (!/^[a-z_][a-z0-9_]{0,46}$/.test(dlq))
          throw new ApiError(400, 'trigger.dead_letter_queue must be a queue name, or false to delete failed messages');
      }
      if (dlq === queue) throw new ApiError(400, 'trigger.dead_letter_queue must differ from trigger.queue');
      trigger = { type: 'queue', queue, dead_letter_queue: dlq };
      break;
    }
    default:
      throw new ApiError(400, 'trigger.type must be manual, schedule, database or queue');
  }
  if (!Array.isArray(s) || !s.length) throw new ApiError(400, 'steps must be a non-empty list');
  if (s.length > MAX_STEPS) throw new ApiError(400, `A workflow has at most ${MAX_STEPS} steps`);
  const names = new Set<string>();
  const steps: Step[] = s.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new ApiError(400, `steps[${i}] must be an object`);
    const st = raw as Record<string, unknown>;
    const name = String(st.name ?? `step${i + 1}`);
    if (!NAME.test(name)) throw new ApiError(400, `steps[${i}].name must match ${NAME.source}`);
    if (names.has(name)) throw new ApiError(400, `Two steps are named ${name}`);
    names.add(name);
    switch (st.type) {
      case 'function': {
        const fn = String(st.function ?? '');
        if (!NAME.test(fn)) throw new ApiError(400, `steps[${i}].function must be a function name`);
        return { name, type: 'function', function: fn };
      }
      case 'sql': {
        const query = String(st.query ?? '').trim();
        if (!query) throw new ApiError(400, `steps[${i}].query is empty`);
        if (query.length > 20_000) throw new ApiError(400, `steps[${i}].query is too long`);
        return { name, type: 'sql', query };
      }
      case 'http': {
        const url = validateWebhookUrl(st.url, opts.allowPrivate, opts.production);
        const headers: Record<string, string> = {};
        if (st.headers !== undefined) {
          if (!st.headers || typeof st.headers !== 'object' || Array.isArray(st.headers))
            throw new ApiError(400, `steps[${i}].headers must be an object`);
          for (const [k, v] of Object.entries(st.headers)) {
            if (!/^[A-Za-z0-9-]{1,64}$/.test(k) || /^(host|content-length|content-type)$/i.test(k))
              throw new ApiError(400, `steps[${i}].headers: ${k} can't be set`);
            headers[k] = String(v);
          }
        }
        return { name, type: 'http', url, ...(Object.keys(headers).length && { headers }) };
      }
      case 'queue': {
        const queue = String(st.queue ?? '');
        if (!/^[a-z_][a-z0-9_]{0,46}$/.test(queue)) throw new ApiError(400, `steps[${i}].queue must be a queue name`);
        return { name, type: 'queue', queue };
      }
      default:
        throw new ApiError(400, `steps[${i}].type must be function, sql, http or queue`);
    }
  });
  return { trigger, steps };
}

/** HTTP step headers often hold tokens: they are never shown, only replaced. */
export const HIDDEN = '••••••••';
const masked = (steps: Step[]) =>
  steps.map((st) =>
    st.type === 'http' && st.headers
      ? { ...st, headers: Object.fromEntries(Object.keys(st.headers).map((k) => [k, HIDDEN])) }
      : st,
  );
/** A header sent back as HIDDEN (e.g. from Studio's edit form) keeps its stored value. */
function keepHidden(steps: Step[], before: Step[]): Step[] {
  return steps.map((st) => {
    if (st.type !== 'http' || !st.headers) return st;
    const old = before.find((b) => b.name === st.name && b.type === 'http') as
      Extract<Step, { type: 'http' }> | undefined;
    const headers = Object.fromEntries(
      Object.entries(st.headers).flatMap(([k, v]) =>
        v === HIDDEN ? (old?.headers?.[k] !== undefined ? [[k, old.headers[k]]] : []) : [[k, v]],
      ),
    );
    return { ...st, headers };
  });
}
const shown = <T extends { steps?: unknown }>(w: T): T => ({ ...w, steps: masked((w.steps ?? []) as Step[]) });

const triggerName = (id: string) => `bauta_workflow_${id.replace(/-/g, '').slice(0, 16)}`;

export class WorkflowEngine {
  private timer?: NodeJS.Timeout;
  private running = false;
  private inflight = new Set<Promise<unknown>>();

  constructor(
    private ctx: Ctx,
    /** Calls an Edge Function with the service role (through the server, so it is logged as usual). */
    private callFunction: (
      name: string,
      body: unknown,
      headers?: Record<string, string>,
    ) => Promise<{ status: number; body: string }>,
    private allowPrivate: boolean,
  ) {}

  start(intervalMs = 5_000) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.inflight]);
  }

  /** Start what is due now, without waiting for the timer (after a manual run). */
  kick() {
    void this.tick();
  }

  /** Make a database trigger match the workflow (or remove it). */
  async syncTrigger(w: { id: string; trigger: Trigger; enabled: boolean }) {
    const db = this.ctx.db;
    // Found by its name, wherever it is: a table renamed since keeps the trigger, and a trigger left
    // behind would make every write to that table fail once the workflow is gone.
    const { rows } = await db.query<{ schema: string; table: string }>(
      `SELECT n.nspname AS schema, c.relname AS table FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE t.tgname = $1 AND NOT t.tgisinternal`,
      [triggerName(w.id)],
    );
    for (const t of rows)
      await db.query(`DROP TRIGGER IF EXISTS ${ident(triggerName(w.id))} ON ${ident(t.schema)}.${ident(t.table)}`);
    if (w.enabled && w.trigger.type === 'database') {
      const table = await this.ctx.schema.table(w.trigger.table);
      if (!table) throw new ApiError(400, `Unknown table "${w.trigger.table}"`);
      await db.query(
        `CREATE TRIGGER ${ident(triggerName(w.id))} AFTER ${w.trigger.events.join(' OR ')}
           ON ${ident(table.schema)}.${ident(table.name)}
           FOR EACH ROW EXECUTE FUNCTION bauta.enqueue_workflow_run('${w.id}')`,
      );
    }
  }

  /** Claim and start everything that is due. Returns how many runs were started. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      await this.schedules();
      await this.queues();
      const runs = await this.claim();
      for (const r of runs) {
        const p = this.execute(r)
          .catch((e) => this.ctx.log.warn({ err: e, run: r.id }, 'workflow run failed to record'))
          .finally(() => this.inflight.delete(p));
        this.inflight.add(p);
      }
      return runs.length;
    } catch (e) {
      this.ctx.log.warn({ err: e }, 'workflow tick failed');
      return 0;
    } finally {
      this.running = false;
    }
  }

  /** Scheduled workflows that are due get a run, and move to their next time, in one transaction. */
  private async schedules() {
    const client = await this.ctx.db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: string; trigger: Trigger; next_run_at: Date | null }>(
        `SELECT id, trigger, next_run_at FROM bauta.workflows
          WHERE enabled AND trigger->>'type' = 'schedule' AND (next_run_at IS NULL OR next_run_at <= now())
          FOR UPDATE SKIP LOCKED LIMIT 50`,
      );
      const now = (await client.query<{ t: Date }>(`SELECT now() AS t`)).rows[0].t;
      for (const w of rows) {
        if (w.trigger.type !== 'schedule') continue;
        let next: Date | null = null;
        try {
          next = nextRun(parseCron(w.trigger.cron), now);
        } catch {
          /* checked on write */
        }
        await client.query(`UPDATE bauta.workflows SET next_run_at = $2, enabled = $3 WHERE id = $1`, [
          w.id,
          next,
          next !== null,
        ]);
        // The first time only sets the next run: a new schedule doesn't run at once.
        if (w.next_run_at)
          await client.query(
            `INSERT INTO bauta.workflow_runs (workflow_id, trigger, input) VALUES ($1, 'schedule', $2)`,
            [w.id, JSON.stringify({ scheduled_for: w.next_run_at })],
          );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  /** Queue-triggered workflows: each message becomes a run (once), hidden while it runs. */
  private async queues() {
    const { rows } = await this.ctx.db.query<{ id: string; queue: string }>(
      `SELECT id, trigger->>'queue' AS queue FROM bauta.workflows WHERE enabled AND trigger->>'type' = 'queue'`,
    );
    if (!rows.length) return;
    const has = await this.ctx.db.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'pgmq'`);
    if (!has.rowCount) return;
    for (const w of rows) {
      try {
        const msgs = await this.ctx.db.query<{ msg_id: string; message: unknown }>(
          `SELECT msg_id, message FROM pgmq.read($1, $2, 10)`,
          [w.queue, LEASE_SECONDS * 4],
        );
        for (const m of msgs.rows)
          await this.ctx.db.query(
            `INSERT INTO bauta.workflow_runs (workflow_id, trigger, input, queue_msg_id) VALUES ($1, 'queue', $2, $3)
             ON CONFLICT DO NOTHING`,
            [w.id, JSON.stringify({ queue: w.queue, msg_id: Number(m.msg_id), message: m.message }), m.msg_id],
          );
      } catch (e) {
        this.ctx.log.warn({ err: e, queue: w.queue }, 'workflow queue read failed');
      }
    }
  }

  /** Pending runs that are due, and running ones whose server stopped (their lease ran out). */
  private async claim(): Promise<RunRow[]> {
    const { rows } = await this.ctx.db.query<RunRow>(
      `UPDATE bauta.workflow_runs r
          SET status = 'running', attempt = r.attempt + 1, started_at = coalesce(r.started_at, now()),
              lease_until = now() + make_interval(secs => ${LEASE_SECONDS})
         FROM bauta.workflows w
        WHERE w.id = r.workflow_id AND r.id IN (
              SELECT id FROM bauta.workflow_runs
               WHERE (status = 'pending' AND available_at <= now()) OR (status = 'running' AND lease_until < now())
               ORDER BY available_at LIMIT 10 FOR UPDATE SKIP LOCKED)
       RETURNING r.id, r.workflow_id, r.trigger, r.input, r.attempt, r.steps, r.queue_msg_id::text,
                 w.name, w.steps AS wf_steps, w.trigger AS wf_trigger, w.max_attempts`,
    );
    return rows;
  }

  /** Change a run only while this attempt still holds it (false: another server took it over). */
  private async update(r: RunRow, sets: string, params: unknown[]) {
    const res = await this.ctx.db.query(
      `UPDATE bauta.workflow_runs SET ${sets} WHERE id = $1 AND attempt = $2 AND status = 'running'`,
      [r.id, r.attempt, ...params],
    );
    return (res.rowCount ?? 0) > 0;
  }

  private async execute(r: RunRow) {
    // Taken over after its server stopped, with no attempts left: it ends here.
    if (r.attempt > r.max_attempts) {
      await this.update(r, `status = 'failed', error = $3, finished_at = now(), lease_until = NULL`, [
        'The server running it stopped and no attempts are left',
      ]);
      await this.finishQueueMessage(r);
      return;
    }
    // Keep the lease while the run is going, however long its steps take.
    const heartbeat = setInterval(
      () => {
        void this.update(r, `lease_until = now() + make_interval(secs => ${LEASE_SECONDS})`, []).catch(() => {});
      },
      (LEASE_SECONDS * 1000) / 5,
    );
    heartbeat.unref();
    try {
      await this.runSteps(r);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async runSteps(r: RunRow) {
    // Steps that already succeeded (on an earlier attempt) are kept, and the run goes on after them.
    const done = r.steps.filter((s) => s.status === 'succeeded');
    const outputs: Record<string, unknown> = Object.fromEntries(done.map((s) => [s.name, s.output]));
    let previous: unknown = done.length ? done[done.length - 1].output : r.input;
    const results: StepResult[] = [...done];
    for (const step of r.wf_steps.slice(done.length)) {
      const context = {
        trigger: r.trigger,
        input: r.input,
        previous,
        steps: outputs,
        run: { id: r.id, attempt: r.attempt },
      };
      const started = performance.now();
      try {
        // The same key on every attempt of this step in this run (M2.7): the receiver can tell a
        // retry from new work, so a step that succeeded there but failed here isn't done twice.
        const output = clip(await this.step(step, context, { key: `${r.id}:${step.name}`, attempt: r.attempt }));
        results.push({
          name: step.name,
          type: step.type,
          status: 'succeeded',
          ms: Math.round(performance.now() - started),
          output,
        });
        outputs[step.name] = output;
        previous = output;
        // Lost the run to another server (this one was too slow to renew its lease): stop.
        if (
          !(await this.update(r, `steps = $3, lease_until = now() + make_interval(secs => ${LEASE_SECONDS})`, [
            JSON.stringify(results),
          ]))
        )
          return;
      } catch (e) {
        const error = (e as Error).message.slice(0, 2000);
        results.push({
          name: step.name,
          type: step.type,
          status: 'failed',
          ms: Math.round(performance.now() - started),
          error,
        });
        const final = r.attempt >= r.max_attempts;
        const recorded = await this.update(
          r,
          `steps = $3, error = $4, status = $5, lease_until = NULL,
           available_at = now() + make_interval(secs => $6), finished_at = CASE WHEN $5 = 'failed' THEN now() END`,
          [JSON.stringify(results), `${step.name}: ${error}`, final ? 'failed' : 'pending', 10 * 2 ** (r.attempt - 1)],
        );
        if (recorded && final) {
          await this.finishQueueMessage(r, `${step.name}: ${error}`);
          this.ctx.log.warn({ workflow: r.name, run: r.id, step: step.name, error }, 'workflow run failed');
        }
        return;
      }
    }
    if (await this.update(r, `status = 'succeeded', error = NULL, finished_at = now(), lease_until = NULL`, []))
      await this.finishQueueMessage(r);
  }

  /**
   * A queue message is deleted once its run has succeeded. When the run failed for good, it moves to
   * the dead-letter queue with what went wrong (one statement: never lost, never in both queues).
   * Workflows made before dead-letter queues have none set, and get the default.
   */
  private async finishQueueMessage(r: RunRow, failure?: string) {
    const t = r.wf_trigger;
    if (!r.queue_msg_id || t.type !== 'queue') return;
    const dlq =
      t.dead_letter_queue === undefined
        ? `${t.queue}_dlq`.length <= 47
          ? `${t.queue}_dlq`
          : null
        : t.dead_letter_queue;
    try {
      if (failure && dlq) {
        await this.ctx.db.query(`SELECT pgmq.create($1)`, [dlq]);
        const message = (r.input as { message?: unknown } | null)?.message ?? null;
        await this.ctx.db.query(
          `SELECT pgmq.send($1, jsonb_build_object('message', $3::jsonb, 'queue', $2::text, 'msg_id', $4::bigint,
                    'workflow', $5::text, 'run_id', $6::text, 'error', $7::text, 'failed_at', now())),
                  pgmq.delete($2, $4::bigint)`,
          [dlq, t.queue, JSON.stringify(message), r.queue_msg_id, r.name, r.id, failure],
        );
        return;
      }
      await this.ctx.db.query(`SELECT pgmq.delete($1, $2::bigint)`, [t.queue, r.queue_msg_id]);
    } catch (e) {
      // Left in its queue, the message isn't run again (one run per message): it stays to be looked at.
      this.ctx.log.warn(
        { err: e, queue: t.queue, dead_letter_queue: dlq },
        'workflow could not finish its queue message',
      );
    }
  }

  private async step(step: Step, context: unknown, idem: { key: string; attempt: number }): Promise<unknown> {
    switch (step.type) {
      case 'function': {
        // The attempt is in the context (run.attempt); x-bauta-* headers are the platform's own and
        // are not passed on through the public functions route.
        const res = await this.callFunction(step.function, context, { 'idempotency-key': idem.key });
        let body: unknown = res.body;
        try {
          body = JSON.parse(res.body);
        } catch {
          /* text */
        }
        if (res.status >= 400) throw new Error(`HTTP ${res.status}: ${String(res.body).slice(0, 300)}`);
        return body;
      }
      case 'sql': {
        const client = await this.ctx.db.pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`SET LOCAL statement_timeout = '30s'`);
          const r = await client.query({
            text: step.query,
            values: step.query.includes('$1') ? [JSON.stringify(context)] : [],
          });
          await client.query('COMMIT');
          return { rows: (r.rows ?? []).slice(0, 100), row_count: r.rowCount };
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      }
      case 'http': {
        const r = await post(
          step.url,
          JSON.stringify(context),
          {
            'user-agent': 'Bauta-Workflows',
            ...step.headers,
            // As webhooks and replication send it: the same on every attempt of this step in this run.
            'x-bauta-idempotency-key': idem.key,
            'x-bauta-attempt': String(idem.attempt),
          },
          this.allowPrivate,
          15_000,
        );
        if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
        return { status: r.status };
      }
      case 'queue': {
        const r = await this.ctx.db.query<{ id: string }>(`SELECT pgmq.send($1, $2::jsonb) AS id`, [
          step.queue,
          JSON.stringify(context),
        ]);
        return { msg_id: Number(r.rows[0].id) };
      }
    }
  }
}

/** /admin/v1/workflows: workflows, their runs, and running one by hand. */
export function workflowRoutes(app: FastifyInstance, ctx: Ctx, engine: WorkflowEngine, allowPrivate: boolean) {
  const db = ctx.db;
  const production = ctx.cfg.env === 'production';
  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await db.query(sql, params)).rows as T[];

  const get = async (id: string) => {
    const w = (await q(`SELECT * FROM bauta.workflows WHERE id::text = $1 OR name = $1`, [id]))[0];
    if (!w) throw new ApiError(404, 'Workflow not found', 'not_found');
    return w as Record<string, unknown> & { id: string; trigger: Trigger; steps: Step[]; enabled: boolean };
  };
  /** SQL steps run as the database owner: only someone who may run any SQL can add or change them. */
  const checkSql = (req: { adminActor?: { permissions: ReadonlySet<string> } }, steps: Step[]) => {
    if (steps.some((s) => s.type === 'sql') && req.adminActor && !req.adminActor.permissions.has('sql:owner'))
      throw new ApiError(403, 'SQL steps need the sql:owner permission', 'forbidden');
  };

  app.get('/admin/v1/workflows', async (req) => {
    await requireService(ctx, req);
    return {
      workflows: await q(
        `SELECT w.*,
                (SELECT jsonb_build_object('id', r.id, 'status', r.status, 'created_at', r.created_at, 'error', r.error)
                   FROM bauta.workflow_runs r WHERE r.workflow_id = w.id ORDER BY r.created_at DESC LIMIT 1) AS last_run,
                (SELECT jsonb_object_agg(status, n) FROM (
                   SELECT status, count(*)::int AS n FROM bauta.workflow_runs r
                    WHERE r.workflow_id = w.id AND r.created_at > now() - interval '24 hours' GROUP BY status) s) AS day
           FROM bauta.workflows w ORDER BY w.name`,
      ).then((rows) => rows.map(shown)),
    };
  });

  app.post('/admin/v1/workflows', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = String(b.name ?? '');
    if (!NAME.test(name)) throw new ApiError(400, `name must match ${NAME.source}`);
    const v = await validateWorkflow(ctx, b.trigger, b.steps, { allowPrivate, production });
    checkSql(req, v.steps);
    const attempts = b.max_attempts === undefined ? 3 : Number(b.max_attempts);
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10)
      throw new ApiError(400, 'max_attempts must be 1 to 10');
    const by = req.adminActor?.label ?? String(admin.role);
    const w = (
      await q(
        `INSERT INTO bauta.workflows (name, description, trigger, steps, enabled, max_attempts, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          name,
          String(b.description ?? '').slice(0, 500),
          JSON.stringify(v.trigger),
          JSON.stringify(v.steps),
          b.enabled !== false,
          attempts,
          by,
        ],
      ).catch((e) => {
        if ((e as { code?: string }).code === '23505')
          throw new ApiError(409, `A workflow named ${name} exists`, 'conflict');
        throw e;
      })
    )[0] as { id: string; enabled: boolean };
    await engine.syncTrigger({ id: w.id, trigger: v.trigger, enabled: w.enabled });
    await audit(ctx, req, admin, 'workflow.create', name, { trigger: v.trigger.type, steps: v.steps.length });
    reply.code(201);
    return shown(w as { id: string; steps?: unknown });
  });

  app.get('/admin/v1/workflows/:id', async (req) => {
    await requireService(ctx, req);
    const w = await get((req.params as { id: string }).id);
    const runs = await q(
      `SELECT id, trigger, status, attempt, steps, error, created_at, started_at, finished_at
         FROM bauta.workflow_runs WHERE workflow_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [w.id],
    );
    return { ...shown(w), runs };
  });

  app.patch('/admin/v1/workflows/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const cur = await get((req.params as { id: string }).id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const v =
      b.trigger !== undefined || b.steps !== undefined
        ? await validateWorkflow(ctx, b.trigger ?? cur.trigger, b.steps ?? cur.steps, { allowPrivate, production })
        : { trigger: cur.trigger, steps: cur.steps };
    v.steps = keepHidden(v.steps, cur.steps);
    // Steps sent back unchanged (Studio's form always sends them) don't need sql:write again.
    if (JSON.stringify(v.steps) !== JSON.stringify(cur.steps)) checkSql(req, v.steps);
    const enabled = b.enabled === undefined ? cur.enabled : b.enabled === true;
    const attempts = b.max_attempts === undefined ? Number(cur.max_attempts) : Number(b.max_attempts);
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10)
      throw new ApiError(400, 'max_attempts must be 1 to 10');
    const scheduleChanged = JSON.stringify(v.trigger) !== JSON.stringify(cur.trigger);
    const w = (
      await q(
        `UPDATE bauta.workflows SET trigger = $2, steps = $3, enabled = $4, max_attempts = $5,
                description = coalesce($6, description), updated_at = now(),
                next_run_at = CASE WHEN $7 THEN NULL ELSE next_run_at END
          WHERE id = $1 RETURNING *`,
        [
          cur.id,
          JSON.stringify(v.trigger),
          JSON.stringify(v.steps),
          enabled,
          attempts,
          b.description === undefined ? null : String(b.description).slice(0, 500),
          scheduleChanged,
        ],
      )
    )[0];
    await engine.syncTrigger({ id: cur.id, trigger: v.trigger, enabled });
    await audit(ctx, req, admin, 'workflow.update', String(cur.name), { fields: Object.keys(b) });
    return shown(w as { steps?: unknown });
  });

  app.delete('/admin/v1/workflows/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const cur = await get((req.params as { id: string }).id);
    await engine.syncTrigger({ id: cur.id, trigger: { type: 'manual' }, enabled: false });
    await db.query(`DELETE FROM bauta.workflows WHERE id = $1`, [cur.id]);
    await audit(ctx, req, admin, 'workflow.delete', String(cur.name));
    reply.code(204);
  });

  app.post('/admin/v1/workflows/:id/run', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const w = await get((req.params as { id: string }).id);
    const input = ((req.body ?? {}) as { input?: unknown }).input ?? null;
    const run = (
      await q(`INSERT INTO bauta.workflow_runs (workflow_id, trigger, input) VALUES ($1, 'manual', $2) RETURNING *`, [
        w.id,
        JSON.stringify(input),
      ])
    )[0];
    await audit(ctx, req, admin, 'workflow.run', String(w.name));
    engine.kick();
    reply.code(202);
    return run;
  });

  app.get('/admin/v1/workflows/runs/:run', async (req) => {
    await requireService(ctx, req);
    const r = (
      await q(`SELECT * FROM bauta.workflow_runs WHERE id::text = $1`, [(req.params as { run: string }).run])
    )[0];
    if (!r) throw new ApiError(404, 'Run not found', 'not_found');
    return r;
  });

  /** A failed run, again from the step that failed. */
  app.post('/admin/v1/workflows/runs/:run/retry', async (req) => {
    const admin = await requireService(ctx, req);
    const r = (
      await q(
        `UPDATE bauta.workflow_runs SET status = 'pending', attempt = 0, available_at = now(), finished_at = NULL
          WHERE id::text = $1 AND status = 'failed' RETURNING *`,
        [(req.params as { run: string }).run],
      )
    )[0];
    if (!r) throw new ApiError(409, 'Only a failed run can be tried again', 'conflict');
    await audit(ctx, req, admin, 'workflow.retry', String(r.id));
    engine.kick();
    return r;
  });
}
