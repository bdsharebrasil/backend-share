import { FinanceError } from './FinanceiroKernel'
import { usuarioPodeEditarLancamentoPago } from './financeiroAuth'
import { listarTodos } from './repositories/d1'

/**
 * Exclusão definitiva (hard delete) de lançamentos com efeito cascata.
 *
 * Para cada lançamento informado são apagados: rateios (com o histórico de
 * baixas em baixas_json), contas a pagar/receber, recibos, custos de voo de
 * empréstimo, registros de envio e vínculos. Quando o lançamento participa de
 * um reembolso, a cascata inclui a saída e a entrada correspondentes no Caixa
 * Share, o recebível do reembolso e o próprio registro em `reembolsos`.
 *
 * Tudo é montado antes de executar, em lotes dentro de um batch D1, para que
 * uma falha não deixe lançamentos órfãos.
 */
export type ResultadoExclusaoLancamentos = {
  excluidos: string[]
  caixaShare: string[]
  reembolsos: number
  contasApagar: number
  contasReceber: number
  rateios: number
  recebidosNaoEncontrados: string[]
}

type Colunas = Map<string, Set<string>>

const STATUS_LIQUIDADOS = new Set(['PAGO', 'PAGO_DIRETAMENTE', 'RECEBIDO', 'REEMBOLSADO', 'AGUARDANDO_REEMBOLSO'])
const ORIGENS_ENTRADA_VINCULADA = ['REEMBOLSO', 'RECIBO_REEMBOLSO', 'RELATORIO_DESPESA_VIAGEM']
const LIMITE_POR_REQUISICAO = 200
const TAMANHO_LOTE = 40

const texto = (valor: unknown) => (typeof valor === 'string' ? valor.trim() : valor == null ? '' : String(valor).trim())
const maiusculo = (valor: unknown) => texto(valor).toUpperCase()
const emLista = (valores: string[]) => valores.map(() => '?').join(', ')

