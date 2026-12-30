import { z } from 'zod'
import { PERIODICIDADES_RATEIO, TIPOS_RATEIO } from '../../shared/financeiro-contracts'
import {
  createClientExpenseRateios,
  createExpense,
  emitirReciboColaborador,
  emitirReciboPagamento,
  emitirReciboReembolso,
  emitirReciboSaida,
  settleCotista,
  settlePayable,
  settleReceivable,
  settleShareExpense,
  settleShareRevenue,
  FinanceError,
} from './FinanceiroKernel'
import { carregarDadosBalancoMensal, limitesMes } from './balancoMensalRoutes'
import { calcularBalancoMensal } from './balancoMensal'
import { baixarMovimentoHolding } from './baixarMovimentoHolding'
import { categoriaExigePeriodicidade, mensagemErroCategoriaCliente, resolverCategoriaCliente } from './categoriaClienteSubcategorias'
import { usuarioPodeGerenciarFinanceiro } from './financeiroAuth'

type Row = Record<string, unknown>
type Database = D1Database

const objectSchema = z.record(z.string(), z.unknown())
const operationSchema = z.object({
  operacao: z.enum(['BAIXA', 'CONCILIACAO', 'RATEIO', 'RECIBO', 'MOVIMENTACAO_HOLDING', 'FECHAMENTO_BALANCO']),
  dados: objectSchema,
}).strict()
const dateValid = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}
const text = (value: unknown) => String(value ?? '').trim()
const nullable = (value: unknown) => text(value) || null
const fail = (message: string, code: string, status = 400): never => { throw new FinanceError(message, code, status) }
const newId = () => crypto.randomUUID()

function parseData<T extends z.ZodType>(schema: T, value: unknown, code: string): z.infer<T> {
  const parsed = schema.safeParse(value)
  if (!parsed.success) return fail('Comando financeiro inválido', code)
  return parsed.data
}

function requireActor(userId: string | null): string {
  if (!userId) return fail('Usuário não autenticado', 'nao_autorizado', 401)
  return userId
}

async function requireFinanceActor(db: Database, userId: string | null): Promise<string> {
  const actor = requireActor(userId)
  if (!await usuarioPodeGerenciarFinanceiro(db, actor)) fail('Usuário sem permissão para operações financeiras', 'caixa_share_nao_autorizado', 403)
  return actor
}

const baixas = z.object({
  alvo: z.enum(['RATEIO_CLIENTE', 'RATEIO_HOLDING', 'CONTA_PAGAR', 'CONTA_RECEBER', 'DESPESA_SHARE', 'RECEITA_SHARE', 'MOVIMENTACAO_HOLDING']),
  entidade_id: z.string().trim().min(1).max(128),
  pagamento: objectSchema,
  fechamento: z.boolean().optional(),
}).strict()

const rateio = z.object({
  modo: z.enum(['NOVA_DESPESA', 'ENVIO_CLIENTE']),
  origem_id: z.string().trim().min(1).max(128).optional(),
  comando: objectSchema,
}).strict()

const fechamento = z.object({
  aeronave_id: z.string().trim().min(1).max(128),
  competencia: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/),
}).strict()

const tiposRecibo: Record<string, (db: Database, data: Row, userId: string | null) => Promise<Row>> = {
  recibo_reembolso: emitirReciboReembolso,
  recibo_colaborador: emitirReciboColaborador,
  recibo_pagamento: emitirReciboPagamento,
  recibo_saida: emitirReciboSaida,
}

