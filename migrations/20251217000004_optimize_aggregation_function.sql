-- Optimize the aggregation function for better performance
-- Uses uppercase contracts (already normalized) and JOIN instead of IN subquery

DROP FUNCTION IF EXISTS crea_output_storico_filtrato(INTEGER, INTEGER, TEXT);

CREATE OR REPLACE FUNCTION crea_output_storico_filtrato(
  min_contracts INTEGER DEFAULT 1,
  max_contracts INTEGER DEFAULT 2,
  source_filter TEXT DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
AS $$
BEGIN
  -- Note: Free tier timeout is ~2 minutes at connection level
  -- This query is optimized to complete well under that
  SET LOCAL statement_timeout = '120s';

  -- Clear output table
  TRUNCATE storico_output_temp;

  -- Optimized: Use JOIN instead of IN, and UPPER() instead of TRIM(LOWER())
  -- Since contracts are already normalized to uppercase
  INSERT INTO storico_output_temp (marketing_id, contratto, geo_countries, geo_states, geo_cities, raw_line, source)
  SELECT
    t.marketing_id,
    t.contratto,
    t.geo_countries,
    t.geo_states,
    t.geo_cities,
    t.raw_line,
    t.source
  FROM storico_temp t
  INNER JOIN (
    SELECT
      st.marketing_id,
      COUNT(DISTINCT st.contratto) as contract_count
    FROM storico_temp st
    WHERE st.marketing_id IS NOT NULL
      AND st.marketing_id != ''
      AND st.contratto IS NOT NULL
      AND st.contratto != ''
      AND (source_filter IS NULL OR st.source = source_filter)
    GROUP BY st.marketing_id
    HAVING COUNT(DISTINCT st.contratto) >= min_contracts
      AND (max_contracts IS NULL OR COUNT(DISTINCT st.contratto) <= max_contracts)
  ) device_counts ON t.marketing_id = device_counts.marketing_id
  WHERE (source_filter IS NULL OR t.source = source_filter)
  ORDER BY t.id;

  RETURN 1;
END;
$$;

GRANT EXECUTE ON FUNCTION crea_output_storico_filtrato(INTEGER, INTEGER, TEXT) TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION crea_output_storico_filtrato(INTEGER, INTEGER, TEXT) IS
'Optimized version: Uses UPPER (contracts already normalized) and JOIN instead of IN. Designed for Supabase free tier 2-minute timeout.';
