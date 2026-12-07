CREATE TABLE IF NOT EXISTS relatorio_viagem_email (
  relatorio_id TEXT PRIMARY KEY REFERENCES relatorio_despesa_viagem(id),
  status TEXT NOT NULL CHECK (status IN ('PREPARADO', 'PROCESSANDO', 'FALHOU', 'ENVIADO')),
  tentativa_id TEXT NOT NULL,
  email_id TEXT REFERENCES emails_enviados(id),
  iniciado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
