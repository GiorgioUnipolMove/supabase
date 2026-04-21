-- Migration: storico rolling 30 giorni di tutte le estrazioni (input grezzo web/app/daily)
-- Scopo: abilitare analisi ad-hoc via SQL (es. lookup contratto -> device id)

-- ============================================
-- 1. Tabella frodi_estrazioni
-- ============================================
CREATE TABLE IF NOT EXISTS public.frodi_estrazioni (
  id BIGSERIAL PRIMARY KEY,
  marketing_id TEXT NOT NULL,
  contratto TEXT NOT NULL,
  canale TEXT NOT NULL CHECK (canale IN ('web', 'app', 'daily')),
  geo_countries TEXT,
  geo_states TEXT,
  geo_cities TEXT,
  extraction_date DATE NOT NULL,
  run_id BIGINT,
  source_file TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS frodi_estrazioni_unique
  ON public.frodi_estrazioni (marketing_id, contratto, canale, extraction_date);

CREATE INDEX IF NOT EXISTS idx_frodi_estrazioni_contratto
  ON public.frodi_estrazioni (contratto);

CREATE INDEX IF NOT EXISTS idx_frodi_estrazioni_marketing_id
  ON public.frodi_estrazioni (marketing_id);

CREATE INDEX IF NOT EXISTS idx_frodi_estrazioni_extraction_date
  ON public.frodi_estrazioni (extraction_date DESC);

ALTER TABLE public.frodi_estrazioni OWNER TO postgres;
ALTER TABLE public.frodi_estrazioni ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_access_frodi_estrazioni"
  ON public.frodi_estrazioni;

CREATE POLICY "service_role_all_access_frodi_estrazioni"
  ON public.frodi_estrazioni
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

GRANT ALL ON public.frodi_estrazioni TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.frodi_estrazioni_id_seq TO service_role;

COMMENT ON TABLE public.frodi_estrazioni IS
  'Storico rolling 30gg delle estrazioni grezze (web/app bisettimanale + daily). Usato per lookup ad-hoc contratto->device.';

-- ============================================
-- 2. Funzione di cleanup a 30 giorni
-- ============================================
CREATE OR REPLACE FUNCTION public.cleanup_old_estrazioni()
RETURNS TABLE(deleted_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_deleted_count integer;
BEGIN
  DELETE FROM frodi_estrazioni
  WHERE extraction_date < (CURRENT_DATE - INTERVAL '30 days');

  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

  RETURN QUERY SELECT v_deleted_count;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.cleanup_old_estrazioni()
  TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION public.cleanup_old_estrazioni() IS
  'Elimina righe in frodi_estrazioni con extraction_date > 30 giorni.';

-- ============================================
-- 3. Drop funzioni DB orfane (non piu referenziate dalle edge function)
-- ============================================
DROP FUNCTION IF EXISTS public.filtra_storico_1_2_contratti();
DROP FUNCTION IF EXISTS public.insert_processed_contract(text, text, text);
DROP FUNCTION IF EXISTS public.is_contract_processed(text, text);
