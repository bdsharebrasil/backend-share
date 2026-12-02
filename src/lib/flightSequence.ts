export async function nextPortalFlightSequence(db: D1Database, clientCode: string): Promise<number> {
  const codigo = clientCode.trim().toUpperCase().slice(0, 3)
  if (!codigo) throw new Error('flight_code_invalid')

  const prefixo = `${codigo}-`
  const existing = await db.prepare(`SELECT numero_voo
    FROM solicitacoes_reserva_voo
    WHERE solicitacao_origem_id IS NULL
      AND numero_voo IS NOT NULL
      AND substr(UPPER(TRIM(numero_voo)), 1, ?1) = ?2`)
    .bind(prefixo.length, prefixo)
    .all<{ numero_voo: string | null }>()

  const maiorNumeroUsado = (existing.results || []).reduce((maior, row) => {
    const parteNumerica = String(row.numero_voo || '').trim().toUpperCase().slice(prefixo.length).split('/', 1)[0]
    const match = parteNumerica.match(/(\d+)$/)
    const numero = Number(match?.[1])
    return Number.isSafeInteger(numero) && numero >= 0 ? Math.max(maior, numero) : maior
  }, 0)

  // A chave compartilhada por código serializa todas as reservas que geram o
  // mesmo prefixo, inclusive entre aeronaves e aprovações concorrentes.
  const sequence = await db.prepare(`INSERT INTO voo_sequencia_cotista (cotista_key, ultimo_numero)
    VALUES (?1, ?2)
    ON CONFLICT(cotista_key) DO UPDATE SET ultimo_numero = MAX(ultimo_numero, ?3) + 1
    RETURNING ultimo_numero`)
    .bind(`codigo:${codigo}`, maiorNumeroUsado + 1, maiorNumeroUsado)
    .first<{ ultimo_numero: number }>()

  if (!sequence) throw new Error('flight_sequence_not_initialized')
  return sequence.ultimo_numero
}
