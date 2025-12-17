-- Fix timeouts for ALL storico functions by setting statement_timeout at function level

-- 1. Fix conta_device_unici_output (currently timing out at ~8s)
DROP FUNCTION IF EXISTS conta_device_unici_output();

CREATE OR REPLACE FUNCTION conta_device_unici_output()
RETURNS TABLE(count BIGINT)
LANGUAGE sql
SET statement_timeout = '60s'  -- Set timeout at function level
AS $$
  SELECT COUNT(DISTINCT marketing_id)::BIGINT FROM storico_output_temp;
$$;

-- 2. Fix analizza_output_storico (will also timeout)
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
SET statement_timeout = '60s'  -- Set timeout at function level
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

-- Grant permissions
GRANT EXECUTE ON FUNCTION conta_device_unici_output() TO postgres, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION analizza_output_storico() TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION conta_device_unici_output() IS 'Counts unique devices in output table - timeout set to 60s';
COMMENT ON FUNCTION analizza_output_storico() IS 'Returns statistics about output data - timeout set to 60s';
