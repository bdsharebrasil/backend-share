CREATE TABLE IF NOT EXISTS relatorio_viagem_sincronizacao_reembolso (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  relatorio_id TEXT NOT NULL REFERENCES relatorio_despesa_viagem(id) ON DELETE CASCADE,
  usuario_id TEXT,
  origem TEXT NOT NULL CHECK (origem IN ('aprovacao_interna', 'aprovacao_publica', 'financeiro')),
  status TEXT NOT NULL CHECK (status IN ('processando', 'falhou', 'concluido')),
  iniciado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finalizado_em TEXT
);

CREATE INDEX IF NOT EXISTS idx_relatorio_viagem_sincronizacao_relatorio
  ON relatorio_viagem_sincronizacao_reembolso(relatorio_id, id DESC);
