-- Analisi storica rolling 30gg: device sospetti su TUTTA la finestra frodi_estrazioni.
-- Deduplicazione per (marketing_id, contratto, canale): se lo stesso contratto appare
-- in più date di estrazione conta come 1 unico contratto (DISTINCT ON + extraction_date DESC
-- per prendere i geo più recenti).
-- Usata dalla bisettimanale per trovare nuovi sospetti non emersi nell'estrazione corrente.

CREATE OR REPLACE FUNCTION public.frodi_get_suspect_devices_rolling(
  p_min_contratti int,
  p_canali        text[]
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
    GROUP BY fe.marketing_id, fe.canale
    HAVING COUNT(DISTINCT fe.contratto) > p_min_contratti
  ),
  deduped AS (
    SELECT DISTINCT ON (fe.marketing_id, fe.contratto, fe.canale)
      fe.marketing_id,
      fe.contratto,
      fe.canale,
      fe.cf,
      fe.geo_countries,
      fe.geo_states,
      fe.geo_cities
    FROM frodi_estrazioni fe
    JOIN suspect s USING (marketing_id, canale)
    WHERE fe.canale = ANY(p_canali)
    ORDER BY fe.marketing_id, fe.contratto, fe.canale, fe.extraction_date DESC
  )
  SELECT * FROM deduped
  ORDER BY canale, marketing_id, contratto;
$$;

GRANT EXECUTE ON FUNCTION public.frodi_get_suspect_devices_rolling(int, text[])
  TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION public.frodi_get_suspect_devices_rolling(int, text[]) IS
  'Ritorna device sospetti su tutta la finestra rolling 30gg di frodi_estrazioni (contratti deduplicati cross-date). Usata dalla bisettimanale per intercettare sospetti distribuiti su più estrazioni.';


-- Versione CF della stessa logica: raggruppa per cf hash su tutta la finestra 30gg.

CREATE OR REPLACE FUNCTION public.frodi_get_suspect_cf_rolling(
  p_min_contratti int,
  p_canali        text[]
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
      AND fe.cf IS NOT NULL
      AND fe.cf <> ''
    GROUP BY fe.cf
    HAVING COUNT(DISTINCT fe.contratto) > p_min_contratti
  ),
  deduped AS (
    SELECT DISTINCT ON (fe.cf, fe.contratto, fe.canale)
      fe.marketing_id,
      fe.contratto,
      fe.canale,
      fe.cf,
      fe.geo_countries,
      fe.geo_states,
      fe.geo_cities
    FROM frodi_estrazioni fe
    JOIN suspect s USING (cf)
    WHERE fe.canale = ANY(p_canali)
    ORDER BY fe.cf, fe.contratto, fe.canale, fe.extraction_date DESC
  )
  SELECT * FROM deduped
  ORDER BY cf, canale, marketing_id, contratto;
$$;

GRANT EXECUTE ON FUNCTION public.frodi_get_suspect_cf_rolling(int, text[])
  TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION public.frodi_get_suspect_cf_rolling(int, text[]) IS
  'Ritorna CF sospetti su tutta la finestra rolling 30gg di frodi_estrazioni (contratti deduplicati cross-date). Complementare a frodi_get_suspect_devices_rolling.';
