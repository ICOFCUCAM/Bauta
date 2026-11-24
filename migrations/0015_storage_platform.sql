-- 0015: the storage platform (design 06): versioning, retention locks, quotas, CORS, lifecycle rules,
-- resumable and multipart uploads, S3 access keys, access logs and usage history, replication,
-- CDN purges, image presets, and import jobs.

-- Buckets ---------------------------------------------------------------------------------------
ALTER TABLE storage.buckets
  ADD COLUMN versioning             boolean NOT NULL DEFAULT false,
  ADD COLUMN retention_mode         text CHECK (retention_mode IN ('governance', 'compliance')),
  ADD COLUMN retention_days         int CHECK (retention_days BETWEEN 1 AND 36500),
  ADD COLUMN quota_bytes            bigint CHECK (quota_bytes > 0),
  ADD COLUMN quota_objects          bigint CHECK (quota_objects > 0),
  ADD COLUMN user_quota_bytes       bigint CHECK (user_quota_bytes > 0),
  ADD COLUMN cors_origins           text[],
  ADD COLUMN cache_control          text,
  ADD COLUMN transform_presets_only boolean NOT NULL DEFAULT false,
  ADD COLUMN replicate              boolean NOT NULL DEFAULT false,
  ADD COLUMN encrypted              boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT buckets_retention_pair CHECK ((retention_mode IS NULL) = (retention_days IS NULL));

-- Objects ---------------------------------------------------------------------------------------
ALTER TABLE storage.objects
  ADD COLUMN retain_until  timestamptz,
  ADD COLUMN legal_hold    boolean NOT NULL DEFAULT false,
  -- How the stored contents are encrypted by Stopalava: NULL (not), or the key that wraps them.
  ADD COLUMN encryption    text,
  ADD COLUMN version       int NOT NULL DEFAULT 1,
  -- MD5 of the contents (S3 clients compare it with the ETag of single-part uploads).
  ADD COLUMN md5           text;
CREATE INDEX IF NOT EXISTS objects_bucket_created_idx ON storage.objects (bucket_id, created_at);
CREATE INDEX IF NOT EXISTS objects_bucket_owner_idx ON storage.objects (bucket_id, owner);

-- Retention (object lock). Enforced in the database, so no code path (API, S3, lifecycle rules,
-- SQL run as a user) can delete or overwrite a locked object:
--   compliance: nobody until the date passes; the date can only move later.
--   governance: an administrator can override, with storage.bypass_governance = 'on' (audited).
--   legal hold: nobody, until the hold is removed.
-- SECURITY DEFINER: the bucket's settings must be read whatever the caller may see under RLS.
-- The bypass only counts for server-side roles: never for anon or authenticated requests.
CREATE OR REPLACE FUNCTION storage.enforce_retention() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, storage AS $$
DECLARE
  mode text;
  days int;
  bypass boolean := coalesce(current_setting('storage.bypass_governance', true), '') = 'on'
                    AND coalesce(current_setting('role', true), 'none') NOT IN ('anon', 'authenticated');
  locked boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT retention_mode, retention_days INTO mode, days FROM storage.buckets WHERE id = NEW.bucket_id;
    IF days IS NOT NULL AND NEW.retain_until IS NULL THEN
      NEW.retain_until := now() + make_interval(days => days);
    END IF;
    RETURN NEW;
  END IF;

  SELECT retention_mode, retention_days INTO mode, days FROM storage.buckets WHERE id = OLD.bucket_id;
  locked := OLD.retain_until IS NOT NULL AND OLD.retain_until > now();

  IF TG_OP = 'DELETE' THEN
    IF OLD.legal_hold THEN
      RAISE EXCEPTION 'Object % is under a legal hold', OLD.name USING ERRCODE = 'SL423';
    END IF;
    IF locked AND NOT (mode = 'governance' AND bypass) THEN
      RAISE EXCEPTION 'Object % is retained until %', OLD.name, OLD.retain_until USING ERRCODE = 'SL423';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE: changing the contents, name or bucket counts as deleting the locked version.
  IF NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.name IS DISTINCT FROM OLD.name
     OR NEW.bucket_id IS DISTINCT FROM OLD.bucket_id THEN
    IF OLD.legal_hold THEN
      RAISE EXCEPTION 'Object % is under a legal hold', OLD.name USING ERRCODE = 'SL423';
    END IF;
    IF locked AND NOT (mode = 'governance' AND bypass) THEN
      RAISE EXCEPTION 'Object % is retained until %', OLD.name, OLD.retain_until USING ERRCODE = 'SL423';
    END IF;
    IF NEW.sha256 IS DISTINCT FROM OLD.sha256 AND days IS NOT NULL THEN
      NEW.retain_until := now() + make_interval(days => days);
    END IF;
  END IF;
  -- Shortening a retention period.
  IF locked AND (NEW.retain_until IS NULL OR NEW.retain_until < OLD.retain_until) THEN
    IF mode = 'compliance' OR NOT bypass THEN
      RAISE EXCEPTION 'The retention of % can only be extended', OLD.name USING ERRCODE = 'SL423';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS objects_retention ON storage.objects;
