-- Supabase compatibility (design 10): the supabase_realtime publication and storage helpers.
-- Apps enable change events with
--   ALTER PUBLICATION supabase_realtime ADD TABLE public.todos;
-- Stopalava's change feed uses a trigger per table (realtime.enable). This creates the publication
-- (if it doesn't exist) and an event trigger that enables the change feed for every table added
-- to it. Event triggers need a superuser: without one, this part is skipped, and
-- SELECT realtime.enable('public.todos') does the same by hand.
DO $pub$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      CREATE PUBLICATION supabase_realtime;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'not allowed to create the publication supabase_realtime: skipped';
    END;
  END IF;
END
$pub$;

CREATE OR REPLACE FUNCTION realtime.sync_publication() RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $f$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT format('%I.%I', pt.schemaname, pt.tablename)::regclass AS tbl
      FROM pg_publication_tables pt
     WHERE pt.pubname = 'supabase_realtime'
       AND NOT EXISTS (
         SELECT 1 FROM pg_trigger t
          WHERE t.tgrelid = format('%I.%I', pt.schemaname, pt.tablename)::regclass AND t.tgname = 'stopalava_realtime')
  LOOP
    PERFORM realtime.enable(r.tbl);
  END LOOP;
END $f$;

CREATE OR REPLACE FUNCTION realtime.on_publication_change() RETURNS event_trigger
LANGUAGE plpgsql SET search_path = '' AS $f$
BEGIN
  PERFORM realtime.sync_publication();
END $f$;

DO $evt$
BEGIN
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    DROP EVENT TRIGGER IF EXISTS stopalava_realtime_publication;
    CREATE EVENT TRIGGER stopalava_realtime_publication ON ddl_command_end
      WHEN TAG IN ('CREATE PUBLICATION', 'ALTER PUBLICATION')
      EXECUTE FUNCTION realtime.on_publication_change();
  ELSE
    RAISE NOTICE 'not a superuser: ALTER PUBLICATION supabase_realtime won''t enable the change feed automatically';
  END IF;
END
$evt$;

-- Tables already in the publication.
SELECT realtime.sync_publication();

-- Supabase's storage helpers, used in storage policies such as
--   (storage.foldername(name))[1] = auth.uid()::text
CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)]
$f$;
CREATE OR REPLACE FUNCTION storage.filename(name text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)]
$f$;
CREATE OR REPLACE FUNCTION storage.extension(name text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT CASE WHEN storage.filename(name) LIKE '%.%' THEN lower(regexp_replace(storage.filename(name), '^.*\.', '')) ELSE '' END
$f$;
GRANT EXECUTE ON FUNCTION storage.foldername(text), storage.filename(text), storage.extension(text) TO anon, authenticated, service_role;
