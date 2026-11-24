-- 0017: database tools (design 08): down migrations kept with each applied migration, so a
-- migration can be rolled back; who applied it, how long it took and how risky it was.
ALTER TABLE stopalava.schema_migrations
  ADD COLUMN IF NOT EXISTS down_sql    text,
  ADD COLUMN IF NOT EXISTS applied_by  text,
  ADD COLUMN IF NOT EXISTS duration_ms int,
  ADD COLUMN IF NOT EXISTS risk        text;
