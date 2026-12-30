import { enriquecerMovimentosHolding } from "./documentosHolding"
import { selecionarColunaOpcional } from "./schemaSql"
import { Hono } from "hono"
import { errorResponse } from "./errorResponse"
import { listar, listarTodos } from "./repositories/d1"
import { editarMovimentoHolding } from "./editarMovimentoHolding"
import { usuarioPodeEditarLancamento, usuarioPodeEditarLancamentoPago } from "./financeiroAuth"
import { parcelasDoRateio } from "./baixasRateio"
import { loadSchema } from "./FinanceiroKernel"
import { registrarMovimentacaoHolding } from "./FinanceiroOperations"
import { baixarMovimentoHolding } from "./baixarMovimentoHolding"

type Bindings = { SHARE_DB: D1Database }
type Variables = { userId: string | null }
type Row = Record<string, unknown>
const ESCOPO_HOLDING_SHARE = "LOWER(TRIM(COALESCE(h.fluxo_financeiro, 'share'))) = 'share'"

export const movimentosHoldingRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

movimentosHoldingRoutes.get('/movimentos-holding/resumo-pagamentos', async (c) => {
  try {
    // Conta obrigações, sem multiplicá-las pelos rateios ou limitar à paginação do extrato.
    const resumo = await c.env.SHARE_DB.prepare(`SELECT COUNT(*) AS quantidade
      FROM movimentos_holding mh
      LEFT JOIN holdings h ON h.id = mh.holding_id
      WHERE UPPER(mh.tipo_caixa) IN ('HOLD', 'HOLDING')
        AND ${ESCOPO_HOLDING_SHARE}
        AND UPPER(mh.fluxo) = 'SAIDA'
        AND UPPER(mh.status) IN ('EM_ABERTO', 'EM_ATRASO', 'AGUARDANDO_REEMBOLSO')
        AND COALESCE(mh.pago_diretamente, 0) = 0`).first<{ quantidade: number }>()
    return c.json({ quantidade: Number(resumo?.quantidade ?? 0) })
  } catch (error) { return errorResponse(c, error) }
})

movimentosHoldingRoutes.get('/movimentos-holding/pendentes', async (c) => {
  try {
    const movimentos = await listar(c.env.SHARE_DB, `SELECT mh.id, mh.holding_id, h.nome AS holding_nome,
        mh.socio_id, hs.nome AS socio_nome, mh.aeronave_id, a.matricula_registro AS aeronave,
        mh.data_emissao, mh.data_vencimento, mh.descricao, mh.numero_doc, mh.url_doc, mh.numero_nf, mh.url_nf, mh.numero_recibo, mh.url_recibo, mh.numero_boleto, mh.url_boleto, mh.numero_demonstrativo, mh.url_demonstrativo, mh.comprovante_url, mh.categoria_nome, mh.valor_centavos,
        mh.status, mh.fluxo, COALESCE(NULLIF(TRIM(mh.fornecedor_nome), ''), NULLIF(TRIM(ff.apelido), ''), ff.nome_completo) AS fornecedor_nome, mh.fornecedor_id,
        COALESCE((SELECT SUM(rh.valor_rateado_centavos) FROM rateio_hold rh WHERE rh.movimento_id = mh.id AND rh.status <> 'CANCELADO'), 0) AS rateado_centavos,
        COALESCE((SELECT SUM(rh.valor_pago_real_centavos) FROM rateio_hold rh WHERE rh.movimento_id = mh.id AND rh.status <> 'CANCELADO'), 0) AS pago_centavos
      FROM movimentos_holding mh
      LEFT JOIN holdings h ON h.id = mh.holding_id
      LEFT JOIN hold_socios hs ON hs.id = mh.socio_id
      LEFT JOIN aeronave a ON a.id = mh.aeronave_id
      LEFT JOIN fornecedores_favoritos ff ON ff.id = mh.fornecedor_id
      WHERE mh.tipo_caixa = 'HOLD'
        AND ${ESCOPO_HOLDING_SHARE}
        AND UPPER(mh.fluxo) = 'SAIDA'
        AND UPPER(mh.status) IN ('EM_ABERTO', 'EM_ATRASO', 'AGUARDANDO_REEMBOLSO')
        AND COALESCE(mh.pago_diretamente, 0) = 0
      ORDER BY date(mh.data_vencimento) ASC, mh.criado_em DESC LIMIT 500`)
    return c.json({ movimentos })
  } catch (error) { return errorResponse(c, error) }
})

