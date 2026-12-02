-- Migração de URLs de imagens de aeronave.
-- NÃO EXECUTAR sem conferir primeiro o resultado do SELECT.

SELECT id, url_imagem
FROM aeronave;

-- Após conferir o SELECT, executar o UPDATE abaixo.
-- Não altera URLs que não contenham um dos dois formatos legados.
UPDATE aeronave
SET url_imagem = replace(
  replace(url_imagem, 'key=aeronaves/images/', 'key=avatar-aeronaves/'),
  'key=aeronaves%2Fimages%2F',
  'key=avatar-aeronaves/'
)
WHERE url_imagem LIKE '%key=aeronaves/images/%'
   OR url_imagem LIKE '%key=aeronaves%2Fimages%2F%';
