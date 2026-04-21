-- Migration: job state per backfill_frodi_estrazioni edge function
-- Scopo: una invocazione processa UN file GCS, finche la lista non e vuota.

CREATE TABLE IF NOT EXISTS public.frodi_backfill_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL CHECK (status IN ('running', 'completed', 'error')),
  files jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_files integer NOT NULL DEFAULT 0,
  current_index integer NOT NULL DEFAULT 0,
  total_rows_parsed integer NOT NULL DEFAULT 0,
  total_rows_upserted integer NOT NULL DEFAULT 0,
  days_window integer NOT NULL DEFAULT 30,
  source_filter text NOT NULL DEFAULT 'all' CHECK (source_filter IN ('web','app','daily','all')),
  last_file text,
  last_error text,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  updated_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_frodi_backfill_jobs_status
  ON public.frodi_backfill_jobs(status, updated_at DESC);

ALTER TABLE public.frodi_backfill_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_access_frodi_backfill_jobs"
  ON public.frodi_backfill_jobs;

CREATE POLICY "service_role_all_access_frodi_backfill_jobs"
  ON public.frodi_backfill_jobs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

GRANT ALL ON public.frodi_backfill_jobs TO service_role;

COMMENT ON TABLE public.frodi_backfill_jobs IS
  'Job state per backfill_frodi_estrazioni. Un file GCS per invocazione (start/continue/status) per rispettare i limiti Free tier.';
