-- Create function to truncate staging tables
-- This is more reliable than DELETE for clearing all rows

CREATE OR REPLACE FUNCTION truncate_staging_tables()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  TRUNCATE storico_temp, storico_output_temp;
END;
$$;

GRANT EXECUTE ON FUNCTION truncate_staging_tables() TO postgres, anon, authenticated, service_role;

COMMENT ON FUNCTION truncate_staging_tables() IS
'Truncates both staging tables (storico_temp and storico_output_temp). More efficient and reliable than DELETE for clearing all rows.';
