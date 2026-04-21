ALTER TABLE public.frodi_combined_jobs
  ALTER COLUMN web_total_rows DROP NOT NULL,
  ALTER COLUMN app_total_rows DROP NOT NULL,
  ALTER COLUMN web_header_line DROP NOT NULL,
  ALTER COLUMN app_header_line DROP NOT NULL;

COMMENT ON COLUMN public.frodi_combined_jobs.web_total_rows IS
'Optional total rows for web file. Populated lazily when the last web chunk is reached.';

COMMENT ON COLUMN public.frodi_combined_jobs.app_total_rows IS
'Optional total rows for app file. Populated lazily when the last app chunk is reached.';

COMMENT ON COLUMN public.frodi_combined_jobs.web_header_line IS
'Optional cached web CSV header. Populated on first processed web chunk.';

COMMENT ON COLUMN public.frodi_combined_jobs.app_header_line IS
'Optional cached app CSV header. Populated on first processed app chunk.';
