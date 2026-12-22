-- Vincula recebíveis abertos de relatórios à entrada pareada no Caixa Share.
-- Não altera valores, status, baixa ou lançamentos de custo bruto.
-- Só atua quando valor líquido, conta e entrada Share conferem, há um único
-- recebível ativo por devedor e não há metadados de recebimento.

WITH esperado AS (
  SELECT r.id AS relatorio_id,
    SUM(CASE
      WHEN LOWER(REPLACE(REPLACE(TRIM(COALESCE(
        json_extract(e.value, '$.pago_por'), json_extract(e.value, '$.paid_by'), ''
      )), ' ', '_'), '-', '_')) IN ('cliente', 'client') THEN 0
      ELSE CAST(ROUND(CAST(COALESCE(
        json_extract(e.value, '$.valor'), json_extract(e.value, '$.amount'), 0
      ) AS REAL) * 100) AS INTEGER)
    END) AS valor_centavos
  FROM relatorio_despesa_viagem r
  JOIN json_each(CASE WHEN json_valid(r.despesas) THEN r.despesas ELSE '[]' END) e
  WHERE r.reembolso_caixa_share = 1
  GROUP BY r.id
), candidatos AS (
  SELECT cr.id AS conta_id, cr.valor_centavos, entrada.id AS entrada_id
  FROM contas_areceber cr
  JOIN esperado ON esperado.relatorio_id = cr.origem_id
  JOIN lancamentos entrada
    ON entrada.idempotency_key = 'RELATORIO_DESPESA_VIAGEM:' || cr.origem_id || ':REEMBOLSO_CLIENTE:LANCAMENTO_SHARE'
    AND entrada.origem_tipo = 'RELATORIO_DESPESA_VIAGEM'
    AND entrada.origem_id = cr.origem_id
    AND UPPER(COALESCE(entrada.tipo_caixa, '')) = 'SHARE'
    AND UPPER(COALESCE(entrada.fluxo, '')) IN ('ENTRADA', 'RECEITA')
    AND UPPER(COALESCE(entrada.status, '')) <> 'CANCELADO'
    AND entrada.valor_centavos = cr.valor_centavos
  WHERE cr.origem_tipo = 'RELATORIO_DESPESA_VIAGEM'
    AND cr.lancamentos_id IS NULL
    AND cr.movimentos_id IS NULL
    AND UPPER(COALESCE(cr.status, '')) IN ('EM_ABERTO', 'EM_ATRASO')
    AND cr.data_recebimento IS NULL
    AND cr.data_pagamento IS NULL
    AND cr.comprovante_recebimento_url IS NULL
    AND cr.valor_centavos = esperado.valor_centavos
    AND cr.valor_centavos > 0
    AND (SELECT COUNT(*) FROM contas_areceber outra
      WHERE outra.origem_tipo = cr.origem_tipo AND outra.origem_id = cr.origem_id
        AND outra.cotista_id = cr.cotista_id
        AND UPPER(COALESCE(outra.status, '')) <> 'CANCELADO') = 1
    AND (SELECT COUNT(*) FROM lancamentos outra
      WHERE outra.idempotency_key = entrada.idempotency_key
        AND UPPER(COALESCE(outra.status, '')) <> 'CANCELADO') = 1
)
INSERT OR IGNORE INTO auditoria_financeira
  (id, entidade, entidade_id, operacao, valor_anterior_centavos, valor_novo_centavos, motivo, idempotency_key)
SELECT 'vinculo-recebivel-relatorio-share:' || conta_id,
  'contas_areceber', conta_id, 'VINCULO_ENTRADA_SHARE_RELATORIO', valor_centavos, valor_centavos,
  'Vínculo da conta à entrada Share pareada ' || entrada_id || '; valor mantido.',
  'vinculo-recebivel-relatorio-share:' || conta_id
FROM candidatos;

WITH esperado AS (
  SELECT r.id AS relatorio_id,
    SUM(CASE
      WHEN LOWER(REPLACE(REPLACE(TRIM(COALESCE(
        json_extract(e.value, '$.pago_por'), json_extract(e.value, '$.paid_by'), ''
      )), ' ', '_'), '-', '_')) IN ('cliente', 'client') THEN 0
      ELSE CAST(ROUND(CAST(COALESCE(
        json_extract(e.value, '$.valor'), json_extract(e.value, '$.amount'), 0
      ) AS REAL) * 100) AS INTEGER)
    END) AS valor_centavos
  FROM relatorio_despesa_viagem r
  JOIN json_each(CASE WHEN json_valid(r.despesas) THEN r.despesas ELSE '[]' END) e
  WHERE r.reembolso_caixa_share = 1
  GROUP BY r.id
), candidatos AS (
  SELECT cr.id AS conta_id, entrada.id AS entrada_id
  FROM contas_areceber cr
  JOIN esperado ON esperado.relatorio_id = cr.origem_id
  JOIN lancamentos entrada
    ON entrada.idempotency_key = 'RELATORIO_DESPESA_VIAGEM:' || cr.origem_id || ':REEMBOLSO_CLIENTE:LANCAMENTO_SHARE'
    AND entrada.origem_tipo = 'RELATORIO_DESPESA_VIAGEM'
    AND entrada.origem_id = cr.origem_id
    AND UPPER(COALESCE(entrada.tipo_caixa, '')) = 'SHARE'
    AND UPPER(COALESCE(entrada.fluxo, '')) IN ('ENTRADA', 'RECEITA')
    AND UPPER(COALESCE(entrada.status, '')) <> 'CANCELADO'
    AND entrada.valor_centavos = cr.valor_centavos
  WHERE cr.origem_tipo = 'RELATORIO_DESPESA_VIAGEM'
    AND cr.lancamentos_id IS NULL
    AND cr.movimentos_id IS NULL
    AND UPPER(COALESCE(cr.status, '')) IN ('EM_ABERTO', 'EM_ATRASO')
    AND cr.data_recebimento IS NULL
    AND cr.data_pagamento IS NULL
    AND cr.comprovante_recebimento_url IS NULL
    AND cr.valor_centavos = esperado.valor_centavos
    AND cr.valor_centavos > 0
    AND (SELECT COUNT(*) FROM contas_areceber outra
      WHERE outra.origem_tipo = cr.origem_tipo AND outra.origem_id = cr.origem_id
        AND outra.cotista_id = cr.cotista_id
        AND UPPER(COALESCE(outra.status, '')) <> 'CANCELADO') = 1
    AND (SELECT COUNT(*) FROM lancamentos outra
      WHERE outra.idempotency_key = entrada.idempotency_key
        AND UPPER(COALESCE(outra.status, '')) <> 'CANCELADO') = 1
)
UPDATE contas_areceber
SET lancamentos_id = (SELECT entrada_id FROM candidatos WHERE conta_id = contas_areceber.id),
    atualizado_em = CURRENT_TIMESTAMP
WHERE id IN (SELECT conta_id FROM candidatos)
  AND lancamentos_id IS NULL;