movimentosHoldingRoutes.get('/movimentos-holding', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const historico = c.req.query('historico') === 'true'
    const escopoShare = c.req.query('escopo') === 'share'
    const schema = await loadSchema(db)
    const origensDocumento = ['origem_tipo', 'origem_id', 'abastecimentos_id', 'recibo_id', 'envio_despesa_id'].map(c => selecionarColunaOpcional(schema, 'movimentos_holding', 'mh', [c], c)).join(', ')
    const colunasRateio = historico ? await listar(db, "SELECT name FROM pragma_table_info('rateio_hold')") : []
    const temParcelas = colunasRateio.some(coluna => coluna.name === 'baixas_json')
    const parcelas = temParcelas ? `WITH pagamentos AS (
      SELECT cr.movimentos_id,
        SUM(CASE WHEN p.tipo_pagador = 'HOLDING' THEN p.valor_centavos ELSE 0 END) AS pago_banco_holding_centavos,
        SUM(CASE WHEN p.tipo_pagador = 'COTISTA' THEN p.valor_centavos ELSE 0 END) AS pago_direto_centavos
      FROM ${parcelasDoRateio('rateio_hold')} p
      JOIN contas_areceber cr ON cr.id = p.conta_receber_id
      JOIN rateio_hold r ON r.id = p.rateio_id AND r.movimento_id = cr.movimentos_id
      WHERE p.status = 'CONFIRMADO' AND p.tipo_pagador IN ('HOLDING', 'COTISTA')
        AND UPPER(COALESCE(cr.status, '')) <> 'CANCELADO'
        AND UPPER(COALESCE(r.status, '')) <> 'CANCELADO'
      GROUP BY cr.movimentos_id
    )` : ''
    const sql = `${parcelas} SELECT ${origensDocumento}, mh.id, mh.holding_id, h.nome AS holding_nome,
        mh.socio_id, hs.nome AS socio_nome, mh.aeronave_id, a.matricula_registro AS aeronave,
        mh.data_emissao, mh.data_vencimento, mh.data_pagamento, mh.descricao, mh.categoria_nome,
        mh.valor_centavos, mh.fluxo, mh.status, COALESCE(NULLIF(TRIM(mh.fornecedor_nome), ''), NULLIF(TRIM(ff.apelido), ''), ff.nome_completo) AS fornecedor_nome, mh.fornecedor_id, mh.periodicidade,
        mh.conta_bancaria_id, cb.tipo_caixa AS conta_tipo_caixa, mh.forma_pagamento,
        ${temParcelas ? 'p.pago_banco_holding_centavos, p.pago_direto_centavos' : 'NULL AS pago_banco_holding_centavos, NULL AS pago_direto_centavos'},
        (SELECT cr.lancamentos_id FROM contas_areceber cr WHERE cr.movimentos_id = mh.id AND cr.lancamentos_id IS NOT NULL AND UPPER(COALESCE(cr.status, '')) <> 'CANCELADO' ORDER BY cr.id LIMIT 1) AS receita_share_lancamento_id,
        COALESCE(NULLIF(cb.nome, ''), NULLIF(cb.banco, ''), mh.conta_bancaria_id) AS conta_bancaria_nome,
        mh.numero_doc, mh.url_doc, mh.numero_nf, mh.url_nf, mh.numero_recibo, mh.url_recibo, mh.numero_boleto, mh.url_boleto, mh.numero_demonstrativo, mh.url_demonstrativo, mh.comprovante_url, mh.pago_diretamente, mh.criado_em, mh.atualizado_em,
        COALESCE((SELECT SUM(rh.valor_rateado_centavos) FROM rateio_hold rh WHERE rh.movimento_id = mh.id AND rh.status <> 'CANCELADO'), 0) AS rateado_centavos,
        COALESCE((SELECT SUM(rh.valor_pago_real_centavos) FROM rateio_hold rh WHERE rh.movimento_id = mh.id AND rh.status <> 'CANCELADO'), 0) AS pago_centavos
      FROM movimentos_holding mh
      LEFT JOIN holdings h ON h.id = mh.holding_id
      LEFT JOIN hold_socios hs ON hs.id = mh.socio_id
      LEFT JOIN aeronave a ON a.id = mh.aeronave_id
      LEFT JOIN contas_bancarias cb ON cb.id = mh.conta_bancaria_id
      ${temParcelas ? 'LEFT JOIN pagamentos p ON p.movimentos_id = mh.id' : ''}
      LEFT JOIN fornecedores_favoritos ff ON ff.id = mh.fornecedor_id
      WHERE mh.tipo_caixa = 'HOLD' ${escopoShare ? `AND ${ESCOPO_HOLDING_SHARE}` : ''}
      ORDER BY date(mh.data_emissao) DESC, mh.criado_em DESC, mh.id DESC`
    const movimentos = historico ? await listarTodos(db, sql) : await listar(db, `${sql} LIMIT 1000`)
    return c.json({ movimentos: await enriquecerMovimentosHolding(db, movimentos) })
  } catch (error) { return errorResponse(c, error) }
})

