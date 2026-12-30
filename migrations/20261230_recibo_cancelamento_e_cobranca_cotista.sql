-- Cancelar e reativar recibos guardam a situação anterior de cada registro.
-- `recibos` já tem a coluna em produção; nas demais tabelas ela faltava e o
-- cancelamento terminava em erro 500.
ALTER TABLE lancamentos ADD COLUMN status_anterior TEXT;
ALTER TABLE movimentos_holding ADD COLUMN status_anterior TEXT;
ALTER TABLE rateio_despesas ADD COLUMN status_anterior TEXT;
ALTER TABLE rateio_hold ADD COLUMN status_anterior TEXT;
ALTER TABLE contas_apagar ADD COLUMN status_anterior TEXT;
ALTER TABLE contas_areceber ADD COLUMN status_anterior TEXT;
ALTER TABLE reembolsos ADD COLUMN status_anterior TEXT;

-- Recibo de colaborador com vínculo: cotista que será cobrado depois que a
-- Share pagar o colaborador. NULL = despesa somente da Share.
ALTER TABLE recibos ADD COLUMN cobranca_cotista_id TEXT REFERENCES cotista_aeronave(id);
