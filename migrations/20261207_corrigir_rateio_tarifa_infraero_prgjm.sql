-- Corrige os três rateios históricos da tarifa de pouso Infraero da PR-GJM
-- (demonstrativo/boleto 5503703) informados na solicitação.
-- A despesa é variável por voo; percentual_uso e valores rateados permanecem
-- como foram calculados a partir do uso. Os documentos são replicados às
-- três linhas para que cada cotista tenha os mesmos comprovantes.
-- Idempotente: pode ser executada novamente sem alterar outros registros.
-- Aplicação manual após conferência:
-- npx wrangler d1 execute bd_sharebrasil --remote --file=./migrations/20261207_corrigir_rateio_tarifa_infraero_prgjm.sql

-- Prévia (executar separadamente antes da migração):
-- SELECT id, aeronave_id, categoria_nome, descricao_despesa, tipo_rateio,
--        percentual_sociedade, percentual_uso, valor_total_centavos,
--        valor_rateado_centavos, numero_boleto, numero_demonstrativo,
--        url_boleto, url_demonstrativo
--   FROM rateio_despesas
--  WHERE id IN (
--    '947cab14-ff43-48ca-a4c1-4c83df6721aa',
--    '2ade76c2-8c37-402e-b9c1-db7aae181cc6',
--    'f49f298d-6c38-498d-83ca-c7da8b229d4c'
--  );

UPDATE rateio_despesas
   SET tipo_rateio = 'VARIAVEL_POR_VOO',
       numero_boleto = '5503703',
       numero_demonstrativo = '5503703',
       url_boleto = 'https://share-brasil.com/share/nf-boletos-clients/51ddd4ec-b0d1-4416-89da-021d376740e3/1794335646219-dbd4d701-3.1*-*BOLETO_5503703*-*TARIFA_INFRAERO_OUT*-*PR-GJM-DUILIO.pdf',
       url_demonstrativo = 'https://share-brasil.com/share/nf-boletos-clients/51ddd4ec-b0d1-4416-89da-021d376740e3/1794335627833-22cd91c8-3_-*DEMONSTRATIVO_5503703*-*TARIFA_INFRAERO_OUT*-*PR-GJM-DUILIO.jpg'
 WHERE id IN (
   '947cab14-ff43-48ca-a4c1-4c83df6721aa',
   '2ade76c2-8c37-402e-b9c1-db7aae181cc6',
   'f49f298d-6c38-498d-83ca-c7da8b229d4c'
 )
   AND aeronave_id = 'bb22894e-b665-41de-b416-0863b4c5d32f'
   AND upper(trim(COALESCE(categoria_nome, ''))) = 'TAXAS AEROPORTUARIAS E NAVEGAÇÃO AEREA'
   AND upper(trim(COALESCE(descricao_despesa, ''))) = 'TARIFA INFRAERO';

-- Conferência (executar separadamente após a migração):
-- SELECT id, tipo_rateio, percentual_sociedade, percentual_uso,
--        numero_boleto, numero_demonstrativo, url_boleto, url_demonstrativo
--   FROM rateio_despesas
--  WHERE id IN (
--    '947cab14-ff43-48ca-a4c1-4c83df6721aa',
--    '2ade76c2-8c37-402e-b9c1-db7aae181cc6',
--    'f49f298d-6c38-498d-83ca-c7da8b229d4c'
--  );
