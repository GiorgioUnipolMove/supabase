-- Debug query to understand the output data distribution

-- Function to analyze the output data
CREATE OR REPLACE FUNCTION analizza_output_storico()
RETURNS TABLE(
  total_rows BIGINT,
  unique_devices BIGINT,
  devices_with_1_contract BIGINT,
  devices_with_2_contracts BIGINT,
  avg_rows_per_device NUMERIC
)
LANGUAGE sql
AS $$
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
    (SELECT AVG(row_count) FROM device_stats)::NUMERIC as avg_rows_per_device
  FROM device_stats
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION analizza_output_storico() TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION analizza_output_storico() IS 'Returns statistics about the output data to verify correctness';
