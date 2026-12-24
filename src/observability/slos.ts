import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { LATENCY_BUCKETS } from './telemetry.js';
import { dropOldPartitions, ensureDayPartitions } from './partitions.js';

/**
 * Service level objectives (M3.1). An SLO says what share of requests must be good over a rolling
 * window: not a server error (availability), or answered within a latency bound (latency). Both
 * are measured from bauta.request_stats, the per-minute request counts and latency histogram every
 * server writes, so an SLO covers every server and needs nothing new on the request path.
 *
 * - SLI: good / total over the window.
 * - Error budget: the share allowed to be bad (100% − objective). Remaining: 1 − bad share / budget
 *   (1 = untouched, 0 = spent, below 0 = overspent).
 * - Burn rate over a shorter window: bad share there / budget. A burn rate of 1 spends the budget
 *   exactly over the SLO's window; 14.4 over an hour spends 2% of a 30-day budget in that hour.
 *
 * One sample per SLO per hour is kept (bauta.slo_samples, split by day) for the budget chart.
 */
export interface Slo {
  id: string;
  name: string;
  description: string;
  service: string | null;
  route_prefix: string | null;
  kind: 'availability' | 'latency';
  objective: number;
  latency_ms: number | null;
  window_days: number;
  runbook_url: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface SloStatus {
  good: number;
  total: number;
  /** Percent good over the window, or null without requests. */
  sli: number | null;
  /** Share of the error budget left (1 = all of it), or null without requests. */
  budget_remaining: number | null;
  /** Bad requests the budget still allows over the window at the current volume. */
  budget_requests_left: number | null;
  burn: { '1h': number | null; '6h': number | null; '3d': number | null };
  /** Whether the SLO is met over its window. */
  met: boolean | null;
}

const SERVICES_RE = /^[a-z][a-z0-9_-]{0,39}$/;

/** Good and total requests for an SLO over the last `minutes`. */
async function count(db: Database, slo: Slo, minutes: number): Promise<{ good: number; total: number }> {
  // Latency: buckets whose upper bound is within latency_ms are good (bounds are exact, see validate).
  const goodBuckets = slo.kind === 'latency' ? LATENCY_BUCKETS.filter((b) => b <= slo.latency_ms!).length : 0;
  const r = (
    await db.query<{ good: string; total: string }>(
      `SELECT coalesce(sum(count), 0)::bigint AS total,
              coalesce(sum(${
                slo.kind === 'availability'
                  ? `count) FILTER (WHERE status_class <> 5)`
                  : `(SELECT coalesce(sum(b), 0) FROM unnest(buckets[1:${goodBuckets}]) b))`
              }, 0)::bigint AS good
         FROM bauta.request_stats
        WHERE minute > now() - make_interval(mins => $1)
          AND ($2::text IS NULL OR service = $2)
          AND ($3::text IS NULL OR starts_with(route, $3))`,
      [minutes, slo.service, slo.route_prefix],
    )
  ).rows[0];
  return { good: Number(r.good), total: Number(r.total) };
}

export class SloService {
  constructor(
    private db: Database,
    private retentionDays: () => number,
  ) {}

  async list(): Promise<Slo[]> {
    return (await this.db.query<Slo>(`SELECT * FROM bauta.slos ORDER BY name`)).rows.map(norm);
  }

  async get(id: string): Promise<Slo> {
    const r = await this.db.query<Slo>(`SELECT * FROM bauta.slos WHERE id::text = $1 OR name = $1`, [id]);
    if (!r.rows[0]) throw new ApiError(404, 'No such SLO', 'slo_not_found');
    return norm(r.rows[0]);
  }

