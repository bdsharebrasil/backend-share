-- Mensagens de resposta do PLN/SIGMA (aprovação, rejeição, avisos) e rascunhos de DLA.
-- A DLA é gerada localmente a partir do plano aprovado; o envio à rede AFTN depende
-- dos endpoints reais do SIGMA (ainda não capturados), por isso o status fica como rascunho.

CREATE TABLE IF NOT EXISTS pln_mensagens (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('APROVACAO', 'REJEICAO', 'AVISO', 'VALIDACAO', 'ENVIO', 'OUTRO')),
  titulo TEXT NOT NULL,
  texto TEXT NOT NULL,
  payload_hash TEXT,
  message_id TEXT,
  plano_id TEXT,
  status TEXT NOT NULL DEFAULT 'NAO_LIDA' CHECK (status IN ('NAO_LIDA', 'LIDA')),
  lida_em TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pln_mensagens_user_created ON pln_mensagens(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pln_dlas (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  plano_id TEXT,
  mensagem_id TEXT,
  payload_hash TEXT,
  protocolo TEXT,
  texto_dla TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'RASCUNHO' CHECK (status IN ('RASCUNHO', 'GERADA', 'ENVIADA')),
  motivo TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pln_dlas_user_created ON pln_dlas(user_id, created_at DESC);
