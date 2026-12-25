-- Sentinel needs a licence on self-hosted installations (owner decision, December 2026). An
-- installation that already ran an earlier version, where Sentinel needed none, keeps Sentinel for
-- 30 days after this upgrade so that it is never switched off without warning. A new installation
-- (all migrations applied in one run, within minutes of the installation row being created) gets
-- no bridge.
ALTER TABLE bauta.installation ADD COLUMN IF NOT EXISTS sentinel_transition_until timestamptz;

UPDATE bauta.installation
   SET sentinel_transition_until = now() + interval '30 days'
 WHERE sentinel_transition_until IS NULL
   AND created_at < now() - interval '10 minutes';

INSERT INTO bauta.licence_events (action, licence_id, actor, detail)
SELECT 'sentinel_transition', NULL, 'system', jsonb_build_object('until', sentinel_transition_until)
  FROM bauta.installation WHERE sentinel_transition_until IS NOT NULL;
