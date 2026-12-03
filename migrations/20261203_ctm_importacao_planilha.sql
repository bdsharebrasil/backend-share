-- Extensões para preservar a fonte de importações históricas CTM e o detalhe mensal
-- de utilização compartilhada que não cabe no cabeçalho da OAS.
CREATE TABLE IF NOT EXISTS ctm_importacao_planilha (
  id TEXT PRIMARY KEY,
  aeronave_id TEXT NOT NULL REFERENCES aeronave(id),
  nome_arquivo TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE,
  importado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  importado_por TEXT NOT NULL,
  quantidade_abas INTEGER NOT NULL,
  quantidade_ordens INTEGER NOT NULL,
  quantidade_servicos INTEGER NOT NULL,
  quantidade_pecas INTEGER NOT NULL,
  quantidade_linhas_voo INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ctm_importacao_planilha_abas (
  id TEXT PRIMARY KEY,
  importacao_id TEXT NOT NULL REFERENCES ctm_importacao_planilha(id) ON DELETE CASCADE,
  ordem_servico_id TEXT NOT NULL REFERENCES ctm_ordem_acompanhamento_servico(id),
  nome_aba TEXT NOT NULL,
  conteudo_fonte_json TEXT NOT NULL CHECK (json_valid(conteudo_fonte_json)),
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(importacao_id, nome_aba)
);

CREATE TABLE IF NOT EXISTS ctm_oas_horas_voadas_mensais (
  id TEXT PRIMARY KEY,
  ordem_servico_id TEXT NOT NULL REFERENCES ctm_ordem_acompanhamento_servico(id) ON DELETE CASCADE,
  aeronave_id TEXT NOT NULL REFERENCES aeronave(id) ON DELETE CASCADE,
  periodo TEXT NOT NULL,
  valor_carvalima TEXT,
  valor_watt TEXT,
  valor_manutencao_testes TEXT,
  fonte_aba TEXT NOT NULL,
  linha_fonte INTEGER,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(ordem_servico_id, fonte_aba, linha_fonte)
);

CREATE INDEX IF NOT EXISTS idx_ctm_oas_horas_voadas_aeronave
  ON ctm_oas_horas_voadas_mensais(aeronave_id, ordem_servico_id, periodo);
CREATE INDEX IF NOT EXISTS idx_ctm_importacao_abas_oas
  ON ctm_importacao_planilha_abas(ordem_servico_id);
