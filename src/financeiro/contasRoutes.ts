import { Hono } from 'hono'
import { createExpense, loadSchema, resolveReceivableAllocations } from './FinanceiroKernel'
import { mapConta } from './contas'
import { documentosRelatorio, colunaAnexosLancamento } from './documentosRelatorio'
import { errorResponse } from './errorResponse'
import { enriquecerFornecedores } from './repositories/contas'
import { listar, listarTodos } from './repositories/d1'
import { selecionarColunaOpcional } from './schemaSql'

type Bindings = { SHARE_DB: D1Database }
type Variables = { userId: string | null }

export const contasRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

async function consultarContas(c: any, table: 'contas_apagar' | 'contas_areceber') {
  const status = c.req.query('status')
  const cotistaId = c.req.query('cotistaId')
  const fornecedorId = c.req.query('fornecedorId')
  const movimentoHoldingId = c.req.query('movimentoHoldingId')
  const vencidasAte = c.req.query('vencidasAte')
  const incluirReembolsos = c.req.query('incluirReembolsos') === 'true'
  const filtros: string[] = []
  const params: unknown[] = []
  const alias = table === 'contas_apagar' ? 'cp' : 'cr'
  const schema = await loadSchema(c.env.SHARE_DB)
  // O espelho guarda a obrigação; os detalhes pertencem ao lançamento de origem.
  const detalhesLancamento = [
    ...['valor_efetivo_baixa_centavos', 'motivo_divergencia_baixa', 'observacoes_baixa', 'observacoes'].map(campo => selecionarColunaOpcional(schema, 'lancamentos', 'l', [campo], 'lancamento_' + campo)),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['boleto_url', 'url_boleto'], 'lancamento_boleto_url'),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['nf_url', 'url_nf'], 'lancamento_nf_url'),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['documento', 'numero_doc'], 'lancamento_documento'),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['tipo_documento'], 'lancamento_tipo_documento'),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['email_enviado_em'], 'lancamento_email_enviado_em'),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['conta_bancaria_id'], 'lancamento_conta_bancaria_id'),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['fornecedores_favoritos_id', 'fornecedor_id'], 'lancamento_fornecedor_id'),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['grupo_categoria'], 'lancamento_grupo_categoria'),
    selecionarColunaOpcional(schema, 'lancamentos', 'l', ['fornecedor_nome'], 'lancamento_fornecedor_nome'),
  ].join(', ')
  const detalhesPrincipais = ['subcategoria_1', 'subcategoria_2', 'subcategoria_3', 'subcategoria_4', 'tipo_rateio', 'reembolsavel', 'reembolso_quitado', 'categoria_nome', 'grupo_categoria', 'fluxo', 'valor_centavos', 'tipo_caixa', 'numero_nf', 'numero_recibo', 'numero_doc', 'numero_demonstrativo', 'url_demonstrativo', 'url_nf', 'url_recibo', 'url_boleto', 'url_doc', 'anexos_json', 'fornecedor_id', 'fornecedor_nome']
    .flatMap(campo => [
      selecionarColunaOpcional(schema, 'lancamentos', 'l', [campo], `lancamento_${campo}`),
      selecionarColunaOpcional(schema, 'movimentos_holding', 'mh', [campo], `movimento_${campo}`),
    ]).join(', ') + `, ${selecionarColunaOpcional(schema, 'movimentos_holding', 'mh', ['fornecedor_id'], 'fornecedor_origem_id')}`
  const holdingLancamento = schema.get('lancamentos')?.has('holding_id') ? 'l.holding_id' : 'NULL'
  const origem = table === 'contas_apagar'
    ? ' LEFT JOIN lancamentos l ON l.id = cp.lancamentos_id LEFT JOIN movimentos_holding mh ON mh.id = cp.movimentos_id'
    : ` LEFT JOIN lancamentos share_recebimento ON UPPER(COALESCE(cr.origem_tipo, '')) = 'RELATORIO_DESPESA_VIAGEM'
        AND share_recebimento.idempotency_key = 'RELATORIO_DESPESA_VIAGEM:' || cr.origem_id || ':REEMBOLSO_CLIENTE:LANCAMENTO_SHARE'
        AND UPPER(COALESCE(share_recebimento.tipo_caixa, '')) = 'SHARE'
        AND UPPER(COALESCE(share_recebimento.fluxo, '')) IN ('ENTRADA', 'RECEITA')
        AND UPPER(COALESCE(share_recebimento.status, '')) <> 'CANCELADO'
      LEFT JOIN lancamentos l ON l.id = COALESCE(share_recebimento.id, cr.lancamentos_id)`
  const idLancamento = `COALESCE(l.id, ${alias}.lancamentos_id) AS lancamento_id`
  const joinRelatorio = table === 'contas_areceber'
    ? " LEFT JOIN relatorio_despesa_viagem rv ON rv.id = cr.origem_id AND UPPER(COALESCE(cr.origem_tipo, '')) = 'RELATORIO_DESPESA_VIAGEM'"
    : ''
  const joinsCotista = table === 'contas_areceber'
    ? ' LEFT JOIN cotista_aeronave ca ON ca.id = cr.cotista_id LEFT JOIN cliente cl ON cl.id = ca.cliente_id LEFT JOIN hold_socios hs ON hs.id = ca.socio_id'
    : ''
  const nomeCotista = table === 'contas_areceber'
    ? "COALESCE(NULLIF(TRIM(cl.razao_social), ''), NULLIF(TRIM(hs.nome), ''), NULLIF(TRIM(ca.codigo_cliente), '')) AS cotista_nome"
    : 'NULL AS cotista_nome'
  const joinsAeronave = table === 'contas_areceber' ? ' LEFT JOIN aeronave a ON a.id = COALESCE(cr.aeronave_id, l.aeronave_id)' : ''
  const matriculaAeronave = table === 'contas_areceber' ? 'a.matricula_registro AS aeronave_matricula' : 'NULL AS aeronave_matricula'
  const holdingRecebivel = `COALESCE(${holdingLancamento}, mh.holding_id, hs.holding_id)`
  const joinsHolding = table === 'contas_areceber' ? ` LEFT JOIN movimentos_holding mh ON mh.id = cr.movimentos_id LEFT JOIN holdings hl ON hl.id = ${holdingRecebivel}` : ''
  const nomeHolding = table === 'contas_areceber' ? `${holdingRecebivel} AS holding_id, hl.nome AS holding_nome` : 'NULL AS holding_id, NULL AS holding_nome'
  const joinsColaborador = table === 'contas_apagar' ? ' LEFT JOIN user_profiles up_colaborador ON up_colaborador.id = cp.colaborador_id' : ''
  const nomeColaborador = table === 'contas_apagar'
    ? "COALESCE(NULLIF(TRIM(up_colaborador.nome_exibicao), ''), NULLIF(TRIM(up_colaborador.nome_completo), ''), NULLIF(TRIM(up_colaborador.email), '')) AS colaborador_nome"
    : 'NULL AS colaborador_nome'
  if (table === 'contas_apagar') {
    filtros.push("(cp.movimentos_id IS NULL OR (NOT EXISTS (SELECT 1 FROM contas_areceber receita_holding WHERE receita_holding.movimentos_id = cp.movimentos_id) AND EXISTS (SELECT 1 FROM movimentos_holding movimento JOIN contas_bancarias banco ON banco.id = movimento.conta_bancaria_id WHERE movimento.id = cp.movimentos_id AND UPPER(banco.tipo_caixa) = 'SHARE' AND UPPER(movimento.status) = 'PAGO')))")
    filtros.push("((l.id IS NULL AND mh.id IS NULL) OR UPPER(COALESCE(l.fluxo, mh.fluxo, 'SAIDA')) IN ('SAIDA', 'DESPESA', 'SAIDA REEMBOLSO'))")
    filtros.push("COALESCE(UPPER(l.tipo_caixa), UPPER(mh.tipo_caixa), 'SHARE') = 'SHARE'")
    filtros.push("UPPER(COALESCE(cp.origem_tipo, '')) <> 'RELATORIO_DESPESA_VIAGEM'")
    if (incluirReembolsos) {
      filtros.push("NULLIF(TRIM(cp.colaborador_id), '') IS NULL")
    } else {
      filtros.push('COALESCE(l.reembolsavel, mh.reembolsavel, 0) = 0')
      filtros.push("UPPER(COALESCE(cp.categoria_nome, '')) NOT LIKE '%REEMBOLS%'")
    }
  }
  if (movimentoHoldingId && table === 'contas_areceber') {
    filtros.push("cr.movimentos_id = ? AND UPPER(COALESCE(cr.status, '')) <> 'CANCELADO'")
    params.push(movimentoHoldingId)
  }
  if (table === 'contas_areceber') filtros.push("(l.id IS NULL OR UPPER(COALESCE(l.fluxo, 'ENTRADA')) IN ('ENTRADA', 'RECEITA', 'ENTRADA REEMBOLSO'))")
  if (status) { filtros.push(`CASE WHEN UPPER(COALESCE(l.status, '')) = 'CANCELADO' THEN 'CANCELADO' ELSE ${alias}.status END = ?`); params.push(status) }
  if (cotistaId && table === 'contas_areceber') { filtros.push(`${alias}.cotista_id = ?`); params.push(cotistaId) }
  if (fornecedorId && table === 'contas_apagar') { filtros.push(`${alias}.fornecedor_id = ?`); params.push(fornecedorId) }
  if (vencidasAte) { filtros.push(`date(${alias}.data_vencimento) <= date(?)`); params.push(vencidasAte) }
  const urlRelatorio = table === 'contas_areceber'
    ? "COALESCE(NULLIF(rv.pdf_url, ''), CASE WHEN NULLIF(rv.pdf_path, '') IS NOT NULL THEN '/api/financeiro/relatorios-despesa-viagem/' || cr.origem_id || '/pdf' END) AS relatorio_pdf_url"
    : 'NULL AS relatorio_pdf_url'
  const anexosLancamento = await colunaAnexosLancamento(c.env.SHARE_DB)
  const rows = await listarTodos(c.env.SHARE_DB, `SELECT ${alias}.*, l.status AS lancamento_status, ${idLancamento}, ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['tipo_caixa'], 'lancamento_tipo_caixa')}, ${detalhesLancamento}, ${detalhesPrincipais}, ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['periodicidade'], 'lancamento_periodicidade')}, ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['data_emissao', 'data'], 'lancamento_data_emissao')}, ${['numero_nf', 'numero_recibo', 'numero_doc', 'numero_demonstrativo', 'url_demonstrativo', 'url_nf', 'url_recibo', 'url_boleto', 'url_doc'].map(campo => selecionarColunaOpcional(schema, 'lancamentos', 'l', [campo], campo)).join(', ')}, ${anexosLancamento}, l.origem_tipo AS lancamento_origem_tipo, l.origem_id AS lancamento_origem_id, ${urlRelatorio}, ${nomeCotista}, ${matriculaAeronave}, ${nomeHolding}, ${nomeColaborador} FROM ${table} ${alias}${origem}${joinRelatorio}${joinsCotista}${joinsAeronave}${joinsHolding}${joinsColaborador}${filtros.length ? ` WHERE ${filtros.join(' AND ')}` : ''} ORDER BY date(${alias}.data_vencimento) ASC, ${alias}.criado_em DESC, ${alias}.id DESC`, ...params)
  const mapped = (await documentosRelatorio(c.env.SHARE_DB, await enriquecerFornecedores(c.env.SHARE_DB, rows))).map(mapConta)
  if (table !== 'contas_areceber') return mapped

  const resolved = await resolveReceivableAllocations(c.env.SHARE_DB, rows)
  const rateioIds = [...new Set([...resolved.values()].flatMap((allocation) => allocation.rateios.map((rateio) => String(rateio.cotista_id ?? '')).filter(Boolean)))]
  const rateioNomes = new Map<string, string>()
  for (let i = 0; i < rateioIds.length; i += 80) {
    const parte = rateioIds.slice(i, i + 80)
    const nomes = await listar(c.env.SHARE_DB, `SELECT ca.id, COALESCE(NULLIF(TRIM(cl.razao_social), ''), NULLIF(TRIM(hs.nome), ''), NULLIF(TRIM(ca.codigo_cliente), '')) AS nome FROM cotista_aeronave ca LEFT JOIN cliente cl ON cl.id = ca.cliente_id LEFT JOIN hold_socios hs ON hs.id = ca.socio_id WHERE ca.id IN (${parte.map(() => '?').join(',')})`, ...parte)
    for (const row of nomes) if (row.id && row.nome) rateioNomes.set(String(row.id), String(row.nome))
  }
  const origensPorId = new Map(rows.map(row => [String(row.id), String(row.origem_tipo ?? '').toUpperCase()]))
  return mapped.map(conta => {
    const allocation = resolved.get(String(conta.id))
    const origemConta = origensPorId.get(String(conta.id)) ?? ''
    const recebimentoDiretoRelatorio = origemConta === 'RELATORIO_DESPESA_VIAGEM'
      && Boolean(allocation?.shareLancamentoId)
      && allocation?.rateios.length === 0
    const fonteLancamento = Boolean(recebimentoDiretoRelatorio || (conta.lancamentoId && conta.tipoCaixa === 'SHARE' && !conta.cotistaId && !allocation?.rateios.length && ['RECEITA', 'DESPESA', 'ENTRADA_AVULSA'].includes(origemConta)))
    return {
      ...conta,
      ...(recebimentoDiretoRelatorio ? { lancamentoId: allocation!.shareLancamentoId, tipoCaixa: 'SHARE' } : {}),
      fonteLancamento,
      origemTipo: origemConta,
      rateios: (allocation?.rateios || []).map((rateio) => ({ ...rateio, cotista_nome: rateio.cotista_id ? rateioNomes.get(String(rateio.cotista_id)) ?? null : null })),
      conciliacaoErro: fonteLancamento ? null : allocation?.erro || (allocation?.rateios.length ? null : 'Obrigação sem rateio vinculado.'),
    }
  })
}

