-- Tokens Expo Push/APNs por instalação autenticada do Trip Share.
CREATE TABLE IF NOT EXISTS notificacoes_push_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  plataforma TEXT NOT NULL CHECK (plataforma IN ('ios', 'android')),
  app_id TEXT NOT NULL,
  device_id TEXT,
  ativo INTEGER NOT NULL DEFAULT 1 CHECK (ativo IN (0, 1)),
  ultimo_uso_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_notificacoes_push_tokens_user_ativo
  ON notificacoes_push_tokens(user_id, ativo);
