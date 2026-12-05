CREATE TABLE IF NOT EXISTS aeronave_vencimentos (
  aeronave_id TEXT NOT NULL REFERENCES aeronave(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  categoria TEXT NOT NULL CHECK (categoria IN ('PAINEL', 'JEPPESEN', 'GARMIN', 'OUTRO')),
  descricao TEXT NOT NULL CHECK (length(trim(descricao)) BETWEEN 1 AND 120),
  data_vencimento TEXT NOT NULL CHECK (date(data_vencimento, '+0 days') IS data_vencimento),
  observacoes TEXT,
  PRIMARY KEY (aeronave_id, id)
);

CREATE INDEX IF NOT EXISTS idx_aeronave_vencimentos_data
  ON aeronave_vencimentos(aeronave_id, data_vencimento);
