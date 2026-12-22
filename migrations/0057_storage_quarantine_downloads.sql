-- 0057: storage quarantine and download records (docs/storage.md#quarantine, #download-records).

-- Files Sentinel refused while SENTINEL_UPLOAD_QUARANTINE is on. Their contents are kept, as
-- stored (encrypted when the bucket encrypts), in the reserved backend bucket ".quarantine"
-- under `id`. No API role can read this table or those contents: only administrators with
-- storage:quarantine, through /admin/v1/storage/quarantine.
CREATE TABLE IF NOT EXISTS bauta.storage_quarantine (
  id          uuid PRIMARY KEY,
  bucket_id   text NOT NULL,
  name        text NOT NULL,
  owner       uuid,
  uploader    text,
  size        bigint NOT NULL,
  mime_type   text NOT NULL,
  sha256      text NOT NULL,
  encryption  text,
  kind        text NOT NULL CHECK (kind IN ('malware_detected', 'content_rejected')),
  reason      text NOT NULL,
  signature   text,
  detected    text,
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS storage_quarantine_created_idx ON bauta.storage_quarantine (created_at DESC);
REVOKE ALL ON bauta.storage_quarantine FROM PUBLIC, anon, authenticated, service_role;

-- Download records: buckets opt in with download_log; each download of an object is recorded.
ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS download_log boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS bauta.storage_downloads (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  bucket_id  text NOT NULL,
  name       text NOT NULL,
  object_id  uuid,
  user_id    uuid,
  role       text,
  via        text NOT NULL,
  bytes      bigint NOT NULL DEFAULT 0,
  ip         inet
);
CREATE INDEX IF NOT EXISTS storage_downloads_at_idx ON bauta.storage_downloads (at);
CREATE INDEX IF NOT EXISTS storage_downloads_bucket_idx ON bauta.storage_downloads (bucket_id, at);
CREATE INDEX IF NOT EXISTS storage_downloads_user_idx ON bauta.storage_downloads (user_id, at);
REVOKE ALL ON bauta.storage_downloads FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE bauta.storage_downloads_id_seq FROM PUBLIC, anon, authenticated, service_role;
