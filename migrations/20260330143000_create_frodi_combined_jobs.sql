CREATE TABLE IF NOT EXISTS public.frodi_combined_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL CHECK (status IN ('running', 'completed', 'error')),
  phase text NOT NULL CHECK (phase IN ('web', 'app', 'aggregation', 'done')),
  web_file text NOT NULL,
  app_file text NOT NULL,
  web_total_rows integer NOT NULL DEFAULT 0,
  app_total_rows integer NOT NULL DEFAULT 0,
  web_header_line text NOT NULL,
  app_header_line text NOT NULL,
  current_chunk integer NOT NULL DEFAULT 0,
  min_contracts integer NOT NULL DEFAULT 1,
  max_contracts integer,
  skip_email boolean NOT NULL DEFAULT false,
  last_error text,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  updated_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_frodi_combined_jobs_status
ON public.frodi_combined_jobs(status, updated_at DESC);

ALTER TABLE public.frodi_combined_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_access_frodi_combined_jobs"
ON public.frodi_combined_jobs;

CREATE POLICY "service_role_all_access_frodi_combined_jobs"
ON public.frodi_combined_jobs
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

GRANT ALL ON public.frodi_combined_jobs TO service_role;

COMMENT ON TABLE public.frodi_combined_jobs IS
'Job state for elabora_frodi_storico_combined. One chunk per invocation to stay within free-tier worker limits.';

CREATE TABLE IF NOT EXISTS public.frodi_combined_job_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.frodi_combined_jobs(id) ON DELETE CASCADE,
  phase text NOT NULL CHECK (phase IN ('web', 'app')),
  chunk_number integer NOT NULL,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  UNIQUE(job_id, phase, chunk_number)
);

CREATE INDEX IF NOT EXISTS idx_frodi_combined_job_chunks_job
ON public.frodi_combined_job_chunks(job_id, phase, chunk_number);

ALTER TABLE public.frodi_combined_job_chunks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_access_frodi_combined_job_chunks"
ON public.frodi_combined_job_chunks;

CREATE POLICY "service_role_all_access_frodi_combined_job_chunks"
ON public.frodi_combined_job_chunks
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

GRANT ALL ON public.frodi_combined_job_chunks TO service_role;

COMMENT ON TABLE public.frodi_combined_job_chunks IS
'Completed chunks for elabora_frodi_storico_combined. Prevents duplicate imports when a chunk is retried.';
