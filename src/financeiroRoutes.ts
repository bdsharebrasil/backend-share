import { contextoAnexosCotista, salvarAnexosCotista } from './financeiro/anexosCotista'
import { baixarCustoEmprestimo, ORIGEM_EMPRESTIMO } from './financeiro/custosEmprestimo'
import { consultarConciliacaoDireta, confirmarConciliacaoDireta } from './financeiro/conciliarBaixaDireta'
import { carregarVinculosReembolso } from './financeiro/reembolsosConsulta'
import { criarClassificadorCategoriaCotista } from './financeiro/categoriaCotistaMovimentacao'
import { usuarioPodeAcessarCaixaShare } from './financeiro/access'
import { Hono } from 'hono'
import { cancelarLancamentoComEspelhos } from './financeiro/cancelarLancamento'
import { usuarioTemPapel } from './financeiro/financeiroAuth'
import { excluirLancamentosEmCascata } from './financeiro/exclusaoLancamentos'
import { editarMovimentoHolding } from './financeiro/editarMovimentoHolding'
import { prepararCorrecaoFluxoShare } from './financeiro/corrigirFluxoShare'
import {
  createExpense,
  createReimbursement,
  allocateCentsByPercentages,
  enqueueFinance,
  issueRevenue,
  criarEntradaAvulsaShare,
  processFinanceQueue,
  settlePayable,
  settleShareExpense,
  settleShareRevenue,
  settleReceivable,
  contextoBaixaCotista,
  contextoBaixaFechamento,
  pagamentosContextoBaixa,
  reclassificarPagamentoDiretoShare,
  settleCotistaCard,
  settleCotista,
  validateFinanceSchema,
  loadSchema,
  holdingMovementColumn,
} from './financeiro/FinanceiroKernel'
import { pagamentosFolhaRoutes, EMPRESA_FOLHA_SHARE } from './financeiro/pagamentosFolhaRoutes'
import { listarSaidasFolhaShare } from './financeiro/saidasFolhaShare'
import { configuracoesRoutes } from './financeiro/configuracoesRoutes'
import { errorResponse } from './financeiro/errorResponse'
import { listar, listarTodos } from './financeiro/repositories/d1'
import { contasRoutes } from './financeiro/contasRoutes'
import { mapConta, projetarCamposConta, projetarCamposContaPagar } from './financeiro/contas'
import { documentosRelatorio } from './financeiro/documentosRelatorio'
import { enriquecerFornecedores } from './financeiro/repositories/contas'
import { balancoMensalRoutes } from './financeiro/balancoMensalRoutes'
import { dashboardCotistaRoutes } from './financeiro/dashboardCotistaRoutes'
import { horasManutencaoPorCotistaPortal, type CotaVooPortal, type VooPortal } from './financeiro/portalHoras'
import { dashboardShareRoutes } from './financeiro/dashboardShareRoutes'
import { notasSaidaRoutes } from './financeiro/notasSaidaRoutes'
import { recibosSaidaRoutes } from './financeiro/recibosSaidaRoutes'
import { notificacoesRoutes } from "./financeiro/notificacoes/routes"
import { movimentosHoldingRoutes } from './financeiro/movimentosHoldingRoutes'
import { demonstrativoIARoutes } from './financeiro/demonstrativoIARoutes'
import { recibosRoutes } from './financeiro/recibosRoutes'
import { enviosPagamentoRoutes } from './financeiro/enviosPagamentoRoutes'
import { STATUS_LANCAMENTO } from './financeiro/statuses'
import { requireCaixaShareAccess } from './financeiro/access'
import { portalClienteRoutes } from './financeiro/portalClienteRoutes'
import { portalBaixasRoutes } from './financeiro/portalBaixasRoutes'
import { usuarioPodeDarBaixaDireta, usuarioPodeEditarLancamentoPago } from './financeiro/financeiroAuth'
import { financeiroOperationsRoutes } from './financeiro/FinanceiroOperationsRoutes'
import { normalizarDocumentosFinanceiros } from './financeiro/documentosUrl'
import { selecionarColunaOpcional } from './financeiro/schemaSql'
import { agruparMovimentacoesFinanceiras } from './financeiro/agruparMovimentacoes'
import { categoriaClienteVinculadaShare, categoriaExigePeriodicidade, mensagemErroCategoriaCliente, resolverCategoriaCliente } from './financeiro/categoriaClienteSubcategorias'

type Bindings = {
  SHARE_DB: D1Database
  RESEND_API_KEY?: string
  EMAIL_FROM?: string
  GEMINI_API_KEY?: string
  SUPABASE_URL?: string
  SUPABASE_ANON_KEY?: string
  FILES?: R2Bucket
  SHARE_FILES?: R2Bucket
  R2_PUBLIC_URL?: string
}

type Variables = {
  userId: string | null
}

export const financeiroRoutes = new Hono<{
  Bindings: Bindings
  Variables: Variables
}>()

financeiroRoutes.route('/', pagamentosFolhaRoutes)
financeiroRoutes.route('/', configuracoesRoutes)
financeiroRoutes.route('/', contasRoutes)
financeiroRoutes.route('/', financeiroOperationsRoutes)
financeiroRoutes.route('/', dashboardCotistaRoutes)
financeiroRoutes.route('/', balancoMensalRoutes)
financeiroRoutes.route('/', dashboardShareRoutes)
financeiroRoutes.route('/', notasSaidaRoutes)
financeiroRoutes.route('/', recibosSaidaRoutes)
financeiroRoutes.route('/', movimentosHoldingRoutes)
financeiroRoutes.route('/', demonstrativoIARoutes)
financeiroRoutes.route('/', recibosRoutes)
financeiroRoutes.route('/', enviosPagamentoRoutes)
financeiroRoutes.route('/', portalClienteRoutes)
financeiroRoutes.route('/', portalBaixasRoutes)
financeiroRoutes.route( "/notificacoes", notificacoesRoutes)

/*
 * Esta rota somente valida o schema. Ela não cria, altera ou exclui tabelas.
 * Pode ser usada no health check ou no deploy para detectar incompatibilidade.
 */
financeiroRoutes.get('/schema/validate', async (c) => {
  try {
    await validateFinanceSchema(c.env.SHARE_DB)
    return c.json({ valido: true })
  } catch (error) {
    return errorResponse(c, error)
  }
})

financeiroRoutes.get('/solicitacoes-compra', async (c) => {
  try {
    const rows = await listar(c.env.SHARE_DB, `SELECT sc.*, e.id AS envio_id, e.status AS envio_status, e.valor, e.vencimento, e.tipo_caixa,
        e.lancamento_id, e.movimentacao_id, e.movimentos_holding_id,
        COALESCE(u.nome_exibicao, u.nome_completo, u.email, sc.solicitante_nome, sc.user_id) AS solicitante_nome
      FROM solicitacoes_compra sc
      LEFT JOIN envio_despesas e ON e.solicitacao_compra_id = sc.id
      LEFT JOIN user_profiles u ON u.id = sc.user_id
      ORDER BY datetime(COALESCE(sc.data_solicitacao, sc.data_criacao)) DESC LIMIT 500`)
    return c.json({ solicitacoes: rows })
  } catch (error) { return errorResponse(c, error) }
})
financeiroRoutes.get('/solicitacoes-pagamento', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const schema = await loadSchema(db)
    const [envios, reembolsos, holdings] = await Promise.all([
      listar(db, `SELECT l.*,
          'cliente' AS tipo,
          CAST(l.valor_centavos AS REAL) / 100 AS valor,
          l.data_emissao AS data_despesa,
          COALESCE(cp_pagar.data_vencimento, l.data_vencimento) AS vencimento,
          l.id AS lancamento_id,
          cp_pagar.id AS conta_a_pagar_id,
          cp_pagar.status AS conta_a_pagar_status,
          cp_pagar.data_pagamento_agendada AS data_pagamento_agendada,
          l.fornecedores_favoritos_id AS fornecedor_id,
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['fornecedores_favoritos_id', 'fornecedor_id'], 'lancamento_fornecedor_id')},
          COALESCE(NULLIF(TRIM(l.fornecedor_nome), ''), NULLIF(TRIM(ff.apelido), ''), NULLIF(TRIM(ff.nome_completo), ''), NULLIF(TRIM(fc.nome_fornecedor), ''), NULLIF(TRIM(fc.nome_cidade), '')) AS lancamento_fornecedor_nome,
          COALESCE(NULLIF(TRIM(cat_cliente.nome), ''), NULLIF(TRIM(cat_share.nome), ''), NULLIF(TRIM(l.categoria_nome), '')) AS lancamento_categoria_nome,
          a.matricula_registro AS aeronave_matricula,
          COALESCE(NULLIF(TRIM(voo.numero_voo), ''), NULLIF(TRIM(l.numero_voo), '')) AS numero_voo_exibicao,
          COALESCE(NULLIF(TRIM(cl.razao_social), ''), NULLIF(TRIM(hs.nome), ''), NULLIF(TRIM(ca.codigo_cliente), '')) AS cliente_razao_social,
          COALESCE(NULLIF(TRIM(u.nome_exibicao), ''), NULLIF(TRIM(u.nome_completo), ''), NULLIF(TRIM(u.email), '')) AS solicitante_nome,
          EXISTS (SELECT 1 FROM contas_areceber cr
              LEFT JOIN reembolsos re ON re.conta_receber_id = cr.id
              WHERE UPPER(COALESCE(cr.status, '')) <> 'CANCELADO'
                AND (cr.lancamentos_id IN (l.id, l.origem_id) OR cr.origem_id = l.id
                  OR re.lancamento_cliente_id = l.id)) AS tem_conta_areceber
        FROM lancamentos l
        LEFT JOIN cotista_aeronave ca ON ca.id = l.cotista_aeronave_id
        LEFT JOIN cliente cl ON cl.id = COALESCE(l.cliente_id, ca.cliente_id)
        LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
        LEFT JOIN aeronave a ON a.id = l.aeronave_id
        LEFT JOIN solicitacoes_reserva_voo voo ON voo.id = l.numero_voo
        LEFT JOIN categoria_movimentacao_cliente cat_cliente ON cat_cliente.id = l.categoria_cliente_id
        LEFT JOIN categoria_movimentacao_share cat_share ON cat_share.id = l.categoria_share_id
        LEFT JOIN fornecedores_favoritos ff ON ff.id = l.fornecedores_favoritos_id
        LEFT JOIN fornecedores_combustivel fc ON fc.id = l.fornecedores_favoritos_id
        LEFT JOIN user_profiles u ON u.id = l.criado_por
        LEFT JOIN contas_apagar cp_pagar ON cp_pagar.id = (
          SELECT cp.id FROM contas_apagar cp
          WHERE cp.lancamentos_id = l.id
            AND NULLIF(TRIM(cp.colaborador_id), '') IS NULL
          ORDER BY CASE WHEN UPPER(COALESCE(cp.status, '')) IN ('PAGO', 'CANCELADO') THEN 1 ELSE 0 END, cp.criado_em DESC
          LIMIT 1
        )
        WHERE UPPER(COALESCE(l.fluxo, '')) = 'SAIDA'
          AND UPPER(COALESCE(l.tipo_caixa, '')) = 'SHARE'
          AND (COALESCE(l.reembolsavel, 0) = 1
            OR UPPER(COALESCE(l.grupo_categoria, '')) LIKE '%REEMBOLS%')
          AND UPPER(COALESCE(l.status, '')) <> 'CANCELADO'
          AND UPPER(COALESCE(cp_pagar.status, '')) <> 'CANCELADO'
          AND COALESCE(l.pago_diretamente, 0) = 0
          AND NULLIF(TRIM(l.colaborador_id), '') IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM contas_apagar cp_colaborador
            WHERE cp_colaborador.lancamentos_id = l.id
              AND NULLIF(TRIM(cp_colaborador.colaborador_id), '') IS NOT NULL
          )
        ORDER BY date(l.data_emissao) DESC, l.criado_em DESC LIMIT 500`),
      listar(db, `SELECT ${projetarCamposContaPagar(schema, 'cp')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['data_emissao', 'data'], 'lancamento_data_emissao')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['data_vencimento'], 'lancamento_data_vencimento')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['data_pagamento'], 'lancamento_data_pagamento')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['valor_centavos'], 'lancamento_valor_centavos')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['categoria_nome'], 'lancamento_categoria_nome')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['grupo_categoria'], 'lancamento_grupo_categoria')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['tipo_rateio'], 'lancamento_tipo_rateio')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['fluxo'], 'lancamento_fluxo')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['tipo_caixa'], 'lancamento_tipo_caixa')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['reembolsavel'], 'lancamento_reembolsavel')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['reembolso_quitado'], 'lancamento_reembolso_quitado')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['descricao'], 'lancamento_descricao')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['aeronave_id'], 'lancamento_aeronave_id')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['fornecedor_id', 'fornecedores_favoritos_id'], 'lancamento_fornecedor_id')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['fornecedor_nome'], 'lancamento_fornecedor_nome')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['numero_doc', 'documento_numero'], 'lancamento_numero_doc')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['url_doc', 'documento_url'], 'lancamento_url_doc')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['status'], 'lancamento_status')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['observacoes'], 'lancamento_observacoes')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['origem_tipo'], 'lancamento_origem_tipo')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['origem_id'], 'lancamento_origem_id')},
          ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['numero_voo'], 'lancamento_numero_voo')},
          a.matricula_registro AS aeronave_matricula,
      COALESCE(NULLIF(TRIM(voo.numero_voo), ''), NULLIF(TRIM(l.numero_voo), '')) AS numero_voo,
          COALESCE(NULLIF(TRIM(cl.razao_social), ''), NULLIF(TRIM(hs.nome), ''), NULLIF(TRIM(ca.codigo_cliente), '')) AS cotista_nome,
          EXISTS (SELECT 1 FROM contas_areceber cr
            LEFT JOIN reembolsos re ON re.conta_receber_id = cr.id
            WHERE UPPER(COALESCE(cr.status, '')) <> 'CANCELADO'
              AND (cr.lancamentos_id IN (l.id, l.origem_id) OR cr.origem_id = l.id
                OR re.lancamento_cliente_id = l.id OR cr.movimentos_id = mh.id)) AS tem_conta_areceber,
          COALESCE(NULLIF(TRIM(u.nome_exibicao), ''), NULLIF(TRIM(u.nome_completo), ''), NULLIF(TRIM(u.email), '')) AS solicitante_nome
        FROM contas_apagar cp
        LEFT JOIN lancamentos l ON l.id = cp.lancamentos_id
        LEFT JOIN categoria_movimentacao_share cat ON cat.id = l.categoria_share_id
        LEFT JOIN cotista_aeronave ca ON ca.id = l.cotista_aeronave_id
        LEFT JOIN cliente cl ON cl.id = ca.cliente_id
        LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
        LEFT JOIN solicitacoes_reserva_voo voo ON voo.id = l.numero_voo
        LEFT JOIN movimentos_holding mh ON mh.id = cp.movimentos_id
        LEFT JOIN aeronave a ON a.id = cp.aeronave_id
        LEFT JOIN user_profiles u ON u.id = cp.colaborador_id
        WHERE (COALESCE(l.reembolsavel, 0) = 1
          OR UPPER(COALESCE(cp.origem_tipo, '')) IN ('RELATORIO_DESPESA_VIAGEM', 'RECIBO')
          OR UPPER(COALESCE(cp.categoria_nome, '')) LIKE '%REEMBOLS%')
          AND NULLIF(TRIM(cp.colaborador_id), '') IS NOT NULL
          AND UPPER(COALESCE(l.status, '')) <> 'CANCELADO'
          AND UPPER(cp.status) NOT IN ('PAGO', 'CANCELADO')
        ORDER BY date(cp.data_vencimento) ASC LIMIT 500`),
      listar(db, `SELECT mh.id, mh.id AS movimento_holding_id, mh.holding_id, h.nome AS holding_nome,
          mh.socio_id, hs.nome AS socio_nome, mh.aeronave_id, a.matricula_registro AS aeronave_matricula,
          ${projetarCamposConta(schema, 'movimentos_holding', 'mh', 'movimento')},
          mh.data_emissao, mh.data_vencimento, mh.data_vencimento AS vencimento,
          mh.descricao, mh.categoria_nome, mh.valor_centavos, mh.fluxo,
          mh.numero_doc, mh.numero_nf, mh.numero_recibo, mh.numero_boleto, mh.numero_demonstrativo,
          mh.url_doc, mh.url_nf, mh.url_recibo, mh.url_boleto, mh.url_demonstrativo,
          CAST(mh.valor_centavos AS REAL) / 100 AS valor, mh.status, mh.fornecedor_nome,
          mh.fornecedor_id, mh.conta_bancaria_id, mh.pago_diretamente, mh.comprovante_url,
          EXISTS (SELECT 1 FROM contas_areceber cr
            WHERE cr.movimentos_id = mh.id AND UPPER(COALESCE(cr.status, '')) <> 'CANCELADO') AS tem_conta_areceber,
          'HOLDING' AS tipo_caixa, NULL AS lancamento_id, NULL AS conta_a_pagar_id,
          NULL AS conta_a_pagar_status, mh.criado_por, mh.criado_em
        FROM movimentos_holding mh
        LEFT JOIN holdings h ON h.id = mh.holding_id
        LEFT JOIN hold_socios hs ON hs.id = mh.socio_id
        LEFT JOIN aeronave a ON a.id = mh.aeronave_id
        WHERE mh.tipo_caixa = 'HOLD' AND UPPER(mh.fluxo) = 'SAIDA'
          AND UPPER(mh.status) IN ('EM_ABERTO', 'EM_ATRASO', 'AGUARDANDO_REEMBOLSO')
          AND COALESCE(mh.pago_diretamente, 0) = 0
        ORDER BY date(mh.data_vencimento) ASC, mh.criado_em DESC LIMIT 500`),
    ])
    const [enviosComFornecedor, reembolsosComFornecedor, holdingsComFornecedor] = await Promise.all([
      enriquecerFornecedores(db, envios),
      enriquecerFornecedores(db, reembolsos),
      enriquecerFornecedores(db, holdings),
    ])
    const enviosComDetalhes = (await documentosRelatorio(db, enviosComFornecedor))
      .map(row => ({ ...row, ...mapConta(row) }))
    const holdingsComDetalhes = (await documentosRelatorio(db, holdingsComFornecedor))
      .map(row => ({ ...row, ...mapConta({ ...row, movimentos_id: row.movimento_holding_id ?? row.id }) }))
    return c.json({
      envios: enviosComDetalhes,
      holdings: holdingsComDetalhes,
      reembolsos: (await documentosRelatorio(db, reembolsosComFornecedor)).map(row => {
        const conta = mapConta(row)
        return {
          ...conta,
          lancamentoId: row.lancamentos_id ?? null,
          descricao: conta.descricao ?? null,
          numeroVoo: row.numero_voo ?? conta.numeroVoo,
          matricula_registro: row.aeronave_matricula ?? null,
          aeronave_matricula: row.aeronave_matricula ?? null,
          comprovante_url: conta.comprovantePagamentoUrl ?? null,
          data_pagamento_agendada: row.data_pagamento_agendada ?? null,
          url_doc: conta.url_doc ?? null,
          url_demonstrativo: conta.url_demonstrativo ?? null,
          url_nf: conta.url_nf ?? null,
          url_recibo: conta.url_recibo ?? null,
          url_boleto: conta.url_boleto ?? null,
        }
      }),
    })
  } catch (error) { return errorResponse(c, error) }
})

