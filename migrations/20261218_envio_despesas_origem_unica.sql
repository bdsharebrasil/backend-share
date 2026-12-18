-- Impede o reenvio semântico de uma despesa importada de uma origem existente.
-- O ID dos itens de relatório é composto por relatorio_id:index, preservando cada item.
-- A mesma origem pode ser enviada para cotistas distintos, mas nunca duas vezes para o mesmo cotista.
CREATE TABLE IF NOT EXISTS envio_despesas_origem (
  origem_tipo TEXT NOT NULL CHECK (origem_tipo IN ('ABASTECIMENTO', 'RECIBO', 'RELATORIO_VIAGEM')),
  origem_id TEXT NOT NULL,
  cotista_id TEXT NOT NULL,
  envio_id TEXT NOT NULL,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (origem_tipo, origem_id, cotista_id)
);

CREATE INDEX IF NOT EXISTS idx_envio_despesas_origem_envio
  ON envio_despesas_origem (envio_id);