export async function registrarMovimentacaoHolding(db: Database, data: Row, userId: string | null): Promise<Row> {
  const actor = await requireFinanceActor(db, userId)
  const holdingId = text(data.holding_id)
  const dataEmissao = text(data.data_emissao ?? data.data)
  const periodicidade = text(data.periodicidade || 'ÚNICO')
  const descricao = text(data.descricao)
  const fluxo = text(data.fluxo).toUpperCase()
  const ehAporte = fluxo === 'APORTE'
  const dataVencimento = fluxo === 'APORTE' ? null : nullable(data.data_vencimento) ?? dataEmissao
  const valor = Number(data.valor_centavos)
  if (!holdingId || !dateValid(dataEmissao) || (dataVencimento !== null && !dateValid(dataVencimento)) || !descricao
    || !Number.isSafeInteger(valor) || valor <= 0
    || !['ENTRADA', 'SAIDA', 'APORTE', 'ESTORNO', 'REEMBOLSO'].includes(fluxo)) {
    fail('Dados da movimentação da holding inválidos', 'dados_movimento_holding_invalidos')
  }
  if (!(PERIODICIDADES_RATEIO as readonly string[]).includes(periodicidade)) fail('Periodicidade inválida', 'periodicidade_holding_invalida')
  const tipoRateio = ehAporte ? 'FIXO' : text(data.tipo_rateio || 'VOO_EMPRESTIMO').toUpperCase()
  if (!(TIPOS_RATEIO as readonly string[]).includes(tipoRateio)) fail('Tipo de rateio inválido', 'tipo_rateio_invalido')

  const holding = await db.prepare('SELECT id, aeronave_id FROM holdings WHERE id = ? LIMIT 1')
    .bind(holdingId).first<{ id: string; aeronave_id: string | null }>()
  if (!holding) return fail('Holding não encontrada', 'holding_nao_encontrada')
  const aeronaveId = nullable(data.aeronave_id)
  if (aeronaveId && !await db.prepare('SELECT id FROM aeronave WHERE id = ? LIMIT 1').bind(aeronaveId).first()) fail('Aeronave inválida', 'aeronave_invalida')
  const socioId = nullable(data.socio_id)
  if (socioId && !await db.prepare('SELECT id FROM hold_socios WHERE id = ? AND holding_id = ? LIMIT 1').bind(socioId, holdingId).first()) fail('Sócio não pertence à holding', 'socio_nao_pertence_a_holding')

  const contaBancariaId = ehAporte ? nullable(data.conta_bancaria_id) : null
  const formaPagamento = ehAporte ? nullable(data.forma_pagamento ?? data.formaPagamento) : null
  if (ehAporte) {
    if (!socioId) fail('Sócio obrigatório para aporte', 'socio_aporte_obrigatorio')
    if (!aeronaveId) fail('Aeronave obrigatória para aporte', 'aeronave_aporte_obrigatoria')
    if (!contaBancariaId || !formaPagamento) fail('Conta bancária e forma de pagamento obrigatórias para aporte', 'dados_aporte_incompletos')
    const conta = await db.prepare(`SELECT id, tipo_caixa, holding_id FROM contas_bancarias
      WHERE id = ? AND ativo = 1 LIMIT 1`).bind(contaBancariaId).first<{ id: string; tipo_caixa: string | null; holding_id: string | null }>()
    if (!conta || !['HOLD', 'HOLDING'].includes(String(conta.tipo_caixa ?? '').toUpperCase()) || conta.holding_id !== holdingId) {
      fail('Conta bancária inválida para esta holding', 'conta_bancaria_holding_invalida')
    }
    if (holding.aeronave_id && holding.aeronave_id !== aeronaveId) fail('Aeronave divergente da holding', 'aeronave_divergente_da_holding')
    const vinculoAtivo = await db.prepare(`SELECT id FROM cotista_aeronave
      WHERE socio_id = ? AND aeronave_id = ? AND COALESCE(status, 'ativo') <> 'inativo' LIMIT 1`)
      .bind(socioId, aeronaveId).first()
    if (!vinculoAtivo) fail('Sócio não está vinculado à aeronave do aporte', 'socio_aporte_sem_vinculo_aeronave')
  }

  const categoriaId = ehAporte ? null : nullable(data.categoria_id)
  let categoriaNome = ehAporte ? 'ENTRADA BANCARIA' : nullable(data.categoria_nome)
  const categoriaSubcategorias = { subcategoria_1: null as string | null, subcategoria_2: null as string | null, subcategoria_3: null as string | null, subcategoria_4: null as string | null }
  if (categoriaId) {
    const resultado = await resolverCategoriaCliente(db, categoriaId, data)
    if (resultado.erro === 'categoria_cliente_invalida') return fail('Categoria inválida para a holding', 'categoria_holding_invalida')
    if (resultado.erro) fail(mensagemErroCategoriaCliente(resultado.erro), resultado.erro)
    const categoria = resultado.categoria
    if (!categoria) return fail('Categoria inválida para a holding', 'categoria_holding_invalida')
    if (categoriaExigePeriodicidade(categoria.nome) && !text(data.periodicidade)) fail('Selecione a periodicidade para esta categoria', 'periodicidade_categoria_obrigatoria')
    categoriaNome = categoria.nome
    Object.assign(categoriaSubcategorias, {
      subcategoria_1: categoria.subcategoria_1,
      subcategoria_2: categoria.subcategoria_2,
      subcategoria_3: categoria.subcategoria_3,
      subcategoria_4: categoria.subcategoria_4,
    })
  }
  const grupoCategoria = ehAporte ? 'APORTE CLIENTE' : nullable(data.grupo_categoria)
  const fornecedorId = nullable(data.fornecedor_id)
  let fornecedorNome = nullable(data.fornecedor_nome)
  if (fornecedorId) {
    const fornecedor = await db.prepare("SELECT id, COALESCE(NULLIF(TRIM(apelido), ''), nome_completo) AS nome FROM fornecedores_favoritos WHERE id = ? LIMIT 1").bind(fornecedorId).first<{ id: string; nome: string | null }>()
    if (!fornecedor) return fail('Fornecedor inválido para a holding', 'fornecedor_holding_invalido')
    fornecedorNome = fornecedor.nome ?? fornecedorNome
  }

  const idempotencyKey = nullable(data.idempotency_key)
  if (idempotencyKey && idempotencyKey.length > 128) fail('Chave de idempotência inválida', 'idempotency_key_invalida')

  const linhas = ehAporte
    ? [{ socio_id: socioId, percentual: 100, valor_centavos: valor }]
    : Array.isArray(data.rateios) ? data.rateios as Row[] : []
  const preparadas: Array<{ id: string; socio: string; valor: number; percentual: number }> = []
  if (linhas.length) {
    if (!aeronaveId) fail('Aeronave obrigatória para rateio', 'aeronave_obrigatoria_para_rateio')
    const ids = new Set<string>()
    for (const linha of linhas) {
      const socio = text(linha.socio_id)
      const percentual = Number(linha.percentual ?? linha.percentual_sociedade)
      const valorLinha = Number(linha.valor_centavos)
      if (!socio || ids.has(socio) || !Number.isFinite(percentual) || percentual <= 0 || percentual > 100
        || !Number.isSafeInteger(valorLinha) || valorLinha <= 0) fail('Linha de rateio inválida', 'rateio_holding_invalido')
      ids.add(socio)
      const participante = await db.prepare(`SELECT hs.id FROM hold_socios hs JOIN cotista_aeronave ca ON ca.socio_id = hs.id
        WHERE hs.id = ? AND hs.holding_id = ? AND ca.aeronave_id = ? AND COALESCE(ca.status, 'ativo') <> 'inativo' LIMIT 1`)
        .bind(socio, holdingId, aeronaveId).first()
      if (!participante) fail('Sócio inválido para o rateio desta aeronave', 'socio_rateio_invalido')
      preparadas.push({ id: newId(), socio, valor: valorLinha, percentual })
    }
    if (preparadas.reduce((sum, line) => sum + line.valor, 0) !== valor
      || Math.abs(preparadas.reduce((sum, line) => sum + line.percentual, 0) - 100) > 0.01) fail('Rateio não confere com a movimentação', 'rateio_nao_confere_com_movimento')
  }

  const sameExistingMovement = async (existing: Row): Promise<boolean> => {
    const sameFields = existing.holding_id === holdingId && existing.socio_id === socioId
      && existing.aeronave_id === aeronaveId && existing.data_emissao === dataEmissao
      && existing.data_vencimento === dataVencimento && existing.periodicidade === periodicidade
      && existing.descricao === descricao && nullable(existing.numero_doc) === nullable(data.numero_doc)
      && existing.fornecedor_id === fornecedorId && nullable(existing.fornecedor_nome) === fornecedorNome
      && existing.categoria_id === categoriaId && nullable(existing.categoria_nome) === categoriaNome
      && nullable(existing.subcategoria_1) === categoriaSubcategorias.subcategoria_1
      && nullable(existing.subcategoria_2) === categoriaSubcategorias.subcategoria_2
      && nullable(existing.subcategoria_3) === categoriaSubcategorias.subcategoria_3
      && nullable(existing.subcategoria_4) === categoriaSubcategorias.subcategoria_4
      && nullable(existing.grupo_categoria) === grupoCategoria
      && (!ehAporte || (nullable(existing.conta_bancaria_id) === contaBancariaId
        && nullable(existing.forma_pagamento) === formaPagamento))
      && existing.fluxo === fluxo && Number(existing.valor_centavos) === valor
      && nullable(existing.observacoes) === nullable(data.observacoes)
    if (!sameFields) return false
    const stored = await db.prepare(`SELECT socio_id, percentual_sociedade, valor_rateado_centavos, tipo_rateio
      FROM rateio_hold WHERE movimento_id = ? ORDER BY socio_id`).bind(existing.id).all<{
        socio_id: string; percentual_sociedade: number; valor_rateado_centavos: number; tipo_rateio: string
      }>()
    const persisted = stored.results.map(line => ({
      socio: line.socio_id,
      percentual: Number(line.percentual_sociedade),
      valor: Number(line.valor_rateado_centavos),
      tipo: text(line.tipo_rateio).toUpperCase(),
    }))
    const proposed = [...preparadas].sort((a, b) => a.socio.localeCompare(b.socio)).map(line => ({
      socio: line.socio, percentual: line.percentual, valor: line.valor, tipo: tipoRateio,
    }))
    return JSON.stringify(persisted) === JSON.stringify(proposed)
  }
  if (idempotencyKey) {
    const existing = await db.prepare('SELECT * FROM movimentos_holding WHERE idempotency_key = ? LIMIT 1').bind(idempotencyKey).first<Row>()
    if (existing) {
      if (!await sameExistingMovement(existing)) fail('Chave de idempotência reutilizada com outros dados', 'idempotencia_conflitante', 409)
      return { ...existing, idempotent: true }
    }
  }

  const movementId = newId()
  const status = fluxo === 'APORTE' ? 'APORTE_MENSAL' : 'EM_ABERTO'
  const statements: D1PreparedStatement[] = [db.prepare(`INSERT INTO movimentos_holding
    (id, holding_id, socio_id, aeronave_id, tipo_caixa, data_emissao, data_vencimento, periodicidade, descricao, numero_doc,
     fornecedor_id, fornecedor_nome, categoria_id, categoria_nome, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4, grupo_categoria, fluxo,
     valor_centavos, status, data_pagamento, conta_bancaria_id, forma_pagamento, pago_diretamente, observacoes, criado_por, idempotency_key)
    VALUES (?, ?, ?, ?, 'HOLD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?) `)
    .bind(movementId, holdingId, socioId, aeronaveId, dataEmissao, dataVencimento, periodicidade, descricao, nullable(data.numero_doc),
      fornecedorId, fornecedorNome, categoriaId, categoriaNome, categoriaSubcategorias.subcategoria_1, categoriaSubcategorias.subcategoria_2,
      categoriaSubcategorias.subcategoria_3, categoriaSubcategorias.subcategoria_4, grupoCategoria, fluxo, valor,
      status, ehAporte ? dataEmissao : null, contaBancariaId, formaPagamento, nullable(data.observacoes), actor, idempotencyKey)]
  for (const line of preparadas) {
    statements.push(db.prepare(`INSERT INTO rateio_hold
      (id, movimento_id, aeronave_id, socio_id, data_emissao, data_vencimento, data_pagamento, categoria_id, categoria_nome,
       subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4,
       tipo_rateio, percentual_sociedade, percentual_uso, valor_total_centavos, valor_rateado_centavos,
       valor_pago_real_centavos, status, descricao_despesa, fornecedor_id, fornecedor, observacoes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 100, ?, ?, ?, ?, ?, ?, ?, ?) `)
      .bind(line.id, movementId, aeronaveId, line.socio, dataEmissao, dataVencimento, ehAporte ? dataEmissao : null,
        categoriaId, categoriaNome, categoriaSubcategorias.subcategoria_1, categoriaSubcategorias.subcategoria_2,
        categoriaSubcategorias.subcategoria_3, categoriaSubcategorias.subcategoria_4,
        tipoRateio, line.percentual, valor, line.valor, ehAporte ? line.valor : 0,
        ehAporte ? 'RECEBIDO' : 'EM_ABERTO', descricao, fornecedorId, fornecedorNome, nullable(data.observacoes)))
  }
  try {
    await db.batch(statements)
  } catch (error) {
    if (idempotencyKey) {
      const replay = await db.prepare('SELECT * FROM movimentos_holding WHERE idempotency_key = ? LIMIT 1').bind(idempotencyKey).first<Row>()
      if (replay) {
        if (await sameExistingMovement(replay)) return { ...replay, idempotent: true }
        fail('Chave de idempotência reutilizada com outros dados', 'idempotencia_conflitante', 409)
      }
    }
    throw error
  }
  const created = await db.prepare('SELECT * FROM movimentos_holding WHERE id = ?').bind(movementId).first<Row>()
  return { ...(created ?? { id: movementId }), idempotent: false }
}

