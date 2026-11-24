/** Realtime counters since start, sampled by the metrics sampler (design 07). */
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
};
