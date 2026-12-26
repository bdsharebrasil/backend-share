type Row = Record<string, unknown>
type Database = D1Database

const COLUMNS = ['subcategoria_1', 'subcategoria_2', 'subcategoria_3', 'subcategoria_4'] as const
const CATEGORIAS_EXIGINDO_PERIODICIDADE = new Set(['MANUTENCAO AERONAVE', 'MANUTENCAO DE AERONAVE'])

export type CategoriaClienteMetadata = {
  id: string
  nome: string
  subcategoria_1: string | null
  subcategoria_2: string | null
  subcategoria_3: string | null
  subcategoria_4: string | null
}

export type ResultadoCategoriaCliente =
  | { categoria: CategoriaClienteMetadata | null; erro: null }
  | { categoria: null; erro: 'categoria_cliente_invalida' | 'subcategoria_cliente_obrigatoria' | 'subcategoria_cliente_invalida' }

/** Resolve uma categoria Share para seu vínculo explícito com a categoria CLIENTE. */
export async function categoriaClienteVinculadaShare(db: Database, categoriaShareId: unknown): Promise<string | null> {
  const id = texto(categoriaShareId)
  if (!id) return null
  try {
    const row = await db.prepare(`SELECT categoria_cliente_id
        FROM categoria_movimentacao_share
       WHERE id = ?
       LIMIT 1`).bind(id).first<{ categoria_cliente_id: string | null }>()
    return texto(row?.categoria_cliente_id) || null
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('no such column: categoria_cliente_id') || message.includes('no such table: categoria_movimentacao_share')) return null
    throw error
  }
}

/**
 * Valida a categoria CLIENTE e normaliza a escolha para a coluna em que essa
 * opção está cadastrada. O payload pode fornecer a seleção em qualquer campo
 * subcategoria_1..4 ou em categoria_despesa_subcategoria/subcategoria.
 */
export async function resolverCategoriaCliente(
  db: Database,
  categoriaId: unknown,
  selecao: Row,
  exigirSubcategoria = true,
): Promise<ResultadoCategoriaCliente> {
  const id = texto(categoriaId)
  if (!id) return { categoria: null, erro: null }

  let row: Row | null
  try {
    row = await db.prepare(`SELECT id, nome, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4
        FROM categoria_movimentacao_cliente
       WHERE id = ?
       LIMIT 1`).bind(id).first<Row>()
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('no such table: categoria_movimentacao_cliente')) return { categoria: null, erro: 'categoria_cliente_invalida' }
    if (!COLUMNS.some((campo) => message.includes(`no such column: ${campo}`))) throw error
    row = await db.prepare('SELECT id, nome FROM categoria_movimentacao_cliente WHERE id = ? LIMIT 1').bind(id).first<Row>()
  }
  if (!row?.id || !texto(row.nome)) return { categoria: null, erro: 'categoria_cliente_invalida' }

  const opcoes = COLUMNS.map((campo) => texto(row[campo]) || null)
  const selecoesPorCampo = COLUMNS.flatMap((campo, indice) => {
    const valor = texto(selecao[campo])
    return valor ? [{ indice, valor }] : []
  })
  const selecoesLegadas = [texto(selecao.categoria_despesa_subcategoria), texto(selecao.subcategoria)].filter(Boolean)
  const legadasDistintas = [...new Set(selecoesLegadas)]
  if (selecoesPorCampo.length > 1 || legadasDistintas.length > 1) return { categoria: null, erro: 'subcategoria_cliente_invalida' }

  let indiceSelecionado: number | undefined
  if (selecoesPorCampo.length === 1) {
    const selecionada = selecoesPorCampo[0]
    if ((legadasDistintas.length && legadasDistintas[0] !== selecionada.valor) || opcoes[selecionada.indice] !== selecionada.valor) {
      return { categoria: null, erro: 'subcategoria_cliente_invalida' }
    }
    indiceSelecionado = selecionada.indice
  } else if (legadasDistintas.length) {
    const indices = opcoes.flatMap((valor, indice) => valor === legadasDistintas[0] ? [indice] : [])
    if (indices.length !== 1) return { categoria: null, erro: 'subcategoria_cliente_invalida' }
    indiceSelecionado = indices[0]
  }
  if (indiceSelecionado === undefined && exigirSubcategoria && opcoes.some(Boolean)) {
    return { categoria: null, erro: 'subcategoria_cliente_obrigatoria' }
  }

  const categoria: CategoriaClienteMetadata = {
    id: String(row.id),
    nome: String(row.nome).trim(),
    subcategoria_1: indiceSelecionado === 0 ? opcoes[0] : null,
    subcategoria_2: indiceSelecionado === 1 ? opcoes[1] : null,
    subcategoria_3: indiceSelecionado === 2 ? opcoes[2] : null,
    subcategoria_4: indiceSelecionado === 3 ? opcoes[3] : null,
  }
  return { categoria, erro: null }
}

export function selecionarSubcategoriasCategoriaCliente(
  resultado: CategoriaClienteMetadata | null,
  fallback: Row = {},
): Pick<CategoriaClienteMetadata, 'subcategoria_1' | 'subcategoria_2' | 'subcategoria_3' | 'subcategoria_4'> {
  if (resultado) return {
    subcategoria_1: resultado.subcategoria_1,
    subcategoria_2: resultado.subcategoria_2,
    subcategoria_3: resultado.subcategoria_3,
    subcategoria_4: resultado.subcategoria_4,
  }
  return {
    subcategoria_1: texto(fallback.subcategoria_1) || null,
    subcategoria_2: texto(fallback.subcategoria_2) || null,
    subcategoria_3: texto(fallback.subcategoria_3) || null,
    subcategoria_4: texto(fallback.subcategoria_4) || null,
  }
}

export function mensagemErroCategoriaCliente(codigo: string): string {
  if (codigo === 'categoria_cliente_invalida') return 'Categoria de cliente inválida'
  if (codigo === 'subcategoria_cliente_obrigatoria') return 'Selecione uma subcategoria para a categoria cliente escolhida'
  return 'A subcategoria selecionada não pertence à categoria cliente escolhida'
}

export function categoriaExigePeriodicidade(nome: unknown): boolean {
  const normalizada = texto(nome).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLocaleUpperCase('pt-BR').replace(/[^A-Z0-9]+/g, ' ').trim()
  return CATEGORIAS_EXIGINDO_PERIODICIDADE.has(normalizada)
}

function texto(value: unknown): string {
  return String(value ?? '').trim()
}