CREATE TRIGGER objects_retention BEFORE INSERT OR UPDATE OR DELETE ON storage.objects
  FOR EACH ROW EXECUTE FUNCTION storage.enforce_retention();

-- Previous versions (buckets with versioning). New contents always get a new id (the object row's
-- id moves to it), so a version keeps the id, and the stored file, it had while it was current.
CREATE TABLE storage.object_versions (
  id            uuid PRIMARY KEY,
  bucket_id     text NOT NULL REFERENCES storage.buckets(id) ON DELETE CASCADE,
  name          text NOT NULL,
  version       int NOT NULL,
  owner         uuid,
  size          bigint NOT NULL,
  mime_type     text NOT NULL,
  sha256        text NOT NULL,
  md5           text,
  cache_control text,
  encryption    text,
  created_at    timestamptz NOT NULL,           -- when this version was uploaded
  replaced_at   timestamptz NOT NULL DEFAULT now(),
  reason        text NOT NULL CHECK (reason IN ('overwritten', 'deleted'))
);
CREATE INDEX object_versions_name_idx ON storage.object_versions (bucket_id, name, version DESC);
CREATE INDEX object_versions_replaced_idx ON storage.object_versions (bucket_id, replaced_at);
ALTER TABLE storage.object_versions ENABLE ROW LEVEL SECURITY;  -- no policies: service role only

-- Archive the replaced row when its contents change (new id) or it is deleted, in a versioned bucket.
-- In the database, so it happens in the same transaction whatever path changed the object.
CREATE OR REPLACE FUNCTION storage.archive_version() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, storage AS $$
BEGIN
  IF (TG_OP = 'DELETE' OR NEW.id <> OLD.id)
     AND (SELECT versioning FROM storage.buckets WHERE id = OLD.bucket_id) THEN
    INSERT INTO storage.object_versions
      (id, bucket_id, name, version, owner, size, mime_type, sha256, md5, cache_control, encryption, created_at, reason)
    VALUES (OLD.id, OLD.bucket_id, OLD.name, OLD.version, OLD.owner, OLD.size, OLD.mime_type, OLD.sha256, OLD.md5,
            OLD.cache_control, OLD.encryption, OLD.updated_at, CASE WHEN TG_OP = 'DELETE' THEN 'deleted' ELSE 'overwritten' END)
    ON CONFLICT (id) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER objects_versions AFTER UPDATE OR DELETE ON storage.objects
  FOR EACH ROW EXECUTE FUNCTION storage.archive_version();

-- Usage per bucket, kept current by triggers (quotas are checked against it on every upload).
CREATE TABLE storage.bucket_stats (
  bucket_id      text PRIMARY KEY REFERENCES storage.buckets(id) ON DELETE CASCADE,
  objects        bigint NOT NULL DEFAULT 0,
  bytes          bigint NOT NULL DEFAULT 0,
  versions       bigint NOT NULL DEFAULT 0,
  versions_bytes bigint NOT NULL DEFAULT 0
);
ALTER TABLE storage.bucket_stats ENABLE ROW LEVEL SECURITY;
INSERT INTO storage.bucket_stats (bucket_id, objects, bytes)
  SELECT b.id, count(o.id), coalesce(sum(o.size), 0) FROM storage.buckets b
    LEFT JOIN storage.objects o ON o.bucket_id = b.id GROUP BY b.id;

CREATE OR REPLACE FUNCTION storage.add_usage(b text, d_objects bigint, d_bytes bigint, d_versions bigint, d_vbytes bigint)
  RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, storage AS $$
  INSERT INTO storage.bucket_stats AS s (bucket_id, objects, bytes, versions, versions_bytes)
  SELECT b, d_objects, d_bytes, d_versions, d_vbytes WHERE EXISTS (SELECT 1 FROM storage.buckets WHERE id = b)
  ON CONFLICT (bucket_id) DO UPDATE SET objects = s.objects + EXCLUDED.objects, bytes = s.bytes + EXCLUDED.bytes,
    versions = s.versions + EXCLUDED.versions, versions_bytes = s.versions_bytes + EXCLUDED.versions_bytes;
