-- 1. Fix statement timeout in 'crea_output_storico_filtrato'
-- The original function was timing out on large datasets.
-- We increase the local statement timeout to 5 minutes (300s) for this specific transaction.
-- For a long-term, performant solution, consider adding an index on the 'storico_temp' table:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_storico_temp_marketing_id_contratto ON public.storico_temp (marketing_id, contratto);

CREATE OR REPLACE FUNCTION crea_output_storico_filtrato()
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  -- Increase statement timeout for this transaction only to prevent timeouts with large datasets.
  SET LOCAL statement_timeout = '300s';

  -- Clear output table
  TRUNCATE storico_output_temp;

  -- Insert filtered results (devices with 1-2 contracts)
  INSERT INTO storico_output_temp (marketing_id, contratto, geo_countries, geo_states, geo_cities, raw_line)
  WITH device_counts AS (
    SELECT
      st.marketing_id AS mid,
      COUNT(DISTINCT TRIM(LOWER(st.contratto))) AS num_contratti
    FROM storico_temp st
    WHERE st.marketing_id IS NOT NULL AND st.marketing_id != ''
      AND st.contratto IS NOT NULL AND st.contratto != ''
    GROUP BY st.marketing_id
    HAVING COUNT(DISTINCT TRIM(LOWER(st.contratto))) BETWEEN 1 AND 2
  )
  SELECT
    t.marketing_id,
    t.contratto,
    t.geo_countries,
    t.geo_states,
    t.geo_cities,
    t.raw_line
  FROM storico_temp t
  INNER JOIN device_counts dc ON t.marketing_id = dc.mid
  ORDER BY t.marketing_id;
END;
$$;

-- Grant permissions again to be safe
ALTER FUNCTION crea_output_storico_filtrato() OWNER TO postgres;
GRANT EXECUTE ON FUNCTION crea_output_storico_filtrato() TO postgres, anon, authenticated, service_role;
