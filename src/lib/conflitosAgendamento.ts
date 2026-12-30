type Reserva = {
  operacaoId: string
  aeronaveId: string | null
  pilotoId: string | null
  copilotoId: string | null
  data: string
  dias: number
  horario: string | null
}

export const STATUS_RESERVA_ATIVA = "('aprovada', 'acionado', 'decolado', 'em_voo', 'em_rota', 'em_solo', 'pousado')"

export function parametrosReserva(reserva: Reserva) {
  return [reserva.operacaoId, reserva.aeronaveId, reserva.pilotoId, reserva.copilotoId, reserva.data, reserva.dias, reserva.horario] as const
}

const corteDaEquipeExistente = `COALESCE(j.horario_corte, (
  SELECT MAX(p.horario_corte)
  FROM pernas_jornada_voo p
  WHERE p.jornada_id = COALESCE(j.jornada_principal_id, j.id)
))`

const fimDoBloqueioDaEquipeExistente = `CASE
  WHEN EXISTS (
    SELECT 1 FROM jornadas_voo j
    WHERE j.solicitacao_id = COALESCE(existente.solicitacao_origem_id, existente.id)
      AND j.tripulante_id = equipe.tripulante_id
      AND lower(trim(COALESCE(j.status, ''))) = 'encerrada'
      AND ${corteDaEquipeExistente} IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM jornadas_voo aberta
    WHERE aberta.solicitacao_id = COALESCE(existente.solicitacao_origem_id, existente.id)
      AND aberta.tripulante_id = equipe.tripulante_id
      AND lower(trim(COALESCE(aberta.status, ''))) <> 'encerrada'
  )
  THEN (
    SELECT MAX(unixepoch(${corteDaEquipeExistente})) + 2700
    FROM jornadas_voo j
    WHERE j.solicitacao_id = COALESCE(existente.solicitacao_origem_id, existente.id)
      AND j.tripulante_id = equipe.tripulante_id
      AND lower(trim(COALESCE(j.status, ''))) = 'encerrada'
  )
  ELSE CASE
    WHEN COALESCE(existente.dias_duracao, 1) = 1 AND unixepoch(existente.horario_previsto_agendamento) IS NOT NULL
      THEN unixepoch(existente.horario_previsto_agendamento) + 9000
    ELSE unixepoch(date(existente.data_agendada, '+' || max(1, COALESCE(existente.dias_duracao, 1)) || ' days'))
  END
END`

// Mesmo intervalo estimado da escala do frontend: 60 min de apresentação,
// 120 min de voo e 30 min após a chegada, quando só existe a partida prevista.
// Para tripulantes com jornada encerrada, o bloqueio real termina 45 min após COR.
export const CONFLITO_RESERVA_SQL = `
  SELECT existente.id, existente.numero_voo
  FROM solicitacoes_reserva_voo existente
  CROSS JOIN (SELECT ? AS operacao, ? AS aeronave, ? AS piloto, ? AS copiloto,
    ? AS data, ? AS dias, ? AS horario) candidato
  WHERE existente.excluida_em IS NULL
    AND lower(trim(replace(existente.status, ' ', '_'))) IN ${STATUS_RESERVA_ATIVA}
    AND COALESCE(existente.solicitacao_origem_id, existente.id) <> candidato.operacao
    AND (
      (existente.aeronave_id = candidato.aeronave
        AND date(existente.data_agendada) < date(candidato.data, '+' || candidato.dias || ' days')
        AND date(candidato.data) < date(existente.data_agendada, '+' || max(1, COALESCE(existente.dias_duracao, 1)) || ' days'))
      OR EXISTS (
        SELECT 1 FROM (
          SELECT existente.piloto_id AS tripulante_id
          UNION ALL
          SELECT existente.copiloto_id AS tripulante_id
        ) equipe
        WHERE equipe.tripulante_id IS NOT NULL
          AND equipe.tripulante_id IN (candidato.piloto, candidato.copiloto)
          AND COALESCE(unixepoch(candidato.horario) - 3600, unixepoch(date(candidato.data))) < ${fimDoBloqueioDaEquipeExistente}
          AND COALESCE(unixepoch(existente.horario_previsto_agendamento) - 3600, unixepoch(date(existente.data_agendada))) <
            CASE WHEN candidato.dias = 1 AND unixepoch(candidato.horario) IS NOT NULL
              THEN unixepoch(candidato.horario) + 9000
              ELSE unixepoch(date(candidato.data, '+' || candidato.dias || ' days')) END
      )
    ) LIMIT 1`

export function buscarConflitoReserva(db: D1Database, reserva: Reserva) {
  return db.prepare(CONFLITO_RESERVA_SQL).bind(...parametrosReserva(reserva)).first<{ id: string; numero_voo: string | null }>()
}
