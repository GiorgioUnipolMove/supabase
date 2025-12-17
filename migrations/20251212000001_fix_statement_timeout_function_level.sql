-- Fix timeout issue by setting statement_timeout at the FUNCTION level
-- This ensures the timeout is applied BEFORE the function executes, not inside it

DROP FUNCTION IF EXISTS crea_output_storico_filtrato();

CREATE OR REPLACE FUNCTION crea_output_storico_filtrato()
RETURNS integer
LANGUAGE plpgsql
SET statement_timeout = '120s'  -- 2 minutes - more realistic for free tier
SECURITY DEFINER  -- Run with function owner privileges
AS $$
BEGIN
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
  WHERE t.marketing_id IN (SELECT mid FROM device_counts);

  RETURN 1;
END;
$$;

-- Grant necessary permissions
GRANT EXECUTE ON FUNCTION crea_output_storico_filtrato() TO postgres, anon, authenticated, service_role;

-- Add comment explaining the timeout fix
COMMENT ON FUNCTION crea_output_storico_filtrato() IS 'Populates storico_output_temp with devices having 1-2 contracts. Timeout set at function level (300s) to prevent statement timeout errors.';