async function fecharBalancoMensal(db: Database, dados: Row, userId: string | null): Promise<Row> {
  const actor = requireActor(userId)
  const input = parseData(fechamento, dados, 'fechamento_balanco_invalido')
  const periodo = limitesMes(input.competencia)
  const aeronave = await db.prepare('SELECT id FROM aeronave WHERE id = ? LIMIT 1').bind(input.aeronave_id).first<{ id: string }>()
  if (!aeronave) fail('Aeronave não encontrada', 'aeronave_nao_encontrada', 404)

  const fontes = await carregarDadosBalancoMensal(db, input.aeronave_id, periodo.fim)
  // `avisosDetalhados` só serve à tela: fora do snapshot, para o hash dos meses já fechados não mudar.
  const { avisosDetalhados: _avisosDetalhados, ...balanco } = calcularBalancoMensal(fontes.participantes, fontes.rateios, fontes.pagamentos, fontes.ajustes, periodo.inicio, periodo.fim, [input.competencia])
  if (balanco.avisos.length) fail('Balanço possui pendências e não pode ser fechado', 'balanco_com_pendencias', 409)
  const snapshot = { aeronave_id: input.aeronave_id, competencia: input.competencia, inicio: periodo.inicio, fim: periodo.fim, balanco, holdings: fontes.holdings }
  const snapshotJson = JSON.stringify(snapshot)
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshotJson))
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  const key = `FECHAMENTO_BALANCO:${input.aeronave_id}:${input.competencia}`
  const existente = await db.prepare('SELECT * FROM balanco_fechamentos WHERE aeronave_id = ? AND competencia = ? LIMIT 1')
    .bind(input.aeronave_id, input.competencia).first<Row>()
  if (existente) {
    if (existente.snapshot_sha256 !== hash) fail('O balanço já foi fechado com outra composição', 'balanco_ja_fechado', 409)
    return { id: existente.id, aeronave_id: input.aeronave_id, competencia: input.competencia, status: 'FECHADO', snapshot_sha256: hash, idempotente: true }
  }
  const id = newId()
  try {
    await db.prepare(`INSERT INTO balanco_fechamentos
      (id, aeronave_id, competencia, inicio, fim, versao, snapshot_json, snapshot_sha256, fechado_por, idempotency_key)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
      .bind(id, input.aeronave_id, input.competencia, periodo.inicio, periodo.fim, snapshotJson, hash, actor, key).run()
  } catch (error) {
    const race = await db.prepare('SELECT * FROM balanco_fechamentos WHERE aeronave_id = ? AND competencia = ? LIMIT 1')
      .bind(input.aeronave_id, input.competencia).first<Row>()
    if (race?.snapshot_sha256 === hash) return { id: race.id, aeronave_id: input.aeronave_id, competencia: input.competencia, status: 'FECHADO', snapshot_sha256: hash, idempotente: true }
    if (race) fail('O balanço já foi fechado com outra composição', 'balanco_ja_fechado', 409)
    throw error
  }
  return { id, aeronave_id: input.aeronave_id, competencia: input.competencia, status: 'FECHADO', snapshot_sha256: hash, idempotente: false }
}

export async function executarOperacaoFinanceira(db: Database, raw: unknown, userId: string | null): Promise<Row> {
  const command = parseData(operationSchema, raw, 'operacao_financeira_invalida')
  await requireFinanceActor(db, userId)
  const data = command.dados as Row
  switch (command.operacao) {
    case 'BAIXA': {
      requireActor(userId)
      const baixa = parseData(baixas, data, 'baixa_financeira_invalida')
      const pagamento = baixa.pagamento as Row
      if (baixa.alvo === 'MOVIMENTACAO_HOLDING') return await baixarMovimentoHolding(db, baixa.entidade_id, pagamento, requireActor(userId))
      if (baixa.alvo === 'RATEIO_CLIENTE' || baixa.alvo === 'RATEIO_HOLDING') {
        const tabela = baixa.alvo === 'RATEIO_HOLDING' ? 'rateio_hold' : 'rateio_despesas'
        return await settleCotista(db, baixa.entidade_id, pagamento, userId, [], baixa.fechamento === true ? tabela : undefined) as Row
      }
      if (baixa.alvo === 'CONTA_PAGAR') return await settlePayable(db, baixa.entidade_id, pagamento, userId) as Row
      if (baixa.alvo === 'CONTA_RECEBER') return await settleReceivable(db, baixa.entidade_id, pagamento, userId) as Row
      if (baixa.alvo === 'DESPESA_SHARE') return await settleShareExpense(db, baixa.entidade_id, pagamento, userId) as Row
      return await settleShareRevenue(db, baixa.entidade_id, pagamento, userId) as Row
    }
    case 'CONCILIACAO': {
      requireActor(userId)
      const input = parseData(z.object({ entidade_id: z.string().trim().min(1).max(128), confirmacao: objectSchema }).strict(), data, 'conciliacao_financeira_invalida')
      const { confirmarConciliacaoDireta } = await import('./conciliarBaixaDireta')
      return await confirmarConciliacaoDireta(db, input.entidade_id, input.confirmacao, userId!) as Row
    }
    case 'RATEIO': {
      requireActor(userId)
      const input = parseData(rateio, data, 'rateio_financeiro_invalido')
      if (input.modo === 'ENVIO_CLIENTE') {
        if (!input.origem_id || text(input.comando.lancamento_id) !== input.origem_id) fail('Identificador de envio inválido', 'envio_despesa_invalido')
        return await createClientExpenseRateios(db, input.comando, userId) as Row
      }
      return await createExpense(db, input.comando, userId) as Row
    }
    case 'RECIBO': {
      const actor = requireActor(userId)
      const tipo = text(data.tipo_recibo)
      const emitir = tiposRecibo[tipo]
      if (!emitir) fail('Tipo de recibo não suportado', 'tipo_recibo_invalido')
      return await emitir(db, data, actor) as Row
    }
    case 'MOVIMENTACAO_HOLDING':
      return await registrarMovimentacaoHolding(db, data, userId)
    case 'FECHAMENTO_BALANCO':
      return await fecharBalancoMensal(db, data, userId)
  }
}
