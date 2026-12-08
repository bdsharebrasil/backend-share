CREATE TABLE IF NOT EXISTS colaborador_holerite_ciencias (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user_profiles(id),
  competencia_ano INTEGER NOT NULL CHECK (competencia_ano BETWEEN 2000 AND 9999),
  competencia_mes INTEGER NOT NULL CHECK (competencia_mes BETWEEN 1 AND 12),
  documento_key TEXT NOT NULL,
  documento_sha256 TEXT NOT NULL CHECK (length(documento_sha256) = 64),
  termo_versao TEXT NOT NULL,
  termo TEXT NOT NULL,
  registrado_em TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  UNIQUE (user_id, documento_key, documento_sha256)
);

CREATE INDEX IF NOT EXISTS idx_colaborador_holerite_ciencias_usuario_competencia
  ON colaborador_holerite_ciencias(user_id, competencia_ano, competencia_mes, registrado_em);

CREATE TRIGGER IF NOT EXISTS colaborador_holerite_ciencias_imutavel_update
BEFORE UPDATE ON colaborador_holerite_ciencias
BEGIN
  SELECT RAISE(ABORT, 'registro_de_ciencia_imutavel');
END;

CREATE TRIGGER IF NOT EXISTS colaborador_holerite_ciencias_imutavel_delete
BEFORE DELETE ON colaborador_holerite_ciencias
BEGIN
  SELECT RAISE(ABORT, 'registro_de_ciencia_imutavel');
END;
