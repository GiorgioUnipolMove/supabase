DROP FUNCTION IF EXISTS crea_output_storico_filtrato();

CREATE OR REPLACE FUNCTION crea_output_storico_filtrato()
RETURNS integer
LANGUAGE plpgsql
AS $$
BEGIN
  -- Increase statement timeout for this transaction only to prevent timeouts with large datasets.
  SET LOCAL statement_timeout = '1200s'; -- Increased to 20 minutes (as a safeguard, actual timeout is ~8s)

  -- Clear output table
  TRUNCATE storico_output_temp;

  -- Insert filtered results (devices with 1-2 contracts)
  INSERT INTO storico_output_temp (marketing_id, contratto, geo_countries, geo_states, geo_cities, raw_line)
  WITH device_counts AS (
    SELECT
      st.marketing_id AS mid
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
  WHERE t.marketing_id IN (SELECT mid FROM device_counts)
  ORDER BY t.id;

  RETURN 1;
END;
$$;