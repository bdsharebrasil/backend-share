-- Migração única 20261204: aplicar pelo ledger de migrations do deploy; não executar ALTERs manualmente.
-- ctm_mapa_componente e ctm_componente_eventos já existem em produção.
ALTER TABLE ctm_mapa_componente ADD COLUMN numero_fonte TEXT;
ALTER TABLE ctm_mapa_componente ADD COLUMN tsn REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN pousos_tsn REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN ciclos_tsn REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN intervalo_horas_tbo_tlv REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN intervalo_meses_tbo_tlv REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN intervalo_pousos_tbo_tlv REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN intervalo_ciclos_tbo_tlv REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN pousos_instalados REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN horas_ultimo_servico REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN pousos_ultimo_servico REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN ciclos_ultimo_servico REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN data_ultimo_servico TEXT;
ALTER TABLE ctm_mapa_componente ADD COLUMN horas_vencimento REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN pousos_vencimento REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN ciclos_vencimento REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN dias_disponiveis REAL;
ALTER TABLE ctm_mapa_componente ADD COLUMN origem_importacao_id TEXT;
ALTER TABLE ctm_mapa_componente ADD COLUMN pagina_fonte INTEGER;
ALTER TABLE ctm_mapa_componente ADD COLUMN linha_fonte TEXT;
ALTER TABLE ctm_mapa_componente ADD COLUMN texto_fonte TEXT;

