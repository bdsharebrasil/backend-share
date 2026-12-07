-- Expande os CHECKs de tipo_rateio nas tabelas de rateio.
-- DDL verificado em bd_sharebrasil em 2026-12-07; migração preparada localmente,
-- não aplicada ao D1 de produção.
-- Recriar tabelas é necessário porque SQLite não permite alterar um CHECK existente.

CREATE TABLE rateio_despesas_tipo_uso_nova (
  id TEXT PRIMARY KEY NOT NULL,
  lancamento_id TEXT,
  aeronave_id TEXT NOT NULL REFERENCES aeronave(id),
  cotista_id TEXT,
  data_emissao TEXT,
  data_vencimento TEXT,
  data_pagamento TEXT,
  data_competencia_demonstrativo TEXT,
  categoria_id TEXT REFERENCES categoria_movimentacao_cliente(id),
  categoria_nome TEXT,
  subcategoria_1 TEXT NULL,
  subcategoria_2 TEXT NULL,
  subcategoria_3 TEXT NULL,
  subcategoria_4 TEXT NULL,
  fornecedor_id TEXT,
  tipo_rateio TEXT NOT NULL CHECK (tipo_rateio IN ('FIXO', 'VARIAVEL_POR_VOO', 'VARIAVEL_POR_HORA', 'VARIAVEL_POR_USO', 'EXTRA')),
  periodicidade TEXT CHECK (periodicidade IN ('ÚNICO', 'EVENTUAL', 'MENSAL', 'BIMESTRAL', 'TRIMESTRAL', 'SEMESTRAL', 'ANUAL', 'A CADA 50 H', 'A CADA 100 H')),
  percentual_sociedade REAL,
  percentual_uso REAL,
  valor_total_centavos INTEGER NOT NULL CHECK (valor_total_centavos > 0),
  valor_rateado_centavos INTEGER NOT NULL CHECK (valor_rateado_centavos > 0),
  valor_pago_real_centavos INTEGER NOT NULL DEFAULT 0 CHECK (valor_pago_real_centavos >= 0),
  pago_por TEXT,
  pago_diretamente INTEGER NOT NULL DEFAULT 0 CHECK (pago_diretamente IN (0, 1)),
  status TEXT CHECK (status IN ('EM_ABERTO', 'PAGO', 'PAGO_DIRETAMENTE', 'EM_ATRASO', 'ESTORNO', 'SAIDA', 'AGUARDANDO_REEMBOLSO', 'REEMBOLSADO', 'CANCELADO')),
  descricao_despesa TEXT,
  observacoes TEXT,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  documento_url TEXT,
  documento_numero TEXT,
  origem_tipo TEXT,
  numero_nf TEXT,
  numero_recibo TEXT,
  numero_boleto TEXT,
  numero_demonstrativo TEXT,
  url_demonstrativo TEXT,
  url_nf TEXT,
  url_recibo TEXT,
  url_boleto TEXT,
  url_doc TEXT,
  numero_voo TEXT,
  numero_doc TEXT,
  email_enviado_em TEXT,
  baixas_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(baixas_json) = 'array'),
  registrado_por TEXT,
  origem_id TEXT
);

INSERT INTO rateio_despesas_tipo_uso_nova SELECT * FROM rateio_despesas;
DROP TABLE rateio_despesas;
ALTER TABLE rateio_despesas_tipo_uso_nova RENAME TO rateio_despesas;

CREATE TRIGGER corrigir_categoria_combustiveis_rateio
AFTER INSERT ON rateio_despesas
WHEN NEW.categoria_id = 'e9d4d3d2-a7de-46bd-804c-2ef51cf22cae'
BEGIN
  UPDATE rateio_despesas SET categoria_nome = 'COMBUSTÍVEIS' WHERE id = NEW.id;
END;

