-- Auditoria de correções de pagamentos quitados, sem alterar a folha existente.
CREATE TABLE IF NOT EXISTS pagamentos_folha_correcoes (
  id TEXT PRIMARY KEY,
  pagamento_id TEXT NOT NULL REFERENCES pagamentos_folha(id),
  empresa_id TEXT NOT NULL,
  corrigido_por TEXT NOT NULL,
  motivo TEXT NOT NULL,
  antes_json TEXT NOT NULL,
  depois_json TEXT NOT NULL,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_folha_correcoes_pagamento ON pagamentos_folha_correcoes(pagamento_id, criado_em);