// Lista nominal para preenchimento de entradas avulsas. Nenhuma associação de cotista é criada.
financeiroRoutes.get('/share/pagadores-entrada', async c => {
  try {
    const bloqueio = await requireCaixaShareAccess(c)
    if (bloqueio) return bloqueio
    const pagadores = await listarTodos(c.env.SHARE_DB, `
      SELECT 'cliente:' || id AS id, trim(razao_social) AS nome, 'CLIENTE' AS tipo
        FROM cliente WHERE NULLIF(trim(razao_social),'') IS NOT NULL
      UNION ALL
      SELECT 'socio:' || id AS id, trim(nome) AS nome, 'SOCIO_HOLDING' AS tipo
        FROM hold_socios WHERE NULLIF(trim(nome),'') IS NOT NULL
      ORDER BY nome COLLATE NOCASE, id`)
    return c.json({ pagadores })
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.get('/lancamentos/opcoes', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const opcional = async (sql: string) => (await db.prepare(sql).all().catch((error) => { console.warn('[financeiro/opcoes] consulta opcional indisponível', error); return { results: [] } })).results ?? []
    const [categorias, contas, cotistas, holdings] = await Promise.all([
      opcional('SELECT id, nome, grupo_categoria, tipo_despesa FROM categoria_movimentacao_share ORDER BY nome'),
      opcional('SELECT id, banco, numero_conta, NULL AS tipo_conta, holding_id, tipo_caixa FROM contas_bancarias WHERE ativo = 1 ORDER BY banco'),
      opcional("SELECT ca.id, COALESCE(cl.razao_social, hs.nome, ca.codigo_cliente) AS nome, ca.aeronave_id, ca.percentual_sociedade FROM cotista_aeronave ca LEFT JOIN cliente cl ON cl.id = ca.cliente_id LEFT JOIN hold_socios hs ON hs.id = ca.socio_id ORDER BY nome"),
      opcional('SELECT id, nome, conta_bancaria FROM holdings ORDER BY nome'),
    ])
    return c.json({ categorias, contas_bancarias: contas, cotistas, holdings, pagadores: cotistas })
  } catch (error) { return errorResponse(c, error) }
})

  financeiroRoutes.get('/share/opcoes', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const tipoCaixa = c.req.query('tipo_caixa')
    const holdingId = c.req.query('holding_id')
    const filtroConta = tipoCaixa === 'HOLDING' || tipoCaixa === 'SHARE' ? `WHERE tipo_caixa = ? AND ativo = 1${holdingId && tipoCaixa === 'HOLDING' ? ' AND holding_id = ?' : ''}` : ''
    const parametrosConta = tipoCaixa === 'HOLDING' && holdingId ? [tipoCaixa, holdingId] : [tipoCaixa]
    const consultas = [
      listar(db, 'SELECT id, nome, tipo, grupo_categoria AS grupo, tipo_despesa AS classificacao, NULL AS empresa_id, COALESCE(reembolsavel, 0) AS reembolsavel FROM categoria_movimentacao_share ORDER BY nome'),
      filtroConta
        ? listar(db, `SELECT id, banco, numero_conta, NULL AS tipo_conta, holding_id, tipo_caixa, ativo FROM contas_bancarias ${filtroConta} ORDER BY banco`, ...parametrosConta)
        : listar(db, 'SELECT id, banco, numero_conta, NULL AS tipo_conta, holding_id, tipo_caixa, ativo FROM contas_bancarias WHERE ativo = 1 ORDER BY banco'),
      listar(db, 'SELECT id, razao_social, cnpj FROM empresa ORDER BY razao_social'),
      listar(db, `SELECT id, COALESCE(NULLIF(TRIM(apelido), ''), NULLIF(TRIM(nome_completo), '')) AS nome, cidade, uf, 'fornecedores_favoritos' AS origem FROM fornecedores_favoritos
        UNION ALL SELECT id, NULLIF(TRIM(nome_fornecedor), '') AS nome, nome_cidade AS cidade, NULL AS uf, 'fornecedores_combustivel' AS origem FROM fornecedores_combustivel
        UNION ALL SELECT id, COALESCE(NULLIF(TRIM(razao_social), ''), NULLIF(TRIM(empresa), ''), NULLIF(TRIM(nome_contato_responsavel), '')) AS nome, cidade, uf, 'agenda_contatos_fornecedores' AS origem FROM agenda_contatos_fornecedores
        ORDER BY nome COLLATE NOCASE`),
    ]
    const [categorias, contas, empresas, fornecedores] = await Promise.all(consultas)
    return c.json({ categorias, contas_bancarias: contas, empresas, fornecedores })
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.get('/reembolsos/vinculos', async (c) => {
  try {
    const userId = c.get('userId')
    if (!userId || !await usuarioPodeAcessarCaixaShare(c.env.SHARE_DB, userId)) return c.json({ error: 'acesso_negado' }, 403)
    return c.json({ reembolsos: await carregarVinculosReembolso(c.env.SHARE_DB) })
  }
  catch (error) { return errorResponse(c, error) }
})


// Relatório bancário de pagamentos a colaboradores. A folha é a fonte
// canônica dos seus pagamentos; contas_apagar só complementa o vínculo
// com o beneficiário, nunca é somada ao lançamento bancário.
financeiroRoutes.get('/extrato-bancario/pagamentos', async (c) => {
  try {
    const acesso = await requireCaixaShareAccess(c)
    if (acesso) return acesso
    const inicio = c.req.query('inicio')?.trim()
    const fim = c.req.query('fim')?.trim()
    const colaboradorId = c.req.query('colaborador_id')?.trim()
    const contaId = c.req.query('conta_bancaria_id')?.trim()
    const tipo = c.req.query('tipo_pagamento')?.trim().toUpperCase()
    const categoria = c.req.query('categoria')?.trim()
    const dataValida = (s: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
      const d = new Date(s + 'T00:00:00Z')
      return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s
    }
    if ((inicio && !dataValida(inicio)) || (fim && !dataValida(fim)) || (inicio && fim && inicio > fim)) {
      return c.json({ error: 'periodo_pagamento_invalido' }, 400)
    }
    const filtros: string[] = ['NULLIF(TRIM(p.colaborador_id), \'\') IS NOT NULL', 'p.valor_centavos > 0', 'date(p.data_pagamento) IS NOT NULL']
    const params: unknown[] = [EMPRESA_FOLHA_SHARE]
    if (inicio) { filtros.push('date(p.data_pagamento) >= date(?)'); params.push(inicio) }
    if (fim) { filtros.push('date(p.data_pagamento) <= date(?)'); params.push(fim) }
    if (colaboradorId) { filtros.push('p.colaborador_id = ?'); params.push(colaboradorId) }
    if (contaId) { filtros.push('p.conta_bancaria_id = ?'); params.push(contaId) }
    if (tipo) { filtros.push('p.tipo_pagamento = ?'); params.push(tipo) }
    if (categoria) { filtros.push('p.categoria_nome = ?'); params.push(categoria) }
    const rows = await listarTodos(c.env.SHARE_DB, `
      WITH contas_vinculadas AS (
        SELECT cp.lancamentos_id, cp.colaborador_id, cp.origem_tipo,
          cp.comprovante_pagamento_url, t.user_id AS tripulante_user_id,
          ROW_NUMBER() OVER (PARTITION BY cp.lancamentos_id
            ORDER BY CASE WHEN NULLIF(TRIM(cp.colaborador_id), '') IS NOT NULL OR t.user_id IS NOT NULL THEN 0 ELSE 1 END,
            CASE WHEN UPPER(COALESCE(cp.origem_tipo,'')) = 'RELATORIO_DESPESA_VIAGEM' THEN 0 ELSE 1 END, cp.id) AS rn
        FROM contas_apagar cp
        LEFT JOIN tripulacao t ON t.id = cp.tripulante_id
        WHERE UPPER(COALESCE(cp.status,'')) = 'PAGO' AND cp.lancamentos_id IS NOT NULL
          AND cp.movimentos_id IS NULL
      ), pagamentos AS (
        SELECT 'folha:' || f.id AS id, 'PAGAMENTO_FOLHA' AS origem_tipo, f.id AS origem_id,
          f.user_id AS colaborador_id, UPPER(COALESCE(NULLIF(f.rotulo,''),'FOLHA')) AS tipo_pagamento,
          CASE UPPER(f.rotulo)
            WHEN 'SALARIO' THEN 'Salário'
            WHEN 'FERIAS' THEN 'Férias'
            WHEN '13_P1' THEN '13º salário — 1ª parcela'
            WHEN '13_P2' THEN '13º salário — 2ª parcela'
            WHEN 'BENEFICIO' THEN 'Benefícios'
            WHEN 'HORAS_VOO' THEN 'Horas de voo'
            WHEN 'VOO_EMPRESTIMO' THEN 'VOO EMPRESTIMO'
            WHEN 'RESCISAO' THEN 'Rescisão'
            WHEN 'ADIANTAMENTO' THEN 'Adiantamento'
            ELSE 'Folha de pagamento' END AS categoria_nome,
          'FOLHA' AS grupo_categoria, 'Pagamento de folha' AS descricao,
          f.valor_centavos, f.data_pagamento, f.conta_pagamento_id AS conta_bancaria_id,
          f.competencia_ano, f.competencia_mes, NULL AS numero_voo, NULL AS numero_doc,
          f.comprovante_url, NULL AS lancamento_id
        FROM pagamentos_folha f
        WHERE f.empresa_id = ? AND UPPER(f.status) = 'PAGO'
        UNION ALL
        SELECT 'lancamento:' || l.id, UPPER(COALESCE(NULLIF(l.origem_tipo,''),cp.origem_tipo,'DESPESA')), l.origem_id,
          COALESCE(NULLIF(TRIM(l.colaborador_id),''), NULLIF(TRIM(cp.colaborador_id),''), cp.tripulante_user_id),
          CASE
            WHEN UPPER(COALESCE(l.origem_tipo,'')) = 'RELATORIO_DESPESA_VIAGEM'
              OR UPPER(COALESCE(cp.origem_tipo,'')) = 'RELATORIO_DESPESA_VIAGEM' THEN 'REEMBOLSO_DESPESA_VIAGEM'
            WHEN UPPER(COALESCE(l.origem_tipo,'')) = 'PAGAMENTO_FOLHA' THEN 'FOLHA'
            ELSE 'OUTRO_PAGAMENTO_COLABORADOR' END,
          CASE WHEN UPPER(COALESCE(l.origem_tipo,'')) = 'RELATORIO_DESPESA_VIAGEM'
              OR UPPER(COALESCE(cp.origem_tipo,'')) = 'RELATORIO_DESPESA_VIAGEM' THEN 'Reembolso de despesa de viagem'
            ELSE COALESCE(NULLIF(l.categoria_nome,''),'Outros pagamentos ao colaborador') END,
          l.grupo_categoria, l.descricao, l.valor_centavos, l.data_pagamento, l.conta_bancaria_id,
          NULL, NULL, l.numero_voo, l.numero_doc,
          COALESCE(NULLIF(l.comprovante_url,''),cp.comprovante_pagamento_url), l.id
        FROM lancamentos l
        LEFT JOIN contas_vinculadas cp ON cp.lancamentos_id = l.id AND cp.rn = 1
        WHERE UPPER(l.tipo_caixa) = 'SHARE' AND UPPER(l.fluxo) IN ('SAIDA','DESPESA','SAIDA REEMBOLSO')
          AND UPPER(l.status) = 'PAGO' AND COALESCE(l.pago_diretamente,0) = 0
          AND NOT (UPPER(COALESCE(l.origem_tipo,'')) = 'PAGAMENTO_FOLHA'
            AND EXISTS (SELECT 1 FROM pagamentos_folha f WHERE f.id = l.origem_id))
      )
      SELECT p.*, 'PAGO' AS status, 'SAIDA' AS fluxo, 'SHARE' AS tipo_caixa,
        COALESCE(NULLIF(TRIM(u.nome_exibicao),''), NULLIF(TRIM(u.nome_completo),''), 'Colaborador') AS colaborador_nome,
        cb.banco AS banco_pagamento_nome
      FROM pagamentos p
      JOIN contas_bancarias cb ON cb.id = p.conta_bancaria_id AND UPPER(cb.tipo_caixa) = 'SHARE'
      LEFT JOIN user_profiles u ON u.id = p.colaborador_id
      WHERE ${filtros.join(' AND ')}
      ORDER BY date(p.data_pagamento) DESC, p.id DESC
    `, ...params)
    const porTipo = new Map<string, { tipo_pagamento: string; quantidade: number; total_centavos: number }>()
    const porColaborador = new Map<string, { colaborador_id: string; colaborador_nome: string; quantidade: number; total_centavos: number }>()
    let totalCentavos = 0
    const pagamentos = rows.map(row => {
      const valor = Number(row.valor_centavos)
      totalCentavos += valor
      const chave = String(row.tipo_pagamento)
      const grupo = porTipo.get(chave) ?? { tipo_pagamento: chave, quantidade: 0, total_centavos: 0 }
      grupo.quantidade++
      grupo.total_centavos += valor
      porTipo.set(chave, grupo)
      const id = String(row.colaborador_id)
      const colaborador = porColaborador.get(id) ?? { colaborador_id: id, colaborador_nome: String(row.colaborador_nome), quantidade: 0, total_centavos: 0 }
      colaborador.quantidade++
      colaborador.total_centavos += valor
      porColaborador.set(id, colaborador)
      return { ...row, valor_centavos: valor, valor: valor / 100 }
    })
    return c.json({ pagamentos, resumo: {
      quantidade: pagamentos.length, total_centavos: totalCentavos, total: totalCentavos / 100,
      por_tipo: [...porTipo.values()], por_colaborador: [...porColaborador.values()],
    } })
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.get('/lancamentos', async (c) => {
  try {
    const inicio = c.req.query('inicio')
    const fim = c.req.query('fim')
    const caixa = c.req.query('caixa')
    const escopo = c.req.query('escopo')
    const filtros: string[] = []
    const params: unknown[] = []
    if (inicio) { filtros.push('date(COALESCE(l.data_emissao, l.criado_em)) >= date(?)'); params.push(inicio) }
    if (fim) { filtros.push('date(COALESCE(l.data_emissao, l.criado_em)) <= date(?)'); params.push(fim) }
    if (caixa) { filtros.push('l.tipo_caixa = ?'); params.push(caixa.toUpperCase()) }
    if (caixa?.toUpperCase() === 'HOLDING' && escopo === 'share') {
      const schema = await loadSchema(c.env.SHARE_DB)
      if (schema.get('lancamentos')?.has('cotista_aeronave_id') && schema.get('holdings')?.has('fluxo_financeiro')) {
        filtros.push(`NOT EXISTS (SELECT 1 FROM cotista_aeronave ca
          JOIN hold_socios hs ON hs.id = ca.socio_id
          JOIN holdings h ON h.id = hs.holding_id
          WHERE ca.id = l.cotista_aeronave_id
            AND LOWER(TRIM(COALESCE(h.fluxo_financeiro, ''))) IN ('propria', 'proprio', 'própria', 'próprio', 'cotista', 'cotistas'))`)
      }
    }
    const rows = await listarTodos(c.env.SHARE_DB, `SELECT l.*, cb.banco AS banco_pagamento_nome, COALESCE(NULLIF(TRIM(up_colaborador.nome_exibicao), ''), NULLIF(TRIM(up_colaborador.nome_completo), ''), NULLIF(TRIM(up_colaborador.email), '')) AS colaborador_nome FROM lancamentos l LEFT JOIN contas_bancarias cb ON cb.id = l.conta_bancaria_id LEFT JOIN user_profiles up_colaborador ON up_colaborador.id = l.colaborador_id${filtros.length ? ` WHERE ${filtros.join(' AND ')}` : ''} ORDER BY date(COALESCE(l.data_emissao, l.criado_em)) DESC, l.criado_em DESC, l.id DESC`, ...params)
    const lancamentos = await documentosRelatorio(c.env.SHARE_DB, await enriquecerFornecedores(c.env.SHARE_DB, rows))
    // Espelho somente leitura: a baixa e os documentos continuam sob controle da folha.
    const userId = c.get('userId')
    const folha = caixa?.toUpperCase() === 'SHARE' && userId && await usuarioPodeAcessarCaixaShare(c.env.SHARE_DB, userId)
      ? await listarSaidasFolhaShare(c.env.SHARE_DB, inicio, fim)
      : []
    return c.json({ lancamentos: [...lancamentos, ...folha] })
  } catch (error) { return errorResponse(c, error) }
})


async function origemRateio(db: D1Database, origemTipo: string, origemId: string) {
  if (origemTipo === 'lancamentos') {
    const lancamento = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(origemId).first<Record<string, unknown>>()
    if (lancamento) return { kind: 'cliente' as const, source: lancamento, movimentoId: null, origemTipo, envioConvertido: false }
    const envio = await db.prepare('SELECT * FROM envio_despesas WHERE id = ? OR lancamento_id = ? LIMIT 1').bind(origemId, origemId).first<Record<string, unknown>>()
    if (!envio) return null
    const source: Record<string, unknown> = {
      ...envio,
      valor_centavos: Math.round(Number(envio.valor_total_despesa ?? envio.valor ?? 0) * 100),
      data_emissao: envio.data_despesa ?? null,
      data_vencimento: envio.vencimento ?? null,
    }
    return { kind: 'cliente' as const, source, movimentoId: null, origemTipo, envioConvertido: String(envio.status ?? '').toUpperCase() === 'CONVERTIDO' }
  }
  if (origemTipo === 'abastecimentos') {
    const abastecimento = await db.prepare(`SELECT a.*, f.nome_fornecedor AS fornecedor_nome
      FROM abastecimentos a LEFT JOIN fornecedores_combustivel f ON f.id = a.fornecedor_id
      WHERE a.id = ?`).bind(origemId).first<Record<string, unknown>>()
    if (!abastecimento) return null
    return { kind: 'cliente' as const, source: { ...abastecimento, valor_centavos: Math.round(Number(abastecimento.valor_total || 0) * 100), descricao: abastecimento.observacao || 'Abastecimento', categoria_nome: 'Combustível', data_emissao: abastecimento.data }, movimentoId: null, origemTipo, envioConvertido: false }
  }
  if (origemTipo === 'movimentos_holding') {
    const movimento = await db.prepare('SELECT * FROM movimentos_holding WHERE id = ?').bind(origemId).first<Record<string, unknown>>()
    if (!movimento) return null
    return { kind: 'holding' as const, source: movimento, movimentoId: origemId, origemTipo, envioConvertido: false }
  }
  if (origemTipo === 'rateio_hold') {
    const rateio = await db.prepare('SELECT * FROM rateio_hold WHERE id = ?').bind(origemId).first<Record<string, unknown>>()
    if (!rateio) return null
    const movimentoId = String(rateio.movimento_id ?? rateio.movimentos_id ?? '').trim()
    const movimento = movimentoId ? await db.prepare('SELECT * FROM movimentos_holding WHERE id = ?').bind(movimentoId).first<Record<string, unknown>>() : null
    if (!movimento) return null
    return { kind: 'holding' as const, source: movimento, movimentoId, origemTipo, envioConvertido: false }
  }
  return null
}

async function categoriaClienteDaOrigemRateio(db: D1Database, source: Record<string, unknown>, body: Record<string, unknown>) {
  const explicit = String(body.categoria_cliente_id ?? source.categoria_cliente_id ?? '').trim()
  if (explicit) return explicit
  const tipoCaixa = String(source.tipo_caixa ?? source.tipo ?? '').trim().toUpperCase()
  const categoriaShareId = String(source.categoria_share_id ?? (tipoCaixa === 'SHARE' ? source.categoria_id : '') ?? '').trim()
  if (categoriaShareId) return await categoriaClienteVinculadaShare(db, categoriaShareId)
  return String(body.categoria_id ?? source.categoria_id ?? '').trim() || null
}

async function linhasRateioPorHora(db: D1Database, aeronaveId: string, holding: boolean, dataEmissao: string, body: Record<string, unknown>) {
  const mes = dataEmissao.slice(0, 7)
  const inicio = String(body.periodo_inicio ?? `${mes}-01`).slice(0, 10)
  const fim = String(body.periodo_fim ?? dataEmissao).slice(0, 10)
  const dataValida = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
  if (!dataValida(inicio) || !dataValida(fim) || inicio > fim) throw new Error('periodo_horas_invalido')
  const [cotistas, voos] = await Promise.all([
    db.prepare(`SELECT ca.id, ca.cliente_id, ca.socio_id, ca.percentual_sociedade, ca.status
      FROM cotista_aeronave ca WHERE ca.aeronave_id = ? ORDER BY ca.id`).bind(aeronaveId).all<CotaVooPortal>(),
    db.prepare(`SELECT v.id, v.data_registro, v.tempo_ac, v.tempo_cor, v.tempo_total, v.tempo_dep, v.tempo_pou, v.tempo_voo,
        v.natureza_voo, v.voo_emprestado, v.cliente_id, v.socio_id,
        v.cliente_tomador_emprestimo_id, v.socio_tomador_emprestimo_id
      FROM lancamentos_diario_bordo v WHERE v.aeronave_id = ? AND date(v.data_registro) BETWEEN date(?) AND date(?)
      ORDER BY v.data_registro, v.id`).bind(aeronaveId, inicio, fim).all<VooPortal>(),
  ])
  const pesos = horasManutencaoPorCotistaPortal(voos.results ?? [], cotistas.results ?? [], cota => holding ? String(cota.socio_id ?? '') : cota.id)
  const positivos = [...pesos.entries()].filter(([, horas]) => horas > 0)
  const totalHoras = positivos.reduce((soma, [, horas]) => soma + horas, 0)
  if (!positivos.length || totalHoras <= 0) throw new Error('base_horas_manutencao_inexistente')
  return {
    linhas: positivos.map(([cotista_id, horas]) => ({ cotista_id, horas, percentual: horas / totalHoras * 100 })),
    periodo: { inicio, fim },
    total_horas: Number(totalHoras.toFixed(4)),
  }
}

financeiroRoutes.get('/dashboard/financeiro/movimentacoes/:origemTipo/:origemId/rateio-opcoes', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const origem = await origemRateio(db, c.req.param('origemTipo'), c.req.param('origemId'))
    if (!origem) return c.json({ error: 'movimentacao_nao_encontrada' }, 404)
    if (origem.envioConvertido) return c.json({ error: 'rateio_ja_existente' }, 409)
    const aeronaveId = String(origem.source.aeronave_id ?? '').trim()
    if (!aeronaveId) return c.json({ error: 'aeronave_obrigatoria_para_rateio' }, 409)
    const rows = origem.kind === 'cliente'
      ? await listar(db, `SELECT ca.id, COALESCE(cl.razao_social, hs.nome, ca.codigo_cliente, ca.id) AS nome, COALESCE(ca.percentual_sociedade, 0) AS percentual_sugerido FROM cotista_aeronave ca LEFT JOIN cliente cl ON cl.id = ca.cliente_id LEFT JOIN hold_socios hs ON hs.id = ca.socio_id WHERE ca.aeronave_id = ? ORDER BY nome`, aeronaveId)
      : await listar(db, `SELECT DISTINCT hs.id, COALESCE(hs.nome, hs.id) AS nome, COALESCE(ca.percentual_sociedade, 0) AS percentual_sugerido FROM hold_socios hs LEFT JOIN cotista_aeronave ca ON ca.socio_id = hs.id AND ca.aeronave_id = ? WHERE hs.id IN (SELECT socio_id FROM cotista_aeronave WHERE aeronave_id = ? AND socio_id IS NOT NULL) ORDER BY nome`, aeronaveId, aeronaveId)
    return c.json({
      origem_tipo: c.req.param('origemTipo'),
      origem_id: c.req.param('origemId'),
      valor_centavos: Number(origem.source.valor_centavos ?? origem.source.valor_rateado_centavos ?? 0),
      data_vencimento: origem.source.data_vencimento ? String(origem.source.data_vencimento).slice(0, 10) : null,
      periodicidade: origem.source.periodicidade ? String(origem.source.periodicidade).toUpperCase() : null,
      cotistas: rows,
    })
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.post('/dashboard/financeiro/movimentacoes/:origemTipo/:origemId/rateio', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const origem = await origemRateio(db, c.req.param('origemTipo'), c.req.param('origemId'))
    if (!origem) return c.json({ error: 'movimentacao_nao_encontrada' }, 404)
    if (origem.envioConvertido) return c.json({ error: 'rateio_ja_existente' }, 409)
    const body = await c.req.json<Record<string, unknown>>()
    let linhas = Array.isArray(body.linhas) ? body.linhas as Array<Record<string, unknown>> : []
    const aeronaveId = String(origem.source.aeronave_id ?? '').trim()
    const valorTotal = Number(origem.source.valor_centavos ?? origem.source.valor_rateado_centavos ?? 0)
    if (!aeronaveId || !Number.isInteger(valorTotal) || valorTotal <= 0) return c.json({ error: 'valor_ou_aeronave_invalidos' }, 400)
    const dataEmissao = String(origem.source.data_emissao ?? origem.source.data ?? new Date().toISOString().slice(0, 10)).slice(0, 10)
    const dataVencimento = String(body.data_vencimento ?? dataEmissao).slice(0, 10)
    const periodicidade = String(body.periodicidade ?? 'EVENTUAL').toUpperCase()
    const tipoRateio = String(body.tipo_rateio ?? 'VOO_EMPRESTIMO').toUpperCase()
    const descricao = String(origem.source.descricao ?? origem.source.descricao_despesa ?? 'Despesa financeira')
    const categoriaClienteId = await categoriaClienteDaOrigemRateio(db, origem.source, body)
    const categoriaResultado = await resolverCategoriaCliente(db, categoriaClienteId, {
      subcategoria_1: body.subcategoria_1 ?? origem.source.subcategoria_1,
      subcategoria_2: body.subcategoria_2 ?? origem.source.subcategoria_2,
      subcategoria_3: body.subcategoria_3 ?? origem.source.subcategoria_3,
      subcategoria_4: body.subcategoria_4 ?? origem.source.subcategoria_4,
      categoria_despesa_subcategoria: body.categoria_despesa_subcategoria,
      subcategoria: body.subcategoria,
    })
    if (categoriaResultado.erro) {
      const code = categoriaResultado.erro
      return c.json({ error: mensagemErroCategoriaCliente(code), code }, 400)
    }
    const categoriaCliente = categoriaResultado.categoria
    if (categoriaExigePeriodicidade(categoriaCliente?.nome) && !String(body.periodicidade ?? '').trim()) {
      return c.json({ error: 'Selecione a periodicidade para esta categoria', code: 'periodicidade_categoria_obrigatoria' }, 400)
    }
    const categoriaId = categoriaCliente?.id ?? null
    const origemEhShare = Boolean(origem.source.categoria_share_id)
      || String(origem.source.tipo_caixa ?? origem.source.tipo ?? '').trim().toUpperCase() === 'SHARE'
    const categoriaNome = categoriaCliente?.nome ?? (origemEhShare ? null : origem.source.categoria_nome ?? null)
    const subcategorias = categoriaCliente ?? { subcategoria_1: null, subcategoria_2: null, subcategoria_3: null, subcategoria_4: null }
    let baseHoras: { periodo: { inicio: string; fim: string }; total_horas: number } | null = null
    const categoriaNormalizada = String(categoriaNome ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
    if (tipoRateio === 'VARIAVEL_POR_HORA' && /MANUTENCAO|RESERVA/.test(categoriaNormalizada)) {
      try {
        const calculado = await linhasRateioPorHora(db, aeronaveId, origem.kind === 'holding', dataEmissao, body)
        linhas = calculado.linhas
        baseHoras = { periodo: calculado.periodo, total_horas: calculado.total_horas }
      } catch (error) {
        const code = error instanceof Error ? error.message : 'base_horas_manutencao_invalida'
        return c.json({ error: code }, 409)
      }
    }
    const total = linhas.reduce((sum, line) => sum + Number(line.percentual ?? 0), 0)
    if (!linhas.length || Math.abs(total - 100) > 0.01) return c.json({ error: 'percentuais_devem_totalizar_100' }, 400)
    if (origem.origemTipo === 'abastecimentos') {
      const resultado = await createExpense(db, {
        idempotency_key: `abastecimento-rateio:${c.req.param('origemId')}`,
        abastecimentos_id: c.req.param('origemId'),
        aeronave_id: aeronaveId,
        descricao,
        data: dataEmissao,
        data_emissao: dataEmissao,
        data_vencimento: dataVencimento,
        fornecedor_id: origem.source.fornecedor_id ?? null,
        fornecedor_nome: origem.source.fornecedor_nome ?? null,
        categoria_id: categoriaId,
        categoria_cliente_id: categoriaId,
        categoria_nome: categoriaNome,
        subcategoria_1: subcategorias.subcategoria_1,
        subcategoria_2: subcategorias.subcategoria_2,
        subcategoria_3: subcategorias.subcategoria_3,
        subcategoria_4: subcategorias.subcategoria_4,
        tipo_caixa: 'CLIENTE',
        tipo_rateio: tipoRateio,
        periodicidade,
        reembolsavel: false,
        rateio_linhas: linhas.map((linha) => ({
          cotista_id: String(linha.cotista_id ?? ''),
          percentual: Number(linha.percentual),
          valor_centavos: Math.round(valorTotal * Number(linha.percentual) / 100),
        })),
      }, c.get('userId') || null, { internal: true })
      return c.json({ ok: true, lancamento_id: resultado.lancamento_id ?? resultado.id, rateio_ids: resultado.rateio_ids ?? [] }, 201)
    }
    const rateioIds: string[] = []
    const statements: D1PreparedStatement[] = []
    const valoresRateados = allocateCentsByPercentages(valorTotal, linhas.map((linha) => Number(linha.percentual)))
    for (const [index, linha] of linhas.entries()) {
      const id = crypto.randomUUID(); rateioIds.push(id)
      const percentual = Number(linha.percentual); const rateado = valoresRateados[index]
      if (origem.kind === 'cliente') {
        const cotista = await db.prepare('SELECT id, percentual_sociedade FROM cotista_aeronave WHERE id = ? AND aeronave_id = ?').bind(String(linha.cotista_id ?? ''), aeronaveId).first<{ id: string; percentual_sociedade: number | null }>()
        if (!cotista) return c.json({ error: 'cotista_cliente_invalido' }, 400)
        statements.push(db.prepare(`INSERT INTO rateio_despesas (id, lancamento_id, aeronave_id, cotista_id, data_emissao, data_vencimento, categoria_id, categoria_nome, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4, percentual_sociedade, percentual_uso, valor_total_centavos, valor_rateado_centavos, valor_pago_real_centavos, tipo_rateio, periodicidade, status, descricao_despesa, pago_diretamente) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'EM_ABERTO', ?, 0)`).bind(id, c.req.param('origemId'), aeronaveId, cotista.id, dataEmissao, dataVencimento, categoriaId, categoriaNome, subcategorias.subcategoria_1, subcategorias.subcategoria_2, subcategorias.subcategoria_3, subcategorias.subcategoria_4, Number(cotista.percentual_sociedade ?? 0), percentual, valorTotal, rateado, tipoRateio, periodicidade, descricao))
      } else {
        const socio = await db.prepare('SELECT id FROM hold_socios WHERE id = ?').bind(String(linha.cotista_id ?? '')).first<{ id: string }>()
        if (!socio || !origem.movimentoId) return c.json({ error: 'socio_holding_invalido' }, 400)
        statements.push(db.prepare(`INSERT INTO rateio_hold (id, movimento_id, aeronave_id, socio_id, data_emissao, data_vencimento, categoria_id, categoria_nome, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4, percentual_uso, valor_total_centavos, valor_rateado_centavos, valor_pago_real_centavos, tipo_rateio, periodicidade, status, descricao_despesa) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'EM_ABERTO', ?)`).bind(id, origem.movimentoId, aeronaveId, socio.id, dataEmissao, dataVencimento, categoriaId, categoriaNome, subcategorias.subcategoria_1, subcategorias.subcategoria_2, subcategorias.subcategoria_3, subcategorias.subcategoria_4, percentual, valorTotal, rateado, tipoRateio, periodicidade, descricao))
      }
    }
    await db.batch(statements)
    return c.json({ ok: true, rateio_ids: rateioIds, ...(baseHoras ? { base_horas: baseHoras } : {}) }, 201)
  } catch (error) { return errorResponse(c, error) }
})


financeiroRoutes.get('/dashboard/financeiro/movimentacoes', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const schema = await loadSchema(db)
    const colunaOpcional = (tabela: string, alias: string, alternativas: readonly string[]) =>
      selecionarColunaOpcional(schema, tabela, alias, alternativas, '__movimentacoes_coluna').replace(/ AS __movimentacoes_coluna$/, '')
    const holdingMovementColumnName = holdingMovementColumn(schema)
    const mhNumeroVoo = colunaOpcional('movimentos_holding', 'mh', ['numero_voo'])
    const rhNumeroVoo = colunaOpcional('rateio_hold', 'rh', ['numero_voo'])
    const mhData = colunaOpcional('movimentos_holding', 'mh', ['data_emissao', 'data', 'criado_em'])
    const rhData = colunaOpcional('rateio_hold', 'rh', ['data_emissao', 'data', 'criado_em'])
    const mhNumeroDoc = colunaOpcional('movimentos_holding', 'mh', ['numero_nf', 'numero_recibo', 'numero_doc', 'documento_numero'])
    const rhNumeroDoc = colunaOpcional('rateio_hold', 'rh', ['numero_nf', 'numero_recibo', 'numero_doc', 'documento_numero'])
    const mhUrlDoc = colunaOpcional('movimentos_holding', 'mh', ['url_nf', 'url_recibo', 'url_doc', 'documento_url'])
    const rhUrlDoc = colunaOpcional('rateio_hold', 'rh', ['url_nf', 'url_recibo', 'url_doc', 'documento_url'])
    const mhDescricao = colunaOpcional('movimentos_holding', 'mh', ['descricao', 'descricao_despesa', 'observacoes'])
    const rhDescricao = colunaOpcional('rateio_hold', 'rh', ['descricao_despesa', 'descricao'])
    const mhCategoria = colunaOpcional('movimentos_holding', 'mh', ['categoria_nome'])
    const rhCategoria = colunaOpcional('rateio_hold', 'rh', ['categoria_nome'])
    const envioCategoria = colunaOpcional('envio_despesas', 'e', ['categoria_nome'])
    const mhValor = colunaOpcional('movimentos_holding', 'mh', ['valor_centavos', 'valor'])
    const rhValor = colunaOpcional('rateio_hold', 'rh', ['valor_rateado_centavos', 'valor_centavos', 'valor'])
    const mhFornecedor = colunaOpcional('movimentos_holding', 'mh', ['fornecedor_nome', 'fornecedor'])
    const mhEmail = colunaOpcional('movimentos_holding', 'mh', ['email_enviado_em'])
    const rhEmail = colunaOpcional('rateio_hold', 'rh', ['email_enviado_em'])
    const mhAnexos = colunaOpcional('movimentos_holding', 'mh', ['anexos_json'])
    const consultaAbastecimentosPendentes = `SELECT a.id, a.numero_voo, a.data, a.numero_nf, a.nota_url, a.numero_comanda, a.local, a.trecho, a.litros, a.valor_total, a.status, ar.matricula_registro, f.nome_fornecedor AS fornecedor_nome, COALESCE(cl.razao_social, hs.nome, ca.codigo_cliente, a.cliente_id, a.socio_id, 'Cotista não informado') AS cotista_nome FROM abastecimentos a LEFT JOIN aeronave ar ON ar.id = a.aeronave_id LEFT JOIN fornecedores_combustivel f ON f.id = a.fornecedor_id LEFT JOIN cliente cl ON cl.id = a.cliente_id LEFT JOIN hold_socios hs ON hs.id = a.socio_id LEFT JOIN cotista_aeronave ca ON ca.aeronave_id = a.aeronave_id AND (ca.cliente_id = a.cliente_id OR ca.socio_id = a.socio_id) WHERE lower(trim(COALESCE(a.status, ''))) = 'gerado pré voo' AND (NULLIF(trim(COALESCE(a.numero_nf, '')), '') IS NULL OR NULLIF(trim(COALESCE(a.nota_url, '')), '') IS NULL) ORDER BY date(a.data) ASC, a.id ASC LIMIT 1000`
    if (c.req.query('somente') === 'abastecimentos_pendentes') {
      const abastecimentosPendentes = await listar(db, consultaAbastecimentosPendentes)
      return c.json({ abastecimentos_pendentes: abastecimentosPendentes })
    }
    const [recibos, reembolsos, relatorios, abastecimentosPendentes, enviosCliente, notasCliente, movimentosHolding, sociosHold, holdings] = await Promise.all([
      listar(db, `SELECT r.id, NULL AS numero_voo, r.data_emissao AS data, COALESCE(r.numero_documento_anexo, r.numero_recibo) AS numero_doc, r.descricao, r.valor, r.status, r.tipo_caixa, r.url_recibo, (SELECT json_group_array(json_object('nome', COALESCE(ra.nome_arquivo, 'Documento anexado'), 'url', '/api/financeiro/recibos/anexos/' || ra.id || '/arquivo')) FROM recibo_anexos ra WHERE ra.recibo_id = r.id) AS anexos_json, 'recibo' AS origem, l.categoria_nome AS categoria_nome, COALESCE(cl.razao_social, hs.nome, r.nome_pagador, 'Cotista não informado') AS cotista_nome, l.aeronave_id, a.matricula_registro AS aeronave_matricula FROM recibos r LEFT JOIN cliente cl ON cl.id = r.pagador_id AND r.pagador_tipo = 'cotista_aeronave' LEFT JOIN hold_socios hs ON hs.id = r.pagador_id AND r.pagador_tipo = 'cotista_aeronave' LEFT JOIN lancamentos l ON l.id = (SELECT l2.id FROM lancamentos l2 WHERE l2.origem_id = r.id AND l2.escopo_financeiro = 'FINANCEIRO' ORDER BY l2.criado_em DESC LIMIT 1) LEFT JOIN aeronave a ON a.id = l.aeronave_id WHERE EXISTS (SELECT 1 FROM lancamentos l WHERE l.origem_id = r.id AND l.escopo_financeiro = 'FINANCEIRO') ORDER BY date(r.data_emissao) DESC, r.id DESC LIMIT 1000`),
      listar(db, `SELECT r.id, NULL AS numero_voo, r.criado_em AS data, NULL AS numero_doc, l.comprovante_url, 'Reembolso' AS descricao, r.valor_centavos, r.status, 'CLIENTE' AS tipo_caixa, 'reembolso' AS origem, l.categoria_nome AS categoria_nome, COALESCE(cl.razao_social, hs.nome, r.cotista_id, 'Cotista não informado') AS cotista_nome, l.aeronave_id, a.matricula_registro AS aeronave_matricula FROM reembolsos r LEFT JOIN cotista_aeronave ca ON ca.id = r.cotista_id LEFT JOIN cliente cl ON cl.id = ca.cliente_id LEFT JOIN hold_socios hs ON hs.id = ca.socio_id LEFT JOIN lancamentos l ON l.id = r.lancamento_origem_id LEFT JOIN aeronave a ON a.id = l.aeronave_id WHERE EXISTS (SELECT 1 FROM lancamentos l WHERE l.id = r.lancamento_origem_id AND l.escopo_financeiro = 'FINANCEIRO') ORDER BY date(r.criado_em) DESC, r.id DESC LIMIT 1000`),
      listar(db, `SELECT r.id, r.numero_voo, r.data_inicio AS data, r.numero_relatorio AS numero_doc, CASE WHEN NULLIF(trim(COALESCE(r.pdf_path, '')), '') IS NOT NULL OR NULLIF(trim(COALESCE(r.pdf_url, '')), '') IS NOT NULL THEN COALESCE(NULLIF(trim(r.pdf_url), ''), '/api/financeiro/relatorios-despesa-viagem/' || r.id || '/pdf') END AS relatorio_pdf_url, 'Relatório de despesa de viagem' AS descricao, r.total_valor AS valor, r.status, 'CLIENTE' AS tipo_caixa, 'relatorio_despesa_viagem' AS origem, (SELECT lx.categoria_nome FROM lancamentos lx WHERE lx.origem_id = r.id AND lx.escopo_financeiro = 'FINANCEIRO' ORDER BY lx.criado_em DESC LIMIT 1) AS categoria_nome, CASE WHEN r.socio_id IS NOT NULL THEN COALESCE(NULLIF(hs.nome, ''), ca.codigo_cliente) ELSE COALESCE(NULLIF(cl.razao_social, ''), NULLIF(h.nome, ''), NULLIF(hs_holding.nome, ''), ca.codigo_cliente) END AS cotista_nome, r.aeronave_id, a.matricula_registro AS aeronave_matricula FROM relatorio_despesa_viagem r LEFT JOIN cliente cl ON cl.id = r.cliente_id LEFT JOIN holdings h ON h.id = r.cliente_id LEFT JOIN aeronave a ON a.id = r.aeronave_id LEFT JOIN cotista_aeronave ca ON ca.aeronave_id = r.aeronave_id AND ((r.socio_id IS NOT NULL AND ca.socio_id = r.socio_id) OR (r.cliente_id IS NOT NULL AND (ca.cliente_id = r.cliente_id OR ca.id = r.cliente_id))) LEFT JOIN hold_socios hs ON hs.id = COALESCE(r.socio_id, ca.socio_id) LEFT JOIN holdings hs_holding ON hs_holding.id = hs.holding_id WHERE EXISTS (SELECT 1 FROM lancamentos l WHERE l.origem_id = r.id AND l.escopo_financeiro = 'FINANCEIRO') ORDER BY date(r.data_inicio) DESC, r.id DESC LIMIT 1000`),
      listar(db, consultaAbastecimentosPendentes),
      listarTodos(db, `SELECT COALESCE(rd.id,e.id) AS id, e.numero_voo, COALESCE(e.data_despesa,e.criado_em) AS data,
      COALESCE(NULLIF(rd.numero_nf,''),NULLIF(rd.numero_recibo,''),NULLIF(rd.numero_doc,''),NULLIF(rd.documento_numero,''),(SELECT COALESCE(NULLIF(rdx.numero_nf,''),NULLIF(rdx.numero_recibo,''),NULLIF(rdx.numero_doc,''),NULLIF(rdx.documento_numero,'')) FROM rateio_despesas rdx WHERE rdx.lancamento_id=COALESCE(e.lancamento_id,e.id) AND rdx.status<>'CANCELADO' ORDER BY rdx.id LIMIT 1)) AS numero_doc,
      COALESCE(rd.url_nf,(SELECT rdx.url_nf FROM rateio_despesas rdx WHERE rdx.lancamento_id=COALESCE(e.lancamento_id,e.id) AND rdx.status<>'CANCELADO' AND NULLIF(trim(rdx.url_nf),'') IS NOT NULL ORDER BY rdx.id LIMIT 1)) AS url_nf,
      COALESCE(rd.url_recibo,(SELECT rdx.url_recibo FROM rateio_despesas rdx WHERE rdx.lancamento_id=COALESCE(e.lancamento_id,e.id) AND rdx.status<>'CANCELADO' AND NULLIF(trim(rdx.url_recibo),'') IS NOT NULL ORDER BY rdx.id LIMIT 1)) AS url_recibo,
      COALESCE(rd.url_boleto,(SELECT rdx.url_boleto FROM rateio_despesas rdx WHERE rdx.lancamento_id=COALESCE(e.lancamento_id,e.id) AND rdx.status<>'CANCELADO' AND NULLIF(trim(rdx.url_boleto),'') IS NOT NULL ORDER BY rdx.id LIMIT 1)) AS url_boleto,
      COALESCE(rd.url_demonstrativo,(SELECT rdx.url_demonstrativo FROM rateio_despesas rdx WHERE rdx.lancamento_id=COALESCE(e.lancamento_id,e.id) AND rdx.status<>'CANCELADO' AND NULLIF(trim(rdx.url_demonstrativo),'') IS NOT NULL ORDER BY rdx.id LIMIT 1)) AS url_demonstrativo,
      COALESCE(rd.url_doc,(SELECT rdx.url_doc FROM rateio_despesas rdx WHERE rdx.lancamento_id=COALESCE(e.lancamento_id,e.id) AND rdx.status<>'CANCELADO' AND NULLIF(trim(rdx.url_doc),'') IS NOT NULL ORDER BY rdx.id LIMIT 1)) AS url_doc,
      e.anexos_json,e.descricao,COALESCE(rd.valor_rateado_centavos/100.0,e.valor) AS valor,e.status,'CLIENTE' AS tipo_caixa,'envio_despesa' AS origem,
      COALESCE(rd.aeronave_id,e.aeronave_id) AS aeronave_id,ar.matricula_registro AS aeronave_matricula,
      COALESCE(ff.nome_completo,e.fornecedor) AS fornecedor_nome,COALESCE(rd.categoria_nome,${envioCategoria}) AS categoria_nome,
      COALESCE(cl2.razao_social,hs2.nome,ca2.codigo_cliente,cl.razao_social,ca.codigo_cliente,'Cotista não informado') AS cotista_nome,
      rd.cotista_id AS cotista_id,CASE WHEN e.email_enviado=1 THEN 'enviado' ELSE NULL END AS status_email
      FROM envio_despesas e
      LEFT JOIN rateio_despesas rd ON rd.lancamento_id=COALESCE(e.lancamento_id,e.id) AND UPPER(COALESCE(rd.status,''))<>'CANCELADO'
      LEFT JOIN aeronave ar ON ar.id=COALESCE(rd.aeronave_id,e.aeronave_id)
      LEFT JOIN cotista_aeronave ca ON ca.id=e.cotista_id
      LEFT JOIN cliente cl ON cl.id=ca.cliente_id
      LEFT JOIN cotista_aeronave ca2 ON ca2.id=rd.cotista_id
      LEFT JOIN cliente cl2 ON cl2.id=ca2.cliente_id
      LEFT JOIN hold_socios hs2 ON hs2.id=ca2.socio_id
      LEFT JOIN fornecedores_favoritos ff ON ff.id=e.fornecedor_id
      WHERE UPPER(COALESCE(e.tipo_caixa,e.tipo,''))='CLIENTE'
        AND COALESCE(e.escopo_financeiro,'FINANCEIRO')='FINANCEIRO'
        AND UPPER(COALESCE(e.status,'')) IN ('CONVERTIDO','CONCLUIDO')
        AND NOT EXISTS(SELECT 1 FROM lancamentos l WHERE (l.id=e.lancamento_id OR (l.origem_tipo='ENVIO_DESPESA' AND l.origem_id=e.id)) AND l.abastecimentos_id IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM financeiro_vinculos fv WHERE fv.destino_id=e.id AND fv.destino_tipo='ENVIO_DESPESA' AND fv.origem_tipo IN ('RECIBO','RELATORIO_DESPESA_VIAGEM','ABASTECIMENTO','REEMBOLSO'))
      ORDER BY date(COALESCE(e.data_despesa,e.criado_em)) DESC,e.id DESC,e.rowid DESC,rd.id`),
      listarTodos(db, `SELECT rd.id AS id,l.id AS lancamento_id,l.numero_voo,l.data_emissao AS data,
      COALESCE(rd.numero_nf,rd.numero_doc,rd.numero_recibo,rd.documento_numero,l.numero_nf,l.numero_doc,l.numero_recibo) AS numero_doc,
      COALESCE(rd.url_nf,l.url_nf) AS url_nf,COALESCE(rd.url_recibo,l.url_recibo) AS url_recibo,
      COALESCE(rd.url_boleto,l.url_boleto) AS url_boleto,COALESCE(rd.url_demonstrativo,l.url_demonstrativo) AS url_demonstrativo,
      COALESCE(rd.url_doc,l.url_doc,l.comprovante_url) AS url_doc,l.descricao,rd.valor_rateado_centavos/100.0 AS valor,
      rd.status,'CLIENTE' AS tipo_caixa,'nf_saida_cliente' AS origem,COALESCE(rd.aeronave_id,l.aeronave_id) AS aeronave_id,
      ar.matricula_registro AS aeronave_matricula,l.fornecedor_nome,rd.categoria_nome AS categoria_nome,
      COALESCE(cl.razao_social,hs.nome,ca.codigo_cliente,'Cotista não informado') AS cotista_nome,rd.cotista_id AS cotista_id,
      CASE WHEN l.email_enviado_em IS NOT NULL THEN 'enviado' ELSE NULL END AS status_email
      FROM lancamentos l JOIN rateio_despesas rd ON rd.lancamento_id=l.id AND UPPER(COALESCE(rd.status,''))<>'CANCELADO'
      LEFT JOIN cotista_aeronave ca ON ca.id=rd.cotista_id LEFT JOIN cliente cl ON cl.id=ca.cliente_id
      LEFT JOIN hold_socios hs ON hs.id=ca.socio_id LEFT JOIN aeronave ar ON ar.id=COALESCE(rd.aeronave_id,l.aeronave_id)
      WHERE l.tipo_caixa='CLIENTE' AND l.fluxo='SAIDA' AND l.origem_tipo='NF_SAIDA' AND COALESCE(l.escopo_financeiro,'FINANCEIRO')='FINANCEIRO' AND l.status NOT IN ('CANCELADO','ESTORNO')
      AND NOT EXISTS(SELECT 1 FROM envio_despesas e WHERE e.lancamento_id=l.id OR e.id=l.origem_id)
      ORDER BY date(l.data_emissao) DESC,l.id DESC,rd.id`),
      listar(db, `SELECT mh.id, COALESCE(${rhNumeroVoo}, ${mhNumeroVoo}) AS numero_voo,
        COALESCE(${rhData}, ${mhData}) AS data,
        COALESCE(${rhNumeroDoc}, ${mhNumeroDoc}) AS numero_doc,
        COALESCE(${rhUrlDoc}, ${mhUrlDoc}) AS url_doc,
        COALESCE(${rhDescricao}, ${mhDescricao}) AS descricao,
        COALESCE(${rhCategoria}, ${mhCategoria}) AS categoria_nome,
        COALESCE(${rhValor}, ${mhValor}) / 100.0 AS valor,
        COALESCE(rh.status, mh.status) AS status, 'HOLDING' AS tipo_caixa, 'movimento_holding' AS origem,
        COALESCE(rh.aeronave_id, mh.aeronave_id) AS aeronave_id, ar.matricula_registro AS aeronave_matricula,
        ${mhFornecedor} AS fornecedor_nome, hs.nome AS cotista_nome, hs.id AS socio_id,
        CASE WHEN COALESCE(${rhEmail}, ${mhEmail}) IS NOT NULL THEN 'enviado' ELSE NULL END AS status_email,
        ${mhAnexos} AS anexos_json
      FROM movimentos_holding mh
      LEFT JOIN rateio_hold rh ON rh.${holdingMovementColumnName} = mh.id AND UPPER(COALESCE(rh.status, '')) <> 'CANCELADO'
      LEFT JOIN hold_socios hs ON hs.id = COALESCE(rh.socio_id, mh.socio_id)
      LEFT JOIN aeronave ar ON ar.id = COALESCE(rh.aeronave_id, mh.aeronave_id)
      WHERE COALESCE(${colunaOpcional('movimentos_holding', 'mh', ['escopo_financeiro'])}, 'FINANCEIRO') = 'FINANCEIRO'
        AND UPPER(COALESCE(mh.status, '')) <> 'CANCELADO'
      ORDER BY date(COALESCE(${rhData}, ${mhData})) ASC, mh.id ASC, rh.id ASC`),
      listar(db, `SELECT nome FROM hold_socios WHERE NULLIF(trim(nome), '') IS NOT NULL`),
      listar(db, `SELECT nome FROM holdings WHERE NULLIF(trim(nome), '') IS NOT NULL`),
    ])
    const classificarCotista = criarClassificadorCategoriaCotista(
      sociosHold.map((socio) => String(socio.nome ?? '')),
      holdings.map((holding) => String(holding.nome ?? '')),
    )
    const rows: Record<string, unknown>[] = [
      ...recibos.map((row): Record<string, unknown> => ({ ...row, valor: Number(row.valor || 0) / 100 })),
      ...reembolsos.map((row): Record<string, unknown> => ({ ...row, valor: Number(row.valor_centavos || 0) / 100 })),
      ...relatorios.map((row): Record<string, unknown> => ({ ...row, valor: Number(row.valor || 0) })),
      ...enviosCliente.map((row): Record<string, unknown> => ({ ...row, valor: Number(row.valor || 0) })),
      ...notasCliente.map((row): Record<string, unknown> => ({ ...row, valor: Number(row.valor || 0) })),
      ...movimentosHolding.map((row): Record<string, unknown> => ({ ...row, valor: Number(row.valor || 0) })),
    ]
    const pastas = agruparMovimentacoesFinanceiras(normalizarDocumentosFinanceiros(rows), classificarCotista)
    return c.json({ pastas, abastecimentos_pendentes: abastecimentosPendentes })
  } catch (error) { return errorResponse(c, error) }
})


financeiroRoutes.post('/lancamentos/despesa', async (c) => {
  try {
    const body = await c.req.json()
    const result = await createExpense(
      c.env.SHARE_DB,
      body,
      c.get('userId') || null,
    )
    return c.json(result, result.idempotent ? 200 : 201)
  } catch (error) {
    return errorResponse(c, error)
  }
})

financeiroRoutes.post('/lancamentos/entrada-avulsa', async c => {
  try {
    const userId=c.get('userId')||null
    if(!userId || !await usuarioPodeAcessarCaixaShare(c.env.SHARE_DB,userId)) return c.json({error:'nao_autorizado'},403)
    const result=await criarEntradaAvulsaShare(c.env.SHARE_DB,await c.req.json(),userId)
    return c.json(result,result.idempotent?200:201)
  } catch(error){return errorResponse(c,error)}
})

financeiroRoutes.post('/lancamentos/receita', async (c) => {
  try {
    const body = await c.req.json()
    if (body.categoria_id && await c.env.SHARE_DB.prepare("SELECT id FROM categoria_movimentacao_share WHERE id=? AND upper(trim(grupo_categoria))='OUTRAS ENTRADAS'").bind(body.categoria_id).first()) return c.json({error:'utilize_entrada_avulsa'},400)
    const result = await issueRevenue(
      c.env.SHARE_DB,
      body,
      c.get('userId') || null,
    )
    return c.json(result, result.idempotent ? 200 : 201)
  } catch (error) {
    return errorResponse(c, error)
  }
})

financeiroRoutes.post('/reembolsos', async (c) => {
  try {
    const body = await c.req.json()
    const result = await createReimbursement(c.env.SHARE_DB, body, c.get('userId') || null)
    return c.json(result, result.idempotent ? 200 : 201)
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.get('/salarios/resumo', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const folhas = await db.prepare(`SELECT f.*, COUNT(i.id) AS quantidade_colaboradores FROM folhas_pagamento f LEFT JOIN itens_folha i ON i.folha_id = f.id GROUP BY f.id ORDER BY f.competencia_ano DESC, f.competencia_mes DESC LIMIT 24`).all<Record<string, unknown>>()
    const folha = folhas.results?.[0] ?? null
    const itens = folha ? await db.prepare(`SELECT i.*, COALESCE(u.nome_exibicao, u.nome_completo, u.login, i.user_id) AS colaborador FROM itens_folha i LEFT JOIN user_profiles u ON u.id = i.user_id WHERE i.folha_id = ? ORDER BY colaborador`).bind(folha.id).all<Record<string, unknown>>() : { results: [] as Record<string, unknown>[] }
    const soma = (field: string) => (itens.results ?? []).reduce((sum, row) => sum + Number(row[field] ?? 0), 0); const pagos = (itens.results ?? []).filter((row) => String(row.status).toUpperCase() === 'PAGO')
    const beneficios = await db.prepare('SELECT COALESCE(SUM(saldo_inicial), 0) AS total FROM cartoes_beneficios WHERE ano = ? AND mes = ?').bind(Number(folha?.competencia_ano ?? new Date().getFullYear()), Number(folha?.competencia_mes ?? new Date().getMonth() + 1)).first<{ total: number }>().catch(() => ({ total: 0 }))
    return c.json({ disponivel: true, folha, folhas: folhas.results ?? [], itens: itens.results ?? [], resumo: { folha_mes: Number(folha?.total_liquido_centavos ?? soma('total_liquido_centavos')) / 100, salarios_pagos: pagos.reduce((s, row) => s + Number(row.total_liquido_centavos ?? 0), 0) / 100, salarios_pendentes: ((itens.results ?? []).filter((row) => !pagos.includes(row))).reduce((s, row) => s + Number(row.total_liquido_centavos ?? 0), 0) / 100, beneficios: Number(beneficios?.total ?? 0), encargos: Number(folha?.total_encargos_centavos ?? soma('fgts_centavos') + soma('inss_centavos')) / 100, impostos: soma('irrf_centavos') / 100, total_folha: Number(folha?.total_liquido_centavos ?? soma('total_liquido_centavos')) / 100 } })
  } catch (error) { return errorResponse(c, error) }
})

async function entidadeLancamentoFinanceiro(db: D1Database, id: string) {
  if (id.startsWith('grupo-legado:')) return { id, origem: 'rateio_despesas_pai' }
  const rateio = await db.prepare("SELECT id, 'rateio_despesas' AS origem FROM rateio_despesas WHERE id = ?").bind(id).first<Record<string, unknown>>()
  if (rateio) return rateio
  const rateioPai = await db.prepare("SELECT lancamento_id AS id, 'rateio_despesas_pai' AS origem FROM rateio_despesas WHERE lancamento_id = ? LIMIT 1").bind(id).first<Record<string, unknown>>()
  if (rateioPai) return rateioPai
  let envio: Record<string, unknown> | null = null
  try {
    envio = await db.prepare('SELECT id FROM envio_despesas WHERE id = ?').bind(id).first<Record<string, unknown>>()
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('no such table: envio_despesas')) throw error
  }
  if (envio) return { id, origem: 'rateio_despesas_pai' }
  const rateioHold = await db.prepare("SELECT id, 'rateio_hold' AS origem FROM rateio_hold WHERE id = ?").bind(id).first<Record<string, unknown>>()
  if (rateioHold) return rateioHold
  const lancamento = await db.prepare("SELECT id, 'lancamentos' AS origem FROM lancamentos WHERE id = ?").bind(id).first<Record<string, unknown>>()
  if (lancamento) return lancamento
  const movimento = await db.prepare("SELECT id, 'movimentos_holding' AS origem FROM movimentos_holding WHERE id = ?").bind(id).first<Record<string, unknown>>()
  return movimento
}

async function atualizacoesDescricaoVinculada(
  db: D1Database,
  origem: string,
  id: string,
  descricao: string,
  lancamentoPaiId: string,
): Promise<D1PreparedStatement[]> {
  const atualizacoes: D1PreparedStatement[] = []
  let lancamento: Record<string, unknown> | null = null

  if (origem === 'rateio_despesas') {
    lancamento = await db.prepare('SELECT id, tipo_caixa, origem_tipo, origem_id FROM lancamentos WHERE id = ?')
      .bind(lancamentoPaiId).first<Record<string, unknown>>()
    const envio = await db.prepare('SELECT id FROM envio_despesas WHERE id = ?')
      .bind(lancamentoPaiId).first<{ id: string }>()
    if (lancamento) {
      atualizacoes.push(db.prepare('UPDATE lancamentos SET descricao = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?')
        .bind(descricao, lancamentoPaiId))
    }
    if (envio) {
      atualizacoes.push(db.prepare('UPDATE envio_despesas SET descricao = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?')
        .bind(descricao, lancamentoPaiId))
    }
  } else if (origem === 'lancamentos') {
    lancamento = await db.prepare('SELECT id, tipo_caixa, origem_tipo, origem_id FROM lancamentos WHERE id = ?')
      .bind(id).first<Record<string, unknown>>()
    atualizacoes.push(
      db.prepare('UPDATE contas_apagar SET descricao = ?, atualizado_em = CURRENT_TIMESTAMP WHERE lancamentos_id = ?').bind(descricao, id),
    )
  }

  const tipoCaixa = String(lancamento?.tipo_caixa ?? '').toUpperCase()
  const tipoOrigem = String(lancamento?.origem_tipo ?? '').toUpperCase()
  const lancamentoShareId = tipoCaixa === 'CLIENTE' && ['NF_SAIDA', 'RECIBO_SAIDA'].includes(tipoOrigem)
    ? String(lancamento?.origem_id ?? '').trim()
    : ''

  if (lancamentoShareId) {
    atualizacoes.push(db.prepare('UPDATE lancamentos SET descricao = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?')
      .bind(descricao, lancamentoShareId))
  }

  const idsRecebiveis = [...new Set([origem === 'rateio_despesas' ? lancamentoPaiId : id, lancamentoShareId].filter(Boolean))]
  if (idsRecebiveis.length) {
    atualizacoes.push(db.prepare(`UPDATE contas_areceber SET descricao = ?, atualizado_em = CURRENT_TIMESTAMP WHERE lancamentos_id IN (${idsRecebiveis.map(() => '?').join(', ')})`)
      .bind(descricao, ...idsRecebiveis))
  }

  return atualizacoes
}


/** Edição do grupo econômico: metadados comuns e rateios são uma única transação.
 * Valores de baixas confirmadas só mudam mediante conciliação/reversão explícita.
 */
async function editarGrupoRateado(db: D1Database, id: string, origem: string, ehRateioPai: boolean, body: Record<string, unknown>, userId: string | null) {
  const holding = origem === 'rateio_hold'
  const tabela = holding ? 'rateio_hold' : 'rateio_despesas'
  const coluna = holding ? 'movimento_id' : 'lancamento_id'
  const tabelaPai = holding ? 'movimentos_holding' : 'lancamentos'
  // Despesa legada agrupada (sem lançamento-pai): os rateios são resolvidos
  // pelo grupo_envio_legado; cada linha é atualizada pelo próprio id.
  const grupoLegado = !holding && id.startsWith('grupo-legado:') ? id.slice('grupo-legado:'.length) : null
  const individual = ehRateioPai ? null : await db.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).bind(id).first<Record<string, unknown>>()
  const paiId = ehRateioPai ? id : String(individual?.[coluna] ?? '')
  const rows = grupoLegado
    ? await listar(db, `SELECT * FROM ${tabela} WHERE grupo_envio_legado = ? AND UPPER(COALESCE(status,'')) <> 'CANCELADO' ORDER BY id`, grupoLegado)
    : paiId
    ? await listar(db, `SELECT * FROM ${tabela} WHERE ${coluna} = ? AND UPPER(COALESCE(status,'')) <> 'CANCELADO' ORDER BY id`, paiId)
    : individual && individual.status !== 'CANCELADO' ? [individual] : []
  if (!rows.length) {
    // A descrição pode ser corrigida pela chave de origem mesmo quando não há
    // linhas de rateio carregáveis (por exemplo, despesas ainda em envio).
    if (holding || Object.keys(body).length !== 1 || body.descricao == null) throw new Error('rateio_nao_encontrado')
    const pai = paiId ? await db.prepare(`SELECT status FROM ${tabelaPai} WHERE id = ?`).bind(paiId).first<Record<string, unknown>>() : null
    const status = String(pai?.status ?? '').toUpperCase()
    const pago = ['PAGO', 'PAGO_DIRETAMENTE', 'REEMBOLSADO', 'RECEBIDO', 'LIQUIDADO'].includes(status)
    if (pago && (!userId || !await usuarioPodeEditarLancamentoPago(db, userId))) throw new Error('lancamento_baixado_edicao_restrita_gestor')
    if (status && !pago && !['EM_ABERTO', 'EM_ATRASO', 'ABERTO', 'EM ABERTO'].includes(status)) throw new Error('status_rateio_nao_editavel')
    const descricao = String(body.descricao).trim()
    const statements: D1PreparedStatement[] = [
      db.prepare("UPDATE rateio_despesas SET descricao_despesa = ?, atualizado_em = CURRENT_TIMESTAMP WHERE lancamento_id = ? AND UPPER(COALESCE(status,'')) <> 'CANCELADO'").bind(descricao, paiId),
      ...await atualizacoesDescricaoVinculada(db, origem, id, descricao, paiId),
    ]
    await db.batch(statements)
    return { ok: true, lancamento_id: paiId || id, rateios: await listar(db, `SELECT * FROM ${tabela} WHERE ${paiId ? coluna : 'id'} = ? ORDER BY id`, paiId || id) }
  }
  const pai = paiId ? await db.prepare(`SELECT * FROM ${tabelaPai} WHERE id = ?`).bind(paiId).first<Record<string, unknown>>() : null
  const pago = rows.some(r => Number(r.valor_pago_real_centavos || 0) > 0 || ['PAGO','PAGO_DIRETAMENTE','REEMBOLSADO','RECEBIDO','LIQUIDADO'].includes(String(r.status).toUpperCase()))
  const podeCorrigirPagador = Boolean(userId && await usuarioPodeEditarLancamentoPago(db, userId))
  // A baixa parcial também é o momento de conciliar valor e rateio. Permite
  // corrigir percentuais/valores enquanto houver saldo, preservando o histórico
  // dos pagamentos; despesas totalmente quitadas seguem restritas ao gestor.
  const parcialmentePago = pago && rows.some(r => Number(r.valor_pago_real_centavos || 0) < Number(r.valor_rateado_centavos || 0)
    && !['PAGO','PAGO_DIRETAMENTE','REEMBOLSADO','RECEBIDO','LIQUIDADO','CANCELADO','ESTORNO'].includes(String(r.status).toUpperCase()))
  if (pago && !parcialmentePago && !podeCorrigirPagador) throw new Error('lancamento_baixado_edicao_restrita_gestor')
  if (rows.some(r => !['EM_ABERTO','EM_ATRASO','ABERTO','EM ABERTO','PAGO','PAGO_DIRETAMENTE','REEMBOLSADO','RECEBIDO','LIQUIDADO'].includes(String(r.status).toUpperCase()))) throw new Error('status_rateio_nao_editavel')
  const totalAtual = Number(pai?.valor_centavos ?? rows[0].valor_total_centavos)
  const total = Number(body.valor_centavos ?? body.valorCentavos ?? totalAtual)
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error('valor_centavos_invalido')
  const somado = rows.reduce((sum,r)=>sum+Number(r.valor_pago_real_centavos || 0),0)
  if (Object.prototype.hasOwnProperty.call(body,'pago_por') && !podeCorrigirPagador && !rows.every(r=>String(r.pago_por ?? '') === String(body.pago_por ?? ''))) throw new Error('altere_pagador_pela_conciliacao')
  if (body.valor_pago_centavos != null && Number(body.valor_pago_centavos) !== somado) throw new Error('altere_pagamento_pela_conciliacao')
  const statusPedido = String(body.status ?? '').toUpperCase()
  const statusEquivalente = pago && rows.every(r => Number(r.valor_pago_real_centavos || 0) >= Number(r.valor_rateado_centavos)) ? 'PAGO' : rows.some(r=>r.status==='EM_ATRASO') ? 'EM_ATRASO' : 'EM_ABERTO'
  if (statusPedido && statusPedido !== statusEquivalente && !rows.every(r=>String(r.status).toUpperCase()===statusPedido)) throw new Error('altere_status_pela_baixa_ou_cancelamento')
  const valorRateioInformado = (linha?: Record<string, unknown>) => Number(
    linha?.valor_centavos ?? linha?.valorCentavos ?? linha?.valor_rateado_centavos ?? linha?.valorRateadoCentavos,
  )
  const linhasInformadas = Array.isArray(body.rateios) ? body.rateios as Record<string, unknown>[] : null
  const linhas = linhasInformadas
    ? linhasInformadas.filter((linha) => {
        const valor = Number(linha.valor_centavos ?? linha.valorCentavos ?? linha.valor_rateado_centavos ?? linha.valorRateadoCentavos ?? 0)
        const percentual = Number(linha.percentual ?? linha.percentual_uso ?? linha.percentualUso ?? 0)
        if (valor > 0 || percentual > 0) return true
        return holding
          ? rows.some((row) => String(row.socio_id ?? '') === String(linha.socio_id ?? ''))
          : rows.some((row) => String(row.id ?? '') === String(linha.id ?? '')
            || String(row.cotista_id ?? '') === String(linha.cotista_id ?? ''))
      })
    : null
  const selecionadas = linhas ? rows.map(r=>linhas.find(l => holding ? String(l.socio_id ?? '') === String(r.socio_id) : String(l.cotista_id ?? '') === String(r.cotista_id))) : []
  if (linhas && (linhas.length !== rows.length || selecionadas.some(l=>!l))) throw new Error('participantes_rateio_incompativeis')
  const pesos = rows.map((r,i)=>Number(selecionadas[i]?.percentual ?? selecionadas[i]?.percentual_uso ?? selecionadas[i]?.percentualUso ?? r.percentual_uso ?? r.percentual_sociedade))
  const mudouPercentual = Boolean(linhas && rows.some((r,i)=>Math.abs(pesos[i]-Number(r.percentual_uso ?? r.percentual_sociedade))>0.000001))
  const mudouValores = Boolean(linhas && rows.some((r,i)=>valorRateioInformado(selecionadas[i]) !== Number(r.valor_rateado_centavos)))
  if (linhas && !podeCorrigirPagador && rows.some((r,i)=>Object.prototype.hasOwnProperty.call(selecionadas[i] ?? {},'pago_por') && String(selecionadas[i]?.pago_por ?? '')!==String(r.pago_por ?? ''))) throw new Error('altere_pagador_pela_conciliacao')
  const mudouRateio = total !== totalAtual || mudouPercentual || mudouValores
  // Lançamentos de envio podem ainda não ter linha-pai em lancamentos; permitem
  // conciliação do rateio existente. Quando o pai existe, preserva restrições de origem.
  if (mudouRateio && pai && !holding && (String(pai.tipo_caixa) !== 'CLIENTE' || Number(pai.reembolsavel)===1 || ['NF_SAIDA','RECIBO_SAIDA','REEMBOLSO','RELATORIO_DESPESA_VIAGEM'].includes(String(pai.origem_tipo)))) throw new Error('rateio_vinculado_ou_pago_exige_conciliacao')
  if (mudouRateio && pago && !parcialmentePago && !podeCorrigirPagador) throw new Error('rateio_vinculado_ou_pago_exige_conciliacao')
  let valores = rows.map(r=>Number(r.valor_rateado_centavos))
  if (mudouRateio) {
    if (pesos.some(p=>!Number.isFinite(p)||p<0) || Math.abs(pesos.reduce((a,z)=>a+z,0)-100)>0.01) throw new Error('rateio_deve_somar_100_por_cento')
    valores = allocateCentsByPercentages(total,pesos)
    if ((linhas && mudouValores && selecionadas.some((l,i)=>valorRateioInformado(l)!==valores[i]))) throw new Error('valores_rateio_incompativeis_com_percentuais')
  }
  const statements: D1PreparedStatement[] = []
  const atualizar = (t:string, campos:Record<string,unknown>, where:string, ids:unknown[]) => {
    const entries=Object.entries(campos)
    if(entries.length) statements.push(db.prepare(`UPDATE ${t} SET ${entries.map(([k])=>k+' = ?').join(', ')}, atualizado_em = CURRENT_TIMESTAMP WHERE ${where}`).bind(...entries.map(([,v])=>v),...ids))
  }
  const comum: Record<string,unknown> = {}
  for (const campo of ['data_emissao','data_vencimento','observacoes','periodicidade','numero_doc','numero_nf','numero_recibo','numero_demonstrativo','url_doc','url_nf','url_recibo','url_boleto','url_demonstrativo']) if (Object.prototype.hasOwnProperty.call(body,campo)) comum[campo]=body[campo] || null
  if (body.descricao != null) comum.descricao_despesa=String(body.descricao).trim()
  if (Object.prototype.hasOwnProperty.call(body,'categoria') || Object.prototype.hasOwnProperty.call(body,'categoria_nome')) comum.categoria_nome=body.categoria_nome ?? body.categoria ?? null
  if (Object.prototype.hasOwnProperty.call(body,'categoria_id')) comum.categoria_id=body.categoria_id || null
  if (Object.prototype.hasOwnProperty.call(body,'fornecedor_id')) comum.fornecedor_id=body.fornecedor_id || null
  if (Object.prototype.hasOwnProperty.call(body,'tipo_rateio')) {
    const tipo=String(body.tipo_rateio ?? '').trim().toUpperCase().replace(/\s+/g,'_')
    if (!['FIXO','VARIAVEL_POR_VOO','VARIAVEL_POR_HORA','VARIAVEL_POR_USO','VOO_EMPRESTIMO'].includes(tipo)) throw new Error('tipo_rateio_invalido')
    comum.tipo_rateio=tipo
  }
  if (Object.prototype.hasOwnProperty.call(body,'documento_numero') || Object.prototype.hasOwnProperty.call(body,'documento')) comum.documento_numero=body.documento_numero ?? body.documento ?? null
  if (!holding && podeCorrigirPagador && Object.prototype.hasOwnProperty.call(body,'pago_por')) comum.pago_por=body.pago_por ?? null
  const camposDocumento=['numero_doc','numero_nf','numero_recibo','numero_demonstrativo','documento_numero']
  if (rows.length>1 && camposDocumento.some(c=>Object.prototype.hasOwnProperty.call(comum,c)) && camposDocumento.some(c=>new Set(rows.map(r=>String(r[c] ?? '')).filter(Boolean)).size>1)) throw new Error('documentos_individuais_distintos_edite_na_origem')
  if (holding && Object.prototype.hasOwnProperty.call(body,'fornecedor')) comum.fornecedor=body.fornecedor || null
  for (const [i,r] of rows.entries()) {
    const pagadorLinha = podeCorrigirPagador && linhas && Object.prototype.hasOwnProperty.call(selecionadas[i] ?? {},'pago_por')
      ? selecionadas[i]?.pago_por ?? null
      : undefined
    atualizar(tabela,{...comum,...(mudouRateio ? {valor_total_centavos:total,valor_rateado_centavos:valores[i],percentual_uso:pesos[i]} : {}),...(pagadorLinha !== undefined ? {pago_por:pagadorLinha} : {})},'id = ?',[r.id])
  }
  if (pai) {
    const camposPai={...comum}
    if ('descricao_despesa' in camposPai) {camposPai.descricao=camposPai.descricao_despesa;delete camposPai.descricao_despesa}
    if ('documento_numero' in camposPai) {if (!camposPai.numero_doc && camposPai.documento_numero) camposPai.numero_doc=camposPai.documento_numero;delete camposPai.documento_numero}
    delete camposPai.fornecedor
    if ('categoria_id' in camposPai && !holding) {camposPai.categoria_cliente_id=camposPai.categoria_id;delete camposPai.categoria_id}
    if ('fornecedor_id' in camposPai && !holding) {camposPai.fornecedores_favoritos_id=camposPai.fornecedor_id;delete camposPai.fornecedor_id}
    if (Object.prototype.hasOwnProperty.call(body,'fornecedor')) camposPai.fornecedor_nome=body.fornecedor || null
    if (!holding && podeCorrigirPagador && linhas && selecionadas.every(l=>l && Object.prototype.hasOwnProperty.call(l,'pago_por')) && selecionadas.every(l=>String(l?.pago_por ?? '')===String(selecionadas[0]?.pago_por ?? ''))) camposPai.pago_por=selecionadas[0]?.pago_por ?? null
    if (mudouRateio) camposPai.valor_centavos=total
    atualizar(tabelaPai,camposPai,'id = ?',[paiId])
    const espelho:Record<string,unknown>={}
    if ('descricao' in camposPai) espelho.descricao=camposPai.descricao
    if ('data_vencimento' in camposPai) espelho.data_vencimento=camposPai.data_vencimento
    if (mudouRateio) espelho.valor_centavos=total
    if (mudouRateio) {
      const vinculos = await listar(db,`SELECT id FROM contas_areceber WHERE ${holding?'movimentos_id':'lancamentos_id'} = ? AND status <> 'CANCELADO' UNION ALL SELECT id FROM contas_apagar WHERE ${holding?'movimentos_id':'lancamentos_id'} = ? AND status <> 'CANCELADO'`,paiId,paiId)
      if (vinculos.length>1) throw new Error('multiplas_obrigacoes_exigem_conciliacao')
    }
    for (const t of ['contas_apagar','contas_areceber']) atualizar(t,espelho,`${holding?'movimentos_id':'lancamentos_id'} = ? AND status <> 'CANCELADO'`,[paiId])
  }
  if (!holding && body.descricao != null) statements.push(...await atualizacoesDescricaoVinculada(db,origem,id,String(body.descricao).trim(),paiId))
  if (!statements.length) {
    const camposDeConferencia = new Set(['valor_centavos','valorCentavos','valor_total','valor','valor_pago_centavos','pago_por','status','rateios'])
    if (Object.keys(body).some(k=>!camposDeConferencia.has(k))) throw new Error('campo_edicao_nao_suportado')
    return {ok:true,sem_alteracoes:true,lancamento_id:paiId || id,rateios:rows}
  }
  await db.batch(statements)
  return {ok:true,lancamento_id:paiId || id,rateios:await listar(db,`SELECT * FROM ${tabela} WHERE ${grupoLegado ? 'grupo_envio_legado' : paiId?coluna:'id'} = ? ORDER BY id`,grupoLegado || paiId||id)}
}

// Explicit correction of a confirmed duplicate, never an implicit side effect of editing.
financeiroRoutes.get('/lancamentos/:id/conciliar-baixa-direta', async c => {
  const user = c.get('userId')
  if (!user || !await usuarioPodeEditarLancamentoPago(c.env.SHARE_DB,user)) return c.json({error:'lancamento_baixado_edicao_restrita_gestor'},403)
  try { return c.json(await consultarConciliacaoDireta(c.env.SHARE_DB,c.req.param('id'))) }
  catch (e) {
    if (e instanceof Error && e.message === 'conciliacao_direta_nao_aplicavel') return c.json({error:e.message},409)
    return errorResponse(c,e)
  }
})
financeiroRoutes.post('/lancamentos/:id/conciliar-baixa-direta', async c => {
  const user = c.get('userId')
  if (!user || !await usuarioPodeEditarLancamentoPago(c.env.SHARE_DB,user)) return c.json({error:'lancamento_baixado_edicao_restrita_gestor'},403)
  try { return c.json(await confirmarConciliacaoDireta(c.env.SHARE_DB,c.req.param('id'),await c.req.json<Record<string,unknown>>(),user)) }
  catch (e) {
    if (e instanceof Error && ['conciliacao_direta_nao_aplicavel','conciliacao_dados_alterados','confirme_comprovante_e_informe_motivo'].includes(e.message)) return c.json({error:e.message},409)
    return errorResponse(c,e)
  }
})

financeiroRoutes.patch('/lancamentos/:id', async (c) => {
  try {
    const db = c.env.SHARE_DB
    if (c.req.param('id').startsWith('emprestimo:')) return c.json({error:'custo_emprestimo_edite_ou_cancele_recibo_origem'},409)
    const id = c.req.param('id')
    const body = await c.req.json<Record<string, unknown>>()
    const entidade = await entidadeLancamentoFinanceiro(db, id)
    if (!entidade) return c.json({ error: 'lancamento_nao_encontrado' }, 404)
    const ehRateioPai = String(entidade.origem) === 'rateio_despesas_pai'
    const origem = ehRateioPai ? 'rateio_despesas' : String(entidade.origem)
    if (origem === 'rateio_despesas' || origem === 'rateio_hold') {
      try { return c.json(await editarGrupoRateado(db, id, origem, ehRateioPai, body, c.get('userId') || null)) }
      catch (error) {
        const mensagem = error instanceof Error ? error.message : 'edicao_rateio_invalida'
        return c.json({error:mensagem}, mensagem === 'lancamento_baixado_edicao_restrita_gestor' ? 403 : 409)
      }
    }
    // Edição comum do fechamento somente enquanto o registro estiver aberto.
    // Correções de lançamentos pagos permanecem restritas aos papéis master/admin.
    if (['lancamentos', 'rateio_despesas', 'rateio_hold'].includes(origem)) {
      const registro = origem === 'rateio_despesas' && ehRateioPai
        ? await db.prepare('SELECT status FROM rateio_despesas WHERE lancamento_id = ? LIMIT 1').bind(id).first<{ status?: string | null }>()
        : await db.prepare(`SELECT status FROM ${origem} WHERE id = ? LIMIT 1`).bind(id).first<{ status?: string | null }>()
      const status = String(registro?.status ?? '').trim().toUpperCase()
      const baixado = ['PAGO', 'RECEBIDO', 'PAGA', 'RECEBIDA'].includes(status)
      const aberto = ['EM_ABERTO', 'EM_ATRASO', 'ABERTO', 'EM ABERTO'].includes(status)
      const userId = c.get('userId') || ''
      const conciliacaoDuranteBaixa = Array.isArray(body.rateios)
      if (baixado && (!userId || !await usuarioPodeEditarLancamentoPago(db, userId)) && !conciliacaoDuranteBaixa) {
        return c.json({ error: 'lancamento_baixado_edicao_restrita_gestor', code: 'lancamento_baixado_edicao_restrita_gestor' }, 403)
      }
      if (!aberto && !baixado) {
        return c.json({ error: 'lancamento_nao_esta_em_aberto', code: 'lancamento_nao_esta_em_aberto' }, 409)
      }
    }
    if (origem === 'movimentos_holding') {
      const atual = await db.prepare('SELECT status FROM movimentos_holding WHERE id=?').bind(id).first<{status:string}>()
      if (['PAGO','RECEBIDO','REEMBOLSADO'].includes(String(atual?.status).toUpperCase()) && !await usuarioPodeEditarLancamentoPago(db,c.get('userId') || '')) return c.json({error:'lancamento_baixado_edicao_restrita_gestor'},403)
      try { return c.json(await editarMovimentoHolding(db, id, body)) }
      catch (error) { return c.json({ error: error instanceof Error ? error.message : 'Não foi possível editar o movimento da holding.' }, 400) }
    }
    let correcaoFluxo: D1PreparedStatement[] = []
    if (origem === 'lancamentos') {
      try { correcaoFluxo = await prepararCorrecaoFluxoShare(db, id, body) }
      catch (error) { return c.json({ error: error instanceof Error ? error.message : 'Não foi possível corrigir o fluxo.' }, 400) }
    }
    const rateioIndividual = origem === 'rateio_despesas' && !ehRateioPai
      ? await db.prepare('SELECT lancamento_id FROM rateio_despesas WHERE id = ?').bind(id).first<{ lancamento_id: string | null }>()
      : null
    const lancamentoPaiId = ehRateioPai ? id : String(rateioIndividual?.lancamento_id ?? id)
    const atualizarGrupoRateio = origem === 'rateio_despesas' && (ehRateioPai || Boolean(rateioIndividual?.lancamento_id))
    const tabelas: Record<string, { descricao: string; data: string; valor: string }> = {
      rateio_despesas: { descricao: 'descricao_despesa', data: 'data_emissao', valor: 'valor_rateado_centavos' },
      rateio_hold: { descricao: 'descricao_despesa', data: 'data_emissao', valor: 'valor_rateado_centavos' },
      lancamentos: { descricao: 'descricao', data: 'data_emissao', valor: 'valor_centavos' },
      movimentos_holding: { descricao: 'descricao', data: 'data_emissao', valor: 'valor_centavos' },
    }
    const meta = tabelas[origem]
    const campos: Array<[string, unknown]> = []
    if (body.descricao != null) campos.push([meta.descricao, String(body.descricao).trim()])
    if (body.data != null || body.data_emissao != null) campos.push([meta.data, body.data ?? body.data_emissao])
    if (body.data_vencimento !== undefined) campos.push(['data_vencimento', body.data_vencimento || null])
    if (body.periodicidade !== undefined && origem !== 'lancamentos') campos.push(['periodicidade', body.periodicidade || null])
    if (body.observacoes !== undefined) campos.push(['observacoes', body.observacoes || null])
    if (origem === 'lancamentos') {
      const atual = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(id).first<Record<string,unknown>>()
      if (body.status != null && String(body.status).toUpperCase() !== String(atual?.status).toUpperCase() && !correcaoFluxo.length) return c.json({error:'altere_status_pela_baixa_ou_cancelamento'},409)
      if (body.valor_pago_centavos != null || body.rateios != null) return c.json({error:'altere_pagamento_ou_rateio_pela_operacao_especifica'},409)
      if (Object.prototype.hasOwnProperty.call(body,'categoria')) campos.push(['categoria_nome',body.categoria || null])
      if (Object.prototype.hasOwnProperty.call(body,'fornecedor')) campos.push(['fornecedor_nome',body.fornecedor || null])
      if (Object.prototype.hasOwnProperty.call(body,'tipo_rateio')) campos.push(['tipo_rateio',body.tipo_rateio || null])
      if (body.documento_numero || body.documento) campos.push(['numero_doc',body.documento_numero ?? body.documento])
      const camposLegados = ['fluxo', 'data_pagamento', 'status', 'categoria_nome', 'grupo_categoria', 'fornecedor_nome', 'periodicidade', 'numero_doc', 'numero_nf', 'numero_recibo', 'numero_boleto', 'numero_demonstrativo', 'url_doc', 'url_nf', 'url_recibo', 'url_boleto', 'url_demonstrativo', 'comprovante_url', 'forma_pagamento', 'conta_bancaria_id', 'pago_por', 'aeronave_id', 'cotista_aeronave_id']
      for (const campo of camposLegados) if (Object.prototype.hasOwnProperty.call(body, campo)) campos.push([campo, body[campo] ?? null])
      if (body.data_pagamento != null && body.data_pagamento !== '') {
        const dataPagamento = String(body.data_pagamento)
        const dataConvertida = /^\d{4}-\d{2}-\d{2}$/.test(dataPagamento) ? new Date(`${dataPagamento}T00:00:00Z`) : null
        const dataValida = Boolean(dataConvertida && Number.isFinite(dataConvertida.getTime()) && dataConvertida.toISOString().slice(0, 10) === dataPagamento)
        if (!dataValida) return c.json({ error: 'data_pagamento_invalida' }, 400)
      }
      if (Object.prototype.hasOwnProperty.call(body, 'categoria_id') || Object.prototype.hasOwnProperty.call(body, 'categoria_share_id')) {
        campos.push([String(atual?.tipo_caixa).toUpperCase() === 'CLIENTE' && !Object.prototype.hasOwnProperty.call(body,'categoria_share_id') ? 'categoria_cliente_id' : 'categoria_share_id', body.categoria_share_id ?? body.categoria_id ?? null])
      }
      if (Object.prototype.hasOwnProperty.call(body, 'categoria_cliente_id')) campos.push(['categoria_cliente_id', body.categoria_cliente_id || null])
      if (Object.prototype.hasOwnProperty.call(body, 'fornecedor_id') || Object.prototype.hasOwnProperty.call(body, 'fornecedores_favoritos_id')) {
        campos.push(['fornecedores_favoritos_id', body.fornecedores_favoritos_id ?? body.fornecedor_id ?? null])
      }
      if (body.status != null && !STATUS_LANCAMENTO.includes(String(body.status).toUpperCase() as (typeof STATUS_LANCAMENTO)[number])) return c.json({ error: 'status_lancamento_invalido' }, 400)
    }
    if (origem === 'movimentos_holding') {
      for (const campo of ['numero_doc', 'url_doc', 'numero_nf', 'url_nf', 'numero_recibo', 'url_recibo', 'numero_boleto', 'url_boleto', 'numero_demonstrativo', 'url_demonstrativo', 'comprovante_url']) {
        if (Object.prototype.hasOwnProperty.call(body, campo)) campos.push([campo, body[campo] ?? null])
      }
    }
    if (body.valor_centavos != null || body.valorCentavos != null) {
      const valor = Number(body.valor_centavos ?? body.valorCentavos)
      if (!Number.isInteger(valor) || valor <= 0) return c.json({ error: 'valor_centavos_invalido' }, 400)
      campos.push([meta.valor, valor])
    }
    if (!campos.length) return c.json({ error: 'nenhum_campo_para_atualizar' }, 400)
    const colunaId = atualizarGrupoRateio ? 'lancamento_id' : 'id'
    const idAtualizacao = atualizarGrupoRateio ? lancamentoPaiId : id
    const atualizacaoPrincipal = db.prepare(`UPDATE ${origem} SET ${campos.map(([campo]) => `${campo} = ?`).join(', ')}, atualizado_em = CURRENT_TIMESTAMP WHERE ${colunaId} = ?`).bind(...campos.map(([, valor]) => valor), idAtualizacao)
    const atualizacoesBaixa: D1PreparedStatement[] = [...correcaoFluxo]
    if (origem === 'lancamentos') {
      const baixaEditada = ['data_pagamento', 'conta_bancaria_id', 'comprovante_url'].some((campo) => Object.prototype.hasOwnProperty.call(body, campo))
      const vencimentoEditado = Object.prototype.hasOwnProperty.call(body, 'data_vencimento')
      if (baixaEditada || vencimentoEditado) {
        const data = Object.prototype.hasOwnProperty.call(body, 'data_pagamento') ? body.data_pagamento ?? null : undefined
        const conta = Object.prototype.hasOwnProperty.call(body, 'conta_bancaria_id') ? body.conta_bancaria_id ?? null : undefined
        const comprovante = Object.prototype.hasOwnProperty.call(body, 'comprovante_url') ? body.comprovante_url ?? null : undefined
        const vencimento = vencimentoEditado ? body.data_vencimento ?? null : undefined
        const camposPagar: Array<[string, unknown]> = []
        const camposReceber: Array<[string, unknown]> = []
        if (vencimento !== undefined) { camposPagar.push(['data_vencimento', vencimento]); camposReceber.push(['data_vencimento', vencimento]) }
        if (data !== undefined) { camposPagar.push(['data_pagamento', data]); camposReceber.push(['data_recebimento', data], ['data_pagamento', data]) }
        if (conta !== undefined) { camposPagar.push(['banco_pagamento', conta]); camposReceber.push(['banco_recebimento', conta]) }
        if (comprovante !== undefined) { camposPagar.push(['comprovante_pagamento_url', comprovante]); camposReceber.push(['comprovante_recebimento_url', comprovante]) }
        atualizacoesBaixa.push(
          db.prepare(`UPDATE contas_apagar SET ${camposPagar.map(([campo]) => `${campo} = ?`).join(', ')}, atualizado_em = CURRENT_TIMESTAMP WHERE lancamentos_id = ?`).bind(...camposPagar.map(([, valor]) => valor), id),
          db.prepare(`UPDATE contas_areceber SET ${camposReceber.map(([campo]) => `${campo} = ?`).join(', ')}, atualizado_em = CURRENT_TIMESTAMP WHERE lancamentos_id = ?`).bind(...camposReceber.map(([, valor]) => valor), id),
        )
      }
    }
    const valorAtualizado = campos.find(([campo]) => campo === 'valor_centavos')?.[1]
    if (origem === 'lancamentos' && valorAtualizado != null) {
      const vinculos = await listar(db, "SELECT id FROM contas_apagar WHERE lancamentos_id = ? AND status <> 'CANCELADO' UNION ALL SELECT id FROM contas_areceber WHERE lancamentos_id = ? AND status <> 'CANCELADO'", id,id)
      if (vinculos.length > 1) return c.json({error:'multiplas_obrigacoes_exigem_conciliacao'},409)
      atualizacoesBaixa.push(
        db.prepare("UPDATE contas_apagar SET valor_centavos = ? WHERE lancamentos_id = ? AND status <> 'CANCELADO'").bind(valorAtualizado, id),
        db.prepare("UPDATE contas_areceber SET valor_centavos = ? WHERE lancamentos_id = ? AND status <> 'CANCELADO'").bind(valorAtualizado, id),
      )
    }
    if (body.descricao != null) {
      const relacionadas = await atualizacoesDescricaoVinculada(db, origem, id, String(body.descricao).trim(), lancamentoPaiId)
      await db.batch([atualizacaoPrincipal, ...relacionadas, ...atualizacoesBaixa])
    } else if (atualizacoesBaixa.length) {
      await db.batch([atualizacaoPrincipal, ...atualizacoesBaixa])
    } else {
      await atualizacaoPrincipal.run()
    }
    if (ehRateioPai) return c.json({ lancamento_id: id, rateios: (await db.prepare('SELECT * FROM rateio_despesas WHERE lancamento_id = ? ORDER BY rowid').bind(id).all()).results ?? [] })
    return c.json(await db.prepare(`SELECT * FROM ${origem} WHERE id = ?`).bind(id).first())
  } catch (error) { return errorResponse(c, error) }
})
financeiroRoutes.delete('/lancamentos/:id', async (c) => {
  try {
    const db = c.env.SHARE_DB
    if (c.req.param('id').startsWith('emprestimo:')) return c.json({error:'custo_emprestimo_edite_ou_cancele_recibo_origem'},409)
    const id = c.req.param('id')
    const entidade = await entidadeLancamentoFinanceiro(db, id)
    if (!entidade) return c.json({ error: 'lancamento_nao_encontrado' }, 404)
    const ehRateioPai = String(entidade.origem) === 'rateio_despesas_pai'
    const origem = ehRateioPai ? 'rateio_despesas' : String(entidade.origem)
    const registros = ehRateioPai
      ? await listar(db, 'SELECT status, valor_pago_real_centavos FROM rateio_despesas WHERE lancamento_id = ?', id)
      : await listar(db, `SELECT * FROM ${origem} WHERE id = ?`, id)
    const liquidado = registros.some(r => Number(r.valor_pago_real_centavos || 0)>0 || ['PAGO','PAGO_DIRETAMENTE','RECEBIDO','REEMBOLSADO','AGUARDANDO_REEMBOLSO'].includes(String(r.status).toUpperCase()))
    if (liquidado && !await usuarioPodeEditarLancamentoPago(db,c.get('userId') || '')) return c.json({error:'lancamento_baixado_edicao_restrita_gestor'},403)
    if (origem === 'rateio_despesas' && !ehRateioPai && registros[0]?.lancamento_id || origem === 'rateio_hold' && registros[0]?.movimento_id) return c.json({error:'cancele_o_lancamento_pai_ou_concilie_o_rateio'},409)
    if (origem === 'movimentos_holding') {
      await db.batch([
        db.prepare("UPDATE movimentos_holding SET status = 'CANCELADO', atualizado_em=CURRENT_TIMESTAMP WHERE id=?").bind(id),
        db.prepare("UPDATE rateio_hold SET status = 'CANCELADO', atualizado_em=CURRENT_TIMESTAMP WHERE movimento_id=?").bind(id),
        db.prepare("UPDATE contas_apagar SET status = 'CANCELADO', atualizado_em=CURRENT_TIMESTAMP WHERE movimentos_id=?").bind(id),
        db.prepare("UPDATE contas_areceber SET status = 'CANCELADO', atualizado_em=CURRENT_TIMESTAMP WHERE movimentos_id=?").bind(id),
      ])
      return c.json({ok:true,id,status:'CANCELADO',origem})
    }
    if (ehRateioPai || origem === 'lancamentos') {
      await cancelarLancamentoComEspelhos(db, id)
      return c.json({ ok: true, id, status: 'CANCELADO', origem })
    }
    await db.prepare(`UPDATE ${origem} SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP WHERE id = ?`).bind(id).run()
    return c.json({ ok: true, id, status: 'CANCELADO', origem })
  } catch (error) { return errorResponse(c, error) }
})
financeiroRoutes.post('/lancamentos/exclusao-em-lote', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const userId = c.get('userId') || null
    if (!userId) return c.json({ error: 'nao_autorizado' }, 401)
    const permitido = await usuarioTemPapel(db, userId, ['admin', 'administrador', 'gestor_master', 'gestormaster', 'financeiro_master', 'financeiromaster'])
    if (!permitido) return c.json({ error: 'financeiro_cotista_nao_autorizado' }, 403)
    const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}))
    const ids = Array.isArray(body.ids) ? body.ids : typeof body.id === 'string' ? [body.id] : []
    const resultado = await excluirLancamentosEmCascata(db, ids, userId)
    return c.json({ ok: true, ...resultado })
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.get('/lancamentos/:id/contexto-baixa', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const contexto = await contextoBaixaCotista(db, c.req.param('id'))
    if (contexto.natureza === 'RECEBIMENTO_SHARE') { const denied = await requireCaixaShareAccess(c); if (denied) return denied }
    const pagamentos = await pagamentosContextoBaixa(db, contexto)
    const [lancamento] = await enriquecerFornecedores(db, [contexto.lancamento as Record<string, unknown>])
    const detalhes = mapConta({
      ...lancamento,
      natureza: contexto.natureza,
      tem_conta_areceber: contexto.natureza === 'RECEBIMENTO_SHARE' ? 1 : 0,
    })
    return c.json({
      ...contexto,
      ...detalhes,
      lancamento,
      rateios: contexto.rateios,
      pagamentos,
    })
  }
  catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.on(['GET', 'POST'], '/fechamento-cotista/baixa/:tabela/:id', async (c) => {
  const db = c.env.SHARE_DB
  const userId = c.get('userId')
  const { tabela, id } = c.req.param()
  if (tabela !== 'rateio_despesas' && tabela !== 'rateio_hold') return c.notFound()
  try {
    if (!userId || !await usuarioPodeDarBaixaDireta(db, userId)) {
      return c.json({ error: 'Seu perfil não pode registrar pagamentos diretos', code: 'baixa_cotista_nao_autorizada' }, 403)
    }
    if (c.req.method === 'POST') {
      const body = await c.req.json<Record<string, unknown>>().catch(() => null)
      if (!body) return c.json({ error: 'Dados da baixa inválidos' }, 400)
      return c.json(await settleCotista(db, id, body, userId, [], tabela))
    }
    const contexto = await contextoBaixaFechamento(db, id, tabela)
    const pagamentos = await pagamentosContextoBaixa(db, contexto)
    const rateios = (contexto.rateios as Record<string, unknown>[]).map(({
      id, cotista_id, socio_id, cotista_nome, valor_rateado_centavos, valor_pago_real_centavos,
      data_vencimento, data_pagamento, status, numero_nf, numero_doc, numero_recibo, registrado_por,
    }) => ({ id, cotista_id, socio_id, cotista_nome, valor_rateado_centavos, valor_pago_real_centavos,
      data_vencimento, data_pagamento, status, numero_nf, numero_doc, numero_recibo, registrado_por }))
    const { descricao, aeronave_id } = contexto.lancamento as Record<string, unknown>
    const movimento = contexto.movimento_id
      ? await db.prepare('SELECT * FROM movimentos_holding WHERE id = ?').bind(contexto.movimento_id).first<Record<string, unknown>>()
      : null
    const [fonte] = await enriquecerFornecedores(db, [movimento ?? contexto.lancamento as Record<string, unknown>])
    const detalhes = mapConta({
      ...fonte,
      natureza: contexto.natureza,
      tem_conta_areceber: contexto.natureza === 'RECEBIMENTO_SHARE' ? 1 : 0,
      ...(movimento ? { movimentos_id: movimento.id } : {}),
    })
    return c.json({
      ...detalhes,
      natureza: contexto.natureza,
      conta_id: null,
      cotista_id: contexto.cotista_id,
      lancamento: { descricao, aeronave_id },
      ...(movimento ? { movimento: fonte } : {}),
      rateios,
      pagamentos,
    })
  } catch (error) { return errorResponse(c, error) }
})
financeiroRoutes.post('/lancamentos/:id/baixa-conciliada', async (c) => {
  try {
    const contexto = await contextoBaixaCotista(c.env.SHARE_DB, c.req.param('id'))
    if (contexto.natureza === 'RECEBIMENTO_SHARE') { const denied = await requireCaixaShareAccess(c); if (denied) return denied }
    return c.json(await settleCotista(c.env.SHARE_DB, c.req.param('id'), await c.req.json<Record<string, unknown>>(), c.get('userId') || null))
  }
  catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.post('/lancamentos/:id/baixa-card', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const id = c.req.param('id')
    const body = await c.req.json<Record<string, unknown>>().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Dados da baixa inválidos' }, 400)
    const rateio = await db.prepare('SELECT lancamento_id FROM rateio_despesas WHERE id = ?').bind(id).first<{ lancamento_id: string | null }>()
    const lancamentoId = rateio?.lancamento_id ?? id
    const principal = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(lancamentoId).first<Record<string, unknown>>()
    if (principal && String(principal.tipo_caixa).toUpperCase() === 'SHARE') {
      const denied = await requireCaixaShareAccess(c)
      if (denied) return denied
      return c.json(await (['ENTRADA', 'RECEITA'].includes(String(principal.fluxo).toUpperCase())
        ? settleShareRevenue : settleShareExpense)(db, lancamentoId, body, c.get('userId') || null))
    }
    const fluxoReembolsoEspecial = Boolean(principal && (principal.reembolsavel === 1 || principal.reembolsavel === '1'
      || principal.reembolsavel === true || ['RECIBO_REEMBOLSO', 'REEMBOLSO'].includes(String(principal.origem_tipo).toUpperCase())))
    if (fluxoReembolsoEspecial && body.rateio_id) {
      const denied = await requireCaixaShareAccess(c)
      if (denied) return denied
      return c.json(await reclassificarPagamentoDiretoShare(db, lancamentoId, body, c.get('userId') || ''))
    }
    if (!principal) {
      const movimento = await db.prepare('SELECT id FROM movimentos_holding WHERE id = ?').bind(id).first<{ id: string }>()
      const entidade = await entidadeLancamentoFinanceiro(db, id)
      if (movimento || (entidade && ['rateio_hold', 'movimentos_holding'].includes(String(entidade.origem)))) {
        const schema = await loadSchema(db)
        const coluna = holdingMovementColumn(schema)
        const rateioHolding = String(entidade?.origem) === 'rateio_hold'
          ? id
          : (await db.prepare(`SELECT id FROM rateio_hold WHERE ${coluna} = ? ORDER BY id LIMIT 1`).bind(id).first<{ id: string }>())?.id
        if (!rateioHolding) return c.json({ error: 'rateio_nao_vinculado' }, 409)
        return c.json(await settleCotista(db, rateioHolding, body, c.get('userId') || null, [], 'rateio_hold'))
      }
    }
    if (principal && String(principal.tipo_caixa).toUpperCase() === 'CLIENTE'
      && !['RECIBO_SAIDA', 'NF_SAIDA', 'RECIBO_REEMBOLSO', 'REEMBOLSO'].includes(String(principal.origem_tipo).toUpperCase())
      && !(principal.reembolsavel === 1 || principal.reembolsavel === '1' || principal.reembolsavel === true)) {
      return c.json(await settleCotistaCard(db, lancamentoId, body, c.get('userId') || null))
    }
    const contexto = await contextoBaixaCotista(db, lancamentoId)
    if (contexto.natureza === 'RECEBIMENTO_SHARE') {
      const denied = await requireCaixaShareAccess(c)
      if (denied) return denied
      return c.json(await settleCotista(db, lancamentoId, body, c.get('userId') || null))
    }
    if (fluxoReembolsoEspecial) return c.json({ error: 'Use os dados da reclassificação de reembolso Share', code: 'reclassificacao_reembolso_share_obrigatoria' }, 409)
    return c.json(await settleCotistaCard(db, lancamentoId, body, c.get('userId') || null))
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.post('/cotista/lancamentos/:id/baixa-share', async (c) => {
  try {
    const denied = await requireCaixaShareAccess(c)
    if (denied) return denied
    const body = await c.req.json<Record<string, unknown>>().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'Dados da baixa inválidos' }, 400)
    return c.json(await reclassificarPagamentoDiretoShare(c.env.SHARE_DB, c.req.param('id'), body, c.get('userId')!))
  } catch (error) { return errorResponse(c, error) }
})

// Pagamento da despesa Share, independente do recebimento do reembolso do cliente.
financeiroRoutes.post('/lancamentos/:id/pagamento-share', async (c) => {
  const denied = await requireCaixaShareAccess(c)
  if (denied) return denied
  try {
    return c.json(await settleShareExpense(c.env.SHARE_DB, c.req.param('id'),
      await c.req.json<Record<string, unknown>>(), c.get('userId') || null))
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.post('/lancamentos/:id/recebimento-share', async (c) => {
  const denied = await requireCaixaShareAccess(c)
  if (denied) return denied
  try {
    return c.json(await settleShareRevenue(c.env.SHARE_DB, c.req.param('id'),
      await c.req.json<Record<string, unknown>>(), c.get('userId') || null))
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.post('/lancamentos/:id/baixa', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const id = c.req.param('id')
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
    const entidade = await entidadeLancamentoFinanceiro(db, id)
    if (!entidade) return c.json({ error: 'lancamento_nao_encontrado' }, 404)
    // Client/allocated obligations must use the same ledger as Share receipts.
    const principal = await db.prepare('SELECT tipo_caixa, origem_tipo, reembolsavel, fluxo FROM lancamentos WHERE id = ?').bind(id).first<Record<string, unknown>>()
    if (principal?.origem_tipo === ORIGEM_EMPRESTIMO) {
      const user = c.get('userId')
      if(!user || !await usuarioPodeDarBaixaDireta(db,user)) return c.json({error:'baixa_nao_autorizada'},403)
      try { return c.json(await baixarCustoEmprestimo(db,id,body,user)) }
      catch(e) { return c.json({error:e instanceof Error?e.message:'erro_baixa_emprestimo'},409) }
    }
    if (principal && (principal.reembolsavel === 1 || principal.reembolsavel === '1' || principal.reembolsavel === true)) {
      return c.json({ error: 'lancamento_reembolsavel_nao_pode_ser_baixado' }, 409)
    }
    if (['rateio_despesas', 'rateio_despesas_pai'].includes(String(entidade.origem)) || principal?.tipo_caixa === 'CLIENTE' || ['RECIBO_SAIDA', 'NF_SAIDA'].includes(String(principal?.origem_tipo))) {
      const contexto = await contextoBaixaCotista(db, id)
      if (contexto.natureza === 'RECEBIMENTO_SHARE') { const denied = await requireCaixaShareAccess(c); if (denied) return denied }
      return c.json(await settleCotista(db, id, body, c.get('userId') || null))
    }
    if (principal?.tipo_caixa === 'SHARE') {
      const denied = await requireCaixaShareAccess(c); if (denied) return denied
      return c.json(await (['ENTRADA','RECEITA'].includes(String(principal.fluxo).toUpperCase()) ? settleShareRevenue : settleShareExpense)(db,id,body,c.get('userId') || null))
    }
    if (['rateio_hold','movimentos_holding'].includes(String(entidade.origem))) return c.json({error:'utilize_baixa_conciliada_holding'},409)
    const ehRateioPai = String(entidade.origem) === 'rateio_despesas_pai'
    const origem = ehRateioPai ? 'rateio_despesas' : String(entidade.origem)
    const data = String(body.data_pagamento ?? body.dataPagamento ?? new Date().toISOString().slice(0, 10))
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return c.json({ error: 'data_pagamento_invalida' }, 400)
    if (ehRateioPai) {
      const sets = ["status = 'PAGO'", 'data_pagamento = ?', 'valor_pago_real_centavos = valor_rateado_centavos', 'atualizado_em = CURRENT_TIMESTAMP']
      const values: unknown[] = [data]
      if (body.pago_por || body.pagoPor) { sets.push('pago_por = ?'); values.push(body.pago_por ?? body.pagoPor) }
      await db.prepare(`UPDATE rateio_despesas SET ${sets.join(', ')} WHERE lancamento_id = ? AND UPPER(COALESCE(status, '')) <> 'CANCELADO'`).bind(...values, id).run()
      return c.json({ ok: true, id, origem, status: 'PAGO', data_pagamento: data })
    }
    const valor = body.valor_pago_real_centavos ?? body.valorPagoRealCentavos
    const tabela = ['rateio_despesas', 'rateio_hold'].includes(origem) ? origem : origem === 'movimentos_holding' ? origem : 'lancamentos'
    const sets = ['status = ?', 'data_pagamento = ?', 'atualizado_em = CURRENT_TIMESTAMP']
    const values: unknown[] = ['PAGO', data]
    if (['rateio_despesas', 'rateio_hold'].includes(origem)) {
      const pago = valor == null ? undefined : Number(valor)
      if (pago !== undefined && (!Number.isInteger(pago) || pago < 0)) return c.json({ error: 'valor_pago_real_centavos_invalido' }, 400)
      sets.push('valor_pago_real_centavos = ?')
      values.push(pago ?? Number((await db.prepare(`SELECT valor_rateado_centavos FROM ${tabela} WHERE id = ?`).bind(id).first<{ valor_rateado_centavos: number }>())?.valor_rateado_centavos ?? 0))
      if (body.pago_por !== undefined || body.pagoPor !== undefined) { sets.push('pago_por = ?'); values.push(body.pago_por ?? body.pagoPor ?? null) }
    } else if (origem === 'lancamentos') {
      if (String(principal?.tipo_caixa).toUpperCase() === 'SHARE' && ['ENTRADA', 'RECEITA'].includes(String(principal?.fluxo).toUpperCase())) sets.push('pago_diretamente = 1')
      if (body.pago_por !== undefined || body.pagoPor !== undefined) { sets.push('pago_por = ?'); values.push(body.pago_por ?? body.pagoPor ?? null) }
    }
    await db.prepare(`UPDATE ${tabela} SET ${sets.join(', ')} WHERE id = ?`).bind(...values, id).run()
    return c.json({ ok: true, id, origem, status: 'PAGO', data_pagamento: data })
  } catch (error) { return errorResponse(c, error) }
})
financeiroRoutes.post('/lancamentos/:id/duplicar', async (c) => {
  try {
    const db = c.env.SHARE_DB
    if (c.req.param('id').startsWith('emprestimo:')) return c.json({error:'custo_emprestimo_edite_ou_cancele_recibo_origem'},409)
    const source = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(c.req.param('id')).first<Record<string, unknown>>()
    if (!source) return c.json({ error: 'lancamento_nao_encontrado' }, 404)
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
    const payload = { descricao: body.descricao ?? source.descricao, data: body.data ?? source.data_emissao, data_emissao: body.data_emissao ?? body.data ?? source.data_emissao, data_vencimento: body.data_vencimento ?? source.data_vencimento, valor_centavos: body.valor_centavos ?? source.valor_centavos, categoria_id: source.categoria_share_id, categoria_nome: source.categoria_nome, grupo_categoria: source.grupo_categoria, fornecedor_nome: source.fornecedor_nome, aeronave_id: source.aeronave_id, cotista_aeronave_id: source.cotista_aeronave_id, tipo_caixa: source.tipo_caixa, reembolsavel: source.reembolsavel, idempotency_key: `duplicado:${source.id}:${crypto.randomUUID()}` }
    const result = source.origem_tipo === 'ENTRADA_AVULSA'
      ? await criarEntradaAvulsaShare(db, {...payload,idempotency_key:crypto.randomUUID()}, c.get('userId') || null)
      : String(source.fluxo).toUpperCase() === 'ENTRADA' ? await issueRevenue(db, payload, c.get('userId') || null) : await createExpense(db, payload, c.get('userId') || null)
    return c.json(result, 201)
  } catch (error) { return errorResponse(c, error) }
})

// A edição documental não executa a rotina de rateio ou de baixa financeira.
financeiroRoutes.get('/lancamentos/:id/anexos', async c => {
  try {
    const contexto = await contextoAnexosCotista(c.env.SHARE_DB, c.req.param('id'), c.get('userId') || '')
    if ('error' in contexto) return c.json({ error: contexto.error }, contexto.status)
    return c.json({ anexos: contexto.anexos, versao: contexto.versao })
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.patch('/lancamentos/:id/anexos', async c => {
  try {
    const db = c.env.SHARE_DB
    const contexto = await contextoAnexosCotista(db, c.req.param('id'), c.get('userId') || '')
    if ('error' in contexto) return c.json({ error: contexto.error }, contexto.status)
    const body = await c.req.json<Record<string, unknown>>()
    if (body.versao !== contexto.versao) return c.json({ error: 'anexos_alterados_reabra_edicao' }, 409)
    await salvarAnexosCotista(db, contexto.sources, contexto.anexos, body)
    return c.json({ ok: true })
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.post('/lancamentos/:id/anexos', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const id = c.req.param('id')
    let tabela: 'lancamentos' | 'rateio_despesas' | 'rateio_hold' | 'movimentos_holding' = 'lancamentos'
    let idPersistido = id
    let row = await db.prepare('SELECT anexos_json FROM lancamentos WHERE id = ?').bind(id).first<{ anexos_json?: string }>()
    if (!row) {
      for (const candidata of ['rateio_despesas', 'rateio_hold'] as const) {
        const colunaAnexos = await db.prepare(`SELECT name FROM pragma_table_info('${candidata}') WHERE name = 'anexos_json' LIMIT 1`).first()
        if (!colunaAnexos) continue
        let rateio = await db.prepare(`SELECT id, anexos_json FROM ${candidata} WHERE id = ? LIMIT 1`).bind(id).first<{ id?: string; anexos_json?: string }>()
        if (!rateio && candidata === 'rateio_despesas') {
          rateio = await db.prepare('SELECT id, anexos_json FROM rateio_despesas WHERE lancamento_id = ? ORDER BY rowid LIMIT 1').bind(id).first<{ id?: string; anexos_json?: string }>()
        }
        if (rateio) {
          tabela = candidata
          row = rateio
          idPersistido = String(rateio.id ?? id)
          break
        }
      }
    }
    // Em schemas sem anexos_json no rateio, persistir no registro-pai,
    // cujos metadados também são projetados no dashboard do balanço.
    if (!row) {
      const schema = await loadSchema(db)
      const rateioDespesa = await db.prepare('SELECT lancamento_id FROM rateio_despesas WHERE id = ? LIMIT 1').bind(id).first<{ lancamento_id?: string | null }>()
        ?? await db.prepare('SELECT lancamento_id FROM rateio_despesas WHERE lancamento_id = ? LIMIT 1').bind(id).first<{ lancamento_id?: string | null }>()
      const lancamentoPai = String(rateioDespesa?.lancamento_id ?? '').trim()
      if (lancamentoPai && schema.get('lancamentos')?.has('anexos_json')) {
        row = await db.prepare('SELECT anexos_json FROM lancamentos WHERE id = ?').bind(lancamentoPai).first<{ anexos_json?: string }>()
        if (row) { tabela = 'lancamentos'; idPersistido = lancamentoPai }
      }
      if (!row && schema.get('rateio_hold')?.has(holdingMovementColumn(schema))) {
        const colunaMovimento = holdingMovementColumn(schema)
        const rateioHold = await db.prepare(`SELECT ${colunaMovimento} AS movimento_id FROM rateio_hold WHERE id = ? LIMIT 1`).bind(id).first<{ movimento_id?: string | null }>()
        const movimentoId = String(rateioHold?.movimento_id ?? '').trim()
        if (movimentoId && schema.get('movimentos_holding')?.has('anexos_json')) {
          row = await db.prepare('SELECT anexos_json FROM movimentos_holding WHERE id = ?').bind(movimentoId).first<{ anexos_json?: string }>()
          if (row) { tabela = 'movimentos_holding'; idPersistido = movimentoId }
        }
      }
    }
    if (!row) return c.json({ error: 'lancamento_nao_encontrado' }, 404)
    const body = await c.req.json<Record<string, unknown>>()
    const anexo = { id: crypto.randomUUID(), nome: String(body.nome ?? '').trim(), url: String(body.url ?? '').trim(), tipo: String(body.tipo ?? 'documento'), numero: body.numero ? String(body.numero) : null }
    if (!anexo.nome || !anexo.url) return c.json({ error: 'nome_e_url_obrigatorios' }, 400)
    let antigos: unknown = []
    try { antigos = JSON.parse(String(row.anexos_json || '[]')) } catch { antigos = [] }
    const anexos = Array.isArray(antigos) ? [...antigos, anexo] : [anexo]
    await db.prepare(`UPDATE ${tabela} SET anexos_json = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?`).bind(JSON.stringify(anexos), idPersistido).run()
    return c.json({ anexo }, 201)
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.post('/contas-apagar/:id/agendar', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const id = c.req.param('id')
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
    const row = await db.prepare('SELECT id, lancamentos_id, status FROM contas_apagar WHERE id = ?').bind(id).first<Record<string, unknown>>()
    if (!row) return c.json({ error: 'conta_a_pagar_nao_encontrada' }, 404)
    if (String(row.status).toUpperCase() === 'PAGO') return c.json({ error: 'conta_ja_paga' }, 409)
    const observacao = String(body.observacoes ?? 'Pagamento agendado').trim()
    await db.batch([
      db.prepare("UPDATE contas_apagar SET status = 'EM_ABERTO', atualizado_em = CURRENT_TIMESTAMP WHERE id = ?").bind(id),
      ...(row.lancamentos_id ? [db.prepare('UPDATE lancamentos SET observacoes = CASE WHEN observacoes IS NULL OR observacoes = \'\' THEN ? ELSE observacoes || \'\\n\' || ? END, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?').bind(observacao, observacao, row.lancamentos_id)] : []),
    ])
    return c.json({ ok: true, id, status: 'Agendado' })
  } catch (error) { return errorResponse(c, error) }
})

financeiroRoutes.post('/contas-apagar/:id/baixa', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const id = c.req.param('id')
    const body = await c.req.json().catch(() => ({}))
    const conta = await db.prepare('SELECT id FROM contas_apagar WHERE id = ?').bind(id).first<{ id: string }>()
    // A tela de saídas também exibe lançamentos Share que ainda não possuem
    // uma linha em contas_apagar. Nesse caso, a baixa segue a baixa direta
    // da despesa, sem exigir a criação de uma obrigação duplicada.
    if (!conta) {
      const lancamento = await db.prepare('SELECT id FROM lancamentos WHERE id = ?').bind(id).first<{ id: string }>()
      if (lancamento) {
        return c.json(await settleShareExpense(db, id, body, c.get('userId') || null))
      }
    }
    const result = await settlePayable(
      db,
      id,
      body,
      c.get('userId') || null,
    )
    return c.json(result)
  } catch (error) {
    return errorResponse(c, error)
  }
})

financeiroRoutes.post('/contas-apagar/:id/comprovante-upload', async (c) => {
  const denied = await requireCaixaShareAccess(c)
  if (denied) return denied
  const id = c.req.param('id')
  const conta = await c.env.SHARE_DB.prepare(
    'SELECT id, colaborador_id, lancamentos_id, status FROM contas_apagar WHERE id = ?',
  ).bind(id).first<{ id: string; colaborador_id: string | null; lancamentos_id: string | null; status: string }>()
  const lancamento = conta
    ? null
    : await c.env.SHARE_DB.prepare('SELECT id, status FROM lancamentos WHERE id = ?')
      .bind(id).first<{ id: string; status: string }>()
  if (!conta && !lancamento) return c.json({ error: 'conta_a_pagar_nao_encontrada' }, 404)
  const status = conta?.status ?? lancamento?.status
  if (['PAGO', 'CANCELADO'].includes(String(status).toUpperCase())) return c.json({ error: 'comprovante_nao_pode_ser_alterado' }, 409)
  const lancamentoId = conta?.lancamentos_id ?? lancamento?.id ?? null
  const bucket = c.env.SHARE_FILES || c.env.FILES
  if (!bucket) return c.json({ error: 'armazenamento_de_anexos_indisponivel' }, 503)
  const form = await c.req.formData()
  const valorArquivo = form.get('arquivo') as unknown
  if (!valorArquivo || typeof valorArquivo !== 'object' || !('arrayBuffer' in valorArquivo) || !('type' in valorArquivo) || !('size' in valorArquivo)) return c.json({ error: 'arquivo_obrigatorio' }, 400)
  const arquivo = valorArquivo as File
  const formatos: Record<string, { extensao: string; assinatura: (bytes: Uint8Array) => boolean }> = {
    'application/pdf': { extensao: 'pdf', assinatura: (bytes) => bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 },
    'image/jpeg': { extensao: 'jpg', assinatura: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
    'image/png': { extensao: 'png', assinatura: (bytes) => bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 },
    'image/webp': { extensao: 'webp', assinatura: (bytes) => String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP' },
  }
  const formato = formatos[arquivo.type]
  if (!formato) return c.json({ error: 'formato_de_comprovante_nao_permitido' }, 415)
  if (arquivo.size < 1 || arquivo.size > 10 * 1024 * 1024) return c.json({ error: 'comprovante_deve_ter_ate_10_mb' }, 413)
  const bytes = new Uint8Array(await arquivo.arrayBuffer())
  if (!formato.assinatura(bytes)) return c.json({ error: 'conteudo_do_comprovante_invalido' }, 415)
  const key = `financeiro/reembolsos/${id}/comprovante/${crypto.randomUUID()}.${formato.extensao}`
  await bucket.put(key, bytes, { httpMetadata: { contentType: arquivo.type, contentDisposition: 'inline' } })
  const url = `/api/financeiro/contas-apagar/${encodeURIComponent(id)}/comprovante/arquivo?key=${encodeURIComponent(key)}`
  // Anexar um comprovante não altera status, saldo, rateio nem realiza baixa.
  // Usa o vínculo real da conta: nunca confunde ID de conta ou de rateio com lançamento.
  try {
    if (lancamentoId) {
      await c.env.SHARE_DB.prepare(
        'UPDATE lancamentos SET comprovante_url = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?',
      ).bind(url, lancamentoId).run()
    }
  } catch (error) {
    await bucket.delete(key).catch(() => undefined)
    return errorResponse(c, error)
  }
  return c.json({ url }, 201)
})
financeiroRoutes.get('/contas-apagar/:id/comprovante/arquivo', async (c) => {
  const denied = await requireCaixaShareAccess(c)
  if (denied) return denied
  const id = c.req.param('id')
  const key = c.req.query('key') || ''
  const prefixo = `financeiro/reembolsos/${id}/comprovante/`
  if (!key.startsWith(prefixo) || !/^[a-f0-9-]+\.(pdf|jpg|png|webp)$/i.test(key.slice(prefixo.length))) return c.notFound()
  const bucket = c.env.SHARE_FILES || c.env.FILES
  if (!bucket) return c.json({ error: 'armazenamento_de_anexos_indisponivel' }, 503)
  const object = await bucket.get(key)
  if (!object) return c.notFound()
  return c.body(await object.arrayBuffer(), 200, { 'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream', 'Content-Disposition': 'inline', 'Cache-Control': 'private, max-age=3600' })
})

financeiroRoutes.post('/contas-areceber/:id/comprovante-upload', async (c) => {
  const denied = await requireCaixaShareAccess(c)
  if (denied) return denied
  const id = c.req.param('id')
  const conta = await c.env.SHARE_DB.prepare('SELECT id, status FROM contas_areceber WHERE id = ?')
    .bind(id).first<{ id: string; status: string }>()
  if (!conta) return c.json({ error: 'conta_a_receber_nao_encontrada' }, 404)
  if (['RECEBIDO', 'CANCELADO'].includes(String(conta.status).toUpperCase())) {
    return c.json({ error: 'comprovante_nao_pode_ser_alterado' }, 409)
  }
  const bucket = c.env.SHARE_FILES || c.env.FILES
  if (!bucket) return c.json({ error: 'armazenamento_de_anexos_indisponivel' }, 503)
  const form = await c.req.formData()
  const valorArquivo = form.get('arquivo') as unknown
  if (!valorArquivo || typeof valorArquivo !== 'object' || !('arrayBuffer' in valorArquivo) || !('type' in valorArquivo) || !('size' in valorArquivo)) {
    return c.json({ error: 'arquivo_obrigatorio' }, 400)
  }
  const arquivo = valorArquivo as File
  const formatos: Record<string, { extensao: string; assinatura: (bytes: Uint8Array) => boolean }> = {
    'application/pdf': { extensao: 'pdf', assinatura: (bytes) => bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 },
    'image/jpeg': { extensao: 'jpg', assinatura: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
    'image/png': { extensao: 'png', assinatura: (bytes) => bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 },
    'image/webp': { extensao: 'webp', assinatura: (bytes) => String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP' },
  }
  const formato = formatos[arquivo.type]
  if (!formato) return c.json({ error: 'formato_de_comprovante_nao_permitido' }, 415)
  if (arquivo.size < 1 || arquivo.size > 10 * 1024 * 1024) return c.json({ error: 'comprovante_deve_ter_ate_10_mb' }, 413)
  const bytes = new Uint8Array(await arquivo.arrayBuffer())
  if (!formato.assinatura(bytes)) return c.json({ error: 'conteudo_do_comprovante_invalido' }, 415)
  const key = `financeiro/contas-areceber/${id}/comprovante/${crypto.randomUUID()}.${formato.extensao}`
  await bucket.put(key, bytes, { httpMetadata: { contentType: arquivo.type, contentDisposition: 'inline' } })
  const url = `/api/financeiro/contas-areceber/${encodeURIComponent(id)}/comprovante/arquivo?key=${encodeURIComponent(key)}`
  return c.json({ url }, 201)
})

financeiroRoutes.get('/contas-areceber/:id/comprovante/arquivo', async (c) => {
  const denied = await requireCaixaShareAccess(c)
  if (denied) return denied
  const id = c.req.param('id')
  const key = c.req.query('key') || ''
  const prefixo = `financeiro/contas-areceber/${id}/comprovante/`
  if (!key.startsWith(prefixo) || !/^[a-f0-9-]+\.(pdf|jpg|png|webp)$/i.test(key.slice(prefixo.length))) return c.notFound()
  const bucket = c.env.SHARE_FILES || c.env.FILES
  if (!bucket) return c.json({ error: 'armazenamento_de_anexos_indisponivel' }, 503)
  const object = await bucket.get(key)
  if (!object) return c.notFound()
  return c.body(await object.arrayBuffer(), 200, { 'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream', 'Content-Disposition': 'inline', 'Cache-Control': 'private, max-age=3600' })
})

financeiroRoutes.post('/contas-areceber/:id/baixa', async (c) => {
  try {
    const denied = await requireCaixaShareAccess(c); if (denied) return denied
    const result = await settleReceivable(
      c.env.SHARE_DB,
      c.req.param('id'),
      await c.req.json().catch(() => ({})),
      c.get('userId') || null,
    )
    return c.json(result)
  } catch (error) {
    return errorResponse(c, error)
  }
})

financeiroRoutes.post('/fila', async (c) => {
  try {
    const body = await c.req.json()
    const result = await enqueueFinance(
      c.env.SHARE_DB,
      body.operacao,
      body.payload,
    )
    return c.json(result, 201)
  } catch (error) {
    return errorResponse(c, error)
  }
})

financeiroRoutes.post('/fila/processar', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const result = await processFinanceQueue(
      c.env.SHARE_DB,
      c.get('userId') || null,
      Number(body.limit || 20),
    )
    return c.json({ result })
  } catch (error) {
    return errorResponse(c, error)
  }
})