  /** Check and normalise a body for create (all fields) or update (only those given). */
  validate(b: Record<string, unknown>, partial: boolean, current?: Slo): Partial<Slo> {
    const out: Partial<Slo> = {};
    const has = (k: string) => b[k] !== undefined;
    if (!partial || has('name')) {
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100)
        throw new ApiError(400, 'name is required (at most 100 characters)');
      out.name = b.name.trim();
    }
    if (has('description')) out.description = String(b.description ?? '').slice(0, 1000);
    if (has('service')) {
      if (b.service !== null && (typeof b.service !== 'string' || !SERVICES_RE.test(b.service)))
        throw new ApiError(400, 'service must be a service name (rest, auth, storage, functions…) or null for all');
      out.service = (b.service as string | null) ?? null;
    }
    if (has('route_prefix')) {
      if (b.route_prefix !== null && (typeof b.route_prefix !== 'string' || !b.route_prefix.startsWith('/')))
        throw new ApiError(400, 'route_prefix must start with / (or be null)');
      out.route_prefix = (b.route_prefix as string | null) || null;
    }
    if (!partial || has('kind')) {
      if (b.kind !== 'availability' && b.kind !== 'latency')
        throw new ApiError(400, 'kind must be availability or latency');
      out.kind = b.kind;
    }
    if (!partial || has('objective')) {
      const o = Number(b.objective);
      if (!Number.isFinite(o) || o < 50 || o >= 100)
        throw new ApiError(400, 'objective is a percentage from 50 to just under 100, e.g. 99.9');
      out.objective = Math.round(o * 1000) / 1000;
    }
    const kind = out.kind ?? current?.kind;
    if (kind === 'latency') {
      const l = has('latency_ms') ? Number(b.latency_ms) : current?.latency_ms;
      if (!LATENCY_BUCKETS.includes(Number(l)))
        throw new ApiError(
          400,
          `latency_ms must be one of the measured bounds: ${LATENCY_BUCKETS.join(', ')} (requests are counted in those buckets)`,
        );
      out.latency_ms = Number(l);
    } else if (kind === 'availability') out.latency_ms = null;
    if (!partial || has('window_days')) {
      const w = b.window_days === undefined ? 28 : Number(b.window_days);
      const max = Math.min(90, this.retentionDays());
      if (!Number.isInteger(w) || w < 1 || w > max)
        throw new ApiError(400, `window_days must be 1 to ${max} (request counts are kept METRICS_RETENTION_DAYS)`);
      out.window_days = w;
    }
    if (has('runbook_url')) {
      if (b.runbook_url !== null && (typeof b.runbook_url !== 'string' || !/^https?:\/\/\S+$/.test(b.runbook_url)))
        throw new ApiError(400, 'runbook_url must be an http(s) URL');
      out.runbook_url = (b.runbook_url as string | null) ?? null;
    }
    if (has('enabled')) out.enabled = b.enabled === true;
    return out;
  }

  async create(b: Record<string, unknown>): Promise<Slo> {
    const v = this.validate(b, false);
    const r = await this.db
      .query<Slo>(
        `INSERT INTO bauta.slos (name, description, service, route_prefix, kind, objective, latency_ms, window_days, runbook_url, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [
          v.name,
          v.description ?? '',
          v.service ?? null,
          v.route_prefix ?? null,
          v.kind,
          v.objective,
          v.latency_ms ?? null,
          v.window_days,
          v.runbook_url ?? null,
          v.enabled ?? true,
        ],
      )
      .catch((e: { code?: string }) => {
        if (e.code === '23505') throw new ApiError(409, 'An SLO with that name exists', 'slo_exists');
        throw e;
      });
    return norm(r.rows[0]);
  }

  async update(id: string, b: Record<string, unknown>): Promise<Slo> {
    const cur = await this.get(id);
    const v = this.validate(b, true, cur);
    const keys = Object.keys(v) as (keyof Slo)[];
    if (!keys.length) return cur;
    const r = await this.db.query<Slo>(
      `UPDATE bauta.slos SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
      [cur.id, ...keys.map((k) => v[k])],
    );
    return norm(r.rows[0]);
  }

  async remove(id: string) {
    const cur = await this.get(id);
    await this.db.query(`DELETE FROM bauta.slos WHERE id = $1`, [cur.id]);
    await this.db.query(`DELETE FROM bauta.slo_samples WHERE slo_id = $1`, [cur.id]);
    return cur;
  }

  /** The SLO's state now: SLI and budget over its window, burn rates over shorter ones. */
  async status(slo: Slo): Promise<SloStatus> {
    const budget = 1 - slo.objective / 100;
    const win = await count(this.db, slo, slo.window_days * 1440);
    const burnOver = async (min: number) => {
      const c = min >= slo.window_days * 1440 ? win : await count(this.db, slo, min);
      return c.total ? (1 - c.good / c.total) / budget : null;
    };
    const bad = win.total ? 1 - win.good / win.total : null;
    return {
      good: win.good,
      total: win.total,
      sli: bad === null ? null : Math.round((1 - bad) * 1e6) / 1e4,
      budget_remaining: bad === null ? null : Math.round((1 - bad / budget) * 1e4) / 1e4,
      budget_requests_left: bad === null ? null : Math.floor(win.total * budget - (win.total - win.good)),
      burn: { '1h': round(await burnOver(60)), '6h': round(await burnOver(360)), '3d': round(await burnOver(4320)) },
      met: bad === null ? null : bad <= budget,
    };
  }

  /**
   * The burn rate used by `slo_burn_rate` alert rules: the lower of the rule's window and one
   * twelfth of it (the multiwindow rule from the SRE workbook), so a short spike that has
   * stopped does not keep the alert firing, and a slow burn needs the long window too.
   */
  async burnRate(idOrName: string, windowMin: number): Promise<number> {
    const slo = await this.get(idOrName);
    const budget = 1 - slo.objective / 100;
    const rate = async (min: number) => {
      const c = await count(this.db, slo, min);
      return c.total ? (1 - c.good / c.total) / budget : 0;
    };
    const long = await rate(windowMin);
    const short = await rate(Math.max(1, Math.round(windowMin / 12)));
    return round(Math.min(long, short)) ?? 0;
  }

  async samples(slo: Slo, hours = 24 * 7) {
    return (
      await this.db.query(
        `SELECT at, good, total, sli, budget_remaining, burn_1h, burn_6h FROM bauta.slo_samples
          WHERE slo_id = $1 AND at > now() - make_interval(hours => $2) ORDER BY at`,
        [slo.id, Math.min(hours, 24 * 90)],
      )
    ).rows;
  }

  /** Keep partitions ahead and drop old days; one sample per enabled SLO per hour (call on one server). */
  async tick(now = new Date()) {
    await ensureDayPartitions(this.db, 'slo_samples', 3, now);
    await dropOldPartitions(this.db, 'slo_samples', this.retentionDays(), now);
    const hour = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
    for (const slo of (await this.list()).filter((s) => s.enabled)) {
      const done = await this.db.query(`SELECT 1 FROM bauta.slo_samples WHERE slo_id = $1 AND at = $2`, [slo.id, hour]);
      if (done.rowCount) continue;
      const s = await this.status(slo);
      await this.db.query(
        `INSERT INTO bauta.slo_samples (at, slo_id, good, total, sli, budget_remaining, burn_1h, burn_6h)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [hour, slo.id, s.good, s.total, s.sli, s.budget_remaining, s.burn['1h'], s.burn['6h']],
      );
    }
  }
}

const round = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100);
const norm = (r: Slo): Slo => ({ ...r, objective: Number(r.objective) });
