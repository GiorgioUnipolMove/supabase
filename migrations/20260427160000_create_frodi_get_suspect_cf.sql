-- Migration: SQL function per ottenere le righe dei CF sospetti
-- Scopo: identificare cluster di contratti che condividono lo stesso CF (hashato),
-- anche cross-canale (web+app). Pattern complementare a frodi_get_suspect_devices:
-- intercetta utenti che usano device diversi ma stesso CF.
-- Restituisce righe complete (1 per contratto) raggruppate per CF Hash.

CREATE OR REPLACE FUNCTION public.frodi_get_suspect_cf(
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
    SELECT fe.cf
    FROM frodi_estrazioni fe
    WHERE fe.canale = ANY(p_canali)
      AND fe.extraction_date = p_extraction_date
      AND fe.cf IS NOT NULL
      AND fe.cf <> ''
    GROUP BY fe.cf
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
  JOIN suspect s USING (cf)
  WHERE fe.extraction_date = p_extraction_date
    AND fe.canale = ANY(p_canali)
  ORDER BY fe.cf, fe.canale, fe.marketing_id, fe.contratto;
$$;

GRANT EXECUTE ON FUNCTION public.frodi_get_suspect_cf(date, int, text[])
  TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION public.frodi_get_suspect_cf(date, int, text[]) IS
  'Ritorna le righe (1 per contratto) dei CF Hash che superano la soglia min_contratti, anche cross-canale (web+app). Complementare a frodi_get_suspect_devices: cattura cluster basati su CF anziché su device.';
