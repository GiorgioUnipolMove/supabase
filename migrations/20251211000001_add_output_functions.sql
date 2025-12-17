-- Add functions to handle filtered output without memory issues

-- 1. Create output temp table (if not exists)
CREATE TABLE IF NOT EXISTS storico_output_temp (
  id BIGSERIAL PRIMARY KEY,
  marketing_id TEXT,
  contratto TEXT,
  geo_countries TEXT,
  geo_states TEXT,
  geo_cities TEXT,
  raw_line TEXT
);

CREATE INDEX IF NOT EXISTS idx_output_temp_marketing_id ON storico_output_temp(marketing_id);

-- 2. Function to populate output table with filtered results
CREATE OR REPLACE FUNCTION crea_output_storico_filtrato()
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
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

-- 3. Function to count unique devices in output
CREATE OR REPLACE FUNCTION conta_device_unici_output()
RETURNS TABLE(count BIGINT)
LANGUAGE sql
AS $$
  SELECT COUNT(DISTINCT marketing_id)::BIGINT FROM storico_output_temp;
$$;

-- Grant permissions
ALTER TABLE storico_output_temp OWNER TO postgres;
GRANT EXECUTE ON FUNCTION crea_output_storico_filtrato() TO postgres, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION conta_device_unici_output() TO postgres, anon, authenticated, service_role;
GRANT ALL ON storico_output_temp TO postgres, anon, authenticated, service_role;

COMMENT ON TABLE storico_output_temp IS 'Tabella temporanea per output filtrato - evita memory issues';
COMMENT ON FUNCTION crea_output_storico_filtrato() IS 'Popola storico_output_temp con device che hanno 1-2 contratti';
COMMENT ON FUNCTION conta_device_unici_output() IS 'Conta device unici nella tabella output';
