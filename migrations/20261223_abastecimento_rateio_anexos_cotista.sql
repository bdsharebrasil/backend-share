-- Anexos por cotista no abastecimento rateado.
-- A despesa continua sendo UMA linha em `abastecimentos` (rateio_entre_cotistas = 1),
-- mas cada cotista participante pode ter seu próprio Nº comanda, Nº NF e anexos
-- (comanda, nota fiscal, boleto), pois cada um pode emitir/pagar documentos diferentes.
-- Os anexos do cotista titular continuam nas colunas comanda_url/nota_url/boleto_url
-- e numero_comanda/numero_nf da tabela `abastecimentos` (sem alteração de schema ali).

CREATE TABLE IF NOT EXISTS abastecimento_rateio_anexos (
  id TEXT PRIMARY KEY,
  abastecimento_id TEXT NOT NULL REFERENCES abastecimentos(id) ON DELETE CASCADE,
  cotista_tipo TEXT NOT NULL CHECK (cotista_tipo IN ('cliente', 'socio')),
  cotista_id TEXT NOT NULL,
  numero_comanda TEXT,
  numero_nf TEXT,
  comanda_url TEXT,
  nota_url TEXT,
  boleto_url TEXT,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_abastecimento_rateio_anexos_abastecimento
  ON abastecimento_rateio_anexos(abastecimento_id, cotista_tipo, cotista_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abastecimento_rateio_anexos_cotista
  ON abastecimento_rateio_anexos(abastecimento_id, cotista_tipo, cotista_id);
