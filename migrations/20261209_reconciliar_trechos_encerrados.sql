-- Reconciliar apenas trechos vinculados comprovadamente encerrados.
-- A solicitação principal continua aberta até Encerrar operação.
UPDATE solicitacoes_reserva_voo
SET status = 'concluida', atualizado_em = CURRENT_TIMESTAMP
WHERE solicitacao_origem_id IS NOT NULL AND excluida_em IS NULL
  AND lower(trim(status)) IN ('aprovada','acionado','decolado','em_voo','em_rota','em_solo')
  AND EXISTS (
    SELECT 1 FROM pernas_jornada_voo p JOIN jornadas_voo j ON j.id = p.jornada_id
    WHERE p.id = solicitacoes_reserva_voo.id
      AND j.solicitacao_id = solicitacoes_reserva_voo.solicitacao_origem_id
      AND j.status = 'encerrada' AND p.horario_pouso IS NOT NULL AND p.horario_corte IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM jornadas_voo jp
        WHERE (jp.id = j.id OR jp.jornada_principal_id = j.id) AND jp.status <> 'encerrada')
  );
