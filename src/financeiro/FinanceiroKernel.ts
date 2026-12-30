type Row = Record<string, unknown>
type Database = D1Database
const OPTIONAL_SCHEMA_COLUMNS = new Set(['numero_nf', 'numero_recibo', 'numero_boleto', 'numero_doc', 'numero_demonstrativo'])

import { parcelasDoRateio, registrarParcela } from './baixasRateio'
import { dateValue, isIsoDate, nullableText, text, uuid } from '../lib/strings'
import { mensagemFinanceiraStatements } from './financeiroNotifications'
import { usuarioPodeDarBaixaDireta } from './financeiroAuth'
import { categoriaClienteVinculadaShare, categoriaExigePeriodicidade, resolverCategoriaCliente } from './categoriaClienteSubcategorias'
import {
  allocateReceiptNumber,
  createReceiptAllocations,
  createReceiptRecord,
  updateReceiptStatus,
  validateReceiptCommand,
} from './reciboAgents'

export type FinanceOperation = 'DESPESA' | 'RECEITA' | 'REEMBOLSO'
export type FinanceFlow = 'ENTRADA' | 'SAIDA'
export type CotistaKind = 'CLIENTE' | 'HOLDING'
const FORNECEDOR_SHARE_ID = '3821d2f9-fe3c-4457-be1c-7b9fb5e45f77'
const CATEGORIA_TAXAS_AEROPORTUARIAS_ID = '75865fb8-fda6-4072-adc1-7b8c075e02d8'

function receiptDocumentNumberFields(categoryId: unknown, documentNumber: unknown): Row {
  const number = nullableText(documentNumber)
  if (!number) return {}
  return nullableText(categoryId) === CATEGORIA_TAXAS_AEROPORTUARIAS_ID
    ? { numero_demonstrativo: number }
    : { numero_doc: number }
}

/**
 * Modos de um reembolso, definidos pela comparação entre o valor do recibo e o
 * valor total da despesa:
 * - RESPONSAVEL_UNICO: um cotista com 100% da despesa; os demais não participam.
 * - RESPONSAVEL_COM_BALANCO: recibo = total da despesa com rateio entre vários
 *   cotistas. Um cotista (o pagador) devolve o total à Share e o rateio serve
 *   para o ajuste do balanço entre os cotistas.
 * - PARTE_PROPRIA: recibo < total; cada cotista reembolsa a sua parte, portanto
 *   o rateio já está correto e não há ajuste depois.
 */
export type ReembolsoModo = 'RESPONSAVEL_UNICO' | 'RESPONSAVEL_COM_BALANCO' | 'PARTE_PROPRIA'

export { STATUS_LANCAMENTO } from './statuses'
export const STATUS_CONTA_PAGAR = ['EM_ABERTO', 'EM_ATRASO', 'PAGO', 'CANCELADO'] as const
export const STATUS_CONTA_RECEBER = ['EM_ABERTO', 'EM_ATRASO', 'RECEBIDO', 'PAGO', 'CANCELADO'] as const
export const STATUS_RATEIO = ['EM_ABERTO', 'PAGO', 'CANCELADO'] as const
export const STATUS_REEMBOLSO = ['PENDENTE', 'AGUARDANDO_REEMBOLSO', 'RECEBIDO', 'REEMBOLSADO', 'CANCELADO'] as const
export const STATUS_FILA = ['PENDENTE', 'PROCESSANDO', 'PROCESSADO', 'ERRO'] as const
const FILA_BACKOFF_MINUTOS = [1, 5, 15, 60]

export class FinanceError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status = 400,
  ) {
    super(message)
    this.name = 'FinanceError'
  }
}

const asFlag = (value: unknown): boolean =>
  value === true ||
  value === 1 ||
  ['1', 'true', 'sim', 'yes'].includes(text(value).toLowerCase())

const asPositiveCents = (value: unknown): number => {
  const cents = Number(value)
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new FinanceError(
      'valor_centavos deve ser um inteiro maior que zero',
      'valor_centavos_invalido',
    )
  }
  return cents
}

const asNonNegativeCents = (value: unknown): number => {
  const cents = Number(value)
  if (!Number.isInteger(cents) || cents < 0) {
    throw new FinanceError('valor em centavos inválido', 'valor_centavos_invalido')
  }
  return cents
}

const optionalCents = (value: unknown): number | null =>
  value == null || value === '' ? null : asPositiveCents(value)

async function resolveContaBancariaId(db: Database, value: unknown): Promise<string | null> {
  const informada = nullableText(value)
  if (!informada) return null
  const row = await db.prepare(`
    SELECT id FROM contas_bancarias
    WHERE id = ? OR banco = ? OR (banco || CASE WHEN numero_conta IS NULL OR numero_conta = '' THEN '' ELSE ' - ' || numero_conta END) = ?
    LIMIT 1
  `).bind(informada, informada, informada).first<{ id: string }>()
  return row?.id ?? null
}

const id = (): string => uuid()

const upper = (value: unknown): string => text(value).toUpperCase()

export type EscopoFinanceiro = 'FINANCEIRO' | 'CAIXA_SHARE'

// O escopo é uma decisão do servidor: o formulário nunca controla a fronteira.
function escopoFinanceiro(command: Row): EscopoFinanceiro {
  const tipo = upper(command.tipo)
  const caixa = upper(command.tipo_caixa)
  const origem = upper(command.origem_tipo)
  if (caixa === 'CLIENTE' || caixa === 'HOLDING' || tipo === 'CLIENTE' || tipo === 'REEMBOLSO') return 'FINANCEIRO'
  if (['NF_SAIDA', 'RECIBO_SAIDA', 'RECIBO_COLABORADOR', 'PAGAMENTO_FOLHA', 'DESPESA_EMPRESA', 'SOLICITACAO_COMPRA'].includes(origem)) return 'CAIXA_SHARE'
  return caixa === 'SHARE' ? 'CAIXA_SHARE' : 'FINANCEIRO'
}

// Valores aceitos pelo CHECK de tipo_rateio em rateio_despesas e rateio_hold.
const RATEIO_TYPES: readonly string[] = ['FIXO', 'VARIAVEL_POR_VOO', 'VARIAVEL_POR_HORA', 'VARIAVEL_POR_USO', 'VOO_EMPRESTIMO']
// Nomes usados pelo frontend para "dividir igualmente"; no banco viram FIXO.
const RATEIO_EQUAL_ALIASES: readonly string[] = [
  'TODOS', 'TODOS_COTISTAS', 'TODOS_OS_COTISTAS', 'IGUAL', 'IGUALMENTE',
]

const normalizeRateioType = (value: unknown): string => {
  const typeOriginal = upper(value || 'FIXO').replace(/[\s-]+/g, '_')
  const type = typeOriginal === 'EXTRA' ? 'VOO_EMPRESTIMO' : typeOriginal
  if (RATEIO_EQUAL_ALIASES.includes(type)) return 'FIXO'
  if (!RATEIO_TYPES.includes(type)) {
    throw new FinanceError(`Tipo de rateio inválido: ${type}`, 'tipo_rateio_invalido')
  }
  return type
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000

/** Distribui centavos pelo maior resto, preservando exatamente o total. */
export function allocateCentsByPercentages(amount: number, percentuais: number[]): number[] {
  if (!Number.isInteger(amount) || amount <= 0 || !percentuais.length || percentuais.some((percentual) => !Number.isFinite(percentual) || percentual < 0)) {
    throw new FinanceError('Percentuais do rateio inválidos', 'rateio_percentual_invalido')
  }
  // Normaliza pelos percentuais informados (sem quantizá-los), preservando a
  // precisão real de percentual_sociedade (ex.: 33.333%) até o centavo.
  const somaPercentuais = percentuais.reduce((total, percentual) => total + percentual, 0)
  if (somaPercentuais <= 0) throw new FinanceError('Percentuais do rateio inválidos', 'rateio_percentual_invalido')
  const exatos = percentuais.map((percentual) => amount * percentual / somaPercentuais)
  const valores = exatos.map(Math.floor)
  let restante = amount - valores.reduce((total, valor) => total + valor, 0)
  const ordemDosRestos = exatos.map((exato, index) => ({ index, resto: exato - valores[index] }))
    .sort((a, b) => b.resto - a.resto || a.index - b.index)
  let cursor = 0
  while (restante > 0 && ordemDosRestos.length) {
    valores[ordemDosRestos[cursor % ordemDosRestos.length].index] += 1
    cursor += 1
    restante -= 1
  }
  return valores
}

function parseAnexos(value: unknown): Row[] {
  if (Array.isArray(value)) return value as Row[]
  try {
    const parsed = JSON.parse(String(value || '[]'))
    return Array.isArray(parsed) ? (parsed as Row[]) : []
  } catch {
    return []
  }
}

export function buildDocumentFields(value: unknown, cotistaId?: string | null): Row {
  const anexos = parseAnexos(value).filter((anexo) => {
    const anexoCotista = nullableText(anexo.cotista_id)
    return !cotistaId || !anexoCotista || anexoCotista === cotistaId
  })
  const find = (...tipos: string[]) => anexos.find((anexo) => tipos.includes(text(anexo.tipo).toLowerCase()))
  const nf = find('nf', 'nota', 'nota_fiscal')
  const recibo = find('recibo')
  const boleto = find('boleto')
  const documento = find('comanda', 'doc', 'documento', 'comprovante', 'outro')
  const demonstrativo = find('demonstrativo')
  return {
    numero_nf: nullableText(nf?.numero),
    numero_recibo: nullableText(recibo?.numero),
    numero_boleto: nullableText(boleto?.numero),
    numero_doc: nullableText(documento?.numero),
    numero_demonstrativo: nullableText(demonstrativo?.numero),
    url_nf: nullableText(nf?.url),
    url_recibo: nullableText(recibo?.url),
    url_boleto: nullableText(boleto?.url),
    url_doc: nullableText(documento?.url ?? demonstrativo?.url),
    url_demonstrativo: nullableText(demonstrativo?.url),
    anexos_json: JSON.stringify(anexos),
  }
}

/** Campos que devem permanecer idênticos nos lançamentos espelho de um reembolso. */
function camposLancamentoDerivado(origem: Row | null | undefined, command: Row, userId: string | null): Row {
  const documentos = buildDocumentFields(command.anexos_json)
  const valor = (campo: string) => origem?.[campo] ?? command[campo] ?? documentos[campo] ?? null
  return {
    fornecedores_favoritos_id: valor('fornecedores_favoritos_id') ?? valor('fornecedor_id'),
    fornecedor_nome: valor('fornecedor_nome') ?? valor('fornecedor'),
    categoria_share_id: valor('categoria_share_id'),
    numero_nf: valor('numero_nf'),
    numero_recibo: valor('numero_recibo'),
    numero_boleto: valor('numero_boleto'),
    numero_doc: valor('numero_doc'),
    numero_demonstrativo: valor('numero_demonstrativo'),
    url_nf: valor('url_nf'),
    url_recibo: valor('url_recibo'),
    url_boleto: valor('url_boleto'),
    url_doc: valor('url_doc'),
    url_demonstrativo: valor('url_demonstrativo'),
    escopo_financeiro: valor('escopo_financeiro'),
    tipo_rateio: valor('tipo_rateio'),
    valor_efetivo_baixa_centavos: valor('valor_efetivo_baixa_centavos'),
    registrado_por: valor('registrado_por') ?? userId,
  }
}

async function buscarFornecedor(db: Database, fornecedorId: unknown): Promise<{ id: string; nome_completo: string | null } | null> {
  const idFornecedor = nullableText(fornecedorId)
  return idFornecedor
    ? db.prepare(`SELECT id, nome_completo FROM fornecedores_favoritos WHERE id = ?1
       UNION ALL
       SELECT id, nome_fornecedor AS nome_completo FROM fornecedores_combustivel WHERE id = ?1
       UNION ALL
       SELECT id, COALESCE(NULLIF(TRIM(razao_social), ''), NULLIF(TRIM(empresa), ''), NULLIF(TRIM(nome_contato_responsavel), '')) AS nome_completo FROM agenda_contatos_fornecedores WHERE id = ?1
       LIMIT 1`).bind(idFornecedor).first<{ id: string; nome_completo: string | null }>()
    : null
}

async function resolverFornecedor(
  db: Database,
  fornecedorId: unknown,
  fornecedorNome: unknown,
): Promise<{ id: string; nome_completo: string | null } | null> {
  const idOuNome = nullableText(fornecedorId)
  const nome = nullableText(fornecedorNome) || idOuNome
  if (!idOuNome && !nome) return null
  const existente = await buscarFornecedor(db, idOuNome)
  if (existente) return existente
  const favoritoExistente = nome
    ? await db.prepare(`SELECT id, nome_completo FROM fornecedores_favoritos
         WHERE lower(trim(COALESCE(nome_completo, ''))) = lower(trim(?1))
            OR lower(trim(COALESCE(apelido, ''))) = lower(trim(?1))
         LIMIT 1`).bind(nome).first<{ id: string; nome_completo: string | null }>()
    : null
  if (favoritoExistente) return favoritoExistente
  const novoId = crypto.randomUUID()
  await db.prepare(`INSERT INTO fornecedores_favoritos (id, nome_completo, apelido)
    VALUES (?, ?, ?)`).bind(novoId, nome, nome).run()
  return { id: novoId, nome_completo: nome }
}

async function resolveLancamentoMetadata(db: Database, command: Row): Promise<Row> {
  const fornecedorId = nullableText(command.fornecedor_id ?? command.fornecedores_favoritos_id)
  let fornecedor = await buscarFornecedor(db, fornecedorId)
  if (!fornecedor) {
    // Envios legados podem trazer apenas o nome; reata ao fornecedor já
    // cadastrado (favorito ou combustível) sem criar registro novo.
    const nome = nullableText(command.fornecedor_nome ?? command.fornecedor)
    fornecedor = nome
      ? await db.prepare(`SELECT id, nome_completo FROM fornecedores_favoritos
           WHERE lower(trim(COALESCE(nome_completo, ''))) = lower(trim(?1))
              OR lower(trim(COALESCE(apelido, ''))) = lower(trim(?1))
           LIMIT 1`).bind(nome).first<{ id: string; nome_completo: string | null }>()
        ?? await db.prepare(`SELECT id, nome_fornecedor AS nome_completo FROM fornecedores_combustivel
           WHERE lower(trim(nome_fornecedor)) = lower(trim(?1))
           LIMIT 1`).bind(nome).first<{ id: string; nome_completo: string | null }>()
        ?? await db.prepare(`SELECT id, COALESCE(NULLIF(TRIM(razao_social), ''), NULLIF(TRIM(empresa), ''), NULLIF(TRIM(nome_contato_responsavel), '')) AS nome_completo FROM agenda_contatos_fornecedores
           WHERE lower(trim(COALESCE(NULLIF(TRIM(razao_social), ''), NULLIF(TRIM(empresa), ''), NULLIF(TRIM(nome_contato_responsavel), '')))) = lower(trim(?1))
           LIMIT 1`).bind(nome).first<{ id: string; nome_completo: string | null }>()
      : null
  }
  const tipoCaixa = upper(command.tipo_caixa)
  const categoriaId = nullableText(command.categoria_cliente_id ?? command.categoria_id)
  const categoriaTabela = tipoCaixa === 'CLIENTE' || tipoCaixa === 'HOLDING'
    ? 'categoria_movimentacao_cliente'
    : 'categoria_movimentacao_share'
  const categoria = categoriaId
    ? await db.prepare(`SELECT nome FROM ${categoriaTabela} WHERE id = ? LIMIT 1`).bind(categoriaId).first<{ nome: string | null }>()
    : null
  return {
    ...command,
    fornecedor_id: fornecedor?.id ?? (fornecedorId || null),
    fornecedor_nome: fornecedor?.nome_completo
      ? nullableText(fornecedor.nome_completo)
      : nullableText(command.fornecedor_nome ?? command.fornecedor),
    categoria_nome: nullableText(categoria?.nome ?? command.categoria_nome ?? command.categoria),
  }
}

/** A categoria Share é a fonte de verdade do nome e do grupo do lançamento. */
export async function resolveShareLancamentoCategory(
  db: Database,
  categoryId: unknown,
): Promise<{ categoria_share_id: string; categoria_nome: string; grupo_categoria: string }> {
  const id = nullableText(categoryId)
  if (!id) throw new FinanceError('Lançamento do caixa Share exige categoria Share', 'categoria_share_obrigatoria')
  const category = await db.prepare(
    'SELECT id, nome, grupo_categoria FROM categoria_movimentacao_share WHERE id = ? LIMIT 1',
  ).bind(id).first<{ id: string; nome: string | null; grupo_categoria: string | null }>()
  if (!category?.id || !nullableText(category.nome)) {
    throw new FinanceError('Categoria Share inválida', 'categoria_share_invalida')
  }
  const group = nullableText(category.grupo_categoria)
  if (!group) throw new FinanceError('Categoria Share sem grupo de classificação', 'grupo_categoria_share_ausente')
  return {
    categoria_share_id: category.id,
    categoria_nome: category.nome!.trim(),
    grupo_categoria: group,
  }
}
type ClientCategoryMetadata = {
  id: string
  nome: string
  subcategoria_1: string | null
  subcategoria_2: string | null
  subcategoria_3: string | null
  subcategoria_4: string | null
}
async function resolveClientCategoryMetadata(
  db: Database,
  categoryId: unknown,
  selection: Row,
  requireSubcategory = true,
): Promise<ClientCategoryMetadata | null> {
  const resultado = await resolverCategoriaCliente(db, categoryId, selection, requireSubcategory)
  if (resultado.erro) {
    if (resultado.erro === 'categoria_cliente_invalida') return null
    throw new FinanceError(
      resultado.erro === 'subcategoria_cliente_obrigatoria' ? 'Selecione uma subcategoria para a categoria cliente escolhida'
        : 'Subcategoria cliente não pertence à categoria selecionada',
      resultado.erro,
    )
  }
  return resultado.categoria
}

/**
 * Decide o modo do reembolso a partir do valor do recibo, do total da despesa
 * e da quantidade de linhas de rateio informadas.
 */
export function resolveReembolsoModo(
  valorCentavos: number,
  totalDespesaCentavos: number | null,
  quantidadeLinhas: number,
): { modo: ReembolsoModo; total: number } {
  const total = totalDespesaCentavos ?? valorCentavos
  if (valorCentavos > total) {
    throw new FinanceError(
      'O valor do recibo não pode ser maior que o valor total da despesa',
      'valor_recibo_maior_que_total',
    )
  }
  if (valorCentavos < total) return { modo: 'PARTE_PROPRIA', total }
  return { modo: quantidadeLinhas > 1 ? 'RESPONSAVEL_COM_BALANCO' : 'RESPONSAVEL_UNICO', total }
}

type SchemaCache = Map<string, Set<string>>
type CachedSchema = { schema: SchemaCache; expiresAt: number }
const SCHEMA_CACHE_TTL_MS = 60_000
const schemaCacheByDatabase = new WeakMap<object, CachedSchema>()

export async function loadSchema(db: Database): Promise<SchemaCache> {
  const cached = schemaCacheByDatabase.get(db as unknown as object)
  if (cached && cached.expiresAt > Date.now()) return cached.schema
  const tables = [
    'lancamentos',
    'abastecimentos',
    'lancamentos_diario_bordo',
    'relatorio_despesa_viagem',
    'contas_apagar',
    'contas_areceber',
    'rateio_despesas',
    'rateio_hold',
    'movimentos_holding',
    'reembolsos',
    'auditoria_financeira',
    'financeiro_vinculos',
    'financeiro_fila',
    'financeiro_baixa_revisoes',
    'envio_despesas',
    'recibos',
    'recibos_saida',
    'notas_fiscais_saida',
    'recibo_rateio',
    'sequencia_numeros_recibos',
    'cotista_aeronave',
    'cliente',
    'hold_socios',
    'holdings',
  ]

  const schema: SchemaCache = new Map()
  for (const table of tables) {
    const result = await db
      .prepare(`SELECT name FROM pragma_table_info('${table}')`)
      .all<{ name: string }>()

    schema.set(
      table,
      new Set((result.results || []).map((column) => String(column.name))),
    )
  }
  schemaCacheByDatabase.set(db as unknown as object, { schema, expiresAt: Date.now() + SCHEMA_CACHE_TTL_MS })
  return schema
}

function requireTable(
  schema: SchemaCache,
  table: string,
  columns: string[] = [],
): void {
  const available = schema.get(table)
  if (!available) {
    throw new FinanceError(
      `Tabela financeira ausente: ${table}`,
      'schema_tabela_ausente',
      500,
    )
  }

  const missing = columns.filter((column) => !available.has(column))
  if (missing.length) {
    throw new FinanceError(
      `Colunas ausentes em ${table}: ${missing.join(', ')}`,
      'schema_coluna_ausente',
      500,
    )
  }
}

export async function validateFinanceSchema(db: Database): Promise<void> {
  const schema = await loadSchema(db)

  requireTable(schema, 'lancamentos', ['id', 'descricao', 'fluxo', 'valor_centavos', 'status'])
  requireTable(schema, 'contas_apagar', ['id', 'lancamentos_id', 'valor_centavos', 'status'])
  requireTable(schema, 'contas_areceber', ['id', 'valor_centavos', 'status'])
  requireTable(schema, 'rateio_despesas', ['id', 'lancamento_id', 'status', 'baixas_json'])
  requireTable(schema, 'rateio_hold', ['id', 'socio_id', 'baixas_json'])
  if (!schema.get('rateio_hold')?.has('movimento_id') && !schema.get('rateio_hold')?.has('movimento_holding_id')) {
    throw new FinanceError('Coluna de movimento ausente em rateio_hold', 'schema_coluna_ausente', 500)
  }
  requireTable(schema, 'movimentos_holding', ['id'])
  requireTable(schema, 'reembolsos', ['id', 'lancamento_origem_id', 'lancamento_cliente_id'])
  requireTable(schema, 'auditoria_financeira', ['id'])
  requireTable(schema, 'financeiro_vinculos', ['id', 'origem_tipo', 'origem_id', 'destino_tipo', 'destino_id', 'tipo_vinculo'])
  requireTable(schema, 'financeiro_fila', ['id', 'operacao', 'payload_json', 'status', 'processando_em'])
}

const FRONTEND_CONTRACT_FIELDS = new Set([
  'idempotency_key', 'idempotencyKey', 'reference_id', 'valor_centavos', 'valorCentavos', 'codigo_cliente',
  'tipo_recibo', 'rateado', 'recibo_id',
  'descricao', 'descricao_servico', 'fluxo', 'data', 'data_emissao', 'data_vencimento',
  'vencimento', 'aeronave_id', 'cotista_aeronave_id', 'cotista_id', 'socio_id', 'holding_id',
  'categoria_id', 'categoria_nome', 'categoria', 'categoria_cliente_id', 'categoria_cliente_nome', 'categoria_despesa_id', 'categoria_despesa_subcategoria',
  'grupo_categoria_cliente', 'fornecedor_id', 'fornecedor', 'fornecedor_nome', 'numero_doc',
  'fornecedores_favoritos_id', 'recibos_saida_id', 'origem_tipo', 'origem_id', 'periodicidade', 'tipo_caixa',
  'cliente_id', 'recebedor_id', 'recebedor_nome', 'recebedor_cpf', 'recebedor_endereco', 'recebedor_cidade', 'recebedor_uf',
  'pagador_tipo', 'pagador_id', 'categoria_movimentacao_id', 'categoria_nome_manual', 'natureza_despesa', 'anexo_id', 'numero_documento_anexo',
  'forma_pagamento', 'conta_bancaria_id', 'data_pagamento', 'comprovante_url', 'observacoes', 'numero_recibo', 'numero_boleto', 'numero_demonstrativo', 'url_recibo', 'pago_diretamente', 'pagoDiretamente',
  'pago_por', 'rateio_linhas', 'rateios', 'tipo_rateio', 'reembolsavel', 'colaborador_id',
  'lancamento_id', 'lancamento_origem_id', 'motivo', 'valor', 'operacao', 'payload', 'criar_lancamento_cliente',
  'modo_lancamento', 'tipo_movimento_hold', 'grupo_categoria', 'numero_nf', 'url_nf', 'subcategoria_1',
  'subcategoria_2', 'subcategoria_3', 'subcategoria_4', 'data_competencia_demonstrativo',
  // Regra de reembolso/rateio: total da despesa e cotista que pagou/devolve.
  'valor_total_despesa_centavos', 'cotista_pagador_id', 'origem_tipo_conta',
])

function validateFrontendContract(body: Row): void {
  const unknown = Object.keys(body).filter((field) => !FRONTEND_CONTRACT_FIELDS.has(field))
  if (unknown.length) {
    throw new FinanceError(
      `Campos desconhecidos ou incompatíveis: ${unknown.join(', ')}`,
      'contrato_campo_desconhecido',
    )
  }
}

type NormalizeOptions = {
  internal?: boolean
}

function addKnownColumns(
  schema: SchemaCache,
  table: string,
  values: Row,
  required: string[] = [],
): { columns: string[]; values: unknown[] } {
  const available = schema.get(table)
  if (!available) {
    throw new FinanceError(
      `Tabela financeira ausente: ${table}`,
      'schema_tabela_ausente',
      500,
    )
  }

  for (const requiredColumn of required) {
    if (!available.has(requiredColumn)) {
      throw new FinanceError(
        `Coluna obrigatória ausente em ${table}: ${requiredColumn}`,
        'schema_coluna_ausente',
        500,
      )
    }
  }

  const incompatible = Object.keys(values).filter((column) => !available.has(column) && !OPTIONAL_SCHEMA_COLUMNS.has(column))
  if (incompatible.length) {
    throw new FinanceError(
      `Colunas incompatíveis em ${table}: ${incompatible.join(', ')}`,
      'schema_coluna_incompativel',
      500,
    )
  }

  const entries = Object.entries(values).filter(
    ([column, value]) => available.has(column) && value !== undefined,
  )

  for (const requiredColumn of required) {
    const entry = entries.find(([column]) => column === requiredColumn)
    if (!entry || entry[1] === null || entry[1] === '') {
      throw new FinanceError(
        `Valor obrigatório ausente: ${table}.${requiredColumn}`,
        'campo_obrigatorio_ausente',
      )
    }
  }

  if (!entries.length) {
    throw new FinanceError(
      `Nenhuma coluna válida para ${table}`,
      'schema_incompativel',
      500,
    )
  }

  return {
    columns: entries.map(([column]) => column),
    values: entries.map(([, value]) => value),
  }
}

export function holdingMovementColumn(schema: SchemaCache): 'movimento_id' | 'movimento_holding_id' {
  if (schema.get('rateio_hold')?.has('movimento_id')) return 'movimento_id'
  return 'movimento_holding_id'
}

export function insertStatement(
  db: Database,
  schema: SchemaCache,
  table: string,
  values: Row,
  required: string[] = [],
): D1PreparedStatement {
  const prepared = addKnownColumns(schema, table, values, required)
  const placeholders = prepared.columns.map(() => '?').join(', ')
  return db
    .prepare(
      `INSERT INTO ${table} (${prepared.columns.join(', ')}) VALUES (${placeholders})`,
    )
    .bind(...prepared.values)
}

function updateStatement(
  db: Database,
  schema: SchemaCache,
  table: string,
  values: Row,
  where: string,
  whereValues: unknown[],
): D1PreparedStatement {
  const available = schema.get(table)
  if (!available) {
    throw new FinanceError(
      `Tabela financeira ausente: ${table}`,
      'schema_tabela_ausente',
      500,
    )
  }

  const incompatible = Object.keys(values).filter((column) => !available.has(column))
  if (incompatible.length) {
    throw new FinanceError(
      `Colunas incompatíveis em ${table}: ${incompatible.join(', ')}`,
      'schema_coluna_incompativel',
      500,
    )
  }

  const entries = Object.entries(values).filter(
    ([column, value]) => available.has(column) && value !== undefined,
  )
  if (!entries.length) {
    throw new FinanceError(
      `Nenhuma coluna válida para atualização em ${table}`,
      'schema_incompativel',
      500,
    )
  }

  const assignments = entries.map(([column]) => `${column} = ?`).join(', ')
  return db
    .prepare(`UPDATE ${table} SET ${assignments} WHERE ${where}`)
    .bind(...entries.map(([, value]) => value), ...whereValues)
}

function idempotencyKey(body: Row): string | null {
  return nullableText(
    body.idempotency_key ?? body.idempotencyKey ?? body.reference_id,
  )
}

function normalizeCommand(body: Row, userId: string | null, options: NormalizeOptions = {}): Row {
  if (!options.internal) validateFrontendContract(body)
  const valorCentavos = asPositiveCents(
    body.valor_centavos ?? body.valorCentavos,
  )
  const descricao = text(body.descricao ?? body.descricao_servico)
  if (!descricao) {
    throw new FinanceError('Descrição obrigatória', 'descricao_obrigatoria')
  }

  const fluxo = upper(body.fluxo || 'SAIDA') as FinanceFlow
  if (!['ENTRADA', 'SAIDA'].includes(fluxo)) {
    throw new FinanceError('Fluxo inválido', 'fluxo_invalido')
  }
  const dataEmissaoInformada = nullableText(body.data_emissao ?? body.data)
  if (!dataEmissaoInformada) {
    throw new FinanceError('Data de emissão obrigatória', 'data_emissao_obrigatoria')
  }
  if (!isIsoDate(dataEmissaoInformada)) {
    throw new FinanceError('Data de emissão inválida', 'data_emissao_invalida')
  }

  const firstLine = (
    Array.isArray(body.rateio_linhas) ? body.rateio_linhas[0]
      : Array.isArray(body.rateios) ? body.rateios[0]
        : null
  ) as Row | null

  return {
    ...body,
    idempotency_key: idempotencyKey(body),
    valor_centavos: valorCentavos,
    descricao,
    fluxo,
    data: dateValue(dataEmissaoInformada),
    data_emissao: dateValue(dataEmissaoInformada),
    data_vencimento: nullableText(body.data_vencimento ?? body.vencimento),
    aeronave_id: nullableText(body.aeronave_id),
    cotista_aeronave_id: nullableText(
      body.cotista_aeronave_id ?? body.cotista_id ??
      firstLine?.cotista_id ?? firstLine?.cotista_aeronave_id ?? firstLine?.id,
    ),
    socio_id: nullableText(body.socio_id),
    holding_id: nullableText(body.holding_id),
    fornecedor_id: nullableText(body.fornecedor_id ?? body.fornecedores_favoritos_id),
    fornecedor_nome: nullableText(body.fornecedor_nome ?? body.fornecedor),
    periodicidade: nullableText(body.periodicidade),
    criado_por: userId,
  }
}

async function findExistingByIdempotency(
  db: Database,
  schema: SchemaCache,
  key: string | null,
): Promise<Row | null> {
  if (!key) return null

  for (const table of [
    'lancamentos',
    'movimentos_holding',
    'contas_apagar',
    'contas_areceber',
    'reembolsos',
  ]) {
    if (!schema.get(table)?.has('idempotency_key')) continue
    const row = await db
      .prepare(`SELECT * FROM ${table} WHERE idempotency_key = ? LIMIT 1`)
      .bind(key)
      .first<Row>()
    if (row) return { ...row, idempotent: true }
  }

  // movimentos_holding não tem coluna idempotency_key: a chave fica em
  // financeiro_vinculos (origem IDEMPOTENCY_KEY -> MOVIMENTO_HOLDING).
  const link = await db
    .prepare(
      `SELECT destino_id FROM financeiro_vinculos
        WHERE origem_tipo = 'IDEMPOTENCY_KEY' AND origem_id = ? AND destino_tipo = 'MOVIMENTO_HOLDING'
        LIMIT 1`,
    )
    .bind(key)
    .first<{ destino_id: string }>()
    .catch(() => null)
  if (link?.destino_id) {
    const movimento = await db
      .prepare('SELECT * FROM movimentos_holding WHERE id = ?')
      .bind(link.destino_id)
      .first<Row>()
    if (movimento) return { ...movimento, movimento_holding_id: movimento.id, idempotent: true }
  }

  const envioLink = await db.prepare(`SELECT destino_id FROM financeiro_vinculos
    WHERE origem_tipo='IDEMPOTENCY_KEY' AND origem_id=?
      AND destino_tipo='ENVIO_DESPESA' AND tipo_vinculo='IDEMPOTENCIA' LIMIT 1`)
    .bind(key).first<{ destino_id: string }>()
  if (envioLink) {
    const envio = await db.prepare('SELECT * FROM envio_despesas WHERE id=?')
      .bind(envioLink.destino_id).first<Row>()
    if (envio) {
      const rateios = await db.prepare(`SELECT id FROM rateio_despesas WHERE lancamento_id=?
        UNION ALL SELECT id FROM rateio_hold WHERE origem_tipo='ENVIO_DESPESA' AND origem_id=?`)
        .bind(envioLink.destino_id, envioLink.destino_id).all<Row>()
      return { id: envioLink.destino_id, envio_id: envioLink.destino_id, lancamento_id: envio.lancamento_id ?? null,
        movimento_holding_id: envio.movimentos_holding_id ?? null, rateio_ids: (rateios.results || []).map(r => r.id),
        conta_pagar_id: null, status: 'PAGO', idempotent: true }
    }
  }

  return null
}

type CotistaContext = {
  kind: CotistaKind
  cotistaAeronaveId: string
  aeronaveId: string | null
  clienteId: string | null
  socioId: string | null
  holdingId: string | null
  nome: string | null
  percentualSociedade: number | null
}

async function resolveCotista(
  db: Database,
  command: Row,
): Promise<CotistaContext | null> {
  const cotistaId = nullableText(command.cotista_aeronave_id)
  const socioId = nullableText(command.socio_id)
  if (!cotistaId && !socioId) return null

  const row = await db
    .prepare(
      `SELECT ca.id AS cotista_aeronave_id,
              ca.aeronave_id,
              ca.cliente_id,
              ca.socio_id,
              ca.percentual_sociedade,
              hs.holding_id,
              COALESCE(cl.razao_social, hs.nome, ca.codigo_cliente) AS nome
         FROM cotista_aeronave ca
         LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
         LEFT JOIN cliente cl ON cl.id = ca.cliente_id
        WHERE COALESCE(ca.status, 'ativo') <> 'inativo'
          AND ((? <> '' AND ca.id = ?) OR (? <> '' AND ca.socio_id = ?))`,
    )
    .bind(cotistaId || '', cotistaId || '', socioId || '', socioId || '')
    .first<Row>()

  if (!row) {
    throw new FinanceError(
      'Cotista da aeronave não encontrado',
      'cotista_nao_encontrado',
      404,
    )
  }

  const isHolding = Boolean(row.socio_id)
  return {
    kind: isHolding ? 'HOLDING' : 'CLIENTE',
    cotistaAeronaveId: String(row.cotista_aeronave_id),
    aeronaveId: nullableText(row.aeronave_id),
    clienteId: nullableText(row.cliente_id),
    socioId: nullableText(row.socio_id),
    holdingId: nullableText(row.holding_id),
    nome: nullableText(row.nome),
    percentualSociedade: row.percentual_sociedade != null ? Number(row.percentual_sociedade) : null,
  }
}

type AllocationLine = {
  cotistaId: string
  socioId: string | null
  holdingId: string | null
  percentual: number
  percentualUso?: number
  percentualSociedade: number
  valorCentavos: number
  pagoPor: string | null
  pagoDiretamente: boolean
  // Valor efetivamente pago atribuído a esta linha (base do ajuste de balanço).
  valorPagoRealCentavos: number | null
}

function allocationLines(body: Row): AllocationLine[] {
  if (body.sem_rateio === true) return []

  const supplied = Array.isArray(body.rateio_linhas)
    ? body.rateio_linhas
    : Array.isArray(body.rateios)
      ? body.rateios
      : []

  if (!supplied.length) {
    const cotistaId = nullableText(body.cotista_aeronave_id)
    if (!cotistaId) return []
    return [
      {
        cotistaId,
        socioId: nullableText(body.socio_id),
        holdingId: nullableText(body.holding_id),
        percentual: 100,
        percentualUso: 100,
        percentualSociedade: 100,
        valorCentavos: asPositiveCents(body.valor_centavos),
        pagoPor: nullableText(body.pago_por),
        pagoDiretamente: asFlag(
          body.pago_diretamente ?? body.pagoDiretamente,
        ),
        valorPagoRealCentavos: null,
      },
    ]
  }

  const amount = asPositiveCents(body.valor_centavos)
  const lines: AllocationLine[] = supplied.map((line: Row) => ({
    // Rateios de holding são identificados pelo sócio, enquanto rateios de
    // cliente usam o cotista_aeronave. O mesmo comando atende os dois fluxos.
    cotistaId: text(line.cotista_id ?? line.cotista_aeronave_id ?? line.socio_id),
    socioId: nullableText(line.socio_id),
    holdingId: nullableText(line.holding_id),
    percentual: Number(line.percentual ?? line.percentual_sociedade ?? 0),
    percentualUso: Number(line.percentual_uso ?? line.percentual ?? line.percentual_sociedade ?? 0),
    percentualSociedade: Number(line.percentual_sociedade ?? line.percentual ?? 0),
    valorCentavos: line.valor_centavos != null ? asPositiveCents(line.valor_centavos) : 0,
    pagoPor: nullableText(line.pago_por ?? line.pagoPor),
    pagoDiretamente: asFlag(
      line.pago_diretamente ?? line.pagoDiretamente ?? body.pago_diretamente ?? body.pagoDiretamente,
    ),
    valorPagoRealCentavos:
      line.valor_pago_real_centavos != null ? asNonNegativeCents(line.valor_pago_real_centavos) : null,
  }))

  if (lines.some((line) => !line.cotistaId || !Number.isFinite(line.percentual) || line.percentual < 0)) {
    throw new FinanceError(
      'Todo rateio precisa de cotista',
      'rateio_cotista_obrigatorio',
    )
  }

  const percentualTotal = lines.reduce((sum, line) => sum + line.percentual, 0)
  if (Math.abs(percentualTotal - 100) > 0.01) {
    throw new FinanceError('A soma dos percentuais do rateio deve ser 100%', 'rateio_percentual_invalido')
  }
  const valoresCalculados = allocateCentsByPercentages(amount, lines.map((line) => line.percentual))
  lines.forEach((line, index) => { line.valorCentavos = valoresCalculados[index] })
  const total = lines.reduce((sum, line) => sum + line.valorCentavos, 0)
  if (total !== amount) {
    throw new FinanceError(
      'A soma do rateio deve ser igual ao valor da operação',
      'rateio_total_invalido',
    )
  }

  return lines
}

async function receiptAllocationLines(
  db: Database,
  command: Row,
  input: Row,
): Promise<Row[]> {
  if (Array.isArray(command.rateio_linhas) || Array.isArray(command.rateios)) {
    return (command.rateio_linhas ?? command.rateios) as Row[]
  }

  const tipoRateio = upper(command.tipo_rateio)
  if (!RATEIO_EQUAL_ALIASES.includes(tipoRateio)) {
    return []
  }

  const aeronaveId = text(input.aeronave_id ?? command.aeronave_id)
  if (!aeronaveId) {
    throw new FinanceError('Aeronave obrigatória para rateio', 'rateio_aeronave_obrigatoria')
  }
  const cotistas = await db.prepare(
    "SELECT id, percentual_sociedade FROM cotista_aeronave WHERE aeronave_id = ? AND COALESCE(status, 'ativo') <> 'inativo' ORDER BY id",
  ).bind(aeronaveId).all<{ id: string; percentual_sociedade: number | null }>()
  const ids = cotistas.results ?? []
  if (!ids.length) {
    throw new FinanceError('Nenhum cotista encontrado para a aeronave', 'rateio_cotistas_invalidos')
  }

  const amount = asPositiveCents(input.valor_centavos)
  const percentual = 100 / ids.length
  const valores = allocateCentsByPercentages(amount, ids.map(() => percentual))
  return ids.map(({ id: cotistaId, percentual_sociedade }, index) => ({
    cotista_id: cotistaId,
    percentual: round3(percentual),
    percentual_sociedade: percentual_sociedade == null ? null : Number(percentual_sociedade),
    valor_centavos: valores[index],
  }))
}

function linhasRateioPagasPelaEmpresa(linhas: Row[]): Row[] {
  return linhas.map((linha) => ({
    ...linha,
    pago_por: null,
    pago_diretamente: false,
    valor_pago_real_centavos: 0,
  }))
}

async function validateAllocationLines(
  db: Database,
  command: Row,
  lines: AllocationLine[],
  amount: number,
): Promise<void> {
  if (!lines.length) return
  if (!nullableText(command.aeronave_id)) {
    throw new FinanceError('Aeronave obrigatória para rateio', 'rateio_aeronave_obrigatoria')
  }
  const ids = [...new Set(lines.map((line) => line.cotistaId))]
  const placeholders = ids.map(() => '?').join(', ')
  const rows = await db.prepare(
    `SELECT id FROM cotista_aeronave WHERE id IN (${placeholders}) AND aeronave_id = ? AND COALESCE(status, 'ativo') <> 'inativo'`,
  ).bind(...ids, command.aeronave_id).all<{ id: string }>()
  if ((rows.results || []).length !== ids.length) {
    throw new FinanceError('Todos os cotistas do rateio devem pertencer à aeronave', 'rateio_cotistas_invalidos')
  }
  const percentual = lines.reduce((sum, line) => sum + line.percentual, 0)
  if (Math.abs(percentual - 100) > 0.01) {
    throw new FinanceError('A soma dos percentuais do rateio deve ser 100%', 'rateio_percentual_invalido')
  }
  const total = lines.reduce((sum, line) => sum + line.valorCentavos, 0)
  if (total !== amount) {
    throw new FinanceError('A soma dos valores do rateio deve ser igual ao valor da operação', 'rateio_valor_invalido')
  }
}

function auditStatement(
  db: Database,
  schema: SchemaCache,
  entity: string,
  entityId: string,
  operation: string,
  userId: string | null,
  oldValue: number | null,
  newValue: number | null,
  reason: string | null,
  key: string | null,
): D1PreparedStatement {
  return insertStatement(
    db,
    schema,
    'auditoria_financeira',
    {
      id: id(),
      entidade: entity,
      entidade_id: entityId,
      operacao: operation,
      valor_anterior_centavos: oldValue,
      valor_novo_centavos: newValue,
      usuario_id: userId,
      motivo: reason,
      idempotency_key: key,
    },
    ['id', 'entidade', 'entidade_id', 'operacao'],
  )
}

function linkStatement(
  db: Database,
  schema: SchemaCache,
  origemTipo: string,
  origemId: string,
  destinoTipo: string,
  destinoId: string,
  tipoVinculo: string,
  _userId: string | null,
): D1PreparedStatement {
  requireTable(schema, 'financeiro_vinculos', ['id', 'origem_tipo', 'origem_id', 'destino_tipo', 'destino_id', 'tipo_vinculo'])
  return db.prepare(
    `INSERT OR IGNORE INTO financeiro_vinculos
       (id, origem_tipo, origem_id, destino_tipo, destino_id, tipo_vinculo)
      VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(id(), origemTipo, origemId, destinoTipo, destinoId, tipoVinculo)
}

async function linkedAbastecimentoId(db: Database, receiptId: string): Promise<string | null> {
  const row = await db.prepare(`
    SELECT destino_id FROM financeiro_vinculos
     WHERE origem_tipo = 'RECIBO'
       AND origem_id = ?
       AND destino_tipo = 'ABASTECIMENTO'
       AND tipo_vinculo = 'RECIBO_ABASTECIMENTO'
     LIMIT 1
  `).bind(receiptId).first<{ destino_id: string }>()
  return row?.destino_id ?? null
}

function clientAllocationStatements(
  db: Database,
  schema: SchemaCache,
  command: Row,
  lancamentoId: string | null,
  lines: AllocationLine[],
  userId: string | null,
  rateioIds?: string[],
): D1PreparedStatement[] {
  const amount = asPositiveCents(command.valor_centavos)
  // Total da despesa: pode ser maior que o valor lançado quando o recibo cobre
  // apenas a parte de um cotista.
  const totalDespesa = optionalCents(command.valor_total_despesa_centavos) ?? amount
  const anexos = parseAnexos(command.anexos_json)
  return lines.map((line, index) => {
    const rateioId = rateioIds?.[index] ?? id()
    const anexosDaLinha = anexos.filter((anexo) => !anexo.cotista_id || anexo.cotista_id === line.cotistaId)
    const rateioValues: Row = {
      id: rateioId,
      lancamento_id: lancamentoId,
      cotista_id: line.cotistaId,
      aeronave_id: command.aeronave_id,
      data_emissao: dateValue(command.data_emissao ?? command.data),
      data_vencimento: nullableText(command.data_vencimento ?? command.vencimento),
      periodicidade: nullableText(command.periodicidade),
      categoria_id: nullableText(command.categoria_cliente_id ?? command.categoria_id ?? command.categoria_movimentacao_id),
      categoria_nome: nullableText(command.categoria_nome ?? command.categoria),
      subcategoria_1: nullableText(command.subcategoria_1),
      subcategoria_2: nullableText(command.subcategoria_2),
      subcategoria_3: nullableText(command.subcategoria_3),
      subcategoria_4: nullableText(command.subcategoria_4),
      fornecedor_id: nullableText(command.fornecedor_id),
      tipo_rateio: normalizeRateioType(command.tipo_rateio),
      percentual_sociedade: line.percentualSociedade,
      percentual_uso: line.percentualUso ?? line.percentual,
      valor_total_centavos: totalDespesa,
      valor_rateado_centavos: line.valorCentavos,
      valor_pago_real_centavos: line.valorPagoRealCentavos ?? (line.pagoDiretamente ? line.valorCentavos : 0),
      pago_por: line.pagoPor || (line.pagoDiretamente ? line.cotistaId : null),
      pago_diretamente: line.pagoDiretamente ? 1 : 0,
      status: command.deferir_baixa_rateio === true
        ? 'EM_ABERTO'
        : line.pagoDiretamente ? 'PAGO_DIRETAMENTE' : 'EM_ABERTO',
      data_pagamento: line.pagoDiretamente ? dateValue(command.data_pagamento ?? command.data) : null,
      email_enviado_em: nullableText(command.email_enviado_em),
      descricao_despesa: command.descricao,
      observacoes: nullableText(command.observacoes),
      origem_id: nullableText(command.recibo_id),
      origem_tipo: nullableText(command.recibo_id) ? 'RECIBO' : null,
      numero_recibo: nullableText(command.numero_recibo),
      url_recibo: nullableText(command.url_recibo),
      ...buildDocumentFields(anexosDaLinha, line.cotistaId),
      criado_por: userId,
    }
    const available = schema.get('rateio_despesas')
    const compatibleRateioValues = Object.fromEntries(
      Object.entries(rateioValues).filter(([column]) => available?.has(column)),
    )
    return insertStatement(
      db,
      schema,
      'rateio_despesas',
      compatibleRateioValues,
      ['id', 'cotista_id', 'aeronave_id'],
    )
  })
}

// Apenas operações que movimentam caixa materializam um lançamento; nos demais envios, a referência identifica o grupo de rateios.
// O comprovante de pagamento fica separado dos documentos originais da despesa.
async function movimentoDoEnvio(db: Database, schema: SchemaCache, envioId: string, command: Row,
  userId: string | null, pago: boolean, holding?: CotistaContext | null) {
  const tabela = holding ? 'movimentos_holding' : 'lancamentos'
  const fornecedor = command.fornecedor_id
    ? await db.prepare('SELECT id FROM fornecedores_favoritos WHERE id = ?').bind(command.fornecedor_id).first<Row>()
    : null
  const categoria = nullableText(command.categoria_cliente_id ?? command.categoria_id)
  const campos = {
    ...buildDocumentFields(command.anexos_json),
    id: envioId, aeronave_id: command.aeronave_id, descricao: command.descricao,
    data_emissao: command.data, data_vencimento: command.data_vencimento,
    valor_centavos: command.valor_centavos, fluxo: 'SAIDA', tipo_caixa: holding ? 'HOLD' : 'CLIENTE',
    periodicidade: command.periodicidade, tipo_rateio: normalizeRateioType(command.tipo_rateio),
    categoria_nome: command.categoria_nome, fornecedor_nome: command.fornecedor_nome,
    subcategoria_1: command.subcategoria_1, subcategoria_2: command.subcategoria_2,
    subcategoria_3: command.subcategoria_3, subcategoria_4: command.subcategoria_4,
    status: pago ? 'PAGO' : 'EM_ABERTO', pago_diretamente: pago ? 1 : 0,
    data_pagamento: pago ? dateValue(command.data_pagamento ?? command.data) : null,
    comprovante_url: pago ? command.comprovante_url : null, forma_pagamento: pago ? command.forma_pagamento : null,
    criado_por: userId, observacoes: command.observacoes, escopo_financeiro: escopoFinanceiro(command),
    ...(command.colaborador_id ? { colaborador_id: command.colaborador_id } : {}),
    abastecimentos_id: command.abastecimentos_id, numero_voo: command.numero_voo,
    ...(command.numero_recibo ? { numero_recibo: command.numero_recibo, url_recibo: command.url_recibo } : {}),
    ...(holding ? { holding_id: holding.holdingId, socio_id: holding.socioId, categoria_id: categoria, fornecedor_id: fornecedor?.id }
      : { cotista_aeronave_id: command.cotista_aeronave_id, origem_tipo: 'ENVIO_DESPESA', origem_id: envioId,
          pago_por: pago ? command.cotista_pagador_id ?? command.pago_por : null, categoria_cliente_id: categoria,
          fornecedores_favoritos_id: fornecedor?.id }),
  }
  return insertStatement(db, schema, tabela, Object.fromEntries(Object.entries(campos)
    .filter(([campo]) => schema.get(tabela)?.has(campo))), ['id', 'valor_centavos', 'tipo_caixa', 'fluxo', 'status'])
}

export async function createClientExpenseRateios(
  db: Database,
  body: Row,
  userId: string | null,
  options: NormalizeOptions = {},
): Promise<Row> {
  const sourceId = nullableText(body.lancamento_id)
  if (!sourceId) throw new FinanceError('Envio de despesa obrigatório para o rateio', 'envio_despesa_obrigatorio')
  const schema = await loadSchema(db)
  const command = normalizeCommand({ ...body, tipo_caixa: 'CLIENTE', sem_rateio: false }, userId, options)
  const lines = allocationLines(command)
  if (!lines.length) throw new FinanceError('Despesa de cliente precisa de rateio', 'rateio_obrigatorio')
  const rateioIds = lines.map(() => id())
  const envio = await db.prepare('SELECT id, aeronave_id, tipo, tipo_caixa FROM envio_despesas WHERE id = ?').bind(sourceId).first<Row>()
  if (!envio || envio.aeronave_id !== command.aeronave_id || upper(envio.tipo) !== 'CLIENTE' || upper(envio.tipo_caixa) !== 'CLIENTE') throw new FinanceError('Envio direto inválido para a aeronave', 'envio_despesa_invalido', 409)
  const existentes = await db.prepare('SELECT id FROM rateio_despesas WHERE lancamento_id = ? ORDER BY id').bind(sourceId).all<Row>()
  if (existentes.results.length) return { id: sourceId, lancamento_id: sourceId, rateio_ids: existentes.results.map(r => r.id), idempotent: true }
  const statements = clientAllocationStatements(db, schema, command, sourceId, lines, userId, rateioIds)
  await db.batch(statements)
  return { id: sourceId, lancamento_id: sourceId, rateio_ids: rateioIds, movimentacao_id: null, status: 'EM_ABERTO', idempotent: false }
}

function holdingAllocationStatements(
  db: Database,
  schema: SchemaCache,
  command: Row,
  movimentoId: string | null,
  lines: AllocationLine[],
  userId: string | null,
  rateioIds?: string[],
): D1PreparedStatement[] {
  const amount = asPositiveCents(command.valor_centavos)
  const totalDespesa = optionalCents(command.valor_total_despesa_centavos) ?? amount
  return lines.map((line, index) => {
    if (!line.socioId) {
      throw new FinanceError(
        'Rateio de holding precisa de socio_id',
        'socio_holding_obrigatorio',
      )
    }
    const documentFields = buildDocumentFields(command.anexos_json, line.cotistaId)
    const values: Row = {
      id: rateioIds?.[index] ?? id(),
      [holdingMovementColumn(schema)]: movimentoId,
      aeronave_id: command.aeronave_id,
      socio_id: line.socioId,
      data_emissao: dateValue(command.data_emissao ?? command.data),
      data_vencimento: nullableText(command.data_vencimento ?? command.vencimento),
      periodicidade: nullableText(command.periodicidade),
      // rateio_hold.categoria_id referencia categoria_movimentacao_cliente.
      categoria_id: nullableText(command.categoria_cliente_id ?? command.categoria_id),
      categoria_nome: nullableText(
        command.categoria_nome ?? command.categoria,
      ),
      subcategoria_1: nullableText(command.subcategoria_1),
      subcategoria_2: nullableText(command.subcategoria_2),
      subcategoria_3: nullableText(command.subcategoria_3),
      subcategoria_4: nullableText(command.subcategoria_4),
      tipo_rateio: normalizeRateioType(command.tipo_rateio),
      percentual_sociedade: line.percentualSociedade,
      percentual_uso: line.percentualUso ?? line.percentual,
      valor_total_centavos: totalDespesa,
      valor_rateado_centavos: line.valorCentavos,
      valor_pago_real_centavos:
        line.valorPagoRealCentavos ?? (line.pagoDiretamente ? line.valorCentavos : 0),
      pago_por: line.pagoPor,
      pago_diretamente: line.pagoDiretamente ? 1 : 0,
      status: line.pagoDiretamente ? 'PAGO' : 'EM_ABERTO',
      data_pagamento: line.pagoDiretamente ? dateValue(command.data_pagamento ?? command.data) : null,
      descricao_despesa: command.descricao,
      observacoes: nullableText(command.observacoes),
      origem_id: nullableText(command.origem_id ?? command.recibo_id),
      origem_tipo: nullableText(command.origem_tipo) || (nullableText(command.recibo_id) ? 'RECIBO' : null),
      documento_numero: nullableText(command.numero_nf) ?? nullableText(command.numero_recibo),
      documento_url: nullableText(command.url_nf) ?? nullableText(command.url_recibo),
      numero_voo: nullableText(command.numero_voo),
      ...documentFields,
      numero_nf: nullableText(command.numero_nf) ?? nullableText(documentFields.numero_nf),
      url_nf: nullableText(command.url_nf) ?? nullableText(documentFields.url_nf),
      email_enviado_em: null,
      criado_por: userId,
    }
    const available = schema.get('rateio_hold')
    if (available && !available.has('numero_nf') && nullableText(command.numero_nf) && available.has('documento_numero')) {
      values.documento_numero = nullableText(command.numero_nf)
    }
    if (available && !available.has('url_nf') && nullableText(command.url_nf) && available.has('documento_url')) {
      values.documento_url = nullableText(command.url_nf)
    }
    const compatibleValues = Object.fromEntries(
      Object.entries(values).filter(([column]) => available?.has(column)),
    )
    return insertStatement(
      db,
      schema,
      'rateio_hold',
      compatibleValues,
      ['id', holdingMovementColumn(schema), 'aeronave_id', 'socio_id'],
    )
  })
}

export async function createExpense(
  db: Database,
  body: Row,
  userId: string | null,
  options: NormalizeOptions = {},
): Promise<Row> {
  const schema = await loadSchema(db)
  const command = await resolveLancamentoMetadata(db, normalizeCommand(body, userId, options))
  const escopo = escopoFinanceiro(command)
  const existing = await findExistingByIdempotency(
    db,
    schema,
    String(command.idempotency_key || '') || null,
  )
  if (existing) return existing

  const context = await resolveCotista(db, command)
  const shareCategory = upper(command.tipo_caixa) === 'SHARE'
    ? await resolveShareLancamentoCategory(db, command.categoria_id)
    : null
  let categoriaClienteId = nullableText(command.categoria_cliente_id)
  if (!categoriaClienteId && ['CLIENTE', 'HOLDING'].includes(upper(command.tipo_caixa))) {
    categoriaClienteId = nullableText(command.categoria_id)
  }
  if (!categoriaClienteId && shareCategory) {
    categoriaClienteId = await categoriaClienteVinculadaShare(db, shareCategory.categoria_share_id)
  }
  const categoriaCliente = await resolveClientCategoryMetadata(db, categoriaClienteId, command)
  if (categoriaCliente) {
    command.categoria_cliente_id = categoriaCliente.id
    if (['CLIENTE', 'HOLDING'].includes(upper(command.tipo_caixa))) command.categoria_nome = categoriaCliente.nome
    command.subcategoria_1 = categoriaCliente.subcategoria_1
    command.subcategoria_2 = categoriaCliente.subcategoria_2
    command.subcategoria_3 = categoriaCliente.subcategoria_3
    command.subcategoria_4 = categoriaCliente.subcategoria_4
  }
  if (categoriaExigePeriodicidade(categoriaCliente?.nome ?? shareCategory?.categoria_nome) && !nullableText(command.periodicidade)) {
    throw new FinanceError('Selecione a periodicidade para esta categoria', 'periodicidade_categoria_obrigatoria')
  }
  const rawLines = allocationLines(command)
  const lines = await Promise.all(rawLines.map(async (line) => {
    if (line.socioId) return line
    const row = await db.prepare(`
      SELECT ca.socio_id, hs.holding_id
        FROM cotista_aeronave ca
        LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
       WHERE ca.id = ?
       LIMIT 1
    `).bind(line.cotistaId).first<{ socio_id: string | null; holding_id: string | null }>()
    return row
      ? { ...line, socioId: nullableText(row.socio_id), holdingId: nullableText(row.holding_id) }
      : line
  }))
  const direct = asFlag(
    command.pago_diretamente ?? command.pagoDiretamente,
  )
  const reembolsavel = asFlag(command.reembolsavel)
  const amount = asPositiveCents(command.valor_centavos)
  // A validação por cotista_aeronave é exclusiva do fluxo de cliente. No
  // holding, as linhas são validadas por socio_id em holdingAllocationStatements.
  if (context?.kind !== 'HOLDING') {
    await validateAllocationLines(db, command, lines, amount)
  } else if (lines.length) {
    const socioIds = [...new Set(lines.map((line) => line.socioId).filter(Boolean))] as string[]
    if (!socioIds.length) throw new FinanceError('Rateio de holding precisa de socio_id', 'socio_holding_obrigatorio')
    const placeholders = socioIds.map(() => '?').join(', ')
    const ativos = await db.prepare(`SELECT DISTINCT socio_id FROM cotista_aeronave WHERE socio_id IN (${placeholders}) AND aeronave_id = ? AND COALESCE(status, 'ativo') <> 'inativo'`).bind(...socioIds, command.aeronave_id).all<{ socio_id: string }>()
    if ((ativos.results || []).length !== socioIds.length) throw new FinanceError('Todos os sócios do rateio devem estar ativos na aeronave', 'rateio_cotistas_invalidos')
  }

  if (direct) {
    if (!lines.length) throw new FinanceError('Despesa direta precisa de rateio', 'rateio_obrigatorio')
    const sourceId = nullableText(body.lancamento_id)
    const source = sourceId
      ? await db.prepare('SELECT id, aeronave_id FROM envio_despesas WHERE id=?').bind(sourceId).first<Row>()
      : null
    if (sourceId && (!source || source.aeronave_id !== command.aeronave_id)) {
      throw new FinanceError('Envio de despesa inválido para a aeronave', 'envio_despesa_invalido')
    }
    const envioId = sourceId || id()
    const diretoCommand = { ...command, origem_tipo: 'ENVIO_DESPESA', origem_id: envioId }
    const rateioIds = lines.map(() => id())
    const allocationStatements = context?.kind === 'HOLDING'
      ? holdingAllocationStatements(db, schema, diretoCommand, envioId, lines, userId, rateioIds)
      : clientAllocationStatements(db, schema, diretoCommand, envioId, lines, userId, rateioIds)
    const tabelaRateio = context?.kind === 'HOLDING' ? 'rateio_hold' : 'rateio_despesas'
    const parcelasPagas = lines.flatMap((linha, indice) => {
      const valor = linha.valorPagoRealCentavos ?? (linha.pagoDiretamente ? linha.valorCentavos : 0)
      if (valor === 0) return []
      return [registrarParcela(db, tabelaRateio, {
        id: id(), rateio_id: rateioIds[indice], tipo_pagador: 'COTISTA',
        pagador_cotista_id: linha.pagoPor ?? command.cotista_pagador_id ?? linha.cotistaId,
        valor_centavos: valor, data_pagamento: dateValue(command.data_pagamento ?? command.data),
        comprovante_url: nullableText(command.comprovante_url), forma_pagamento: nullableText(command.forma_pagamento),
        status: 'CONFIRMADO', criado_por: userId,
      })]
    })
    const key = nullableText(command.idempotency_key)
    const statements: D1PreparedStatement[] = [
      ...(source ? [] : [insertStatement(db, schema, 'envio_despesas', {
        id: envioId, tipo: 'cliente', descricao: command.descricao, valor: amount / 100,
        valor_total_despesa: (optionalCents(command.valor_total_despesa_centavos) ?? amount) / 100,
        aeronave_id: command.aeronave_id, data_despesa: dateValue(command.data_emissao ?? command.data),
        vencimento: nullableText(command.data_vencimento ?? command.vencimento),
        tipo_caixa: context?.kind === 'HOLDING' ? 'HOLDING' : 'CLIENTE',
        pago_diretamente: 1, pago_por: nullableText(command.pago_por ?? command.cotista_pagador_id),
        status: 'CONVERTIDO', criado_por: userId, criado_em: new Date().toISOString(),
        categoria_id: nullableText(command.categoria_id), categoria_nome: nullableText(command.categoria_nome),
        categoria_cliente_id: nullableText(command.categoria_cliente_id),
        tipo_rateio: normalizeRateioType(command.tipo_rateio), periodicidade: nullableText(command.periodicidade),
        escopo_financeiro: escopo,
      }, ['id', 'aeronave_id', 'descricao', 'valor'])]),
      ...(context?.kind === 'HOLDING' ? [await movimentoDoEnvio(db, schema, envioId, command, userId, true, context)] : []),
      db.prepare('UPDATE envio_despesas SET lancamento_id = ?, movimentacao_id = ?, movimentos_holding_id = ? WHERE id = ?')
        .bind(context?.kind === 'HOLDING' ? null : envioId, context?.kind === 'HOLDING' ? envioId : null, context?.kind === 'HOLDING' ? envioId : null, envioId),
      ...allocationStatements,
      ...parcelasPagas,
      ...(key ? [db.prepare(`INSERT INTO financeiro_vinculos
        (id,origem_tipo,origem_id,destino_tipo,destino_id,tipo_vinculo)
        VALUES (?,'IDEMPOTENCY_KEY',?,'ENVIO_DESPESA',?,'IDEMPOTENCIA')`).bind(id(),key,envioId)] : []),
      auditStatement(db,schema,'envio_despesas',envioId,'CRIACAO_DESPESA_DIRETA',userId,
        null,amount,nullableText(command.motivo),key),
    ]
    // O índice de idempotência faz a segunda escrita concorrente abortar o batch inteiro.
    await db.batch(statements)
    const result = context?.kind === 'HOLDING'
      ? await db.prepare("SELECT id FROM rateio_hold WHERE origem_tipo='ENVIO_DESPESA' AND origem_id=?").bind(envioId).all<Row>()
      : await db.prepare('SELECT id FROM rateio_despesas WHERE lancamento_id=?').bind(envioId).all<Row>()
    return { id: envioId, envio_id: envioId, lancamento_id: context?.kind === 'HOLDING' ? null : envioId, movimento_holding_id: context?.kind === 'HOLDING' ? envioId : null,
      rateio_ids: (result.results || []).map(r => r.id), conta_pagar_id: null,
      valor_centavos: amount, status: 'PAGO', idempotent: false }
  }

  if (context?.kind === 'HOLDING') {
    if (!lines.length && !text(command.recibo_id)) {
      throw new FinanceError(
        'Despesa de holding precisa de rateio',
        'rateio_holding_obrigatorio',
      )
    }
    const movimentoId = text(command.id) || id()
    const idempotency = nullableText(command.idempotency_key)
    // O envio pode guardar IDs da agenda ou do cadastro de combustível.
    // A FK de movimentos_holding.fornecedor_id aceita somente favoritos;
    // preserve o fornecedor por nome e mantenha o ID original no envio.
    const fornecedorHolding = command.fornecedor_id
      ? await db.prepare('SELECT id FROM fornecedores_favoritos WHERE id = ? LIMIT 1')
        .bind(command.fornecedor_id).first<{ id: string }>()
      : null
    const categoriaHoldingId = nullableText(command.categoria_cliente_id ?? command.categoria_id)
    if (categoriaHoldingId && !await db.prepare('SELECT id FROM categoria_movimentacao_cliente WHERE id = ? LIMIT 1')
      .bind(categoriaHoldingId).first()) {
      throw new FinanceError('A categoria do envio não existe no Caixa Cliente. Revise a categoria no histórico antes de reenviar.', 'categoria_holding_invalida')
    }
    const statements = [
      insertStatement(
        db,
        schema,
        'movimentos_holding',
        {
          id: movimentoId,
          ...buildDocumentFields(command.anexos_json),
          escopo_financeiro: escopo,
          holding_id: context.holdingId,
          socio_id: context.socioId,
          aeronave_id: context.aeronaveId || command.aeronave_id,
          periodicidade: nullableText(command.periodicidade),
          data_emissao: command.data,
          data_vencimento: nullableText(command.data_vencimento),
          data_pagamento: direct ? dateValue(command.data_pagamento ?? command.data) : null,
          descricao: command.descricao,
          abastecimentos_id: nullableText(command.abastecimentos_id),
          fornecedor_nome: nullableText(command.fornecedor_nome ?? command.fornecedor),
          fornecedor_id: fornecedorHolding?.id ?? null,
          // movimentos_holding.categoria_id referencia categoria_movimentacao_cliente.
          categoria_id: categoriaHoldingId,
          categoria_nome: nullableText(
            command.categoria_nome ?? command.categoria,
          ),
          grupo_categoria: nullableText(command.grupo_categoria),
          ...Object.fromEntries(['subcategoria_1', 'subcategoria_2', 'subcategoria_3', 'subcategoria_4', 'numero_voo', 'origem_tipo', 'origem_id']
            .filter((campo) => schema.get('movimentos_holding')?.has(campo))
            .map((campo) => [campo, nullableText(command[campo])])),
          colaborador_id: nullableText(command.colaborador_id),
          fluxo: 'SAIDA',
          tipo_caixa: 'HOLD',
          valor_centavos: amount,
          pago_diretamente: direct ? 1 : 0,
          status: direct ? 'PAGO' : 'EM_ABERTO',
          numero_doc: nullableText(command.numero_doc),
          numero_recibo: nullableText(command.numero_recibo),
          numero_nf: nullableText(command.numero_nf),
          numero_boleto: nullableText(command.numero_boleto),
          numero_demonstrativo: nullableText(command.numero_demonstrativo),
          url_recibo: nullableText(command.url_recibo),
          criado_por: userId,
          observacoes: nullableText(command.observacoes),
        },
        ['id', 'aeronave_id'],
      ),
      ...holdingAllocationStatements(
        db,
        schema,
        { ...command, aeronave_id: context.aeronaveId || command.aeronave_id },
        movimentoId,
        lines,
        userId,
      ),
      ...(idempotency
        ? [linkStatement(db, schema, 'IDEMPOTENCY_KEY', idempotency, 'MOVIMENTO_HOLDING', movimentoId, 'IDEMPOTENCIA', userId)]
        : []),
      auditStatement(
        db,
        schema,
        'movimentos_holding',
        movimentoId,
        'CRIACAO_DESPESA',
        userId,
        null,
        amount,
        nullableText(command.motivo),
        idempotency,
      ),
    ]

    await db.batch(statements)
    return {
      id: movimentoId,
      movimento_holding_id: movimentoId,
      valor_centavos: amount,
      status: direct ? 'PAGO' : 'EM_ABERTO',
      idempotent: false,
    }
  }


  const lancamentoId = text(command.id) || id()
  const ehDespesaCliente = String(command.tipo_caixa || '').toUpperCase() === 'CLIENTE'
  const contaPagarId = ehDespesaCliente ? null : id()
  const status = 'EM_ABERTO'
  const reembolsoAutomatico = reembolsavel && !ehDespesaCliente && !command.colaborador_id
    && (context?.kind === 'CLIENTE' || lines.length > 0)
  const statements = [
    insertStatement(
      db,
      schema,
      'lancamentos',
      {
        id: lancamentoId,
        escopo_financeiro: escopo,
        aeronave_id: command.aeronave_id,
        cotista_aeronave_id: command.cotista_aeronave_id,
        descricao: command.descricao,
        fornecedor_nome: nullableText(command.fornecedor_nome ?? command.fornecedor),
        fornecedores_favoritos_id: nullableText(command.fornecedor_id),
        categoria_share_id: ehDespesaCliente ? null : shareCategory!.categoria_share_id,
        categoria_cliente_id: nullableText(command.categoria_cliente_id ?? (ehDespesaCliente ? command.categoria_id : null)),
        categoria_nome: ehDespesaCliente
          ? nullableText(command.categoria_nome ?? command.categoria ?? 'SEM CATEGORIA')
          : shareCategory!.categoria_nome,
        grupo_categoria: ehDespesaCliente ? 'CAIXA CLIENTE' : shareCategory!.grupo_categoria,
        periodicidade: nullableText(command.periodicidade),
        ...buildDocumentFields(command.anexos_json),
        subcategoria_1: nullableText(command.subcategoria_1),
        subcategoria_2: nullableText(command.subcategoria_2),
        subcategoria_3: nullableText(command.subcategoria_3),
        subcategoria_4: nullableText(command.subcategoria_4),
        fluxo: 'SAIDA',
        tipo_caixa: ehDespesaCliente ? 'CLIENTE' : 'SHARE',
        valor_centavos: amount,
        status,
        data_emissao: command.data,
        data_vencimento: command.data_vencimento,
        numero_doc: nullableText(command.numero_doc),
        numero_recibo: nullableText(command.numero_recibo),
        numero_nf: nullableText(command.numero_nf),
        numero_boleto: nullableText(command.numero_boleto),
        numero_demonstrativo: nullableText(command.numero_demonstrativo),
        url_recibo: nullableText(command.url_recibo),
        pago_diretamente: 0,
        reembolsavel: reembolsavel ? 1 : 0,
        reembolso_quitado: 0,
        origem_tipo: 'DESPESA',
        origem_id: lancamentoId,
        idempotency_key: command.idempotency_key,
        criado_por: userId,
        colaborador_id: nullableText(command.colaborador_id),
        observacoes: nullableText(command.observacoes),
      },
      ['id', 'descricao', 'fluxo', 'valor_centavos'],
    ),
    ...(contaPagarId ? [insertStatement(
      db,
      schema,
      'contas_apagar',
      {
        id: contaPagarId,
        data_vencimento: command.data_vencimento || command.data,
        valor_centavos: amount,
        categoria_id: nullableText(command.categoria_id),
        categoria_nome: nullableText(
          command.categoria_nome ?? command.categoria,
        ),
        colaborador_id: nullableText(command.colaborador_id),
        descricao: command.descricao,
        aeronave_id: command.aeronave_id,
        fornecedor_id: nullableText(command.fornecedor_id),
        cotista_id: command.cotista_aeronave_id,
        lancamentos_id: lancamentoId,
        criado_por: userId,
        // SOLICITACAO_PAGAMENTO / SOLICITACAO_COMPRA marcam contas que não
        // pertencem à lista de Contas a pagar da empresa.
        origem_tipo: nullableText(command.origem_tipo_conta) || 'DESPESA',
        idempotency_key: command.idempotency_key,
        status,
      },
      ['id', 'data_vencimento', 'valor_centavos', 'lancamentos_id'],
    )] : []),
    ...(reembolsoAutomatico ? [] : clientAllocationStatements(
      db,
      schema,
      command,
      lancamentoId,
      lines,
      userId,
    )),
    auditStatement(
      db,
      schema,
      'lancamentos',
      lancamentoId,
      'CRIACAO_DESPESA',
      userId,
      null,
      amount,
      nullableText(command.motivo),
      nullableText(command.idempotency_key),
    ),
  ]

  let reembolsoCriado: Row | null = null
  if (reembolsoAutomatico) {
    const categoriaCliente = await db.prepare('SELECT categoria_cliente_id FROM categoria_movimentacao_share WHERE id = ?')
      .bind(command.categoria_id).first<{ categoria_cliente_id: string | null }>()
    const reembolso = await prepararReembolso(db, schema, {
      ...command,
      categoria_cliente_id: command.categoria_cliente_id ?? categoriaCliente?.categoria_cliente_id,
      idempotency_key: `reembolso-despesa:${lancamentoId}`,
    }, userId, lancamentoId, escopo)
    statements.push(...reembolso.statements)
    reembolsoCriado = reembolso.result
  }
  await db.batch(statements)
  return {
    ...(reembolsoCriado ? { reembolso: reembolsoCriado } : {}),
    id: lancamentoId,
    lancamento_id: lancamentoId,
    contaPagarId,
    valor_centavos: amount,
    status,
    idempotent: false,
  }
}

/**
 * Despesa do caixa do cliente paga diretamente por um cotista, com ajuste de
 * balanço. O cotista pagador fica com valor_pago_real igual ao total pago e os
 * demais ficam com 0 (devendo a parte deles), sem gerar reembolso para a Share.
 * Se houver uma única linha (100% de um cotista), é apenas pagamento direto.
 */
export async function createDirectExternalExpense(
  db: Database,
  body: Row,
  userId: string | null,
  options: NormalizeOptions = {},
): Promise<Row> {
  const lines = allocationLines(normalizeCommand(body, userId, options))
  if (!lines.length) {
    throw new FinanceError('Despesa direta precisa de rateio', 'rateio_obrigatorio')
  }

  if (body.pago_diretamente !== undefined && !asFlag(body.pago_diretamente)) {
    // Despesa ainda em aberto: preserva apenas a programação do pagador
    // (pago_por) para pré-preencher a baixa, sem marcar pagamento realizado.
    const pagadorProgramado = nullableText(body.cotista_pagador_id)
      || nullableText(body.pago_por)
      || nullableText(lines.find((line) => line.pagoPor)?.pagoPor)
    const rateioPendente = lines.map((line) => ({
      cotista_id: line.cotistaId,
      socio_id: line.socioId,
      holding_id: line.holdingId,
      percentual: line.percentual,
      percentual_sociedade: line.percentualSociedade,
      valor_centavos: line.valorCentavos,
      pago_por: pagadorProgramado,
      pago_diretamente: false,
      valor_pago_real_centavos: 0,
    }))
    return createExpense(db, {
      ...body,
      rateio_linhas: rateioPendente,
      cotista_pagador_id: pagadorProgramado,
      pago_por: pagadorProgramado,
      pago_diretamente: false,
      tipo_caixa: body.tipo_caixa || 'CLIENTE',
      reembolsavel: false,
    }, userId, options)
  }

  const total = asPositiveCents(body.valor_centavos ?? body.valorCentavos)
  const pagador = nullableText(body.cotista_pagador_id) || lines[0].cotistaId
  if (!lines.some((line) => line.cotistaId === pagador)) {
    throw new FinanceError(
      'O cotista que pagou precisa participar do rateio',
      'pagador_fora_do_rateio',
    )
  }

  const rateioLinhas = lines.map((line) => {
    const ehPagador = line.cotistaId === pagador
    return {
      cotista_id: line.cotistaId,
      socio_id: line.socioId,
      holding_id: line.holdingId,
      percentual: line.percentual,
      percentual_sociedade: line.percentualSociedade,
      valor_centavos: line.valorCentavos,
      pago_por: pagador,
      pago_diretamente: ehPagador,
      valor_pago_real_centavos: ehPagador ? total : 0,
    }
  })

  return createExpense(
    db,
    {
      ...body,
      rateio_linhas: rateioLinhas,
      cotista_pagador_id: pagador,
      pago_diretamente: true,
      reembolsavel: false,
    },
    userId,
    options,
  )
}

/** Valida o pagamento antes de persistir qualquer parte da nota. */
async function prepareRevenuePayment(db: Database, input: Row, context: CotistaContext | null, command: Row): Promise<Row> {
  const date = text(input.data_pagamento)
  if (!validSettlementDate(date)) throw new FinanceError('Data do pagamento é obrigatória e deve ser válida', 'data_pagamento_obrigatoria')
  const bank = await resolveContaBancariaId(db, input.conta_bancaria_id ?? input.conta_bancaria)
  if (!bank) throw new FinanceError('Conta bancária do pagamento não encontrada', 'conta_bancaria_obrigatoria')
  const holding = context?.kind === 'HOLDING'
  const source = upper(input.saida_pagamento)
  if (holding && !['DGA_BRADESCO', 'CONTA_COTISTA'].includes(source)) {
    throw new FinanceError('Selecione a saída do pagamento', 'saida_pagamento_obrigatoria')
  }
  return {
    data_pagamento: date, conta_bancaria_id: bank,
    comprovante_url: nullableText(input.comprovante_url), forma_pagamento: nullableText(input.forma_pagamento),
    tipo_pagador: holding && source === 'DGA_BRADESCO' ? 'HOLDING' : 'COTISTA',
    pagador_cotista_id: holding && source === 'DGA_BRADESCO' ? null : context?.cotistaAeronaveId,
    pagador_holding_id: holding && source === 'DGA_BRADESCO' ? context?.holdingId : null,
    pago_diretamente: holding && source === 'DGA_BRADESCO' ? 0 : 1,
    idempotency_key: `${command.idempotency_key}:pagamento`,
  }
}

function initialRevenuePaymentStatements(db: Database, schema: SchemaCache, payment: Row,
  refs: { shareId: string; clientId: string | null; movimentoId: string | null; contaId: string; rateioId: string; notaId: string | null },
  amount: number, userId: string | null): D1PreparedStatement[] {
  const update = (table: string, values: Row, rowId: string) => updateStatement(db, schema, table,
    Object.fromEntries(Object.entries(values).filter(([key]) => schema.get(table)?.has(key))), 'id = ?', [rowId])
  const details = {
    data_pagamento: payment.data_pagamento, conta_bancaria_id: payment.conta_bancaria_id,
    comprovante_url: payment.comprovante_url, forma_pagamento: payment.forma_pagamento,
    pago_por: payment.pagador_cotista_id ?? payment.pagador_holding_id,
    atualizado_em: new Date().toISOString(),
  }
  const statements = [
    registrarParcela(db, refs.movimentoId ? 'rateio_hold' : 'rateio_despesas', {
      id: id(), rateio_id: refs.rateioId, conta_receber_id: refs.contaId,
      tipo_pagador: payment.tipo_pagador, pagador_cotista_id: payment.pagador_cotista_id,
      pagador_holding_id: payment.pagador_holding_id, valor_centavos: amount,
      data_pagamento: payment.data_pagamento, conta_bancaria_id: payment.conta_bancaria_id,
      comprovante_url: payment.comprovante_url, forma_pagamento: payment.forma_pagamento,
      status: 'CONFIRMADO', idempotency_key: `${payment.idempotency_key}:${refs.rateioId}`, criado_por: userId,
    }),
    update('contas_areceber', {
      status: 'RECEBIDO', data_recebimento: payment.data_pagamento, data_pagamento: payment.data_pagamento,
      banco_recebimento: payment.conta_bancaria_id, comprovante_recebimento_url: payment.comprovante_url,
      atualizado_em: details.atualizado_em,
    }, refs.contaId),
    update('lancamentos', { ...details, status: 'RECEBIDO', pago_diretamente: payment.pago_diretamente }, refs.shareId),
    update(refs.movimentoId ? 'rateio_hold' : 'rateio_despesas', {
      status: 'PAGO', data_pagamento: payment.data_pagamento, valor_pago_real_centavos: amount,
      pago_diretamente: payment.pago_diretamente, pago_por: details.pago_por, url_doc: payment.comprovante_url,
      atualizado_em: details.atualizado_em,
    }, refs.rateioId),
    auditStatement(db, schema, 'contas_areceber', refs.contaId, 'BAIXA', userId, amount, amount, null, text(payment.idempotency_key)),
  ]
  if (refs.clientId) statements.push(update('lancamentos', { ...details, status: 'PAGO', pago_diretamente: 0 }, refs.clientId))
  if (refs.movimentoId) statements.push(update('movimentos_holding', { ...details, status: 'PAGO', pago_diretamente: payment.pago_diretamente }, refs.movimentoId))
  if (refs.notaId) statements.push(update('notas_fiscais_saida', { status: 'RECEBIDO' }, refs.notaId))
  return statements
}

/** Entrada avulsa: dinheiro recebido pela Share sem gerar custo, receita operacional ou rateio do cliente. */
export async function criarEntradaAvulsaShare(db: Database, body: Row, userId: string | null): Promise<Row> {
  if (!userId) throw new FinanceError('Usuário não autorizado', 'nao_autorizado', 403)
  validateFrontendContract(body)
  const command = normalizeCommand({
    descricao: body.descricao, valor_centavos: body.valor_centavos ?? body.valorCentavos,
    data: body.data_emissao ?? body.data, data_vencimento: body.data_vencimento,
    categoria_id: body.categoria_id, fornecedor_nome: body.fornecedor_nome ?? body.fornecedor,
    observacoes: body.observacoes, numero_doc: body.numero_doc, periodicidade: body.periodicidade,
    tipo_caixa: 'SHARE', fluxo: 'ENTRADA', idempotency_key: idempotencyKey(body)
  }, userId, { internal: true })
  const chave = text(command.idempotency_key)
  if (!/^[0-9a-f-]{36}$/i.test(chave)) throw new FinanceError('Identificador da entrada obrigatório', 'idempotency_key_invalida')
  const schema = await loadSchema(db)
  const category = await resolveShareLancamentoCategory(db, command.categoria_id)
  const categoria = await db.prepare("SELECT id FROM categoria_movimentacao_share WHERE id=? AND lower(tipo)='entrada' AND upper(trim(grupo_categoria))='OUTRAS ENTRADAS' AND COALESCE(reembolsavel,0)=0 AND categoria_cliente_id IS NULL").bind(category.categoria_share_id).first()
  if (!categoria) throw new FinanceError('Selecione uma categoria de outras entradas da Share', 'categoria_entrada_avulsa_invalida')
  // Identificador estável por usuário e operação: tentativas simultâneas não criam dois lançamentos.
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ENTRADA_AVULSA:'+userId+':'+chave)))
  const hex = Array.from(hash.slice(0,16),b=>b.toString(16).padStart(2,'0')).join('')
  const lancamentoId = hex.slice(0,8)+'-'+hex.slice(8,12)+'-'+hex.slice(12,16)+'-'+hex.slice(16,20)+'-'+hex.slice(20)
  const key = 'entrada-avulsa:'+userId+':'+chave
  const existing = await db.prepare("SELECT * FROM lancamentos WHERE id=? AND origem_tipo='ENTRADA_AVULSA' AND idempotency_key=?").bind(lancamentoId,key).first<Row>()
  if (existing) {
    if(Number(existing.valor_centavos)!==Number(command.valor_centavos)||text(existing.descricao)!==command.descricao||existing.categoria_share_id!==category.categoria_share_id) throw new FinanceError('Chave já utilizada em outra entrada', 'idempotencia_divergente',409)
    return {...existing,idempotent:true}
  }
  const amount = asPositiveCents(command.valor_centavos)
  const contaId = id()
  const dataVencimento = command.data_vencimento || command.data
  const row = {
    id:lancamentoId, ...category, descricao:command.descricao, fornecedor_nome:command.fornecedor_nome,
    fluxo:'ENTRADA', tipo_caixa:'SHARE', escopo_financeiro:'CAIXA_SHARE', valor_centavos:amount,
    status:'EM_ABERTO', data_emissao:command.data, data_vencimento:dataVencimento,
    periodicidade:command.periodicidade || 'ÚNICO', numero_doc:nullableText(command.numero_doc),
    observacoes:nullableText(command.observacoes), origem_tipo:'ENTRADA_AVULSA', idempotency_key:key,
    reembolsavel:0, criado_por:userId,
  }
  const lancamentoValues = Object.fromEntries(
    Object.entries(row).filter(([column]) => schema.get('lancamentos')?.has(column)),
  )
  const contaReceberValues = {
    id:contaId,lancamentos_id:lancamentoId,valor_centavos:amount,data_vencimento:dataVencimento,
    categoria_id:category.categoria_share_id,categoria_nome:category.categoria_nome,descricao:command.descricao,
    origem_tipo:'ENTRADA_AVULSA',idempotency_key:key+':CONTA_RECEBER',escopo_financeiro:'CAIXA_SHARE',
    status:'EM_ABERTO',criado_por:userId
  }
  const contaReceberKnownValues = Object.fromEntries(
    Object.entries(contaReceberValues).filter(([column]) => schema.get('contas_areceber')?.has(column)),
  )
  await db.batch([
    insertStatement(db,schema,'lancamentos',lancamentoValues,['id','fluxo','valor_centavos']),
    insertStatement(db,schema,'contas_areceber',contaReceberKnownValues,['id','lancamentos_id','valor_centavos']),
    auditStatement(db,schema,'lancamentos',lancamentoId,'CRIACAO_ENTRADA_AVULSA',userId,null,amount,null,key),
  ])
  return {...row,contaReceberId:contaId,idempotent:false}
}

export async function issueRevenue(
  db: Database,
  body: Row,
  userId: string | null,
  options: NormalizeOptions = {},
  buildAdditionalStatements?: (context: {
    lancamentoId: string
    contaReceberId: string
    lancamentoClienteId: string | null
    movimentoHoldingId: string | null
  }) => D1PreparedStatement[],
  initialPayment?: Row,
): Promise<Row> {
  const schema = await loadSchema(db)
  const command = normalizeCommand({ ...body, fluxo: 'ENTRADA' }, userId, options)
  const escopo = escopoFinanceiro(command)
  const existing = await findExistingByIdempotency(
    db,
    schema,
    String(command.idempotency_key || '') || null,
  )
  if (existing) return existing

  const context = await resolveCotista(db, command)
  const documentoSaida = ['RECIBO_SAIDA', 'NF_SAIDA'].includes(upper(command.origem_tipo))
  const categoriaClienteId = nullableText(command.categoria_cliente_id)
    ?? await categoriaClienteVinculadaShare(db, command.categoria_id)
  const categoriaCliente = await resolveClientCategoryMetadata(db, categoriaClienteId, command)
  if (categoriaCliente) {
    command.categoria_cliente_id = categoriaCliente.id
    command.subcategoria_1 = categoriaCliente.subcategoria_1
    command.subcategoria_2 = categoriaCliente.subcategoria_2
    command.subcategoria_3 = categoriaCliente.subcategoria_3
    command.subcategoria_4 = categoriaCliente.subcategoria_4
  }
  const shareCategory = await resolveShareLancamentoCategory(
    db,
    command.categoria_id,
  )
  // `lancamentos.fornecedores_favoritos_id` referencia exclusivamente
  // `fornecedores_favoritos` no D1. O UUID legado do fornecedor Share pode
  // não existir em todos os ambientes (ou existir apenas em outra tabela),
  // o que faz o batch da NF de saída falhar com FOREIGN KEY constraint failed.
  // Preserve o nome para exibição e só grave o ID quando ele existir na
  // tabela referenciada; NULL é o valor correto para uma receita sem
  // fornecedor cadastrado.
  const fornecedorShare = documentoSaida
    ? await db.prepare('SELECT id FROM fornecedores_favoritos WHERE id = ? LIMIT 1')
      .bind(FORNECEDOR_SHARE_ID).first<{ id: string }>()
    : null
  const fornecedorShareId = fornecedorShare?.id ?? null
  // O cliente_id de cotista_aeronave referencia a tabela D1 `cliente`.
  // Valide contra essa tabela antes de gravar o vínculo direto em lancamentos;
  // cotista_aeronave_id continua preservando o vínculo de negócio.
  const clienteLancamento = context?.clienteId
    ? await db.prepare('SELECT id FROM cliente WHERE id = ? LIMIT 1')
      .bind(context.clienteId).first<{ id: string }>()
    : null
  const amount = asPositiveCents(command.valor_centavos)
  const lancamentoId = id()
  const contaReceberId = id()
  const clientLancamentoId =
    context?.kind === 'CLIENTE' && body.criar_lancamento_cliente !== false
      ? id()
      : null

  const notaFiscalSaida = upper(command.origem_tipo) === 'NF_SAIDA'
  if (notaFiscalSaida && context?.kind === 'HOLDING' && (!context.holdingId || !context.socioId)) {
    throw new FinanceError('Cotista Holding sem sócio ou holding vinculado', 'holding_cotista_incompleto')
  }
  const movimentoHoldingId = notaFiscalSaida && context?.kind === 'HOLDING' ? id() : null
  const revenueRateioId = id()
  const payment = initialPayment ? await prepareRevenuePayment(db, initialPayment, context, command) : null
  if (upper(command.origem_tipo) === 'RECIBO_SAIDA' && !clientLancamentoId) {
    throw new FinanceError('Recibo ADM exige vínculo de cotista cliente. Para holding, utilize o fluxo de documento da holding.', 'recibo_sem_destino_economico', 409)
  }

  const statements: D1PreparedStatement[] = [
    insertStatement(
      db,
      schema,
      'lancamentos',
      {
        id: lancamentoId,
        escopo_financeiro: escopo,
        aeronave_id: context?.aeronaveId || command.aeronave_id,
        cotista_aeronave_id:
          context?.cotistaAeronaveId || command.cotista_aeronave_id,
        descricao: command.descricao,
        fornecedor_nome: documentoSaida ? 'SHARE BRASIL' : nullableText(command.fornecedor_nome ?? context?.nome),
        fornecedores_favoritos_id: documentoSaida ? fornecedorShareId : nullableText(command.fornecedor_id),
        fluxo: documentoSaida ? 'RECEITA' : 'ENTRADA',
        tipo_caixa: 'SHARE',
        valor_centavos: amount,
        categoria_share_id: shareCategory.categoria_share_id,
        categoria_nome: shareCategory.categoria_nome,
        grupo_categoria: shareCategory.grupo_categoria,
        numero_nf: nullableText(command.numero_nf),
        url_nf: nullableText(command.url_nf),
        periodicidade: nullableText(command.periodicidade ?? (upper(command.origem_tipo) === 'RECIBO_SAIDA' ? 'MENSAL' : null)),
        data_emissao: command.data,
        data_vencimento: command.data_vencimento || command.data,
        origem_tipo: nullableText(command.origem_tipo) || 'RECEITA',
        origem_id: nullableText(command.origem_id),
        status: 'EM_ABERTO',
        email_enviado_em: null,
        email_enviado_id: null,
        colaborador_id: nullableText(command.colaborador_id),
        criado_por: userId,
      },
      ['id', 'descricao', 'fluxo', 'valor_centavos'],
    ),
    insertStatement(
      db,
      schema,
      'contas_areceber',
      {
        id: contaReceberId,
        data_vencimento: command.data_vencimento || command.data,
        valor_centavos: amount,
        categoria_id: nullableText(command.categoria_id),
        categoria_nome: nullableText(
          command.categoria_nome ?? 'RECEITAS OPERACIONAIS',
        ),
        descricao: command.descricao,
        aeronave_id: context?.aeronaveId || command.aeronave_id,
        cotista_id: context?.cotistaAeronaveId || command.cotista_aeronave_id,
        lancamentos_id: lancamentoId,
        origem_tipo: nullableText(command.origem_tipo) || 'RECEITA',
        idempotency_key: command.idempotency_key,
        criado_por: userId,
        status: 'EM_ABERTO',
      },
      ['id', 'valor_centavos'],
    ),
  ]

  if (clientLancamentoId) {
    const clientRateioId = revenueRateioId
    const reciboSaida = documentoSaida
    statements.push(
      insertStatement(
        db,
        schema,
        'lancamentos',
        {
          id: clientLancamentoId,
          escopo_financeiro: 'FINANCEIRO',
          aeronave_id: context?.aeronaveId || command.aeronave_id,
          cotista_aeronave_id: context?.cotistaAeronaveId,
          cliente_id: clienteLancamento?.id ?? null,
          descricao: command.descricao,
          fluxo: 'SAIDA',
          tipo_caixa: 'CLIENTE',
          valor_centavos: amount,
          categoria_share_id: null,
          categoria_cliente_id: categoriaCliente?.id ?? nullableText(command.categoria_cliente_id),
          categoria_nome: categoriaCliente?.nome ?? nullableText(command.categoria_cliente_nome ?? command.categoria_nome),
          subcategoria_1: categoriaCliente?.subcategoria_1,
          subcategoria_2: categoriaCliente?.subcategoria_2,
          subcategoria_3: categoriaCliente?.subcategoria_3,
          subcategoria_4: categoriaCliente?.subcategoria_4,
          fornecedor_nome: documentoSaida ? 'SHARE BRASIL' : nullableText(command.fornecedor_nome ?? context?.nome),
          fornecedores_favoritos_id: documentoSaida ? fornecedorShareId : nullableText(command.fornecedor_id),
          grupo_categoria: 'CAIXA CLIENTE',
          data_emissao: command.data,
          data_vencimento: command.data_vencimento || command.data,
          periodicidade: nullableText(command.periodicidade ?? 'MENSAL'),
          numero_recibo: nullableText(command.numero_recibo),
          url_recibo: nullableText(command.url_recibo),
          numero_nf: nullableText(command.numero_nf),
          url_nf: nullableText(command.url_nf),
          origem_tipo: documentoSaida ? upper(command.origem_tipo) : 'RECEITA',
          origem_id: lancamentoId,
          status: 'EM_ABERTO',
          email_enviado_em: null,
          email_enviado_id: null,
          criado_por: userId,
        },
        ['id', 'descricao', 'fluxo', 'valor_centavos'],
      ),
      insertStatement(
        db,
        schema,
        'rateio_despesas',
        {
          id: clientRateioId,
          lancamento_id: clientLancamentoId,
          categoria_id: categoriaCliente?.id ?? nullableText(command.categoria_cliente_id),
          categoria_nome: categoriaCliente?.nome ?? nullableText(command.categoria_cliente_nome ?? command.categoria_nome),
          subcategoria_1: categoriaCliente?.subcategoria_1,
          subcategoria_2: categoriaCliente?.subcategoria_2,
          subcategoria_3: categoriaCliente?.subcategoria_3,
          subcategoria_4: categoriaCliente?.subcategoria_4,
          cotista_id: context?.cotistaAeronaveId || command.cotista_aeronave_id,
          aeronave_id: context?.aeronaveId || command.aeronave_id,
          tipo_rateio: 'FIXO',
          periodicidade: nullableText(command.periodicidade ?? 'MENSAL'),
          data_emissao: command.data,
          data_vencimento: command.data_vencimento || command.data,
          fornecedor_id: documentoSaida ? fornecedorShareId : nullableText(command.fornecedor_id),
          descricao_despesa: command.descricao,
          pago_por: reciboSaida ? null : (context?.cotistaAeronaveId || command.cotista_aeronave_id),
          pago_diretamente: reciboSaida ? 0 : 1,
          percentual_sociedade: context?.percentualSociedade ?? 100,
          percentual_uso: 100,
          valor_total_centavos: amount,
          valor_rateado_centavos: amount,
          valor_pago_real_centavos: reciboSaida ? 0 : amount,
          status: reciboSaida ? 'EM_ABERTO' : 'PAGO_DIRETAMENTE',
          numero_recibo: nullableText(command.numero_recibo),
          url_recibo: nullableText(command.url_recibo),
          numero_nf: nullableText(command.numero_nf),
          url_nf: nullableText(command.url_nf),
          email_enviado_em: null,
          origem_tipo: documentoSaida ? upper(command.origem_tipo) : 'RECEITA',
        },
        ['id', 'lancamento_id'],
      ),
    )

    if (!reciboSaida) {
      statements.push(
        registrarParcela(
          db,
          'rateio_despesas',
          {
            id: id(),
            rateio_id: clientRateioId,
            recibo_id: nullableText(command.recibo_id),
            conta_receber_id: null,
            tipo_pagador: 'COTISTA',
            pagador_cotista_id: context?.cotistaAeronaveId || command.cotista_aeronave_id,
            pagador_holding_id: null,
            valor_centavos: amount,
            data_pagamento: dateValue(command.data_pagamento ?? command.data),
            conta_bancaria_id: nullableText(command.conta_bancaria_id),
            comprovante_url: nullableText(command.comprovante_url),
            forma_pagamento: nullableText(command.forma_pagamento),
            status: 'CONFIRMADO',
            observacoes: nullableText(command.observacoes),
            idempotency_key: `DIRETO:${command.idempotency_key || clientLancamentoId}:${clientRateioId}`,
            criado_por: userId,
          },
        ),
      )
    }
  }

  if (movimentoHoldingId && context?.holdingId && context.socioId) {
    if (!schema.get('contas_areceber')?.has('movimentos_id')) {
      throw new FinanceError('Coluna contas_areceber.movimentos_id ausente para nota de saída de holding', 'schema_coluna_ausente', 500)
    }
    const movementValues: Row = {
      id: movimentoHoldingId,
      escopo_financeiro: 'FINANCEIRO',
      holding_id: context.holdingId,
      socio_id: context.socioId,
      aeronave_id: context.aeronaveId || command.aeronave_id,
      data_emissao: command.data,
      data_vencimento: command.data_vencimento || command.data,
      descricao: command.descricao,
      categoria_id: categoriaCliente?.id ?? nullableText(command.categoria_cliente_id),
      categoria_nome: categoriaCliente?.nome ?? nullableText(command.categoria_cliente_nome ?? command.categoria_nome),
      subcategoria_1: categoriaCliente?.subcategoria_1,
      subcategoria_2: categoriaCliente?.subcategoria_2,
      subcategoria_3: categoriaCliente?.subcategoria_3,
      subcategoria_4: categoriaCliente?.subcategoria_4,
      grupo_categoria: nullableText(command.grupo_categoria_cliente) || 'ADM SHARE BRASIL',
      fornecedor_nome: 'SHARE BRASIL',
      fluxo: 'SAIDA',
      tipo_caixa: 'HOLD',
      valor_centavos: amount,
      status: 'EM_ABERTO',
      numero_nf: nullableText(command.numero_nf),
      url_nf: nullableText(command.url_nf),
      email_enviado_em: null,
      criado_por: userId,
    }
    const movementColumns = schema.get('movimentos_holding')
    const compatibleMovementValues = Object.fromEntries(
      Object.entries(movementValues).filter(([column]) => movementColumns?.has(column)),
    )
    statements.push(insertStatement(db, schema, 'movimentos_holding', compatibleMovementValues, ['id', 'holding_id', 'socio_id', 'aeronave_id']))
    statements.push(updateStatement(db, schema, 'contas_areceber', { movimentos_id: movimentoHoldingId }, 'id = ?', [contaReceberId]))
    const holdingRateio: AllocationLine[] = [{
      cotistaId: context.cotistaAeronaveId,
      socioId: context.socioId,
      holdingId: context.holdingId,
      percentual: 100,
      percentualSociedade: context.percentualSociedade ?? 100,
      valorCentavos: amount,
      pagoPor: null,
      pagoDiretamente: false,
      valorPagoRealCentavos: 0,
    }]
    statements.push(...holdingAllocationStatements(db, schema, {
      ...command,
      aeronave_id: context.aeronaveId || command.aeronave_id,
      categoria_nome: categoriaCliente?.nome ?? command.categoria_cliente_nome ?? command.categoria_nome,
      subcategoria_1: categoriaCliente?.subcategoria_1,
      subcategoria_2: categoriaCliente?.subcategoria_2,
      subcategoria_3: categoriaCliente?.subcategoria_3,
      subcategoria_4: categoriaCliente?.subcategoria_4,
      numero_nf: command.numero_nf,
      url_nf: command.url_nf,
      origem_tipo: 'NF_SAIDA',
    }, movimentoHoldingId, holdingRateio, userId, [revenueRateioId]))
    statements.push(linkStatement(db, schema, 'NF_SAIDA', text(command.origem_id), 'MOVIMENTO_HOLDING', movimentoHoldingId, 'NF_SAIDA_MOVIMENTO', userId))
  }

  statements.push(
    auditStatement(
      db,
      schema,
      'lancamentos',
      lancamentoId,
      'CRIACAO_RECEITA',
      userId,
      null,
      amount,
      nullableText(command.motivo),
      nullableText(command.idempotency_key),
    ),
  )

  if (buildAdditionalStatements) {
    statements.push(...buildAdditionalStatements({
      lancamentoId,
      contaReceberId,
      lancamentoClienteId: clientLancamentoId,
      movimentoHoldingId,
    }))
  }

  if (payment) {
    if (!documentoSaida || (!clientLancamentoId && !movimentoHoldingId)) {
      throw new FinanceError('Pagamento inicial exige documento com rateio', 'pagamento_sem_rateio')
    }
    statements.push(...initialRevenuePaymentStatements(db, schema, payment, {
      shareId: lancamentoId, clientId: clientLancamentoId, movimentoId: movimentoHoldingId,
      contaId: contaReceberId, rateioId: revenueRateioId,
      notaId: notaFiscalSaida ? nullableText(command.origem_id) : null,
    }, amount, userId))
  }
  await db.batch(statements)
  return {
    id: lancamentoId,
    lancamento_id: lancamentoId,
    contaReceberId,
    lancamentoClienteId: clientLancamentoId,
    movimentoHoldingId,
    lancamento_cliente_id: clientLancamentoId,
    valor_centavos: amount,
    status: payment ? 'RECEBIDO' : 'EM_ABERTO',
    idempotent: false,
  }
}

/**
 * Reembolso comum: cria o registro em reembolsos, a entrada Share, o lançamento
 * do cliente, o rateio do cliente e a conta a receber. O comportamento depende
 * do modo (ver ReembolsoModo), definido por valor_centavos versus
 * valor_total_despesa_centavos e pelas linhas de rateio.
 */
export async function createReimbursement(
  db: Database,
  body: Row,
  userId: string | null,
  options: NormalizeOptions = {},
): Promise<Row> {
  const schema = await loadSchema(db)
  const command = await resolveLancamentoMetadata(db, normalizeCommand(body, userId, options))
  const origemEscopo = await db.prepare('SELECT escopo_financeiro FROM lancamentos WHERE id = ?').bind(String(command.lancamento_origem_id ?? command.lancamento_id ?? '')).first<{ escopo_financeiro: EscopoFinanceiro }>()
  const escopo = origemEscopo?.escopo_financeiro || 'FINANCEIRO'
  const originalId = text(
    command.lancamento_origem_id ?? command.lancamento_id,
  )
  if (!originalId) {
    throw new FinanceError(
      'Lançamento de origem obrigatório',
      'lancamento_origem_obrigatorio',
    )
  }

  const existing = await db
    .prepare(
      'SELECT id, conta_receber_id, lancamento_cliente_id FROM reembolsos WHERE lancamento_origem_id = ? ORDER BY criado_em DESC LIMIT 1',
    )
    .bind(originalId)
    .first<Row>()
  if (existing) return { ...existing, idempotent: true }

  const { statements, result } = await prepararReembolso(db, schema, command, userId, originalId, escopo)
  await db.batch(statements)
  return result
}

type RecebimentoReembolso = { data: string; banco: string; forma: string; comprovante: string | null }
type RateioReclassificado = { original: Row; registradoPor: string; recebimento: RecebimentoReembolso | null }

async function prepararReembolso(
  db: Database, schema: SchemaCache, command: Row, userId: string | null,
  originalId: string, escopo: EscopoFinanceiro, correcao?: RateioReclassificado,
) {
  const origem = await db.prepare('SELECT * FROM lancamentos WHERE id = ? LIMIT 1').bind(originalId).first<Row>()
  const amount = asPositiveCents(command.valor_centavos)
  const rawLines = allocationLines(command)
  const totalDespesa = optionalCents(command.valor_total_despesa_centavos)
  const { modo, total } = resolveReembolsoModo(amount, totalDespesa, rawLines.length)

  if (modo === 'PARTE_PROPRIA' && rawLines.length > 1) {
    throw new FinanceError(
      'Quando o recibo é menor que o total da despesa, cada cotista reembolsa a sua parte: informe uma única linha de rateio',
      'reembolso_parte_propria_uma_linha',
    )
  }

  const pagadorId =
    nullableText(command.cotista_pagador_id) ||
    rawLines[0]?.cotistaId ||
    nullableText(command.cotista_aeronave_id)
  if (!pagadorId) {
    throw new FinanceError('Cotista do reembolso obrigatório', 'reembolso_cotista_invalido')
  }
  if (modo === 'RESPONSAVEL_COM_BALANCO' && !rawLines.some((line) => line.cotistaId === pagadorId)) {
    throw new FinanceError(
      'O cotista responsável pelo reembolso precisa participar do rateio',
      'pagador_fora_do_rateio',
    )
  }

  const context = await resolveCotista(db, {
    cotista_aeronave_id: pagadorId,
    socio_id: null,
  })
  if (!context || context.kind !== 'CLIENTE') {
    throw new FinanceError(
      'Reembolso comum precisa de cotista cliente',
      'reembolso_cotista_invalido',
    )
  }

  if (modo === 'RESPONSAVEL_COM_BALANCO') {
    await validateAllocationLines(
      db,
      { ...command, aeronave_id: context.aeronaveId },
      rawLines,
      amount,
    )
  }

  const rateioBase: AllocationLine[] = modo === 'RESPONSAVEL_COM_BALANCO'
    ? rawLines
    : [{
      cotistaId: context.cotistaAeronaveId,
      socioId: null,
      holdingId: null,
      percentual: modo === 'PARTE_PROPRIA' ? round3((amount / total) * 100) : 100,
      percentualSociedade: context.percentualSociedade ?? 100,
      valorCentavos: amount,
      pagoPor: null,
      pagoDiretamente: false,
      valorPagoRealCentavos: 0,
    }]

  const reimbursementId = id()
  const shareLancamentoId = id()
  const clientLancamentoId = id()
  const contaReceberId = id()
  const reutilizarRateio = correcao && !Number(correcao.original.valor_pago_real_centavos)
  const rateioIds = rateioBase.map(() => reutilizarRateio ? String(correcao.original.id) : id())
  const shareCategory = await resolveShareLancamentoCategory(db, command.categoria_id)
  const camposDerivados = camposLancamentoDerivado(origem, command, userId)
  const recebido = correcao?.recebimento
  const statusReembolso = recebido ? 'REEMBOLSADO' : 'PENDENTE'
  const dadosRecebimento = recebido ? {
    data_pagamento: recebido.data, conta_bancaria_id: recebido.banco,
    forma_pagamento: recebido.forma, comprovante_url: recebido.comprovante,
  } : {}

  const statements = [
    insertStatement(
      db,
      schema,
      'reembolsos',
      {
        id: reimbursementId,
        lancamento_origem_id: originalId,
        conta_receber_id: contaReceberId,
        lancamento_cliente_id: clientLancamentoId,
        cotista_id: context.cotistaAeronaveId,
        colaborador_id: nullableText(command.colaborador_id),
        valor_centavos: amount,
        status: statusReembolso,
        ...(recebido ? { recebido_em: recebido.data } : {}),
        idempotency_key: command.idempotency_key,
        criado_por: userId,
      },
      ['id', 'lancamento_origem_id', 'valor_centavos'],
    ),
    insertStatement(
      db,
      schema,
      'lancamentos',
      {
        id: shareLancamentoId,
        ...camposDerivados,
        escopo_financeiro: escopo,
        aeronave_id: context.aeronaveId,
        cotista_aeronave_id: context.cotistaAeronaveId,
        descricao: command.descricao || 'Reembolso de despesa',
        categoria_share_id: shareCategory.categoria_share_id,
        categoria_cliente_id: nullableText(command.categoria_cliente_id ?? command.categoria_id),
        categoria_nome: shareCategory.categoria_nome,
        grupo_categoria: shareCategory.grupo_categoria,
        periodicidade: nullableText(command.periodicidade),
        subcategoria_1: nullableText(command.subcategoria_1),
        subcategoria_2: nullableText(command.subcategoria_2),
        subcategoria_3: nullableText(command.subcategoria_3),
        subcategoria_4: nullableText(command.subcategoria_4),
        fluxo: 'ENTRADA',
        tipo_caixa: 'SHARE',
        valor_centavos: amount,
        status: recebido ? 'REEMBOLSADO' : 'EM_ABERTO',
        ...dadosRecebimento,
        data_emissao: command.data,
        data_vencimento: command.data_vencimento || command.data,
        origem_tipo: 'REEMBOLSO',
        origem_id: reimbursementId,
        colaborador_id: nullableText(command.colaborador_id),
        criado_por: userId,
      },
      ['id', 'descricao', 'fluxo', 'valor_centavos'],
    ),
    insertStatement(
      db,
      schema,
      'lancamentos',
      {
        id: clientLancamentoId,
        ...camposDerivados,
        aeronave_id: context.aeronaveId,
        cotista_aeronave_id: context.cotistaAeronaveId,
        descricao: command.descricao || 'Reembolso de despesa',
        // lancamentos.categoria_share_id referencia a categoria Share; a categoria
        // do cliente fica em categoria_cliente_id.
        categoria_cliente_id: nullableText(command.categoria_cliente_id),
        categoria_nome: nullableText(
          command.categoria_cliente_nome ?? command.categoria_nome ?? 'REEMBOLSO',
        ),
        grupo_categoria: 'CAIXA CLIENTE',
        periodicidade: nullableText(command.periodicidade),
        subcategoria_1: nullableText(command.subcategoria_1),
        subcategoria_2: nullableText(command.subcategoria_2),
        subcategoria_3: nullableText(command.subcategoria_3),
        subcategoria_4: nullableText(command.subcategoria_4),
        fluxo: 'SAIDA',
        tipo_caixa: 'CLIENTE',
        escopo_financeiro: 'FINANCEIRO',
        valor_centavos: amount,
        status: recebido ? 'PAGO' : 'EM_ABERTO',
        ...dadosRecebimento,
        ...(recebido ? { pago_por: context.cotistaAeronaveId } : {}),
        data_emissao: command.data,
        data_vencimento: command.data_vencimento || command.data,
        origem_tipo: 'REEMBOLSO',
        origem_id: reimbursementId,
        criado_por: userId,
      },
      ['id', 'descricao', 'fluxo', 'valor_centavos'],
    ),
    insertStatement(
      db,
      schema,
      'contas_areceber',
      {
        id: contaReceberId,
        data_vencimento: command.data_vencimento || command.data,
        valor_centavos: amount,
        descricao: command.descricao || 'Reembolso de despesa',
        categoria_nome: 'REEMBOLSOS ENTRADAS',
        aeronave_id: context.aeronaveId,
        cotista_id: context.cotistaAeronaveId,
        lancamentos_id: shareLancamentoId,
        origem_tipo: 'REEMBOLSO',
        idempotency_key: command.idempotency_key,
        criado_por: userId,
        status: recebido ? 'RECEBIDO' : 'EM_ABERTO',
        ...(recebido ? {
          data_recebimento: recebido.data, data_pagamento: recebido.data,
          banco_recebimento: recebido.banco, comprovante_recebimento_url: recebido.comprovante,
        } : {}),
      },
      ['id', 'valor_centavos'],
    ),
    ...rateioBase.map((line, index) => {
      const valores = {
        id: rateioIds[index],
        lancamento_id: clientLancamentoId,
        cotista_id: line.cotistaId,
        aeronave_id: context.aeronaveId,
        data_emissao: command.data,
        data_vencimento: command.data_vencimento || command.data,
        periodicidade: nullableText(command.periodicidade),
        categoria_id: nullableText(command.categoria_cliente_id),
        categoria_nome: nullableText(command.categoria_cliente_nome ?? command.categoria_nome),
        subcategoria_1: nullableText(command.subcategoria_1),
        subcategoria_2: nullableText(command.subcategoria_2),
        subcategoria_3: nullableText(command.subcategoria_3),
        subcategoria_4: nullableText(command.subcategoria_4),
        ...buildDocumentFields(command.anexos_json, line.cotistaId),
        tipo_rateio: normalizeRateioType(command.tipo_rateio),
        percentual_sociedade: line.percentualSociedade,
        percentual_uso: line.percentual,
        valor_total_centavos: total,
        valor_rateado_centavos: line.valorCentavos,
        valor_pago_real_centavos: recebido ? line.valorCentavos : 0,
        pago_diretamente: 0,
        status: recebido ? 'REEMBOLSADO' : 'AGUARDANDO_REEMBOLSO',
        descricao_despesa: command.descricao || 'Reembolso de despesa',
        origem_id: reimbursementId,
        origem_tipo: 'REEMBOLSO',
        criado_por: userId,
      }
      if (correcao) {
        const alteracoes = {
          lancamento_id: clientLancamentoId, origem_id: reimbursementId, origem_tipo: 'REEMBOLSO',
          valor_rateado_centavos: line.valorCentavos, valor_pago_real_centavos: valores.valor_pago_real_centavos,
          percentual_uso: line.percentual, pago_diretamente: 0, pago_por: recebido ? context.cotistaAeronaveId : null,
          data_pagamento: recebido?.data ?? null, status: valores.status, registrado_por: correcao.registradoPor,
          atualizado_em: new Date().toISOString(),
        }
        if (reutilizarRateio) return updateStatement(db, schema, 'rateio_despesas', alteracoes, 'id = ?', [rateioIds[index]])
        return insertStatement(db, schema, 'rateio_despesas', {
          ...correcao.original, ...alteracoes, id: rateioIds[index], baixas_json: '[]',
        }, ['id', 'lancamento_id', 'cotista_id', 'aeronave_id', 'valor_rateado_centavos'])
      }
      return insertStatement(db, schema, 'rateio_despesas',
        Object.fromEntries(Object.entries(valores).filter(([campo]) => schema.get('rateio_despesas')?.has(campo))),
        ['id', 'lancamento_id', 'cotista_id', 'aeronave_id', 'valor_rateado_centavos', 'valor_pago_real_centavos'])
    }),
    ...(recebido ? [
      registrarParcela(db, 'rateio_despesas', {
        id: id(), rateio_id: rateioIds[0], conta_receber_id: contaReceberId, tipo_pagador: 'COTISTA',
        pagador_cotista_id: context.cotistaAeronaveId, valor_centavos: amount,
        ...dadosRecebimento, status: 'CONFIRMADO', idempotency_key: `${command.idempotency_key}:${rateioIds[0]}`, criado_por: userId,
      }),
      auditStatement(db, schema, 'contas_areceber', contaReceberId, 'BAIXA', userId, null, amount, null, nullableText(command.idempotency_key)),
    ] : []),
    auditStatement(
      db,
      schema,
      'reembolsos',
      reimbursementId,
      'CRIACAO_REEMBOLSO',
      userId,
      null,
      amount,
      nullableText(command.motivo),
      nullableText(command.idempotency_key),
    ),
  ]

  return { statements, result: {
    id: reimbursementId,
    contaReceberId,
    lancamentoId: shareLancamentoId,
    lancamentoClienteId: clientLancamentoId,
    lancamento_cliente_id: clientLancamentoId,
    rateio_ids: rateioIds,
    modo,
    valor_centavos: amount,
    valor_total_despesa_centavos: total,
    status: statusReembolso,
    idempotent: false,
  } }
}

/** Mantém o valor da obrigação e registra separadamente o dinheiro movimentado. */
export function dadosDivergenciaBaixa(body: Row, original: number): { efetivo: number; motivo: string | null; observacoes: string | null } {
  const informado = body.valor_efetivo_baixa_centavos
  const efetivo = informado === undefined || informado === null ? original : informado
  if (typeof efetivo !== 'number' || !Number.isSafeInteger(efetivo) || efetivo <= 0) {
    throw new FinanceError('Informe um valor efetivo maior que zero em centavos', 'valor_efetivo_invalido')
  }
  const motivo = nullableText(body.motivo_divergencia_baixa)
  return { efetivo, motivo: efetivo !== original ? motivo : null, observacoes: nullableText(body.observacoes ?? body.motivo) }
}

function camposBaixaShare(schema: SchemaCache, body: Row, original: number): Row {
  const dados = dadosDivergenciaBaixa(body, original)
  const cols = schema.get('lancamentos')
  if (dados.efetivo !== original && (!cols?.has('valor_efetivo_baixa_centavos') || !cols.has('motivo_divergencia_baixa'))) {
    throw new FinanceError('Atualização de banco necessária para registrar divergências', 'schema_baixa_divergencia_ausente', 409)
  }
  return {
    ...(cols?.has('valor_efetivo_baixa_centavos') ? { valor_efetivo_baixa_centavos: dados.efetivo } : {}),
    ...(cols?.has('motivo_divergencia_baixa') ? { motivo_divergencia_baixa: dados.motivo } : {}),
    ...(cols?.has('observacoes_baixa') ? { observacoes_baixa: dados.observacoes } : {}),
  }
}

/** Liquida a saída da Share. O reembolso a receber e os rateios não são quitados aqui. */
export async function settleShareExpense(db: Database, lancamentoId: string, body: Row, userId: string | null): Promise<Row> {
  const row = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(lancamentoId).first<Row>()
  if (!row) throw new FinanceError('Lançamento não encontrado', 'lancamento_nao_encontrado', 404)
  if (upper(row.tipo_caixa) !== 'SHARE' || !['SAIDA', 'DESPESA'].includes(upper(row.fluxo)) || asFlag(row.pago_diretamente)) {
    throw new FinanceError('A baixa exige uma despesa paga pela Share', 'pagamento_share_origem_invalida', 409)
  }
  if (upper(row.status) === 'CANCELADO') throw new FinanceError('Lançamento cancelado não pode ser pago', 'lancamento_cancelado', 409)
  if (!isIsoDate(body.data_pagamento ?? body.dataPagamento)) throw new FinanceError('Data de pagamento inválida', 'data_pagamento_invalida')
  const bank = await resolveContaBancariaId(db, body.conta_bancaria_id ?? body.banco_pagamento ?? body.bancoPagamento)
  const shareBank = bank ? await db.prepare("SELECT id FROM contas_bancarias WHERE id = ? AND UPPER(tipo_caixa) = 'SHARE' AND ativo = 1").bind(bank).first<Row>() : null
  if (!shareBank) throw new FinanceError('Selecione uma conta bancária ativa da Share', 'conta_bancaria_share_invalida')
  const contas = await db.prepare('SELECT id, status FROM contas_apagar WHERE lancamentos_id = ?').bind(lancamentoId).all<Row>()
  const ativas = (contas.results ?? []).filter(conta => upper(conta.status) !== 'CANCELADO')
  if (ativas.length > 1) throw new FinanceError('Mais de uma conta a pagar vinculada. Selecione a obrigação correta.', 'vinculo_ambiguo', 409)
  if (ativas.length === 1) return settlePayable(db, String(ativas[0].id), body, userId)
  if (contas.results?.length) throw new FinanceError('Conta a pagar cancelada', 'conta_cancelada', 409)
  if (upper(row.status) === 'PAGO' || row.data_pagamento) return { ...row, idempotent: true }
  const paymentDate = dateValue(body.data_pagamento ?? body.dataPagamento)
  const amount = asPositiveCents(row.valor_centavos)
  const comprovante = nullableText(body.comprovante_url ?? body.comprovante_pagamento_url ?? body.comprovantePagamentoUrl)
    ?? nullableText(row.comprovante_url)
  const schema = await loadSchema(db)
  const registradoPor = await nomeResponsavelFinanceiro(db, userId)
  const divergencia = dadosDivergenciaBaixa(body, amount)
  await db.batch([
    updateStatement(db, schema, 'lancamentos', {
      ...camposBaixaShare(schema, body, amount),
      status: 'PAGO', data_pagamento: paymentDate, conta_bancaria_id: bank,
      comprovante_url: comprovante,
      forma_pagamento: nullableText(body.forma_pagamento ?? body.formaPagamento),
      ...(schema.get('lancamentos')?.has('pago_por') ? { pago_por: nullableText(body.pago_por ?? body.pagoPor) } : {}),
      ...(schema.get('lancamentos')?.has('registrado_por') && registradoPor ? { registrado_por: registradoPor } : {}),
      atualizado_em: new Date().toISOString(),
    }, 'id = ?', [lancamentoId]),
    auditStatement(db, schema, 'lancamentos', lancamentoId, 'BAIXA_PAGAMENTO_SHARE', userId, amount, divergencia.efetivo, divergencia.motivo ?? divergencia.observacoes, idempotencyKey(body)),
  ])
  return { ...(await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(lancamentoId).first<Row>()), idempotent: false }
}

type LinhaRateioRecebimento = {
  cotistaId: string
  percentualSociedade: number
  percentual: number
  valorRateado: number
  valorPago: number
  pagarAgora: boolean
  tipoPagador: 'COTISTA' | 'HOLDING'
  pagadorId: string | null
  dataPagamento: string
  formaPagamento: string | null
  comprovanteUrl: string | null
}

// Substitui as parcelas confirmadas de um rateio ao regravar a baixa, mantendo
// o histórico no baixas_json em vez de somar o pagamento duas vezes.
function estornarParcelasRateio(db: Database, rateioId: string, quando: string) {
  return db.prepare(`UPDATE rateio_despesas
    SET baixas_json = (
      SELECT json_group_array(json(CASE WHEN json_extract(parcela.value, '$.status') = 'CONFIRMADO'
        THEN json_set(parcela.value, '$.status', 'ESTORNADO',
          '$.observacoes', 'Substituída pela nova baixa da entrada de reembolso', '$.estornado_em', ?)
        ELSE parcela.value END))
      FROM json_each(rateio_despesas.baixas_json) AS parcela)
    WHERE id = ? AND json_valid(COALESCE(baixas_json, '[]')) AND json_array_length(COALESCE(baixas_json, '[]')) > 0`)
    .bind(quando, rateioId)
}

/**
 * Normaliza as linhas do rateio informadas no cartão de baixa da entrada de
 * reembolso. O percentual (percentual_uso) é a fonte de verdade da divisão; o
 * valor rateado é recalculado quando não fecha o total da obrigação. O valor
 * pago e o pagador são aceitos por linha, permitindo que um cotista pague a
 * parte do outro (a linha dele fica com percentual e valor pago zerado).
 */
async function prepararLinhasRateioRecebimento(
  db: Database,
  linhas: Row[],
  dados: {
    total: number
    aeronaveId: string
    pagadorPadrao: string | null
    data: string
    forma: string | null
    comprovante: string | null
  },
): Promise<LinhaRateioRecebimento[]> {
  const cotistaIds = linhas.map((linha) => text(linha.cotista_id ?? linha.cotistaId))
  if (cotistaIds.some((cotistaId) => !cotistaId) || new Set(cotistaIds).size !== cotistaIds.length) {
    throw new FinanceError('O rateio deve conter cotistas únicos e identificados.', 'rateio_nao_confere_com_movimento')
  }
  const percentuais = linhas.map((linha) => Number(linha.percentual ?? linha.percentual_uso ?? 0))
  if (percentuais.some((percentual) => !Number.isFinite(percentual) || percentual < 0 || percentual > 100)) {
    throw new FinanceError('Percentual do rateio inválido.', 'rateio_nao_confere_com_movimento')
  }
  if (Math.abs(percentuais.reduce((soma, percentual) => soma + percentual, 0) - 100) > 0.01) {
    throw new FinanceError('O rateio deve totalizar 100% entre os cotistas.', 'rateio_nao_confere_com_movimento')
  }
  const informados = linhas.map((linha) => {
    const valor = linha.valor_centavos ?? linha.valorCentavos
    return valor === undefined || valor === null || valor === '' ? null : Number(valor)
  })
  if (informados.some((valor) => valor !== null && (!Number.isSafeInteger(valor) || valor < 0))) {
    throw new FinanceError('Valor rateado inválido.', 'rateio_nao_confere_com_movimento')
  }
  const somaInformada = informados.reduce<number>((soma, valor) => soma + (valor ?? 0), 0)
  const valores = informados.some((valor) => valor === null) || somaInformada !== dados.total
    ? allocateCentsByPercentages(dados.total, percentuais)
    : (informados as number[])

  const resultado: LinhaRateioRecebimento[] = []
  for (let indice = 0; indice < linhas.length; indice += 1) {
    const linha = linhas[indice]
    const cotistaId = cotistaIds[indice]
    const cotista = await db.prepare(`SELECT id, socio_id, percentual_sociedade FROM cotista_aeronave
      WHERE id = ? AND aeronave_id = ? AND UPPER(COALESCE(status, 'ATIVO')) <> 'INATIVO' LIMIT 1`)
      .bind(cotistaId, dados.aeronaveId).first<Row>()
    if (!cotista || (linha.socio_id && String(linha.socio_id) !== String(cotista.socio_id ?? ''))) {
      throw new FinanceError('Cotista inválido para a aeronave desta obrigação.', 'cotista_rateio_invalido')
    }
    const pagoInformado = linha.valor_pago_real_centavos ?? linha.valorPagoRealCentavos
    const valorPago = pagoInformado === undefined || pagoInformado === null || pagoInformado === ''
      ? valores[indice]
      : asNonNegativeCents(pagoInformado)
    const tipoInformado = upper(linha.tipo_pagador ?? linha.tipoPagador)
    const holdingPagadorId = nullableText(linha.pagador_holding_id ?? linha.pagadorHoldingId)
    let tipoPagador: 'COTISTA' | 'HOLDING' = tipoInformado === 'HOLDING' ? 'HOLDING' : 'COTISTA'
    let pagadorId = tipoPagador === 'HOLDING'
      ? holdingPagadorId
      : nullableText(linha.pagador_cotista_id ?? linha.pagadorCotistaId ?? linha.pago_por ?? linha.pago_por_id ?? linha.pagoPorId)
        || dados.pagadorPadrao || cotistaId
    if (pagadorId) {
      const tabela = tipoPagador === 'HOLDING' ? 'holdings' : 'cotista_aeronave'
      const pagador = await db.prepare(`SELECT id FROM ${tabela} WHERE id = ? LIMIT 1`).bind(pagadorId).first<Row>()
      if (!pagador) {
        tipoPagador = 'COTISTA'
        pagadorId = dados.pagadorPadrao || cotistaId
      }
    }
    const dataPagamento = nullableText(linha.data_pagamento ?? linha.dataPagamento) ?? dados.data
    if (!validSettlementDate(dataPagamento)) {
      throw new FinanceError('Data do recebimento inválida no rateio.', 'data_pagamento_invalida')
    }
    resultado.push({
      cotistaId,
      percentualSociedade: Number(cotista.percentual_sociedade ?? 0),
      percentual: percentuais[indice],
      valorRateado: valores[indice],
      valorPago,
      pagarAgora: linha.pagar_agora !== false && linha.pagarAgora !== false,
      tipoPagador,
      pagadorId: pagadorId ?? null,
      dataPagamento,
      formaPagamento: nullableText(linha.forma_pagamento ?? linha.formaPagamento) ?? dados.forma,
      comprovanteUrl: nullableText(linha.comprovante_url ?? linha.comprovanteUrl) ?? dados.comprovante,
    })
  }
  return resultado
}

function filtrarColunas(schema: SchemaCache, tabela: string, valores: Row): Row {
  const colunas = schema.get(tabela)
  return Object.fromEntries(Object.entries(valores).filter(([campo, valor]) => valor !== undefined && colunas?.has(campo)))
}

/** Liquida uma entrada própria da Share e a conta a receber vinculada, sem rateio de cotistas. */
export async function settleShareRevenue(db: Database, lancamentoId: string, body: Row, userId: string | null): Promise<Row> {
  const schema = await loadSchema(db)
  const registradoPor = (await nomeResponsavelFinanceiro(db, userId)) ?? nullableText(userId)
  const row = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(lancamentoId).first<Row>()
  if (!row) throw new FinanceError('Lançamento não encontrado', 'lancamento_nao_encontrado', 404)
  if (upper(row.tipo_caixa) !== 'SHARE' || !['ENTRADA', 'RECEITA'].includes(upper(row.fluxo))) {
    throw new FinanceError('A baixa exige uma entrada da Share', 'recebimento_share_origem_invalida', 409)
  }
  if (upper(row.status) === 'CANCELADO') throw new FinanceError('Lançamento cancelado não pode ser recebido', 'lancamento_cancelado', 409)
  if (['RECEBIDO', 'PAGO'].includes(upper(row.status)) || row.data_pagamento) return { ...row, idempotent: true }

  const paymentDate = text(body.data_pagamento ?? body.dataPagamento)
  if (!validSettlementDate(paymentDate)) throw new FinanceError('Data de recebimento inválida', 'data_pagamento_invalida')
  const bank = await resolveContaBancariaId(db, body.conta_bancaria_id ?? body.contaBancariaId ?? body.banco_recebimento ?? body.bancoPagamento)
  const shareBank = bank
    ? await db.prepare("SELECT id FROM contas_bancarias WHERE id = ? AND UPPER(tipo_caixa) = 'SHARE' AND ativo = 1").bind(bank).first<Row>()
    : null
  if (!shareBank) throw new FinanceError('Selecione uma conta bancária ativa da Share', 'conta_bancaria_share_invalida')

  const contas = await db.prepare('SELECT id, lancamentos_id, valor_centavos FROM contas_areceber WHERE lancamentos_id = ? AND UPPER(COALESCE(status, \'\')) <> \'CANCELADO\'').bind(lancamentoId).all<Row>()
  const contasVinculadas = contas.results ?? []
  let contaId: string
  let corrigirVinculoLegado = false
  if (contasVinculadas.length === 1) {
    contaId = String(contasVinculadas[0].id)
  } else if (contasVinculadas.length === 0
    && upper(row.origem_tipo) === 'RELATORIO_DESPESA_VIAGEM'
    && text(row.idempotency_key) === `RELATORIO_DESPESA_VIAGEM:${text(row.origem_id)}:REEMBOLSO_CLIENTE:LANCAMENTO_SHARE`) {
    const cotistaId = nullableText(row.cotista_aeronave_id)
    const contaRelatorio = await db.prepare(`SELECT id, lancamentos_id, valor_centavos FROM contas_areceber
      WHERE UPPER(COALESCE(origem_tipo, '')) = 'RELATORIO_DESPESA_VIAGEM' AND origem_id = ?
        AND idempotency_key = 'RELATORIO_DESPESA_VIAGEM:' || origem_id || ':CONTA_RECEBER'
        AND (? IS NULL OR cotista_id = ?) AND UPPER(COALESCE(status, '')) <> 'CANCELADO'
      LIMIT 2`).bind(row.origem_id, cotistaId, cotistaId).all<Row>()
    const candidatas = contaRelatorio.results ?? []
    if (candidatas.length !== 1 || asPositiveCents(candidatas[0].valor_centavos) !== asPositiveCents(row.valor_centavos)) {
      throw new FinanceError('A entrada precisa ter uma única conta a receber vinculada', 'conta_receber_vinculo_invalido', 409)
    }
    contaId = String(candidatas[0].id)
    corrigirVinculoLegado = Boolean(schema.get('contas_areceber')?.has('lancamentos_id') && String(candidatas[0].lancamentos_id ?? '') !== lancamentoId)
  } else {
    throw new FinanceError('A entrada precisa ter uma única conta a receber vinculada', 'conta_receber_vinculo_invalido', 409)
  }
  const comprovante = nullableText(body.comprovante_url ?? body.comprovante_pagamento_url ?? body.comprovantePagamentoUrl)
    ?? nullableText(row.comprovante_url)
  const forma = nullableText(body.forma_pagamento ?? body.formaPagamento)
  const pagoPor = nullableText(body.pago_por ?? body.pagoPor)
  const now = new Date().toISOString()
  const original = asPositiveCents(row.valor_centavos)
  const divergencia = dadosDivergenciaBaixa(body, original)
  const origemTipo = upper(row.origem_tipo)
  const grupoEntrada = `${upper(row.grupo_categoria)} ${upper(row.categoria_nome)}`
  const entradaReembolso = origemTipo === 'REEMBOLSO'
    || origemTipo === 'RELATORIO_DESPESA_VIAGEM'
    || grupoEntrada.includes('REEMBOLS')
  const linhasRateio = Array.isArray(body.rateio_linhas)
    ? (body.rateio_linhas as Row[]).filter((linha) => linha && typeof linha === 'object'
        && (Number(linha.percentual ?? linha.percentual_uso) > 0 || Number(linha.valor_centavos) > 0))
    : []
  const statements: D1PreparedStatement[] = []
  let descricaoEditada: string | null = null
  if (entradaReembolso) {
    if (!linhasRateio.length) throw new FinanceError('Informe o rateio completo da entrada de reembolso.', 'rateio_obrigatorio')
    if (!row.aeronave_id) throw new FinanceError('Aeronave obrigatória para criar o rateio.', 'aeronave_obrigatoria_para_rateio')

    const lancamentoCliente = origemTipo === 'RELATORIO_DESPESA_VIAGEM'
      ? await db.prepare(`SELECT * FROM lancamentos WHERE idempotency_key = ? AND tipo_caixa = 'CLIENTE' LIMIT 1`)
        .bind(`RELATORIO_DESPESA_VIAGEM:${text(row.origem_id)}:REEMBOLSO_CLIENTE:LANCAMENTO_CLIENTE`).first<Row>()
      : await db.prepare(`SELECT cl.* FROM reembolsos re JOIN lancamentos cl ON cl.id = re.lancamento_cliente_id
          WHERE re.conta_receber_id = ? LIMIT 1`).bind(contaId).first<Row>()
    if (!lancamentoCliente) throw new FinanceError('Despesa do cliente vinculada ao reembolso não encontrada.', 'lancamento_cliente_rateio_nao_encontrado', 409)

    const contaOriginal = await db.prepare('SELECT cotista_id FROM contas_areceber WHERE id = ?').bind(contaId).first<Row>()
    const linhas = await prepararLinhasRateioRecebimento(db, linhasRateio, {
      total: original,
      aeronaveId: text(row.aeronave_id),
      pagadorPadrao: nullableText(contaOriginal?.cotista_id) ?? nullableText(row.cotista_aeronave_id),
      data: paymentDate,
      forma,
      comprovante,
    })
    const tipoRateioInformado = body.tipo_rateio ?? body.tipoRateio
    const tipoRateio = normalizeRateioType(tipoRateioInformado ?? lancamentoCliente.tipo_rateio ?? row.tipo_rateio ?? 'VOO_EMPRESTIMO')
    descricaoEditada = nullableText(body.descricao)
    const dataEmissaoInformada = nullableText(body.data_emissao ?? body.dataEmissao)
    const dataVencimentoInformada = nullableText(body.data_vencimento ?? body.dataVencimento)
    for (const data of [dataEmissaoInformada, dataVencimentoInformada]) {
      if (data && !validSettlementDate(data)) throw new FinanceError('Data do lançamento inválida', 'data_invalida')
    }
    const dataEmissao = dataEmissaoInformada ?? nullableText(lancamentoCliente.data_emissao ?? row.data_emissao) ?? paymentDate
    const dataVencimento = dataVencimentoInformada ?? nullableText(lancamentoCliente.data_vencimento ?? row.data_vencimento) ?? dataEmissao

    // A baixa substitui o que existia: linhas reaproveitadas são atualizadas,
    // linhas ausentes são canceladas e parcelas antigas ficam como estorno.
    const existentes = (await db.prepare(`SELECT id, cotista_id FROM rateio_despesas
      WHERE lancamento_id = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO' ORDER BY rowid`)
      .bind(lancamentoCliente.id).all<Row>()).results || []
    const totalPago = linhas.reduce((soma, linha) => soma + linha.valorPago, 0)
    const coberto = totalPago >= original
    const mantidos = new Set<string>()
    const chaveIdempotencia = idempotencyKey(body) ?? `recebimento-share:${lancamentoId}`

    for (const linha of linhas) {
      const existente = existentes.find((rateio) => text(rateio.cotista_id) === linha.cotistaId)
      if (existente) mantidos.add(String(existente.id))
      const rateioId = existente ? String(existente.id) : id()
      const status = linha.valorPago >= linha.valorRateado || coberto ? 'REEMBOLSADO' : 'AGUARDANDO_REEMBOLSO'
      const valores: Row = {
        lancamento_id: lancamentoCliente.id,
        aeronave_id: row.aeronave_id,
        cotista_id: linha.cotistaId,
        data_emissao: dataEmissao,
        data_vencimento: dataVencimento,
        data_pagamento: linha.pagarAgora ? linha.dataPagamento : null,
        periodicidade: nullableText(lancamentoCliente.periodicidade ?? row.periodicidade),
        categoria_id: nullableText(lancamentoCliente.categoria_cliente_id),
        categoria_nome: nullableText(lancamentoCliente.categoria_nome ?? row.categoria_nome),
        subcategoria_1: nullableText(lancamentoCliente.subcategoria_1),
        subcategoria_2: nullableText(lancamentoCliente.subcategoria_2),
        subcategoria_3: nullableText(lancamentoCliente.subcategoria_3),
        subcategoria_4: nullableText(lancamentoCliente.subcategoria_4),
        tipo_rateio: tipoRateio,
        percentual_sociedade: linha.percentualSociedade,
        percentual_uso: linha.percentual,
        valor_total_centavos: original,
        valor_rateado_centavos: linha.valorRateado,
        valor_pago_real_centavos: linha.valorPago,
        pago_diretamente: 0,
        pago_por: linha.pagadorId,
        status,
        descricao_despesa: descricaoEditada ?? text(lancamentoCliente.descricao ?? row.descricao ?? 'Reembolso de despesa'),
        origem_tipo: origemTipo,
        origem_id: nullableText(row.origem_id),
        registrado_por: registradoPor,
        criado_por: userId,
        atualizado_em: now,
      }
      const campos = filtrarColunas(schema, 'rateio_despesas', valores)
      if (existente) {
        statements.push(estornarParcelasRateio(db, rateioId, now))
        statements.push(updateStatement(db, schema, 'rateio_despesas', campos, 'id = ?', [rateioId]))
      } else {
        statements.push(insertStatement(db, schema, 'rateio_despesas', { id: rateioId, ...campos },
          ['id', 'lancamento_id', 'cotista_id', 'aeronave_id', 'valor_rateado_centavos', 'valor_pago_real_centavos', 'status']))
      }
      if (linha.pagarAgora && linha.valorPago > 0) {
        statements.push(registrarParcela(db, 'rateio_despesas', {
          id: id(), rateio_id: rateioId, conta_receber_id: contaId,
          tipo_pagador: linha.pagadorId ? linha.tipoPagador : 'NAO_INFORMADO',
          pagador_cotista_id: linha.pagadorId && linha.tipoPagador === 'COTISTA' ? linha.pagadorId : null,
          pagador_holding_id: linha.pagadorId && linha.tipoPagador === 'HOLDING' ? linha.pagadorId : null,
          valor_centavos: linha.valorPago, data_pagamento: linha.dataPagamento,
          conta_bancaria_id: bank, comprovante_url: linha.comprovanteUrl, forma_pagamento: linha.formaPagamento,
          status: 'CONFIRMADO', idempotency_key: `${chaveIdempotencia}:${rateioId}`,
          criado_por: userId,
        }))
      }
    }
    for (const existente of existentes) {
      if (mantidos.has(String(existente.id))) continue
      statements.push(estornarParcelasRateio(db, String(existente.id), now))
      statements.push(updateStatement(db, schema, 'rateio_despesas', { status: 'CANCELADO', atualizado_em: now }, 'id = ?', [String(existente.id)]))
    }

    // Metadados editados no cartão são aplicados ao lançamento do cliente.
    const metadadosCliente = filtrarColunas(schema, 'lancamentos', {
      ...(descricaoEditada ? { descricao: descricaoEditada } : {}),
      ...(dataEmissaoInformada ? { data_emissao: dataEmissaoInformada } : {}),
      ...(dataVencimentoInformada ? { data_vencimento: dataVencimentoInformada } : {}),
      ...(tipoRateioInformado ? { tipo_rateio: tipoRateio } : {}),
      ...(coberto ? {
        status: 'PAGO',
        data_pagamento: paymentDate,
        pago_por: linhas.find((linha) => linha.pagadorId)?.pagadorId ?? null,
      } : {}),
    })
    if (Object.keys(metadadosCliente).length) {
      statements.push(updateStatement(db, schema, 'lancamentos', metadadosCliente, 'id = ?', [lancamentoCliente.id]))
    }
  }
  const detalhesLancamento: Row = {
    ...camposBaixaShare(schema, body, original),
    status: 'RECEBIDO', data_pagamento: paymentDate, conta_bancaria_id: bank,
    comprovante_url: comprovante, forma_pagamento: forma, atualizado_em: now,
    ...(schema.get('lancamentos')?.has('registrado_por') && registradoPor ? { registrado_por: registradoPor } : {}),
  }
  if (schema.get('lancamentos')?.has('pago_por')) detalhesLancamento.pago_por = pagoPor
  if (descricaoEditada) detalhesLancamento.descricao = descricaoEditada
  const dataEmissaoEntrada = nullableText(body.data_emissao ?? body.dataEmissao)
  const dataVencimentoEntrada = nullableText(body.data_vencimento ?? body.dataVencimento)
  if (dataEmissaoEntrada) detalhesLancamento.data_emissao = dataEmissaoEntrada
  if (dataVencimentoEntrada) detalhesLancamento.data_vencimento = dataVencimentoEntrada
  Object.assign(detalhesLancamento, filtrarColunas(schema, 'lancamentos', detalhesLancamento))
  const valoresConta: Row = {
    status: 'RECEBIDO', data_recebimento: paymentDate, data_pagamento: paymentDate,
    banco_recebimento: bank, comprovante_recebimento_url: comprovante, atualizado_em: now,
  }
  if (corrigirVinculoLegado) valoresConta.lancamentos_id = lancamentoId
  if (descricaoEditada && schema.get('contas_areceber')?.has('descricao')) valoresConta.descricao = descricaoEditada
  const camposConta = Object.fromEntries(Object.entries(valoresConta).filter(([campo]) => schema.get('contas_areceber')?.has(campo)))
  await db.batch([
    ...statements,
    updateStatement(db, schema, 'lancamentos', detalhesLancamento, 'id = ?', [lancamentoId]),
    updateStatement(db, schema, 'contas_areceber', camposConta, 'id = ?', [contaId]),
    auditStatement(db, schema, 'lancamentos', lancamentoId, 'BAIXA_RECEBIMENTO_SHARE', userId, original, divergencia.efetivo, divergencia.motivo ?? divergencia.observacoes, idempotencyKey(body)),
  ])
  return { ...(await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(lancamentoId).first<Row>()), idempotent: false }
}

export async function settlePayable(db: Database, payableId: string, body: Row, userId: string | null): Promise<Row> {
  const schema = await loadSchema(db)
  const registradoPor = await nomeResponsavelFinanceiro(db, userId)
  const row = await db.prepare('SELECT * FROM contas_apagar WHERE id = ?').bind(payableId).first<Row>()
  if (!row) throw new FinanceError('Conta a pagar não encontrada', 'nao_encontrado', 404)
  const requestKey = idempotencyKey(body)
  if (requestKey) {
    const prior = await db.prepare("SELECT id FROM auditoria_financeira WHERE entidade = 'contas_apagar' AND entidade_id = ? AND operacao = 'BAIXA' AND idempotency_key = ? LIMIT 1").bind(payableId, requestKey).first<Row>()
    if (prior) return { ...row, idempotent: true }
  }
  if (upper(row.status) === 'PAGO') return { ...row, idempotent: true }
  if (upper(row.status) === 'CANCELADO') throw new FinanceError('Conta cancelada não pode ser paga', 'conta_cancelada')

  const lancamentoId = nullableText(row.lancamentos_id ?? row.lancamento_id)
  const movimentoHoldingId = nullableText(row.movimentos_id)
  if (!lancamentoId && !movimentoHoldingId) throw new FinanceError('Conta a pagar sem lançamento ou movimento vinculado', 'origem_obrigatoria')
  const lancamento = lancamentoId
    ? await db.prepare('SELECT id, tipo_caixa, fluxo, status, comprovante_url FROM lancamentos WHERE id = ?').bind(lancamentoId).first<Row>()
    : null
  const movimentoHolding = movimentoHoldingId
    ? await db.prepare('SELECT id, holding_id, fluxo, status, comprovante_url FROM movimentos_holding WHERE id = ?').bind(movimentoHoldingId).first<Row>()
    : null
  if (lancamentoId && !lancamento) throw new FinanceError('Lançamento da conta a pagar não encontrado', 'lancamento_nao_encontrado')
  if (movimentoHoldingId && !movimentoHolding) throw new FinanceError('Movimento Holding da conta a pagar não encontrado', 'movimento_holding_nao_encontrado')
  const caixa = movimentoHolding ? 'HOLDING' : upper(lancamento?.tipo_caixa)
  const fluxo = upper(movimentoHolding?.fluxo ?? lancamento?.fluxo)
  if (!['SHARE', 'HOLDING'].includes(caixa) || !['SAIDA', 'DESPESA'].includes(fluxo)) {
    throw new FinanceError('A conta a pagar deve estar vinculada a uma despesa Share ou Holding', 'conta_pagar_origem_invalida')
  }

  const paymentDate = dateValue(body.data_pagamento ?? body.dataPagamento)
  const amount = asPositiveCents(row.valor_centavos)
  const divergencia = dadosDivergenciaBaixa(body, amount)
  if (divergencia.efetivo !== amount && (caixa !== 'SHARE' || !lancamentoId)) throw new FinanceError('Divergência nesta baixa exige um lançamento próprio da Share', 'divergencia_caixa_invalido', 409)
  const bank = await resolveContaBancariaId(db, body.conta_bancaria_id ?? body.banco_pagamento ?? body.bancoPagamento)
  if (!bank) throw new FinanceError('Conta bancária do pagamento não encontrada', 'conta_bancaria_obrigatoria')
  if (movimentoHolding) {
    const bankRow = await db.prepare("SELECT id FROM contas_bancarias WHERE id = ? AND tipo_caixa = 'HOLDING' AND holding_id = ? AND ativo = 1").bind(bank, movimentoHolding.holding_id).first<Row>()
    if (!bankRow) throw new FinanceError('A conta bancária não pertence à holding do movimento', 'conta_bancaria_holding_invalida')
  }
  const now = new Date().toISOString()
  const comprovante = nullableText(body.comprovante_url ?? body.comprovante_pagamento_url ?? body.comprovantePagamentoUrl)
    ?? nullableText(row.comprovante_pagamento_url)
    ?? nullableText(movimentoHolding?.comprovante_url)
    ?? nullableText(lancamento?.comprovante_url)
  // A solicitação de compra fica APROVADO até a conversão e CONVERTIDO depois;
  // nos dois casos a baixa deve concluí-la e avisar o solicitante.
  const purchase = lancamentoId
    ? await db.prepare("SELECT id, descricao, criado_por, solicitacao_compra_id FROM envio_despesas WHERE lancamento_id = ? AND tipo = 'share' AND status IN ('APROVADO', 'CONVERTIDO') LIMIT 1").bind(lancamentoId).first<Row>()
    : null
  const statements: D1PreparedStatement[] = [
    updateStatement(db, schema, 'contas_apagar', { status: 'PAGO', data_pagamento: paymentDate, banco_pagamento: bank, comprovante_pagamento_url: comprovante, atualizado_em: now }, 'id = ?', [payableId]),
    ...(lancamentoId ? [updateStatement(db, schema, 'lancamentos', { ...(caixa === 'SHARE' ? camposBaixaShare(schema, body, amount) : {}), status: 'PAGO', data_pagamento: paymentDate, conta_bancaria_id: bank, comprovante_url: comprovante, forma_pagamento: nullableText(body.forma_pagamento ?? body.formaPagamento), ...(schema.get('lancamentos')?.has('pago_por') ? { pago_por: nullableText(body.pago_por ?? body.pagoPor) } : {}), ...(schema.get('lancamentos')?.has('registrado_por') && registradoPor ? { registrado_por: registradoPor } : {}), atualizado_em: now }, 'id = ?', [lancamentoId])] : []),
    ...(movimentoHoldingId ? [updateStatement(db, schema, 'movimentos_holding', { status: 'PAGO', data_pagamento: paymentDate, conta_bancaria_id: bank, comprovante_url: comprovante, forma_pagamento: nullableText(body.forma_pagamento ?? body.formaPagamento), ...(schema.get('movimentos_holding')?.has('registrado_por') && registradoPor ? { registrado_por: registradoPor } : {}), atualizado_em: now }, 'id = ?', [movimentoHoldingId]), db.prepare("UPDATE rateio_hold SET status = 'PAGO', data_pagamento = ?, valor_pago_real_centavos = valor_rateado_centavos, atualizado_em = CURRENT_TIMESTAMP WHERE movimento_id = ? AND status <> 'CANCELADO'").bind(paymentDate, movimentoHoldingId)] : []),
    ...(lancamentoId && caixa === 'SHARE' ? await cobrancaReciboColaboradorStatements(db, schema, lancamentoId, paymentDate, userId) : []),
    auditStatement(db, schema, 'contas_apagar', payableId, 'BAIXA', userId, amount, divergencia.efetivo, divergencia.motivo ?? divergencia.observacoes, requestKey),
    ...(purchase ? [
      db.prepare("UPDATE envio_despesas SET status = 'CONCLUIDO', atualizado_em = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('APROVADO', 'CONVERTIDO')").bind(purchase.id),
      ...(purchase.solicitacao_compra_id ? [db.prepare("UPDATE solicitacoes_compra SET status = 'CONCLUIDA', data_atualizacao = CURRENT_TIMESTAMP WHERE id = ?").bind(purchase.solicitacao_compra_id)] : []),
      ...mensagemFinanceiraStatements(db, nullableText(purchase.criado_por), userId, 'Solicitação de compra concluída', `O pagamento da solicitação “${text(purchase.descricao)}” foi concluído em ${paymentDate}.`),
    ] : []),
  ]
  await db.batch(statements)
  return { ...(await db.prepare('SELECT * FROM contas_apagar WHERE id = ?').bind(payableId).first<Row>()), idempotent: false }
}

// Antes de complementar uma baixa antiga, preserve o valor e a data que já
// constam no rateio. Um recebimento sem vínculo ou sem data exige conciliação.
function parcelaAnterior(rateio: Row, contaId: string | null, holding = false) {
  const valor = Number(rateio.valor_pago_real_centavos || 0)
  if (valor <= 0 || (contaId && !rateio.data_pagamento)) return null
  const parcelas = JSON.parse(String(rateio.baixas_json || '[]')) as Row[]
  if (parcelas.some(p => p.status === 'CONFIRMADO' || p.status === 'ESTORNADO')) return null
  return {
    id: `ANTERIOR:${rateio.id}`, rateio_id: rateio.id, conta_receber_id: contaId,
    status: 'CONFIRMADO', valor_centavos: valor, data_pagamento: rateio.data_pagamento ?? null,
    tipo_pagador: asFlag(rateio.pago_diretamente) ? 'COTISTA' : holding ? 'HOLDING' : 'NAO_INFORMADO',
    pagador_holding_id: holding && !asFlag(rateio.pago_diretamente) ? rateio.pago_por : null,
    pagador_cotista_id: asFlag(rateio.pago_diretamente) ? rateio.pago_por : null,
    observacoes: 'Saldo pago registrado no rateio antes do detalhamento das parcelas.',
  }
}

type SaidaPagamento = 'DGA_BRADESCO' | 'CONTA_COTISTA'
type RealPayment = { idempotency_key?: string | null; data_pagamento?: string | null; conta_bancaria_id?: string | null; comprovante_url?: string | null; forma_pagamento?: string | null; observacoes?: string | null; tipo_pagador: 'COTISTA' | 'SHARE' | 'HOLDING'; pagador_cotista_id?: string | null; pagador_holding_id?: string | null; saida_pagamento?: SaidaPagamento | null; valor_centavos: number; rateios: Array<{ rateio_id: string; valor_centavos: number }> }

export async function settleReceivable(db: Database, receivableId: string, body: Row, userId: string | null, aoConfirmar: D1PreparedStatement[] = []): Promise<Row> {
  const schema = await loadSchema(db)
  const registradoPor = await nomeResponsavelFinanceiro(db, userId)
  const revision = await readSettlementRevision(db, `receber:${receivableId}`)
  const row = await db.prepare('SELECT * FROM contas_areceber WHERE id = ?').bind(receivableId).first<Row>()
  if (!row) throw new FinanceError('Conta a receber não encontrada', 'nao_encontrado', 404)
  const tabelaRateio = row.movimentos_id ? 'rateio_hold' : 'rateio_despesas'
  const parcelas = parcelasDoRateio(tabelaRateio)
  if (['RECEBIDO', 'PAGO'].includes(upper(row.status))) {
    const requested = Array.isArray(body.pagamentos) ? body.pagamentos as RealPayment[] : []
    const saved = (await db.prepare(`SELECT * FROM ${parcelas} WHERE conta_receber_id = ? AND status = 'CONFIRMADO'`).bind(receivableId).all<Row>()).results || []
    if (!requested.length || !requested.every(p => receiptReplayMatches(p, saved))) throw new FinanceError('Conta já recebida. Recarregue os dados antes de registrar outro pagamento.', 'conta_ja_recebida', 409)
    if (aoConfirmar.length) await db.batch(aoConfirmar)
    return { ...row, idempotent: true }
  }
  if (upper(row.status) === 'CANCELADO') throw new FinanceError('Conta a receber cancelada não pode ser baixada', 'conta_cancelada')

  const payments = Array.isArray(body.pagamentos) ? body.pagamentos as RealPayment[] : []
  if (!payments.length) throw new FinanceError('Informe pelo menos um pagador real', 'pagadores_obrigatorios')
  const total = asPositiveCents(row.valor_centavos)
  const movimentoHoldingId = nullableText(row.movimentos_id)
  const documentoSaida = ['NF_SAIDA', 'RECIBO_SAIDA'].includes(upper(row.origem_tipo))
  const holdingSaida = documentoSaida && Boolean(movimentoHoldingId)
  const reimbursement = await db.prepare('SELECT * FROM reembolsos WHERE conta_receber_id = ? LIMIT 1').bind(receivableId).first<Row>()
  const reembolsoReclassificado = text(reimbursement?.idempotency_key).startsWith(prefixoCorrecaoPagamentoDireto)
  const resolved = await resolveReceivableAllocation(db, row)
  const rateioLancamentoId = reimbursement
    ? nullableText(reimbursement.lancamento_cliente_id) ?? nullableText((await db.prepare("SELECT id FROM lancamentos WHERE origem_id = ? AND tipo_caixa = 'CLIENTE' LIMIT 1").bind(reimbursement.id).first<Row>())?.id) ?? resolved.lancamentoId
    : resolved.lancamentoId
  const shareId = resolved.shareLancamentoId ?? nullableText(row.lancamentos_id ?? row.lancamento_id)
  const shareLancamento = shareId
    ? await db.prepare('SELECT tipo_caixa, fluxo FROM lancamentos WHERE id = ?').bind(shareId).first<Row>()
    : null
  const isShareRevenue = upper(shareLancamento?.tipo_caixa) === 'SHARE'
    && ['ENTRADA', 'RECEITA'].includes(upper(shareLancamento?.fluxo))
  let rateios = { results: resolved.rateios }
  const statements: D1PreparedStatement[] = [settlementRevisionStatement(db, `receber:${receivableId}`, revision)]
  const rateiosLegadosShare = reimbursement && rateioLancamentoId && !(rateios.results || []).length && nullableText(reimbursement.lancamento_origem_id)
    ? await db.prepare("SELECT id, valor_rateado_centavos, valor_pago_real_centavos FROM rateio_despesas WHERE lancamento_id = ? AND status NOT IN ('CANCELADO')").bind(reimbursement.lancamento_origem_id).all<Row>()
    : { results: [] as Row[] }
  if (rateiosLegadosShare.results?.length) rateios = rateiosLegadosShare
  for (const rateio of rateiosLegadosShare.results || []) {
    statements.push(db.prepare('UPDATE rateio_despesas SET lancamento_id = ? WHERE id = ? AND lancamento_id = ?').bind(rateioLancamentoId, rateio.id, reimbursement!.lancamento_origem_id))
  }
  if (reimbursement && rateioLancamentoId) {
    for (const rateio of rateios.results || []) {
      if (nullableText(rateio.lancamento_id) && nullableText(rateio.lancamento_id) !== rateioLancamentoId) {
        statements.push(db.prepare('UPDATE rateio_despesas SET lancamento_id = ? WHERE id = ? AND lancamento_id = ?').bind(rateioLancamentoId, rateio.id, rateio.lancamento_id))
      }
    }
  }
  if (!rateios.results.length) throw new FinanceError('Obrigação sem rateio vinculado. Regularize a emissão antes de registrar o pagamento.', 'rateio_nao_vinculado', 409)
  if (documentoSaida && rateios.results.reduce((sum, r) => sum + Number(r.valor_rateado_centavos), 0) !== total) throw new FinanceError('Total dos rateios diferente do valor da conta. Regularize antes de receber.', 'rateio_total_divergente', 409)
  // O cartão de baixa permite editar o rateio; os ajustes valem para a própria baixa.
  const ajustesRateio = !movimentoHoldingId && Array.isArray(body.rateio_linhas)
    ? (body.rateio_linhas as Row[]).filter((linha) => linha && typeof linha === 'object')
    : []
  const idRateioInformado = new Map<string, string>()
  if (ajustesRateio.length) {
    const pagosConfirmados = new Set(((await db.prepare(`SELECT DISTINCT rateio_id FROM ${parcelas}
      WHERE conta_receber_id = ? AND status = 'CONFIRMADO'`).bind(receivableId).all<Row>()).results || []).map((parcela) => String(parcela.rateio_id)))
    const tipoInformado = body.tipo_rateio ?? body.tipoRateio
    const tipoRateio = tipoInformado ? normalizeRateioType(tipoInformado) : null
    const linhaDoRateio = (rateio: Row) => ajustesRateio.find((linha) => {
      const idLinha = nullableText(linha.rateio_id ?? linha.id)
      const cotistaLinha = nullableText(linha.cotista_id ?? linha.cotistaId)
      return (idLinha && idLinha === String(rateio.id)) || (cotistaLinha && cotistaLinha === nullableText(rateio.cotista_id))
    })
    const totalRateado = (rateios.results || []).reduce((sum, r) => sum + Number(r.valor_rateado_centavos || 0), 0)
    const percentuais = (rateios.results || []).map((r) => {
      const linha = linhaDoRateio(r)
      if (linha) return Number(linha.percentual ?? linha.percentual_uso ?? 0)
      return Number(r.percentual_uso) || (totalRateado > 0 ? round3((Number(r.valor_rateado_centavos || 0) / totalRateado) * 100) : 0)
    })
    if (percentuais.some((p) => !Number.isFinite(p) || p < 0)) {
      throw new FinanceError('Percentual do rateio inválido.', 'rateio_nao_confere_com_movimento')
    }
    // Novos cotistas do cartão ganham um rateio próprio no lançamento do cliente.
    const existentes = (rateios.results || []) as Row[]
    const modelo = existentes[0]
    const novos: { linha: Row; cotistaId: string; percentual: number; novoId: string; modeloCampos: Row | null }[] = []
    for (const linha of ajustesRateio) {
      const cotistaId = nullableText(linha.cotista_id ?? linha.cotistaId)
      const percentual = Number(linha.percentual ?? linha.percentual_uso ?? 0)
      if (!cotistaId || percentual <= 0 || existentes.some((r) => nullableText(r.cotista_id) === cotistaId)) continue
      novos.push({ linha, cotistaId, percentual, novoId: id(), modeloCampos: modelo ? { ...modelo } : null })
    }
    if (novos.length && (!modelo || !rateioLancamentoId)) throw new FinanceError('Regularize o rateio da despesa antes de incluir novos cotistas.', 'rateio_nao_vinculado', 409)
    if (Math.abs(percentuais.reduce((s, v) => s + v, 0) + novos.reduce((s, n) => s + n.percentual, 0) - 100) > 0.01) {
      throw new FinanceError('A soma dos percentuais do rateio deve ser 100%.', 'rateio_nao_confere_com_movimento')
    }
    const planos = [
      ...existentes.map((rateio, i) => ({ rateio: rateio as Row | null, linha: (linhaDoRateio(rateio) ?? null) as Row | null, percentual: percentuais[i], novoId: null as string | null })),
      ...novos.map((n) => ({ rateio: null as Row | null, linha: n.linha as Row | null, percentual: n.percentual, novoId: n.novoId as string | null })),
    ]
    const valoresRateio = planos.length ? allocateCentsByPercentages(total, planos.map((pl) => pl.percentual)) : []
    for (let i = 0; i < planos.length; i += 1) {
      const { rateio, linha, percentual, novoId } = planos[i]
      const valorNovo = valoresRateio[i]
      const pagoPor = linha ? nullableText(linha.pago_por ?? linha.pagoPorId) : null
      if (rateio) {
        idRateioInformado.set(String(rateio.id), String(rateio.id))
        if (rateio.cotista_id) idRateioInformado.set(`novo-${rateio.cotista_id}`, String(rateio.id))
        const mudou = valorNovo !== Number(rateio.valor_rateado_centavos) || percentual !== Number(rateio.percentual_uso ?? NaN)
        if (!mudou && !tipoRateio) continue
        if (pagosConfirmados.has(String(rateio.id)) || Number(rateio.valor_pago_real_centavos || 0) > 0) continue
        statements.push(updateStatement(db, schema, 'rateio_despesas', filtrarColunas(schema, 'rateio_despesas', {
          percentual_uso: percentual,
          valor_rateado_centavos: valorNovo,
          valor_total_centavos: total,
          ...(tipoRateio ? { tipo_rateio: tipoRateio } : {}),
          ...(pagoPor ? { pago_por: pagoPor } : {}),
          atualizado_em: new Date().toISOString(),
        }), 'id = ?', [String(rateio.id)]))
        rateio.valor_rateado_centavos = valorNovo
        rateio.percentual_uso = percentual
        if (linha) linha.rateio_id = String(rateio.id)
        continue
      }
      const criado = novos.find((n) => n.novoId === novoId)!
      const { id: _id, baixas_json: _baixas, ...camposModelo } = criado.modeloCampos as Row
      let cotistaAeronaveId = nullableText(linha?.cotista_aeronave_id)
      if ('cotista_aeronave_id' in camposModelo && !cotistaAeronaveId) {
        const aeronave = nullableText(linha?.aeronave_id) ?? nullableText((criado.modeloCampos as Row).aeronave_id)
        cotistaAeronaveId = nullableText((await db.prepare('SELECT id FROM cotista_aeronave WHERE cotista_id = ? AND aeronave_id = ? LIMIT 1').bind(criado.cotistaId, aeronave).first<Row>())?.id)
      }
      statements.push(insertStatement(db, schema, 'rateio_despesas', filtrarColunas(schema, 'rateio_despesas', {
        ...camposModelo,
        id: criado.novoId,
        cotista_id: criado.cotistaId,
        ...(cotistaAeronaveId ? { cotista_aeronave_id: cotistaAeronaveId } : {}),
        percentual_uso: percentual,
        valor_total_centavos: total,
        valor_rateado_centavos: valorNovo,
        valor_pago_real_centavos: 0,
        data_pagamento: null,
        pago_por: pagoPor,
        ...(tipoRateio ? { tipo_rateio: tipoRateio } : {}),
        status: 'AGUARDANDO_REEMBOLSO',
        baixas_json: '[]',
        atualizado_em: new Date().toISOString(),
      }), ['id', 'lancamento_id', 'cotista_id', 'aeronave_id', 'valor_rateado_centavos', 'valor_pago_real_centavos', 'status']))
      rateios.results = [...(rateios.results || []), {
        ...camposModelo, id: criado.novoId, cotista_id: criado.cotistaId, valor_rateado_centavos: valorNovo, valor_pago_real_centavos: 0,
        percentual_uso: percentual, status: 'AGUARDANDO_REEMBOLSO',
      }]
      idRateioInformado.set(nullableText(linha?.rateio_id ?? linha?.id) ?? `novo-${criado.cotistaId}`, criado.novoId)
      idRateioInformado.set(`novo-${criado.cotistaId}`, criado.novoId)
    }
    if (tipoRateio && nullableText(rateioLancamentoId) && schema.get('lancamentos')?.has('tipo_rateio')) {
      statements.push(updateStatement(db, schema, 'lancamentos', { tipo_rateio: tipoRateio }, 'id = ?', [String(rateioLancamentoId)]))
    }
    if (tipoRateio && nullableText(rateioLancamentoId) && schema.get('lancamentos')?.has('tipo_rateio')) {
      statements.push(updateStatement(db, schema, 'lancamentos', { tipo_rateio: tipoRateio }, 'id = ?', [String(rateioLancamentoId)]))
    }
  }
  const rateioIdReal = (valor: unknown) => idRateioInformado.get(text(valor)) ?? text(valor)
  const allowed = new Map((rateios.results || []).map(r => [String(r.id), Number(r.valor_rateado_centavos)]))
  const rateioPadraoId = (rateios.results || []).length === 1 ? String(rateios.results![0].id) : null
  const existingByRateio = new Map<string, number>()
  const paidByPayments = new Map<string, number>()
  const existingKeys = new Set<string>()
  const existing = await db.prepare(`SELECT * FROM ${parcelas} WHERE conta_receber_id = ? AND status = 'CONFIRMADO'`).bind(receivableId).all<Row>()
  for (const rateio of rateios.results || []) {
    const paid = Number(rateio.valor_pago_real_centavos || 0)
    if (paid > 0) existingByRateio.set(String(rateio.id), paid)
  }
  for (const payment of existing.results || []) {
    const rid = String(payment.rateio_id)
    const paidFromPayments = Number(payment.valor_centavos || 0)
    paidByPayments.set(rid, (paidByPayments.get(rid) || 0) + paidFromPayments)
    if (payment.idempotency_key) existingKeys.add(String(payment.idempotency_key).replace(/:[^:]+$/, ''))
  }
  for (const [rid, paid] of paidByPayments) {
    existingByRateio.set(rid, Math.max(existingByRateio.get(rid) || 0, paid))
  }
  let confirmadoAnterior = [...paidByPayments.values()].reduce((sum, value) => sum + value, 0)
  for (const [rid, paid] of existingByRateio) {
    if (paid === (paidByPayments.get(rid) || 0)) continue
    const rateio = rateios.results.find(r => r.id === rid)
    const anterior = documentoSaida && rateio ? parcelaAnterior(rateio, receivableId, holdingSaida) : null
    if (!anterior) throw new FinanceError('Rateio com baixa sem histórico conciliado nesta conta. Regularize o histórico antes de receber.', 'historico_pagamento_divergente', 409)
    statements.push(registrarParcela(db, tabelaRateio, anterior))
    confirmadoAnterior += anterior.valor_centavos
  }
  const requestKeys = new Set<string>()
  const acceptedPayments: RealPayment[] = []
  const distributed = new Map<string, number>()
  let newTotal = 0
  for (const payment of payments) {
    const paymentKey = nullableText(payment.idempotency_key)
    if (!paymentKey) throw new FinanceError('Identificador do pagamento é obrigatório', 'idempotency_key_obrigatoria')
    if (requestKeys.has(paymentKey)) throw new FinanceError('Pagamento repetido na mesma requisição', 'pagamento_repetido')
    requestKeys.add(paymentKey)
    if (existingKeys.has(paymentKey)) {
      if (!receiptReplayMatches(payment, existing.results || [])) throw new FinanceError('Chave do pagamento reutilizada com outros dados', 'idempotencia_conflitante', 409)
      continue
    }
    if (!['COTISTA', 'SHARE', 'HOLDING'].includes(payment.tipo_pagador)) throw new FinanceError('Tipo de pagador inválido', 'pagador_invalido')
    const saidaPagamento = nullableText(payment.saida_pagamento) as SaidaPagamento | null
    if (holdingSaida && !['DGA_BRADESCO', 'CONTA_COTISTA'].includes(String(saidaPagamento ?? ''))) {
      throw new FinanceError('Saída do pagamento inválida para baixa de holding', 'saida_pagamento_invalida')
    }
    if (holdingSaida && saidaPagamento === 'CONTA_COTISTA' && payment.tipo_pagador !== 'COTISTA') {
      throw new FinanceError('CONTA COTISTA exige um cotista como pagador', 'cotista_pagador_obrigatorio')
    }
    if (holdingSaida && saidaPagamento === 'DGA_BRADESCO' && payment.tipo_pagador !== 'HOLDING') {
      throw new FinanceError('DGA - BRADESCO exige a holding como pagadora', 'holding_pagadora_obrigatoria')
    }
    if (payment.tipo_pagador === 'COTISTA' && !payment.pagador_cotista_id) throw new FinanceError('Cotista pagador não informado', 'cotista_pagador_obrigatorio')
    if (payment.tipo_pagador === 'HOLDING' && !payment.pagador_holding_id) throw new FinanceError('Holding pagadora não informada', 'holding_pagadora_obrigatoria')
    if (payment.tipo_pagador === 'SHARE') throw new FinanceError('A Share não pode registrar recebimento de si própria. Use o fluxo de adiantamento ou pagamento ao fornecedor.', 'recebimento_da_propria_share')
    const payerTable = payment.tipo_pagador === 'COTISTA' ? 'cotista_aeronave' : 'holdings'
    const payerId = payment.tipo_pagador === 'COTISTA' ? payment.pagador_cotista_id : payment.pagador_holding_id
    if (!(await db.prepare(`SELECT id FROM ${payerTable} WHERE id = ?`).bind(payerId).first())) throw new FinanceError('Pagador não encontrado', 'pagador_invalido')
    const value = asPositiveCents(payment.valor_centavos)
    const allocations = Array.isArray(payment.rateios) && payment.rateios.length
      ? payment.rateios
      : rateioPadraoId ? [{ rateio_id: rateioPadraoId, valor_centavos: value }] : []
    if (!allocations.length) throw new FinanceError('Cada pagamento precisa de rateios', 'rateios_obrigatorios')
    if (!payment.data_pagamento || !validSettlementDate(String(payment.data_pagamento))) throw new FinanceError('Data do pagamento é obrigatória', 'data_pagamento_obrigatoria')
    if (new Set(allocations.map(a => rateioIdReal(a.rateio_id))).size !== allocations.length) throw new FinanceError('Rateio repetido no pagamento', 'rateio_repetido')
    const sum = allocations.reduce((n, x) => n + asPositiveCents(x.valor_centavos), 0)
    if (sum !== value) throw new FinanceError('A distribuição dos rateios não confere com o pagamento', 'distribuicao_pagamento_invalida')
    const date = dateValue(payment.data_pagamento ?? body.data_recebimento ?? body.dataRecebimento)
    const bank = await resolveContaBancariaId(db, payment.conta_bancaria_id ?? body.conta_bancaria_id ?? body.banco_recebimento ?? body.bancoRecebimento ?? body.conta_bancaria ?? body.contaBancaria)
    if (!bank) throw new FinanceError('Conta bancária do pagamento não encontrada', 'conta_bancaria_obrigatoria')
    for (const allocation of allocations) {
      const rid = rateioIdReal(allocation.rateio_id)
      const cents = asPositiveCents(allocation.valor_centavos)
      if (!allowed.has(rid)) throw new FinanceError('Rateio não pertence à conta a receber', 'rateio_fora_da_conta')
      distributed.set(rid, (distributed.get(rid) || 0) + cents)
      statements.push(registrarParcela(db, tabelaRateio, { id: id(), rateio_id: rid, conta_receber_id: receivableId, tipo_pagador: payment.tipo_pagador, pagador_cotista_id: payment.pagador_cotista_id || null, pagador_holding_id: payment.pagador_holding_id || null, valor_centavos: cents, data_pagamento: date, conta_bancaria_id: bank, comprovante_url: nullableText(payment.comprovante_url), forma_pagamento: nullableText(payment.forma_pagamento), observacoes: nullableText(payment.observacoes), status: 'CONFIRMADO', idempotency_key: `${paymentKey}:${rid}`, criado_por: userId }))
    }
    newTotal += value
    acceptedPayments.push(payment)
  }
  if (confirmadoAnterior + newTotal > total) throw new FinanceError('O pagamento excede o saldo da conta a receber', 'conta_receber_excedida')
  if (!acceptedPayments.length) {
    if (aoConfirmar.length) await db.batch(aoConfirmar)
    return { ...row, idempotent: true }
  }

  const finalTotal = confirmadoAnterior + newTotal
  const divergencia = dadosDivergenciaBaixa(body, newTotal)
  const temDivergencia = divergencia.efetivo !== newTotal
  // Diferenças são do caixa da Share, não alteram a obrigação nem o rateio.
  // Uma única baixa integral permite identificar inequivocamente banco e pagador.
  if (temDivergencia && (!isShareRevenue || !shareId || movimentoHoldingId || confirmadoAnterior !== 0 || acceptedPayments.length !== 1 || finalTotal !== total)) {
    throw new FinanceError('Divergência com rateio exige recebimento integral único no caixa Share, sem holding nem parcelas anteriores', 'divergencia_rateio_invalida', 409)
  }
  const novoStatusConta = finalTotal >= total ? 'RECEBIDO' : 'EM_ABERTO'
  const lastPayment = acceptedPayments[acceptedPayments.length - 1]
  const lastDate = dateValue(lastPayment.data_pagamento ?? body.data_recebimento ?? body.dataRecebimento)
  const lastBank = await resolveContaBancariaId(db, lastPayment.conta_bancaria_id ?? body.conta_bancaria_id ?? body.banco_recebimento ?? body.bancoRecebimento ?? body.conta_bancaria ?? body.contaBancaria)
  statements.push(updateStatement(db, schema, 'contas_areceber', { status: novoStatusConta, data_recebimento: lastDate, data_pagamento: lastDate, banco_recebimento: lastBank, comprovante_recebimento_url: nullableText(lastPayment.comprovante_url ?? body.comprovante_url ?? body.comprovanteRecebimentoUrl), atualizado_em: new Date().toISOString() }, 'id = ?', [receivableId]))
  for (const r of rateios.results || []) {
    const rid = String(r.id)
    if (!distributed.has(rid)) continue
    const paymentForRateio = [...acceptedPayments].reverse().find(p => (p.rateios?.length ? p.rateios : [{ rateio_id: rateioPadraoId }]).some(a => rateioIdReal(a.rateio_id) === rid))!
    const paid = (existingByRateio.get(rid) || 0) + (distributed.get(rid) || 0)
    const expected = Number(r.valor_rateado_centavos)
    const status = documentoSaida
      ? paid >= expected ? 'PAGO' : 'EM_ABERTO'
      : movimentoHoldingId
      ? paid >= expected ? 'PAGO' : 'EM_ABERTO'
      : paid >= expected ? 'REEMBOLSADO' : paid > 0 ? 'EM_ABERTO' : 'AGUARDANDO_REEMBOLSO'
    const rateioTable = movimentoHoldingId ? 'rateio_hold' : 'rateio_despesas'
    const rateioColumns = schema.get(rateioTable)
    statements.push(updateStatement(db, schema, rateioTable, {
      valor_pago_real_centavos: paid,
      status,
      data_pagamento: paymentForRateio.data_pagamento,
      ...(rateioColumns?.has('pago_diretamente') && (holdingSaida || isShareRevenue)
        ? { pago_diretamente: holdingSaida ? (paymentForRateio.saida_pagamento === 'CONTA_COTISTA' ? 1 : 0) : 1 }
        : {}),
      ...((documentoSaida || reembolsoReclassificado || (Boolean(reimbursement) && Boolean(paymentForRateio.pagador_cotista_id)
        && nullableText(paymentForRateio.pagador_cotista_id) !== nullableText(r.cotista_id))) && rateioColumns?.has('pago_por')
        ? { pago_por: paymentForRateio.pagador_cotista_id ?? paymentForRateio.pagador_holding_id ?? null } : {}),
      ...(documentoSaida && rateioColumns?.has('url_doc') ? { url_doc: nullableText(paymentForRateio.comprovante_url) } : {}),
      atualizado_em: new Date().toISOString(),
    }, 'id = ?', [rid]))
  }
  if (shareId) {
    const totalDevido = (rateios.results || []).reduce((sum, r) => sum + Number(r.valor_rateado_centavos || 0), 0)
    const totalPago = (rateios.results || []).reduce((sum, r) => sum + (existingByRateio.get(String(r.id)) || 0) + (distributed.get(String(r.id)) || 0), 0)
    const allPaid = totalPago >= totalDevido
    if (novoStatusConta === 'RECEBIDO' || isShareRevenue) statements.push(updateStatement(db, schema, 'lancamentos', {
      ...(novoStatusConta === 'RECEBIDO' ? {
        status: reimbursement ? 'REEMBOLSADO' : 'RECEBIDO',
        data_pagamento: lastDate,
        conta_bancaria_id: lastBank,
        comprovante_url: nullableText(lastPayment.comprovante_url ?? body.comprovante_url ?? body.comprovanteRecebimentoUrl),
        forma_pagamento: nullableText(lastPayment.forma_pagamento ?? body.forma_pagamento ?? body.formaPagamento),
      } : {}),
      ...(isShareRevenue && !movimentoHoldingId && novoStatusConta === 'RECEBIDO' ? camposBaixaShare(schema, body, temDivergencia ? newTotal : finalTotal) : {}),
      ...(isShareRevenue ? { pago_diretamente: holdingSaida ? (lastPayment.saida_pagamento === 'CONTA_COTISTA' ? 1 : 0) : 1 } : {}),
      ...(documentoSaida ? { pago_por: lastPayment.pagador_cotista_id ?? lastPayment.pagador_holding_id ?? null } : {}),
      ...(schema.get('lancamentos')?.has('registrado_por') && registradoPor ? { registrado_por: registradoPor } : {}),
      atualizado_em: new Date().toISOString(),
    }, 'id = ?', [shareId]))
    const client = rateioLancamentoId && rateioLancamentoId !== shareId ? { id: rateioLancamentoId } : null
    if (client && allPaid) {
      const clientColumns = schema.get('lancamentos')
      statements.push(updateStatement(db, schema, 'lancamentos', {
        status: 'PAGO',
        data_pagamento: lastDate,
        ...(clientColumns?.has('conta_bancaria_id') ? { conta_bancaria_id: lastBank } : {}),
        ...(clientColumns?.has('comprovante_url') ? { comprovante_url: nullableText(lastPayment.comprovante_url ?? body.comprovante_url ?? body.comprovanteRecebimentoUrl) } : {}),
        ...(clientColumns?.has('forma_pagamento') ? { forma_pagamento: nullableText(lastPayment.forma_pagamento ?? body.forma_pagamento ?? body.formaPagamento) } : {}),
        ...(clientColumns?.has('pago_por') ? { pago_por: lastPayment.pagador_cotista_id ?? lastPayment.pagador_holding_id ?? null } : {}),
        ...(clientColumns?.has('pago_diretamente') ? { pago_diretamente: documentoSaida ? 1 : 0 } : {}),
        ...(clientColumns?.has('registrado_por') && registradoPor ? { registrado_por: registradoPor } : {}),
        atualizado_em: new Date().toISOString(),
      }, 'id = ?', [client.id]))
    }
  }
  if (movimentoHoldingId) {
    const totalDevido = (rateios.results || []).reduce((sum, r) => sum + Number(r.valor_rateado_centavos || 0), 0)
    const totalPago = (rateios.results || []).reduce((sum, r) => sum + (existingByRateio.get(String(r.id)) || 0) + (distributed.get(String(r.id)) || 0), 0)
    const allPaid = totalPago >= totalDevido
    const movementColumns = schema.get('movimentos_holding')
    statements.push(updateStatement(db, schema, 'movimentos_holding', {
      status: allPaid ? 'PAGO' : 'EM_ABERTO',
      data_pagamento: allPaid ? lastDate : null,
      ...(movementColumns?.has('conta_bancaria_id') ? { conta_bancaria_id: allPaid ? lastBank : null } : {}),
      comprovante_url: allPaid ? nullableText(lastPayment.comprovante_url ?? body.comprovante_url ?? body.comprovanteRecebimentoUrl) : null,
      forma_pagamento: allPaid ? nullableText(lastPayment.forma_pagamento ?? body.forma_pagamento ?? body.formaPagamento) : null,
      ...(movementColumns?.has('pago_por') ? { pago_por: allPaid ? lastPayment.pagador_cotista_id ?? lastPayment.pagador_holding_id ?? null : null } : {}),
      ...(movementColumns?.has('pago_diretamente') ? { pago_diretamente: allPaid ? (holdingSaida ? (lastPayment.saida_pagamento === 'CONTA_COTISTA' ? 1 : 0) : 1) : 0 } : {}),
      ...(movementColumns?.has('registrado_por') && registradoPor ? { registrado_por: registradoPor } : {}),
      atualizado_em: new Date().toISOString(),
    }, 'id = ?', [movimentoHoldingId]))
  }
  statements.push(auditStatement(db, schema, 'contas_areceber', receivableId, 'BAIXA', userId, newTotal, confirmadoAnterior + divergencia.efetivo, divergencia.motivo ?? divergencia.observacoes, nullableText(body.idempotency_key)))
  if (reimbursement && novoStatusConta === 'RECEBIDO') {
    statements.push(db.prepare("UPDATE reembolsos SET status = 'REEMBOLSADO', recebido_em = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ? AND status <> 'REEMBOLSADO'").bind(lastDate, reimbursement.id))
    statements.push(db.prepare(`UPDATE lancamentos SET reembolso_quitado = CASE WHEN
        COALESCE((SELECT SUM(cr.valor_centavos) FROM reembolsos re
          JOIN contas_areceber cr ON cr.id=re.conta_receber_id
          WHERE re.lancamento_origem_id=lancamentos.id AND re.status<>'CANCELADO'
            AND cr.status IN ('RECEBIDO','PAGO')),0) >= valor_centavos
        THEN 1 ELSE 0 END, atualizado_em=CURRENT_TIMESTAMP WHERE id=?`)
      .bind(reimbursement.lancamento_origem_id))
  }
  if (row.recibos_saida_id) statements.push(updateStatement(db, schema, 'recibos_saida', { status: novoStatusConta, atualizado_em: new Date().toISOString() }, 'id = ?', [row.recibos_saida_id]))
  if (row.nf_saida_id && schema.get('notas_fiscais_saida')?.has('status')) statements.push(updateStatement(db, schema, 'notas_fiscais_saida', { status: novoStatusConta }, 'id = ?', [row.nf_saida_id]))
  await commitSettlement(db, [...statements, ...aoConfirmar])
  const updated = await db.prepare('SELECT * FROM contas_areceber WHERE id = ?').bind(receivableId).first<Row>()
  const updatedRateios = movimentoHoldingId
    ? await db.prepare(`SELECT id, socio_id AS cotista_id, valor_rateado_centavos, valor_pago_real_centavos, status FROM rateio_hold WHERE ${holdingMovementColumn(schema)} = ? ORDER BY rowid`).bind(movimentoHoldingId).all<Row>()
    : rateios.results.length
    ? await db.prepare(`SELECT id, cotista_id, valor_rateado_centavos, valor_pago_real_centavos, status FROM rateio_despesas WHERE id IN (${rateios.results.map(() => '?').join(',')}) ORDER BY id`).bind(...rateios.results.map(rateio => rateio.id)).all<Row>()
    : { results: [] as Row[] }
  return { ...updated, idempotent: false, pagamentos: acceptedPayments, rateios: updatedRateios.results || [] }
}

export async function enqueueFinance(
  db: Database,
  operation: FinanceOperation,
  payload: Row,
): Promise<Row> {
  const schema = await loadSchema(db)
  requireTable(schema, 'financeiro_fila', [
    'id',
    'operacao',
    'payload_json',
    'status',
    'tentativas',
    'erro',
    'processado_em',
    'proxima_tentativa_em',
  ])
  if (!['DESPESA', 'RECEITA', 'REEMBOLSO'].includes(operation)) {
    throw new FinanceError('Operação de fila inválida', 'operacao_fila_invalida')
  }
  const queueId = id()
  await db.batch([
    insertStatement(
      db,
      schema,
      'financeiro_fila',
      {
        id: queueId,
        operacao: operation,
        payload_json: JSON.stringify(payload),
        status: 'PENDENTE',
        tentativas: 0,
      },
      ['id', 'operacao', 'payload_json'],
    ),
  ])
  return { id: queueId, status: 'PENDENTE' }
}

export async function processFinanceQueue(
  db: Database,
  userId: string | null,
  limit = 20,
): Promise<Row[]> {
  const schema = await loadSchema(db)
  requireTable(schema, 'financeiro_fila', [
    'id',
    'operacao',
    'payload_json',
    'status',
    'tentativas',
    'erro',
    'processado_em',
    'proxima_tentativa_em',
  ])
  await db.prepare(`UPDATE financeiro_fila
      SET status = CASE WHEN tentativas >= 5 THEN 'ERRO' ELSE 'PENDENTE' END,
          erro = CASE WHEN tentativas >= 5 THEN 'limite_de_tentativas_excedido' ELSE 'claim_expirado' END,
          processando_em = NULL,
          proxima_tentativa_em = CASE WHEN tentativas >= 5 THEN NULL ELSE datetime('now', '+1 minute') END
    WHERE status = 'PROCESSANDO'
      AND datetime(COALESCE(processando_em, criado_em)) < datetime('now', '-15 minutes')`).run()
  const rows = await db
    .prepare(
      `SELECT * FROM financeiro_fila
        WHERE status = 'PENDENTE' AND tentativas < 5
          AND (proxima_tentativa_em IS NULL OR datetime(proxima_tentativa_em) <= datetime('now'))
        ORDER BY criado_em
        LIMIT ?`,
    )
    .bind(Math.min(Math.max(limit, 1), 100))
    .all<Row>()

  const result: Row[] = []
  for (const row of rows.results || []) {
    try {
      const claimed = await db
        .prepare(
          `UPDATE financeiro_fila
              SET status = 'PROCESSANDO',
                  processando_em = CURRENT_TIMESTAMP,
                  tentativas = tentativas + 1
            WHERE id = ?
              AND status = 'PENDENTE'`,
        )
        .bind(row.id)
        .run()

      if (!claimed.meta.changes) {
        result.push({ id: row.id, status: 'IGNORADO', motivo: 'item_ja_reservado' })
        continue
      }

      const payload = JSON.parse(String(row.payload_json)) as Row
      const operation = upper(row.operacao) as FinanceOperation

      if (operation === 'DESPESA') {
        await createExpense(db, payload, userId)
      } else if (operation === 'RECEITA') {
        await issueRevenue(db, payload, userId)
      } else if (operation === 'REEMBOLSO') {
        await createReimbursement(db, payload, userId)
      } else {
        throw new FinanceError(
          `Operação de fila inválida: ${operation}`,
          'operacao_fila_invalida',
        )
      }

      await db
        .prepare(
          `UPDATE financeiro_fila
              SET status = 'PROCESSADO',
                  processado_em = CURRENT_TIMESTAMP,
                  processando_em = NULL,
                  erro = NULL,
                  proxima_tentativa_em = NULL
            WHERE id = ?
              AND status = 'PROCESSANDO'`,
        )
        .bind(row.id)
        .run()

      result.push({ id: row.id, status: 'PROCESSADO' })
    } catch (error) {
      const permanent = error instanceof FinanceError
      const mensagem = error instanceof Error ? error.message : String(error)
      const backoff = FILA_BACKOFF_MINUTOS[Math.min(Number(row.tentativas ?? 0), FILA_BACKOFF_MINUTOS.length - 1)]
      await db
        .prepare(
          `UPDATE financeiro_fila
              SET status = CASE WHEN ? = 1 OR tentativas >= 5 THEN 'ERRO' ELSE 'PENDENTE' END,
                  processando_em = NULL,
                  erro = ?,
                  proxima_tentativa_em = CASE WHEN ? = 1 OR tentativas >= 5 THEN NULL ELSE datetime('now', '+' || ? || ' minutes') END
            WHERE id = ?
              AND status = 'PROCESSANDO'`,
        )
        .bind(permanent ? 1 : 0, mensagem, permanent ? 1 : 0, backoff, row.id)
        .run()

      result.push({
        id: row.id,
        status: permanent || Number(row.tentativas ?? 0) >= 5 ? 'ERRO' : 'PENDENTE',
        erro: mensagem,
        ...(permanent || Number(row.tentativas ?? 0) >= 5 ? {} : { proxima_tentativa_em: `+${backoff}m` }),
      })
    }
  }
  return result
}

async function createReimbursementFinance(db: Database, schema: SchemaCache, command: Row, input: Row, receiptId: string, userId: string | null): Promise<{ shareLancamentoId: string; clienteLancamentoId: string | null; contaReceberId: string | null }> {
  const { shareLancamentoId, statements } = await prepareReimbursementFinance(db, schema, command, input, receiptId, userId)
  await db.batch(statements)
  return { shareLancamentoId, clienteLancamentoId: null, contaReceberId: null }
}

async function prepareReimbursementFinance(db: Database, schema: SchemaCache, command: Row, input: Row, receiptId: string, userId: string | null) {
  const receiptMeta = await db.prepare('SELECT numero_recibo, url_recibo FROM recibos WHERE id = ? LIMIT 1').bind(receiptId).first<{ numero_recibo: string | null; url_recibo: string | null }>()
  const fornecedorId = nullableText(command.fornecedor_id ?? command.fornecedores_favoritos_id)
  const fornecedor = await buscarFornecedor(db, fornecedorId) ?? await resolverFornecedor(db, fornecedorId, command.fornecedor_nome ?? command.fornecedor)
  const abastecimentosId = await linkedAbastecimentoId(db, receiptId)
  const categoriaClienteId = nullableText(input.holding_id ? command.categoria_cliente_id : input.categoria_movimentacao_id)
  const categoriaShare = await db.prepare(`
    SELECT id FROM categoria_movimentacao_share
     WHERE categoria_cliente_id = ?1 OR id = ?2
     ORDER BY CASE WHEN id = ?2 THEN 0 ELSE 1 END, id LIMIT 1
  `).bind(categoriaClienteId, input.holding_id ? nullableText(input.categoria_movimentacao_id) : null).first<{ id: string }>()
  if (!categoriaShare?.id) {
    throw new FinanceError(
      'A categoria Share vinculada à categoria cliente selecionada não foi encontrada',
      'categoria_share_vinculada_nao_encontrada',
    )
  }
  const shareCategory = await resolveShareLancamentoCategory(db, categoriaShare?.id)
  const cotista = await db.prepare(`
    SELECT id FROM cotista_aeronave
     WHERE id = ? OR (cliente_id = ? AND aeronave_id = ?)
     ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1
  `).bind(command.cotista_aeronave_id || '', input.cliente_id || '', input.aeronave_id || '', command.cotista_aeronave_id || '').first<{ id: string }>()
  const cotistaId = cotista?.id ?? null
  const clienteId = input.holding_id ? null : nullableText(input.cliente_id || (input.pagador_tipo === 'cliente' ? input.pagador_id : ''))
  if (!cotistaId && !clienteId && !input.holding_id) throw new FinanceError('Cliente ou cotista é obrigatório para o reembolso', 'pagador_reembolso_obrigatorio')

  const shareLancamentoId = id()
  const amount = asPositiveCents(input.valor_centavos)
  const statements = [
    insertStatement(db, schema, 'lancamentos', {
      id: shareLancamentoId,
      aeronave_id: input.aeronave_id,
      abastecimentos_id: abastecimentosId,
      cotista_aeronave_id: cotistaId,
      cliente_id: clienteId,
      descricao: input.descricao,
      categoria_share_id: shareCategory.categoria_share_id,
      categoria_cliente_id: categoriaClienteId,
      categoria_nome: shareCategory.categoria_nome,
      grupo_categoria: shareCategory.grupo_categoria,
      fluxo: 'SAIDA',
      tipo_caixa: 'SHARE',
      valor_centavos: amount,
      status: 'EM_ABERTO',
      escopo_financeiro: 'CAIXA_SHARE',
      data_emissao: input.data_emissao,
      data_vencimento: input.data_vencimento || input.data_emissao,
      numero_voo: nullableText(input.numero_voo),
      ...receiptDocumentNumberFields(input.categoria_movimentacao_id, input.numero_documento_anexo),
      subcategoria_1: nullableText(input.subcategoria_1),
      subcategoria_2: nullableText(input.subcategoria_2),
      subcategoria_3: nullableText(input.subcategoria_3),
      subcategoria_4: nullableText(input.subcategoria_4),
      fornecedores_favoritos_id: fornecedor?.id ?? null,
      fornecedor_nome: nullableText(fornecedor?.nome_completo),
      pago_diretamente: 0,
      reembolsavel: 1,
      reembolso_quitado: 0,
      numero_recibo: nullableText(receiptMeta?.numero_recibo),
      url_recibo: nullableText(receiptMeta?.url_recibo),
      origem_tipo: 'RECIBO_REEMBOLSO',
      origem_id: receiptId,
      idempotency_key: `recibo-reembolso:${receiptId}`,
      criado_por: userId,
      observacoes: nullableText(input.observacoes),
    }, ['id', 'descricao', 'fluxo', 'valor_centavos']),
    linkStatement(db, schema, 'RECIBO', receiptId, 'LANCAMENTO', shareLancamentoId, 'RECIBO_LANCAMENTO', userId),
    auditStatement(db, schema, 'lancamentos', shareLancamentoId, 'CRIACAO_DESPESA_REEMBOLSO', userId, null, amount, null, `recibo-reembolso:${receiptId}`),
  ]
  return { shareLancamentoId, statements }
}

type ReceiptFinanceBuilder = (
  db: Database,
  schema: SchemaCache,
  command: Row,
  input: Row,
  receiptId: string,
  userId: string | null,
) => Promise<Row>

async function buildReceiptColaborador(
  db: Database,
  _schema: SchemaCache,
  command: Row,
  input: Row,
  receiptId: string,
  userId: string | null,
): Promise<Row> {
  if (!text(input.colaborador_id)) {
    throw new FinanceError(
      'Colaborador é obrigatório para este recibo',
      'colaborador_obrigatorio',
    )
  }

  const grupoCategoria = upper(command.grupo_categoria ?? input.grupo_categoria)
  const categoriaInformadaId = text(input.categoria_movimentacao_id)
  const despesaAeronave = grupoCategoria === 'DESPESAS REEMBOLSÁVEIS'
  const categoriaCliente = despesaAeronave
    ? await db.prepare('SELECT id FROM categoria_movimentacao_cliente WHERE id = ? LIMIT 1')
      .bind(categoriaInformadaId).first<{ id: string }>()
    : null
  const categoriaShare = despesaAeronave
    ? await db.prepare(`SELECT id, nome, grupo_categoria FROM categoria_movimentacao_share
        WHERE categoria_cliente_id = ? ORDER BY id LIMIT 1`)
      .bind(categoriaInformadaId).first<{ id: string; nome: string | null; grupo_categoria: string | null }>()
    : await db.prepare('SELECT id, nome, grupo_categoria FROM categoria_movimentacao_share WHERE id = ? LIMIT 1')
      .bind(categoriaInformadaId).first<{ id: string; nome: string | null; grupo_categoria: string | null }>()
  if (despesaAeronave && !categoriaCliente) {
    throw new FinanceError('Categoria de cliente não encontrada', 'categoria_cliente_nao_encontrada')
  }
  if (!categoriaShare?.id || !categoriaShare.nome || !categoriaShare.grupo_categoria) {
    throw new FinanceError(
      despesaAeronave
        ? 'Categoria cliente não possui categoria Share vinculada'
        : 'Categoria Share inválida',
      despesaAeronave ? 'categoria_share_vinculada_nao_encontrada' : 'categoria_share_invalida',
    )
  }

  const receiptMeta = await db.prepare('SELECT numero_recibo, url_recibo FROM recibos WHERE id = ? LIMIT 1')
    .bind(receiptId).first<{ numero_recibo: string | null; url_recibo: string | null }>()

  return createExpense(db, {
    ...command,
    tipo_caixa: 'SHARE',
    fluxo: 'SAIDA',
    categoria_id: categoriaShare.id,
    categoria_cliente_id: categoriaCliente?.id ?? null,
    categoria_nome: categoriaShare.nome,
    grupo_categoria: categoriaShare.grupo_categoria,
    sem_rateio: true,
    colaborador_id: input.colaborador_id,
    pago_diretamente: false,
    reembolsavel: false,
    numero_recibo: receiptMeta?.numero_recibo ?? null,
    url_recibo: receiptMeta?.url_recibo ?? null,
    idempotency_key: `recibo-colaborador:${receiptId}`,
  }, userId, { internal: true })
}

/**
 * Recibo de pagamento: o cotista pagou direto do caixa dele. O lançamento serve
 * de extrato e o rateio registra quem deve ao pagador:
 * - a linha do pagador recebe valor_pago_real = total pago;
 * - as demais linhas ficam com valor_pago_real = 0 e status EM_ABERTO, o que
 *   gera o ajuste no balanço.
 * O tipo de rateio TODOS/IGUAL divide igualmente entre os cotistas da aeronave.
 */
async function buildReceiptPagamento(
  db: Database,
  _schema: SchemaCache,
  command: Row,
  input: Row,
  receiptId: string,
  userId: string | null,
): Promise<Row> {
  const pagadorCotista = ['cotista_aeronave', 'cliente'].includes(String(input.pagador_tipo))

  if (pagadorCotista && !text(input.pagador_id)) {
    throw new FinanceError(
      'Cliente ou cotista pagador é obrigatório para recibo de pagamento',
      'pagador_obrigatorio',
    )
  }

  const linhasInformadas = await receiptAllocationLines(db, command, input)
  if (!pagadorCotista) {
    const rateioLinhas = linhasRateioPagasPelaEmpresa(linhasInformadas)
    return createExpense(db, {
      ...command,
      recibo_id: receiptId,
      tipo_caixa: rateioLinhas.length ? 'CLIENTE' : 'SHARE',
      fluxo: 'SAIDA',
      categoria_id: input.categoria_movimentacao_id,
      categoria_cliente_id: rateioLinhas.length ? input.categoria_movimentacao_id : null,
      aeronave_id: input.aeronave_id || command.aeronave_id,
      rateio_linhas: rateioLinhas,
      sem_rateio: !rateioLinhas.length,
      pago_diretamente: false,
      reembolsavel: false,
      idempotency_key: `recibo-pagamento:${receiptId}`,
    }, userId, { internal: true })
  }

  const pagadorId = text(input.pagador_id)
  const aeronaveInformada = text(input.aeronave_id || command.aeronave_id)
  const cotista = await db.prepare(`
    SELECT id, aeronave_id, socio_id, percentual_sociedade
      FROM cotista_aeronave
     WHERE ((id = ?1 AND ?2 = 'cotista_aeronave')
        OR (cliente_id = ?1 AND ?2 = 'cliente'))
       AND (?3 = '' OR aeronave_id = ?3)
     ORDER BY CASE WHEN aeronave_id = ?3 AND ?3 <> '' THEN 0 ELSE 1 END, id
     LIMIT 1
  `).bind(pagadorId, String(input.pagador_tipo), aeronaveInformada).first<{ id: string; aeronave_id: string; socio_id: string | null; percentual_sociedade: number | null }>()

  // Pagador que não é cotista da aeronave, mas informou o rateio entre os cotistas.
  if (!cotista?.id) {
    if (input.pagador_tipo === 'cliente' && linhasInformadas.length) {
      return createExpense(db, {
        ...command,
        recibo_id: receiptId,
        tipo_caixa: 'CLIENTE',
        fluxo: 'SAIDA',
        categoria_id: input.categoria_movimentacao_id,
        categoria_cliente_id: input.categoria_movimentacao_id,
        aeronave_id: input.aeronave_id || command.aeronave_id,
        numero_voo: input.numero_voo,
        rateio_linhas: linhasInformadas,
        pago_diretamente: true,
        reembolsavel: false,
        deferir_baixa_rateio: true,
        idempotency_key: `recibo-pagamento:${receiptId}`,
      }, userId, { internal: true })
    }
    throw new FinanceError(
      'O pagador precisa estar vinculado a um cotista e a uma aeronave para gerar o rateio',
      'cotista_rateio_obrigatorio',
    )
  }

  const total = asPositiveCents(input.valor_centavos)
  const base: Row[] = linhasInformadas.length
    ? linhasInformadas
    : [{
      cotista_id: cotista.id,
      socio_id: cotista.socio_id,
      percentual: 100,
      percentual_sociedade: Number(cotista.percentual_sociedade ?? 100),
      valor_centavos: total,
    }]

  const rateioLinhas = base.map((linha) => {
    const cotistaLinha = text(linha.cotista_id ?? linha.cotista_aeronave_id)
    const ehPagador = cotistaLinha === cotista.id
    return {
      ...linha,
      pago_por: cotista.id,
      pago_diretamente: ehPagador,
      valor_pago_real_centavos: ehPagador ? total : 0,
    }
  })

  return createExpense(db, {
    ...command,
    recibo_id: receiptId,
    numero_voo: input.numero_voo,
    tipo_caixa: 'CLIENTE',
    fluxo: 'SAIDA',
    categoria_id: input.categoria_movimentacao_id,
    categoria_cliente_id: input.categoria_movimentacao_id,
    aeronave_id: cotista.aeronave_id || aeronaveInformada,
    cotista_aeronave_id: cotista.id,
    cotista_pagador_id: cotista.id,
    socio_id: cotista.socio_id,
    rateio_linhas: rateioLinhas,
    pago_diretamente: true,
    reembolsavel: false,
    deferir_baixa_rateio: true,
    idempotency_key: `recibo-pagamento:${receiptId}`,
  }, userId, { internal: true })
}

async function buildReceiptSaida(
  db: Database,
  _schema: SchemaCache,
  command: Row,
  _input: Row,
  receiptId: string,
  userId: string | null,
): Promise<Row> {
  if (!text(command.cotista_aeronave_id) || !text(command.aeronave_id)) {
    throw new FinanceError(
      'Cotista e aeronave são obrigatórios para recibo de saída',
      'origem_recibo_saida_obrigatoria',
    )
  }

  const result = await issueRevenue(db, {
    ...command,
    fluxo: 'ENTRADA',
    origem_tipo: 'RECIBO_SAIDA',
    origem_id: receiptId,
    criar_lancamento_cliente: true,
  }, userId, { internal: true })

  return {
    ...result,
    shareLancamentoId: result.lancamento_id ?? result.id,
    clienteLancamentoId: result.lancamentoClienteId ?? result.lancamento_cliente_id ?? null,
  }
}

async function cotistasDoReciboHolding(db: Database, holdingId: string, aeronaveId: string) {
  if (!aeronaveId) throw new FinanceError('Selecione a aeronave da despesa da holding', 'aeronave_obrigatoria')
  const { results } = await db.prepare(`
    SELECT ca.id, hs.id AS socio_id, ca.percentual_sociedade
      FROM cotista_aeronave ca JOIN hold_socios hs ON hs.id = ca.socio_id
     WHERE ca.aeronave_id = ? AND hs.holding_id = ?
     ORDER BY hs.id, ca.id
  `).bind(aeronaveId, holdingId).all<{ id: string; socio_id: string; percentual_sociedade: number | null }>()
  const socios = results.filter((row, index) => index === 0 || row.socio_id !== results[index - 1].socio_id)
  if (!socios.length) throw new FinanceError('A holding não tem sócios vinculados à aeronave selecionada', 'cotistas_holding_nao_encontrados')
  return socios
}

export async function programarReciboHolding(db: Database, receipt: Row, userId: string | null, registrarEnvio = false): Promise<Row> {
  const receiptId = text(receipt.id)
  const holdingId = text(receipt.holding_id)
  const aeronaveId = text(receipt.aeronave_id)
  const status = upper(receipt.status)
  if (!(status === 'EMAIL_ENVIADO' || (registrarEnvio && status === 'EMITIDO'))) {
    throw new FinanceError('Emita o PDF e envie o recibo por e-mail antes de programar a despesa da holding', 'recibo_precisa_ser_enviado_por_email', 409)
  }
  // A chave também protege o rateio de reenvios e de chamadas concorrentes.
  const movimentoId = receiptId
  const movimentoExiste = () => db.prepare('SELECT id FROM movimentos_holding WHERE id = ?').bind(movimentoId).first()
  if (await movimentoExiste()) return { movimento_holding_id: movimentoId, idempotent: true }

  const schema = await loadSchema(db)
  const socios = await cotistasDoReciboHolding(db, holdingId, aeronaveId)
  const valor = asPositiveCents(receipt.valor)
  const parcelas = allocateCentsByPercentages(valor, socios.map(() => 1))
  const linhas = socios.map((socio, index): AllocationLine => ({
    cotistaId: socio.id,
    socioId: socio.socio_id,
    holdingId,
    percentual: 100 / socios.length,
    percentualSociedade: Number(socio.percentual_sociedade ?? 0),
    valorCentavos: parcelas[index],
    pagoPor: null,
    pagoDiretamente: false,
    valorPagoRealCentavos: 0,
  }))
  const categoriaId = nullableText(receipt.categoria_movimentacao_id)
  const categoriaCliente = await db.prepare(`
    SELECT id, nome, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4 FROM categoria_movimentacao_cliente
     WHERE id = ?1 OR id = (SELECT categoria_cliente_id FROM categoria_movimentacao_share WHERE id = ?1)
     ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END LIMIT 1
  `).bind(categoriaId).first<Row>()
  const subcategoria = nullableText(receipt.categoria_despesa_subcategoria)
  const campoSubcategoria = subcategoria
    ? ['subcategoria_1', 'subcategoria_2', 'subcategoria_3', 'subcategoria_4']
      .find((campo) => text(categoriaCliente?.[campo]) === subcategoria)
    : null
  const descricao = text(receipt.descricao)
  const data = dateValue(receipt.data_emissao)
  const vencimento = nullableText(receipt.data_vencimento) || data
  const rateioIds = linhas.map(() => id())
  const command = {
    aeronave_id: aeronaveId, descricao, data, data_vencimento: vencimento,
    valor_centavos: valor, categoria_cliente_id: categoriaCliente?.id ?? null,
    categoria_nome: categoriaCliente?.nome ?? nullableText(receipt.categoria_nome),
    ...(campoSubcategoria ? { [campoSubcategoria]: subcategoria } : {}),
    tipo_rateio: 'FIXO', periodicidade: 'EVENTUAL', recibo_id: receiptId,
    numero_recibo: receipt.numero_recibo, url_recibo: receipt.url_recibo,
    numero_voo: receipt.numero_voo, colaborador_id: receipt.colaborador_id, observacoes: receipt.observacoes,
  }
  const movimento = await movimentoDoEnvio(db, schema, movimentoId, command, userId, false, {
    kind: 'HOLDING', holdingId, socioId: socios[0].socio_id,
    cotistaAeronaveId: socios[0].id, aeronaveId, nome: text(receipt.nome_pagador),
    clienteId: null, percentualSociedade: socios[0].percentual_sociedade,
  })
  const statements = [
    db.prepare(`SELECT CASE WHEN EXISTS (
      SELECT 1 FROM recibos WHERE id = ? AND status IN ('EMITIDO', 'EMAIL_ENVIADO')
    ) THEN 1 ELSE json('recibo precisa estar emitido') END`).bind(receiptId),
    movimento,
    linkStatement(db, schema, 'RECIBO', receiptId, 'MOVIMENTO_HOLDING', movimentoId, 'RECIBO_MOVIMENTO_HOLDING', userId),
    ...holdingAllocationStatements(db, schema, command, movimentoId, linhas, userId, rateioIds),
    ...rateioIds.map((rateioId) => linkStatement(db, schema, 'RECIBO', receiptId, 'RATEIO_HOLD', rateioId, 'RECIBO_RATEIO_HOLD', userId)),
    db.prepare(`UPDATE rateio_hold SET email_enviado_em = CURRENT_TIMESTAMP
                WHERE origem_tipo = 'RECIBO' AND origem_id = ?`).bind(receiptId),
    db.prepare(`UPDATE recibos SET rateado = 1, status = 'EMAIL_ENVIADO'
                WHERE id = ? AND status IN ('EMITIDO', 'EMAIL_ENVIADO')`).bind(receiptId),
  ]
  const contaId = receipt.tipo_recibo === 'recibo_reembolso' ? id() : null
  if (contaId) {
    const preparo = await prepareReimbursementFinance(db, schema, command, {
      ...receipt, valor_centavos: valor, data_vencimento: vencimento,
      ...(campoSubcategoria ? { [campoSubcategoria]: subcategoria } : {}),
    }, receiptId, userId)
    statements.push(...preparo.statements)
    statements.push(db.prepare('UPDATE recibos SET lancamento_id = ? WHERE id = ?').bind(preparo.shareLancamentoId, receiptId))
    statements.push(insertStatement(db, schema, 'contas_areceber', {
      id: contaId, valor_centavos: valor, data_vencimento: vencimento, descricao,
      aeronave_id: aeronaveId, movimentos_id: movimentoId, lancamentos_id: preparo.shareLancamentoId, origem_tipo: 'RECIBO_REEMBOLSO',
      origem_id: receiptId, categoria_nome: 'REEMBOLSO', status: 'EM_ABERTO', criado_por: userId,
      idempotency_key: `recibo-holding:${receiptId}`,
    }, ['id', 'valor_centavos', 'movimentos_id']))
    statements.push(linkStatement(db, schema, 'RECIBO', receiptId, 'CONTA_A_RECEBER', contaId, 'RECIBO_CONTA_RECEBER', userId))
  }
  try {
    await db.batch(statements)
  } catch (error) {
    if (!await movimentoExiste()) throw error
    return { movimento_holding_id: movimentoId, idempotent: true }
  }
  return { movimento_holding_id: movimentoId, conta_receber_id: contaId, rateio_ids: rateioIds, idempotent: false }
}

export async function finalizarRecibo(
  db: Database,
  receiptId: string,
  userId: string | null,
  overrides: Row = {},
): Promise<Row> {
  const receipt = await db.prepare('SELECT * FROM recibos WHERE id = ? LIMIT 1').bind(receiptId).first<Row>()
  if (!receipt) throw new FinanceError('Recibo não encontrado', 'recibo_nao_encontrado', 404)
  if (receipt.holding_id) return programarReciboHolding(db, receipt, userId)
  if (text(receipt.lancamento_id)) {
    return { recibo_id: receiptId, lancamento_id: receipt.lancamento_id, idempotent: true }
  }

  const builders: Record<string, ReceiptFinanceBuilder> = {
    recibo_reembolso: async (database, schema, command, input, id, createdBy) =>
      createReimbursementFinance(database, schema, command, input, id, createdBy),
    recibo_colaborador: buildReceiptColaborador,
    recibo_pagamento: buildReceiptPagamento,
    recibo_saida: buildReceiptSaida,
  }
  const buildFinance = builders[text(receipt.tipo_recibo)]
  if (!buildFinance) throw new FinanceError('Tipo de recibo inválido', 'tipo_recibo_invalido')

  return issueReceiptInternal(
    db,
    {
      ...receipt,
      ...overrides,
      valor_centavos: receipt.valor,
      categoria_movimentacao_id: receipt.categoria_movimentacao_id,
      data: receipt.data_emissao,
      cotista_aeronave_id: receipt.pagador_tipo === 'cotista_aeronave' ? receipt.pagador_id : null,
    },
    userId,
    buildFinance,
    receiptId,
  )
}

export async function enviarReciboPagamentoParaRateio(
  db: Database,
  receiptId: string,
  userId: string | null,
  body: Row = {},
): Promise<Row> {
  const receipt = await db.prepare(
    `SELECT * FROM recibos WHERE id = ?1 AND tipo_recibo = 'recibo_pagamento' LIMIT 1`,
  ).bind(receiptId).first<Row>()
  if (!receipt) throw new FinanceError('Recibo de pagamento não encontrado', 'recibo_pagamento_nao_encontrado', 404)
  if (receipt.holding_id) return programarReciboHolding(db, receipt, userId)

  const existingClient = await db.prepare(
    `SELECT id FROM rateio_despesas WHERE lancamento_id = ?1 LIMIT 1`,
  ).bind(receipt.lancamento_id ?? null).first<{ id: string }>().catch(() => null)
  const existingHolding = await db.prepare(
    `SELECT id FROM rateio_hold WHERE origem_tipo = 'RECIBO' AND origem_id = ?1 LIMIT 1`,
  ).bind(receiptId).first<{ id: string }>().catch(() => null)
  const rateioExistente = Boolean(existingClient?.id || existingHolding?.id)
  const fornecedorResolvido = await resolverFornecedor(
    db,
    body.fornecedor_id,
    body.fornecedor_nome ?? body.fornecedor,
  )
  const emailInfo = await db.prepare(
    `SELECT e.id, e.email_enviado_em FROM emails_enviados e
       LEFT JOIN recibo_anexos a
         ON a.id = e.referencia_id
        AND e.referencia_tipo = 'recibo'
       WHERE e.status = 'enviado'
         AND e.referencia_tipo = 'recibo'
         AND (e.referencia_id = ?1 OR a.recibo_id = ?1)
       ORDER BY COALESCE(e.email_enviado_em, e.criado_em) DESC LIMIT 1`,
  ).bind(receiptId).first<{ id: string; email_enviado_em: string | null }>().catch(() => null)
  const envioVinculado = await db.prepare(
    `SELECT destino_id AS id FROM financeiro_vinculos WHERE origem_tipo = 'RECIBO' AND origem_id = ?1 AND destino_tipo = 'ENVIO_DESPESA' LIMIT 1`,
  ).bind(receiptId).first<{ id: string }>().catch(() => null)
  let result: Row | null = null

  // Recibo pago por cliente representa uma despesa do caixa cliente. O envio
  // é a origem operacional desse fluxo; suas parcelas devem usar o próprio ID
  // do envio para vincular as parcelas ao lançamento do cliente.
  if (!rateioExistente && receipt.pagador_tipo === 'cliente') {
    const rateioLinhas = Array.isArray(body.rateio_linhas) ? body.rateio_linhas as Row[] : []
    const aeronaveId = text(body.aeronave_id) || text(receipt.aeronave_id)
    const dataVencimento = text(body.data_vencimento) || text(receipt.data_vencimento) || text(receipt.data_emissao)
    const envioId = text(envioVinculado?.id) || id()
    const comando: Row = {
      ...receipt,
      ...body,
      lancamento_id: envioId,
      recibo_id: receiptId,
      tipo: 'cliente',
      tipo_caixa: 'CLIENTE',
      descricao: receipt.descricao,
      valor_centavos: receipt.valor,
      valor_total_despesa_centavos: receipt.valor,
      data: receipt.data_emissao,
      data_despesa: receipt.data_emissao,
      data_vencimento: dataVencimento,
      vencimento: dataVencimento,
      aeronave_id: aeronaveId,
      categoria_id: receipt.categoria_movimentacao_id,
      categoria_cliente_id: receipt.categoria_movimentacao_id,
      categoria_nome: receipt.categoria_nome,
      fornecedor_id: fornecedorResolvido?.id ?? null,
      fornecedor_nome: fornecedorResolvido?.nome_completo ?? body.fornecedor_nome ?? body.fornecedor,
      subcategoria_1: body.subcategoria_1,
      subcategoria_2: body.subcategoria_2,
      subcategoria_3: body.subcategoria_3,
      subcategoria_4: body.subcategoria_4,
      periodicidade: body.periodicidade ?? 'ÚNICO',
      tipo_rateio: body.tipo_rateio ?? 'FIXO',
      numero_recibo: receipt.numero_recibo,
      url_recibo: receipt.url_recibo,
      email_enviado_em: emailInfo?.email_enviado_em ?? null,
      rateio_linhas: rateioLinhas,
      anexos_json: [],
      idempotency_key: `recibo-pagamento-envio:${receiptId}`,
    }
    const command = normalizeCommand(comando, userId, { internal: true })
    const linhas = allocationLines(command)
    if (!linhas.length) throw new FinanceError('Despesa precisa de rateio', 'rateio_obrigatorio')
    await validateAllocationLines(db, command, linhas, asPositiveCents(receipt.valor))
    const envioExistente = envioVinculado?.id
      ? await db.prepare('SELECT id FROM envio_despesas WHERE id = ?').bind(envioId).first<{ id: string }>()
      : null
    if (!envioExistente) {
      const schema = await loadSchema(db)
      const envioValues: Row = {
        id: envioId,
        tipo: 'cliente',
        descricao: receipt.descricao,
        valor: asPositiveCents(receipt.valor) / 100,
        valor_total_despesa: asPositiveCents(receipt.valor) / 100,
        data_despesa: receipt.data_emissao,
        vencimento: dataVencimento,
        aeronave_id: aeronaveId,
        observacoes: body.observacoes ?? receipt.observacoes ?? null,
        status: 'CONVERTIDO',
        criado_por: userId,
        criado_em: new Date().toISOString(),
        grupo_categoria: receipt.grupo_categoria ?? null,
        tipo_caixa: 'CLIENTE',
        pago_diretamente: 0,
        pago_por: null,
        categoria_id: receipt.categoria_movimentacao_id,
        categoria_cliente_id: receipt.categoria_movimentacao_id,
        categoria_nome: receipt.categoria_nome ?? null,
        fornecedor_id: comando.fornecedor_id,
        fornecedor_nome: comando.fornecedor_nome,
        subcategoria_1: comando.subcategoria_1,
        subcategoria_2: comando.subcategoria_2,
        subcategoria_3: comando.subcategoria_3,
        subcategoria_4: comando.subcategoria_4,
        rateio_linhas_json: JSON.stringify(rateioLinhas),
        anexos_json: '[]',
        periodicidade: comando.periodicidade,
        tipo_rateio: comando.tipo_rateio,
        email_enviado: emailInfo ? 1 : 0,
        email_enviado_em: emailInfo?.email_enviado_em ?? null,
        email_id: emailInfo?.id ?? null,
        lancamento_id: envioId,
        numero_recibo: comando.numero_recibo,
        url_recibo: comando.url_recibo,
      }
      const compatibleEnvioValues = Object.fromEntries(
        Object.entries(envioValues).filter(([column]) => schema.get('envio_despesas')?.has(column)),
      )
      await db.batch([
        insertStatement(db, schema, 'envio_despesas', compatibleEnvioValues, ['id', 'aeronave_id', 'descricao', 'valor']),
        db.prepare(`INSERT INTO financeiro_vinculos (id, origem_tipo, origem_id, destino_tipo, destino_id, tipo_vinculo) VALUES (?, 'RECIBO', ?, 'ENVIO_DESPESA', ?, 'CONVERSAO')`).bind(id(), receiptId, envioId),
      ])
    }
    const rateiosDoEnvio = await db.prepare('SELECT id FROM rateio_despesas WHERE lancamento_id = ?').bind(envioId).all<{ id: string }>()
    result = rateiosDoEnvio.results?.length
      ? { id: envioId, lancamento_id: envioId, rateio_ids: rateiosDoEnvio.results.map((row) => row.id), idempotent: true }
      : await createClientExpenseRateios(db, comando, userId, { internal: true })
    await db.batch([
      db.prepare('UPDATE recibos SET lancamento_id = ? WHERE id = ? AND lancamento_id IS NULL').bind(envioId, receiptId),
      ...((result.rateio_ids ?? []) as string[]).map((rateioId) => db.prepare(`INSERT OR IGNORE INTO financeiro_vinculos (id, origem_tipo, origem_id, destino_tipo, destino_id, tipo_vinculo) VALUES (?, 'ENVIO_DESPESA', ?, 'RATEIO_DESPESAS', ?, 'CONVERSAO')`).bind(id(), envioId, rateioId)),
    ])
  }

  // Recupera recibos da empresa que já tenham lançamento, mas cuja primeira
  // tentativa de rateio tenha falhado antes de gravar as linhas.
  if (!rateioExistente && receipt.pagador_tipo === 'empresa' && text(receipt.lancamento_id)) {
    const lancamentoShare = await db.prepare(
      `SELECT id FROM lancamentos WHERE id = ?1 AND tipo_caixa = 'SHARE' LIMIT 1`,
    ).bind(receipt.lancamento_id).first<{ id: string }>()
    if (lancamentoShare?.id) {
      const rateioLinhas = linhasRateioPagasPelaEmpresa(
        Array.isArray(body.rateio_linhas) ? body.rateio_linhas as Row[] : [],
      )
      const rateioCommand: Row = {
        ...receipt,
        ...body,
        recibo_id: receiptId,
        lancamento_id: lancamentoShare.id,
        aeronave_id: text(body.aeronave_id) || receipt.aeronave_id,
        data: receipt.data_emissao,
        data_emissao: receipt.data_emissao,
        data_vencimento: text(body.data_vencimento) || receipt.data_vencimento,
        descricao: receipt.descricao,
        valor_centavos: receipt.valor,
        tipo_caixa: 'CLIENTE',
        pago_diretamente: false,
        rateio_linhas: rateioLinhas,
      }
      const command = normalizeCommand(rateioCommand, userId, { internal: true })
      const linhas = allocationLines(command)
      if (!linhas.length) throw new FinanceError('Despesa precisa de rateio', 'rateio_obrigatorio')
      await validateAllocationLines(db, command, linhas, asPositiveCents(receipt.valor))
      result = await createClientExpenseRateios(db, rateioCommand, userId, { internal: true })
    }
  }

  if (!rateioExistente && !result) {
    result = await finalizarRecibo(db, receiptId, userId, {
      aeronave_id: text(body.aeronave_id) || receipt.aeronave_id || null,
      numero_voo: text(body.numero_voo) || receipt.numero_voo || null,
      rateio_linhas: Array.isArray(body.rateio_linhas) ? body.rateio_linhas : undefined,
      tipo_rateio: text(body.tipo_rateio) || receipt.tipo_rateio || undefined,
      data_vencimento: text(body.data_vencimento) || receipt.data_vencimento || null,
      observacoes: text(body.observacoes) || receipt.observacoes || null,
      fornecedor_id: fornecedorResolvido?.id ?? null,
      fornecedor_nome: fornecedorResolvido?.nome_completo ?? body.fornecedor_nome ?? body.fornecedor ?? null,
      periodicidade: text(body.periodicidade) || text(receipt.periodicidade) || 'ÚNICO',
      numero_recibo: receipt.numero_recibo,
      url_recibo: receipt.url_recibo,
      email_enviado_em: emailInfo?.email_enviado_em ?? null,
      subcategoria_1: body.subcategoria_1,
      subcategoria_2: body.subcategoria_2,
      subcategoria_3: body.subcategoria_3,
      subcategoria_4: body.subcategoria_4,
    })
  }
  if (rateioExistente && ['cotista_aeronave', 'cliente'].includes(String(receipt.pagador_tipo))) {
    const periodicidade = text(body.periodicidade) || 'ÚNICO'
    const subcategorias = ['subcategoria_1', 'subcategoria_2', 'subcategoria_3', 'subcategoria_4'] as const
    const updates: D1PreparedStatement[] = []
    const rateios = await db.prepare(
      'SELECT id, lancamento_id FROM rateio_despesas WHERE lancamento_id = ?1',
    ).bind(receipt.lancamento_id).all<{ id: string; lancamento_id: string | null }>()
    for (const rateio of rateios.results ?? []) {
      const assignments = [
        'fornecedor_id = COALESCE(?, fornecedor_id)',
        'periodicidade = COALESCE(periodicidade, ?)',
        'numero_recibo = COALESCE(?, numero_recibo)',
        'url_recibo = COALESCE(?, url_recibo)',
        'email_enviado_em = COALESCE(?, email_enviado_em)',
        "status = CASE WHEN status = 'PAGO_DIRETAMENTE' THEN 'EM_ABERTO' ELSE status END",
      ]
      const values: unknown[] = [
        fornecedorResolvido?.id ?? null,
        periodicidade,
        receipt.numero_recibo ?? null,
        receipt.url_recibo ?? null,
        emailInfo?.email_enviado_em ?? null,
      ]
      for (const campo of subcategorias) {
        assignments.splice(assignments.length - 1, 0, `${campo} = COALESCE(?, ${campo})`)
        values.push(nullableText(body[campo]))
      }
      updates.push(db.prepare(`UPDATE rateio_despesas SET ${assignments.join(', ')} WHERE id = ?`)
        .bind(...values, rateio.id))
    }
    if (updates.length) await db.batch(updates)
  }
  if (receipt.pagador_tipo === 'empresa' && (rateioExistente || result)) {
    await db.prepare(`
      UPDATE lancamentos
         SET escopo_financeiro = 'FINANCEIRO'
       WHERE id = ?1 AND tipo_caixa = 'SHARE'
    `).bind(receipt.lancamento_id || result?.lancamento_id || null).run()
  }
  const rateioLancamentoId = text(
    result?.lancamento_cliente_id ?? result?.lancamento_id ?? receipt.lancamento_id,
  )
  type ReceiptRateio = { id: string; cotista_id: string | null; percentual: number | null; valor: number }
  const [rateiosPorLancamento, rateiosHold] = await Promise.all([
    db.prepare(
      'SELECT id, cotista_id, percentual_uso AS percentual, valor_rateado_centavos AS valor FROM rateio_despesas WHERE lancamento_id = ?1',
    ).bind(rateioLancamentoId || null).all<ReceiptRateio>().catch(() => ({ results: [] as ReceiptRateio[] })),
    db.prepare(
      `SELECT rh.id, ca.id AS cotista_id, rh.percentual_uso AS percentual, rh.valor_rateado_centavos AS valor FROM rateio_hold rh LEFT JOIN cotista_aeronave ca ON ca.socio_id = rh.socio_id AND ca.aeronave_id = rh.aeronave_id WHERE rh.origem_tipo = 'RECIBO' AND rh.origem_id = ?1`,
    ).bind(receiptId).all<ReceiptRateio>().catch(() => ({ results: [] as ReceiptRateio[] })),
  ])
  const rateios = [...new Map(
    [...(rateiosPorLancamento.results ?? []), ...(rateiosHold.results ?? [])]
      .map((rateio) => [String(rateio.id), rateio] as const),
  ).values()]
  if (!rateios.length) throw new FinanceError('Não foi possível criar o rateio do recibo', 'rateio_nao_criado', 500)
  const rateiosVinculados = await db.prepare(
    'SELECT rateio_id FROM recibo_rateio WHERE recibo_id = ?1',
  ).bind(receiptId).all<{ rateio_id: string }>()
  const rateioIdsVinculados = new Set((rateiosVinculados.results ?? []).map((row) => String(row.rateio_id)))
  const vinculosPendentes = rateios.filter((rateio) => !rateioIdsVinculados.has(String(rateio.id)))
  if (vinculosPendentes.length) {
    await db.batch(vinculosPendentes.map((rateio) => db.prepare(
      'INSERT INTO recibo_rateio (id, recibo_id, rateio_id, percentual, valor, cotista_id) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(id(), receiptId, rateio.id, Number(rateio.percentual || 0), Number(rateio.valor || 0), rateio.cotista_id)))
  }
  return {
    ok: true,
    recibo_id: receiptId,
    lancamento_id: result?.lancamento_id || receipt.lancamento_id || null,
    rateio_ids: rateios.map((row) => row.id),
    idempotent: rateioExistente || Boolean(result?.idempotent),
  }
}

export async function emitirReciboReembolso(db: Database, body: Row, userId: string | null): Promise<Row> {
  if (text(body.tipo_recibo) !== 'recibo_reembolso') throw new FinanceError('Tipo de recibo inválido para reembolso', 'tipo_recibo_invalido')
  return issueReceiptInternal(db, body, userId, async (database, schema, command, input, receiptId, createdBy) =>
    createReimbursementFinance(database, schema, command, input, receiptId, createdBy),
  )
}

export async function programarReciboReembolso(db: Database, receiptId: string, body: Row, userId: string | null): Promise<Row> {
  const schema = await loadSchema(db)
  const receiptInicial = await db.prepare('SELECT * FROM recibos WHERE id = ? AND tipo_recibo = \'recibo_reembolso\' LIMIT 1').bind(receiptId).first<Row>()
  if (!receiptInicial) throw new FinanceError('Recibo de reembolso não encontrado', 'recibo_reembolso_nao_encontrado', 404)
  if (receiptInicial.holding_id) return programarReciboHolding(db, receiptInicial, userId)
  // A emissão inicial grava somente em recibos. A partir daqui, na ação de
  // programação após o envio, materializamos o lançamento Share e o restante
  // do fluxo financeiro.
  if (!text(receiptInicial.lancamento_id)) {
    await finalizarRecibo(db, receiptId, userId, {
      subcategoria_1: body.subcategoria_1,
      subcategoria_2: body.subcategoria_2,
      subcategoria_3: body.subcategoria_3,
      subcategoria_4: body.subcategoria_4,
    })
  }
  // O e-mail pode ter sido enviado antes ou depois da criação dos lançamentos.
  // O histórico é opcional e não pode interromper a programação financeira.
  const emailInfo = await db.prepare(
    `SELECT e.id, COALESCE(e.email_enviado_em, e.criado_em, CURRENT_TIMESTAMP) AS email_enviado_em FROM emails_enviados e
       LEFT JOIN recibo_anexos a
         ON a.id = e.referencia_id
        AND e.referencia_tipo = 'recibo'
       WHERE e.status = 'enviado'
         AND e.referencia_tipo = 'recibo'
         AND (e.referencia_id = ?1 OR a.recibo_id = ?1)
       ORDER BY e.criado_em DESC LIMIT 1`,
  ).bind(receiptId).first<{ id: string; email_enviado_em: string | null }>().catch(() => null)
  const receipt = await db.prepare(`SELECT r.*, l.id AS share_lancamento_id, l.aeronave_id, l.cotista_aeronave_id,
      l.categoria_share_id AS share_categoria_id, l.categoria_nome AS share_categoria_nome,
      l.fornecedores_favoritos_id AS share_fornecedor_id,
      l.subcategoria_1 AS share_subcategoria_1, l.subcategoria_2 AS share_subcategoria_2,
      l.subcategoria_3 AS share_subcategoria_3, l.subcategoria_4 AS share_subcategoria_4
    FROM recibos r LEFT JOIN lancamentos l ON l.id = r.lancamento_id
    WHERE r.id = ? AND r.tipo_recibo = 'recibo_reembolso' LIMIT 1`).bind(receiptId).first<Row>()
  if (!receipt || !text(receipt.share_lancamento_id)) throw new FinanceError('Recibo de reembolso não encontrado', 'recibo_reembolso_nao_encontrado', 404)
  const existing = await db.prepare('SELECT id, conta_receber_id, lancamento_origem_id, lancamento_cliente_id FROM reembolsos WHERE lancamento_origem_id = ? LIMIT 1').bind(receipt.share_lancamento_id).first<Row>()
  if (existing) {
    if (emailInfo?.id) {
      await db.prepare(`UPDATE lancamentos
        SET email_enviado_em = COALESCE(email_enviado_em, ?1),
            email_enviado_id = COALESCE(email_enviado_id, ?2)
        WHERE id IN (?3, ?4)`).bind(
        emailInfo.email_enviado_em,
        emailInfo.id,
        existing.lancamento_origem_id,
        existing.lancamento_cliente_id,
      ).run()
    }
    return { ...existing, email_enviado_em: emailInfo?.email_enviado_em ?? null, idempotent: true }
  }

  const amount = asPositiveCents(receipt.valor)
  const reimbursementId = id()
  const entradaShareId = id()
  const clientLancamentoId = id()
  const contaReceberId = id()
  const data = dateValue(body.data ?? receipt.data_emissao)
  const vencimento = nullableText(body.data_vencimento ?? receipt.data_vencimento) || data
  const cotistaId = text(receipt.cotista_aeronave_id)
  const fornecedorId = nullableText(body.fornecedor_id ?? body.fornecedores_favoritos_id ?? receipt.share_fornecedor_id)
  const fornecedor = await buscarFornecedor(db, fornecedorId) ?? await resolverFornecedor(db, fornecedorId, body.fornecedor_nome ?? body.fornecedor)
  const origem = await db.prepare('SELECT * FROM lancamentos WHERE id = ? LIMIT 1').bind(receipt.share_lancamento_id).first<Row>()
  const camposDerivados = camposLancamentoDerivado(origem, {
    ...body,
    fornecedor_id: fornecedor?.id,
    fornecedor_nome: fornecedor?.nome_completo,
    categoria_share_id: receipt.share_categoria_id,
    numero_recibo: receipt.numero_recibo,
    url_recibo: receipt.url_recibo,
    ...receiptDocumentNumberFields(receipt.categoria_movimentacao_id, receipt.numero_documento_anexo),
  }, userId)
  const abastecimentosId = await linkedAbastecimentoId(db, receiptId)
  const vooEmprestado = abastecimentosId && schema.get('abastecimentos')?.has('voo_emprestado')
    ? Number((await db.prepare('SELECT voo_emprestado FROM abastecimentos WHERE id = ? LIMIT 1').bind(abastecimentosId).first<{ voo_emprestado: number | null }>())?.voo_emprestado) === 1
    : false
  const cotistaLancamentoId = vooEmprestado ? null : cotistaId
  if (abastecimentosId) {
    const lancamentoCotistaExistente = await db.prepare(`
      SELECT id FROM lancamentos
       WHERE abastecimentos_id = ?
         AND tipo_caixa = 'CLIENTE'
         AND UPPER(COALESCE(status, '')) <> 'CANCELADO'
       LIMIT 1
    `).bind(abastecimentosId).first<{ id: string }>()
    if (lancamentoCotistaExistente) {
      throw new FinanceError(
        'Este abastecimento já está associado a um lançamento ativo do caixa cotista',
        'abastecimento_ja_vinculado_a_lancamento_cotista',
        409,
      )
    }
  }
  const statements: D1PreparedStatement[] = [
    insertStatement(db, schema, 'reembolsos', {
      id: reimbursementId, lancamento_origem_id: receipt.share_lancamento_id, conta_receber_id: contaReceberId,
      lancamento_cliente_id: clientLancamentoId, cotista_id: cotistaId, valor_centavos: amount,
      status: 'AGUARDANDO_REEMBOLSO', idempotency_key: `programar-recibo-reembolso:${receiptId}`, criado_por: userId,
    }, ['id', 'lancamento_origem_id', 'valor_centavos']),
    insertStatement(db, schema, 'lancamentos', {
      id: clientLancamentoId, ...camposDerivados, aeronave_id: receipt.aeronave_id, cotista_aeronave_id: cotistaLancamentoId,
      fornecedores_favoritos_id: fornecedor?.id ?? camposDerivados.fornecedores_favoritos_id,
      fornecedor_nome: fornecedor?.nome_completo ?? camposDerivados.fornecedor_nome,
      abastecimentos_id: abastecimentosId,
      descricao: receipt.descricao || 'Reembolso de despesa', grupo_categoria: 'CAIXA CLIENTE',
      fluxo: 'SAIDA', tipo_caixa: 'CLIENTE', escopo_financeiro: 'FINANCEIRO', valor_centavos: amount,
      data_emissao: data, data_vencimento: vencimento, status: 'EM_ABERTO',
      numero_voo: nullableText(body.numero_voo) || nullableText(receipt.numero_voo),
      pago_diretamente: 0, reembolsavel: 0, reembolso_quitado: 0,
      subcategoria_1: nullableText(body.subcategoria_1 ?? receipt.share_subcategoria_1),
      subcategoria_2: nullableText(body.subcategoria_2 ?? receipt.share_subcategoria_2),
      subcategoria_3: nullableText(body.subcategoria_3 ?? receipt.share_subcategoria_3),
      subcategoria_4: nullableText(body.subcategoria_4 ?? receipt.share_subcategoria_4),
      categoria_cliente_id: nullableText(body.categoria_id ?? receipt.categoria_movimentacao_id),
      categoria_nome: nullableText(body.categoria_nome ?? receipt.categoria_nome ?? 'REEMBOLSO'),
      periodicidade: nullableText(body.periodicidade),
      numero_recibo: nullableText(receipt.numero_recibo),
      url_recibo: nullableText(receipt.url_recibo),
      origem_tipo: 'RECIBO_REEMBOLSO', origem_id: reimbursementId,
      idempotency_key: `recibo-reembolso-cliente:${receiptId}`, criado_por: userId,
    }, ['id', 'descricao', 'fluxo', 'valor_centavos']),
    insertStatement(db, schema, 'lancamentos', {
      id: entradaShareId, ...camposDerivados, aeronave_id: receipt.aeronave_id, cotista_aeronave_id: cotistaId,
      descricao: receipt.descricao || 'Reembolso de despesa',
      categoria_share_id: receipt.share_categoria_id, categoria_nome: 'REEMBOLSOS ENTRADAS',
      grupo_categoria: 'REEMBOLSO', fluxo: 'ENTRADA', tipo_caixa: 'SHARE', escopo_financeiro: 'CAIXA_SHARE',
      valor_centavos: amount, data_emissao: data, data_vencimento: vencimento,
      status: 'EM_ABERTO',
      origem_tipo: 'REEMBOLSO', origem_id: reimbursementId,
      idempotency_key: `recibo-reembolso-entrada:${receiptId}`, criado_por: userId,
    }, ['id', 'fluxo', 'tipo_caixa', 'valor_centavos']),
    insertStatement(db, schema, 'contas_areceber', {
      id: contaReceberId, data_vencimento: vencimento, valor_centavos: amount, descricao: receipt.descricao || 'Reembolso de despesa',
      categoria_nome: 'REEMBOLSO', aeronave_id: receipt.aeronave_id, cotista_id: cotistaId,
      lancamentos_id: entradaShareId, origem_tipo: 'RECIBO_REEMBOLSO', origem_id: receiptId,
      status: 'EM_ABERTO', idempotency_key: `recibo-reembolso-cliente:${receiptId}:CONTA_RECEBER`, criado_por: userId,
    }, ['id', 'valor_centavos']),
    linkStatement(db, schema, 'LANCAMENTO', text(receipt.share_lancamento_id), 'LANCAMENTO', entradaShareId, 'REEMBOLSO_ENTRADA', userId),
    linkStatement(db, schema, 'RECIBO', receiptId, 'LANCAMENTO', clientLancamentoId, 'RECIBO_LANCAMENTO_CLIENTE', userId),
    ...(abastecimentosId ? [linkStatement(db, schema, 'LANCAMENTO', clientLancamentoId, 'ABASTECIMENTO', abastecimentosId, 'LANCAMENTO_ABASTECIMENTO', userId)] : []),
    linkStatement(db, schema, 'LANCAMENTO', text(receipt.share_lancamento_id), 'CONTA_A_RECEBER', contaReceberId, 'REEMBOLSO_CONTA_RECEBER', userId),
    db.prepare('UPDATE lancamentos SET periodicidade = ?, numero_recibo = COALESCE(numero_recibo, ?), url_recibo = COALESCE(url_recibo, ?) WHERE id = ?')
      .bind(nullableText(body.periodicidade), nullableText(receipt.numero_recibo), nullableText(receipt.url_recibo), receipt.share_lancamento_id),
    ...(emailInfo?.id ? [
      db.prepare(`UPDATE lancamentos
        SET email_enviado_em = COALESCE(email_enviado_em, ?1),
            email_enviado_id = COALESCE(email_enviado_id, ?2)
        WHERE id IN (?3, ?4)`)
        .bind(emailInfo.email_enviado_em, emailInfo.id, receipt.share_lancamento_id, clientLancamentoId),
    ] : []),
    auditStatement(db, schema, 'reembolsos', reimbursementId, 'PROGRAMACAO_REEMBOLSO', userId, null, amount, nullableText(body.observacoes), `programar-recibo-reembolso:${receiptId}`),
  ]
  try {
    await db.batch(statements)
  } catch (error) {
    // Índices únicos das chaves estáveis elegem uma única execução vencedora.
    // Se outra requisição concluiu a mesma programação, devolvemos seus IDs.
    const concurrent = await db.prepare(`SELECT id, conta_receber_id, lancamento_origem_id, lancamento_cliente_id
      FROM reembolsos WHERE lancamento_origem_id = ? LIMIT 1`).bind(receipt.share_lancamento_id).first<Row>().catch(() => null)
    if (!concurrent) throw error
    return {
      ...concurrent,
      lancamento_share_id: concurrent.lancamento_origem_id,
      email_enviado_em: emailInfo?.email_enviado_em ?? null,
      idempotent: true,
    }
  }
  return { id: reimbursementId, lancamento_share_id: receipt.share_lancamento_id, lancamento_cliente_id: clientLancamentoId, conta_receber_id: contaReceberId, status: 'AGUARDANDO_REEMBOLSO', email_enviado_em: emailInfo?.email_enviado_em ?? null, idempotent: false }
}

export async function emitirReciboColaborador(db: Database, body: Row, userId: string | null): Promise<Row> {
  if (text(body.tipo_recibo) !== 'recibo_colaborador') throw new FinanceError('Tipo de recibo inválido para colaborador', 'tipo_recibo_invalido')
  return issueReceiptInternal(db, body, userId, buildReceiptColaborador)
}

export async function emitirReciboPagamento(db: Database, body: Row, userId: string | null): Promise<Row> {
  if (text(body.tipo_recibo) !== 'recibo_pagamento') throw new FinanceError('Tipo de recibo inválido para pagamento', 'tipo_recibo_invalido')
  return issueReceiptInternal(db, body, userId, buildReceiptPagamento)
}

export async function emitirReciboSaida(db: Database, body: Row, userId: string | null): Promise<Row> {
  if (text(body.tipo_recibo) !== 'recibo_saida') throw new FinanceError('Tipo de recibo inválido para saída', 'tipo_recibo_invalido')
  return issueReceiptInternal(db, body, userId, buildReceiptSaida)
}

async function validarCobrancaReciboColaborador(db: Database, input: Row) {
  if (text(input.tipo_recibo) !== 'recibo_colaborador') {
    throw new FinanceError('A cobrança do cotista só existe no recibo de colaborador', 'cobranca_tipo_recibo_invalido')
  }
  if (upper(input.grupo_categoria) !== 'DESPESAS REEMBOLSÁVEIS' || !text(input.aeronave_id)) {
    throw new FinanceError('A cobrança do cotista exige uma despesa de aeronave', 'cobranca_exige_despesa_aeronave')
  }
  const schema = await loadSchema(db)
  if (!schema.get('recibos')?.has('cobranca_cotista_id')) {
    throw new FinanceError('Atualização de banco necessária para cobrar o cotista', 'schema_cobranca_colaborador_ausente', 409)
  }
  const rateio = (input.cobranca_rateio ?? []) as { cotista_id: string; percentual: number }[]
  if (rateio.length) {
    const percentuais = rateio.map((linha) => linha.percentual)
    if (text(input.cobranca_cotista_id)
      || new Set(rateio.map((linha) => linha.cotista_id)).size !== rateio.length
      || percentuais.some((percentual) => !Number.isFinite(percentual) || percentual <= 0)
      // Aceita terços digitados com duas casas (3 × 33,33 = 99,99); os centavos são redistribuídos.
      || Math.abs(percentuais.reduce((soma, percentual) => soma + percentual, 0) - 100) > 0.011
      || allocateCentsByPercentages(asPositiveCents(input.valor_centavos), percentuais).some((valor) => valor <= 0)) {
      throw new FinanceError('Informe cotistas diferentes, com percentuais que somem 100%', 'cobranca_rateio_invalido')
    }
  }
  const cotistaIds = rateio.length ? rateio.map((linha) => linha.cotista_id) : [text(input.cobranca_cotista_id)]
  for (const cotistaId of cotistaIds) {
    const cotista = await db.prepare('SELECT aeronave_id, socio_id FROM cotista_aeronave WHERE id = ?')
      .bind(cotistaId).first<Row>()
    if (!cotista || text(cotista.aeronave_id) !== text(input.aeronave_id)) {
      throw new FinanceError('O cotista selecionado não pertence à aeronave', 'cotista_aeronave_incompativel')
    }
    // Sócios de holding usam o caixa e o rateio da holding, fora deste fluxo.
    if (text(cotista.socio_id)) {
      throw new FinanceError('A cobrança de sócio de holding não está disponível no recibo de colaborador', 'cobranca_holding_indisponivel')
    }
  }
}

/**
 * Recibo de colaborador vinculado a cotistas: ao baixar o pagamento feito ao
 * colaborador, cria para cada cotista a despesa, a entrada e a conta a receber
 * da Share com a parte dele. A saída continua sendo a do recibo, sem outra
 * conta a pagar.
 */
async function cobrancaReciboColaboradorStatements(
  db: Database,
  schema: SchemaCache,
  lancamentoId: string,
  dataPagamento: string,
  userId: string | null,
): Promise<D1PreparedStatement[]> {
  if (!schema.get('recibos')?.has('cobranca_cotista_id')) return []
  const recibo = await db.prepare(`SELECT * FROM recibos
    WHERE lancamento_id = ? AND tipo_recibo = 'recibo_colaborador' AND UPPER(COALESCE(status, '')) <> 'CANCELADO' LIMIT 1`)
    .bind(lancamentoId).first<Row>()
  if (!recibo) return []
  const reciboId = text(recibo.id)
  // Sem rateio_id: divisão escolhida na emissão, ainda sem lançamentos.
  const divisao = (await db.prepare(`SELECT cotista_id, percentual FROM recibo_rateio
    WHERE recibo_id = ? AND rateio_id IS NULL AND cotista_id IS NOT NULL ORDER BY rowid`).bind(reciboId).all<Row>()).results ?? []
  const linhas = divisao.length
    ? divisao.map((linha) => ({ cotistaId: text(linha.cotista_id), percentual: Number(linha.percentual) }))
    : [{ cotistaId: text(recibo.cobranca_cotista_id), percentual: 100 }]
  if (!linhas[0].cotistaId) return []
  if (await db.prepare('SELECT id FROM reembolsos WHERE lancamento_origem_id = ? LIMIT 1').bind(lancamentoId).first()) return []

  const origem = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(lancamentoId).first<Row>()
  if (!origem) throw new FinanceError('Lançamento do recibo não encontrado', 'lancamento_recibo_nao_encontrado', 409)
  const total = asPositiveCents(origem.valor_centavos)
  const valores = allocateCentsByPercentages(total, linhas.map((linha) => linha.percentual))
  const abastecimentosId = await linkedAbastecimentoId(db, reciboId)
  const descricao = text(recibo.descricao) || 'Reembolso de despesa'
  const emissao = dateValue(recibo.data_emissao)
  // O vencimento do recibo é o prazo do colaborador e pode já ter passado.
  const prazo = nullableText(recibo.data_vencimento)
  const vencimento = prazo && prazo > dataPagamento ? prazo : dataPagamento
  const derivados: Row = {
    ...camposLancamentoDerivado(origem, {}, userId),
    valor_efetivo_baixa_centavos: null,
    aeronave_id: recibo.aeronave_id, descricao, data_emissao: emissao, data_vencimento: vencimento,
    status: 'EM_ABERTO', numero_voo: nullableText(recibo.numero_voo), criado_por: userId,
  }
  const categoria = {
    categoria_cliente_id: nullableText(recibo.categoria_movimentacao_id),
    categoria_nome: nullableText(recibo.categoria_nome),
    subcategoria_1: nullableText(origem.subcategoria_1), subcategoria_2: nullableText(origem.subcategoria_2),
    subcategoria_3: nullableText(origem.subcategoria_3), subcategoria_4: nullableText(origem.subcategoria_4),
    periodicidade: nullableText(origem.periodicidade),
  }
  const statements: D1PreparedStatement[] = []
  for (const [indice, { cotistaId, percentual }] of linhas.entries()) {
    const cotista = await db.prepare('SELECT percentual_sociedade FROM cotista_aeronave WHERE id = ?').bind(cotistaId).first<Row>()
    if (!cotista) throw new FinanceError('Cotista da cobrança não encontrado', 'cotista_cobranca_nao_encontrado', 409)
    const valor = valores[indice]
    const chave = `${reciboId}:${cotistaId}`
    const reembolsoId = id()
    const clienteId = id()
    const entradaId = id()
    const contaId = id()
    const doCotista = { ...derivados, cotista_aeronave_id: cotistaId, valor_centavos: valor }
    statements.push(
      insertStatement(db, schema, 'lancamentos', {
        ...doCotista, ...categoria, id: clienteId, abastecimentos_id: abastecimentosId,
        grupo_categoria: 'CAIXA CLIENTE', fluxo: 'SAIDA', tipo_caixa: 'CLIENTE', escopo_financeiro: 'FINANCEIRO',
        pago_diretamente: 0, reembolsavel: 0, reembolso_quitado: 0,
        origem_tipo: 'RECIBO_REEMBOLSO', origem_id: reembolsoId, idempotency_key: `recibo-colaborador-cliente:${chave}`,
      }, ['id', 'descricao', 'fluxo', 'valor_centavos']),
      insertStatement(db, schema, 'lancamentos', {
        ...doCotista, id: entradaId, categoria_nome: 'REEMBOLSOS ENTRADAS', grupo_categoria: 'REEMBOLSO',
        fluxo: 'ENTRADA', tipo_caixa: 'SHARE', escopo_financeiro: 'CAIXA_SHARE',
        origem_tipo: 'REEMBOLSO', origem_id: reembolsoId, idempotency_key: `recibo-colaborador-entrada:${chave}`,
      }, ['id', 'fluxo', 'tipo_caixa', 'valor_centavos']),
      insertStatement(db, schema, 'contas_areceber', {
        id: contaId, data_vencimento: vencimento, valor_centavos: valor, descricao,
        categoria_nome: 'REEMBOLSO', aeronave_id: recibo.aeronave_id, cotista_id: cotistaId,
        lancamentos_id: entradaId, origem_tipo: 'RECIBO_REEMBOLSO', origem_id: reciboId,
        status: 'EM_ABERTO', idempotency_key: `recibo-colaborador:${chave}:CONTA_RECEBER`, criado_por: userId,
      }, ['id', 'valor_centavos']),
      insertStatement(db, schema, 'reembolsos', {
        id: reembolsoId, lancamento_origem_id: lancamentoId, conta_receber_id: contaId,
        lancamento_cliente_id: clienteId, colaborador_id: recibo.colaborador_id, cotista_id: cotistaId,
        valor_centavos: valor, status: 'AGUARDANDO_REEMBOLSO',
        idempotency_key: `cobranca-recibo-colaborador:${chave}`, criado_por: userId,
      }, ['id', 'lancamento_origem_id', 'valor_centavos']),
      // Mesmo padrão do recibo parcial: o total é o da despesa e o percentual, a parte do cotista.
      ...clientAllocationStatements(db, schema, {
        ...categoria, aeronave_id: recibo.aeronave_id, valor_centavos: valor, valor_total_despesa_centavos: total, descricao,
        data_emissao: emissao, data_vencimento: vencimento, tipo_rateio: 'FIXO',
        fornecedor_id: origem.fornecedores_favoritos_id, recibo_id: reciboId,
        numero_recibo: recibo.numero_recibo, url_recibo: recibo.url_recibo,
      }, clienteId, [{
        cotistaId, socioId: null, holdingId: null, percentual,
        percentualSociedade: Number(cotista.percentual_sociedade ?? 0), valorCentavos: valor,
        pagoPor: null, pagoDiretamente: false, valorPagoRealCentavos: 0,
      }], userId),
      linkStatement(db, schema, 'RECIBO', reciboId, 'LANCAMENTO', clienteId, 'RECIBO_LANCAMENTO_CLIENTE', userId),
      linkStatement(db, schema, 'LANCAMENTO', lancamentoId, 'LANCAMENTO', entradaId, 'REEMBOLSO_ENTRADA', userId),
      linkStatement(db, schema, 'LANCAMENTO', lancamentoId, 'CONTA_A_RECEBER', contaId, 'REEMBOLSO_CONTA_RECEBER', userId),
      ...(abastecimentosId ? [linkStatement(db, schema, 'LANCAMENTO', clienteId, 'ABASTECIMENTO', abastecimentosId, 'LANCAMENTO_ABASTECIMENTO', userId)] : []),
      auditStatement(db, schema, 'reembolsos', reembolsoId, 'COBRANCA_RECIBO_COLABORADOR', userId, null, valor, null, `cobranca-recibo-colaborador:${chave}`),
    )
  }
  // Só a partir daqui a saída da Share passa a ser um valor a reembolsar.
  statements.push(updateStatement(db, schema, 'lancamentos', {
    reembolsavel: 1, reembolso_quitado: 0, abastecimentos_id: abastecimentosId,
    ...(linhas.length === 1 ? { cotista_aeronave_id: linhas[0].cotistaId } : {}),
  }, 'id = ?', [lancamentoId]))
  return statements
}

async function issueReceiptInternal(
  db: Database,
  body: Row,
  userId: string | null,
  buildFinance: ReceiptFinanceBuilder,
  existingReceiptId?: string,
): Promise<Row> {
  let input
  try {
    input = validateReceiptCommand(body)
  } catch (error) {
    throw new FinanceError(error instanceof Error ? error.message : 'Recibo inválido', 'recibo_invalido')
  }
  if (!input.descricao || !/^\d{4}-\d{2}-\d{2}/.test(input.data_emissao)) {
    throw new FinanceError('Descrição e data de emissão são obrigatórias', 'recibo_incompleto')
  }
  if (input.tipo_recibo === 'recibo_reembolso') {
    const categoriaCliente = await resolveClientCategoryMetadata(
      db,
      input.categoria_movimentacao_id,
      { ...input, categoria_despesa_subcategoria: body.categoria_despesa_subcategoria },
      false,
    )
    if (categoriaCliente) {
      input.subcategoria_1 = categoriaCliente.subcategoria_1
      input.subcategoria_2 = categoriaCliente.subcategoria_2
      input.subcategoria_3 = categoriaCliente.subcategoria_3
      input.subcategoria_4 = categoriaCliente.subcategoria_4
    }
  }
  const cobrancaRateio = input.cobranca_rateio ?? []
  const cobraCotista = Boolean(input.cobranca_cotista_id || cobrancaRateio.length)
  if (cobraCotista && !existingReceiptId) {
    await validarCobrancaReciboColaborador(db, input)
  }
  const abastecimentosId = nullableText(body.abastecimentos_id)
  if (abastecimentosId) {
    if (input.tipo_recibo !== 'recibo_reembolso' && !cobraCotista) {
      throw new FinanceError('Abastecimento só pode ser vinculado a recibo de reembolso ou de colaborador com cobrança do cotista', 'abastecimento_tipo_recibo_invalido')
    }
    const abastecimento = await db.prepare('SELECT id, aeronave_id FROM abastecimentos WHERE id = ? LIMIT 1')
      .bind(abastecimentosId).first<{ id: string; aeronave_id: string | null }>()
    if (!abastecimento) throw new FinanceError('Abastecimento não encontrado', 'abastecimento_nao_encontrado', 404)
    if (input.aeronave_id && input.aeronave_id !== abastecimento.aeronave_id) {
      throw new FinanceError('O abastecimento selecionado pertence a outra aeronave', 'abastecimento_aeronave_incompativel')
    }
    input.aeronave_id = input.aeronave_id || abastecimento.aeronave_id
    const reciboVinculado = await db.prepare(`
      SELECT fv.id FROM financeiro_vinculos fv
        JOIN recibos r ON r.id = fv.origem_id AND UPPER(COALESCE(r.status, '')) <> 'CANCELADO'
       WHERE fv.origem_tipo = 'RECIBO'
         AND fv.destino_tipo = 'ABASTECIMENTO'
         AND fv.tipo_vinculo = 'RECIBO_ABASTECIMENTO'
         AND fv.destino_id = ?
       LIMIT 1
    `).bind(abastecimentosId).first<{ id: string }>()
    const lancamentoCotista = await db.prepare(`
      SELECT id FROM lancamentos
       WHERE abastecimentos_id = ?
         AND tipo_caixa = 'CLIENTE'
         AND UPPER(COALESCE(status, '')) <> 'CANCELADO'
       LIMIT 1
    `).bind(abastecimentosId).first<{ id: string }>()
    if (reciboVinculado || lancamentoCotista) {
      throw new FinanceError('Este abastecimento já está associado a um recibo ou lançamento ativo do caixa cotista', 'abastecimento_ja_vinculado', 409)
    }
  }
  const schema = await loadSchema(db)
  requireTable(schema, 'recibos', ['id', 'tipo_recibo', 'pagador_tipo', 'pagador_id', 'valor', 'categoria_movimentacao_id', 'lancamento_id', 'status'])
  requireTable(schema, 'recibo_rateio', ['id', 'recibo_id', 'rateio_id', 'percentual', 'valor', 'cotista_id'])
  requireTable(schema, 'sequencia_numeros_recibos', ['id', 'cotista_aeronave_id', 'codigo_cliente', 'ano', 'proximo_numero'])

  let cotistaIdSequencia: string | null = null
  let codigoHolding = ''
  if (input.holding_id) {
    if (input.tipo_recibo === 'recibo_saida') throw new FinanceError('Tipo de recibo inválido para este rateio', 'tipo_recibo_invalido')
    requireTable(schema, 'recibos', ['holding_id', 'categoria_despesa_subcategoria'])
    const colunaCodigo = schema.get('holdings')?.has('codigo_cliente') ? 'codigo_cliente' : 'NULL AS codigo_cliente'
    const holding = await db.prepare(`SELECT id, nome, ${colunaCodigo} FROM holdings WHERE id = ? AND ativo = 1`)
      .bind(input.holding_id).first<{ id: string; nome: string; codigo_cliente: string | null }>()
    if (!holding) throw new FinanceError('Selecione uma holding ativa', 'holding_nao_encontrada')
    codigoHolding = text(holding.codigo_cliente).toUpperCase().replace(/[^A-Z0-9]/g, '')
    if (!existingReceiptId && !codigoHolding) {
      throw new FinanceError('Cadastre o código de cliente da holding antes de emitir o recibo', 'codigo_cliente_holding_obrigatorio')
    }
    // A tabela legada de sequência exige cotista_aeronave_id NOT NULL, mesmo
    // quando o recibo pertence à holding. Use um vínculo real da holding
    // somente como referência técnica da sequência; o rateio continua sendo
    // calculado por todos os sócios abaixo, sem alterar valores ou percentuais.
    const cotistasHolding = await cotistasDoReciboHolding(db, holding.id, text(input.aeronave_id))
    cotistaIdSequencia = cotistasHolding[0]?.id || null
    if (input.tipo_recibo !== 'recibo_colaborador') {
      input.pagador_tipo = 'cliente'
      input.pagador_id = holding.id
      body = { ...body, pagador_tipo: input.pagador_tipo, pagador_id: holding.id, nome_pagador: holding.nome }
    }
  }

  const reciboId = existingReceiptId || id()
  const comando: Row = {
    ...body,
    recibo_id: reciboId,
    descricao: input.descricao,
    valor_centavos: input.valor_centavos,
    data: input.data_emissao,
    categoria_id: input.categoria_movimentacao_id,
    subcategoria_1: input.subcategoria_1,
    subcategoria_2: input.subcategoria_2,
    subcategoria_3: input.subcategoria_3,
    subcategoria_4: input.subcategoria_4,
    categoria_despesa_subcategoria: input.subcategoria_1,
    aeronave_id: input.aeronave_id,
    cotista_aeronave_id: input.pagador_tipo === 'cotista_aeronave' ? input.pagador_id : body.cotista_aeronave_id,
    cliente_id: input.pagador_tipo === 'cliente' ? input.pagador_id : body.cliente_id,
    tipo_caixa: ['cotista_aeronave', 'cliente'].includes(input.pagador_tipo) ? 'CLIENTE' : 'SHARE',
    grupo_categoria: input.grupo_categoria || (input.tipo_recibo === 'recibo_reembolso' ? 'DESPESAS REEMBOLSÁVEIS' : 'DESPESAS EMPRESA'),
    fluxo: 'SAIDA',
    pago_diretamente: input.tipo_recibo === 'recibo_pagamento' && ['cotista_aeronave', 'cliente'].includes(input.pagador_tipo),
    reembolsavel: input.tipo_recibo === 'recibo_reembolso',
  }
  const cotistaId = input.holding_id ? cotistaIdSequencia
    : text(body.cotista_aeronave_id || (input.pagador_tipo === 'cotista_aeronave' ? input.pagador_id : '')) || null
  const codigoCotista = !input.holding_id && !existingReceiptId && !text(body.codigo_cliente) && cotistaId
    ? text((await db.prepare('SELECT codigo_cliente FROM cotista_aeronave WHERE id = ?').bind(cotistaId).first<{ codigo_cliente: string | null }>())?.codigo_cliente)
    : ''
  // O vínculo exigido pela FK da sequência não identifica o devedor do recibo.
  // Recibos da holding usam exclusivamente o cadastro dela, nunca código de sócio ou do payload.
  const codigo = input.holding_id ? codigoHolding : text(body.codigo_cliente) || codigoCotista || 'SHARE'
  const ano = input.data_emissao.slice(0, 4)
  const numero = existingReceiptId ? text(body.numero_recibo) : await allocateReceiptNumber(db, cotistaId, codigo, ano, input.tipo_recibo ?? 'recibo_reembolso')
  if (!numero) throw new FinanceError('Número do recibo não encontrado', 'numero_recibo_ausente', 500)
  let financeiroCriado: Row | null = null
  try {
    if (!existingReceiptId) {
      await createReceiptRecord(db, { ...input, ...body, data_vencimento: input.data_vencimento } as typeof input, reciboId, numero, userId)
      const valoresCobranca = cobrancaRateio.length
        ? allocateCentsByPercentages(input.valor_centavos, cobrancaRateio.map((linha) => linha.percentual)) : []
      const complementos = [
        ...cobrancaRateio.map((linha, indice) => db.prepare(`INSERT INTO recibo_rateio
          (id, recibo_id, rateio_id, percentual, valor, cotista_id) VALUES (?, ?, NULL, ?, ?, ?)`)
          .bind(id(), reciboId, linha.percentual, valoresCobranca[indice], linha.cotista_id)),
        ...(abastecimentosId
          ? [linkStatement(db, schema, 'RECIBO', reciboId, 'ABASTECIMENTO', abastecimentosId, 'RECIBO_ABASTECIMENTO', userId)] : []),
      ]
      if (complementos.length) await db.batch(complementos)
      return {
        recibo: {
          id: reciboId,
          numero_recibo: numero,
          tipo_recibo: input.tipo_recibo,
          pagador_tipo: input.pagador_tipo,
          pagador_id: input.pagador_id,
          holding_id: input.holding_id,
          nome_pagador: body.nome_pagador || null,
          documento_pagador: body.documento_pagador || null,
          endereco_pagador: body.endereco_pagador || null,
          cidade_pagador: body.cidade_pagador || null,
          uf_pagador: body.uf_pagador || null,
          recebedor_nome: input.recebedor_nome || null,
          recebedor_cpf: input.recebedor_cpf || null,
          recebedor_endereco: input.recebedor_endereco || null,
          recebedor_cidade: input.recebedor_cidade || null,
          recebedor_uf: input.recebedor_uf || null,
          aeronave_id: input.aeronave_id || null,
          numero_documento_anexo: input.numero_documento_anexo || null,
          numero_voo: input.numero_voo || null,
          tipo_caixa: input.holding_id ? 'HOLDING' : ['cotista_aeronave', 'cliente'].includes(input.pagador_tipo) ? 'CLIENTE' : 'SHARE',
          rateado: 0,
          valor: input.valor_centavos,
          valor_centavos: input.valor_centavos,
          descricao: input.descricao,
          data_emissao: input.data_emissao,
          data_vencimento: input.data_vencimento || null,
          categoria_id: input.categoria_movimentacao_id,
          categoria_movimentacao_id: input.categoria_movimentacao_id,
          status: 'CRIADO',
          url_recibo: null,
          lancamento_id: null,
        },
        recibo_id: reciboId,
        numero_recibo: numero,
        lancamento_id: null,
        lancamento_cliente_id: null,
        rateio_ids: [],
        rateio_linhas: [],
        status: 'CRIADO',
        valor_centavos: input.valor_centavos,
      }
    }
    const categoriaNome = nullableText(body.categoria_nome) || nullableText(
      (await db.prepare(`
      SELECT nome FROM categoria_movimentacao_cliente WHERE id = ?
      UNION ALL
      SELECT nome FROM categoria_movimentacao_share WHERE id = ?
      LIMIT 1
    `).bind(input.categoria_movimentacao_id, input.categoria_movimentacao_id).first<{ nome: string | null }>())?.nome,
    )
    const financeiro = financeiroCriado = await buildFinance(db, schema, {
      ...comando,
      categoria_nome: categoriaNome,
    }, input, reciboId, userId)
    const lancamentoId = text('shareLancamentoId' in financeiro ? financeiro.shareLancamentoId : financeiro.lancamento_id ?? financeiro.id)
    const rateioLancamentoId = text('clienteLancamentoId' in financeiro ? financeiro.clienteLancamentoId : lancamentoId) || lancamentoId
    await db.prepare('UPDATE recibos SET lancamento_id = ? WHERE id = ?').bind(lancamentoId, reciboId).run()
    const rateios = input.tipo_recibo === 'recibo_saida'
      ? await createReceiptAllocations(db, reciboId, rateioLancamentoId)
      : []
    await db.batch([
      linkStatement(db, schema, 'RECIBO', reciboId, 'LANCAMENTO', lancamentoId, 'RECIBO_LANCAMENTO', userId),
      ...rateios.map((rateio) => linkStatement(db, schema, 'RECIBO', reciboId, 'RATEIO', String(rateio.id), 'RECIBO_RATEIO', userId)),
      auditStatement(db, schema, 'recibos', reciboId, 'CRIACAO_RECIBO', userId, null, input.valor_centavos, null, null),
    ])
    const statusAtual = await db.prepare('SELECT status FROM recibos WHERE id = ?').bind(reciboId).first<{ status: string }>()
    const statusFinal = String(statusAtual?.status ?? '').toUpperCase() === 'CRIADO'
      ? 'PDF_PENDENTE'
      : String(statusAtual?.status ?? 'PDF_PENDENTE')
    if (statusFinal === 'PDF_PENDENTE' && String(statusAtual?.status ?? '').toUpperCase() === 'CRIADO') {
      await updateReceiptStatus(db, reciboId, 'PDF_PENDENTE')
    }
    const recibo = {
      id: reciboId,
      numero_recibo: numero,
      tipo_recibo: input.tipo_recibo,
      pagador_tipo: input.pagador_tipo,
      pagador_id: input.pagador_id,
      aeronave_id: input.aeronave_id || null,
      tipo_caixa: ['cotista_aeronave', 'cliente'].includes(input.pagador_tipo) ? 'CLIENTE' : 'SHARE',
      rateado: rateios.length ? 1 : 0,
      valor: input.valor_centavos,
      valor_centavos: input.valor_centavos,
      descricao: input.descricao,
      data_emissao: input.data_emissao,
      categoria_id: input.categoria_movimentacao_id,
      categoria_movimentacao_id: input.categoria_movimentacao_id,
      status: statusFinal,
      lancamento_id: lancamentoId,
    }
    return { recibo, recibo_id: reciboId, numero_recibo: numero, lancamento_id: lancamentoId, lancamento_cliente_id: rateioLancamentoId, rateio_ids: rateios.map((rateio) => rateio.id), rateio_linhas: rateios, status: statusFinal, valor_centavos: input.valor_centavos }
  } catch (error) {
    const created = await db.prepare('SELECT lancamento_id FROM recibos WHERE id = ?').bind(reciboId).first<{ lancamento_id: string | null }>()
    const lancamentoIds = [...new Set([
      created?.lancamento_id,
      financeiroCriado?.shareLancamentoId,
      financeiroCriado?.clienteLancamentoId,
      financeiroCriado?.lancamento_id,
      financeiroCriado?.id,
      financeiroCriado?.lancamento_cliente_id,
    ].map((value) => text(value)).filter(Boolean))]
    await db.batch([
      // Num recibo já emitido, preserva o que foi escolhido na emissão: divisão e abastecimento.
      db.prepare(`DELETE FROM recibo_rateio WHERE recibo_id = ?${existingReceiptId ? ' AND rateio_id IS NOT NULL' : ''}`).bind(reciboId),
      db.prepare(`DELETE FROM financeiro_vinculos WHERE origem_id = ?${existingReceiptId ? " AND tipo_vinculo <> 'RECIBO_ABASTECIMENTO'" : ''}`).bind(reciboId),
      ...(lancamentoIds.length ? [
        db.prepare('DELETE FROM financeiro_vinculos WHERE destino_id IN (' + lancamentoIds.map(() => '?').join(', ') + ')').bind(...lancamentoIds),
      ] : []),
      ...lancamentoIds.flatMap((lancamentoId) => [
        db.prepare('DELETE FROM reembolsos WHERE lancamento_origem_id = ?').bind(lancamentoId),
        db.prepare('DELETE FROM contas_areceber WHERE lancamentos_id = ?').bind(lancamentoId),
        db.prepare('DELETE FROM contas_apagar WHERE lancamentos_id = ?').bind(lancamentoId),
        db.prepare('DELETE FROM rateio_despesas WHERE lancamento_id = ?').bind(lancamentoId),
        db.prepare('DELETE FROM lancamentos WHERE id = ?').bind(lancamentoId),
      ]),
      ...(!existingReceiptId ? [db.prepare('DELETE FROM recibos WHERE id = ?').bind(reciboId)] : []),
    ])
    throw error
  }
}

// Shared obligation resolution: reads never create expenses or allocations.
export async function resolveReceivableAllocations(db: Database, contas: Row[]): Promise<Map<string, { lancamentoId: string | null; shareLancamentoId?: string | null; rateios: Row[]; erro?: string }>> {
  const schema = await loadSchema(db)
  const result = new Map<string, { lancamentoId: string | null; shareLancamentoId?: string | null; rateios: Row[]; erro?: string }>()
  const targets = new Map<string, { target: string; holding: boolean }>()
  for (let i = 0; i < contas.length; i += 40) {
    const page = contas.slice(i, i + 40)
    const ids = page.map(c => c.id)
    const candidates = (await db.prepare(`SELECT cr.id AS conta_id, re.id AS reembolso_id, cl.id AS cliente_id,
        COALESCE(
          CASE WHEN UPPER(COALESCE(principal.tipo_caixa, '')) = 'SHARE' THEN principal.id END,
          share.id
        ) AS share_id
      FROM contas_areceber cr
      LEFT JOIN lancamentos principal ON principal.id = cr.lancamentos_id
      LEFT JOIN reembolsos re ON re.conta_receber_id = cr.id
      LEFT JOIN lancamentos cl ON cl.tipo_caixa = 'CLIENTE' AND COALESCE(cl.status, '') <> 'CANCELADO'
        AND (cl.id = re.lancamento_cliente_id OR (principal.tipo_caixa = 'CLIENTE' AND cl.id = principal.id)
          OR cl.origem_id = cr.lancamentos_id OR cl.origem_id = re.id
          OR cl.origem_id = COALESCE(cr.recibos_saida_id, cr.nf_saida_id, principal.origem_id))
        AND (cr.aeronave_id IS NULL OR cl.aeronave_id = cr.aeronave_id)
        AND (cr.cotista_id IS NULL OR cl.cotista_aeronave_id = cr.cotista_id)
      LEFT JOIN lancamentos share ON UPPER(COALESCE(share.tipo_caixa, '')) = 'SHARE'
        AND COALESCE(share.status, '') <> 'CANCELADO'
        AND (share.id = cr.lancamentos_id OR share.id = principal.origem_id OR share.origem_id = principal.id
          OR share.origem_id = cr.lancamentos_id OR share.origem_id = re.id)
        AND (cr.aeronave_id IS NULL OR share.aeronave_id = cr.aeronave_id)
      WHERE cr.id IN (${ids.map(() => '?').join(',')})
        AND UPPER(COALESCE(cr.origem_tipo, '')) <> 'RELATORIO_DESPESA_VIAGEM'`).bind(...ids).all<Row>()).results || []
    const relatorios = (await db.prepare(`SELECT cr.id AS conta_id,
        COALESCE(cliente.id, CASE WHEN UPPER(COALESCE(principal.tipo_caixa, '')) = 'CLIENTE' THEN principal.id END) AS lancamento_cliente_id,
        share.id AS lancamento_share_id,
        rd.*
      FROM contas_areceber cr
      LEFT JOIN lancamentos principal ON principal.id = cr.lancamentos_id
      LEFT JOIN lancamentos cliente ON cliente.idempotency_key = 'RELATORIO_DESPESA_VIAGEM:' || cr.origem_id || ':REEMBOLSO_CLIENTE:LANCAMENTO_CLIENTE'
      LEFT JOIN lancamentos share ON share.idempotency_key = 'RELATORIO_DESPESA_VIAGEM:' || cr.origem_id || ':REEMBOLSO_CLIENTE:LANCAMENTO_SHARE'
      LEFT JOIN rateio_despesas rd ON rd.cotista_id = cr.cotista_id
        AND COALESCE(rd.status, '') <> 'CANCELADO'
        -- Rateio do custo Cliente não representa distribuição do recebimento Share.
        -- Quando existe a entrada Share pareada, a baixa é direta, sem rateio.
        AND share.id IS NULL
        AND (rd.lancamento_id = (SELECT id FROM lancamentos
              WHERE idempotency_key = 'RELATORIO_DESPESA_VIAGEM:' || cr.origem_id || ':CUSTO_INTEGRAL' LIMIT 1)
          OR rd.id IN (SELECT destino_id FROM financeiro_vinculos
              WHERE origem_tipo = 'RELATORIO_DESPESA_VIAGEM' AND origem_id = cr.origem_id
                AND destino_tipo = 'RATEIO_DESPESAS'))
      WHERE cr.id IN (${ids.map(() => '?').join(',')})
        AND UPPER(COALESCE(cr.origem_tipo, '')) = 'RELATORIO_DESPESA_VIAGEM'`).bind(...ids).all<Row>()).results || []
    for (const c of page) {
      const key = String(c.id)
      result.set(key, { lancamentoId: null, shareLancamentoId: null, rateios: [] })
      if (c.movimentos_id) { targets.set(key, { target: String(c.movimentos_id), holding: true }); continue }
      if (upper(c.origem_tipo) === 'RELATORIO_DESPESA_VIAGEM') {
        const matches = relatorios.filter(r => String(r.conta_id) === key)
        const link = matches[0]
        const rateios = matches.filter(r => r.id !== null && r.id !== undefined)
          .map(({ conta_id: _contaId, lancamento_cliente_id: _clienteId, lancamento_share_id: _shareId, ...rateio }) => rateio)
        result.set(key, {
          lancamentoId: nullableText(link?.lancamento_cliente_id),
          shareLancamentoId: nullableText(link?.lancamento_share_id),
          rateios,
          ...(!nullableText(link?.lancamento_cliente_id) || !nullableText(link?.lancamento_share_id)
            ? { erro: 'Lançamentos Cliente e Share do relatório não encontrados.' }
            : {}),
        })
        continue
      }
      const matches = candidates.filter(r => r.conta_id === c.id)
      const clients = [...new Set(matches.map(r => nullableText(r.cliente_id)).filter(Boolean))]
      const reimbursements = [...new Set(matches.map(r => nullableText(r.reembolso_id)).filter(Boolean))]
      if (clients.length > 1 || reimbursements.length > 1) {
        result.set(key, { lancamentoId: null, rateios: [], erro: 'Mais de um vínculo econômico para esta conta. Regularize os vínculos.' }); continue
      }
      const shareIds = [...new Set(matches.map(r => nullableText(r.share_id)).filter(Boolean))]
      if (shareIds.length > 1) {
        result.set(key, { lancamentoId: null, shareLancamentoId: null, rateios: [], erro: 'Mais de um lançamento Share para esta conta. Regularize os vínculos.' }); continue
      }
      const documento = ['RECIBO_SAIDA', 'NF_SAIDA'].includes(upper(c.origem_tipo)) || c.recibos_saida_id || c.nf_saida_id
      const target = clients[0] ?? (documento || reimbursements.length ? null : nullableText(c.lancamentos_id))
      if (target) {
        targets.set(key, { target, holding: false })
        result.get(key)!.lancamentoId = target
        result.get(key)!.shareLancamentoId = shareIds[0] ?? nullableText(c.lancamentos_id)
      }
    }
  }
  for (const holding of [false, true]) {
    const ids = [...new Set([...targets.values()].filter(t => t.holding === holding).map(t => t.target))]
    const table = holding ? 'rateio_hold' : 'rateio_despesas'
    const column = holding ? holdingMovementColumn(schema) : 'lancamento_id'
    for (let i = 0; i < ids.length; i += 40) {
      const page = ids.slice(i, i + 40)
      const rows = (await db.prepare(`SELECT * FROM ${table} WHERE ${column} IN (${page.map(() => '?').join(',')}) AND COALESCE(status, '') <> 'CANCELADO' ORDER BY id`).bind(...page).all<Row>()).results || []
      for (const [key, target] of targets) if (target.holding === holding && page.includes(target.target)) result.get(key)!.rateios = rows.filter(r => r[column] === target.target)
    }
  }
  for (const c of contas) {
    const key = String(c.id)
    const resolved = result.get(key)
    const shareId = nullableText(resolved?.shareLancamentoId)
    if (!resolved || resolved.rateios.length || !shareId || upper(c.origem_tipo) === 'RELATORIO_DESPESA_VIAGEM') continue
    const legacy = (await db.prepare(`SELECT rd.* FROM rateio_despesas rd
      WHERE rd.lancamento_id = ? AND COALESCE(rd.status, '') <> 'CANCELADO' ORDER BY rd.id`).bind(shareId).all<Row>()).results || []
    if (legacy.length) {
      resolved.rateios = legacy
      continue
    }
    const receiptRateios = (await db.prepare(`SELECT rd.* FROM recibo_rateio rr
      INNER JOIN rateio_despesas rd ON rd.id = rr.rateio_id
      WHERE rr.recibo_id = ? AND COALESCE(rd.status, '') <> 'CANCELADO' ORDER BY rd.id`).bind(c.origem_id).all<Row>().catch(() => ({ results: [] as Row[] }))).results || []
    if (receiptRateios.length) resolved.rateios = receiptRateios
  }
  return result
}
export async function resolveReceivableAllocation(db: Database, conta: Row): Promise<{ lancamentoId: string | null; shareLancamentoId?: string | null; rateios: Row[] }> {
  const resolved = (await resolveReceivableAllocations(db, [conta])).get(String(conta.id))!
  if (resolved.erro) throw new FinanceError(resolved.erro, 'vinculo_ambiguo', 409)
  return resolved
}

export function validSettlementDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T12:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

// Optimistic revision check runs inside the SAME atomic batch as payment writes.
export async function readSettlementRevision(db: Database, key: string): Promise<number> {
  const row = await db.prepare('SELECT revisao FROM financeiro_baixa_revisoes WHERE chave = ?').bind(key).first<{ revisao: number }>()
  return Number(row?.revisao ?? 0)
}
export function settlementRevisionStatement(db: Database, key: string, revision: number): D1PreparedStatement {
  return db.prepare(`INSERT INTO financeiro_baixa_revisoes (chave, revisao) VALUES (?, 1)
    ON CONFLICT(chave) DO UPDATE SET revisao = CASE WHEN revisao = ? THEN revisao + 1 ELSE NULL END`).bind(key, revision)
}
export async function commitSettlement(db: Database, statements: D1PreparedStatement[]) {
  try { await db.batch(statements) }
  catch (error) {
    if (String(error).includes('financeiro_baixa_revisoes')) throw new FinanceError('Pagamento alterado por outra operação. Recarregue os dados e confira o saldo.', 'baixa_concorrente', 409)
    throw error
  }
}

async function contasReceberVinculadas(db: Database, ids: string[]): Promise<Row[]> {
  const [colunasContaResult, colunasReembolsoResult] = await Promise.all([
    db.prepare("SELECT name FROM pragma_table_info('contas_areceber')").all<{ name: string }>(),
    db.prepare("SELECT name FROM pragma_table_info('reembolsos')").all<{ name: string }>(),
  ])
  const colunasConta = new Set((colunasContaResult.results || []).map(({ name }) => name))
  const colunasReembolso = new Set((colunasReembolsoResult.results || []).map(({ name }) => name))
  const idsValidos = [...new Set(ids.map(nullableText).filter((value): value is string => Boolean(value)))]
  if (!idsValidos.length) return []

  const predicados: string[] = []
  const params: string[] = []
  for (const coluna of ['lancamentos_id', 'origem_id', 'recibos_saida_id', 'nf_saida_id']) {
    if (!colunasConta.has(coluna)) continue
    predicados.push(`cr.${coluna} IN (${idsValidos.map(() => '?').join(', ')})`)
    params.push(...idsValidos)
  }

  const joinReembolso = colunasReembolso.has('conta_receber_id')
    ? ' LEFT JOIN reembolsos re ON re.conta_receber_id = cr.id'
    : ''
  if (joinReembolso && colunasReembolso.has('lancamento_cliente_id')) {
    predicados.push(`re.lancamento_cliente_id IN (${idsValidos.map(() => '?').join(', ')})`)
    params.push(...idsValidos)
  }
  if (!predicados.length) return []

  const status = colunasConta.has('status') ? "UPPER(COALESCE(cr.status, '')) <> 'CANCELADO'" : '1 = 1'
  return (await db.prepare(`SELECT DISTINCT cr.* FROM contas_areceber cr${joinReembolso}
    WHERE (${predicados.join(' OR ')}) AND ${status}`).bind(...params).all<Row>()).results || []
}

async function programacaoPagamentoDoEnvio(
  db: Database,
  lancamento: Row,
  rateios: Row[],
): Promise<Row | null> {
  const candidatos = new Set<string>()
  const origemId = nullableText(lancamento.origem_id)
  if (upper(lancamento.origem_tipo) === 'ENVIO_DESPESA' && origemId) candidatos.add(origemId)
  const lancamentoId = nullableText(lancamento.id)
  // Envio de cliente pode ter sido convertido com lancamento_id = id do envio.
  if (lancamentoId) candidatos.add(lancamentoId)
  const idsRateio = rateios.map((rateio) => nullableText(rateio.id)).filter(Boolean) as string[]
  try {
    if (idsRateio.length) {
      const vinculos = (await db.prepare(
        `SELECT origem_id FROM financeiro_vinculos
          WHERE origem_tipo = 'ENVIO_DESPESA' AND destino_tipo = 'RATEIO_DESPESAS'
            AND destino_id IN (${idsRateio.map(() => '?').join(', ')}) LIMIT 20`,
      ).bind(...idsRateio).all<{ origem_id: string }>()).results || []
      for (const vinculo of vinculos) if (vinculo.origem_id) candidatos.add(String(vinculo.origem_id))
    }
  } catch { /* vínculos são opcionais; a programação é apenas pré-preenchimento */ }
  for (const envioId of candidatos) {
    const envio = await db.prepare(
      `SELECT id, tipo, tipo_caixa, pago_por, pago_diretamente, valor, valor_total_despesa,
              rateio_linhas_json, anexos_json, lancamento_id, movimentacao_id
         FROM envio_despesas WHERE id = ? LIMIT 1`,
    ).bind(envioId).first<Row>().catch(() => null)
    if (!envio) continue
    const tipo = upper(envio.tipo)
    if (!['CLIENTE', 'REEMBOLSO'].includes(tipo)) continue
    let linhas: Row[] = []
    try {
      const parsed = JSON.parse(String(envio.rateio_linhas_json || '[]'))
      if (Array.isArray(parsed)) linhas = parsed as Row[]
    } catch { linhas = [] }
    let anexos: Row[] = []
    try {
      const parsed = JSON.parse(String(envio.anexos_json || '[]'))
      if (Array.isArray(parsed)) anexos = parsed as Row[]
    } catch { anexos = [] }
    const pagadorDaLinha = nullableText(linhas.find((linha) => nullableText(linha.pago_por))?.pago_por)
    const exclusivos = [...new Set(anexos.map((anexo) => nullableText(anexo.cotista_id)).filter(Boolean))]
    const pagador = nullableText(envio.pago_por) || pagadorDaLinha
      || (tipo === 'CLIENTE' && exclusivos.length === 1 ? exclusivos[0] : null)
    const cotistasProgramados = [...new Set(linhas.map((linha) => nullableText(linha.cotista_id)).filter(Boolean))]
    return {
      envio_id: String(envio.id),
      tipo: String(envio.tipo || '').toLowerCase(),
      tipo_caixa: envio.tipo_caixa ?? null,
      pago_diretamente: asFlag(envio.pago_diretamente),
      pagador_cotista_id: pagador,
      pagamento_unico: Boolean(pagador && cotistasProgramados.length > 1),
      cotista_ids: cotistasProgramados,
      rateio_linhas: linhas.map((linha) => ({
        cotista_id: nullableText(linha.cotista_id),
        percentual: linha.percentual == null ? null : Number(linha.percentual),
        valor_centavos: linha.valor_centavos == null ? null : Number(linha.valor_centavos),
        pago_por: nullableText(linha.pago_por),
      })),
      valor_centavos: envio.valor == null ? null : Math.round(Number(envio.valor) * 100),
      valor_total_centavos: envio.valor_total_despesa == null
        ? null : Math.round(Number(envio.valor_total_despesa) * 100),
    }
  }
  return null
}

export async function contextoBaixaCotista(db: Database, entityId: string): Promise<Row> {
  // Despesa legada agrupada (fluxo antigo, um envio por cotista): o card usa o
  // id sintético "grupo-legado:<uuid>". A baixa opera sobre todos os rateios
  // do grupo, sem lançamento-pai. A programação de pagador é reaproveitada dos
  // envios originais (primeiro pagador programado encontrado no grupo).
  const grupoLegadoId = entityId.startsWith('grupo-legado:') ? entityId.slice('grupo-legado:'.length) : null
  if (grupoLegadoId) {
    const rows = (await db.prepare("SELECT * FROM rateio_despesas WHERE grupo_envio_legado = ? AND COALESCE(status, '') <> 'CANCELADO' ORDER BY id").bind(grupoLegadoId).all<Row>()).results || []
    if (!rows.length) throw new FinanceError('Lançamento vinculado não encontrado', 'lancamento_nao_encontrado', 404)
    if (upper(rows[0].status) === 'CANCELADO') throw new FinanceError('Lançamento cancelado ou estornado', 'lancamento_cancelado', 409)
    let programacao: Row | null = null
    for (const row of rows) {
      programacao = await programacaoPagamentoDoEnvio(db, row, rows)
      if (programacao?.pagador_cotista_id) break
    }
    return {
      natureza: 'PAGAMENTO_DIRETO',
      conta_id: null,
      envio_id: null,
      envio_lancamento_id: null,
      grupo_envio_legado: grupoLegadoId,
      lancamento: { ...rows[0], id: null, descricao: rows[0].descricao_despesa ?? rows[0].descricao,
        aeronave_id: rows[0].aeronave_id, valor_centavos: rows.reduce((sum, r) => sum + Number(r.valor_rateado_centavos || 0), 0) },
      rateios: rows,
      cotista_id: rows[0].cotista_id,
      programacao_pagamento: programacao,
    }
  }
  const allocation = await db.prepare('SELECT * FROM rateio_despesas WHERE id = ?').bind(entityId).first<Row>()
  const referenciaId = nullableText(allocation?.lancamento_id) ?? entityId
  const lancamento = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(referenciaId).first<Row>()
  if (!lancamento) {
    // Um pagamento direto pode existir somente no rateio. Não complete esse
    // contexto com envio_despesas: ele é uma tabela de encaminhamento, não a
    // fonte financeira da despesa. A cobrança à Share é indicada por contas_areceber.
    if (upper(allocation?.status) === 'CANCELADO') throw new FinanceError('Lançamento cancelado ou estornado', 'lancamento_cancelado', 409)
    const rows = allocation
      ? [allocation]
      : (await db.prepare("SELECT * FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO' ORDER BY id").bind(referenciaId).all<Row>()).results || []
    if (!rows.length) throw new FinanceError('Lançamento vinculado não encontrado', 'lancamento_nao_encontrado', 404)
    const contas = await contasReceberVinculadas(db, [referenciaId])
    if (contas.length > 1) throw new FinanceError('Mais de uma conta vinculada ao lançamento', 'vinculo_ambiguo', 409)
    const conta = contas[0]
    if (conta) {
      const resolved = await resolveReceivableAllocation(db, conta)
      const rateios = allocation ? resolved.rateios.filter(row => row.id === allocation.id) : resolved.rateios
      if (!rateios.length) throw new FinanceError('Obrigação sem rateio vinculado. Regularize antes da baixa.', 'rateio_nao_vinculado', 409)
      return { natureza: 'RECEBIMENTO_SHARE', conta_id: conta.id, conta_status: conta.status,
        rateio_tabela: 'rateio_despesas', lancamento: { ...rows[0], id: referenciaId }, rateios,
        cotista_id: conta.cotista_id ?? allocation?.cotista_id ?? rows[0].cotista_id }
    }
    return {
      natureza: 'PAGAMENTO_DIRETO',
      conta_id: null,
      envio_id: null,
      envio_lancamento_id: referenciaId,
      lancamento: { ...rows[0], id: referenciaId, descricao: rows[0].descricao_despesa ?? rows[0].descricao,
        aeronave_id: rows[0].aeronave_id, valor_centavos: rows[0].valor_total_centavos },
      rateios: rows,
      cotista_id: allocation?.cotista_id ?? rows[0].cotista_id,
      programacao_pagamento: await programacaoPagamentoDoEnvio(db, rows[0], rows),
    }
  }
  if (['CANCELADO', 'ESTORNO'].includes(upper(lancamento.status)) || upper(allocation?.status) === 'CANCELADO') throw new FinanceError('Lançamento cancelado ou estornado', 'lancamento_cancelado', 409)
  const contas = await contasReceberVinculadas(db, [String(lancamento.id), String(lancamento.origem_id ?? '')])
  if (contas.length > 1) throw new FinanceError('Mais de uma conta vinculada ao lançamento', 'vinculo_ambiguo', 409)
  const conta = contas[0]
  if (conta) {
    const resolved = await resolveReceivableAllocation(db, conta)
    if (allocation && !resolved.rateios.some(r => r.id === allocation.id)) throw new FinanceError('Rateio não pertence à conta identificada', 'rateio_fora_da_conta', 409)
    const rateios = allocation ? resolved.rateios.filter(r => r.id === allocation.id) : resolved.rateios
    if (!rateios.length) throw new FinanceError('Obrigação sem rateio vinculado. Regularize antes da baixa.', 'rateio_nao_vinculado', 409)
    return { natureza: 'RECEBIMENTO_SHARE', conta_id: conta.id, conta_status: conta.status, rateio_tabela: conta.movimentos_id ? 'rateio_hold' : 'rateio_despesas', lancamento, rateios, cotista_id: conta.cotista_id }
  }
  if (upper(lancamento.tipo_caixa) !== 'CLIENTE' || !['SAIDA', 'DESPESA'].includes(upper(lancamento.fluxo))
    || upper(lancamento.grupo_categoria) !== 'CAIXA CLIENTE') throw new FinanceError('Utilize a baixa específica desta operação financeira', 'baixa_nao_suportada', 409)
  if (['RECIBO_SAIDA', 'NF_SAIDA', 'RECIBO_REEMBOLSO', 'REEMBOLSO'].includes(upper(lancamento.origem_tipo)) || asFlag(lancamento.reembolsavel)) throw new FinanceError('Cobrança da Share sem conta a receber válida. Regularize os vínculos.', 'conta_nao_vinculada', 409)
  const rows = allocation ? [allocation] : (await db.prepare("SELECT * FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO' ORDER BY id").bind(lancamento.id).all<Row>()).results || []
  if (!rows.length) throw new FinanceError('Despesa sem rateio. Defina a responsabilidade antes da baixa.', 'rateio_nao_vinculado', 409)
  return { natureza: 'PAGAMENTO_DIRETO', conta_id: null,
    envio_id: lancamento.origem_tipo === 'ENVIO_DESPESA' ? lancamento.origem_id : null,
    lancamento, rateios: rows, cotista_id: allocation?.cotista_id ?? lancamento.cotista_aeronave_id,
    programacao_pagamento: await programacaoPagamentoDoEnvio(db, lancamento, rows) }
}

export async function pagamentosContextoBaixa(db: Database, contexto: Row): Promise<Row[]> {
  const ids = (contexto.rateios as Row[]).map((rateio) => String(rateio.id))
  if (!ids.length) return []
  const table = parcelasDoRateio(contexto.rateio_tabela === 'rateio_hold' ? 'rateio_hold' : 'rateio_despesas')
  return (await db.prepare(`SELECT id, rateio_id, tipo_pagador, pagador_cotista_id, pagador_holding_id,
    valor_centavos, data_pagamento, comprovante_url, forma_pagamento, observacoes FROM ${table}
    WHERE rateio_id IN (${ids.map(() => '?').join(',')}) AND status = 'CONFIRMADO'
    ORDER BY data_pagamento, id`).bind(...ids).all<Row>()).results || []
}

export type TabelaBaixaFechamento = 'rateio_despesas' | 'rateio_hold'

export const chaveBaixaDiretaHolding = (movimentoId: string) => `direto-holding:${movimentoId}`

export function condicaoPagamentoDiretoHolding(movimento: string) {
  return `UPPER(${movimento}.tipo_caixa) = 'HOLD' AND UPPER(${movimento}.fluxo) IN ('SAIDA', 'DESPESA')
    AND (UPPER(${movimento}.status) IN ('EM_ABERTO', 'EM_ATRASO', 'PENDENTE', 'ABERTO')
      OR (UPPER(${movimento}.status) = 'PAGO' AND ${movimento}.pago_diretamente = 1))
    AND NOT EXISTS (SELECT 1 FROM contas_areceber cr WHERE cr.movimentos_id = ${movimento}.id
      AND UPPER(COALESCE(cr.status, '')) <> 'CANCELADO')`
}

export async function contextoBaixaFechamento(db: Database, entityId: string, tabela: TabelaBaixaFechamento): Promise<Row> {
  if (tabela === 'rateio_despesas') {
    const contexto = await contextoBaixaCotista(db, entityId)
    if (contexto.natureza === 'PAGAMENTO_DIRETO') {
      const origem = contexto.lancamento as Row
      const grupoId = nullableText(origem.id) ?? nullableText(contexto.envio_lancamento_id)
      return grupoId ? contextoBaixaCotista(db, grupoId) : contexto
    }
    throw new FinanceError('A despesa está vinculada a um recebimento da Share', 'pagamento_direto_invalido', 409)
  }

  const column = holdingMovementColumn(await loadSchema(db))
  const rateios = (await db.prepare(`SELECT r.*, COALESCE(hs.nome, r.socio_id) AS cotista_nome,
      (SELECT ca.id FROM cotista_aeronave ca WHERE ca.socio_id = r.socio_id AND ca.aeronave_id = r.aeronave_id
        ORDER BY LOWER(COALESCE(ca.status, 'ativo')) = 'ativo' DESC, ca.id LIMIT 1) AS cotista_id,
      mh.id AS movimento_baixa_id, mh.descricao AS movimento_descricao
    FROM rateio_hold r
    JOIN movimentos_holding mh ON mh.id = r.${column} AND mh.aeronave_id = r.aeronave_id
    LEFT JOIN hold_socios hs ON hs.id = r.socio_id
    WHERE r.${column} = (SELECT ${column} FROM rateio_hold WHERE id = ?) AND UPPER(COALESCE(r.status, '')) <> 'CANCELADO'
      AND ${condicaoPagamentoDiretoHolding('mh')}`).bind(entityId).all<Row>()).results || []
  const rateio = rateios[0]
  if (!rateio) throw new FinanceError('Rateio da holding indisponível para pagamento direto', 'pagamento_direto_invalido', 409)
  return {
    natureza: 'PAGAMENTO_DIRETO', conta_id: null, rateio_tabela: tabela, movimento_id: rateio.movimento_baixa_id,
    lancamento: { id: null, descricao: rateio.movimento_descricao, aeronave_id: rateio.aeronave_id },
    rateios, cotista_id: rateio.socio_id,
  }
}

export async function nomeResponsavelFinanceiro(db: Database, userId: string | null): Promise<string | null> {
  if (!userId) return null
  try {
    const profile = await db.prepare('SELECT * FROM user_profiles WHERE id = ?').bind(userId).first<Row>()
    return nullableText(profile?.nome_exibicao ?? profile?.nome_completo)
  } catch (error) {
    if (error instanceof Error && error.message.includes('no such table: user_profiles')) return null
    throw error
  }
}

export async function responsavelBaixaDireta(db: Database, userId: string | null): Promise<string> {
  if (!userId || !await usuarioPodeDarBaixaDireta(db, userId)) {
    throw new FinanceError('Seu perfil não pode registrar pagamentos diretos', 'baixa_cotista_nao_autorizada', 403)
  }
  const nome = await nomeResponsavelFinanceiro(db, userId)
  if (!nome) throw new FinanceError('O nome do responsável precisa estar cadastrado no perfil', 'responsavel_baixa_sem_nome', 409)
  return nome
}

export const prefixoCorrecaoPagamentoDireto = 'correcao-direto:'

export async function reclassificarPagamentoDiretoShare(
  db: Database, entityId: string, body: Row, userId: string,
): Promise<Row> {
  const registradoPor = await responsavelBaixaDireta(db, userId)
  const rateioId = text(body.rateio_id)
  const requestKey = text(body.idempotency_key)
  if (!rateioId || !/^[\w-]{1,80}$/.test(requestKey)) {
    throw new FinanceError('Informe o rateio e o identificador da baixa', 'reclassificacao_invalida')
  }
  const amount = asPositiveCents(body.valor_centavos)
  const dataPagamento = text(body.data_pagamento)
  const forma = upper(body.forma_pagamento)
  const statusReembolso = upper(body.status_reembolso)
  if (!validSettlementDate(dataPagamento) || !['PIX', 'TRANSFERENCIA', 'BOLETO', 'DINHEIRO', 'CARTAO', 'DEBITO_AUTOMATICO'].includes(forma)
    || !['PENDENTE', 'PAGO'].includes(statusReembolso)) {
    throw new FinanceError('Confira a data, a forma de pagamento e a situação do reembolso', 'reclassificacao_invalida')
  }
  const banco = text(body.conta_bancaria_id)
  const comprovante = nullableText(body.comprovante_url)
  const observacoes = nullableText(body.observacoes)
  const recibo = statusReembolso === 'PAGO' ? {
    data: text(body.data_recebimento), banco: text(body.conta_recebimento_id),
    forma: upper(body.forma_recebimento), comprovante: nullableText(body.comprovante_recebimento_url),
  } : null
  if (recibo && (!validSettlementDate(recibo.data) || !['PIX', 'TRANSFERENCIA', 'BOLETO', 'DINHEIRO', 'CARTAO', 'DEBITO_AUTOMATICO'].includes(recibo.forma))) {
    throw new FinanceError('Informe a data e a forma de recebimento do reembolso', 'reembolso_recebimento_invalido')
  }
  const prefixo = `${prefixoCorrecaoPagamentoDireto}${entityId}:${rateioId}:${requestKey}:`
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([
    amount, dataPagamento, forma, banco, comprovante, observacoes, statusReembolso, recibo,
  ])))
  const chave = prefixo + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  const buscarBaixa = async () => {
    const anterior = await db.prepare(`SELECT id, status, idempotency_key FROM reembolsos
      WHERE substr(idempotency_key, 1, ?) = ? LIMIT 1`).bind(prefixo.length, prefixo).first<Row>()
    if (!anterior) return null
    if (anterior.idempotency_key !== chave) {
      throw new FinanceError('Chave da baixa reutilizada com outros dados', 'idempotencia_conflitante', 409)
    }
    return { ok: true, id: anterior.id, status: anterior.status, idempotent: true }
  }
  const anterior = await buscarBaixa()
  if (anterior) return anterior

  const contexto = await contextoBaixaCotista(db, entityId)
  if (contexto.natureza !== 'PAGAMENTO_DIRETO') {
    throw new FinanceError('Somente despesas de pagamento direto do cliente podem ser reclassificadas', 'pagamento_direto_invalido', 409)
  }
  const lancamento = contexto.lancamento as Row
  const origemId = text(lancamento.id ?? contexto.envio_lancamento_id)
  const revisaoChave = `direto:${origemId}`
  const revisao = await readSettlementRevision(db, revisaoChave)
  const atual = await contextoBaixaCotista(db, entityId)
  const rateio = (atual.rateios as Row[]).find(r => r.id === rateioId)
  if (atual.natureza !== 'PAGAMENTO_DIRETO' || !rateio || rateio.lancamento_id !== origemId ||
    rateio.aeronave_id !== lancamento.aeronave_id || !rateio.cotista_id) {
    throw new FinanceError('O rateio da despesa mudou. Reabra a baixa e confira os dados.', 'baixa_concorrente', 409)
  }
  const pago = Number(rateio.valor_pago_real_centavos || 0)
  if (['PAGO', 'PAGO_DIRETAMENTE', 'REEMBOLSADO', 'RECEBIDO', 'CONFIRMADO', 'LIQUIDADO', 'CANCELADO', 'ESTORNO'].includes(upper(rateio.status))
    || amount !== Number(rateio.valor_rateado_centavos) - pago) {
    throw new FinanceError('A correção deve usar o valor em aberto do cotista selecionado', 'reclassificacao_valor_invalido', 409)
  }
  const contaAtiva = (contaId: string) => db.prepare(
    "SELECT id FROM contas_bancarias WHERE id = ? AND UPPER(tipo_caixa) = 'SHARE' AND ativo = 1",
  ).bind(contaId).first()
  const categoriaCliente = nullableText(rateio.categoria_id ?? lancamento.categoria_cliente_id)
  const [bancoShare, bancoRecebimento, categoria, contaOriginal, rateiosOrigem] = await Promise.all([
    contaAtiva(banco),
    recibo ? contaAtiva(recibo.banco) : true,
    db.prepare('SELECT id FROM categoria_movimentacao_share WHERE categoria_cliente_id = ? ORDER BY id LIMIT 1')
      .bind(categoriaCliente).first<{ id: string }>(),
    db.prepare("SELECT id FROM contas_apagar WHERE lancamentos_id = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO' LIMIT 1")
      .bind(origemId).first(),
    db.prepare("SELECT * FROM rateio_despesas WHERE lancamento_id = ? AND UPPER(COALESCE(status, '')) NOT IN ('CANCELADO', 'ESTORNO')")
      .bind(origemId).all<Row>(),
  ])
  if (!bancoShare || !bancoRecebimento) throw new FinanceError('Selecione uma conta bancária ativa da Share', 'conta_bancaria_share_invalida')
  if (!categoria) throw new FinanceError('Vincule a categoria da despesa a uma categoria Share para registrar o reembolso', 'categoria_share_vinculada_nao_encontrada')
  if (contaOriginal) throw new FinanceError('A despesa já tem uma conta a pagar vinculada. Confira o fluxo de origem.', 'vinculo_ambiguo', 409)

  const schema = await loadSchema(db)
  const shareCategory = await resolveShareLancamentoCategory(db, categoria.id)
  const despesaId = id()
  const dataEmissao = dateValue(rateio.data_emissao ?? lancamento.data_emissao ?? dataPagamento)
  const vencimento = dateValue(rateio.data_vencimento ?? lancamento.data_vencimento ?? dataEmissao)
  const cotistaId = String(rateio.cotista_id)
  const total = Math.max(amount, Number(rateio.valor_total_centavos ?? lancamento.valor_centavos ?? amount))
  const descricao = text(rateio.descricao_despesa ?? lancamento.descricao) || 'Reembolso de despesa'
  const fornecedorId = nullableText(rateio.fornecedor_id ?? lancamento.fornecedores_favoritos_id)
  const fornecedorNome = nullableText(lancamento.fornecedor_nome ?? rateio.fornecedor)
  const documentos = Object.fromEntries([
    'anexos_json', 'documento_numero', 'numero_doc', 'url_doc', 'numero_nf', 'url_nf',
    'numero_recibo', 'url_recibo', 'numero_demonstrativo', 'url_demonstrativo',
    'numero_boleto', 'url_boleto',
  ].flatMap(campo => {
    const valor = rateio[campo] ?? lancamento[campo]
    return valor == null || !schema.get('lancamentos')?.has(campo) ? [] : [[campo, valor]]
  }))
  const detalhes = {
    aeronave_id: rateio.aeronave_id, cotista_aeronave_id: cotistaId, descricao,
    data_emissao: dataEmissao, data_vencimento: vencimento, valor_centavos: amount,
    categoria_cliente_id: categoriaCliente, periodicidade: rateio.periodicidade,
    tipo_rateio: normalizeRateioType(rateio.tipo_rateio), observacoes,
    subcategoria_1: rateio.subcategoria_1, subcategoria_2: rateio.subcategoria_2,
    subcategoria_3: rateio.subcategoria_3, subcategoria_4: rateio.subcategoria_4,
    ...documentos,
  }
  const reembolso = await prepararReembolso(db, schema, {
    ...detalhes, data: dataEmissao, categoria_id: categoria.id, categoria_cliente_nome: rateio.categoria_nome,
    fornecedor_id: fornecedorId, fornecedor_nome: fornecedorNome, idempotency_key: chave,
    valor_total_despesa_centavos: total,
  }, userId, despesaId, 'FINANCEIRO', { original: rateio, registradoPor, recebimento: recibo })

  const demais = (rateiosOrigem.results ?? []).filter(r => r.id !== rateioId)
  const valorDireto = pago + demais.reduce((s, r) => s + Number(r.valor_rateado_centavos || 0), 0)
  const parcelasAbertas = demais.some(r => Number(r.valor_pago_real_centavos || 0) < Number(r.valor_rateado_centavos))
  const ultimaDataDireta = [rateio, ...demais].map(r => text(r.data_pagamento)).filter(Boolean).sort().pop() ?? null
  const statements = [
    settlementRevisionStatement(db, revisaoChave, revisao),
    insertStatement(db, schema, 'lancamentos', {
      ...detalhes, ...shareCategory, id: despesaId,
      fornecedores_favoritos_id: fornecedorId, fornecedor_nome: fornecedorNome,
      fluxo: 'SAIDA', tipo_caixa: 'SHARE', status: 'PAGO', escopo_financeiro: 'CAIXA_SHARE',
      data_pagamento: dataPagamento, conta_bancaria_id: banco, forma_pagamento: forma, comprovante_url: comprovante,
      pago_diretamente: 0, reembolsavel: 1, reembolso_quitado: recibo ? 1 : 0,
      origem_tipo: 'DESPESA', origem_id: despesaId, idempotency_key: chave, criado_por: userId,
    }, ['id', 'descricao', 'fluxo', 'valor_centavos', 'conta_bancaria_id', 'status']),
    insertStatement(db, schema, 'contas_apagar', {
      id: id(), lancamentos_id: despesaId, descricao, aeronave_id: rateio.aeronave_id,
      data_vencimento: vencimento, valor_centavos: amount, categoria_id: categoria.id,
      categoria_nome: shareCategory.categoria_nome, fornecedor_id: fornecedorId,
      origem_tipo: 'DESPESA', status: 'PAGO', data_pagamento: dataPagamento,
      banco_pagamento: banco, comprovante_pagamento_url: comprovante, criado_por: userId,
    }, ['id', 'lancamentos_id', 'valor_centavos', 'data_vencimento', 'status']),
    ...reembolso.statements,
    ...(pago ? [updateStatement(db, schema, 'rateio_despesas', {
      valor_rateado_centavos: pago, percentual_uso: round3((pago / total) * 100),
      status: 'PAGO_DIRETAMENTE', atualizado_em: new Date().toISOString(),
    }, 'id = ?', [rateioId])] : []),
    ...(lancamento.id ? [updateStatement(db, schema, 'lancamentos', Object.fromEntries(Object.entries({
        valor_centavos: valorDireto || lancamento.valor_centavos,
        status: valorDireto ? parcelasAbertas ? 'EM_ABERTO' : 'PAGO' : 'CANCELADO',
        data_pagamento: valorDireto && !parcelasAbertas ? ultimaDataDireta : null,
        ...(schema.get('lancamentos')?.has('registrado_por') ? { registrado_por: registradoPor || '' } : {}),
        atualizado_em: new Date().toISOString(),
      }).filter(([campo]) => schema.get('lancamentos')?.has(campo))), 'id = ?', [origemId])] : []),
    ...(atual.envio_id && !parcelasAbertas ? [db.prepare(`UPDATE envio_despesas SET status = 'CONCLUIDO',
      atualizado_em = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('CONVERTIDO', 'APROVADO', 'EMAIL_ENVIADO')`).bind(atual.envio_id)] : []),
    auditStatement(db, schema, 'rateio_despesas', rateioId, 'RECLASSIFICACAO_REEMBOLSO_SHARE', userId,
      Number(rateio.valor_rateado_centavos), amount, observacoes, chave),
  ]
  try {
    await commitSettlement(db, statements)
  } catch (error) {
    const repetida = await buscarBaixa()
    if (repetida) return repetida
    throw error
  }
  return { ok: true, ...reembolso.result, lancamento_fornecedor_id: despesaId }
}

export async function settleCotista(
  db: Database, entityId: string, body: Row, userId: string | null,
  aoConfirmar: D1PreparedStatement[] = [], fechamento?: TabelaBaixaFechamento,
  cardContext?: {
    natureza: 'PAGAMENTO_DIRETO'
    lancamento: Row
    rateios: Row[]
    statements: D1PreparedStatement[]
    revision: number
    envio_id: null
    envio_lancamento_id: null
    movimento_id: null
    grupo_envio_legado?: null
  },
): Promise<Row> {
  const carregarContexto = () => fechamento
    ? contextoBaixaFechamento(db, entityId, fechamento)
    : contextoBaixaCotista(db, entityId)
  const initial = cardContext
    ? cardContext
    : await carregarContexto()
  if (initial.natureza === 'RECEBIMENTO_SHARE') {
    const payments = Array.isArray(body.pagamentos) ? body.pagamentos as RealPayment[] : []
    const allowed = new Set((initial.rateios as Row[]).map(r => String(r.id)))
    for (const p of payments) for (const r of p.rateios || []) {
      if (!allowed.has(r.rateio_id)) throw new FinanceError('Rateio fora da seleção', 'rateio_fora_da_conta')
    }
    // A selection containing one allocation must not silently settle another allocation.
    if (allowed.size === 1) for (const p of payments) if (!p.rateios?.length) p.rateios = [{ rateio_id: [...allowed][0], valor_centavos: p.valor_centavos }]
    return settleReceivable(db, String((initial as Row).conta_id), { ...body, pagamentos: payments }, userId, aoConfirmar)
  }
  const registradoPor = await responsavelBaixaDireta(db, userId)
  const lancamento = initial.lancamento as Row
  const lancamentoId = nullableText(lancamento.id)
  const envioId = nullableText(initial.envio_id)
  const envioLancamentoId = nullableText(initial.envio_lancamento_id) ?? envioId
  const movimentoId = nullableText(initial.movimento_id)
  const tabela = movimentoId ? 'rateio_hold' : 'rateio_despesas'
  const aeronaveId = nullableText(lancamento.aeronave_id)
  const grupoLegado = nullableText(initial.grupo_envio_legado)
  const key = movimentoId ? chaveBaixaDiretaHolding(movimentoId) : grupoLegado ? `direto:grupo-legado:${grupoLegado}` : `direto:${lancamentoId ?? envioLancamentoId ?? entityId}`
  const revision = cardContext?.revision ?? await readSettlementRevision(db, key)
  const context = cardContext ?? await carregarContexto()
  if (context.natureza !== 'PAGAMENTO_DIRETO' || nullableText(context.movimento_id) !== movimentoId
    || nullableText((context.lancamento as Row).id) !== lancamentoId
    || (nullableText(context.envio_lancamento_id) ?? nullableText(context.envio_id)) !== envioLancamentoId) {
    throw new FinanceError('O vínculo da despesa foi alterado. Reabra a baixa e confira os dados.', 'baixa_concorrente', 409)
  }
  const rows = context.rateios as Row[]
  const schema = await loadSchema(db)
  let totalRateadoGrupo = rows.reduce((sum, row) => sum + Number(row.valor_rateado_centavos || 0), 0)
  let totalPagoGrupo = rows.reduce((sum, row) => sum + Number(row.valor_pago_real_centavos || 0), 0)
  // A baixa individual também precisa validar o grupo completo, não somente
  // o saldo da parcela selecionada. Impede pagar duas vezes uma despesa cujo
  // rateio legado atribuiu 100% do valor a cada participante.
  if (lancamentoId || movimentoId) {
    const pai = movimentoId
      ? await db.prepare('SELECT valor_centavos FROM movimentos_holding WHERE id = ?').bind(movimentoId).first<Row>()
      : await db.prepare('SELECT valor_centavos FROM lancamentos WHERE id = ?').bind(lancamentoId).first<Row>()
    const coluna = movimentoId ? holdingMovementColumn(schema) : 'lancamento_id'
    const totalRateado = await db.prepare(`SELECT SUM(valor_rateado_centavos) AS total, COUNT(*) AS quantidade,
      SUM(COALESCE(valor_pago_real_centavos, 0)) AS pago FROM ${tabela}
      WHERE ${coluna} = ? AND UPPER(COALESCE(status,'')) <> 'CANCELADO'`).bind(movimentoId ?? lancamentoId).first<Row>()
    if (Number(totalRateado?.quantidade || 0) > 0) {
      totalRateadoGrupo = Number(totalRateado?.total || 0)
      totalPagoGrupo = Number(totalRateado?.pago || 0)
    }
    if (!cardContext && pai && Number(totalRateado?.quantidade || 0) > 0 && Number(totalRateado?.total) !== Number(pai.valor_centavos)) {
      throw new FinanceError('A soma das parcelas diverge do valor da despesa. Concilie o rateio antes de registrar a baixa.', 'rateio_total_divergente', 409)
    }
  }
  const payments = Array.isArray(body.pagamentos) ? body.pagamentos as RealPayment[] : []
  if (!payments.length || payments.some(p => !p || typeof p !== 'object')) {
    throw new FinanceError('Informe pelo menos um pagamento direto', 'pagamentos_obrigatorios')
  }
  const paymentKeys = new Set<string>()
  const novosPagamentos: Array<{ pagamento: RealPayment; chave: string; rateios: Array<{ rateio_id: string; valor_centavos: number }> }> = []
  let novoTotalGrupo = 0
  for (const p of payments) {
    const requestKey = nullableText(p.idempotency_key)
    if (!requestKey) throw new FinanceError('Identificador do pagamento obrigatório', 'idempotency_key_obrigatoria')
    if (requestKey.length > 128) throw new FinanceError('Identificador do pagamento inválido', 'idempotency_key_invalida')
    if (paymentKeys.has(requestKey)) throw new FinanceError('Identificadores de pagamento duplicados', 'idempotency_key_duplicada')
    paymentKeys.add(requestKey)
    if (p.tipo_pagador !== 'COTISTA' || !p.pagador_cotista_id) throw new FinanceError('Pagamento direto exige identificar o cotista pagador', 'cotista_pagador_obrigatorio')
    const payer = await db.prepare('SELECT id FROM cotista_aeronave WHERE id = ? AND aeronave_id = ?').bind(p.pagador_cotista_id, aeronaveId).first<Row>()
    if (!payer) throw new FinanceError('Pagador não pertence à aeronave', 'pagador_invalido')
    if (!validSettlementDate(String(p.data_pagamento || ''))) throw new FinanceError('Data de pagamento inválida', 'data_pagamento_invalida')
    if (p.conta_bancaria_id) throw new FinanceError('Pagamento direto do cotista não utiliza uma conta bancária da Share', 'conta_share_em_pagamento_direto')
    const amount = asPositiveCents(p.valor_centavos)
    const allocations = Array.isArray(p.rateios) ? p.rateios : []
    if (!allocations.length
      || allocations.some(r => !r || typeof r.rateio_id !== 'string')
      || new Set(allocations.map(r => r.rateio_id)).size !== allocations.length) {
      throw new FinanceError('Distribuição de pagamento inválida', 'rateios_invalidos')
    }
    const rateios = allocations.map(a => ({ rateio_id: a.rateio_id, valor_centavos: asPositiveCents(a.valor_centavos) }))
    if (rateios.reduce((sum, allocation) => sum + allocation.valor_centavos, 0) !== amount) throw new FinanceError('Valor diferente da soma dos rateios', 'distribuicao_pagamento_invalida')
    if (rateios.some(a => !rows.some(r => r.id === a.rateio_id))) {
      throw new FinanceError('Rateio fora do lançamento', 'rateio_fora_da_conta')
    }
    const idempotencyPrefix = `DIRETO-COTISTA:${requestKey}:`
    const existing = await db.prepare(`SELECT * FROM ${parcelasDoRateio(tabela)} WHERE status = 'CONFIRMADO' AND substr(idempotency_key, 1, ?) = ?`).bind(idempotencyPrefix.length, idempotencyPrefix).all<Row>()
    const old = existing.results || []
    const rateioPagador = !movimentoId
      ? rows.find(r => String(r.cotista_id ?? '') === String(p.pagador_cotista_id))
      : null
    const idsEsperados = rateioPagador ? [String(rateioPagador.id)] : rateios.map(a => a.rateio_id)
    if (old.length) {
      if (old.some(o => o.pagador_cotista_id !== p.pagador_cotista_id || o.data_pagamento !== p.data_pagamento || o.tipo_pagador !== 'COTISTA')
        // Pagador único concentra o desembolso na própria linha; as demais
        // cotas só registram a quitação com valor 0. A repetição é idempotente
        // quando cada parcela confere com o valor gravado na sua linha.
        || old.some(o => {
          const rateioId = String(o.idempotency_key).slice(idempotencyPrefix.length)
          const esperado = rateioPagador
            ? (rateioId === String(rateioPagador.id) ? amount : 0)
            : rateios.find(a => a.rateio_id === rateioId)?.valor_centavos
          return esperado === undefined || Number(o.valor_centavos) !== esperado
        })
        || (rateioPagador
          ? !old.some(o => o.idempotency_key === `${idempotencyPrefix}${rateioPagador.id}`)
          : old.length !== idsEsperados.length)) {
        throw new FinanceError('Chave de pagamento reutilizada com outros dados', 'idempotencia_conflitante', 409)
      }
      continue
    }
    novoTotalGrupo += amount
    if (totalPagoGrupo + novoTotalGrupo > totalRateadoGrupo) {
      throw new FinanceError('Pagamento excede o valor total da despesa', 'despesa_excedida')
    }
    novosPagamentos.push({ pagamento: p, chave: requestKey, rateios })
  }
  if (!novosPagamentos.length) {
    if (cardContext?.statements.length || aoConfirmar.length) {
      await commitSettlement(db, [
        ...(cardContext?.statements ?? []),
        settlementRevisionStatement(db, key, revision),
        ...aoConfirmar,
      ])
    }
    return { ok: true, idempotent: true }
  }
  const statements: D1PreparedStatement[] = [
    ...(cardContext?.statements ?? []),
    settlementRevisionStatement(db, key, revision),
  ]
  const valoresAtualizados = new Map(rows.map(r => [String(r.id), Number(r.valor_pago_real_centavos || 0)]))
  const datasAtualizadas = new Map(rows.map(r => [String(r.id), nullableText(r.data_pagamento)]))
  const rateiosComAnterior = new Set<string>()
  for (const { pagamento: p, chave: requestKey, rateios: allocations } of novosPagamentos) {
    // O rateio representa a responsabilidade econômica; o valor pago real
    // representa quem desembolsou. Quando o mesmo cotista é selecionado como
    // pagador de mais de uma linha (por exemplo, rateio 50/50), todo o valor
    // das linhas selecionadas deve ficar na linha desse pagador. Assim, em um
    // total de R$ 260,00, a linha do pagador recebe R$ 260,00 e a outra fica
    // com R$ 0,00, sem alterar os R$ 130,00 de valor rateado de cada linha.
    const destino = !movimentoId
      ? rows.find(r => String(r.cotista_id ?? '') === String(p.pagador_cotista_id))
      : null
    const valorPago = allocations.reduce((sum, allocation) => sum + allocation.valor_centavos, 0)
    const destinos = destino
      ? [{ rateio: destino, valor: valorPago }]
      : allocations.map(allocation => ({ rateio: rows.find(r => r.id === allocation.rateio_id)!, valor: allocation.valor_centavos }))
    for (const { rateio: rateioDestino, valor } of destinos) {
      if (['PAGO', 'PAGO_DIRETAMENTE', 'REEMBOLSADO', 'RECEBIDO', 'CONFIRMADO', 'LIQUIDADO', 'CANCELADO', 'ESTORNO'].includes(upper(rateioDestino.status))) throw new FinanceError('Rateio já liquidado ou cancelado', 'rateio_ja_liquidado', 409)
      const next = (valoresAtualizados.get(String(rateioDestino.id)) || 0) + valor
      valoresAtualizados.set(String(rateioDestino.id), next)
      datasAtualizadas.set(String(rateioDestino.id), String(p.data_pagamento))
      if (!rateiosComAnterior.has(String(rateioDestino.id))) {
        const anterior = parcelaAnterior(rateioDestino, null, Boolean(movimentoId))
        if (anterior) statements.push(registrarParcela(db, tabela, anterior))
        rateiosComAnterior.add(String(rateioDestino.id))
      }
      statements.push(registrarParcela(db, tabela, {
        id: id(), rateio_id: rateioDestino.id, conta_receber_id: null, tipo_pagador: 'COTISTA', pagador_cotista_id: p.pagador_cotista_id,
        valor_centavos: valor, data_pagamento: p.data_pagamento, conta_bancaria_id: null,
        comprovante_url: nullableText(p.comprovante_url), forma_pagamento: nullableText(p.forma_pagamento), observacoes: nullableText(p.observacoes),
        status: 'CONFIRMADO', idempotency_key: `DIRETO-COTISTA:${requestKey}:${rateioDestino.id}`, criado_por: userId,
      }))
      statements.push(updateStatement(db, schema, tabela, {
        valor_pago_real_centavos: next, status: next >= Number(rateioDestino.valor_rateado_centavos) ? (movimentoId ? 'PAGO' : 'PAGO_DIRETAMENTE') : 'EM_ABERTO',
        data_pagamento: p.data_pagamento,
        ...(schema.get(tabela)?.has('url_doc') && p.comprovante_url && !rateioDestino.url_doc ? { url_doc: p.comprovante_url } : {}),
        pago_por: p.pagador_cotista_id, pago_diretamente: 1, registrado_por: registradoPor, atualizado_em: new Date().toISOString(),
      }, 'id = ?', [rateioDestino.id]))
      if (destino) {
        for (const allocation of allocations) {
          const responsabilidade = rows.find(r => r.id === allocation.rateio_id)
          if (!responsabilidade || responsabilidade.id === rateioDestino.id) continue
          // A linha continua responsável apenas pelo seu valor rateado, mas o
          // pagador deve aparecer nela também. O desembolso real não é
          // duplicado: permanece concentrado na linha do pagador. Cada cota
          // liquidada recebe a parcela da baixa (valor 0,00, sem desembolso
          // nesta linha) para que o histórico não fique vazio na cota alheia.
          if (!rateiosComAnterior.has(String(responsabilidade.id))) {
            const anteriorResponsabilidade = parcelaAnterior(responsabilidade, null, Boolean(movimentoId))
            if (anteriorResponsabilidade) statements.push(registrarParcela(db, tabela, anteriorResponsabilidade))
            rateiosComAnterior.add(String(responsabilidade.id))
          }
          statements.push(registrarParcela(db, tabela, {
            id: id(), rateio_id: responsabilidade.id, conta_receber_id: null, tipo_pagador: 'COTISTA', pagador_cotista_id: p.pagador_cotista_id,
            valor_centavos: 0, data_pagamento: p.data_pagamento, conta_bancaria_id: null,
            comprovante_url: nullableText(p.comprovante_url), forma_pagamento: nullableText(p.forma_pagamento), observacoes: nullableText(p.observacoes),
            status: 'CONFIRMADO', idempotency_key: `DIRETO-COTISTA:${requestKey}:${responsabilidade.id}`, criado_por: userId,
          }))
          statements.push(updateStatement(db, schema, tabela, {
            valor_pago_real_centavos: 0,
            status: movimentoId ? 'PAGO' : 'PAGO_DIRETAMENTE',
            data_pagamento: p.data_pagamento,
            pago_por: p.pagador_cotista_id,
            pago_diretamente: 1,
            registrado_por: registradoPor,
            atualizado_em: new Date().toISOString(),
          }, 'id = ?', [responsabilidade.id]))
        }
      }
    }
  }
  const dataPagamentoGrupo = [...datasAtualizadas.values()].filter((data): data is string => Boolean(data)).sort().pop() ?? null
  const lancamentoTemRegistro = Boolean(schema.get('lancamentos')?.has('registrado_por'))
  const movimentoTemRegistro = Boolean(schema.get('movimentos_holding')?.has('registrado_por'))
  const paiRateioId = lancamentoId ?? envioLancamentoId
  if (paiRateioId && totalRateadoGrupo > 0 && totalPagoGrupo + novoTotalGrupo >= totalRateadoGrupo) {
    statements.push(db.prepare(`UPDATE rateio_despesas SET status = CASE
      WHEN COALESCE(pago_diretamente, 0) = 1 THEN 'PAGO_DIRETAMENTE' ELSE 'PAGO' END
      WHERE lancamento_id = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO'`).bind(paiRateioId))
  }
  // O pagamento pode ficar registrado na cota do pagador; o pai é liquidado
  // quando a soma paga cobre o total do grupo, não apenas quando cada cota individual fecha.
  if (lancamentoId) statements.push(db.prepare(`UPDATE lancamentos SET status = CASE WHEN
      (SELECT COALESCE(SUM(valor_pago_real_centavos), 0) FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO') >=
      (SELECT COALESCE(SUM(valor_rateado_centavos), 0) FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO')
      AND EXISTS (SELECT 1 FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO') THEN 'PAGO' ELSE 'EM_ABERTO' END,
    data_pagamento = CASE WHEN (SELECT COALESCE(SUM(valor_pago_real_centavos), 0) FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO') >=
      (SELECT COALESCE(SUM(valor_rateado_centavos), 0) FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO')
      AND EXISTS (SELECT 1 FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO') THEN ? ELSE NULL END,
    pago_diretamente = 1${lancamentoTemRegistro ? ', registrado_por = ?' : ''}, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?`).bind(
      lancamentoId, lancamentoId, lancamentoId, lancamentoId, lancamentoId, lancamentoId, dataPagamentoGrupo, ...(lancamentoTemRegistro ? [registradoPor] : []), lancamentoId))
  if (envioLancamentoId) statements.push(db.prepare(`UPDATE envio_despesas SET status = 'CONCLUIDO', atualizado_em = CURRENT_TIMESTAMP
    WHERE ${envioId ? 'id = ?' : 'lancamento_id = ?'} AND status IN ('CONVERTIDO', 'APROVADO', 'EMAIL_ENVIADO')
      AND EXISTS (SELECT 1 FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO')
      AND (SELECT COALESCE(SUM(valor_pago_real_centavos), 0) FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO') >=
        (SELECT COALESCE(SUM(valor_rateado_centavos), 0) FROM rateio_despesas WHERE lancamento_id = ? AND COALESCE(status, '') <> 'CANCELADO')`)
      .bind(envioId ?? envioLancamentoId, envioLancamentoId, envioLancamentoId, envioLancamentoId))
  // Grupo legado sem lançamento-pai: encerra os envios originais da operação
  // quando a soma paga cobre o total rateado do grupo.
  if (grupoLegado && totalRateadoGrupo > 0 && totalPagoGrupo + novoTotalGrupo >= totalRateadoGrupo) {
    statements.push(db.prepare(`UPDATE rateio_despesas SET status = CASE
      WHEN COALESCE(pago_diretamente, 0) = 1 THEN 'PAGO_DIRETAMENTE' ELSE 'PAGO' END
      WHERE grupo_envio_legado = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO'`).bind(grupoLegado))
    statements.push(db.prepare(`UPDATE envio_despesas SET status = 'CONCLUIDO', atualizado_em = CURRENT_TIMESTAMP
      WHERE id IN (SELECT lancamento_id FROM rateio_despesas WHERE grupo_envio_legado = ?)
        AND status IN ('CONVERTIDO', 'APROVADO', 'EMAIL_ENVIADO')`).bind(grupoLegado))
  }
  if (movimentoId) {
    const column = holdingMovementColumn(schema)
    const quitado = `SELECT id FROM movimentos_holding WHERE id = ? AND status = 'PAGO' AND pago_diretamente = 1`
    statements.push(
      db.prepare(`UPDATE movimentos_holding SET status = 'PAGO', data_pagamento = ?, pago_diretamente = 1,
        conta_bancaria_id = NULL${movimentoTemRegistro ? ', registrado_por = ?' : ''}, atualizado_em = CURRENT_TIMESTAMP
        WHERE id = ? AND EXISTS (SELECT 1 FROM rateio_hold WHERE ${column} = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO')
          AND (SELECT COALESCE(SUM(valor_pago_real_centavos), 0) FROM rateio_hold WHERE ${column} = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO') >=
              (SELECT COALESCE(SUM(valor_rateado_centavos), 0) FROM rateio_hold WHERE ${column} = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO')`)
        .bind(dataPagamentoGrupo, ...(movimentoTemRegistro ? [registradoPor] : []), movimentoId, movimentoId, movimentoId, movimentoId),
      db.prepare(`UPDATE contas_apagar SET status = 'PAGO', data_pagamento = ?, banco_pagamento = NULL, atualizado_em = CURRENT_TIMESTAMP
        WHERE movimentos_id IN (${quitado}) AND UPPER(COALESCE(status, '')) NOT IN ('PAGO', 'CANCELADO')`)
        .bind(dataPagamentoGrupo, movimentoId),
      db.prepare(`UPDATE envio_despesas SET status = 'CONCLUIDO', atualizado_em = CURRENT_TIMESTAMP
        WHERE (movimentos_holding_id = ? OR movimentacao_id = ?) AND status IN ('CONVERTIDO', 'APROVADO', 'EMAIL_ENVIADO')
          AND EXISTS (${quitado})`).bind(movimentoId, movimentoId, movimentoId),
    )
  }
  await commitSettlement(db, [...statements, ...aoConfirmar])
  return { ok: true, idempotent: false, natureza: 'PAGAMENTO_DIRETO', lancamento_id: lancamentoId, envio_id: envioId }
}

export async function settleCotistaCard(db: Database, entityId: string, body: Row, userId: string | null): Promise<Row> {
  const chaveRevisao = `direto:${entityId}`
  const revision = await readSettlementRevision(db, chaveRevisao)
  const lancamento = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(entityId).first<Row>()
  if (!lancamento) throw new FinanceError('Lançamento não encontrado', 'lancamento_nao_encontrado', 404)
  if (upper(lancamento.tipo_caixa) !== 'CLIENTE' || upper(lancamento.grupo_categoria) !== 'CAIXA CLIENTE'
    || !['SAIDA', 'DESPESA'].includes(upper(lancamento.fluxo))
    || ['RECIBO_SAIDA', 'NF_SAIDA', 'RECIBO_REEMBOLSO', 'REEMBOLSO'].includes(upper(lancamento.origem_tipo))
    || asFlag(lancamento.reembolsavel)) {
    throw new FinanceError('Esta operação deve usar o fluxo financeiro específico da origem', 'baixa_card_nao_suportada', 409)
  }

  const schema = await loadSchema(db)
  const command = normalizeCommand({ ...lancamento, ...body, tipo_caixa: 'CLIENTE', fluxo: 'SAIDA' }, userId, { internal: true })
  const metadata = await resolveLancamentoMetadata(db, command)
  const amount = asPositiveCents(command.valor_centavos)
  const existente = (await db.prepare(`SELECT * FROM rateio_despesas
    WHERE lancamento_id = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO' ORDER BY id`).bind(entityId).all<Row>()).results || []
  const linhasInformadas = Array.isArray(body.rateios) ? body.rateios as Row[] : null
  if (!existente.length) {
    // A baixa pode criar o rateio, mas somente após decisão explícita e em lançamento aberto.
    if (body.criar_rateio !== true) {
      throw new FinanceError('Confirme a criação do rateio e informe os cotistas', 'rateio_nao_vinculado', 409)
    }
    if (!['EM_ABERTO', 'EM_ATRASO'].includes(upper(lancamento.status))) {
      throw new FinanceError('Despesa já baixada não pode ganhar novo rateio; edite apenas o que já existe', 'rateio_pago_edicao_restrita', 409)
    }
  }
  const linhas = linhasInformadas ?? existente
  if (!linhas.length) throw new FinanceError('Informe os cotistas do rateio', 'rateio_obrigatorio')

  const cotistas = linhas.map((linha) => nullableText(linha.cotista_id ?? linha.cotista_aeronave_id))
  if (cotistas.some((cotistaId) => !cotistaId) || new Set(cotistas).size !== cotistas.length) {
    throw new FinanceError('Cada linha do rateio deve identificar um cotista único', 'rateio_cotistas_invalidos')
  }
  const cotistaIds = cotistas as string[]
  const placeholders = cotistaIds.map(() => '?').join(', ')
  const cotistasValidos = (await db.prepare(`SELECT id, percentual_sociedade FROM cotista_aeronave
    WHERE id IN (${placeholders}) AND aeronave_id = ? AND COALESCE(status, 'ativo') <> 'inativo'`)
    .bind(...cotistaIds, lancamento.aeronave_id).all<Row>()).results || []
  if (cotistasValidos.length !== cotistaIds.length) throw new FinanceError('Todos os cotistas do rateio devem pertencer à aeronave', 'rateio_cotistas_invalidos')

  const percentualInformado = linhas.map((linha) => {
    const valor = Number(linha.percentual ?? linha.percentual_uso ?? linha.percentual_sociedade ?? 0)
    return Number.isFinite(valor) && valor > 0 ? valor : 0
  })
  const valores = linhas.map((linha) => asPositiveCents(linha.valor_centavos ?? linha.valorCentavos ?? linha.valor_rateado_centavos ?? linha.valorRateadoCentavos))
  if (valores.reduce((sum, valor) => sum + valor, 0) !== amount) {
    throw new FinanceError('A soma dos rateios deve ser igual ao total da despesa', 'rateio_total_divergente', 409)
  }
  const percentuais = percentualInformado.every(Boolean)
    ? percentualInformado
    : valores.map((valor) => valor * 100 / amount)
  if (Math.abs(percentuais.reduce((sum, percentual) => sum + percentual, 0) - 100) > 0.01) {
    throw new FinanceError('A soma dos percentuais do rateio deve ser 100%', 'rateio_percentual_invalido')
  }

  const existentesPorId = new Map(existente.map((linha) => [String(linha.id), linha]))
  const existentesPorCotista = new Map(existente.map((linha) => [String(linha.cotista_id), linha]))
  const usados = new Set<string>()
  const aliasRateio = new Map<string, string>()
  const rateios: Row[] = []
  const statements: D1PreparedStatement[] = []
  const dataEmissao = command.data
  const dataVencimento = command.data_vencimento || null
  const fornecedorId = nullableText(metadata.fornecedor_id)
  const categoriaId = nullableText(command.categoria_cliente_id ?? command.categoria_id)
  const categoriaNome = nullableText(metadata.categoria_nome)
  const descricao = text(metadata.descricao)
  const tipoRateio = normalizeRateioType(command.tipo_rateio)
  const temPagamentoExistente = existente.some((linha) => Number(linha.valor_pago_real_centavos || 0) > 0
    || ['PAGO', 'PAGO_DIRETAMENTE', 'RECEBIDO', 'REEMBOLSADO', 'LIQUIDADO'].includes(upper(linha.status)))

  for (let index = 0; index < linhas.length; index += 1) {
    const linha = linhas[index]
    const cotistaId = cotistaIds[index]
    const chaveCliente = nullableText(linha.id ?? linha.rateio_id ?? linha.chave) ?? cotistaId
    const anterior = (chaveCliente && existentesPorId.get(chaveCliente)) || existentesPorCotista.get(cotistaId)
    const rateioId = anterior ? String(anterior.id) : id()
    if (usados.has(rateioId)) throw new FinanceError('Linha de rateio duplicada', 'rateios_invalidos')
    usados.add(rateioId)
    if (chaveCliente) aliasRateio.set(chaveCliente, rateioId)
    aliasRateio.set(cotistaId, rateioId)
    const percentualSociedade = Number(linha.percentual_sociedade ?? cotistasValidos.find((cotista) => cotista.id === cotistaId)?.percentual_sociedade ?? percentuais[index])
    const valorAnterior = Number(anterior?.valor_rateado_centavos ?? 0)
    const mudouRateio = !anterior || String(anterior.cotista_id) !== cotistaId || valorAnterior !== valores[index]
      || Math.abs(Number(anterior?.percentual_uso ?? 0) - percentuais[index]) > 0.000001
    if (temPagamentoExistente && mudouRateio) {
      throw new FinanceError('Não é possível alterar rateios com pagamentos confirmados', 'rateio_pago_edicao_restrita', 409)
    }
    const valoresRateio: Row = {
      lancamento_id: entityId, cotista_id: cotistaId, aeronave_id: lancamento.aeronave_id,
      data_emissao: dataEmissao, data_vencimento: dataVencimento, periodicidade: nullableText(metadata.periodicidade),
      categoria_id: categoriaId, categoria_nome: categoriaNome,
      fornecedor_id: fornecedorId, tipo_rateio: tipoRateio,
      percentual_sociedade: Number.isFinite(percentualSociedade) ? percentualSociedade : percentuais[index],
      percentual_uso: percentuais[index], valor_total_centavos: amount,
      valor_rateado_centavos: valores[index], descricao_despesa: descricao,
      observacoes: nullableText(metadata.observacoes), atualizado_em: new Date().toISOString(),
    }
    const colunasRateio = schema.get('rateio_despesas')
    if (anterior) {
      const atualizaveis = Object.fromEntries(Object.entries(valoresRateio).filter(([campo]) => colunasRateio?.has(campo)))
      if (Object.keys(atualizaveis).length) statements.push(updateStatement(db, schema, 'rateio_despesas', atualizaveis, 'id = ?', [rateioId]))
      rateios.push({ ...anterior, ...valoresRateio, id: rateioId })
    } else {
      const valoresInsert = Object.fromEntries(Object.entries({
        ...valoresRateio, id: rateioId, valor_pago_real_centavos: 0, pago_diretamente: 0, status: 'EM_ABERTO', criado_por: userId,
      }).filter(([campo]) => colunasRateio?.has(campo)))
      statements.push(insertStatement(db, schema, 'rateio_despesas', valoresInsert,
        ['id', 'lancamento_id', 'cotista_id', 'aeronave_id', 'valor_rateado_centavos', 'status']))
      rateios.push({ ...valoresRateio, id: rateioId, valor_pago_real_centavos: 0, pago_diretamente: 0, status: 'EM_ABERTO' })
    }
  }
  for (const linha of existente) {
    if (usados.has(String(linha.id))) continue
    if (temPagamentoExistente || Number(linha.valor_pago_real_centavos || 0) > 0) {
      throw new FinanceError('Não é possível remover rateios com pagamentos confirmados', 'rateio_pago_edicao_restrita', 409)
    }
    statements.push(updateStatement(db, schema, 'rateio_despesas', {
      status: 'CANCELADO', atualizado_em: new Date().toISOString(),
    }, 'id = ?', [linha.id]))
  }

  const camposLancamento: Row = {
    descricao, valor_centavos: amount, data_emissao: dataEmissao, data_vencimento: dataVencimento,
    periodicidade: nullableText(metadata.periodicidade), categoria_cliente_id: categoriaId,
    categoria_nome: categoriaNome, fornecedores_favoritos_id: fornecedorId,
    fornecedor_nome: nullableText(metadata.fornecedor_nome), tipo_rateio: tipoRateio,
    observacoes: nullableText(metadata.observacoes), atualizado_em: new Date().toISOString(),
  }
  const camposLancamentoValidos = Object.fromEntries(Object.entries(camposLancamento)
    .filter(([campo]) => schema.get('lancamentos')?.has(campo)))
  if (Object.keys(camposLancamentoValidos).length) {
    statements.push(updateStatement(db, schema, 'lancamentos', camposLancamentoValidos, 'id = ?', [entityId]))
  }

  const pagamentos = Array.isArray(body.pagamentos) ? body.pagamentos as Row[] : []
  const pagamentosNormalizados = pagamentos.map((pagamento) => {
    const alocacoesInformadas = Array.isArray(pagamento.rateios) ? pagamento.rateios as Row[] : []
    const alocacoes = alocacoesInformadas.length ? alocacoesInformadas : (() => {
      const doPagador = rateios.filter((rateio) => String(rateio.cotista_id) === String(pagamento.pagador_cotista_id))
      if (doPagador.length !== 1) throw new FinanceError('Informe o rateio de destino do pagamento', 'rateios_invalidos')
      return [{ rateio_id: doPagador[0].id, valor_centavos: pagamento.valor_centavos }]
    })()
    return {
      ...pagamento,
      rateios: alocacoes.map((alocacao: Row) => {
        const referencia = text(alocacao.rateio_id ?? alocacao.id ?? alocacao.cotista_id)
        const rateioId = aliasRateio.get(referencia) ?? (rateios.some((rateio) => rateio.id === referencia) ? referencia : null)
        if (!rateioId) throw new FinanceError('Pagamento referencia rateio inexistente', 'rateio_fora_da_conta')
        return { ...alocacao, rateio_id: rateioId }
      }),
    }
  })
  return settleCotista(db, entityId, { ...body, pagamentos: pagamentosNormalizados }, userId, [], undefined, {
    natureza: 'PAGAMENTO_DIRETO', lancamento, rateios, statements, revision,
    envio_id: null, envio_lancamento_id: null, movimento_id: null,
  })
}

function receiptReplayMatches(p: RealPayment, saved: Row[]): boolean {
  if (!p.idempotency_key) return false
  const matches = saved.filter(r => String(r.idempotency_key || '').startsWith(`${p.idempotency_key}:`))
  if (!matches.length || matches.reduce((sum, r) => sum + Number(r.valor_centavos), 0) !== Number(p.valor_centavos)) return false
  if (matches.some(r => r.tipo_pagador !== p.tipo_pagador || nullableText(r.pagador_cotista_id) !== nullableText(p.pagador_cotista_id) || nullableText(r.pagador_holding_id) !== nullableText(p.pagador_holding_id) || r.data_pagamento !== p.data_pagamento || nullableText(r.conta_bancaria_id) !== nullableText(p.conta_bancaria_id))) return false
  return !p.rateios?.length || (matches.length === p.rateios.length && p.rateios.every(a => matches.some(r => r.rateio_id === a.rateio_id && Number(r.valor_centavos) === Number(a.valor_centavos))))
}