// Fluxo próprio do caixa conjunto da Holding, separado das rotas de receita/despesa Share.
movimentosHoldingRoutes.post('/movimentos-holding', async (c) => {
  try {
    const body = await c.req.json<Row>()
    const result = await registrarMovimentacaoHolding(c.env.SHARE_DB, body, c.get('userId') || null)
    return c.json(result, result.idempotent === true ? 200 : 201)
  } catch (error) { return errorResponse(c, error) }
})

movimentosHoldingRoutes.get('/movimentos-holding/opcoes', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const [holdings, contasBancarias, socios] = await Promise.all([
      listar(db, 'SELECT id, nome, conta_bancaria FROM holdings ORDER BY nome'),
      listar(db, `SELECT id, banco, nome, numero_conta, tipo_caixa, holding_id, ativo
        FROM contas_bancarias
        WHERE UPPER(tipo_caixa) IN ('HOLDING', 'HOLD') AND ativo = 1
        ORDER BY banco, nome, id`),
      listar(db, `SELECT id, COALESCE(NULLIF(TRIM(nome), ''), id) AS nome, holding_id
        FROM hold_socios
        ORDER BY nome COLLATE NOCASE, id`),
    ])
    return c.json({ holdings, contas_bancarias: contasBancarias, socios })
  } catch (error) { return errorResponse(c, error) }
})

movimentosHoldingRoutes.get('/movimentos-holding/:id/rateios', async (c) => {
  try {
    const rateios = await listar(c.env.SHARE_DB, `SELECT r.id, r.socio_id, hs.nome AS socio_nome,
        r.tipo_rateio, r.percentual_sociedade, r.percentual_uso,
        r.valor_rateado_centavos, r.valor_pago_real_centavos, r.pago_diretamente, r.status
      FROM rateio_hold r
      JOIN movimentos_holding mh ON mh.id = r.movimento_id AND mh.tipo_caixa = 'HOLD'
      LEFT JOIN hold_socios hs ON hs.id = r.socio_id
      WHERE r.movimento_id = ? AND UPPER(COALESCE(r.status, '')) <> 'CANCELADO'
      ORDER BY hs.nome, r.id`, c.req.param('id'))
    return c.json({ rateios })
  } catch (error) { return errorResponse(c, error) }
})

movimentosHoldingRoutes.patch('/movimentos-holding/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const db = c.env.SHARE_DB
    const atual = await db.prepare("SELECT id, status FROM movimentos_holding WHERE id = ? AND tipo_caixa = 'HOLD'").bind(id).first<Row>()
    if (!atual) return c.json({ error: 'movimento_holding_nao_encontrado' }, 404)
    const usuario = c.get('userId') || ''
    if (!await usuarioPodeEditarLancamento(db, usuario)) return c.json({error:'edicao_financeira_nao_autorizada'},403)
    if (['PAGO','RECEBIDO','REEMBOLSADO'].includes(String(atual.status).toUpperCase()) && !await usuarioPodeEditarLancamentoPago(db, usuario)) return c.json({error:'lancamento_baixado_edicao_restrita_gestor'},403)
    const body = await c.req.json<Row>()
    try { return c.json(await editarMovimentoHolding(db, id, body)) }
    catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Não foi possível editar o movimento da holding.' }, 400)
    }
  } catch (error) { return errorResponse(c, error) }
})

movimentosHoldingRoutes.post('/movimentos-holding/:id/baixa', async (c) => {
  try {
    const movimentoId = c.req.param('id')
    const body = await c.req.json<Row>().catch(() => ({} as Row))
    const userId = c.get('userId')
    if (!userId) return c.json({ error: 'nao_autorizado' }, 401)
    const result = await baixarMovimentoHolding(c.env.SHARE_DB, movimentoId, body, userId)
    return c.json(result, 200)
  } catch (error) { return errorResponse(c, error) }
})
