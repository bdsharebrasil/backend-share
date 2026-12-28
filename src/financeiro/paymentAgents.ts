import { CATEGORIA_SHARE_DESPESA_RELATORIO } from '../relatorioFinanceiro'
import { categoriaClienteVinculadaShare, categoriaExigePeriodicidade, resolverCategoriaCliente } from './categoriaClienteSubcategorias'

type Row = Record<string, unknown>

export const DOC_COLS = ['numero_nf', 'numero_recibo', 'numero_boleto', 'numero_doc', 'numero_demonstrativo'] as const
type DocCol = typeof DOC_COLS[number]

export class DuplicatePaymentError extends Error {
  constructor(public readonly duplicata: Row) {
    super('despesa_duplicada')
    this.name = 'DuplicatePaymentError'
  }
}

const normalizarDocumento = (valor: unknown) => String(valor ?? '').toLocaleUpperCase('pt-BR').replace(/[.\-/\s]/g, '')
const documentoDoAnexo = (tipo: unknown): DocCol | null => {
  const chave = String(tipo ?? '').toLocaleLowerCase('pt-BR').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  if (['nf', 'nota', 'nota_fiscal'].includes(chave)) return 'numero_nf'
  if (chave === 'recibo') return 'numero_recibo'
  if (chave === 'boleto') return 'numero_boleto'
  if (chave === 'demonstrativo') return 'numero_demonstrativo'
  if (['doc', 'documento', 'comanda', 'comprovante', 'outro'].includes(chave)) return 'numero_doc'
  return null
}

export async function findMatchingClientRateios(db: D1Database, input: PaymentRequest): Promise<Row[]> {
  if (input.tipo !== 'cliente') return []
  const anexos = input.anexos
  const numero = (...tipos: string[]) => anexos.find((anexo) => tipos.includes(anexo.tipo.toLowerCase()))?.numero.trim() || ''
  const documentos = {
    numero_nf: numero('nf', 'nota', 'nota_fiscal'), numero_recibo: numero('recibo'), numero_boleto: numero('boleto'),
    numero_demonstrativo: numero('demonstrativo'), numero_voo: input.numero_voo?.trim() || '',
  }
  const params = [input.data_vencimento || '', input.categoria_nome || '',
    input.valor_total_despesa_centavos ?? input.valor_centavos, ...Object.values(documentos)]
  const matchSql = (table: 'rateio_despesas' | 'rateio_hold') => `SELECT id, data_vencimento, categoria_nome,
      valor_total_centavos, documento_numero, documento_url, numero_nf, numero_recibo,
      numero_boleto, numero_demonstrativo, numero_voo, url_nf, url_recibo, url_boleto,
      url_demonstrativo, url_doc
    FROM ${table} WHERE COALESCE(TRIM(data_vencimento), '') = ?
      AND COALESCE(TRIM(categoria_nome), '') = ? AND valor_total_centavos = ?
      AND COALESCE(TRIM(numero_nf), '') = ? AND COALESCE(TRIM(numero_recibo), '') = ?
      AND COALESCE(TRIM(numero_boleto), '') = ? AND COALESCE(TRIM(numero_demonstrativo), '') = ?
      AND COALESCE(TRIM(numero_voo), '') = ? AND COALESCE(status, '') <> 'CANCELADO' LIMIT 20`
  const [despesas, holds] = await Promise.all([
    db.prepare(matchSql('rateio_despesas')).bind(...params).all<Row>(),
    db.prepare(matchSql('rateio_hold')).bind(...params).all<Row>(),
  ])
  return [...(despesas.results ?? []).map((row) => ({ ...row, tabela: 'rateio_despesas' })),
    ...(holds.results ?? []).map((row) => ({ ...row, tabela: 'rateio_hold' }))]
}

export type PaymentRequest = {
  tipo: 'share' | 'cliente' | 'reembolso'
  descricao: string
  valor_centavos: number
  numero_nf: string | null
  numero_recibo: string | null
  numero_boleto: string | null
  numero_doc: string | null
  numero_demonstrativo: string | null
  // Valor total da despesa. Se maior que valor_centavos, o recibo cobre apenas
  // a parte de um cotista (cada um reembolsa a sua parte, sem ajuste).
  valor_total_despesa_centavos: number | null
  // Cotista que pagou (envio cliente direto) ou que devolve o total (reembolso).
  cotista_pagador_id: string | null
  data_despesa: string
  data_vencimento: string | null
  aeronave_id: string | null
  numero_voo: string | null
  solicitacao_relatorio_id?: string | null
  rateio_linhas: Array<{ cotista_id: string; percentual: number; percentual_sociedade: number; percentual_uso?: number; valor_centavos: number }>
  anexos: Array<{ id: string; tipo: string; numero: string; url: string | null; cotista_id?: string }>
  periodicidade: string | null
  tipo_rateio: string | null
  categoria_id: string
  categoria_cliente_id: string | null
  colaborador_id: string | null
  fornecedor_id: string | null
  fornecedor: string | null
  categoria_nome: string | null
  grupo_categoria: string | null
  subcategoria_1: string | null
  subcategoria_2: string | null
  subcategoria_3: string | null
  subcategoria_4: string | null
  observacoes: string | null
  abastecimento: Row | null
  idempotency_key: string
  origem_tipo: 'ABASTECIMENTO' | 'RECIBO' | 'RELATORIO_VIAGEM' | null
  origem_id: string | null
}

