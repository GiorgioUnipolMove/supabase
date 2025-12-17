-- Add source column to staging tables for differentiating web vs mobile app data
-- This allows processing both web and mobile app historical data through the same pipeline

-- Add source column to storico_temp
ALTER TABLE storico_temp
ADD COLUMN source TEXT DEFAULT 'web' NOT NULL;

-- Add check constraint to ensure valid source values
ALTER TABLE storico_temp
ADD CONSTRAINT check_storico_temp_source
CHECK (source IN ('web', 'mobile_app'));

-- Add index for efficient filtering by source
CREATE INDEX idx_storico_temp_source ON storico_temp(source);

-- Add source column to storico_output_temp
ALTER TABLE storico_output_temp
ADD COLUMN source TEXT DEFAULT 'web' NOT NULL;

-- Add check constraint to ensure valid source values
ALTER TABLE storico_output_temp
ADD CONSTRAINT check_storico_output_temp_source
CHECK (source IN ('web', 'mobile_app'));

-- Add index for efficient filtering by source
CREATE INDEX idx_storico_output_temp_source ON storico_output_temp(source);

-- Comment for documentation
COMMENT ON COLUMN storico_temp.source IS 'Data source: web (web app) or mobile_app (mobile application)';
COMMENT ON COLUMN storico_output_temp.source IS 'Data source: web (web app) or mobile_app (mobile application)';