CREATE TABLE IF NOT EXISTS ctm_inspecoes (
 id TEXT PRIMARY KEY, aeronave_id TEXT NOT NULL REFERENCES aeronave(id) ON DELETE CASCADE,
 numero TEXT NOT NULL, revisao TEXT, tipo TEXT, tsn REAL, intervalo_horas REAL, intervalo_meses REAL,
 intervalo_pousos REAL, intervalo_ciclos REAL, data_entrada_servico TEXT, data_saida_servico TEXT,
 horas_atual REAL, data_referencia TEXT, horas_inspecao_prevista REAL, data_inspecao_prevista TEXT,
 horas_disponiveis REAL, dias_disponiveis REAL, tempo_servico_horas REAL, local_manutencao TEXT,
 oas_numero TEXT, status TEXT, origem_importacao_id TEXT, pagina_fonte INTEGER, linha_fonte TEXT,
 texto_fonte TEXT, avisos_extracao_json TEXT CHECK(avisos_extracao_json IS NULL OR json_valid(avisos_extracao_json)),
 criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ctm_inspecoes_aeronave ON ctm_inspecoes(aeronave_id,numero);

CREATE TABLE IF NOT EXISTS ctm_discrepancias (
 id TEXT PRIMARY KEY, aeronave_id TEXT NOT NULL REFERENCES aeronave(id) ON DELETE CASCADE,
 numero TEXT NOT NULL, descricao TEXT NOT NULL, tsn REAL, data_observacao TEXT, prazo_horas REAL,
 prazo_dias REAL, horas_atual REAL, data_referencia TEXT, horas_inspecao_prevista REAL,
 data_inspecao_prevista TEXT, horas_disponiveis REAL, dias_disponiveis REAL, status TEXT,
 local_manutencao TEXT, oas_numero TEXT, acao_corretiva TEXT, origem_importacao_id TEXT,
 pagina_fonte INTEGER, linha_fonte TEXT, texto_fonte TEXT,
 avisos_extracao_json TEXT CHECK(avisos_extracao_json IS NULL OR json_valid(avisos_extracao_json)),
 criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ctm_discrepancias_aeronave ON ctm_discrepancias(aeronave_id,status);

-- Cada linha MICCA é uma exigência/limite operacional, não uma identidade física.
-- componente_id é opcional e só deve ser preenchido após correspondência validada.
CREATE TABLE IF NOT EXISTS ctm_limites_micca (
 id TEXT PRIMARY KEY, aeronave_id TEXT NOT NULL REFERENCES aeronave(id) ON DELETE CASCADE,
 componente_id TEXT REFERENCES ctm_mapa_componente(id) ON DELETE SET NULL,
 numero_fonte TEXT NOT NULL, nome TEXT NOT NULL, numero_da_peca TEXT, numero_de_serie TEXT,
 status TEXT CHECK(status IS NULL OR status IN ('pendente','prevista','em_andamento','concluida','cancelada','nao_aplicavel')), observacoes TEXT,
 tsn REAL, pousos_tsn REAL, ciclos_tsn REAL,
 intervalo_horas_tbo_tlv REAL, intervalo_meses_tbo_tlv REAL,
 intervalo_pousos_tbo_tlv REAL, intervalo_ciclos_tbo_tlv REAL,
 horas_instaladas REAL, pousos_instalados REAL, ciclos_instalados REAL, data_instalada TEXT,
 horas_ultimo_servico REAL, pousos_ultimo_servico REAL, ciclos_ultimo_servico REAL, data_ultimo_servico TEXT,
 horas_vencimento REAL, pousos_vencimento REAL, ciclos_vencimento REAL, data_de_vencimento TEXT,
 horas_restantes REAL, dias_disponiveis REAL,
 origem_importacao_id TEXT, pagina_fonte INTEGER, linha_fonte TEXT, texto_fonte TEXT,
 avisos_extracao_json TEXT CHECK(avisos_extracao_json IS NULL OR json_valid(avisos_extracao_json)),
 criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ctm_limites_micca_aeronave ON ctm_limites_micca(aeronave_id,numero_fonte);
CREATE INDEX IF NOT EXISTS idx_ctm_limites_micca_componente ON ctm_limites_micca(componente_id);

CREATE TABLE IF NOT EXISTS ctm_importacao_lotes (
 id TEXT PRIMARY KEY, aeronave_id TEXT NOT NULL REFERENCES aeronave(id), nome_arquivo TEXT NOT NULL,
 sha256 TEXT NOT NULL CHECK(length(sha256)=64), data_referencia TEXT NOT NULL,
 estado TEXT NOT NULL DEFAULT 'rascunho' CHECK(estado IN ('rascunho','revisao','aplicado','cancelado')),
 estatisticas_json TEXT CHECK(estatisticas_json IS NULL OR json_valid(estatisticas_json)),
 criado_por TEXT NOT NULL, criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, aplicado_por TEXT, aplicado_em TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ctm_importacao_hash_aberta ON ctm_importacao_lotes(aeronave_id,sha256) WHERE estado IN ('rascunho','revisao','aplicado');
CREATE TABLE IF NOT EXISTS ctm_importacao_linhas (
 id TEXT PRIMARY KEY, lote_id TEXT NOT NULL REFERENCES ctm_importacao_lotes(id) ON DELETE CASCADE,
 entidade TEXT NOT NULL CHECK(entidade IN ('componentes','limites_micca','inspecoes','discrepancias','estatistica')),
 chave_fonte TEXT, pagina INTEGER CHECK(pagina IS NULL OR pagina>0), linha_fonte TEXT, texto_fonte TEXT,
 avisos_extracao_json TEXT CHECK(avisos_extracao_json IS NULL OR json_valid(avisos_extracao_json)),
 dados_json TEXT NOT NULL CHECK(json_valid(dados_json)), status TEXT NOT NULL DEFAULT 'pendente' CHECK(status IN ('pendente','aprovado','rejeitado')),
 erro TEXT, duplicata_de TEXT, duplicata_confirmada INTEGER NOT NULL DEFAULT 0 CHECK(duplicata_confirmada IN (0,1)),
 motivo TEXT, atualizado_por TEXT, atualizado_em TEXT, registro_id TEXT, UNIQUE(lote_id,entidade,chave_fonte)
);
CREATE INDEX IF NOT EXISTS idx_ctm_importacao_linhas_lote ON ctm_importacao_linhas(lote_id,status);
-- ctm_componente_eventos usa o schema legado real; GET/POST devem usar os nomes legado e não recriá-la.
