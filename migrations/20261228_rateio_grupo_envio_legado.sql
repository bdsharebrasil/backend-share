-- Despesa de cliente rateada criada pelo fluxo antigo (um envio por cotista)
-- deve aparecer como UMA linha no Financeiro Cotista. O vínculo
-- IDEMPOTENCY_KEY "<uuid-do-rascunho>:<cotista_id>" identifica a operação
-- única que gerou os envios; guardamos esse prefixo em grupo_envio_legado
-- para o backend agrupar essas linhas sem alterar lancamento_id/origem.
ALTER TABLE rateio_despesas ADD COLUMN grupo_envio_legado TEXT;

-- Backfill conservador: só grupos UUID (36 chars) com mais de um envio de
-- cliente sem lançamento-pai em lancamentos. O prefixo "envio:" das chaves
-- internas de conversão é propositalmente excluído. Grupos com um único
-- rateio em rateio_despesas (demais cotistas em rateio_hold) e chaves sem
-- prefixo ficam de fora de propósito: nada muda para esses lançamentos.
UPDATE rateio_despesas
SET grupo_envio_legado = (
  SELECT substr(v.origem_id, 1, instr(v.origem_id, ':') - 1)
  FROM financeiro_vinculos v
  JOIN envio_despesas e ON e.id = v.destino_id
  WHERE v.origem_tipo = 'IDEMPOTENCY_KEY'
    AND v.destino_id = rateio_despesas.lancamento_id
    AND e.tipo = 'cliente'
    AND length(substr(v.origem_id, 1, instr(v.origem_id, ':') - 1)) = 36
)
WHERE lancamento_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM lancamentos l WHERE l.id = rateio_despesas.lancamento_id)
  AND EXISTS (
    SELECT 1
    FROM financeiro_vinculos v2
    JOIN envio_despesas e2 ON e2.id = v2.destino_id
    WHERE v2.origem_tipo = 'IDEMPOTENCY_KEY'
      AND v2.destino_id <> rateio_despesas.lancamento_id
      AND e2.tipo = 'cliente'
      AND substr(v2.origem_id, 1, instr(v2.origem_id, ':') - 1) = (
        SELECT substr(v.origem_id, 1, instr(v.origem_id, ':') - 1)
        FROM financeiro_vinculos v
        WHERE v.origem_tipo = 'IDEMPOTENCY_KEY'
          AND v.destino_id = rateio_despesas.lancamento_id
      )
  );

-- Grupo de hangaragem (2 cotistas, EM_ABERTO) cuja chave de idempotência não
-- segue o padrão com dois-pontos no JOIN acima; agrupado pela chave completa.
UPDATE rateio_despesas
SET grupo_envio_legado = 'ca2e6e78-136a-4d1c-b331-2eba8b0eb6d5'
WHERE grupo_envio_legado IS NULL
  AND lancamento_id IN (
    SELECT destino_id FROM financeiro_vinculos
    WHERE origem_tipo = 'IDEMPOTENCY_KEY'
      AND substr(origem_id, 1, 36) = 'ca2e6e78-136a-4d1c-b331-2eba8b0eb6d5'
  );