$$;

CREATE OR REPLACE FUNCTION storage.track_object_usage() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, storage AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN PERFORM storage.add_usage(OLD.bucket_id, -1, -OLD.size, 0, 0); END IF;
  IF TG_OP IN ('UPDATE', 'INSERT') THEN PERFORM storage.add_usage(NEW.bucket_id, 1, NEW.size, 0, 0); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER objects_usage AFTER INSERT OR UPDATE OF bucket_id, size OR DELETE ON storage.objects
  FOR EACH ROW EXECUTE FUNCTION storage.track_object_usage();

CREATE OR REPLACE FUNCTION storage.track_version_usage() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, storage AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM storage.add_usage(OLD.bucket_id, 0, 0, -1, -OLD.size);
  ELSE PERFORM storage.add_usage(NEW.bucket_id, 0, 0, 1, NEW.size); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER versions_usage AFTER INSERT OR DELETE ON storage.object_versions
  FOR EACH ROW EXECUTE FUNCTION storage.track_version_usage();

-- Quota check for an upload, whoever uploads (callers can't see others' objects under RLS).
-- Locks the bucket's usage row until the transaction ends, so concurrent uploads can't both
-- squeeze under the limit. Returns NULL when the upload fits, or the reason it doesn't.
CREATE OR REPLACE FUNCTION storage.check_quota(b text, uploader uuid, added bigint, replaced bigint, new_object boolean)
  RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, storage AS $$
DECLARE
  q storage.buckets;
  u storage.bucket_stats;
  mine bigint;
  freed bigint;
BEGIN
  SELECT * INTO q FROM storage.buckets WHERE id = b;
  IF q.quota_bytes IS NULL AND q.quota_objects IS NULL AND q.user_quota_bytes IS NULL THEN RETURN NULL; END IF;
  INSERT INTO storage.bucket_stats (bucket_id) VALUES (b) ON CONFLICT DO NOTHING;
  SELECT * INTO u FROM storage.bucket_stats WHERE bucket_id = b FOR UPDATE;
  -- An overwrite frees the replaced file, unless the bucket keeps it as a version.
  freed := CASE WHEN q.versioning THEN 0 ELSE replaced END;
  IF q.quota_bytes IS NOT NULL AND u.bytes + u.versions_bytes + added - freed > q.quota_bytes THEN
    RETURN format('The bucket is full: %s of %s bytes used', u.bytes + u.versions_bytes, q.quota_bytes);
  END IF;
  IF q.quota_objects IS NOT NULL AND new_object AND u.objects + 1 > q.quota_objects THEN
    RETURN format('The bucket holds its maximum of %s files', q.quota_objects);
  END IF;
  IF q.user_quota_bytes IS NOT NULL AND uploader IS NOT NULL THEN
    SELECT coalesce(sum(size), 0) INTO mine FROM storage.objects WHERE bucket_id = b AND owner = uploader;
    IF mine + added - replaced > q.user_quota_bytes THEN
      RETURN format('Your space in this bucket is full: %s of %s bytes used', mine, q.user_quota_bytes);
    END IF;
  END IF;
  RETURN NULL;
END $$;
GRANT EXECUTE ON FUNCTION storage.check_quota(text, uuid, bigint, bigint, boolean) TO anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION storage.add_usage(text, bigint, bigint, bigint, bigint) FROM PUBLIC;

-- Resumable (TUS) and multipart (S3) uploads in progress. Parts are stored in the object backend
-- under the reserved bucket ".uploads", so any server can continue an upload.
CREATE TABLE storage.uploads (
  id            text PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('tus', 's3')),
  bucket_id     text NOT NULL REFERENCES storage.buckets(id) ON DELETE CASCADE,
  name          text NOT NULL,
  claims        jsonb NOT NULL,                  -- who is uploading (RLS is checked again at the end)
  owner         uuid,
  upsert        boolean NOT NULL DEFAULT false,
  length        bigint,                          -- TUS: the announced total
  "offset"      bigint NOT NULL DEFAULT 0,       -- TUS: bytes received
  mime_type     text NOT NULL DEFAULT 'application/octet-stream',
  cache_control text,
  metadata      jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX uploads_expiry_idx ON storage.uploads (expires_at);
