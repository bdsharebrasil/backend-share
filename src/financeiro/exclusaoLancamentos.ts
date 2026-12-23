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
 *
 * O schema de produção nem sempre tem todas as colunas históricas (ex.:
 * `conta_apagar_id`/`conta_receber_id` não existem em `rateio_despesas` e a PK
 * de `custos_voos_emprestimo` é `recibo_id`, não `id`). Por isso cada consulta
 * e cada DELETE são montados somente quando a tabela/coluna existe de fato —
 * consultar uma coluna ausente lança erro no D1 e derrubava a exclusão com 500.
 *
 * A detecção de schema NÃO usa `sqlite_master` nem `pragma_table_info(?)`
 * parametrizado: em produção o D1 rejeita essas leituras com
 * `D1_ERROR: not authorized: SQLITE_AUTH` (o authorizer do D1 bloqueia
 * introspecção via prepared statement), o que derrubava 100% da exclusão em
 * lote com 500 logo na primeira consulta. Em vez disso, cada tabela/coluna
 * que a cascata usa é confirmada com um SELECT normal (`LIMIT 0` devolve as
 * chaves da linha mesmo sem linhas; tabela/coluna ausente lança erro e é
 * tratada como "não existe"). É o mesmo padrão já usado em outras rotas.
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
// O D1 aceita no máximo 100 parâmetros por consulta; `listarTodos` acrescenta
// LIMIT/OFFSET (2 parâmetros), então as listas IN são fatiadas com margem.
const PARAMETROS_POR_CONSULTA = 80

// Tabelas e colunas que a cascata consulta. Só o que está aqui é sondado —
// nada de varrer `sqlite_master`, que o D1 bloqueia com SQLITE_AUTH.
const TABELAS_DA_CASCATA = [
  'lancamentos',
  'contas_apagar',
  'contas_areceber',
  'rateio_despesas',
  'reembolsos',
  'recibos',
  'recibo_rateio',
  'custos_voos_emprestimo',
  'envio_despesas',
  'financeiro_vinculos',
  'financeiro_baixa_revisoes',
  'auditoria_financeira',
] as const
const COLUNAS_SONDADAS: Record<(typeof TABELAS_DA_CASCATA)[number], string[]> = {
  lancamentos: ['id', 'tipo_caixa', 'status', 'origem_id', 'origem_tipo', 'idempotency_key'],
  contas_apagar: ['id', 'lancamento_id', 'lancamentos_id'],
  contas_areceber: ['id', 'lancamento_id', 'lancamentos_id', 'idempotency_key'],
  rateio_despesas: ['id', 'lancamento_id', 'conta_apagar_id', 'conta_receber_id', 'valor_pago_real_centavos', 'status'],
  reembolsos: ['id', 'lancamento_origem_id', 'lancamento_cliente_id', 'conta_receber_id'],
  recibos: ['id', 'lancamento_id'],
  recibo_rateio: ['id', 'recibo_id', 'rateio_id'],
  custos_voos_emprestimo: ['id', 'recibo_id', 'lancamento_id'],
  envio_despesas: ['id', 'lancamento_id'],
  financeiro_vinculos: ['id', 'origem_id', 'destino_id'],
  financeiro_baixa_revisoes: ['chave'],
  auditoria_financeira: ['entidade', 'entidade_id', 'operacao', 'motivo', 'usuario_id', 'id'],
}

const texto = (valor: unknown) => (typeof valor === 'string' ? valor.trim() : valor == null ? '' : String(valor).trim())
const maiusculo = (valor: unknown) => texto(valor).toUpperCase()
const emLista = (valores: string[]) => valores.map(() => '?').join(', ')
const temColuna = (colunas: Colunas, tabela: string, coluna: string) => colunas.get(tabela)?.has(coluna) ?? false
// `contas_apagar`/`contas_areceber` já foram gravadas com `lancamentos_id` e com
// `lancamento_id`; usa-se a coluna que existir no banco consultado.
const colunaLancamento = (colunas: Colunas, tabela: string): string | null =>
  temColuna(colunas, tabela, 'lancamentos_id')
    ? 'lancamentos_id'
    : temColuna(colunas, tabela, 'lancamento_id')
      ? 'lancamento_id'
      : null

/**
 * Confirma uma coluna com SELECT normal (sem bind). `LIMIT 0` não retorna
 * linhas, mas o prepare já falha se tabela/coluna não existir — erro de
 * schema independe de haver linhas, então a sonda funciona até com a
 * tabela vazia.
 */
async function colunaExiste(db: D1Database, tabela: string, coluna: string): Promise<boolean> {
  try {
    // `SELECT <coluna> ... LIMIT 0` já falha no prepare se a coluna/tabela
    // não existir (erro de schema), independentemente de haver linhas.
    await db.prepare(`SELECT ${coluna} FROM ${tabela} LIMIT 0`).all()
    return true
  } catch {
    return false
  }
}

