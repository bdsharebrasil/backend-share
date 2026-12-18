import { FinanceError, insertStatement, loadSchema, chaveBaixaDiretaHolding, commitSettlement, nomeResponsavelFinanceiro, readSettlementRevision, responsavelBaixaDireta, settlementRevisionStatement } from './FinanceiroKernel'
import { mensagemFinanceiraStatements } from './financeiroNotifications'
import { usuarioPodeGerenciarFinanceiro } from './financeiroAuth'

type Row = Record<string, unknown>
type Database = D1Database

const isoDate = (value: unknown): value is string => {
  const date = String(value ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const parsed = new Date(`${date}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}
const movimentoEhEntrada = (fluxo: unknown) => ['ENTRADA', 'APORTE', 'ESTORNO', 'REEMBOLSO'].includes(String(fluxo ?? '').toUpperCase())
const fail = (message: string, code: string, status = 400): never => { throw new FinanceError(message, code, status) }

export async function baixarMovimentoHolding(db: Database, movimentoId: string, body: Row, userId: string): Promise<Row> {
  if (!await usuarioPodeGerenciarFinanceiro(db, userId)) fail('Usuário sem permissão para operações financeiras', 'caixa_share_nao_autorizado', 403)
  const dataPagamento = String(body.data_pagamento ?? '').trim()
  const bancoId = String(body.conta_bancaria_id ?? '').trim()
  const caixaOrigem = String(body.caixa_origem ?? 'HOLDING').trim().toUpperCase()
  const marcouPagamentoDireto = body.pago_diretamente === true || Number(body.pago_diretamente) === 1
  const pagamentoDireto = caixaOrigem === 'HOLDING' && marcouPagamentoDireto
  if (!['SHARE', 'HOLDING'].includes(caixaOrigem)) fail('Origem do caixa inválida', 'caixa_origem_invalido')
  if (caixaOrigem === 'SHARE' && marcouPagamentoDireto) fail('Pagamento direto só está disponível no caixa Holding', 'pagamento_direto_so_disponivel_no_caixa_holding')
  if (!isoDate(dataPagamento) || (!bancoId && !pagamentoDireto)) fail('Data e conta bancária são obrigatórias', 'data_e_conta_bancaria_obrigatorias')
  const schema = await loadSchema(db)
  const registradoPor = pagamentoDireto
    ? await responsavelBaixaDireta(db, userId)
    : await nomeResponsavelFinanceiro(db, userId)
  const registraMovimento = Boolean(schema.get('movimentos_holding')?.has('registrado_por'))
  const chaveRevisao = chaveBaixaDiretaHolding(movimentoId)
  const usaRevisao = Boolean(schema.get('financeiro_baixa_revisoes')?.has('chave'))
  const revisao = usaRevisao ? await readSettlementRevision(db, chaveRevisao) : 0
  const movimento = await db.prepare("SELECT * FROM movimentos_holding WHERE id = ? AND tipo_caixa = 'HOLD'").bind(movimentoId).first<Row>()
  if (!movimento) return fail('Movimento Holding não encontrado', 'movimento_holding_nao_encontrado', 404)
  if (movimentoId.startsWith('relatorio-holding-reembolso:') && (caixaOrigem !== 'HOLDING' || pagamentoDireto)) {
    fail('Reembolso de tripulante exige conta da Holding', 'reembolso_tripulante_exige_conta_da_holding')
  }
  const receitaShare = await db.prepare("SELECT id FROM contas_areceber WHERE movimentos_id = ? AND UPPER(status) <> 'CANCELADO' LIMIT 1").bind(movimentoId).first<{ id: string }>()
  if (receitaShare && caixaOrigem !== 'SHARE') fail('Este pagamento está vinculado a uma receita da Share. Registre o recebimento vinculado para conciliar os dois caixas.', 'movimento_vinculado_a_receita_share', 409)
  const entrada = movimentoEhEntrada(movimento.fluxo)
  if (pagamentoDireto && entrada) fail('Pagamento direto só é permitido para saída', 'pagamento_direto_apenas_para_saida')
  const statusFinal = entrada ? 'RECEBIDO' : 'PAGO'
  if (String(movimento.status).toUpperCase() === statusFinal) return { ...movimento, idempotent: true }
  if (['PAGO', 'RECEBIDO', 'CANCELADO'].includes(String(movimento.status).toUpperCase())) fail('Movimento Holding já baixado ou cancelado', 'movimento_holding_ja_baixado_ou_cancelado', 409)
  const baixaIndividual = await db.prepare(`SELECT 1 FROM rateio_hold WHERE movimento_id = ? AND pago_diretamente = 1
    AND COALESCE(valor_pago_real_centavos, 0) > 0 AND UPPER(COALESCE(status, '')) <> 'CANCELADO' LIMIT 1`).bind(movimentoId).first()
  if (baixaIndividual) fail('Há pagamentos diretos individuais neste movimento. Confira o saldo por cotista no Fechamento Balanço.', 'baixas_individuais_existentes', 409)
  const conta = pagamentoDireto ? null : await db.prepare('SELECT id, tipo_caixa, holding_id FROM contas_bancarias WHERE id = ? AND ativo = 1 LIMIT 1').bind(bancoId).first<{ id: string; tipo_caixa: string; holding_id: string | null }>()
  const contaValida = caixaOrigem === 'SHARE'
    ? String(conta?.tipo_caixa ?? '').toUpperCase() === 'SHARE'
    : ['HOLDING', 'HOLD'].includes(String(conta?.tipo_caixa ?? '').toUpperCase()) && conta?.holding_id === movimento.holding_id
  if (!pagamentoDireto && !contaValida) fail(caixaOrigem === 'SHARE' ? 'Conta bancária Share inválida' : 'Conta bancária Holding inválida', caixaOrigem === 'SHARE' ? 'conta_bancaria_share_invalida' : 'conta_bancaria_holding_invalida')
  const envio = await db.prepare('SELECT id, criado_por, descricao FROM envio_despesas WHERE movimentos_holding_id = ? OR movimentacao_id = ? LIMIT 1').bind(movimentoId, movimentoId).first<Row>()
  const reembolsoShare = !entrada && caixaOrigem === 'SHARE' ? { lancamentoId: crypto.randomUUID(), contaReceberId: crypto.randomUUID() } : null
  const statements: D1PreparedStatement[] = [
    ...(usaRevisao ? [settlementRevisionStatement(db, chaveRevisao, revisao)] : []),
    db.prepare(`UPDATE movimentos_holding SET status = ?, data_pagamento = ?, conta_bancaria_id = ?, pago_diretamente = ?, forma_pagamento = ?, comprovante_url = COALESCE(?, comprovante_url)${registraMovimento ? ', registrado_por = COALESCE(?, registrado_por)' : ''}, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(statusFinal, dataPagamento, pagamentoDireto ? null : bancoId, pagamentoDireto ? 1 : 0, body.forma_pagamento ?? null,
        body.comprovante_url ?? null, ...(registraMovimento ? [registradoPor] : []), movimentoId),
    db.prepare("UPDATE rateio_hold SET status = ?, data_pagamento = ?, valor_pago_real_centavos = valor_rateado_centavos, pago_diretamente = ?, registrado_por = COALESCE(?, registrado_por), atualizado_em = CURRENT_TIMESTAMP WHERE movimento_id = ? AND status <> 'CANCELADO'")
      .bind(entrada || caixaOrigem !== 'SHARE' ? statusFinal : 'PAGO', dataPagamento, pagamentoDireto ? 1 : 0, registradoPor, movimentoId),
    ...(!entrada ? [db.prepare("UPDATE contas_apagar SET status = 'PAGO', data_pagamento = ?, banco_pagamento = ?, comprovante_pagamento_url = COALESCE(?, comprovante_pagamento_url), atualizado_em = CURRENT_TIMESTAMP WHERE movimentos_id = ? AND UPPER(status) NOT IN ('PAGO', 'CANCELADO')")
      .bind(dataPagamento, pagamentoDireto ? null : bancoId, body.comprovante_url ?? null, movimentoId)] : []),
    ...(envio ? [
      db.prepare("UPDATE envio_despesas SET status = 'CONCLUIDO', atualizado_em = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('CONVERTIDO', 'APROVADO')").bind(envio.id),
      ...mensagemFinanceiraStatements(db, String(envio.criado_por ?? '') || null, userId || null, entrada ? 'Recebimento Holding registrado' : 'Solicitação Holding concluída', `${entrada ? 'O recebimento' : 'O pagamento'} do movimento “${String(envio.descricao ?? 'Movimento Holding')}” foi registrado em ${dataPagamento}.`),
    ] : []),
    ...(reembolsoShare ? [
      insertStatement(db, schema, 'lancamentos', {
        id: reembolsoShare.lancamentoId, escopo_financeiro: 'FINANCEIRO', aeronave_id: movimento.aeronave_id ?? null,
        descricao: `Reembolso à Share — ${String(movimento.descricao ?? 'Despesa da holding')}`,
        categoria_nome: 'REEMBOLSOS ENTRADAS', grupo_categoria: 'REEMBOLSOS ENTRADAS', fluxo: 'ENTRADA', tipo_caixa: 'SHARE',
        valor_centavos: Number(movimento.valor_centavos), status: 'EM_ABERTO', data_emissao: dataPagamento, data_vencimento: dataPagamento,
        origem_tipo: 'REEMBOLSO_HOLDING', origem_id: movimentoId, idempotency_key: `BAIXA-HOLDING-SHARE:${movimentoId}`, criado_por: userId || null,
      }, ['id', 'descricao', 'fluxo', 'tipo_caixa', 'valor_centavos']),
      insertStatement(db, schema, 'contas_areceber', {
        id: reembolsoShare.contaReceberId, data_vencimento: dataPagamento, valor_centavos: Number(movimento.valor_centavos),
        descricao: `Reembolso à Share — ${String(movimento.descricao ?? 'Despesa da holding')}`, categoria_nome: 'REEMBOLSOS ENTRADAS',
        aeronave_id: movimento.aeronave_id ?? null, lancamentos_id: reembolsoShare.lancamentoId, movimentos_id: movimentoId,
        origem_tipo: 'REEMBOLSO_HOLDING', origem_id: movimentoId, idempotency_key: `BAIXA-HOLDING-SHARE:${movimentoId}`,
        criado_por: userId || null, status: 'EM_ABERTO',
      }, ['id', 'valor_centavos']),
    ] : []),
  ]
  await commitSettlement(db, statements)
  const updated = await db.prepare('SELECT * FROM movimentos_holding WHERE id = ? LIMIT 1').bind(movimentoId).first<Row>()
  return { ...(updated ?? { id: movimentoId }), idempotent: false }
}
