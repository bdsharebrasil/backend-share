-- Recuperação MANUAL PT-JPK: conferir prévia e backup antes de executar.
-- Não reenvia e-mail, não cria rateios, baixas, contas ou movimentações Share.
-- Só recria pais ausentes dos sete rateios identificados, com os IDs já referenciados.
WITH candidatos AS (SELECT r.*,e.id AS envio_id,e.numero_voo AS envio_voo,e.criado_por AS envio_usuario,e.anexos_json AS envio_anexos,e.email_enviado_em AS envio_email,e.fornecedor AS envio_fornecedor
FROM rateio_despesas r JOIN envio_despesas e ON e.lancamento_id=r.lancamento_id AND e.aeronave_id=r.aeronave_id
JOIN cotista_aeronave ca ON ca.id=r.cotista_id AND ca.aeronave_id=r.aeronave_id
WHERE r.id IN ('a35c0794-2039-40b8-90cc-bbae6231b291','0cd3e52c-7a9d-473e-96db-32e8c35f7eaa','c2a31cdd-d324-40b6-9d07-e1fcca6958b9','a5d314bd-7516-4389-94b1-e5efc8bda4f8','7ac5db6e-382d-4c40-99fe-bdb604c8ade1','fcf593bf-0bbf-463a-9e10-13907e9e9338','f784ae69-52d5-4445-a7b1-fd3ed39d8f7f')
AND r.aeronave_id='23fe8674-422f-42e0-bd27-cbee106b6c71'
AND UPPER(e.tipo_caixa)='CLIENTE' AND e.escopo_financeiro='FINANCEIRO'
AND r.percentual_uso=100 AND r.valor_rateado_centavos=r.valor_total_centavos
AND CAST(ROUND(e.valor*100) AS INTEGER)=r.valor_total_centavos
AND (SELECT COUNT(*) FROM rateio_despesas r2 WHERE r2.lancamento_id=r.lancamento_id AND r2.status<>'CANCELADO')=1
AND (SELECT COUNT(*) FROM envio_despesas e2 WHERE e2.id=r.lancamento_id OR e2.lancamento_id=r.lancamento_id)=1
AND NOT EXISTS(SELECT 1 FROM lancamentos l WHERE l.id=r.lancamento_id OR l.origem_id IN(e.id,r.lancamento_id))
AND NOT EXISTS(SELECT 1 FROM lancamentos l WHERE l.aeronave_id=r.aeronave_id AND l.tipo_caixa='CLIENTE' AND l.descricao=r.descricao_despesa AND l.valor_centavos=r.valor_total_centavos AND l.data_emissao=r.data_emissao)
AND NOT EXISTS(SELECT 1 FROM contas_apagar c WHERE c.lancamentos_id=r.lancamento_id)
AND NOT EXISTS(SELECT 1 FROM contas_areceber c WHERE c.lancamentos_id=r.lancamento_id)
AND NOT EXISTS(SELECT 1 FROM reembolsos rb WHERE rb.lancamento_cliente_id=r.lancamento_id OR rb.lancamento_origem_id=r.lancamento_id)
AND json_valid(r.baixas_json)
AND ((r.status='PAGO_DIRETAMENTE' AND r.pago_diretamente=1 AND r.pago_por=r.cotista_id AND r.data_pagamento IS NOT NULL AND r.valor_pago_real_centavos=r.valor_rateado_centavos AND e.status='CONCLUIDO'
AND (SELECT SUM(CAST(json_extract(j.value,'$.valor_centavos') AS INTEGER)) FROM json_each(r.baixas_json) j WHERE json_extract(j.value,'$.status')='CONFIRMADO' AND json_extract(j.value,'$.tipo_pagador')='COTISTA' AND json_extract(j.value,'$.pagador_cotista_id')=r.cotista_id)=r.valor_rateado_centavos
AND NOT EXISTS(SELECT 1 FROM json_each(r.baixas_json) j WHERE json_extract(j.value,'$.status') NOT IN ('CONFIRMADO','CANCELADO') OR (json_extract(j.value,'$.status')='CONFIRMADO' AND (json_extract(j.value,'$.tipo_pagador')<>'COTISTA' OR json_extract(j.value,'$.pagador_cotista_id')<>r.cotista_id OR json_extract(j.value,'$.conta_receber_id') IS NOT NULL))))
OR (r.status='EM_ABERTO' AND COALESCE(r.valor_pago_real_centavos,0)=0 AND r.data_pagamento IS NULL AND json_array_length(r.baixas_json)=0 AND e.status='CONVERTIDO')))
SELECT id,lancamento_id,envio_id,descricao_despesa,valor_total_centavos,status FROM candidatos;

