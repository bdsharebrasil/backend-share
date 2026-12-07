CREATE TABLE IF NOT EXISTS pagamentos_folha_comprovantes (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  pagamento_id TEXT NOT NULL REFERENCES pagamentos_folha(id) ON DELETE CASCADE,
  url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
  criado_por TEXT,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_pagamentos_folha_comprovantes_pagamento
  ON pagamentos_folha_comprovantes(pagamento_id, criado_em, id);