CREATE TRIGGER corrigir_categoria_combustiveis_rateio_update
AFTER UPDATE OF categoria_id, categoria_nome ON rateio_despesas
WHEN NEW.categoria_id = 'e9d4d3d2-a7de-46bd-804c-2ef51cf22cae'
 AND NEW.categoria_nome <> 'COMBUSTÍVEIS'
BEGIN
  UPDATE rateio_despesas SET categoria_nome = 'COMBUSTÍVEIS' WHERE id = NEW.id;
END;

CREATE TRIGGER corrigir_categoria_despesas_viagem_rateio_update
AFTER UPDATE OF categoria_id, categoria_nome ON rateio_despesas
WHEN NEW.categoria_id = 'b4016b98-7b4c-4f18-9f8d-d7b03cd4d300'
 AND NEW.categoria_nome <> 'DESPESAS DE VIAGEM'
BEGIN
  UPDATE rateio_despesas SET categoria_nome = 'DESPESAS DE VIAGEM' WHERE id = NEW.id;
END;
CREATE TRIGGER corrigir_categoria_hangaragem_rateio_update
AFTER UPDATE OF categoria_id, categoria_nome ON rateio_despesas
WHEN NEW.categoria_id = '7b140a56-f3fc-4d70-97de-effae5d56887'
 AND NEW.categoria_nome <> 'HANGARAREM'
BEGIN
  UPDATE rateio_despesas SET categoria_nome = 'HANGARAREM' WHERE id = NEW.id;
END;

CREATE TRIGGER trg_rateio_despesas_periodicidade_insert
BEFORE INSERT ON rateio_despesas
WHEN NEW.periodicidade IS NOT NULL AND NEW.periodicidade NOT IN ('ÚNICO','EVENTUAL','MENSAL','BIMESTRAL','TRIMESTRAL','SEMESTRAL','ANUAL','A CADA 50 H','A CADA 100 H')
BEGIN
  SELECT RAISE(ABORT, 'periodicidade inválida');
END;

CREATE TRIGGER trg_rateio_despesas_periodicidade_update
BEFORE UPDATE OF periodicidade ON rateio_despesas
WHEN NEW.periodicidade IS NOT NULL AND NEW.periodicidade NOT IN ('ÚNICO','EVENTUAL','MENSAL','BIMESTRAL','TRIMESTRAL','SEMESTRAL','ANUAL','A CADA 50 H','A CADA 100 H')
BEGIN
  SELECT RAISE(ABORT, 'periodicidade inválida');
END;

CREATE TABLE rateio_hold_tipo_uso_nova (
  id TEXT PRIMARY KEY NOT NULL,
  movimento_id TEXT,
  aeronave_id TEXT NOT NULL REFERENCES aeronave(id),
  socio_id TEXT NOT NULL REFERENCES hold_socios(id),
  data_emissao TEXT,
  data_vencimento TEXT,
  data_pagamento TEXT,
  data_competencia_demonstrativo TEXT,
  categoria_id TEXT REFERENCES categoria_movimentacao_cliente(id),
  categoria_nome TEXT,
  subcategoria_1 TEXT NULL,
  subcategoria_2 TEXT NULL,
  subcategoria_3 TEXT NULL,
  subcategoria_4 TEXT NULL,
  periodicidade TEXT CHECK (periodicidade IN ('ÚNICO', 'EVENTUAL', 'MENSAL', 'BIMESTRAL', 'TRIMESTRAL', 'SEMESTRAL', 'ANUAL', 'A CADA 50 H', 'A CADA 100 H')),
  tipo_rateio TEXT NOT NULL CHECK (tipo_rateio IN ('FIXO', 'VARIAVEL_POR_VOO', 'VARIAVEL_POR_HORA', 'VARIAVEL_POR_USO', 'EXTRA')),
  percentual_sociedade REAL,
  percentual_uso REAL,
  valor_total_centavos INTEGER NOT NULL CHECK (valor_total_centavos > 0),
  valor_rateado_centavos INTEGER NOT NULL CHECK (valor_rateado_centavos > 0),
  valor_pago_real_centavos INTEGER NOT NULL DEFAULT 0 CHECK (valor_pago_real_centavos >= 0),
  pago_por TEXT,
  pago_diretamente INTEGER DEFAULT 0 CHECK (pago_diretamente IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('EM_ABERTO', 'PAGO', 'PAGO_DIRETAMENTE', 'RECEBIDO', 'SAIDA', 'ESTORNO', 'EM_ATRASO', 'ENTRADA', 'AGUARDANDO_REEMBOLSO', 'REEMBOLSADO', 'CANCELADO')),
  descricao_despesa TEXT,
  observacoes TEXT,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  origem_tipo TEXT,
  origem_id TEXT,
  documento_numero TEXT,
  documento_url TEXT,
  numero_voo TEXT,
  numero_doc TEXT,
  email_enviado_em TEXT,
  numero_nf TEXT,
  numero_recibo TEXT,
  numero_boleto TEXT,
  numero_demonstrativo TEXT,
  url_nf TEXT,
  url_recibo TEXT,
  url_boleto TEXT,
  url_demonstrativo TEXT,
  url_doc TEXT,
  fornecedor_id TEXT,
  fornecedor TEXT,
  baixas_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(baixas_json) = 'array'),
  registrado_por TEXT
);