async function carregarColunas(db: D1Database): Promise<Colunas> {
  const tabelas = await listarTodos(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
  const colunas: Colunas = new Map()
  for (const { name } of tabelas) {
    const info = await listarTodos(db, 'SELECT name FROM pragma_table_info(?)', String(name))
    colunas.set(String(name), new Set(info.map((coluna) => String(coluna.name))))
  }
  return colunas
}

async function idsDaConsulta(db: D1Database, sql: string, parametros: string[]): Promise<string[]> {
  if (!parametros.length) return []
  const linhas = await listarTodos(db, sql, ...parametros)
  return linhas.map((linha) => texto(linha.id)).filter(Boolean)
}

async function executarEmLotes(db: D1Database, statements: D1PreparedStatement[]) {
  for (let i = 0; i < statements.length; i += TAMANHO_LOTE) {
    await db.batch(statements.slice(i, i + TAMANHO_LOTE))
  }
}

export async function excluirLancamentosEmCascata(
  db: D1Database,
  idsBrutos: unknown,
  userId: string | null,
): Promise<ResultadoExclusaoLancamentos> {
  const solicitados = [...new Set((Array.isArray(idsBrutos) ? idsBrutos : []).map(texto).filter(Boolean))]
  if (!solicitados.length) throw new FinanceError('Selecione pelo menos um lançamento para excluir.', 'selecao_vazia')
  if (solicitados.length > LIMITE_POR_REQUISICAO) {
    throw new FinanceError(`Selecione no máximo ${LIMITE_POR_REQUISICAO} lançamentos por vez.`, 'selecao_excedida')
  }
  if (solicitados.some((id) => id.startsWith('emprestimo:'))) {
    throw new FinanceError('Custos de voo de empréstimo são excluídos pelo recibo de origem.', 'custo_emprestimo_edite_ou_cancele_recibo_origem')
  }

  const colunas = await carregarColunas(db)
  if (!colunas.has('lancamentos')) throw new FinanceError('Lançamentos indisponíveis.', 'nao_encontrado', 404)

  // ---- Resolve os ids recebidos (lançamento, rateio ou envio) para lançamentos-pai.
  const lancamentos = new Set<string>()
  const rateiosDiretos = new Set<string>()
  const encontrados = new Set<string>()
  for (const id of solicitados) {
    if (await db.prepare('SELECT 1 FROM lancamentos WHERE id = ?').bind(id).first()) {
      encontrados.add(id)
      lancamentos.add(id)
      continue
    }
    if (colunas.has('rateio_despesas')) {
      const rateio = await db.prepare('SELECT id, lancamento_id FROM rateio_despesas WHERE id = ?').bind(id).first<Record<string, unknown>>()
      if (rateio) {
        encontrados.add(id)
        rateiosDiretos.add(texto(rateio.id))
        const pai = texto(rateio.lancamento_id)
        if (pai) lancamentos.add(pai)
        continue
      }
    }
    if (colunas.has('envio_despesas') && await db.prepare('SELECT 1 FROM envio_despesas WHERE id = ?').bind(id).first()) {
      encontrados.add(id)
      lancamentos.add(id)
    }
  }
  if (!encontrados.size) throw new FinanceError('Nenhum lançamento encontrado para excluir.', 'nao_encontrado', 404)

  // ---- Fecha o grafo do reembolso / relatório até estabilizar.
  const contasApagar = new Set<string>()
  const contasReceber = new Set<string>()
  const reembolsos = new Set<string>()
  const colunasReembolsos = colunas.get('reembolsos')
  for (let rodada = 0; rodada < 6; rodada += 1) {
    const assinatura = () => `${lancamentos.size}|${contasApagar.size}|${contasReceber.size}|${reembolsos.size}`
    const antes = assinatura()

    const lista = [...lancamentos]
    ;(await idsDaConsulta(db, `SELECT id FROM contas_apagar WHERE lancamentos_id IN (${emLista(lista)})`, lista))
      .forEach((id) => contasApagar.add(id))
    ;(await idsDaConsulta(db, `SELECT id FROM contas_areceber WHERE lancamentos_id IN (${emLista(lista)})`, lista))
      .forEach((id) => contasReceber.add(id))

    if (colunasReembolsos?.has('lancamento_cliente_id')) {
      const filtros: string[] = []
      const parametros: string[] = []
      if (lista.length) {
        filtros.push(`lancamento_origem_id IN (${emLista(lista)})`, `lancamento_cliente_id IN (${emLista(lista)})`)
        parametros.push(...lista, ...lista)
      }
      const contas = [...contasReceber]
      if (contas.length && colunasReembolsos.has('conta_receber_id')) {
        filtros.push(`conta_receber_id IN (${emLista(contas)})`)
        parametros.push(...contas)
      }
      if (filtros.length) {
        const linhas = await listarTodos(db, `SELECT id, lancamento_origem_id, lancamento_cliente_id, conta_receber_id FROM reembolsos
          WHERE ${filtros.map((filtro) => `(${filtro})`).join(' OR ')}`, ...parametros)
        for (const linha of linhas) {
          reembolsos.add(texto(linha.id))
          ;[linha.lancamento_origem_id, linha.lancamento_cliente_id].map(texto).filter(Boolean).forEach((id) => lancamentos.add(id))
          const conta = texto(linha.conta_receber_id)
          if (conta) contasReceber.add(conta)
        }
      }
    }

    // Entradas do Caixa Share pareadas ao reembolso ou à despesa (origem_id → REEMBOLSO).
    const referencias = [...new Set([...lancamentos, ...reembolsos])]
    ;(await idsDaConsulta(db, `SELECT id FROM lancamentos WHERE origem_id IN (${emLista(referencias)})
        AND UPPER(COALESCE(origem_tipo, '')) IN (${emLista(ORIGENS_ENTRADA_VINCULADA)})`,
    [...referencias, ...ORIGENS_ENTRADA_VINCULADA]))
      .forEach((id) => lancamentos.add(id))

    // Relatórios de despesa de viagem: cliente, Share, custo integral e recebível usam chaves próprias.
    const relatorios = lista.length ? await listarTodos(db, `SELECT DISTINCT origem_id FROM lancamentos
      WHERE id IN (${emLista(lista)}) AND UPPER(COALESCE(origem_tipo, '')) = 'RELATORIO_DESPESA_VIAGEM'`, ...lista) : []
    for (const { origem_id: relatorio } of relatorios) {
      const chave = texto(relatorio)
      if (!chave) continue
      const familia = await idsDaConsulta(db, 'SELECT id FROM lancamentos WHERE idempotency_key IN (?, ?, ?)', [
        `RELATORIO_DESPESA_VIAGEM:${chave}:REEMBOLSO_CLIENTE:LANCAMENTO_CLIENTE`,
        `RELATORIO_DESPESA_VIAGEM:${chave}:REEMBOLSO_CLIENTE:LANCAMENTO_SHARE`,
        `RELATORIO_DESPESA_VIAGEM:${chave}:CUSTO_INTEGRAL`,
      ])
      familia.forEach((id) => lancamentos.add(id))
      ;(await idsDaConsulta(db, 'SELECT id FROM contas_areceber WHERE idempotency_key = ?', [`RELATORIO_DESPESA_VIAGEM:${chave}:CONTA_RECEBER`]))
        .forEach((id) => contasReceber.add(id))
    }

    if (assinatura() === antes) break
  }

  const listaFinal = [...lancamentos]
  const dadosLancamentos = listaFinal.length
    ? await listarTodos(db, `SELECT id, tipo_caixa, UPPER(COALESCE(status, '')) AS status FROM lancamentos
        WHERE id IN (${emLista(listaFinal)})`, ...listaFinal)
    : []
  const liquidado = dadosLancamentos.some((linha) => STATUS_LIQUIDADOS.has(String(linha.status)))
    || (await idsDaConsulta(db, `SELECT id FROM rateio_despesas WHERE lancamento_id IN (${emLista(listaFinal)})
        AND (COALESCE(valor_pago_real_centavos, 0) > 0 OR UPPER(COALESCE(status, '')) IN ('PAGO', 'PAGO_DIRETAMENTE', 'RECEBIDO', 'REEMBOLSADO', 'AGUARDANDO_REEMBOLSO'))`,
    listaFinal)).length > 0
  if (liquidado && !(await usuarioPodeEditarLancamentoPago(db, userId || ''))) {
    throw new FinanceError(
      'Alguns lançamentos selecionados já têm baixa registrada. Somente administradores e o financeiro master podem excluí-los.',
      'lancamento_baixado_edicao_restrita_gestor',
      403,
    )
  }

  // ---- Filhos
  const contasAPagarLista = [...contasApagar]
  const contasReceberLista = [...contasReceber]
  const rateios = colunas.has('rateio_despesas')
    ? [...new Set([
      ...rateiosDiretos,
      ...await idsDaConsulta(db, `SELECT id FROM rateio_despesas WHERE lancamento_id IN (${emLista(listaFinal)})`, listaFinal),
      ...await idsDaConsulta(db, `SELECT id FROM rateio_despesas WHERE conta_apagar_id IN (${emLista(contasAPagarLista)})`, contasAPagarLista),
      ...await idsDaConsulta(db, `SELECT id FROM rateio_despesas WHERE conta_receber_id IN (${emLista(contasReceberLista)})`, contasReceberLista),
    ])]
    : []
  const recibos = colunas.has('recibos')
    ? await idsDaConsulta(db, `SELECT id FROM recibos WHERE lancamento_id IN (${emLista(listaFinal)})`, listaFinal)
    : []
  const reciboRateios = colunas.has('recibo_rateio')
    ? await idsDaConsulta(db, `SELECT id FROM recibo_rateio WHERE recibo_id IN (${emLista(recibos)}) OR rateio_id IN (${emLista(rateios)})`, [...recibos, ...rateios])
    : []
  const custosEmprestimo = colunas.has('custos_voos_emprestimo')
    ? await idsDaConsulta(db, `SELECT id FROM custos_voos_emprestimo WHERE lancamento_id IN (${emLista(listaFinal)})`, listaFinal)
    : []
  const envios = colunas.has('envio_despesas')
    ? await idsDaConsulta(db, `SELECT id FROM envio_despesas WHERE id IN (${emLista(listaFinal)}) OR lancamento_id IN (${emLista(listaFinal)})`,
      [...listaFinal, ...listaFinal])
    : []
  const universo = [...listaFinal, ...reembolsos, ...contasAPagarLista, ...contasReceberLista, ...rateios, ...recibos, ...reciboRateios]
  const vinculos = colunas.has('financeiro_vinculos')
    ? await idsDaConsulta(db, `SELECT id FROM financeiro_vinculos WHERE origem_id IN (${emLista(universo)}) OR destino_id IN (${emLista(universo)})`,
      [...universo, ...universo])
    : []

  // ---- Statements: filhos primeiro, lançamentos por último.
  const statements: D1PreparedStatement[] = []
  const apagar = (tabela: string, lista: string[]) => {
    if (!lista.length) return
    statements.push(db.prepare(`DELETE FROM ${tabela} WHERE id IN (${emLista(lista)})`).bind(...lista))
  }
  const chavesRevisao = contasReceberLista.map((id) => `receber:${id}`)
  if (chavesRevisao.length && colunas.has('financeiro_baixa_revisoes')) {
    statements.push(db.prepare(`DELETE FROM financeiro_baixa_revisoes WHERE chave IN (${emLista(chavesRevisao)})`).bind(...chavesRevisao))
  }
  apagar('recibo_rateio', reciboRateios)
  apagar('rateio_despesas', rateios)
  apagar('contas_apagar', contasAPagarLista)
  apagar('contas_areceber', contasReceberLista)
  apagar('recibos', recibos)
  apagar('custos_voos_emprestimo', custosEmprestimo)
  apagar('envio_despesas', envios)
  apagar('financeiro_vinculos', vinculos)
  apagar('reembolsos', [...reembolsos])

  const colunasAuditoria = colunas.get('auditoria_financeira')
  if (colunasAuditoria?.has('entidade')) {
    const motivo = 'Exclusão definitiva em lote pelo Financeiro Cotista'
    for (const id of listaFinal) {
      const campos: Record<string, unknown> = {
        id: crypto.randomUUID(),
        entidade: 'lancamentos',
        entidade_id: id,
        operacao: 'EXCLUSAO',
        motivo,
        usuario_id: userId,
      }
      const nomes = Object.keys(campos).filter((nome) => colunasAuditoria.has(nome))
      statements.push(db.prepare(`INSERT INTO auditoria_financeira (${nomes.join(', ')}) VALUES (${nomes.map(() => '?').join(', ')})`)
        .bind(...nomes.map((nome) => campos[nome] ?? null)))
    }
  }
  apagar('lancamentos', listaFinal)

  await executarEmLotes(db, statements)

  return {
    excluidos: listaFinal,
    caixaShare: dadosLancamentos.filter((linha) => maiusculo(linha.tipo_caixa) === 'SHARE').map((linha) => texto(linha.id)),
    reembolsos: reembolsos.size,
    contasApagar: contasApagar.size,
    contasReceber: contasReceber.size,
    rateios: rateios.length,
    recebidosNaoEncontrados: solicitados.filter((id) => !encontrados.has(id)),
  }
}
