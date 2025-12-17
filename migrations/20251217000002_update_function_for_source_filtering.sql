-- Update database function to support source filtering
-- Allows filtering by data source (web vs mobile_app) in addition to contract range

DROP FUNCTION IF EXISTS crea_output_storico_filtrato(INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION crea_output_storico_filtrato(
  min_contracts INTEGER DEFAULT 1,
  max_contracts INTEGER DEFAULT 2,
  source_filter TEXT DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
AS $$
BEGIN
  -- Increase statement timeout for this transaction only to prevent timeouts with large datasets.
  SET LOCAL statement_timeout = '1200s'; -- 20 minutes

  -- Clear output table
  TRUNCATE storico_output_temp;

  -- Insert filtered results (devices with specified contract range and optional source filter)
  INSERT INTO storico_output_temp (marketing_id, contratto, geo_countries, geo_states, geo_cities, raw_line, source)
  WITH device_counts AS (
    SELECT
      st.marketing_id AS mid
    FROM storico_temp st
    WHERE st.marketing_id IS NOT NULL AND st.marketing_id != ''
      AND st.contratto IS NOT NULL AND st.contratto != ''
      -- Filter by source if specified
      AND (source_filter IS NULL OR st.source = source_filter)
    GROUP BY st.marketing_id
    HAVING COUNT(DISTINCT TRIM(LOWER(st.contratto))) >= min_contracts
      AND (max_contracts IS NULL OR COUNT(DISTINCT TRIM(LOWER(st.contratto))) <= max_contracts)
  )
  SELECT
    t.marketing_id,
    t.contratto,
    t.geo_countries,
    t.geo_states,
    t.geo_cities,
    t.raw_line,
    t.source
  FROM storico_temp t
  WHERE t.marketing_id IN (SELECT mid FROM device_counts)
    -- Apply source filter to final selection as well
    AND (source_filter IS NULL OR t.source = source_filter)
  ORDER BY t.id;

  RETURN 1;
END;
$$;

GRANT EXECUTE ON FUNCTION crea_output_storico_filtrato(INTEGER, INTEGER, TEXT) TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION crea_output_storico_filtrato(INTEGER, INTEGER, TEXT) IS 'Popola storico_output_temp con device che hanno tra min_contracts e max_contracts contratti. Opzionalmente filtra per source (web, mobile_app). Default: 1-2 contratti, no source filter.';
