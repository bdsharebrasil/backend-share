// Reserva principal única por titular, aeronave e período. Sócio tem precedência
// sobre cliente (o portal também pode gravar o cliente associado ao sócio).
export const RESERVA_DUPLICADA_SQL = `
  SELECT raiz.id, raiz.numero_voo, raiz.status
  FROM solicitacoes_reserva_voo trecho
  JOIN solicitacoes_reserva_voo raiz ON raiz.id = COALESCE(trecho.solicitacao_origem_id, trecho.id)
  CROSS JOIN (SELECT ? AS id, ? AS aeronave, ? AS cliente, ? AS socio, ? AS data, ? AS dias) candidato
  WHERE raiz.solicitacao_origem_id IS NULL
    AND raiz.id <> candidato.id
    AND raiz.excluida_em IS NULL AND trecho.excluida_em IS NULL
    AND lower(trim(COALESCE(raiz.status, ''))) NOT IN ('cancelada','reprovada','excluida')
    AND lower(trim(COALESCE(trecho.status, ''))) NOT IN ('cancelada','reprovada','excluida')
    AND raiz.aeronave_id = candidato.aeronave
    AND (
      (NULLIF(TRIM(candidato.socio), '') IS NOT NULL AND raiz.socio_id = candidato.socio)
      OR (NULLIF(TRIM(candidato.socio), '') IS NULL AND NULLIF(TRIM(raiz.socio_id), '') IS NULL
          AND raiz.cliente_id = candidato.cliente)
    )
    AND date(trecho.data_agendada) < date(candidato.data, '+' || candidato.dias || ' days')
    AND date(candidato.data) < date(trecho.data_agendada, '+' || max(1, COALESCE(trecho.dias_duracao, 1)) || ' days')
  ORDER BY date(raiz.data_agendada), raiz.id LIMIT 1`

export type ReservaDuplicadaParametros = [string, string, string | null, string | null, string, number]

export function buscarReservaDuplicada(db: D1Database, parametros: ReservaDuplicadaParametros) {
  return db.prepare(RESERVA_DUPLICADA_SQL).bind(...parametros).first<{ id: string; numero_voo: string | null; status: string }>()
}

export function respostaReservaDuplicada(reserva: { id: string; numero_voo: string | null; status: string }) {
  return {
    error: 'reserva_duplicada_cotista',
    detail: 'Já existe uma reserva para este cotista e aeronave no período. Abra a operação existente para adicionar novas pernas.',
    solicitacao_existente_id: reserva.id,
    voo_conflitante: reserva.numero_voo,
    status_reserva: reserva.status,
  }
}
