-- Approvals bound to the exact request (master mandate M1.10). Some protected operations depend on
-- what is sent, not only the path: SQL that writes to bauta.*, a full-access token, releasing the
-- legal hold. Their approval is for one request body (its SHA-256), and the approver sees it.
ALTER TABLE bauta.privileged_requests ADD COLUMN IF NOT EXISTS body_sha256 text;
ALTER TABLE bauta.privileged_requests ADD COLUMN IF NOT EXISTS detail text;
