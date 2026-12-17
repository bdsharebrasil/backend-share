-- Migration: Create sequencia_recibos_share table for collaborator receipts
-- This table doesn't require cotista_aeronave_id, only SHARE sequences
-- Format: SHR + ano + numero sequential

CREATE TABLE IF NOT EXISTS sequencia_recibos_share (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (randomblob(16) || hex(randomblob(16))),
  codigo TEXT,
  ano TEXT NOT NULL,
  proximo_numero INTEGER NOT NULL DEFAULT 1,
  UNIQUE(codigo, ano)
);

-- Index for faster lookups
CREATE INDEX IF NOT EXISTS idx_sequencia_recibos_share_ano ON sequencia_recibos_share(ano);
CREATE INDEX IF NOT EXISTS idx_sequencia_recibos_share_codigo ON sequencia_recibos_share(codigo);