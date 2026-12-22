export type IdentidadeAbastecimento = {
  cliente_id?: unknown
  socio_id?: unknown
  data: unknown
  numero_nf?: unknown
  numero_comanda?: unknown
  litros: unknown
  valor_total: unknown
}

type Duplicata = { id: string; data: string | null; numero_nf: string | null; numero_comanda: string | null; litros: number; valor_total: number }

const texto = (value: unknown) => String(value ?? '').trim()

export async function encontrarAbastecimentoDuplicado(
  db: D1Database,
  input: IdentidadeAbastecimento,
  excluirId?: string | null,
): Promise<Duplicata | null> {
  const clienteId = texto(input.cliente_id) || null
  const socioId = texto(input.socio_id) || null
  const data = texto(input.data)
  const numeroNf = texto(input.numero_nf)
  const numeroComanda = texto(input.numero_comanda)
  const litros = Number(input.litros)
  const valorTotal = Number(input.valor_total)
  if (!data || !Number.isFinite(litros) || !Number.isFinite(valorTotal)) return null
  const row = await db.prepare(`
    SELECT id, data, numero_nf, numero_comanda, litros, valor_total
      FROM abastecimentos
     WHERE COALESCE(NULLIF(TRIM(cliente_id), ''), '') = COALESCE(NULLIF(TRIM(?), ''), '')
       AND COALESCE(NULLIF(TRIM(socio_id), ''), '') = COALESCE(NULLIF(TRIM(?), ''), '')
       AND date(data) = date(?)
       AND COALESCE(NULLIF(TRIM(numero_nf), ''), '') = COALESCE(NULLIF(TRIM(?), ''), '')
       AND COALESCE(NULLIF(TRIM(numero_comanda), ''), '') = COALESCE(NULLIF(TRIM(?), ''), '')
       AND ABS(CAST(litros AS REAL) - CAST(? AS REAL)) < 0.000001
       AND ABS(CAST(valor_total AS REAL) - CAST(? AS REAL)) < 0.000001
       AND (? IS NULL OR id <> ?)
     ORDER BY criado_em ASC, id ASC
     LIMIT 1
  `).bind(clienteId, socioId, data, numeroNf, numeroComanda, litros, valorTotal, excluirId || null, excluirId || null).first<Duplicata>()
  return row ?? null
}

export function erroAbastecimentoDuplicado(duplicata: Duplicata): Error & { code: string; duplicata_id: string } {
  const error = new Error('abastecimento_duplicado') as Error & { code: string; duplicata_id: string }
  error.code = 'abastecimento_duplicado'
  error.duplicata_id = duplicata.id
  return error
}
