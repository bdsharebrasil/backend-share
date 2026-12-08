-- Apenas vínculos comprovados; entradas Share já existem. Nenhum lançamento é criado.
INSERT OR IGNORE INTO auditoria_financeira(id,entidade,entidade_id,operacao,valor_anterior_centavos,valor_novo_centavos,motivo,idempotency_key)
SELECT 'reparar-recebivel-viagem:'||cr.id,'contas_areceber',cr.id,'REPARO_VINCULO_ENTRADA',cr.valor_centavos,cr.valor_centavos,'Vinculo alterado da saida Cliente '||cl.id||' para entrada Share existente '||e.id,'reparar-recebivel-viagem:'||cr.id FROM contas_areceber cr JOIN lancamentos cl ON cl.id=cr.lancamentos_id JOIN lancamentos e ON e.origem_id=cr.origem_id AND e.origem_tipo='RELATORIO_DESPESA_VIAGEM' AND e.tipo_caixa='SHARE' AND e.fluxo='ENTRADA'
 WHERE cr.id IN ('da1e7567-8d44-4516-baba-0fa45aca3f0d',
  '111538af-c24d-46a2-92e0-4e3597b35955',
  'c1bf343f-6ef6-4d1a-a24c-9dbb2188b877',
  'c2b9bfd3-65d0-4d04-b104-5e670f2f2e32',
  'a664d312-158b-445c-84a4-2d04a9118b6a',
  '0caeb6cf-a353-40e8-a938-34d1ddb70d81',
  '6333e077-a66f-4fb9-ac7c-98d96bb42f2f')
 AND cr.origem_tipo='RELATORIO_DESPESA_VIAGEM' AND cr.origem_id IS NOT NULL AND cr.movimentos_id IS NULL AND cr.nf_saida_id IS NULL AND cr.recibos_saida_id IS NULL
 AND cl.tipo_caixa='CLIENTE' AND cl.fluxo='SAIDA' AND cl.origem_tipo=cr.origem_tipo AND cl.origem_id=cr.origem_id AND cl.status<>'CANCELADO'
 AND e.valor_centavos=cr.valor_centavos AND cl.valor_centavos=cr.valor_centavos
 AND e.aeronave_id=cr.aeronave_id AND cl.aeronave_id=cr.aeronave_id AND e.cotista_aeronave_id=cr.cotista_id
 AND e.status=cr.status AND cr.status IN ('EM_ABERTO','EM_ATRASO','RECEBIDO')
 AND (SELECT COUNT(*) FROM contas_areceber cc WHERE cc.origem_id=cr.origem_id AND cc.origem_tipo=cr.origem_tipo AND cc.status<>'CANCELADO')=1
 AND (SELECT COUNT(*) FROM lancamentos ee WHERE ee.origem_id=cr.origem_id AND ee.origem_tipo=cr.origem_tipo AND ee.tipo_caixa='SHARE' AND ee.fluxo IN ('ENTRADA','RECEITA','REEMBOLSO') AND ee.status<>'CANCELADO')=1
 AND NOT EXISTS(SELECT 1 FROM contas_areceber cc WHERE cc.lancamentos_id=e.id AND cc.id<>cr.id)
 AND (cr.status<>'RECEBIDO' OR (e.data_pagamento=cr.data_recebimento AND e.conta_bancaria_id=cr.banco_recebimento));

WITH candidatos AS (SELECT cr.id conta_id,e.id entrada_id FROM contas_areceber cr JOIN lancamentos cl ON cl.id=cr.lancamentos_id JOIN lancamentos e ON e.origem_id=cr.origem_id AND e.origem_tipo='RELATORIO_DESPESA_VIAGEM' AND e.tipo_caixa='SHARE' AND e.fluxo='ENTRADA'
 WHERE cr.id IN ('da1e7567-8d44-4516-baba-0fa45aca3f0d',
  '111538af-c24d-46a2-92e0-4e3597b35955',
  'c1bf343f-6ef6-4d1a-a24c-9dbb2188b877',
  'c2b9bfd3-65d0-4d04-b104-5e670f2f2e32',
  'a664d312-158b-445c-84a4-2d04a9118b6a',
  '0caeb6cf-a353-40e8-a938-34d1ddb70d81',
  '6333e077-a66f-4fb9-ac7c-98d96bb42f2f')
 AND cr.origem_tipo='RELATORIO_DESPESA_VIAGEM' AND cr.origem_id IS NOT NULL AND cr.movimentos_id IS NULL AND cr.nf_saida_id IS NULL AND cr.recibos_saida_id IS NULL
 AND cl.tipo_caixa='CLIENTE' AND cl.fluxo='SAIDA' AND cl.origem_tipo=cr.origem_tipo AND cl.origem_id=cr.origem_id AND cl.status<>'CANCELADO'
 AND e.valor_centavos=cr.valor_centavos AND cl.valor_centavos=cr.valor_centavos
 AND e.aeronave_id=cr.aeronave_id AND cl.aeronave_id=cr.aeronave_id AND e.cotista_aeronave_id=cr.cotista_id
 AND e.status=cr.status AND cr.status IN ('EM_ABERTO','EM_ATRASO','RECEBIDO')
 AND (SELECT COUNT(*) FROM contas_areceber cc WHERE cc.origem_id=cr.origem_id AND cc.origem_tipo=cr.origem_tipo AND cc.status<>'CANCELADO')=1
 AND (SELECT COUNT(*) FROM lancamentos ee WHERE ee.origem_id=cr.origem_id AND ee.origem_tipo=cr.origem_tipo AND ee.tipo_caixa='SHARE' AND ee.fluxo IN ('ENTRADA','RECEITA','REEMBOLSO') AND ee.status<>'CANCELADO')=1
 AND NOT EXISTS(SELECT 1 FROM contas_areceber cc WHERE cc.lancamentos_id=e.id AND cc.id<>cr.id)
 AND (cr.status<>'RECEBIDO' OR (e.data_pagamento=cr.data_recebimento AND e.conta_bancaria_id=cr.banco_recebimento)))
UPDATE contas_areceber SET lancamentos_id=(SELECT entrada_id FROM candidatos WHERE conta_id=contas_areceber.id),atualizado_em=CURRENT_TIMESTAMP
WHERE id IN (SELECT conta_id FROM candidatos);
