-- Migration: SQL function per ottenere le righe dei device sospetti
-- Scopo: spostare la logica di analisi (count > N contratti per device)
-- da TS in-memory a SQL su frodi_estrazioni.
-- Restituisce le righe complete (1 per contratto) dei device che superano la soglia.

CREATE OR REPLACE FUNCTION public.frodi_get_suspect_devices(
  p_extraction_date date,
  p_min_contratti  int,
  p_canali         text[]
)
RETURNS TABLE (
  marketing_id   text,
  contratto      text,
  canale         text,
  cf             text,
  geo_countries  text,
  geo_states     text,
  geo_cities     text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH suspect AS (
    SELECT fe.marketing_id, fe.canale
    FROM frodi_estrazioni fe
    WHERE fe.canale = ANY(p_canali)
      AND fe.extraction_date = p_extraction_date
    GROUP BY fe.marketing_id, fe.canale
    HAVING COUNT(DISTINCT fe.contratto) > p_min_contratti
  )
  SELECT
    fe.marketing_id,
    fe.contratto,
    fe.canale,
    fe.cf,
    fe.geo_countries,
    fe.geo_states,
    fe.geo_cities
  FROM frodi_estrazioni fe
  JOIN suspect s USING (marketing_id, canale)
  WHERE fe.extraction_date = p_extraction_date
    AND fe.canale = ANY(p_canali)
  ORDER BY fe.canale, fe.marketing_id, fe.contratto;
$$;

GRANT EXECUTE ON FUNCTION public.frodi_get_suspect_devices(date, int, text[])
  TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION public.frodi_get_suspect_devices(date, int, text[]) IS
  'Ritorna le righe (1 per contratto) dei device che superano la soglia min_contratti, per i canali e la data specificati. Sostituisce la logica di filtraCSVBisettimanale TS in-memory.';