CREATE TABLE storage.upload_parts (
  upload_id   text NOT NULL REFERENCES storage.uploads(id) ON DELETE CASCADE,
  part_number int NOT NULL CHECK (part_number BETWEEN 1 AND 10000),
  size        bigint NOT NULL,
  sha256      text NOT NULL,
  md5         text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (upload_id, part_number)
);
ALTER TABLE storage.uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.upload_parts ENABLE ROW LEVEL SECURITY;

-- Access keys for the S3-compatible API. The secret is encrypted (it is needed to verify signatures).
CREATE TABLE storage.s3_credentials (
  access_key_id text PRIMARY KEY,
  secret_sealed text NOT NULL,
  description   text NOT NULL DEFAULT '',
  read_only     boolean NOT NULL DEFAULT false,
  buckets       text[],                          -- NULL: every bucket
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
ALTER TABLE storage.s3_credentials ENABLE ROW LEVEL SECURITY;

-- Request log for storage (who, what, how many bytes), kept STORAGE_LOG_RETENTION_DAYS.
CREATE TABLE storage.access_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  request_id  text NOT NULL,
  method      text NOT NULL,
  operation   text NOT NULL,
  bucket_id   text,
  name        text,
  status      int NOT NULL,
  bytes_in    bigint NOT NULL DEFAULT 0,
  bytes_out   bigint NOT NULL DEFAULT 0,
  duration_ms int NOT NULL,
  role        text,
  user_id     uuid,
  ip          inet,
  user_agent  text,
  cache       text
);
CREATE INDEX access_log_at_idx ON storage.access_log (at);
CREATE INDEX access_log_bucket_idx ON storage.access_log (bucket_id, at);
ALTER TABLE storage.access_log ENABLE ROW LEVEL SECURITY;

-- Daily size of each bucket, for growth charts.
CREATE TABLE storage.usage_daily (
  day       date NOT NULL,
  bucket_id text NOT NULL,
  objects   bigint NOT NULL,
  bytes     bigint NOT NULL,
  versions_bytes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (day, bucket_id)
);
ALTER TABLE storage.usage_daily ENABLE ROW LEVEL SECURITY;

-- Lifecycle rules: delete or move objects after a number of days; expire old versions.
CREATE TABLE storage.lifecycle_rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id       text NOT NULL REFERENCES storage.buckets(id) ON DELETE CASCADE,
  name            text NOT NULL,
  prefix          text NOT NULL DEFAULT '',
  action          text NOT NULL CHECK (action IN ('delete', 'move', 'expire_versions')),
  target_bucket   text REFERENCES storage.buckets(id) ON DELETE CASCADE,
  after_days      int NOT NULL CHECK (after_days BETWEEN 0 AND 36500),
  enabled         boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_run_at     timestamptz,
  last_result     jsonb,
  CHECK ((action = 'move') = (target_bucket IS NOT NULL))
);
ALTER TABLE storage.lifecycle_rules ENABLE ROW LEVEL SECURITY;

-- Replication to a second object store: one row per change still to copy.
CREATE TABLE storage.replication_queue (
  id          bigserial PRIMARY KEY,
  bucket_id   text NOT NULL,
  blob_id     uuid NOT NULL,
  op          text NOT NULL CHECK (op IN ('put', 'delete')),
  attempts    int NOT NULL DEFAULT 0,
  next_at     timestamptz NOT NULL DEFAULT now(),
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX replication_queue_next_idx ON storage.replication_queue (next_at);
ALTER TABLE storage.replication_queue ENABLE ROW LEVEL SECURITY;

-- CDN purges still to send.
CREATE TABLE storage.cdn_purges (
  id          bigserial PRIMARY KEY,
  urls        text[] NOT NULL,
  tags        text[] NOT NULL,
  attempts    int NOT NULL DEFAULT 0,
  next_at     timestamptz NOT NULL DEFAULT now(),
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE storage.cdn_purges ENABLE ROW LEVEL SECURITY;

-- Named image transformations (?preset=thumbnail).
CREATE TABLE storage.image_presets (
  name        text PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  params      jsonb NOT NULL,
  description text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE storage.image_presets ENABLE ROW LEVEL SECURITY;

-- Background jobs (imports).
CREATE TABLE storage.jobs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL,
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  params      jsonb NOT NULL,
  progress    jsonb NOT NULL DEFAULT '{}',
  error       text,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
ALTER TABLE storage.jobs ENABLE ROW LEVEL SECURITY;

GRANT ALL ON ALL TABLES IN SCHEMA storage TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA storage TO service_role;
