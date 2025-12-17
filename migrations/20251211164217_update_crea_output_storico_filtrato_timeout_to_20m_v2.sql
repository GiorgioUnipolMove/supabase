DROP FUNCTION IF EXISTS crea_output_storico_filtrato();

CREATE OR REPLACE FUNCTION crea_output_storico_filtrato()
RETURNS integer
LANGUAGE plpgsql
AS $$
BEGIN
  -- Increase statement timeout for this transaction only to prevent timeouts with large datasets.
  SET LOCAL statement_timeout = '1200s'; -- Increased to 20 minutes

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

  RETURN 1;
END;
$$;