-- Files the virus scan couldn't check (master mandate M1.11): too large for the scanner, or
-- uploaded while ClamAV was down with SENTINEL_CLAMAV_ON_ERROR=allow. They are stored as pending:
-- only their owner and the service key can read them until a rescan finds them clean. A rescan
-- that finds malware marks them infected: then only the service key can read them.
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS scan_status text CHECK (scan_status IN ('pending', 'infected'));
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS scan_note text;
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS scan_checked_at timestamptz;
CREATE INDEX IF NOT EXISTS objects_scan_pending_idx ON storage.objects (scan_checked_at NULLS FIRST)
  WHERE scan_status = 'pending';
