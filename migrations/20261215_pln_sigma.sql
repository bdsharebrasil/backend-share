CREATE TABLE IF NOT EXISTS pln_validacoes (
  user_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  form_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SUCCESS','WARNING')),
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, payload_hash)
);
CREATE INDEX IF NOT EXISTS idx_pln_validacoes_expira ON pln_validacoes(expires_at);

CREATE TABLE IF NOT EXISTS pln_envios (
  user_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  message_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, payload_hash)
);
CREATE INDEX IF NOT EXISTS idx_pln_envios_user_created ON pln_envios(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pln_auditoria (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  resposta_json TEXT NOT NULL,
  status TEXT NOT NULL,
  message_id TEXT,
  timestamp TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pln_auditoria_user_timestamp ON pln_auditoria(user_id, timestamp DESC);
