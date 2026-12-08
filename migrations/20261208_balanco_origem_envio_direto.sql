-- Despesas diretas são representadas pelo envio, sem lançamento de caixa obrigatório.
-- Mantém colisões não comprovadas como ambíguas; não altera dados financeiros.
DROP VIEW IF EXISTS vw_balanco_rateios;
CREATE VIEW vw_balanco_rateios AS
 SELECT 'CLIENTE:' || r.id AS id, r.aeronave_id, r.cotista_id AS participante_id,
        'CLIENTES' AS dominio,
        CASE
          WHEN EXISTS (SELECT 1 FROM lancamentos l WHERE l.id=r.lancamento_id
            AND l.aeronave_id=r.aeronave_id AND UPPER(COALESCE(l.origem_tipo,''))='ENVIO_DESPESA'
            AND l.origem_id=r.lancamento_id)
            AND (SELECT COUNT(*) FROM envio_despesas e WHERE e.id=r.lancamento_id)=1
            AND EXISTS (SELECT 1 FROM envio_despesas e WHERE e.id=r.lancamento_id
              AND e.lancamento_id=r.lancamento_id AND e.aeronave_id=r.aeronave_id
              AND UPPER(COALESCE(e.tipo_caixa,e.tipo,''))='CLIENTE')
            THEN 'LANCAMENTO:' || r.lancamento_id
          WHEN EXISTS (SELECT 1 FROM lancamentos l WHERE l.id=r.lancamento_id)
            AND EXISTS (SELECT 1 FROM envio_despesas e WHERE e.id=r.lancamento_id)
            THEN 'SEM_VINCULO:AMBIGUO:' || r.id
          WHEN EXISTS (SELECT 1 FROM lancamentos l WHERE l.id=r.lancamento_id)
            THEN 'LANCAMENTO:' || r.lancamento_id
          WHEN (SELECT COUNT(*) FROM envio_despesas e WHERE e.aeronave_id=r.aeronave_id AND UPPER(COALESCE(e.tipo_caixa,e.tipo,''))='CLIENTE' AND (e.id=r.lancamento_id OR e.lancamento_id=r.lancamento_id))=1
            THEN 'ENVIO:' || (SELECT e.id FROM envio_despesas e WHERE e.aeronave_id=r.aeronave_id AND UPPER(COALESCE(e.tipo_caixa,e.tipo,''))='CLIENTE' AND (e.id=r.lancamento_id OR e.lancamento_id=r.lancamento_id))
          WHEN (SELECT COUNT(*) FROM envio_despesas e WHERE e.aeronave_id=r.aeronave_id AND UPPER(COALESCE(e.tipo_caixa,e.tipo,''))='CLIENTE' AND (e.id=r.lancamento_id OR e.lancamento_id=r.lancamento_id))>1
            THEN 'SEM_VINCULO:AMBIGUO:' || r.id
          ELSE 'SEM_VINCULO:' || r.id END AS origem_chave,
        r.data_emissao AS competencia,
        r.categoria_nome, r.descricao_despesa, r.tipo_rateio, r.valor_rateado_centavos,
        r.valor_pago_real_centavos, r.pago_por, r.pago_diretamente, r.data_pagamento, r.status
 FROM rateio_despesas r
 UNION ALL
 SELECT 'HOLD:' || r.id, r.aeronave_id, ca.id, 'HOLD:' || hs.holding_id,
        CASE
          WHEN EXISTS (SELECT 1 FROM movimentos_holding m WHERE m.id=r.movimento_id
            AND m.aeronave_id=r.aeronave_id AND UPPER(COALESCE(m.tipo_caixa,''))='HOLD')
            AND (SELECT COUNT(*) FROM envio_despesas e WHERE e.id=r.movimento_id)=1
            AND EXISTS (SELECT 1 FROM envio_despesas e WHERE e.id=r.movimento_id
              AND e.aeronave_id=r.aeronave_id
              AND UPPER(COALESCE(e.tipo_caixa,e.tipo,'')) IN ('HOLD','HOLDING')
              AND (e.movimentos_holding_id=r.movimento_id OR e.movimentacao_id=r.movimento_id)
              AND (NULLIF(e.movimentos_holding_id,'') IS NULL OR e.movimentos_holding_id=r.movimento_id)
              AND (NULLIF(e.movimentacao_id,'') IS NULL OR e.movimentacao_id=r.movimento_id))
            THEN 'MOVIMENTO:' || r.movimento_id
          WHEN EXISTS (SELECT 1 FROM movimentos_holding m WHERE m.id=r.movimento_id)
            AND EXISTS (SELECT 1 FROM envio_despesas e WHERE e.id=r.movimento_id)
            THEN 'SEM_VINCULO:AMBIGUO:' || r.id
          WHEN EXISTS (SELECT 1 FROM movimentos_holding m WHERE m.id=r.movimento_id)
            THEN 'MOVIMENTO:' || r.movimento_id
          WHEN (SELECT COUNT(*) FROM envio_despesas e WHERE e.id=r.movimento_id)=1
            THEN 'ENVIO:' || r.movimento_id
          -- Para pagamentos diretos de holding sem movimento bancário.
          WHEN UPPER(COALESCE(r.origem_tipo,''))='ENVIO_DESPESA'
            AND (SELECT COUNT(*) FROM envio_despesas e WHERE e.id=r.origem_id)=1
            THEN 'ENVIO:' || r.origem_id
          ELSE 'SEM_VINCULO:' || r.id END,
        r.data_emissao,
        r.categoria_nome, r.descricao_despesa, r.tipo_rateio, r.valor_rateado_centavos,
        r.valor_pago_real_centavos, r.pago_por, r.pago_diretamente, r.data_pagamento, r.status
 FROM rateio_hold r JOIN hold_socios hs ON hs.id=r.socio_id
 JOIN cotista_aeronave ca ON ca.socio_id=hs.id AND ca.aeronave_id=r.aeronave_id;
