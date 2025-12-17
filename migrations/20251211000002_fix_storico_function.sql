-- Fix: Update filtra_storico_1_2_contratti to use TRIM(LOWER()) for contract comparison
-- This ensures case-insensitive and whitespace-insensitive contract counting

CREATE OR REPLACE FUNCTION filtra_storico_1_2_contratti()
RETURNS TABLE (
  marketing_id TEXT,
  contratto TEXT,
  geo_countries TEXT,
  geo_states TEXT,
  geo_cities TEXT,
  raw_line TEXT
) AS $$
BEGIN
  RETURN QUERY
  WITH device_counts AS (
    SELECT
      st.marketing_id AS mid,
      COUNT(DISTINCT TRIM(LOWER(st.contratto))) AS num_contratti
    FROM storico_temp st
    WHERE st.marketing_id IS NOT NULL
      AND st.marketing_id != ''
      AND st.contratto IS NOT NULL
      AND st.contratto != ''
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
$$ LANGUAGE plpgsql;
