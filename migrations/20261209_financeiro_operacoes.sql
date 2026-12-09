-- Registra o fechamento auditável do balanço mensal por aeronave.
-- O snapshot é imutável; uma correção exige processo explícito de reabertura.
CREATE TABLE IF NOT EXISTS balanco_fechamentos (
  id TEXT PRIMARY KEY,
  aeronave_id TEXT NOT NULL REFERENCES aeronave(id),
  competencia TEXT NOT NULL CHECK (competencia GLOB '20[0-9][0-9]-0[1-9]' OR competencia GLOB '20[0-9][0-9]-1[0-2]'),
  inicio TEXT NOT NULL,
  fim TEXT NOT NULL,
  versao INTEGER NOT NULL DEFAULT 1 CHECK (versao > 0),
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  snapshot_sha256 TEXT NOT NULL CHECK (length(snapshot_sha256) = 64),
  fechado_por TEXT NOT NULL,
  fechado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  idempotency_key TEXT NOT NULL UNIQUE,
  UNIQUE (aeronave_id, competencia)
);

CREATE INDEX IF NOT EXISTS idx_balanco_fechamentos_competencia
  ON balanco_fechamentos (competencia, aeronave_id);

CREATE TRIGGER IF NOT EXISTS trg_balanco_fechamentos_imutavel_update
BEFORE UPDATE ON balanco_fechamentos BEGIN
  SELECT RAISE(ABORT, 'balanco_fechado_imutavel');
END;

CREATE TRIGGER IF NOT EXISTS trg_balanco_fechamentos_imutavel_delete
BEFORE DELETE ON balanco_fechamentos BEGIN
  SELECT RAISE(ABORT, 'balanco_fechado_imutavel');
END;
