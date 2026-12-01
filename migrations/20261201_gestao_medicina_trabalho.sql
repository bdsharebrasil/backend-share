CREATE TABLE IF NOT EXISTS empresa_medicina_trabalho (
  id TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  email TEXT NOT NULL,
  telefone TEXT,
  endereco TEXT,
  ativo INTEGER NOT NULL DEFAULT 1,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_empresa_medicina_trabalho_ativo_nome ON empresa_medicina_trabalho(ativo, nome);
CREATE TABLE IF NOT EXISTS solicitacoes_medicina_trabalho (
  id TEXT PRIMARY KEY,
  colaborador_id TEXT NOT NULL,
  empresa_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'enviada',
  data_exame TEXT,
  enviado_para TEXT NOT NULL,
  assunto TEXT NOT NULL,
  documento_html TEXT NOT NULL,
  documentos_json TEXT NOT NULL DEFAULT '[]',
  criado_por TEXT,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (colaborador_id) REFERENCES user_profiles(id),
  FOREIGN KEY (empresa_id) REFERENCES empresa_medicina_trabalho(id)
);
CREATE INDEX IF NOT EXISTS idx_solicitacoes_medicina_colaborador ON solicitacoes_medicina_trabalho(colaborador_id, criado_em DESC);
