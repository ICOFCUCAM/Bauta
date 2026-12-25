/** Realtime counters since start, sampled by the metrics sampler (design 07). */
/** Private channel authorization timings (ms) since the sampler last read them (gap batch 5). */
export const realtimeAuthz: { durations: number[]; denied: number } = { durations: [], denied: 0 };

export function recordAuthz(ms: number, allowed: boolean) {
  if (realtimeAuthz.durations.length < 50_000) realtimeAuthz.durations.push(ms);
  if (!allowed) realtimeAuthz.denied++;
}

export const realtimeStats = {
  connects: 0,
  disconnects: 0,
  messagesIn: 0,
  messagesOut: 0,
  joins: 0,
  errors: 0,
  /** Messages not sent because the client was too far behind (design 12). */
  dropped: 0,
  /** Clients disconnected for falling too far behind. */
  slowDisconnects: 0,
  /** Connections refused by a quota. */
  quotaRejections: 0,
  /** Database changes captured for Postgres Changes subscribers (gap batch 9). */
  changes: 0,
  /** RLS checks run for changes: one per group of subscribers with the same claims (M6.11). */
  rlsChecks: 0,
  /** The most changes waiting to be delivered at once on this server. */
  changesQueued: 0,
};
