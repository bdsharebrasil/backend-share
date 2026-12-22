-- Bloqueia novos abastecimentos com a mesma identidade financeira:
-- cotista, data, NF, comanda, litros e valor total.
CREATE TRIGGER IF NOT EXISTS bloquear_abastecimento_duplicado
BEFORE INSERT ON abastecimentos
WHEN EXISTS (
  SELECT 1 FROM abastecimentos existente
   WHERE COALESCE(NULLIF(TRIM(existente.cliente_id), ''), '') = COALESCE(NULLIF(TRIM(NEW.cliente_id), ''), '')
     AND COALESCE(NULLIF(TRIM(existente.socio_id), ''), '') = COALESCE(NULLIF(TRIM(NEW.socio_id), ''), '')
     AND date(existente.data) = date(NEW.data)
     AND COALESCE(NULLIF(TRIM(existente.numero_nf), ''), '') = COALESCE(NULLIF(TRIM(NEW.numero_nf), ''), '')
     AND COALESCE(NULLIF(TRIM(existente.numero_comanda), ''), '') = COALESCE(NULLIF(TRIM(NEW.numero_comanda), ''), '')
     AND ABS(CAST(existente.litros AS REAL) - CAST(NEW.litros AS REAL)) < 0.000001
     AND ABS(CAST(existente.valor_total AS REAL) - CAST(NEW.valor_total AS REAL)) < 0.000001
)
BEGIN
  SELECT RAISE(ABORT, 'ABASTECIMENTO_DUPLICADO');
END;
