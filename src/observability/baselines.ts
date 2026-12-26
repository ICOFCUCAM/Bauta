import type { FastifyInstance } from 'fastify';
import { requireService, type Ctx } from '../context.js';
import type { Database } from '../db/index.js';

/**
 * Behavioural baselines (transformation plan, phase C2).
 *
 * BautaBase learns what is normal for each route and each credential (admin token, member, API key,
 * service key, end-user role) from the last 7 days of traffic in 15-minute windows, and flags the
 * last 15 minutes when they leave that norm: a burst of requests, a rise in errors, or a new
 * credential that is suddenly busy. These complement Sentinel's fixed thresholds: a rate that is
 * normal for one route is a warning sign for another.
 */

export const WINDOW_MS = 15 * 60_000;
/** Windows of history before a series is judged (24 hours). */
export const MIN_HISTORY = 96;

export type Window = { n: number; err: number };
export type Series = {
  subject: 'route' | 'credential';
  key: string;
  first: number;
  history: Map<number, Window>;
  current: Window;
};
export type Anomaly = {
  subject: 'route' | 'credential';
  key: string;
  metric: 'requests' | 'errors' | 'new';
  current: number;
  expected: number;
  spread: number;
  level: 'warn' | 'error';
};
export type Norm = {
  subject: 'route' | 'credential';
  key: string;
  state: 'learning' | 'normal' | 'unusual';
  windows: number;
  mean: number;
  sd: number;
  error_rate: number;
  current: Window;
};

/** Mean and spread of the requests per window since the series was first seen (quiet windows count as 0). */
export function norm(s: Series, lastBin: number) {
  const windows = s.first > lastBin ? 0 : Math.floor((lastBin - s.first) / WINDOW_MS) + 1;
  let sum = 0;
  let sq = 0;
  let n = 0;
  let err = 0;
  for (const [t, w] of s.history) {
    if (t > lastBin) continue;
    sum += w.n;
    sq += w.n * w.n;
    n += w.n;
    err += w.err;
  }
  const mean = windows ? sum / windows : 0;
  const sd = windows ? Math.sqrt(Math.max(0, sq / windows - mean * mean)) : 0;
  return { windows, mean, sd, errorRate: n ? err / n : 0 };
}

/** The deviations of the current window from a series' norm. */
export function judge(s: Series, lastBin: number): { norm: ReturnType<typeof norm>; anomalies: Anomaly[] } {
  const m = norm(s, lastBin);
  const out: Anomaly[] = [];
  const base = { subject: s.subject, key: s.key };
  const cur = s.current;
  if (m.windows < MIN_HISTORY) {
    // A token or API key nobody used before that is suddenly busy.
    if (s.subject === 'credential' && /^(token|api_key):/.test(s.key) && m.windows <= 1 && cur.n >= 100)
      out.push({ ...base, metric: 'new', current: cur.n, expected: 0, spread: 0, level: 'warn' });
    return { norm: m, anomalies: out };
  }
  // Requests: far above the norm, by its spread (at least Poisson noise) and in absolute terms.
  const spread = Math.max(m.sd, Math.sqrt(m.mean), 1);
  const z = (cur.n - m.mean) / spread;
  if (z >= 4 && cur.n >= Math.max(30, 3 * m.mean))
    out.push({
      ...base,
      metric: 'requests',
      current: cur.n,
      expected: m.mean,
      spread,
      level: z >= 8 ? 'error' : 'warn',
    });
  // Errors: the share of failing requests well above the usual share.
  if (cur.n && cur.err >= 10) {
    const p = m.errorRate;
    const r = cur.err / cur.n;
    const noise = 4 * Math.sqrt((p * (1 - p)) / cur.n);
    if (r >= Math.max(2 * p, p + noise, 0.2))
      out.push({
        ...base,
        metric: 'errors',
        current: r,
        expected: p,
        spread: noise,
        level: r >= 0.5 ? 'error' : 'warn',
      });
  }
  return { norm: m, anomalies: out };
}

const bin = (t: number) => Math.floor(t / WINDOW_MS) * WINDOW_MS;

/** Load every series of the last 7 days: the history in aligned windows and the last 15 minutes. */
export async function loadSeries(db: Database, now = Date.now()): Promise<{ series: Series[]; lastBin: number }> {
  // History ends with the last full window before the current 15 minutes.
  const lastBin = bin(now - WINDOW_MS) - WINDOW_MS;
  const since = new Date(now - 7 * 86_400_000);
  const cut = new Date(now - WINDOW_MS);
  const [routes, creds] = await Promise.all([
    db.query<{ key: string; t: string; n: string; err: string; cur: boolean }>(
      `SELECT method || ' ' || route AS key, (extract(epoch FROM minute) * 1000)::bigint AS t,
              count AS n, CASE WHEN status_class >= 5 THEN count ELSE 0 END AS err, minute > $2 AS cur
         FROM bauta.request_stats WHERE minute > $1 AND service NOT IN ('admin', 'system')`,
      [since, cut],
    ),
    db.query<{ key: string; t: string; n: string; err: string; cur: boolean }>(
      `SELECT credential AS key, (extract(epoch FROM minute) * 1000)::bigint AS t, requests AS n, errors AS err,
              minute > $2 AS cur
         FROM bauta.credential_stats WHERE minute > $1`,
      [since, cut],
    ),
  ]);
  const series = new Map<string, Series>();
  const add = (
    subject: Series['subject'],
    rows: { key: string; t: string; n: string; err: string; cur: boolean }[],
  ) => {
    for (const r of rows) {
      const id = `${subject}|${r.key}`;
      let s = series.get(id);
      if (!s)
        series.set(id, (s = { subject, key: r.key, first: Infinity, history: new Map(), current: { n: 0, err: 0 } }));
      const t = Number(r.t);
      const n = Number(r.n);
      const err = Number(r.err);
      if (r.cur) {
        s.current.n += n;
        s.current.err += err;
        s.first = Math.min(s.first, bin(t));
        continue;
      }
      const b = bin(t);
      s.first = Math.min(s.first, b);
      const w = s.history.get(b) ?? { n: 0, err: 0 };
      w.n += n;
      w.err += err;
      s.history.set(b, w);
    }
  };
  add('route', routes.rows);
  add('credential', creds.rows);
  return { series: [...series.values()], lastBin };
}