contasRoutes.get('/contas-apagar', async (c) => {
  try { return c.json(await consultarContas(c, 'contas_apagar')) } catch (error) { return errorResponse(c, error) }
})

contasRoutes.post('/contas-apagar', async (c) => {
  try {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
    const valorCentavos = Math.round(Number(body.valor_centavos ?? Number(body.valor ?? 0) * 100))
    const descricao = String(body.descricao ?? '').trim()
    const dataEmissao = String(body.data_emissao ?? body.data ?? new Date().toISOString().slice(0, 10)).trim()
    const dataVencimento = String(body.data_vencimento ?? body.vencimento ?? dataEmissao).trim()
    if (!descricao || !Number.isInteger(valorCentavos) || valorCentavos <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(dataEmissao) || !/^\d{4}-\d{2}-\d{2}$/.test(dataVencimento)) {
      return c.json({ error: 'descricao, valor e datas_validos_sao_obrigatorios' }, 400)
    }
    const result = await createExpense(c.env.SHARE_DB, {
      ...body,
      idempotency_key: body.idempotency_key ?? body.idempotencyKey ?? `conta-apagar:${crypto.randomUUID()}`,
      valor_centavos: valorCentavos,
      descricao,
      data: dataEmissao,
      data_vencimento: dataVencimento,
      tipo_caixa: 'SHARE',
      pago_diretamente: false,
      reembolsavel: false,
      origem_tipo_conta: String(body.origem_tipo_conta ?? 'DESPESA'),
    }, c.get('userId') || null, { internal: true })
    return c.json(result, result.idempotent ? 200 : 201)
  } catch (error) { return errorResponse(c, error) }
})

contasRoutes.get('/contas-areceber', async (c) => {
  try { return c.json(await consultarContas(c, 'contas_areceber')) } catch (error) { return errorResponse(c, error) }
})