INSERT INTO rateio_hold_tipo_uso_nova SELECT * FROM rateio_hold;
DROP TABLE rateio_hold;
ALTER TABLE rateio_hold_tipo_uso_nova RENAME TO rateio_hold;

CREATE TRIGGER corrigir_categoria_combustiveis_rateio_hold
AFTER UPDATE OF categoria_id, categoria_nome ON rateio_hold
WHEN NEW.categoria_id = 'e9d4d3d2-a7de-46bd-804c-2ef51cf22cae'
 AND NEW.categoria_nome <> 'COMBUSTÍVEIS'
BEGIN
  UPDATE rateio_hold SET categoria_nome = 'COMBUSTÍVEIS' WHERE id = NEW.id;
END;

CREATE TRIGGER corrigir_categoria_hangaragem_rateio_hold
AFTER UPDATE OF categoria_id, categoria_nome ON rateio_hold
WHEN NEW.categoria_id = '7b140a56-f3fc-4d70-97de-effae5d56887'
 AND NEW.categoria_nome <> 'HANGARAREM'
BEGIN
  UPDATE rateio_hold SET categoria_nome = 'HANGARAREM' WHERE id = NEW.id;
END;

CREATE TRIGGER corrigir_categoria_viagem_rateio_hold
AFTER UPDATE OF categoria_id, categoria_nome ON rateio_hold
WHEN NEW.categoria_id = 'b4016b98-7b4c-4f18-9f8d-d7b03cd4d300'
 AND NEW.categoria_nome <> 'DESPESAS DE VIAGEM'
BEGIN
  UPDATE rateio_hold SET categoria_nome = 'DESPESAS DE VIAGEM' WHERE id = NEW.id;
END;

CREATE TRIGGER trg_rateio_hold_periodicidade_insert
BEFORE INSERT ON rateio_hold
WHEN NEW.periodicidade IS NOT NULL AND NEW.periodicidade NOT IN ('ÚNICO','EVENTUAL','MENSAL','BIMESTRAL','TRIMESTRAL','SEMESTRAL','ANUAL','A CADA 50 H','A CADA 100 H')
BEGIN
  SELECT RAISE(ABORT, 'periodicidade inválida');
END;

CREATE TRIGGER trg_rateio_hold_periodicidade_update
BEFORE UPDATE OF periodicidade ON rateio_hold
WHEN NEW.periodicidade IS NOT NULL AND NEW.periodicidade NOT IN ('ÚNICO','EVENTUAL','MENSAL','BIMESTRAL','TRIMESTRAL','SEMESTRAL','ANUAL','A CADA 50 H','A CADA 100 H')
BEGIN
  SELECT RAISE(ABORT, 'periodicidade inválida');
END;