async function carregarColunas(db: D1Database): Promise<Colunas> {
  const colunas: Colunas = new Map()
  for (const tabela of TABELAS_DA_CASCATA) {
    const presentes = new Set<string>()
    // Sonda uma coluna por vez: tabela ausente => todas falham e a tabela
    // fica fora do mapa (comportamento idêntico ao antigo `colunas.has()`).
    for (const coluna of COLUNAS_SONDADAS[tabela]) {
      if (await colunaExiste(db, tabela, coluna)) presentes.add(coluna)
    }
    if (presentes.size) colunas.set(tabela, presentes)
  }
  return colunas
}

/**
 * Executa uma consulta com uma única lista `IN (__IN__)` fatiada em pedaços
 * que caibam no limite de parâmetros do D1. `fixos` são parâmetros constantes
 * acrescentados depois da lista (ex.: valores de um segundo IN fixo).
 */
async function linhasEmPedacos(
  db: D1Database,
  sql: string,
  parametros: string[],
  fixos: string[] = [],
): Promise<Record<string, unknown>[]> {
  if (!parametros.length) return []
  const linhas: Record<string, unknown>[] = []
  for (let inicio = 0; inicio < parametros.length; inicio += PARAMETROS_POR_CONSULTA) {
    const pedaco = parametros.slice(inicio, inicio + PARAMETROS_POR_CONSULTA)
    const consulta = sql.replace('__IN__', emLista(pedaco))
    linhas.push(...await listarTodos(db, consulta, ...pedaco, ...fixos))
  }
  return linhas
}

