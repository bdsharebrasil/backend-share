-- EXECUÇÃO MANUAL APÓS CONFERÊNCIA DA NF 3795 E BACKUP D1.
-- Não pertence ao deploy automático. PR-MDL outubro/2026.
-- Corrige dois rateios e suas aplicações do mesmo pagamento. Preserva IDs, pagador e datas.
-- Não altera caixas, contas a receber, nem a despesa de origem.
-- Antes de executar, confirme 2 linhas elegíveis. Após executar, total deve ser 194023.
WITH elegiveis AS MATERIALIZED (
 SELECT *, CASE WHEN percentual_uso=63.38 THEN 122972 ELSE 71051 END AS novo_valor
 FROM rateio_despesas WHERE lancamento_id = '5f955589-4120-4aac-9971-5098376e7fe5'
  AND aeronave_id = 'b338b467-4beb-428c-8de6-2565dcb30280'
  AND ((id='d35202bf-c593-48a8-8255-4acf81670cd6' AND percentual_uso=63.38 AND cotista_id='70e62a12-d66f-495b-905e-fa2011ff1371')
    OR (id='6ff91907-368e-454e-82ba-910a9411f3ac' AND percentual_uso=36.62 AND cotista_id='a303f5f3-8139-4b6f-ba17-41c2438cb901'))
  AND valor_total_centavos=194023 AND valor_rateado_centavos=194023 AND valor_pago_real_centavos=194023
  AND status='PAGO_DIRETAMENTE' AND pago_por='70e62a12-d66f-495b-905e-fa2011ff1371'
  AND data_pagamento='2026-10-15' AND json_array_length(baixas_json)=1
  AND json_extract(baixas_json,'$[0].valor_centavos')=194023
  AND json_extract(baixas_json,'$[0].status')='CONFIRMADO'
  AND json_extract(baixas_json,'$[0].tipo_pagador')='COTISTA'
  AND json_extract(baixas_json,'$[0].pagador_cotista_id')=pago_por
  AND json_extract(baixas_json,'$[0].rateio_id')=id
  AND json_extract(baixas_json,'$[0].data_pagamento')=data_pagamento
)
INSERT OR IGNORE INTO auditoria_financeira (id,entidade,entidade_id,operacao,valor_anterior_centavos,valor_novo_centavos,motivo,idempotency_key)
SELECT 'PRMDL-202610-NF3795:'||id,'rateio_despesas',id,'CONCILIACAO_HISTORICA',valor_rateado_centavos,novo_valor,
 json_object('referencia','NF 3795 / CC OUT outubro 2026','baixas_anteriores',json(baixas_json),'valor_pago_anterior',valor_pago_real_centavos),
 'PRMDL-202610-NF3795:'||id
FROM elegiveis WHERE (SELECT COUNT(*) FROM elegiveis)=2
 AND (SELECT COUNT(*) FROM rateio_despesas WHERE lancamento_id='5f955589-4120-4aac-9971-5098376e7fe5' AND status<>'CANCELADO')=2
 AND EXISTS (SELECT 1 FROM lancamentos WHERE id='5f955589-4120-4aac-9971-5098376e7fe5' AND valor_centavos=194023);

WITH elegiveis AS MATERIALIZED (
 SELECT id, CASE WHEN percentual_uso=63.38 THEN 122972 ELSE 71051 END AS novo_valor
 FROM rateio_despesas WHERE lancamento_id = '5f955589-4120-4aac-9971-5098376e7fe5'
  AND aeronave_id = 'b338b467-4beb-428c-8de6-2565dcb30280'
  AND ((id='d35202bf-c593-48a8-8255-4acf81670cd6' AND percentual_uso=63.38 AND cotista_id='70e62a12-d66f-495b-905e-fa2011ff1371')
    OR (id='6ff91907-368e-454e-82ba-910a9411f3ac' AND percentual_uso=36.62 AND cotista_id='a303f5f3-8139-4b6f-ba17-41c2438cb901'))
  AND valor_total_centavos=194023 AND valor_rateado_centavos=194023 AND valor_pago_real_centavos=194023
  AND status='PAGO_DIRETAMENTE' AND pago_por='70e62a12-d66f-495b-905e-fa2011ff1371'
  AND data_pagamento='2026-10-15' AND json_array_length(baixas_json)=1
  AND json_extract(baixas_json,'$[0].valor_centavos')=194023
  AND json_extract(baixas_json,'$[0].status')='CONFIRMADO'
  AND json_extract(baixas_json,'$[0].tipo_pagador')='COTISTA'
  AND json_extract(baixas_json,'$[0].pagador_cotista_id')=pago_por
  AND json_extract(baixas_json,'$[0].rateio_id')=id
  AND json_extract(baixas_json,'$[0].data_pagamento')=data_pagamento
), elegiveis_auditados AS MATERIALIZED (
 SELECT e.* FROM elegiveis e JOIN auditoria_financeira a ON a.id='PRMDL-202610-NF3795:'||e.id AND a.valor_novo_centavos=e.novo_valor
 WHERE (SELECT COUNT(*) FROM elegiveis)=2
 AND (SELECT COUNT(*) FROM rateio_despesas WHERE lancamento_id='5f955589-4120-4aac-9971-5098376e7fe5' AND status<>'CANCELADO')=2
 AND EXISTS (SELECT 1 FROM lancamentos WHERE id='5f955589-4120-4aac-9971-5098376e7fe5' AND valor_centavos=194023)
)
UPDATE rateio_despesas
SET valor_rateado_centavos=(SELECT novo_valor FROM elegiveis_auditados WHERE id=rateio_despesas.id),
 valor_pago_real_centavos=(SELECT novo_valor FROM elegiveis_auditados WHERE id=rateio_despesas.id),
 baixas_json=json_set(baixas_json,'$[0].valor_centavos',(SELECT novo_valor FROM elegiveis_auditados WHERE id=rateio_despesas.id)),
 atualizado_em=CURRENT_TIMESTAMP
WHERE id IN (SELECT id FROM elegiveis_auditados) AND (SELECT COUNT(*) FROM elegiveis_auditados)=2;

SELECT lancamento_id, SUM(valor_rateado_centavos) AS total_rateado, SUM(valor_pago_real_centavos) AS total_pago,
 SUM(CAST(json_extract(baixas_json,'$[0].valor_centavos') AS INTEGER)) AS total_historico
FROM rateio_despesas WHERE lancamento_id='5f955589-4120-4aac-9971-5098376e7fe5' AND status<>'CANCELADO'
GROUP BY lancamento_id;
