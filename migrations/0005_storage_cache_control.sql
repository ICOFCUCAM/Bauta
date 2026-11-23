-- 0005: per-object Cache-Control for public downloads.
ALTER TABLE storage.objects ADD COLUMN cache_control text;
