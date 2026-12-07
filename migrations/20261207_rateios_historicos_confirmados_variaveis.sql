-- Reclassifica apenas lançamentos identificados na auditoria e confirmados pelo usuário.
-- Não altera percentuais, valores, documentos ou cotistas.
-- Fonte: D1 bd_sharebrasil, consulta somente leitura em 2026-12-07.
-- Preparada para produção; não aplicada ao D1.

-- PT-OJG: hangaragem de setembro e outubro/2026. EBL e GAS têm 50% de uso
-- cada, embora a participação societária registrada seja 25% para cada um.
UPDATE rateio_despesas
   SET tipo_rateio = 'VARIAVEL_POR_USO'
 WHERE id IN (
   '97bcdcdd-122c-4efe-91f9-5a01f5991b40',
   'db5a31c0-c8ef-4711-903d-505a02f3b576',
   '02ce96f7-6868-4a16-a4a0-9f952ae304b8',
   '2ad41c06-c239-4f90-ac00-bdfd34054763'
 )
   AND tipo_rateio = 'FIXO'
   AND percentual_sociedade = 25
   AND percentual_uso = 50
   AND aeronave_id = (SELECT id FROM aeronave WHERE matricula_registro = 'PT-OJG')
   AND upper(descricao_despesa) LIKE '%HANGARAGEM%'
   AND upper(descricao_despesa) LIKE '%PT-OJG%';

-- PR-GJM: transporte pós-manutenção em 03/12/2026, rateado conforme o uso
-- confirmado por cotista (55,33%, 36,25% e 8,42%).
UPDATE rateio_despesas
   SET tipo_rateio = 'VARIAVEL_POR_HORA'
 WHERE id IN (
   '0db8b181-4b82-4eaf-a020-2decd84f6d8e',
   '779409ba-f407-4642-9da6-3dd29901e7a0',
   'b011f857-a7a6-4059-847e-ba92e8f50fc1'
 )
   AND tipo_rateio = 'FIXO'
   AND percentual_sociedade = 33.333
   AND percentual_uso IN (55.33, 36.25, 8.42)
   AND aeronave_id = (SELECT id FROM aeronave WHERE matricula_registro = 'PR-GJM')
   AND data_emissao = '2026-12-03'
   AND upper(descricao_despesa) LIKE '%TRANSPORTE%';
