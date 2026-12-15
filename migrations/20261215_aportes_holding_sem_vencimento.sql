UPDATE movimentos_holding
SET data_vencimento = NULL,
    status = 'APORTE_MENSAL',
    atualizado_em = CURRENT_TIMESTAMP
WHERE tipo_caixa = 'HOLD'
  AND UPPER(COALESCE(fluxo, '')) = 'APORTE'
  AND UPPER(COALESCE(status, '')) IN ('EM_ABERTO', 'EM_ATRASO');

UPDATE rateio_hold
SET data_vencimento = NULL,
    atualizado_em = CURRENT_TIMESTAMP
WHERE UPPER(COALESCE(status, '')) IN ('EM_ABERTO', 'EM_ATRASO')
  AND EXISTS (
    SELECT 1
    FROM movimentos_holding mh
    WHERE mh.id = rateio_hold.movimento_id
      AND mh.tipo_caixa = 'HOLD'
      AND UPPER(COALESCE(mh.fluxo, '')) = 'APORTE'
  );