async function idsDaConsulta(
  db: D1Database,
  sql: string,
  parametros: string[],
  fixos: string[] = [],
): Promise<string[]> {
  const linhas = await linhasEmPedacos(db, sql, parametros, fixos)
  return [...new Set(linhas.map((linha) => texto(linha.id)).filter(Boolean))]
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
  const colunasLancamentos = colunas.get('lancamentos')!
  const colunaContasApagar = colunaLancamento(colunas, 'contas_apagar')
  const colunaContasReceber = colunaLancamento(colunas, 'contas_areceber')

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
    if (temColuna(colunas, 'rateio_despesas', 'lancamento_id')) {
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
    if (colunaContasApagar) {
      ;(await idsDaConsulta(db, `SELECT id FROM contas_apagar WHERE ${colunaContasApagar} IN (__IN__)`, lista))
        .forEach((id) => contasApagar.add(id))
    }
    if (colunaContasReceber) {
      ;(await idsDaConsulta(db, `SELECT id FROM contas_areceber WHERE ${colunaContasReceber} IN (__IN__)`, lista))
        .forEach((id) => contasReceber.add(id))
    }

    if (colunasReembolsos) {
      const camposReembolso = ['id', 'lancamento_origem_id', 'lancamento_cliente_id', 'conta_receber_id']
        .filter((campo) => colunasReembolsos.has(campo))
      const consultasReembolso: { coluna: string; valores: string[] }[] = []
      if (colunasReembolsos.has('lancamento_origem_id') && lista.length) {
        consultasReembolso.push({ coluna: 'lancamento_origem_id', valores: lista })
      }
      if (colunasReembolsos.has('lancamento_cliente_id') && lista.length) {
        consultasReembolso.push({ coluna: 'lancamento_cliente_id', valores: lista })
      }
      if (colunasReembolsos.has('conta_receber_id') && contasReceber.size) {
        consultasReembolso.push({ coluna: 'conta_receber_id', valores: [...contasReceber] })
      }
      if (camposReembolso.length && consultasReembolso.length) {
        for (const { coluna, valores } of consultasReembolso) {
          const linhas = await linhasEmPedacos(
            db,
            `SELECT ${camposReembolso.join(', ')} FROM reembolsos WHERE ${coluna} IN (__IN__)`,
            valores,
          )
          for (const linha of linhas) {
            reembolsos.add(texto(linha.id))
            ;[linha.lancamento_origem_id, linha.lancamento_cliente_id].map(texto).filter(Boolean).forEach((id) => lancamentos.add(id))
            const conta = texto(linha.conta_receber_id)
            if (conta) contasReceber.add(conta)
          }
        }
      }
    }

    // Entradas do Caixa Share pareadas ao reembolso ou à despesa (origem_id → REEMBOLSO).
    if (colunasLancamentos.has('origem_id') && colunasLancamentos.has('origem_tipo')) {
      const referencias = [...new Set([...lancamentos, ...reembolsos])]
      ;(await idsDaConsulta(db, `SELECT id FROM lancamentos WHERE origem_id IN (__IN__)
          AND UPPER(COALESCE(origem_tipo, '')) IN (${emLista(ORIGENS_ENTRADA_VINCULADA)})`,
      referencias, ORIGENS_ENTRADA_VINCULADA))
        .forEach((id) => lancamentos.add(id))
    }

    // Relatórios de despesa de viagem: cliente, Share, custo integral e recebível usam chaves próprias.
    if (colunasLancamentos.has('origem_id') && colunasLancamentos.has('origem_tipo')) {
      const relatorios = lista.length ? await linhasEmPedacos(db, `SELECT DISTINCT origem_id FROM lancamentos
        WHERE id IN (__IN__) AND UPPER(COALESCE(origem_tipo, '')) = 'RELATORIO_DESPESA_VIAGEM'`, lista) : []
      for (const { origem_id: relatorio } of relatorios) {
        const chave = texto(relatorio)
        if (!chave) continue
        if (colunasLancamentos.has('idempotency_key')) {
          const familia = await idsDaConsulta(db, 'SELECT id FROM lancamentos WHERE idempotency_key IN (__IN__)', [
            `RELATORIO_DESPESA_VIAGEM:${chave}:REEMBOLSO_CLIENTE:LANCAMENTO_CLIENTE`,
            `RELATORIO_DESPESA_VIAGEM:${chave}:REEMBOLSO_CLIENTE:LANCAMENTO_SHARE`,
            `RELATORIO_DESPESA_VIAGEM:${chave}:CUSTO_INTEGRAL`,
          ])
          familia.forEach((id) => lancamentos.add(id))
        }
        if (temColuna(colunas, 'contas_areceber', 'idempotency_key')) {
          ;(await idsDaConsulta(db, 'SELECT id FROM contas_areceber WHERE idempotency_key = ?', [`RELATORIO_DESPESA_VIAGEM:${chave}:CONTA_RECEBER`]))
            .forEach((id) => contasReceber.add(id))
        }
      }
    }

    if (assinatura() === antes) break
  }

  const listaFinal = [...lancamentos]
  const tipoCaixaLancamento = colunasLancamentos.has('tipo_caixa') ? 'tipo_caixa' : "NULL AS tipo_caixa"
  const statusLancamento = colunasLancamentos.has('status') ? "UPPER(COALESCE(status, '')) AS status" : "'' AS status"
  const dadosLancamentos = listaFinal.length
    ? await linhasEmPedacos(db, `SELECT id, ${tipoCaixaLancamento}, ${statusLancamento} FROM lancamentos
        WHERE id IN (__IN__)`, listaFinal)
    : []
  const condicoesBaixaRateio: string[] = []
  if (temColuna(colunas, 'rateio_despesas', 'valor_pago_real_centavos')) {
    condicoesBaixaRateio.push('COALESCE(valor_pago_real_centavos, 0) > 0')
  }
  if (temColuna(colunas, 'rateio_despesas', 'status')) {
    condicoesBaixaRateio.push(`UPPER(COALESCE(status, '')) IN ('PAGO', 'PAGO_DIRETAMENTE', 'RECEBIDO', 'REEMBOLSADO', 'AGUARDANDO_REEMBOLSO')`)
  }
  const liquidado = dadosLancamentos.some((linha) => STATUS_LIQUIDADOS.has(String(linha.status)))
    || (condicoesBaixaRateio.length && temColuna(colunas, 'rateio_despesas', 'lancamento_id')
      ? (await idsDaConsulta(db, `SELECT id FROM rateio_despesas WHERE lancamento_id IN (__IN__)
          AND (${condicoesBaixaRateio.join(' OR ')})`, listaFinal)).length > 0
      : false)
  if (liquidado && !(await usuarioPodeEditarLancamentoPago(db, userId || ''))) {
    throw new FinanceError(
      'Alguns lançamentos selecionados já têm baixa registrada. Somente administradores e o financeiro master podem excluir-los.',
      'lancamento_baixado_edicao_restrita_gestor',
      403,
    )
  }

  // ---- Filhos
  const contasAPagarLista = [...contasApagar]
  const contasReceberLista = [...contasReceber]
  const rateios: string[] = []
  if (colunas.has('rateio_despesas')) {
    const encontradosRateio = new Set<string>(rateiosDiretos)
    if (temColuna(colunas, 'rateio_despesas', 'lancamento_id')) {
      ;(await idsDaConsulta(db, 'SELECT id FROM rateio_despesas WHERE lancamento_id IN (__IN__)', listaFinal))
        .forEach((id) => encontradosRateio.add(id))
    }
    // `conta_apagar_id`/`conta_receber_id` só existem em bancos antigos: a
    // consulta só é montada quando a coluna está presente no schema real.
    if (temColuna(colunas, 'rateio_despesas', 'conta_apagar_id')) {
      ;(await idsDaConsulta(db, 'SELECT id FROM rateio_despesas WHERE conta_apagar_id IN (__IN__)', contasAPagarLista))
        .forEach((id) => encontradosRateio.add(id))
    }
    if (temColuna(colunas, 'rateio_despesas', 'conta_receber_id')) {
      ;(await idsDaConsulta(db, 'SELECT id FROM rateio_despesas WHERE conta_receber_id IN (__IN__)', contasReceberLista))
        .forEach((id) => encontradosRateio.add(id))
    }
    rateios.push(...encontradosRateio)
  }
  const recibos = temColuna(colunas, 'recibos', 'lancamento_id')
    ? await idsDaConsulta(db, 'SELECT id FROM recibos WHERE lancamento_id IN (__IN__)', listaFinal)
    : []
  const reciboRateiosSet = new Set<string>()
  if (temColuna(colunas, 'recibo_rateio', 'recibo_id')) {
    ;(await idsDaConsulta(db, 'SELECT id FROM recibo_rateio WHERE recibo_id IN (__IN__)', recibos))
      .forEach((id) => reciboRateiosSet.add(id))
  }
  if (temColuna(colunas, 'recibo_rateio', 'rateio_id')) {
    ;(await idsDaConsulta(db, 'SELECT id FROM recibo_rateio WHERE rateio_id IN (__IN__)', rateios))
      .forEach((id) => reciboRateiosSet.add(id))
  }
  const reciboRateios = [...reciboRateiosSet]
  // A PK de `custos_voos_emprestimo` é `recibo_id` (não há coluna `id`).
  const colunaCustosEmprestimo = temColuna(colunas, 'custos_voos_emprestimo', 'recibo_id')
    ? 'recibo_id'
    : temColuna(colunas, 'custos_voos_emprestimo', 'id')
      ? 'id'
      : null
  const custosEmprestimo = colunaCustosEmprestimo && temColuna(colunas, 'custos_voos_emprestimo', 'lancamento_id')
    ? await idsDaConsulta(db, `SELECT ${colunaCustosEmprestimo} AS id FROM custos_voos_emprestimo WHERE lancamento_id IN (__IN__)`, listaFinal)
    : []
  const enviosSet = new Set<string>()
  if (colunas.has('envio_despesas')) {
    ;(await idsDaConsulta(db, 'SELECT id FROM envio_despesas WHERE id IN (__IN__)', listaFinal))
      .forEach((id) => enviosSet.add(id))
    if (temColuna(colunas, 'envio_despesas', 'lancamento_id')) {
      ;(await idsDaConsulta(db, 'SELECT id FROM envio_despesas WHERE lancamento_id IN (__IN__)', listaFinal))
        .forEach((id) => enviosSet.add(id))
    }
  }
  const envios = [...enviosSet]
  const universo = [...listaFinal, ...reembolsos, ...contasAPagarLista, ...contasReceberLista, ...rateios, ...recibos, ...reciboRateios]
  const vinculosSet = new Set<string>()
  if (temColuna(colunas, 'financeiro_vinculos', 'origem_id')) {
    ;(await idsDaConsulta(db, 'SELECT id FROM financeiro_vinculos WHERE origem_id IN (__IN__)', universo))
      .forEach((id) => vinculosSet.add(id))
  }
  if (temColuna(colunas, 'financeiro_vinculos', 'destino_id')) {
    ;(await idsDaConsulta(db, 'SELECT id FROM financeiro_vinculos WHERE destino_id IN (__IN__)', universo))
      .forEach((id) => vinculosSet.add(id))
  }
  const vinculos = [...vinculosSet]

  // ---- Statements: filhos primeiro, lançamentos por último.
  const statements: D1PreparedStatement[] = []
  const apagar = (tabela: string, lista: string[], coluna = 'id') => {
    for (let inicio = 0; inicio < lista.length; inicio += PARAMETROS_POR_CONSULTA) {
      const pedaco = lista.slice(inicio, inicio + PARAMETROS_POR_CONSULTA)
      statements.push(db.prepare(`DELETE FROM ${tabela} WHERE ${coluna} IN (${emLista(pedaco)})`).bind(...pedaco))
    }
  }
  const chavesRevisao = contasReceberLista.map((id) => `receber:${id}`)
  if (chavesRevisao.length && temColuna(colunas, 'financeiro_baixa_revisoes', 'chave')) {
    apagar('financeiro_baixa_revisoes', chavesRevisao, 'chave')
  }
  apagar('recibo_rateio', reciboRateios)
  apagar('rateio_despesas', rateios)
  apagar('contas_apagar', contasAPagarLista)
  apagar('contas_areceber', contasReceberLista)
  // `custos_voos_emprestimo` referencia `recibos` e `lancamentos`: sai antes dos dois.
  if (colunaCustosEmprestimo) apagar('custos_voos_emprestimo', custosEmprestimo, colunaCustosEmprestimo)
  apagar('recibos', recibos)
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