export function validatePaymentRequest(body: Row): PaymentRequest {
  const tipo = String(body.tipo ?? '').trim()
  const valor = Number(body.valor_centavos)
  const linhas = Array.isArray(body.rateio_linhas) ? body.rateio_linhas : []
  const anexos = Array.isArray(body.anexos) ? body.anexos : []
  const solicitacaoRelatorioId = String(body.solicitacao_relatorio_id ?? '').trim() || null
  const origemTipoInformada = String(body.origem_tipo ?? '').trim().toUpperCase()
  const origemIdInformado = String(body.origem_id ?? '').trim()
  const tiposOrigem = ['ABASTECIMENTO', 'RECIBO', 'RELATORIO_VIAGEM']
  if (solicitacaoRelatorioId && (tipo !== 'reembolso' || !body.numero_voo || !body.aeronave_id || body.colaborador_id)) throw new Error('adiantamento_share_voo_invalido')
  if ((origemTipoInformada && !tiposOrigem.includes(origemTipoInformada)) || Boolean(origemTipoInformada) !== Boolean(origemIdInformado) || (origemTipoInformada && tipo === 'share')) throw new Error('origem_despesa_invalida')
  const categoriaClienteId = tipo !== 'share' && !solicitacaoRelatorioId ? String(body.categoria_cliente_id || body.categoria_id || '').trim() || null : null
  const abastecimento = body.abastecimento && typeof body.abastecimento === 'object' ? body.abastecimento as Row : null
  const totalInformado = body.valor_total_despesa_centavos == null || body.valor_total_despesa_centavos === ''
    ? null
    : Number(body.valor_total_despesa_centavos)
  const tipoRateio = String(body.tipo_rateio ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_')
  const docFields = Object.fromEntries(DOC_COLS.map((col) => {
    const anexo = anexos.find((item) => documentoDoAnexo(item.tipo) === col && String(item.numero ?? '').trim())
    const raw = col === 'numero_doc'
      ? (body.numero_doc ?? body.numero_documento_anexo ?? anexo?.numero)
      : (body[col] ?? anexo?.numero)
    return [col, String(raw ?? '').trim() || null]
  })) as Record<DocCol, string | null>
  if (!['share', 'cliente', 'reembolso'].includes(tipo)) throw new Error('tipo de solicitação inválido')
  if (!String(body.descricao ?? '').trim() || !Number.isInteger(valor) || valor <= 0) throw new Error('descrição e valor_centavos são obrigatórios')
  if (!String(body.data_despesa ?? '').match(/^\d{4}-\d{2}-\d{2}/)) throw new Error('data_despesa inválida')
  if (!solicitacaoRelatorioId && !String(body.categoria_id ?? '').trim()) throw new Error('categoria_id é obrigatório')
  if (totalInformado !== null && (!Number.isInteger(totalInformado) || totalInformado < valor)) {
    throw new Error('valor_total_despesa_centavos deve ser um inteiro maior ou igual ao valor')
  }
  const rateioLinhas = linhas.map((linha) => ({ cotista_id: String(linha.cotista_id ?? ''), percentual: Number(linha.percentual), valor_centavos: Number(linha.valor_centavos), percentual_sociedade: Number(linha.percentual_sociedade ?? linha.percentual), ...(linha.percentual_uso == null ? {} : { percentual_uso: Number(linha.percentual_uso) }) }))
  if (tipo !== 'share') {
    const percentualTotal = rateioLinhas.reduce((total, linha) => total + linha.percentual, 0)
    const valorTotal = rateioLinhas.reduce((total, linha) => total + linha.valor_centavos, 0)
    const linhasInvalidas = rateioLinhas.some((linha) =>
      !linha.cotista_id ||
      !Number.isFinite(linha.percentual) ||
      linha.percentual < 0 ||
      !Number.isInteger(linha.valor_centavos) ||
      linha.valor_centavos <= 0,
    )
    // Com valor menor que o total da despesa, a solicitação representa a parte
    // de um único cotista; os percentuais são calculados sobre o total.
    const parteDeUmCotista = totalInformado !== null && totalInformado > valor
    if (!rateioLinhas.length || linhasInvalidas || valorTotal !== valor) {
      throw new Error('rateio_linhas inválido')
    }
    if (parteDeUmCotista) {
      if (rateioLinhas.length !== 1) throw new Error('Quando o valor é menor que o total da despesa, informe uma única linha de rateio')
    } else if (tipoRateio === 'FIXO' && rateioLinhas.length === 1) {
      const linha = rateioLinhas[0]
      if (Math.abs(linha.percentual - 100) > 0.01 && Math.abs(linha.percentual - linha.percentual_sociedade) > 0.01) {
        throw new Error('rateio_fixo_deve_seguir_percentual_sociedade')
      }
    } else if (Math.abs(percentualTotal - 100) > 0.01) {
      throw new Error('rateio_linhas inválido')
    }
  }
  return {
    solicitacao_relatorio_id: solicitacaoRelatorioId,
    tipo: tipo as PaymentRequest['tipo'], descricao: String(body.descricao).trim(), valor_centavos: valor,
    ...docFields,
    valor_total_despesa_centavos: totalInformado,
    cotista_pagador_id: body.cotista_pagador_id ? String(body.cotista_pagador_id) : null,
    data_despesa: String(body.data_despesa), data_vencimento: body.data_vencimento ? String(body.data_vencimento) : null,
    aeronave_id: body.aeronave_id ? String(body.aeronave_id) : null, numero_voo: body.numero_voo ? String(body.numero_voo) : null, rateio_linhas: rateioLinhas,
    anexos: anexos.map((anexo) => ({
      id: String(anexo.id ?? ''), tipo: String(anexo.tipo ?? 'outro'), numero: String(anexo.numero ?? ''),
      url: anexo.url ? String(anexo.url) : null,
      ...(['storage_key', 'storageKey', 'key', 'arquivo_url', 'url_arquivo', 'caminho_arquivo', 'path', 'caminho']
        .filter((campo) => anexo[campo] != null && String(anexo[campo]).trim())
        .reduce<Record<string, string>>((resultado, campo) => ({ ...resultado, [campo]: String(anexo[campo]) }), {})),
      ...(!solicitacaoRelatorioId && anexo.cotista_id ? { cotista_id: String(anexo.cotista_id) } : {}),
    })),
    periodicidade: body.periodicidade ? String(body.periodicidade) : null, tipo_rateio: body.tipo_rateio ? String(body.tipo_rateio) : null,
    categoria_id: solicitacaoRelatorioId ? CATEGORIA_SHARE_DESPESA_RELATORIO.categoria_share_id : String(body.categoria_id), categoria_cliente_id: categoriaClienteId, colaborador_id: body.colaborador_id ? String(body.colaborador_id) : null, fornecedor_id: body.fornecedor_id ? String(body.fornecedor_id) : null,
    fornecedor: (body.fornecedor ?? body.fornecedor_nome) ? String(body.fornecedor ?? body.fornecedor_nome) : null, categoria_nome: body.categoria_nome ? String(body.categoria_nome) : null, grupo_categoria: body.grupo_categoria ? String(body.grupo_categoria) : null,
    subcategoria_1: body.subcategoria_1 ? String(body.subcategoria_1) : null, subcategoria_2: body.subcategoria_2 ? String(body.subcategoria_2) : null, subcategoria_3: body.subcategoria_3 ? String(body.subcategoria_3) : null, subcategoria_4: body.subcategoria_4 ? String(body.subcategoria_4) : null,
    observacoes: body.observacoes ? String(body.observacoes) : null,
    abastecimento,
    idempotency_key: String(body.idempotency_key ?? '').trim() || crypto.randomUUID(),
    origem_tipo: origemTipoInformada ? origemTipoInformada as PaymentRequest['origem_tipo'] : null,
    origem_id: origemIdInformado || null,
  }
}

export async function findPaymentRequestByKey(db: D1Database, key: string): Promise<Row | null> {
  return db.prepare(`SELECT v.destino_id AS id FROM financeiro_vinculos v WHERE v.origem_tipo = 'IDEMPOTENCY_KEY' AND v.origem_id = ? AND v.destino_tipo = 'ENVIO_DESPESA' LIMIT 1`).bind(key).first<Row>()
}

function documentosDaLinha(row: Row): Partial<Record<DocCol, string>> {
  const documents: Partial<Record<DocCol, string>> = {}
  for (const col of DOC_COLS) if (String(row[col] ?? '').trim()) documents[col] = String(row[col]).trim()
  const raw = row.anexos_json ?? row.rateio_linhas_json
  if (raw) {
    try {
      const parsed = JSON.parse(String(raw))
      const anexos = Array.isArray(parsed) ? parsed : []
      for (const anexo of anexos) {
        const col = documentoDoAnexo(anexo.tipo)
        if (col && !documents[col] && String(anexo.numero ?? '').trim()) documents[col] = String(anexo.numero).trim()
      }
    } catch { /* ignorar JSON legado malformado */ }
  }
  return documents
}

function encontrarCampoCoincidente(input: PaymentRequest, row: Row): DocCol | null {
  const existentes = documentosDaLinha(row)
  for (const col of DOC_COLS) {
    const documento = input[col]
    if (documento && DOC_COLS.some((existingCol) => normalizarDocumento(documento) === normalizarDocumento(existentes[existingCol]))) return col
  }
  return null
}

function cotistasDoEnvio(row: Row): string[] {
  const ids = new Set<string>()
  if (row.cotista_aeronave_id) ids.add(String(row.cotista_aeronave_id))
  try {
    const rateios = JSON.parse(String(row.rateio_linhas_json ?? '[]'))
    if (Array.isArray(rateios)) for (const linha of rateios) if (linha?.cotista_id) ids.add(String(linha.cotista_id))
  } catch { /* ignorar JSON legado malformado */ }
  return [...ids]
}

export async function findDuplicatePayment(db: D1Database, input: PaymentRequest): Promise<Row | null> {
  const documentValues = DOC_COLS.map((col) => input[col]).filter((value): value is string => Boolean(value))
  const incomingCotistas = [...new Set(input.rateio_linhas.map((linha) => linha.cotista_id).filter(Boolean))]
  const isShare = input.tipo === 'share'
  const hasDocuments = documentValues.length > 0
  const amountSql = `CAST(ROUND(COALESCE(valor, 0) * 100) AS INTEGER) = ?`
  const envioColumnRows = await db.prepare("SELECT name FROM pragma_table_info('envio_despesas')").all<{ name: string }>()
  const hasCotistaColumn = (envioColumnRows.results ?? []).some((column) => column.name === 'cotista_aeronave_id')
  const cotistaSql = !isShare && incomingCotistas.length
    ? `AND (${hasCotistaColumn ? `cotista_aeronave_id IN (${incomingCotistas.map(() => '?').join(', ')}) OR ` : ''}EXISTS (
         SELECT 1 FROM json_each(COALESCE(envio_despesas.rateio_linhas_json, '[]')) AS linha
         WHERE json_extract(linha.value, '$.cotista_id') IN (${incomingCotistas.map(() => '?').join(', ')})
       ))`
    : ''
  const cotistaParams = !isShare && incomingCotistas.length
    ? [...(hasCotistaColumn ? incomingCotistas : []), ...incomingCotistas]
    : []
  const requests = await db.prepare(`SELECT * FROM envio_despesas
    WHERE ${amountSql} AND UPPER(COALESCE(status, '')) <> 'CANCELADO' ${cotistaSql}
    ORDER BY criado_em DESC`).bind(input.valor_centavos, ...cotistaParams).all<Row>()

  const candidates: Array<{ row: Row; origem: 'envio_despesas' | 'lancamentos'; cotistas: string[] }> = []
  for (const row of requests.results ?? []) {
    const cotistas = cotistasDoEnvio(row)
    const targetAircraft = input.aeronave_id || null
    const matchesEntity = isShare
      ? String(row.fornecedor_id ?? '') === String(input.fornecedor_id ?? '') && String(row.aeronave_id ?? '') === String(targetAircraft ?? '')
      : cotistas.some((cotista) => incomingCotistas.includes(cotista))
    if (!matchesEntity) continue
    if (hasDocuments ? !encontrarCampoCoincidente(input, row) : String(row.data_despesa ?? '').slice(0, 10) !== input.data_despesa.slice(0, 10)) continue
    candidates.push({ row, origem: 'envio_despesas', cotistas })
  }

  if (hasDocuments) {
    const lancamentoColumnRows = await db.prepare("SELECT name FROM pragma_table_info('lancamentos')").all<{ name: string }>()
    const lancamentoColumns = new Set((lancamentoColumnRows.results ?? []).map((column) => column.name))
    const canSearchLancamentos = ['id', 'fluxo', 'status', 'valor_centavos'].every((column) => lancamentoColumns.has(column))
    const rateioColumnRows = await db.prepare("SELECT name FROM pragma_table_info('rateio_despesas')").all<{ name: string }>()
    const rateioColumns = new Set((rateioColumnRows.results ?? []).map((column) => column.name))
    const canSearchRateios = ['lancamento_id', 'cotista_id', 'status'].every((column) => rateioColumns.has(column))
    if (canSearchLancamentos) {
    const lancamentos = await db.prepare(`SELECT l.* FROM lancamentos l
      WHERE l.fluxo = 'SAIDA' AND UPPER(COALESCE(l.status, '')) <> 'CANCELADO'
        AND l.valor_centavos = ?`)
      .bind(input.valor_centavos).all<Row>()
    let rateiosPorLancamento = new Map<string, string[]>()
    if (incomingCotistas.length && canSearchRateios) {
      const rateios = await db.prepare(`SELECT rd.lancamento_id, rd.cotista_id FROM rateio_despesas rd
        JOIN lancamentos l ON l.id = rd.lancamento_id
        WHERE rd.cotista_id IN (${incomingCotistas.map(() => '?').join(', ')})
          AND rd.status <> 'CANCELADO' AND l.fluxo = 'SAIDA' AND UPPER(COALESCE(l.status, '')) <> 'CANCELADO'
          AND l.valor_centavos = ?`).bind(...incomingCotistas, input.valor_centavos).all<Row>()
      rateiosPorLancamento = new Map()
      for (const item of rateios.results ?? []) {
        const key = String(item.lancamento_id)
        rateiosPorLancamento.set(key, [...(rateiosPorLancamento.get(key) ?? []), String(item.cotista_id)])
      }
    }
    for (const row of lancamentos.results ?? []) {
      const cotistas = [...new Set([...(row.cotista_aeronave_id ? [String(row.cotista_aeronave_id)] : []), ...(rateiosPorLancamento.get(String(row.id)) ?? [])])]
      const matchesEntity = isShare
        ? String(row.fornecedores_favoritos_id ?? row.fornecedor_id ?? '') === String(input.fornecedor_id ?? '') && String(row.aeronave_id ?? '') === String(input.aeronave_id ?? '')
        : cotistas.some((cotista) => incomingCotistas.includes(cotista))
      if (matchesEntity && encontrarCampoCoincidente(input, row)) candidates.push({ row, origem: 'lancamentos', cotistas })
    }
    }
  }

  const candidate = candidates[0]
  if (!candidate) return null
  const clientNames: string[] = []
  for (const cotistaId of candidate.cotistas) {
    const owner = await db.prepare(`SELECT ca.id, c.razao_social, hs.nome AS socio_nome, ca.codigo_cliente
      FROM cotista_aeronave ca LEFT JOIN cliente c ON c.id = ca.cliente_id
      LEFT JOIN hold_socios hs ON hs.id = ca.socio_id WHERE ca.id = ? LIMIT 1`)
      .bind(cotistaId).first<Row>()
    const name = String(owner?.razao_social ?? owner?.socio_nome ?? owner?.codigo_cliente ?? '').trim()
    if (name && !clientNames.includes(name)) clientNames.push(name)
  }
  const coincidentField = encontrarCampoCoincidente(input, candidate.row)
  const criterio = coincidentField ? 'valor_documento_cotista' : 'valor_data_cotista'
  const aircraftId = String(candidate.row.aeronave_id ?? input.aeronave_id ?? '')
  let matriculaRegistro: string | null = null
  if (aircraftId) {
    const aircraft = await db.prepare('SELECT matricula_registro FROM aeronave WHERE id = ? LIMIT 1').bind(aircraftId).first<Row>()
    matriculaRegistro = aircraft?.matricula_registro ? String(aircraft.matricula_registro) : null
  }
  return {
    ...candidate.row,
    origem: candidate.origem,
    clientes: clientNames,
    campo_coincidente: coincidentField,
    numero_coincidente: coincidentField ? input[coincidentField] : null,
    criterio,
    cotista_ids: candidate.cotistas,
    matricula_registro: matriculaRegistro,
  }
}

async function findOriginConflict(db: D1Database, input: PaymentRequest): Promise<Row | null> {
  if (!input.origem_tipo || !input.origem_id) return null
  const cotistaIds = [...new Set(input.rateio_linhas.map((linha) => linha.cotista_id).filter(Boolean))]
  const cotistaFiltro = cotistaIds.length ? `AND cotista_id IN (${cotistaIds.map(() => '?').join(', ')})` : `AND cotista_id = ''`
  return db.prepare(`SELECT envio_id FROM envio_despesas_origem
    WHERE origem_tipo = ? AND origem_id = ? ${cotistaFiltro} LIMIT 1`)
    .bind(input.origem_tipo, input.origem_id, ...cotistaIds).first<Row>()
}

export async function createPaymentRequest(db: D1Database, input: PaymentRequest, userId: string | null): Promise<Row> {
  const existing = await findPaymentRequestByKey(db, input.idempotency_key)
  if (existing?.id) {
    const request = await db.prepare('SELECT * FROM envio_despesas WHERE id = ?').bind(existing.id).first<Row>()
    if (!request) throw new Error('solicitacao_pagamento_nao_encontrada')
    return { ...request, idempotent: true }
  }
  let categoriaClienteId = String(input.categoria_cliente_id ?? '').trim()
  if (!categoriaClienteId && input.tipo === 'share') {
    categoriaClienteId = await categoriaClienteVinculadaShare(db, input.categoria_id) || ''
  } else if (!categoriaClienteId && input.tipo !== 'share') {
    categoriaClienteId = String(input.categoria_id ?? '').trim()
  }
  const categoriaResultado = await resolverCategoriaCliente(db, categoriaClienteId, input as unknown as Row)
  if (categoriaResultado.erro && categoriaResultado.erro !== 'categoria_cliente_invalida') {
    throw new Error(categoriaResultado.erro)
  }
  if (categoriaResultado.categoria) {
    input.categoria_cliente_id = categoriaResultado.categoria.id
    if (categoriaExigePeriodicidade(categoriaResultado.categoria.nome) && !String(input.periodicidade ?? '').trim()) {
      throw new Error('periodicidade_categoria_obrigatoria')
    }
    if (input.tipo !== 'share') input.categoria_nome = categoriaResultado.categoria.nome
    input.subcategoria_1 = categoriaResultado.categoria.subcategoria_1
    input.subcategoria_2 = categoriaResultado.categoria.subcategoria_2
    input.subcategoria_3 = categoriaResultado.categoria.subcategoria_3
    input.subcategoria_4 = categoriaResultado.categoria.subcategoria_4
  }
  if (await findOriginConflict(db, input)) throw new Error('despesa_origem_ja_enviada')
  const cotistaId = input.rateio_linhas[0]?.cotista_id || null
  const cotistaIds = [...new Set(input.rateio_linhas.map((linha) => linha.cotista_id))]
  const titulares = input.tipo !== 'share' && cotistaIds.length
    ? (await db.prepare(`
        SELECT ca.id, ca.aeronave_id, ca.cliente_id, ca.socio_id, ca.percentual_sociedade, hs.holding_id
          FROM cotista_aeronave ca
          LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
         WHERE ca.id IN (${cotistaIds.map(() => '?').join(', ')})
      `).bind(...cotistaIds).all<{ id: string; aeronave_id: string; cliente_id: string | null; socio_id: string | null; percentual_sociedade: number | null; holding_id: string | null }>()).results ?? []
    : []
  if (input.tipo !== 'share' && titulares.length !== cotistaIds.length) throw new Error('cotista_da_aeronave_nao_encontrado')
  const titular = titulares.find((item) => item.id === cotistaId) ?? null
  if (input.tipo !== 'share' && !titular) throw new Error('cotista_da_aeronave_nao_encontrado')
  const aeronaveId = input.aeronave_id || titular?.aeronave_id || null
  if (input.tipo !== 'share' && titulares.some((item) => item.aeronave_id !== aeronaveId)) {
    throw new Error('cotista_nao_vinculado_a_aeronave_informada')
  }
  if (input.tipo !== 'share' && String(input.tipo_rateio ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_') === 'FIXO') {
    const percentualFixoValido = input.rateio_linhas.every((linha) => {
      const titularDaLinha = titulares.find((item) => item.id === linha.cotista_id)
      const sociedade = Number(titularDaLinha?.percentual_sociedade ?? 0)
      const percentualUso = Number(linha.percentual_uso ?? linha.percentual)
      return Math.abs(percentualUso - sociedade) <= 0.01
        || (input.rateio_linhas.length === 1 && Math.abs(percentualUso - 100) <= 0.01)
    })
    if (!percentualFixoValido) throw new Error('rateio_fixo_deve_seguir_percentual_sociedade')
  }
  const ehHolding = Boolean(titular?.socio_id)
  if (ehHolding && (!titular?.holding_id || titulares.some((item) => item.holding_id !== titular.holding_id))) {
    throw new Error('socios_devem_pertencer_a_mesma_holding')
  }
  if (input.solicitacao_relatorio_id) {
    if (ehHolding || !titular || input.rateio_linhas.length !== 1 || Math.abs(input.rateio_linhas[0].percentual - 100) > 0.01 ||
      (input.valor_total_despesa_centavos != null && input.valor_total_despesa_centavos !== input.valor_centavos)) {
      throw new Error('adiantamento_share_voo_exige_cotista_do_voo_e_valor_integral')
    }
    const voo = await db.prepare(`SELECT s.id FROM solicitacoes_reserva_voo s
      WHERE s.id = ? AND s.numero_voo = ? AND s.aeronave_id = ? AND s.cliente_id = ?
      AND COALESCE(TRIM(s.socio_id), '') = '' AND s.solicitacao_origem_id IS NULL
      AND s.excluida_em IS NULL AND lower(trim(COALESCE(s.status, ''))) NOT IN ('excluida', 'cancelada', 'reprovada')
      AND NOT EXISTS (SELECT 1 FROM holdings h WHERE h.id = s.cliente_id)`)
      .bind(input.solicitacao_relatorio_id, input.numero_voo, aeronaveId, titular.cliente_id).first<{ id: string }>()
    if (!voo) throw new Error('adiantamento_share_voo_incompativel')
    const fechado = await db.prepare(`SELECT 1 FROM relatorio_despesa_viagem r JOIN solicitacoes_reserva_voo s
      ON r.numero_voo = s.numero_voo AND r.aeronave_id = s.aeronave_id AND r.cliente_id = s.cliente_id
      AND COALESCE(NULLIF(TRIM(r.socio_id), ''), '') = COALESCE(NULLIF(TRIM(s.socio_id), ''), '')
      WHERE s.id = ? AND LOWER(COALESCE(r.status, 'rascunho')) NOT IN ('rascunho', 'ajuste_necessario') LIMIT 1`).bind(input.solicitacao_relatorio_id).first()
    if (fechado) throw new Error('relatorio_voo_ja_finalizado')
    const categoria = await db.prepare("SELECT id, nome, grupo_categoria FROM categoria_movimentacao_share WHERE id = ? AND UPPER(TRIM(tipo)) = 'SAIDA'").bind(CATEGORIA_SHARE_DESPESA_RELATORIO.categoria_share_id).first<{id: string; nome: string; grupo_categoria: string}>()
    if (!categoria) throw new Error('categoria_share_obrigatoria')
    input.categoria_id = categoria.id
    input.categoria_nome = categoria.nome
    input.grupo_categoria = categoria.grupo_categoria
    input.categoria_cliente_id = null
    input.anexos = input.anexos.map(({cotista_id: _cotista, ...anexo}) => anexo)
    input.subcategoria_1 = input.subcategoria_2 = input.subcategoria_3 = input.subcategoria_4 = null
  }
  const duplicata = await findDuplicatePayment(db, input)
  if (duplicata) throw new DuplicatePaymentError(duplicata)
  const id = crypto.randomUUID()
  const solicitacaoCompraId = input.tipo === 'share' && userId ? crypto.randomUUID() : null
  // A programação do envio (pagador único definido nos anexos) é preservada
  // como intenção para a baixa; ela não significa pagamento já realizado.
  const pagadorProgramado = input.cotista_pagador_id
    || (input.tipo === 'cliente' && input.rateio_linhas.length > 1
      ? (() => {
          const exclusivos = [...new Set(input.anexos.map((anexo) => anexo.cotista_id).filter(Boolean))]
          return exclusivos.length === 1 ? exclusivos[0] : null
        })()
      : null)
  const pagador = pagadorProgramado || (input.tipo !== 'share' && input.tipo !== 'cliente' ? cotistaId : null)
  const statements = [
    db.prepare(`INSERT INTO envio_despesas (id, tipo, descricao, valor, valor_total_despesa, data_despesa, vencimento, aeronave_id, observacoes, status, criado_por, grupo_categoria, tipo_caixa, pago_diretamente, pago_por, fornecedor_id, categoria_id, categoria_cliente_id, rateio_linhas_json, anexos_json, periodicidade, tipo_rateio, colaborador_id, abastecimento_json, solicitacao_compra_id, criado_em, fornecedor, categoria_nome, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDENTE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?)`)
      .bind(id, input.tipo, input.descricao, input.valor_centavos / 100, input.valor_total_despesa_centavos != null ? input.valor_total_despesa_centavos / 100 : null, input.data_despesa, input.data_vencimento, aeronaveId, input.observacoes, userId, ehHolding ? 'CAIXA HOLDING' : input.tipo === 'cliente' ? 'CAIXA CLIENTE' : input.tipo === 'reembolso' ? 'DESPESAS REEMBOLSÁVEIS' : 'DESPESAS EMPRESA', ehHolding ? 'HOLDING' : input.tipo === 'cliente' ? 'CLIENTE' : 'SHARE', 0, pagador, input.fornecedor_id, input.categoria_id, input.categoria_cliente_id, JSON.stringify(input.rateio_linhas), JSON.stringify(input.anexos), input.periodicidade, input.tipo_rateio, input.colaborador_id, input.abastecimento ? JSON.stringify(input.abastecimento) : null, solicitacaoCompraId, input.fornecedor, input.categoria_nome, input.subcategoria_1, input.subcategoria_2, input.subcategoria_3, input.subcategoria_4),
    db.prepare(`INSERT INTO financeiro_vinculos (id, origem_tipo, origem_id, destino_tipo, destino_id, tipo_vinculo) VALUES (?, 'IDEMPOTENCY_KEY', ?, 'ENVIO_DESPESA', ?, 'SOLICITACAO')`).bind(crypto.randomUUID(), input.idempotency_key, id),
  ]
  const envioColumns = await db.prepare("SELECT name FROM pragma_table_info('envio_despesas')").all<{ name: string }>()
  const availableEnvioColumns = new Set((envioColumns.results ?? []).map((column) => column.name))
  const extraEnvioValues: Record<string, unknown> = { ...Object.fromEntries(DOC_COLS.map((col) => [col, input[col]])), cotista_aeronave_id: cotistaId }
  const extraEnvio = Object.entries(extraEnvioValues).filter(([column]) => availableEnvioColumns.has(column))
  if (extraEnvio.length) {
    statements.push(db.prepare(`UPDATE envio_despesas SET ${extraEnvio.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`)
      .bind(...extraEnvio.map(([, value]) => value), id))
  }
  if (input.origem_tipo && input.origem_id) {
    const cotistasDaOrigem = [...new Set(input.rateio_linhas.map((linha) => linha.cotista_id).filter(Boolean))]
    for (const cotistaDaOrigem of cotistasDaOrigem) {
      statements.push(db.prepare(`INSERT INTO envio_despesas_origem (origem_tipo, origem_id, cotista_id, envio_id)
        VALUES (?, ?, ?, ?)`)
        .bind(input.origem_tipo, input.origem_id, cotistaDaOrigem, id))
    }
  }
  if (solicitacaoCompraId) {
    statements.unshift(db.prepare(`INSERT INTO solicitacoes_compra (id, numero_solicitacao, tipo, descricao, observacoes, user_id, data_solicitacao, data_necessaria, status, solicitante_nome) VALUES (?, ?, 'DESPESA', ?, ?, ?, ?, ?, 'RASCUNHO', ?)`)
      .bind(solicitacaoCompraId, `ENV-${id.slice(0, 8).toUpperCase()}`, input.descricao, input.observacoes, userId, input.data_despesa, input.data_vencimento, userId))
  }
  if (input.solicitacao_relatorio_id) {
    statements.push(db.prepare('UPDATE envio_despesas SET numero_voo = ?, solicitacao_relatorio_id = ? WHERE id = ?')
      .bind(input.numero_voo, input.solicitacao_relatorio_id, id))
  } else if (input.numero_voo) {
    statements.push(db.prepare('UPDATE envio_despesas SET numero_voo = ? WHERE id = ?').bind(input.numero_voo, id))
  }
  try { await db.batch(statements) } catch (error) {
    if (input.origem_tipo && await findOriginConflict(db, input).catch(() => null)) throw new Error('despesa_origem_ja_enviada')
    if (input.solicitacao_relatorio_id && error instanceof Error && error.message.includes('relatorio_voo_ja_finalizado')) throw new Error('relatorio_voo_ja_finalizado')
    throw error
  }
  const request = await db.prepare('SELECT * FROM envio_despesas WHERE id = ?').bind(id).first<Row>()
  if (!request) throw new Error('solicitacao_pagamento_nao_encontrada')
  return { ...request, idempotent: false }
}

type ConvertOptions = { internal?: boolean }

export type ConvertHandlers = {
  createExpense: (db: D1Database, body: Row, userId: string | null, options?: ConvertOptions) => Promise<Row>
  createReimbursement?: (db: D1Database, body: Row, userId: string | null, options?: ConvertOptions) => Promise<Row>
  createDirectExternalExpense?: (db: D1Database, body: Row, userId: string | null, options?: ConvertOptions) => Promise<Row>
  createClientExpenseRateios?: (db: D1Database, body: Row, userId: string | null, options?: ConvertOptions) => Promise<Row>
}

export async function convertPaymentRequest(
  db: D1Database,
  request: Row,
  handlers: ConvertHandlers,
  userId: string | null,
): Promise<Row> {
  const previousStatus = String(request.status || 'PENDENTE').toUpperCase()
  const existing = await db.prepare('SELECT lancamento_id, movimentacao_id, status FROM envio_despesas WHERE id = ?').bind(request.id).first<Row>()
  if (existing?.lancamento_id || existing?.movimentacao_id) return { ...existing, idempotent: true }
  const claim = await db.prepare(`UPDATE envio_despesas SET status = 'PROCESSANDO', atualizado_em = CURRENT_TIMESTAMP
    WHERE id = ? AND status = ? AND lancamento_id IS NULL AND movimentacao_id IS NULL`).bind(request.id, previousStatus).run()
  if (!claim.meta.changes) {
    const current = await db.prepare('SELECT * FROM envio_despesas WHERE id = ?').bind(request.id).first<Row>()
    if (current?.lancamento_id || current?.movimentacao_id) return { ...current, idempotent: true }
    throw new Error('solicitacao_em_processamento')
  }
  const linhasRecebidas = JSON.parse(String(request.rateio_linhas_json || '[]')) as Row[]
  // O envio representa uma obrigação ainda em aberto. A baixa real é que registra o pagamento.
  // Para cliente, preserva apenas a programação do pagador (pago_por) quando houver;
  // pago_diretamente e valor pago real permanecem zerados até a baixa.
  const pagadorProgramadoCliente = request.tipo === 'cliente'
    ? String(request.pago_por || linhasRecebidas.find((linha) => linha.pago_por)?.pago_por || '').trim() || null
    : null
  const linhas: Row[] = request.tipo === 'cliente'
    ? linhasRecebidas.map((linha) => ({
        ...linha,
        pago_por: pagadorProgramadoCliente,
        pago_diretamente: false,
        valor_pago_real_centavos: 0,
      }))
    : linhasRecebidas
  const anexos = JSON.parse(String(request.anexos_json || '[]'))
  const cotistaAeronaveId = String(linhas[0]?.cotista_id || request.cotista_id || '').trim() || null
  const titular = cotistaAeronaveId
    ? await db.prepare(`
        SELECT ca.aeronave_id, ca.cliente_id, ca.socio_id, hs.holding_id
          FROM cotista_aeronave ca
          LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
         WHERE ca.id = ?
         LIMIT 1
      `).bind(cotistaAeronaveId).first<{ aeronave_id: string; cliente_id: string | null; socio_id: string | null; holding_id: string | null }>()
    : null
  const ehHolding = Boolean(titular?.socio_id || String(request.tipo_caixa || '').toUpperCase() === 'HOLDING')
  let abastecimentoId: string | null = null
  if (request.tipo === 'cliente' && request.abastecimento_json) {
    const abastecimento = JSON.parse(String(request.abastecimento_json)) as Row
    abastecimentoId = String(abastecimento.id || crypto.randomUUID())
    await db.prepare(`INSERT OR IGNORE INTO abastecimentos (id, cliente_id, socio_id, aeronave_id, data, tipo_combustivel, trecho, local, numero_comanda, numero_nf, litros, valor_unitario, valor_total, fornecedor_id, status, observacao, forma_pagamento, data_vencimento_boleto, criado_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(abastecimentoId, titular?.socio_id ? null : titular?.cliente_id, titular?.socio_id || null, request.aeronave_id || titular?.aeronave_id, request.data_despesa, abastecimento.tipo_combustivel || null, abastecimento.trecho || null, abastecimento.local || null, abastecimento.numero_comanda || null, abastecimento.numero_nf || null, abastecimento.litros ?? null, abastecimento.valor_unitario ?? null, Number(request.valor || 0), request.fornecedor_id || null, 'PAGO', abastecimento.observacao || request.descricao, abastecimento.forma_pagamento || null, request.vencimento || null, userId).run()
  }

  const valorCentavos = Math.round(Number(request.valor || 0) * 100)
  const totalDespesa = Number(request.valor_total_despesa || 0)
  const totalDespesaCentavos = totalDespesa > 0 ? Math.round(totalDespesa * 100) : null
  const pagador = request.tipo === 'cliente'
    ? pagadorProgramadoCliente
    : String(request.pago_por || linhas[0]?.cotista_id || cotistaAeronaveId || '').trim() || null
  const noRelatorio = request.tipo === 'reembolso' && Boolean(request.solicitacao_relatorio_id)
  if (noRelatorio && ehHolding) throw new Error('adiantamento_share_voo_holding_nao_suportado')
  const semRateio = request.tipo === 'share' || (request.tipo === 'reembolso' && !ehHolding)

  const comando: Row = {
    idempotency_key: `envio:${request.id}`,
    lancamento_id: request.id,
    ...(ehHolding ? { id: request.id, origem_tipo: 'ENVIO_DESPESA', origem_id: request.id } : {}),
    tipo: noRelatorio ? 'share' : request.tipo,
    descricao: request.descricao,
    valor_centavos: valorCentavos,
    ...Object.fromEntries(DOC_COLS.map((col) => [col, request[col] ?? documentosDaLinha({ ...request, anexos_json: JSON.stringify(anexos) })[col] ?? null])),
    valor_total_despesa_centavos: totalDespesaCentavos,
    data: request.data_despesa,
    data_vencimento: request.vencimento,
    aeronave_id: request.aeronave_id || titular?.aeronave_id,
    numero_voo: request.numero_voo,
    cotista_aeronave_id: cotistaAeronaveId,
    cotista_pagador_id: pagador,
    socio_id: titular?.socio_id || null,
    holding_id: titular?.holding_id || null,
    categoria_id: request.categoria_id,
    categoria_cliente_id: noRelatorio ? null : request.categoria_cliente_id || (request.tipo !== 'share' ? request.categoria_id : null),
    colaborador_id: request.colaborador_id,
    fornecedor_id: request.fornecedor_id,
    fornecedor_nome: request.fornecedor || request.fornecedor_nome,
    categoria_nome: request.categoria_nome,
    grupo_categoria: request.grupo_categoria,
    subcategoria_1: request.subcategoria_1, subcategoria_2: request.subcategoria_2, subcategoria_3: request.subcategoria_3, subcategoria_4: request.subcategoria_4,
    observacoes: request.observacoes,
    abastecimentos_id: abastecimentoId,
    rateio_linhas: linhas,
    sem_rateio: semRateio,
    anexos_json: anexos,
    periodicidade: request.periodicidade,
    tipo_rateio: request.tipo_rateio,
    pago_diretamente: false,
    tipo_caixa: ehHolding ? 'HOLDING' : request.tipo === 'cliente' ? 'CLIENTE' : 'SHARE',
    // O relatório cria a cobrança única; não acionar o reembolso automático do kernel.
    reembolsavel: request.tipo === 'reembolso' && !noRelatorio,
    // Marca a conta a pagar gerada: não aparece em "Contas a pagar" da empresa.
    origem_tipo_conta: request.tipo === 'share' ? 'SOLICITACAO_COMPRA' : 'SOLICITACAO_PAGAMENTO',
  }

  try {
    if (ehHolding && (!titular?.socio_id || !titular.holding_id)) throw new Error('socio_holding_obrigatorio')
    // A conversão mantém a referência do envio no lançamento do cliente e nas parcelas.
    if (request.tipo === 'cliente' && !ehHolding) {
      if (!handlers.createClientExpenseRateios) throw new Error('handler_de_rateio_cliente_nao_configurado')
      const rateio = await handlers.createClientExpenseRateios(db, { ...comando, lancamento_id: request.id }, userId, { internal: true })
      await db.batch([
        db.prepare('UPDATE envio_despesas SET lancamento_id = ?, movimentacao_id = NULL, status = ? WHERE id = ? AND status = ? AND lancamento_id IS NULL').bind(request.id, 'CONVERTIDO', request.id, 'PROCESSANDO'),
        ...(Array.isArray(rateio.rateio_ids) ? rateio.rateio_ids.map((rateioId) => db.prepare(`INSERT OR IGNORE INTO financeiro_vinculos (id, origem_tipo, origem_id, destino_tipo, destino_id, tipo_vinculo) VALUES (?, 'ENVIO_DESPESA', ?, 'RATEIO_DESPESAS', ?, 'CONVERSAO')`).bind(crypto.randomUUID(), request.id, rateioId)) : []),
      ])
      return { id: request.id, lancamento_id: request.id, movimentacao_id: null, rateio_ids: rateio.rateio_ids ?? [], idempotent: false }
    }

    // Os demais fluxos mantêm seus destinos financeiros próprios.
    const lancamento = request.tipo === 'cliente' && handlers.createDirectExternalExpense
      ? await handlers.createDirectExternalExpense(db, comando, userId, { internal: true })
      : await handlers.createExpense(db, comando, userId, { internal: true })
    const lancamentoId = String(lancamento.lancamento_id ?? lancamento.id)

    let reimbursement: Row | null = null
    if (request.tipo === 'reembolso' && handlers.createReimbursement && !ehHolding && !noRelatorio) {
      reimbursement = await handlers.createReimbursement(db, {
      idempotency_key: `reembolso:${request.id}`,
      lancamento_origem_id: lancamentoId,
      lancamento_id: lancamentoId,
      descricao: request.descricao,
      valor_centavos: valorCentavos,
      valor_total_despesa_centavos: totalDespesaCentavos,
      cotista_pagador_id: pagador,
      data: request.data_despesa,
      data_vencimento: request.vencimento,
      aeronave_id: request.aeronave_id || titular?.aeronave_id,
      cotista_aeronave_id: cotistaAeronaveId,
      categoria_id: request.categoria_id,
      categoria_cliente_id: request.categoria_cliente_id,
      categoria_nome: request.categoria_nome,
      fornecedor_id: request.fornecedor_id,
      fornecedor: request.fornecedor,
      colaborador_id: request.colaborador_id,
      rateio_linhas: linhas,
      anexos_json: anexos,
      tipo_rateio: request.tipo_rateio,
      periodicidade: request.periodicidade,
      subcategoria_1: request.subcategoria_1,
      subcategoria_2: request.subcategoria_2,
      subcategoria_3: request.subcategoria_3,
      subcategoria_4: request.subcategoria_4,
      }, userId, { internal: true })
    }
    const destinoTipo = ehHolding ? 'MOVIMENTO_HOLDING' : 'LANCAMENTO'
    await db.batch([
      db.prepare('UPDATE envio_despesas SET lancamento_id = ?, movimentacao_id = ?, movimentos_holding_id = ?, status = ? WHERE id = ? AND status = ? AND lancamento_id IS NULL').bind(ehHolding ? null : lancamentoId, lancamentoId, ehHolding ? lancamentoId : null, 'CONVERTIDO', request.id, 'PROCESSANDO'),
      db.prepare(`INSERT OR IGNORE INTO financeiro_vinculos (id, origem_tipo, origem_id, destino_tipo, destino_id, tipo_vinculo) VALUES (?, 'ENVIO_DESPESA', ?, ?, ?, 'CONVERSAO')`).bind(crypto.randomUUID(), request.id, destinoTipo, lancamentoId),
    ])
    return { id: request.id, lancamento_id: ehHolding ? null : lancamentoId, movimentacao_id: lancamentoId, reimbursement, idempotent: false }
  } catch (error) {
    await db.prepare('UPDATE envio_despesas SET status = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ? AND status = ? AND lancamento_id IS NULL AND movimentacao_id IS NULL').bind(previousStatus, request.id, 'PROCESSANDO').run().catch(() => undefined)
    throw error
  }
}
