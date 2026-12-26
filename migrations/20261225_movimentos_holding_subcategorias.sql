-- Preserva a subcategoria da categoria CLIENTE no lançamento da Holding.
-- As tabelas rateio_despesas e rateio_hold já possuem essas colunas.
ALTER TABLE movimentos_holding ADD COLUMN subcategoria_1 TEXT;
ALTER TABLE movimentos_holding ADD COLUMN subcategoria_2 TEXT;
ALTER TABLE movimentos_holding ADD COLUMN subcategoria_3 TEXT;
ALTER TABLE movimentos_holding ADD COLUMN subcategoria_4 TEXT;
