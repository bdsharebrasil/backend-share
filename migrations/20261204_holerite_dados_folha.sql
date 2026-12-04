-- Guarda a leitura completa no pagamento existente, sem recriar a folha.
ALTER TABLE pagamentos_folha ADD COLUMN holerite_dados_json TEXT
  CHECK (holerite_dados_json IS NULL OR json_valid(holerite_dados_json));

DROP TRIGGER IF EXISTS trg_pagamentos_folha_rotulo_insert;
DROP TRIGGER IF EXISTS trg_pagamentos_folha_rotulo_update;
CREATE TRIGGER trg_pagamentos_folha_rotulo_insert BEFORE INSERT ON pagamentos_folha
WHEN NEW.rotulo IS NOT NULL AND NEW.rotulo NOT IN ('SALARIO','FERIAS','13_P1','13_P2','BENEFICIO','HORAS_VOO','EXTRA','RESCISAO','ADIANTAMENTO')
BEGIN SELECT RAISE(ABORT, 'rotulo invalido'); END;
CREATE TRIGGER trg_pagamentos_folha_rotulo_update BEFORE UPDATE OF rotulo ON pagamentos_folha
WHEN NEW.rotulo IS NOT NULL AND NEW.rotulo NOT IN ('SALARIO','FERIAS','13_P1','13_P2','BENEFICIO','HORAS_VOO','EXTRA','RESCISAO','ADIANTAMENTO')
BEGIN SELECT RAISE(ABORT, 'rotulo invalido'); END;
