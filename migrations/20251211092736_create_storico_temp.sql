-- Migration: Setup tabella e function per elaborazione storica
-- Descrizione: Gestisce import e filtraggio device con 1-2 contratti

-- ============================================
-- 1. Tabella temporanea per import CSV
-- ============================================
CREATE TABLE IF NOT EXISTS storico_temp (
  id BIGSERIAL PRIMARY KEY,
  marketing_id TEXT,
  contratto TEXT,
  geo_countries TEXT,
  geo_states TEXT,
  geo_cities TEXT,
  raw_line TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Index per performance query
CREATE INDEX IF NOT EXISTS idx_storico_temp_marketing_id ON storico_temp(marketing_id);
CREATE INDEX IF NOT EXISTS idx_storico_temp_contratto ON storico_temp(contratto);

-- ============================================
-- 2. Stored Function per filtrare 1-2 contratti
-- ============================================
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

-- ============================================
-- 3. Grant permissions (se necessario)
-- ============================================
-- Permetti accesso alla tabella da service_role
ALTER TABLE storico_temp OWNER TO postgres;

-- Permetti esecuzione function
GRANT EXECUTE ON FUNCTION filtra_storico_1_2_contratti() TO postgres, anon, authenticated, service_role;

-- ============================================
-- 4. Commenti per documentazione
-- ============================================
COMMENT ON TABLE storico_temp IS 'Tabella temporanea per import CSV storico - viene pulita ad ogni esecuzione';
COMMENT ON FUNCTION filtra_storico_1_2_contratti() IS 'Filtra device con esattamente 1 o 2 contratti univoci';
