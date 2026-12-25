-- 0094: object locks follow versions; a version count limit (M6.9). Additive: new columns, a new
-- trigger, and two functions replaced. Existing versions get no lock (they had none).

ALTER TABLE storage.object_versions
  ADD COLUMN IF NOT EXISTS retain_until timestamptz,
  ADD COLUMN IF NOT EXISTS legal_hold   boolean NOT NULL DEFAULT false;

-- Keep at most this many previous versions of each object (the oldest unlocked ones go first, on
-- the lifecycle worker's next run). Null: no limit.
ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS max_versions int CHECK (max_versions BETWEEN 1 AND 10000);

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

  -- In a versioned bucket, a delete or new contents (a new id) keep the old contents as a version,
  -- with its retention and legal hold (archive_version, below), where they stay protected
  -- (enforce_version_retention). So the key may change; the locked contents may not (M6.9).
  IF (SELECT versioning FROM storage.buckets WHERE id = OLD.bucket_id)
     AND (TG_OP = 'DELETE' OR (NEW.id <> OLD.id AND NEW.name = OLD.name AND NEW.bucket_id = OLD.bucket_id)) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    -- The new contents start unlocked (or with the bucket's default retention).
    NEW.legal_hold := false;
    NEW.retain_until := CASE WHEN days IS NOT NULL THEN now() + make_interval(days => days) END;
    RETURN NEW;
  END IF;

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


-- A replaced or deleted version keeps the lock it had while it was current.
CREATE OR REPLACE FUNCTION storage.archive_version() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, storage AS $$
BEGIN
  IF (TG_OP = 'DELETE' OR NEW.id <> OLD.id)
     AND (SELECT versioning FROM storage.buckets WHERE id = OLD.bucket_id) THEN
    INSERT INTO storage.object_versions
      (id, bucket_id, name, version, owner, size, mime_type, sha256, md5, cache_control, encryption, created_at, reason,
       retain_until, legal_hold)
    VALUES (OLD.id, OLD.bucket_id, OLD.name, OLD.version, OLD.owner, OLD.size, OLD.mime_type, OLD.sha256, OLD.md5,
            OLD.cache_control, OLD.encryption, OLD.updated_at, CASE WHEN TG_OP = 'DELETE' THEN 'deleted' ELSE 'overwritten' END,
            OLD.retain_until, OLD.legal_hold)
    ON CONFLICT (id) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;

-- The same rules as for current objects, for versions: a legal hold blocks deleting the version;
-- retention blocks it until the date (governance: unless bypassed by a server-side role);
-- compliance retention can only move later. Deleting a bucket deletes its versions, so a bucket
-- with locked versions can't be deleted either.
CREATE OR REPLACE FUNCTION storage.enforce_version_retention() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, storage AS $$
DECLARE
  mode text;
  bypass boolean := coalesce(current_setting('storage.bypass_governance', true), '') = 'on'
                    AND coalesce(current_setting('role', true), 'none') NOT IN ('anon', 'authenticated');
  locked boolean := OLD.retain_until IS NOT NULL AND OLD.retain_until > now();
BEGIN
  SELECT retention_mode INTO mode FROM storage.buckets WHERE id = OLD.bucket_id;
  IF TG_OP = 'DELETE' THEN
    IF OLD.legal_hold THEN
      RAISE EXCEPTION 'Version % of % is under a legal hold', OLD.version, OLD.name USING ERRCODE = 'SL423';
    END IF;
    IF locked AND NOT (mode = 'governance' AND bypass) THEN
      RAISE EXCEPTION 'Version % of % is retained until %', OLD.version, OLD.name, OLD.retain_until USING ERRCODE = 'SL423';
    END IF;
    RETURN OLD;
  END IF;
  IF locked AND (NEW.retain_until IS NULL OR NEW.retain_until < OLD.retain_until) THEN
    IF mode = 'compliance' OR NOT bypass THEN
      RAISE EXCEPTION 'The retention of version % of % can only be extended', OLD.version, OLD.name USING ERRCODE = 'SL423';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS object_versions_retention ON storage.object_versions;
CREATE TRIGGER object_versions_retention BEFORE UPDATE OR DELETE ON storage.object_versions
  FOR EACH ROW EXECUTE FUNCTION storage.enforce_version_retention();
