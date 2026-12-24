-- 0070: privileged access (transformation plan, phase B).
-- protected_operations: the admin operations that need a second member's approval (or an active
-- break-glass). privileged_requests: approval requests for one operation on one path (single use),
-- time-limited role elevations, and break-glass sessions, each with its reason and decision.

CREATE TABLE IF NOT EXISTS bauta.protected_operations (
  method      text NOT NULL,
  route       text NOT NULL,
  enabled_by  text NOT NULL,
  enabled_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (method, route)
);

CREATE TABLE IF NOT EXISTS bauta.privileged_requests (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind              text NOT NULL CHECK (kind IN ('approval', 'elevation', 'break_glass')),
  -- approval: the operation and the exact path it may be used on
  method            text,
  route             text,
  path              text,
  -- elevation: the role asked for, and for how long
  role              text,
  minutes           int CHECK (minutes BETWEEN 1 AND 480),
  reason            text NOT NULL CHECK (length(reason) BETWEEN 10 AND 1000),
  requested_by      text NOT NULL,
  -- null for break-glass with the service key
  requested_member  uuid REFERENCES bauta.admin_members (id) ON DELETE CASCADE,
  status            text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'used', 'active', 'ended', 'expired')),
  decided_by        text,
  decided_at        timestamptz,
  decision_note     text,
  expires_at        timestamptz NOT NULL,
  used_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'approval' OR (method IS NOT NULL AND route IS NOT NULL AND path IS NOT NULL)),
  CHECK (kind <> 'elevation' OR (role IS NOT NULL AND minutes IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS privileged_requests_status_idx ON bauta.privileged_requests (status, kind, expires_at);
CREATE INDEX IF NOT EXISTS privileged_requests_member_idx ON bauta.privileged_requests (requested_member, kind, status);
REVOKE ALL ON bauta.protected_operations, bauta.privileged_requests FROM PUBLIC, anon, authenticated, service_role;