/** Labels for credentials: token and API key names, member emails. */
async function labels(db: Database, keys: string[]) {
  const ids = (prefix: string) =>
    keys
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length))
      .filter((x) => /^[0-9a-f-]{36}$/.test(x));
  const out = new Map<string, string>();
  const q = async (prefix: string, sql: string) => {
    const list = ids(prefix);
    if (!list.length) return;
    for (const r of (await db.query<{ id: string; label: string }>(sql, [list]).catch(() => ({ rows: [] }))).rows)
      out.set(prefix + r.id, r.label);
  };
  await q('token:', `SELECT id::text, 'Token ' || name AS label FROM bauta.access_tokens WHERE id = ANY($1::uuid[])`);
  await q('member:', `SELECT id::text, email AS label FROM bauta.admin_members WHERE id = ANY($1::uuid[])`);
  await q('api_key:', `SELECT id::text, 'API key ' || name AS label FROM bauta.api_keys WHERE id = ANY($1::uuid[])`);
  out.set('service_role', 'Service key');
  out.set('role:anon', 'Anonymous users');
  out.set('role:authenticated', 'Signed-in users');
  return out;
}

/** The learned norms, busiest first, with what is unusual now. */
export async function baselineReport(db: Database) {
  const { series, lastBin } = await loadSeries(db);
  const judged = series.map((s) => ({ s, ...judge(s, lastBin) }));
  const names = await labels(
    db,
    judged.filter((j) => j.s.subject === 'credential').map((j) => j.s.key),
  );
  const norms: (Norm & { label: string; anomalies: Anomaly[] })[] = judged
    .map(({ s, norm: m, anomalies }) => ({
      subject: s.subject,
      key: s.key,
      label: s.subject === 'credential' ? (names.get(s.key) ?? s.key) : s.key,
      state: (anomalies.length ? 'unusual' : m.windows < MIN_HISTORY ? 'learning' : 'normal') as Norm['state'],
      windows: m.windows,
      mean: Math.round(m.mean * 10) / 10,
      sd: Math.round(m.sd * 10) / 10,
      error_rate: Math.round(m.errorRate * 1000) / 1000,
      current: s.current,
      anomalies,
    }))
    .sort((a, b) => (a.state === 'unusual' ? -1 : 0) - (b.state === 'unusual' ? -1 : 0) || b.mean - a.mean)
    .slice(0, 200);
  const recent = (
    await db.query(`SELECT * FROM bauta.behaviour_anomalies ORDER BY detected_at DESC LIMIT 100`)
  ).rows.map((r) => ({ ...r, label: r.subject === 'credential' ? (names.get(r.key) ?? r.key) : r.key }));
  return {
    window_minutes: WINDOW_MS / 60_000,
    min_history_hours: (MIN_HISTORY * WINDOW_MS) / 3_600_000,
    norms,
    recent,
  };
}

/**
 * Check every series and record new deviations (once an hour per series and metric), logging each
 * as a `security.behaviour_anomaly` event that alert rules and Sentinel's feed pick up.
 */
export async function detectAnomalies(
  db: Database,
  log: (level: 'warn' | 'error', message: string, data: Record<string, unknown>) => void,
  now = Date.now(),
) {
  const { series, lastBin } = await loadSeries(db, now);
  const found = series.flatMap((s) => judge(s, lastBin).anomalies);
  const recorded: Anomaly[] = [];
  for (const a of found) {
    const r = await db.query(
      `INSERT INTO bauta.behaviour_anomalies (subject, key, metric, current, expected, spread, level)
       SELECT $1, $2, $3, $4, $5, $6, $7
        WHERE NOT EXISTS (SELECT 1 FROM bauta.behaviour_anomalies WHERE subject = $1 AND key = $2 AND metric = $3
                            AND detected_at > now() - interval '1 hour')
       RETURNING id`,
      [a.subject, a.key, a.metric, a.current, a.expected, a.spread, a.level],
    );
    if (!r.rowCount) continue;
    recorded.push(a);
    const what =
      a.metric === 'requests'
        ? `${Math.round(a.current)} requests in 15 minutes, against a usual ${Math.round(a.expected)}`
        : a.metric === 'errors'
          ? `${Math.round(a.current * 100)}% of requests failing, against a usual ${Math.round(a.expected * 100)}%`
          : `a new credential made ${a.current} requests in 15 minutes`;
    log(a.level, `Unusual ${a.subject === 'route' ? 'traffic on' : 'activity by'} ${a.key}: ${what}`, {
      ...a,
      id: r.rows[0].id,
    });
  }
  return recorded;
}

export function baselineRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/sentinel/v1/baselines', async (req) => {
    await requireService(ctx, req);
    return baselineReport(ctx.db);
  });
}
