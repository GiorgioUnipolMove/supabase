-- Normalize existing contract values to uppercase
-- Run this migration to update any existing data

-- 1. Update storico_temp table
UPDATE storico_temp
SET contratto = UPPER(contratto)
WHERE contratto != UPPER(contratto);

-- 2. Update storico_output_temp table
UPDATE storico_output_temp
SET contratto = UPPER(contratto)
WHERE contratto != UPPER(contratto);

-- 3. Update processed_contracts table (deprecated GCS table, but normalize for consistency)
-- Note: contract_hash will be recalculated if this table is ever used again
UPDATE processed_contracts
SET contratto = UPPER(contratto)
WHERE contratto != UPPER(contratto);

-- Log the changes
DO $$
DECLARE
  storico_temp_count INTEGER;
  storico_output_temp_count INTEGER;
  processed_contracts_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO storico_temp_count FROM storico_temp WHERE contratto != UPPER(contratto);
  SELECT COUNT(*) INTO storico_output_temp_count FROM storico_output_temp WHERE contratto != UPPER(contratto);
  SELECT COUNT(*) INTO processed_contracts_count FROM processed_contracts WHERE contratto != UPPER(contratto);

  RAISE NOTICE 'Normalizzazione contratti completata:';
  RAISE NOTICE '  - storico_temp: % righe aggiornate', storico_temp_count;
  RAISE NOTICE '  - storico_output_temp: % righe aggiornate', storico_output_temp_count;
  RAISE NOTICE '  - processed_contracts: % righe aggiornate', processed_contracts_count;
END $$;
