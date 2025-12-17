-- Fix security warnings from Supabase linter
-- 1. Add search_path to all functions
-- 2. Enable RLS on storico_output_temp

-- ============================================================================
-- FIX 1: Add search_path to functions (prevents schema injection attacks)
-- ============================================================================

-- Fix: crea_output_storico_filtrato
DROP FUNCTION IF EXISTS crea_output_storico_filtrato();

CREATE OR REPLACE FUNCTION crea_output_storico_filtrato()
RETURNS integer
LANGUAGE plpgsql
SET statement_timeout = '120s'
SET search_path = public, pg_catalog  -- Security: prevent schema injection
SECURITY DEFINER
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

-- Fix: conta_device_unici_output
DROP FUNCTION IF EXISTS conta_device_unici_output();

CREATE OR REPLACE FUNCTION conta_device_unici_output()
RETURNS TABLE(count BIGINT)
LANGUAGE sql
SET statement_timeout = '60s'
SET search_path = public, pg_catalog  -- Security: prevent schema injection
AS $$
  SELECT COUNT(DISTINCT marketing_id)::BIGINT FROM storico_output_temp;
$$;

-- Fix: analizza_output_storico
DROP FUNCTION IF EXISTS analizza_output_storico();

CREATE OR REPLACE FUNCTION analizza_output_storico()
RETURNS TABLE(
  total_rows BIGINT,
  unique_devices BIGINT,
  devices_with_1_contract BIGINT,
  devices_with_2_contracts BIGINT,
  avg_rows_per_device NUMERIC
)
LANGUAGE plpgsql
SET statement_timeout = '60s'
SET search_path = public, pg_catalog  -- Security: prevent schema injection
AS $$
BEGIN
  RETURN QUERY
  WITH device_stats AS (
    SELECT
      marketing_id,
      COUNT(*) as row_count,
      COUNT(DISTINCT TRIM(LOWER(contratto))) as distinct_contracts
    FROM storico_output_temp
    GROUP BY marketing_id
  )
  SELECT
    (SELECT COUNT(*) FROM storico_output_temp)::BIGINT as total_rows,
    (SELECT COUNT(DISTINCT marketing_id) FROM storico_output_temp)::BIGINT as unique_devices,
    (SELECT COUNT(*) FROM device_stats WHERE distinct_contracts = 1)::BIGINT as devices_with_1_contract,
    (SELECT COUNT(*) FROM device_stats WHERE distinct_contracts = 2)::BIGINT as devices_with_2_contracts,
    (SELECT AVG(row_count) FROM device_stats)::NUMERIC as avg_rows_per_device;
END;
$$;

-- Fix: filtra_storico_1_2_contratti
DROP FUNCTION IF EXISTS filtra_storico_1_2_contratti();

CREATE OR REPLACE FUNCTION filtra_storico_1_2_contratti()
RETURNS TABLE (
  marketing_id TEXT,
  contratto TEXT,
  geo_countries TEXT,
  geo_states TEXT,
  geo_cities TEXT,
  raw_line TEXT
)
LANGUAGE plpgsql
SET search_path = public, pg_catalog  -- Security: prevent schema injection
AS $$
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
$$;

-- ============================================================================
-- FIX 2: Enable RLS on temp tables (storico_temp and storico_output_temp)
-- ============================================================================

-- Enable RLS on storico_temp
ALTER TABLE storico_temp ENABLE ROW LEVEL SECURITY;

-- Drop existing policies if any
DROP POLICY IF EXISTS "service_role_all_access" ON storico_temp;

-- Create policy: Only service_role can access (Edge Functions use service_role)
CREATE POLICY "service_role_all_access"
ON storico_temp
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

-- Enable RLS on storico_output_temp
ALTER TABLE storico_output_temp ENABLE ROW LEVEL SECURITY;

-- Drop existing policies if any
DROP POLICY IF EXISTS "service_role_all_access" ON storico_output_temp;

-- Create policy: Only service_role can access (Edge Functions use service_role)
CREATE POLICY "service_role_all_access"
ON storico_output_temp
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

-- Grant permissions
GRANT EXECUTE ON FUNCTION crea_output_storico_filtrato() TO postgres, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION conta_device_unici_output() TO postgres, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION analizza_output_storico() TO postgres, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION filtra_storico_1_2_contratti() TO postgres, anon, authenticated, service_role;

-- Update comments
COMMENT ON FUNCTION crea_output_storico_filtrato() IS 'Populates storico_output_temp with devices having 1-2 contracts. Timeout: 120s. Security: search_path set.';
COMMENT ON FUNCTION conta_device_unici_output() IS 'Counts unique devices in output table. Timeout: 60s. Security: search_path set.';
COMMENT ON FUNCTION analizza_output_storico() IS 'Returns statistics about output data. Timeout: 60s. Security: search_path set.';
COMMENT ON FUNCTION filtra_storico_1_2_contratti() IS 'Filters devices with 1-2 unique contracts. Security: search_path set.';
COMMENT ON TABLE storico_temp IS 'Temporary import table - RLS enabled, only service_role can access';
COMMENT ON TABLE storico_output_temp IS 'Temporary output table - RLS enabled, only service_role can access';