WITH candidatos AS (SELECT r.*,e.id AS envio_id,e.numero_voo AS envio_voo,e.criado_por AS envio_usuario,e.anexos_json AS envio_anexos,e.email_enviado_em AS envio_email,e.fornecedor AS envio_fornecedor
FROM rateio_despesas r JOIN envio_despesas e ON e.lancamento_id=r.lancamento_id AND e.aeronave_id=r.aeronave_id
JOIN cotista_aeronave ca ON ca.id=r.cotista_id AND ca.aeronave_id=r.aeronave_id
WHERE r.id IN ('a35c0794-2039-40b8-90cc-bbae6231b291','0cd3e52c-7a9d-473e-96db-32e8c35f7eaa','c2a31cdd-d324-40b6-9d07-e1fcca6958b9','a5d314bd-7516-4389-94b1-e5efc8bda4f8','7ac5db6e-382d-4c40-99fe-bdb604c8ade1','fcf593bf-0bbf-463a-9e10-13907e9e9338','f784ae69-52d5-4445-a7b1-fd3ed39d8f7f')
AND r.aeronave_id='23fe8674-422f-42e0-bd27-cbee106b6c71'
AND UPPER(e.tipo_caixa)='CLIENTE' AND e.escopo_financeiro='FINANCEIRO'
AND r.percentual_uso=100 AND r.valor_rateado_centavos=r.valor_total_centavos
AND CAST(ROUND(e.valor*100) AS INTEGER)=r.valor_total_centavos
AND (SELECT COUNT(*) FROM rateio_despesas r2 WHERE r2.lancamento_id=r.lancamento_id AND r2.status<>'CANCELADO')=1
AND (SELECT COUNT(*) FROM envio_despesas e2 WHERE e2.id=r.lancamento_id OR e2.lancamento_id=r.lancamento_id)=1
AND NOT EXISTS(SELECT 1 FROM lancamentos l WHERE l.id=r.lancamento_id OR l.origem_id IN(e.id,r.lancamento_id))
AND NOT EXISTS(SELECT 1 FROM lancamentos l WHERE l.aeronave_id=r.aeronave_id AND l.tipo_caixa='CLIENTE' AND l.descricao=r.descricao_despesa AND l.valor_centavos=r.valor_total_centavos AND l.data_emissao=r.data_emissao)
AND NOT EXISTS(SELECT 1 FROM contas_apagar c WHERE c.lancamentos_id=r.lancamento_id)
AND NOT EXISTS(SELECT 1 FROM contas_areceber c WHERE c.lancamentos_id=r.lancamento_id)
AND NOT EXISTS(SELECT 1 FROM reembolsos rb WHERE rb.lancamento_cliente_id=r.lancamento_id OR rb.lancamento_origem_id=r.lancamento_id)
AND json_valid(r.baixas_json)
AND ((r.status='PAGO_DIRETAMENTE' AND r.pago_diretamente=1 AND r.pago_por=r.cotista_id AND r.data_pagamento IS NOT NULL AND r.valor_pago_real_centavos=r.valor_rateado_centavos AND e.status='CONCLUIDO'
AND (SELECT SUM(CAST(json_extract(j.value,'$.valor_centavos') AS INTEGER)) FROM json_each(r.baixas_json) j WHERE json_extract(j.value,'$.status')='CONFIRMADO' AND json_extract(j.value,'$.tipo_pagador')='COTISTA' AND json_extract(j.value,'$.pagador_cotista_id')=r.cotista_id)=r.valor_rateado_centavos
AND NOT EXISTS(SELECT 1 FROM json_each(r.baixas_json) j WHERE json_extract(j.value,'$.status') NOT IN ('CONFIRMADO','CANCELADO') OR (json_extract(j.value,'$.status')='CONFIRMADO' AND (json_extract(j.value,'$.tipo_pagador')<>'COTISTA' OR json_extract(j.value,'$.pagador_cotista_id')<>r.cotista_id OR json_extract(j.value,'$.conta_receber_id') IS NOT NULL))))
OR (r.status='EM_ABERTO' AND COALESCE(r.valor_pago_real_centavos,0)=0 AND r.data_pagamento IS NULL AND json_array_length(r.baixas_json)=0 AND e.status='CONVERTIDO')))
INSERT INTO lancamentos(id,aeronave_id,cotista_aeronave_id,cliente_id,periodicidade,data_emissao,data_vencimento,data_pagamento,descricao,fornecedores_favoritos_id,fornecedor_nome,categoria_cliente_id,categoria_nome,grupo_categoria,tipo_rateio,fluxo,tipo_caixa,valor_centavos,status,numero_nf,numero_recibo,numero_doc,numero_demonstrativo,url_nf,url_recibo,url_doc,url_boleto,url_demonstrativo,pago_por,pago_por_cotista_id,pago_diretamente,reembolsavel,reembolso_quitado,comprovante_url,observacoes,anexos_json,criado_por,origem_tipo,origem_id,idempotency_key,escopo_financeiro,email_enviado_em,numero_voo)
SELECT r.lancamento_id,r.aeronave_id,r.cotista_id,ca.cliente_id,r.periodicidade,r.data_emissao,r.data_vencimento,r.data_pagamento,r.descricao_despesa,r.fornecedor_id,COALESCE(ff.nome_completo,r.envio_fornecedor),
(SELECT id FROM categoria_movimentacao_cliente WHERE id=r.categoria_id),r.categoria_nome,r.tipo_rateio,r.tipo_rateio,'SAIDA','CLIENTE',r.valor_total_centavos,
CASE WHEN r.status='PAGO_DIRETAMENTE' THEN 'PAGO' ELSE 'EM_ABERTO' END,r.numero_nf,r.numero_recibo,COALESCE(r.numero_doc,r.documento_numero),r.numero_demonstrativo,r.url_nf,r.url_recibo,COALESCE(r.url_doc,r.documento_url),r.url_boleto,r.url_demonstrativo,
r.pago_por,r.pago_por,r.pago_diretamente,0,0,r.comprovante_url,r.observacoes,CASE WHEN json_valid(r.envio_anexos) THEN r.envio_anexos ELSE '[]' END,r.envio_usuario,'ENVIO_DESPESA',r.envio_id,'RECUPERACAO-PTJPK:'||r.lancamento_id,'FINANCEIRO',COALESCE(r.email_enviado_em,r.envio_email),r.envio_voo
FROM candidatos r JOIN cotista_aeronave ca ON ca.id=r.cotista_id LEFT JOIN fornecedores_favoritos ff ON ff.id=r.fornecedor_id;

INSERT OR IGNORE INTO auditoria_financeira(id,entidade,entidade_id,operacao,valor_novo_centavos,motivo,idempotency_key)
SELECT 'RECUPERACAO-PTJPK:'||id,'lancamentos',id,'RECUPERACAO_PAI_HISTORICO',valor_centavos,'Reconstrução de lançamento ausente a partir de envio e rateio já existentes; sem nova baixa.',idempotency_key
FROM lancamentos WHERE idempotency_key='RECUPERACAO-PTJPK:'||id AND aeronave_id='23fe8674-422f-42e0-bd27-cbee106b6c71';

SELECT COUNT(*) AS pais_recuperados, SUM(valor_centavos) AS total_centavos FROM lancamentos WHERE idempotency_key='RECUPERACAO-PTJPK:'||id AND aeronave_id='23fe8674-422f-42e0-bd27-cbee106b6c71';
