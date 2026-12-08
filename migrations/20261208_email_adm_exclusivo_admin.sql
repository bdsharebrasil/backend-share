-- Remove concessões antigas da caixa ADM sem excluir mensagens ou usuários.
UPDATE central_email_membros SET visualizar=0,enviar=0,responder=0,encaminhar=0,arquivar=0,excluir=0,gerenciar_configuracoes=0,gerenciar_membros=0,atualizado_em=CURRENT_TIMESTAMP
WHERE caixa_id IN (SELECT id FROM central_email_caixas WHERE lower(endereco)='adm@share-brasil.com')
AND NOT EXISTS (SELECT 1 FROM user_profiles p WHERE p.id=central_email_membros.usuario_id AND lower(trim(p.status))='ativo' AND (lower(trim(COALESCE(p.tipo_user,''))) IN ('admin','administrador') OR EXISTS(SELECT 1 FROM usuarios_funcoes f WHERE f.user_id=p.id AND lower(trim(f.funcao)) IN ('admin','administrador'))))
AND (visualizar<>0 OR enviar<>0 OR responder<>0 OR encaminhar<>0 OR arquivar<>0 OR excluir<>0 OR gerenciar_configuracoes<>0 OR gerenciar_membros<>0);
