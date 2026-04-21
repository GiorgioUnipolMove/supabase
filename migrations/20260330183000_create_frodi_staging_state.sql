CREATE TABLE IF NOT EXISTS public.frodi_staging_state (
  scope text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('empty', 'importing', 'ready', 'invalid')),
  web_fingerprint text,
  app_fingerprint text,
  web_gcs_file text,
  app_gcs_file text,
  web_storage_file text,
  app_storage_file text,
  web_total_rows integer,
  app_total_rows integer,
  loaded_by_function text,
  loaded_by_job_id uuid,
  loaded_at timestamp without time zone,
  updated_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_frodi_staging_state_status
ON public.frodi_staging_state(status, updated_at DESC);

ALTER TABLE public.frodi_staging_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_access_frodi_staging_state"
ON public.frodi_staging_state;

CREATE POLICY "service_role_all_access_frodi_staging_state"
ON public.frodi_staging_state
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

GRANT ALL ON public.frodi_staging_state TO service_role;

COMMENT ON TABLE public.frodi_staging_state IS
'Tracks whether storico_temp currently contains the latest imported historical web/app dataset and can be reused by combined/lookup jobs.';
