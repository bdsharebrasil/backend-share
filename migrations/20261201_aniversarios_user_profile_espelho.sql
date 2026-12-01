-- Unifica aniversários de colaboradores com user_profiles.
-- A tabela aniversarios continua sendo a fonte única consumida pela aplicação:
-- user_profile_id preenchido = espelho automático de um perfil;
-- user_profile_id nulo = aniversário manual (cliente, fornecedor, hotel etc.).

ALTER TABLE aniversarios ADD COLUMN user_profile_id TEXT REFERENCES user_profiles(id);

-- Vincula registros legados que representam o mesmo perfil por nome e mês/dia.
UPDATE aniversarios
SET user_profile_id = (
  SELECT p.id
  FROM user_profiles p
  WHERE lower(trim(aniversarios.nome)) = lower(trim(COALESCE(NULLIF(p.nome_exibicao, ''), NULLIF(p.nome_completo, ''), p.email)))
    AND substr(aniversarios.data_aniversario, 6, 5) = substr(p.data_nascimento, 6, 5)
  ORDER BY p.id
  LIMIT 1
)
WHERE user_profile_id IS NULL
  AND EXISTS (
    SELECT 1
    FROM user_profiles p
    WHERE lower(trim(aniversarios.nome)) = lower(trim(COALESCE(NULLIF(p.nome_exibicao, ''), NULLIF(p.nome_completo, ''), p.email)))
      AND substr(aniversarios.data_aniversario, 6, 5) = substr(p.data_nascimento, 6, 5)
  );

-- Mantém o registro vinculado com os dados atuais do perfil.
UPDATE aniversarios
SET nome = (SELECT COALESCE(NULLIF(p.nome_exibicao, ''), NULLIF(p.nome_completo, ''), p.email) FROM user_profiles p WHERE p.id = aniversarios.user_profile_id),
    data_aniversario = (SELECT p.data_nascimento FROM user_profiles p WHERE p.id = aniversarios.user_profile_id),
    empresa = (SELECT p.departamento FROM user_profiles p WHERE p.id = aniversarios.user_profile_id),
    categoria = 'colaborador',
    url_avatar = (SELECT p.url_avatar FROM user_profiles p WHERE p.id = aniversarios.user_profile_id)
WHERE user_profile_id IS NOT NULL;

-- Remove cópias extras do mesmo perfil antes de criar a restrição única.
DELETE FROM aniversarios
WHERE user_profile_id IS NOT NULL
  AND id NOT IN (
    SELECT MIN(id)
    FROM aniversarios
    WHERE user_profile_id IS NOT NULL
    GROUP BY user_profile_id
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_aniversarios_user_profile_id
  ON aniversarios(user_profile_id)
  WHERE user_profile_id IS NOT NULL;

-- Recria na tabela os perfis que ainda não possuíam uma linha de aniversário.
INSERT INTO aniversarios (id, user_profile_id, nome, data_aniversario, empresa, categoria, url_avatar)
SELECT 'user-profile:' || p.id,
       p.id,
       COALESCE(NULLIF(p.nome_exibicao, ''), NULLIF(p.nome_completo, ''), p.email),
       p.data_nascimento,
       p.departamento,
       'colaborador',
       p.url_avatar
FROM user_profiles p
WHERE p.data_nascimento IS NOT NULL
  AND trim(p.data_nascimento) <> ''
  AND lower(COALESCE(p.status, 'ativo')) NOT IN ('inativo', 'inactive')
  AND NOT EXISTS (SELECT 1 FROM aniversarios a WHERE a.user_profile_id = p.id);

CREATE TRIGGER IF NOT EXISTS aniversarios_user_profiles_after_insert
AFTER INSERT ON user_profiles
WHEN NEW.data_nascimento IS NOT NULL
 AND trim(NEW.data_nascimento) <> ''
 AND lower(COALESCE(NEW.status, 'ativo')) NOT IN ('inativo', 'inactive')
BEGIN
  DELETE FROM aniversarios
  WHERE user_profile_id IS NULL
    AND lower(trim(nome)) = lower(trim(COALESCE(NULLIF(NEW.nome_exibicao, ''), NULLIF(NEW.nome_completo, ''), NEW.email)))
    AND substr(data_aniversario, 6, 5) = substr(NEW.data_nascimento, 6, 5);
  INSERT OR IGNORE INTO aniversarios (id, user_profile_id, nome, data_aniversario, empresa, categoria, url_avatar)
  VALUES ('user-profile:' || NEW.id, NEW.id, COALESCE(NULLIF(NEW.nome_exibicao, ''), NULLIF(NEW.nome_completo, ''), NEW.email), NEW.data_nascimento, NEW.departamento, 'colaborador', NEW.url_avatar);
END;

CREATE TRIGGER IF NOT EXISTS aniversarios_user_profiles_after_update
AFTER UPDATE OF data_nascimento, nome_exibicao, nome_completo, email, departamento, url_avatar, status, tipo_user ON user_profiles
BEGIN
  DELETE FROM aniversarios
  WHERE user_profile_id = NEW.id
    AND (NEW.data_nascimento IS NULL OR trim(NEW.data_nascimento) = '' OR lower(COALESCE(NEW.status, 'ativo')) IN ('inativo', 'inactive'));
  INSERT OR IGNORE INTO aniversarios (id, user_profile_id, nome, data_aniversario, empresa, categoria, url_avatar)
  SELECT 'user-profile:' || NEW.id, NEW.id, COALESCE(NULLIF(NEW.nome_exibicao, ''), NULLIF(NEW.nome_completo, ''), NEW.email), NEW.data_nascimento, NEW.departamento, 'colaborador', NEW.url_avatar
  WHERE NEW.data_nascimento IS NOT NULL
    AND trim(NEW.data_nascimento) <> ''
    AND lower(COALESCE(NEW.status, 'ativo')) NOT IN ('inativo', 'inactive');
  UPDATE aniversarios
  SET nome = COALESCE(NULLIF(NEW.nome_exibicao, ''), NULLIF(NEW.nome_completo, ''), NEW.email),
      data_aniversario = NEW.data_nascimento,
      empresa = NEW.departamento,
      categoria = 'colaborador',
      url_avatar = NEW.url_avatar
  WHERE user_profile_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS aniversarios_user_profiles_after_delete
AFTER DELETE ON user_profiles
BEGIN
  DELETE FROM aniversarios WHERE user_profile_id = OLD.id;
END;
