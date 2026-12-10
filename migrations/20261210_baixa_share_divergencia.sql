-- Valor original permanece em valor_centavos. Valor efetivo representa a baixa bancária.
ALTER TABLE lancamentos ADD COLUMN valor_efetivo_baixa_centavos INTEGER CHECK (valor_efetivo_baixa_centavos IS NULL OR valor_efetivo_baixa_centavos > 0);
ALTER TABLE lancamentos ADD COLUMN motivo_divergencia_baixa TEXT;
ALTER TABLE lancamentos ADD COLUMN observacoes_baixa TEXT;
