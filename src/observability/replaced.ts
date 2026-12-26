/**
 * A server that stopped reporting is "replaced", not down, when a newer server took over:
 * one that started after it, no earlier than ten minutes before it last reported, and is
 * reporting now. That is what a deploy or restart looks like (the new copy starts, then the
 * old one stops), and the old copy must not count as a failure for the hour its row is kept.
 * A server that dies while the others keep running has no such newer server, so it still
 * counts. `n` is the alias of the stopped server's row in sentinel.nodes.
 */
export const REPLACED_SQL = `EXISTS (
  SELECT 1 FROM sentinel.nodes newer
   WHERE newer.id <> n.id
     AND newer.started_at > n.started_at
     AND newer.started_at > n.last_seen - interval '10 minutes'
     AND newer.last_seen > now() - interval '2 minutes')`;

/** Servers that stopped reporting in the last hour and were not replaced by a newer one. */
export const serversDownSql = (column = 'n') => `SELECT count(*) AS ${column} FROM sentinel.nodes n
  WHERE n.last_seen < now() - interval '2 minutes' AND n.last_seen > now() - interval '1 hour'
    AND NOT ${REPLACED_SQL}`;
