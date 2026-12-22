-- Uma baixa integral pode estar registrada em apenas uma linha de rateio.
-- Quando o total pago cobre o rateio ativo, a despesa e todas as suas cotas
-- estão quitadas perante o fornecedor; a obrigação entre cotistas permanece
-- calculada pelo pagador e pelo valor efetivamente desembolsado.

UPDATE rateio_despesas AS rd
   SET status = CASE
     WHEN COALESCE(rd.pago_diretamente, 0) = 1 THEN 'PAGO_DIRETAMENTE'
     ELSE 'PAGO'
   END
 WHERE UPPER(COALESCE(rd.status, '')) <> 'CANCELADO'
   AND rd.lancamento_id IS NOT NULL
   AND rd.lancamento_id IN (
     SELECT grupo.lancamento_id
       FROM rateio_despesas AS grupo
      WHERE UPPER(COALESCE(grupo.status, '')) <> 'CANCELADO'
      GROUP BY grupo.lancamento_id
     HAVING SUM(COALESCE(grupo.valor_rateado_centavos, 0)) > 0
        AND SUM(COALESCE(grupo.valor_pago_real_centavos, 0)) >= SUM(COALESCE(grupo.valor_rateado_centavos, 0))
   );

UPDATE lancamentos AS l
   SET status = 'PAGO',
       data_pagamento = COALESCE(
         l.data_pagamento,
         (SELECT MAX(rd.data_pagamento)
            FROM rateio_despesas AS rd
           WHERE rd.lancamento_id = l.id
             AND UPPER(COALESCE(rd.status, '')) <> 'CANCELADO')
       ),
       atualizado_em = CURRENT_TIMESTAMP
 WHERE UPPER(COALESCE(l.status, '')) NOT IN ('CANCELADO', 'ESTORNO')
   AND l.id IN (
     SELECT grupo.lancamento_id
       FROM rateio_despesas AS grupo
      WHERE UPPER(COALESCE(grupo.status, '')) <> 'CANCELADO'
      GROUP BY grupo.lancamento_id
     HAVING SUM(COALESCE(grupo.valor_rateado_centavos, 0)) > 0
        AND SUM(COALESCE(grupo.valor_pago_real_centavos, 0)) >= SUM(COALESCE(grupo.valor_rateado_centavos, 0))
   );
