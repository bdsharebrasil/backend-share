-- Migration: Add cotista_id column to contas_apagar table
-- The correct column name is cotista_id, not cotista_aeronave_id

ALTER TABLE contas_apagar ADD COLUMN cotista_id TEXT;

-- Update cotista_id from cotista_aeronave_id where it exists
UPDATE contas_apagar SET cotista_id = cotista_aeronave_id WHERE cotista_aeronave_id IS NOT NULL;

-- Add comment for clarity
COMMENT ON COLUMN contas_apagar.cotista_id IS 'ID do cotista (cliente ou sócio) que esta pagando';
