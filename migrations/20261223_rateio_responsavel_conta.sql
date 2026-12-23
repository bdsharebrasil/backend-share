-- Cotista que está com a conta inteira. NULL = cada cotista paga a própria parte.
ALTER TABLE rateio_despesas ADD COLUMN responsavel_conta_id TEXT;
