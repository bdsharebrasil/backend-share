-- Migration: Add cotista_id column to contas_apagar table
-- The correct column name is cotista_id, not cotista_aeronave_id

ALTER TABLE contas_apagar ADD COLUMN cotista_id TEXT REFERENCES cotista_aeronave(id);

-- Preserve the existing relation when migrating from the legacy column.
UPDATE contas_apagar SET cotista_id = cotista_aeronave_id WHERE cotista_aeronave_id IS NOT NULL;
