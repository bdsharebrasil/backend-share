-- Central de E-mail híbrida. Não altera nem remove tabelas legadas.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS central_email_caixas (
  id TEXT PRIMARY KEY,
  empresa_id TEXT,
  endereco TEXT NOT NULL COLLATE NOCASE,
  nome TEXT NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('INDIVIDUAL','COMPARTILHADA')),
  usuario_id TEXT REFERENCES user_profiles(id),
  ativo INTEGER NOT NULL DEFAULT 1,
  permite_externo INTEGER NOT NULL DEFAULT 0,
  inbound_ativo INTEGER NOT NULL DEFAULT 0,
  from_override TEXT,
  reply_to TEXT,
  assinatura_html TEXT,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(endereco)
);

CREATE TABLE IF NOT EXISTS central_email_membros (
  id TEXT PRIMARY KEY,
  caixa_id TEXT NOT NULL REFERENCES central_email_caixas(id) ON DELETE CASCADE,
  usuario_id TEXT NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  visualizar INTEGER NOT NULL DEFAULT 0,
  enviar INTEGER NOT NULL DEFAULT 0,
  responder INTEGER NOT NULL DEFAULT 0,
  encaminhar INTEGER NOT NULL DEFAULT 0,
  arquivar INTEGER NOT NULL DEFAULT 0,
  excluir INTEGER NOT NULL DEFAULT 0,
  gerenciar_configuracoes INTEGER NOT NULL DEFAULT 0,
  gerenciar_membros INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(caixa_id, usuario_id)
);

CREATE TABLE IF NOT EXISTS central_email_threads (
  id TEXT PRIMARY KEY,
  caixa_id TEXT NOT NULL REFERENCES central_email_caixas(id),
  empresa_id TEXT,
  assunto TEXT,
  message_id TEXT,
  in_reply_to TEXT,
  references_header TEXT,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS central_email_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES central_email_threads(id) ON DELETE CASCADE,
  caixa_id TEXT NOT NULL REFERENCES central_email_caixas(id),
  autor_usuario_id TEXT REFERENCES user_profiles(id),
  provedor_email_id TEXT,
  message_id TEXT,
  in_reply_to TEXT,
  references_header TEXT,
  remetente TEXT NOT NULL,
  para_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  assunto TEXT,
  texto TEXT,
  html_sanitizado TEXT,
  origem TEXT NOT NULL CHECK (origem IN ('INTERNA','EXTERNA_ENVIADA','INBOUND')),
  status TEXT NOT NULL DEFAULT 'RASCUNHO',
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  enviado_em TEXT,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provedor_email_id)
);

CREATE TABLE IF NOT EXISTS central_email_destinatarios (
  id TEXT PRIMARY KEY,
  mensagem_id TEXT NOT NULL REFERENCES central_email_messages(id) ON DELETE CASCADE,
  endereco TEXT NOT NULL COLLATE NOCASE,
  tipo TEXT NOT NULL CHECK (tipo IN ('PARA','CC','CCO')),
  usuario_id TEXT REFERENCES user_profiles(id),
  status TEXT NOT NULL DEFAULT 'PENDENTE',
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(mensagem_id, endereco, tipo)
);

CREATE TABLE IF NOT EXISTS central_email_anexos (
  id TEXT PRIMARY KEY,
  mensagem_id TEXT NOT NULL REFERENCES central_email_messages(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL,
  nome_arquivo TEXT NOT NULL,
  mime_type TEXT,
  tamanho_bytes INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS central_email_leituras (
  mensagem_id TEXT NOT NULL REFERENCES central_email_messages(id) ON DELETE CASCADE,
  usuario_id TEXT NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  lida INTEGER NOT NULL DEFAULT 0,
  favorita INTEGER NOT NULL DEFAULT 0,
  arquivada INTEGER NOT NULL DEFAULT 0,
  excluida INTEGER NOT NULL DEFAULT 0,
  ciente_em TEXT,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (mensagem_id, usuario_id)
);

CREATE TABLE IF NOT EXISTS central_email_eventos_provedor (
  id TEXT PRIMARY KEY,
  tipo TEXT NOT NULL,
  provedor_email_id TEXT,
  payload_json TEXT NOT NULL,
  processado INTEGER NOT NULL DEFAULT 0,
  erro TEXT,
  recebido_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processado_em TEXT
);

CREATE TABLE IF NOT EXISTS central_email_auditoria (
  id TEXT PRIMARY KEY,
  empresa_id TEXT,
  usuario_id TEXT,
  caixa_id TEXT,
  acao TEXT NOT NULL,
  alvo_id TEXT,
  detalhes_json TEXT,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_central_email_messages_caixa_data ON central_email_messages(caixa_id, criado_em DESC);
CREATE INDEX IF NOT EXISTS idx_central_email_messages_thread ON central_email_messages(thread_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_central_email_destinatarios_endereco ON central_email_destinatarios(endereco);
CREATE INDEX IF NOT EXISTS idx_central_email_leituras_usuario ON central_email_leituras(usuario_id, lida, arquivada, excluida);
CREATE INDEX IF NOT EXISTS idx_central_email_eventos_status ON central_email_eventos_provedor(processado, recebido_em);

-- Provisionamento idempotente da caixa administrativa compartilhada já existente.
INSERT OR IGNORE INTO central_email_caixas (id, endereco, nome, tipo, ativo, permite_externo, inbound_ativo, reply_to)
VALUES ('caixa-adm-share-brasil', 'adm@share-brasil.com', 'Share Brasil — Administrativo', 'COMPARTILHADA', 1, 0, 0, 'financeiro@sharebrasil.com.br');

-- Backfill seguro de caixas individuais a partir do cadastro ativo. Histórico legado permanece intacto.
INSERT OR IGNORE INTO central_email_caixas (id, endereco, nome, tipo, usuario_id, ativo, permite_externo)
SELECT 'usuario:' || id, lower(trim(email)), COALESCE(NULLIF(trim(nome_exibicao),''), NULLIF(trim(nome_completo),''), email), 'INDIVIDUAL', id,
  CASE WHEN lower(COALESCE(status,'')) IN ('inativo','desativado','bloqueado') THEN 0 ELSE 1 END, 0
FROM user_profiles
WHERE email IS NOT NULL AND trim(email) <> '';

INSERT OR IGNORE INTO central_email_membros (id, caixa_id, usuario_id, visualizar, enviar, responder, encaminhar, arquivar, excluir)
SELECT 'membro:' || c.id || ':' || c.usuario_id, c.id, c.usuario_id, 1, 1, 1, 1, 1, 1
FROM central_email_caixas c WHERE c.tipo = 'INDIVIDUAL' AND c.usuario_id IS NOT NULL;

INSERT OR IGNORE INTO central_email_membros (id, caixa_id, usuario_id, visualizar, enviar, responder, encaminhar, arquivar, excluir, gerenciar_configuracoes, gerenciar_membros)
SELECT 'membro-adm:' || c.id || ':' || p.id, c.id, p.id, 1, 1, 1, 1, 1, 1, 0, 0
FROM central_email_caixas c CROSS JOIN user_profiles p
WHERE c.endereco = 'adm@share-brasil.com' AND lower(COALESCE(p.status,'')) NOT IN ('inativo','desativado','bloqueado');
