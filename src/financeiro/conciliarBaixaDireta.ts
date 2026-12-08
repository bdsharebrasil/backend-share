import { commitSettlement, readSettlementRevision, settlementRevisionStatement } from './FinanceiroKernel'
type Row = Record<string, unknown>
const upper = (v: unknown) => String(v ?? '').toUpperCase()
const fail = (code: string): never => { throw new Error(code) }

/** Only the known corruption pattern: one full direct payment copied to every allocation.
 * Never treats an actual overpayment, multiple installments or another payer as a duplicate by default.
 * The operator must confirm against the original proof of payment.
 */
export function planejarConciliacaoDireta(pai: Row, rows: Row[]) {
  const total = Number(pai.valor_centavos)
  if (upper(pai.tipo_caixa) !== 'CLIENTE' || upper(pai.fluxo) !== 'SAIDA' || upper(pai.status) !== 'PAGO'
      || Number(pai.pago_diretamente) !== 1 || Number(pai.reembolsavel || 0) !== 0
      || !Number.isSafeInteger(total) || total <= 0 || rows.length < 2
      || new Set(rows.map(r => String(r.cotista_id))).size !== rows.length) fail('conciliacao_direta_nao_aplicavel')
  const parcelas = rows.map(r => {
    const valor = Number(r.valor_rateado_centavos)
    const eventos = JSON.parse(String(r.baixas_json || '[]')) as Row[]
    const e = eventos[0]
    if (!Number.isSafeInteger(valor) || valor <= 0 || Number(r.valor_total_centavos) !== total
      || upper(r.status) !== 'PAGO_DIRETAMENTE' || Number(r.pago_diretamente) !== 1
      || eventos.length !== 1 || !e || upper(e.status) !== 'CONFIRMADO' || e.aprovada_em
      || upper(e.tipo_pagador) !== 'COTISTA' || !e.pagador_cotista_id || e.pagador_cotista_id !== r.pago_por
      || e.rateio_id !== r.id || e.conta_receber_id || e.conta_bancaria_id || e.pagador_holding_id
      || Number(e.valor_centavos) !== total || e.data_pagamento !== r.data_pagamento || e.data_pagamento !== pai.data_pagamento)
      fail('conciliacao_direta_nao_aplicavel')
    return { id: String(r.id), cotistaId: String(r.cotista_id), valorCentavos: valor, pagoRegistradoCentavos: Number(r.valor_pago_real_centavos || 0), historicoCentavos: Number(e.valor_centavos), pagadorId: String(e.pagador_cotista_id), dataPagamento: String(e.data_pagamento), evento: e }
  })
  if (parcelas.reduce((s,p)=>s+p.valorCentavos,0) !== total
    || new Set(parcelas.map(p=>p.pagadorId)).size !== 1
    || new Set(parcelas.map(p=>String(p.evento.id))).size !== parcelas.length
    || new Set(parcelas.map(p=>String(p.evento.comprovante_url ?? '')).filter(Boolean)).size > 1
    || !rows.some(r=>r.cotista_id===parcelas[0].pagadorId)) fail('conciliacao_direta_nao_aplicavel')
  return { totalCentavos: total, historicoCentavos: parcelas.reduce((s,p)=>s+p.historicoCentavos,0), pagadorId: parcelas[0].pagadorId, dataPagamento: parcelas[0].dataPagamento, parcelas }
}
const semVinculos = `NOT EXISTS (SELECT 1 FROM contas_areceber WHERE lancamentos_id=l.id AND COALESCE(status,'')<>'CANCELADO')
  AND NOT EXISTS (SELECT 1 FROM contas_apagar WHERE lancamentos_id=l.id AND COALESCE(status,'')<>'CANCELADO')
  AND NOT EXISTS (SELECT 1 FROM reembolsos WHERE lancamento_cliente_id=l.id OR lancamento_origem_id=l.id)`
async function carregar(db: D1Database,id:string) {
  const chave='direto:'+id
  const revisao=await readSettlementRevision(db,chave)
  const pai=await db.prepare(`SELECT l.* FROM lancamentos l WHERE l.id=? AND ${semVinculos}`).bind(id).first<Row>()
  if (!pai) return fail('conciliacao_direta_nao_aplicavel')
  const rows=(await db.prepare("SELECT * FROM rateio_despesas WHERE lancamento_id=? AND UPPER(COALESCE(status,''))<>'CANCELADO' ORDER BY id").bind(id).all<Row>()).results ?? []
  const plano=planejarConciliacaoDireta(pai,rows)
  const snapshot=JSON.stringify([revisao,pai.id,pai.valor_centavos,pai.status,pai.data_pagamento,pai.pago_diretamente,rows.map(r=>[r.id,r.cotista_id,r.pago_por,r.valor_rateado_centavos,r.valor_total_centavos,r.valor_pago_real_centavos,r.status,r.data_pagamento,r.pago_diretamente,r.baixas_json])])
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(snapshot))
  const token=Array.from(new Uint8Array(hash)).map(n=>n.toString(16).padStart(2,'0')).join('')
  return { pai,rows,plano,token,revisao,chave }
}
export async function consultarConciliacaoDireta(db:D1Database,id:string) {
  const {plano,token}=await carregar(db,id)
  return {...plano,token,parcelas:plano.parcelas.map(({evento,...p})=>p)}
}
export async function confirmarConciliacaoDireta(db:D1Database,id:string,body:Row,userId:string) {
  const motivo = typeof body.motivo === 'string' ? body.motivo.trim() : ''
  if (body.confirmado !== true || motivo.length < 5) fail('confirme_comprovante_e_informe_motivo')
  const {pai,rows,plano,token,revisao,chave}=await carregar(db,id)
  if (body.token !== token || body.valor_pago_centavos !== plano.totalCentavos || body.pagador_id !== plano.pagadorId) fail('conciliacao_dados_alterados')
  const statements:D1PreparedStatement[]=[settlementRevisionStatement(db,chave,revisao)]
  // All audit inserts (NOT NULL guard) precede writes. Any concurrent modification aborts entire batch.
  for (const r of rows) {
    const p=plano.parcelas.find(x=>x.id===r.id)!
    statements.push(db.prepare(`INSERT INTO auditoria_financeira
      (id,entidade,entidade_id,operacao,valor_anterior_centavos,valor_novo_centavos,usuario_id,motivo,idempotency_key)
      VALUES (CASE WHEN EXISTS (SELECT 1 FROM rateio_despesas r JOIN lancamentos l ON l.id=r.lancamento_id
        WHERE r.id=? AND r.lancamento_id=? AND r.cotista_id=? AND r.pago_por=? AND r.valor_rateado_centavos=? AND r.valor_total_centavos=?
        AND r.valor_pago_real_centavos IS ? AND r.status=? AND r.data_pagamento=? AND r.pago_diretamente=1 AND r.baixas_json=?
        AND l.valor_centavos=? AND l.status='PAGO' AND l.tipo_caixa='CLIENTE' AND l.fluxo='SAIDA' AND l.pago_diretamente=1 AND COALESCE(l.reembolsavel,0)=0
        AND l.data_pagamento=? AND ${semVinculos}
        AND (SELECT COUNT(*) FROM rateio_despesas WHERE lancamento_id=l.id AND UPPER(COALESCE(status,''))<>'CANCELADO')=?)
        THEN ? ELSE NULL END,'rateio_despesas',?,'CONCILIACAO_BAIXA_DUPLICADA',?,?,?,?,?)`)
      .bind(r.id,id,r.cotista_id,r.pago_por,r.valor_rateado_centavos,r.valor_total_centavos,r.valor_pago_real_centavos,r.status,r.data_pagamento,r.baixas_json,pai.valor_centavos,pai.data_pagamento,rows.length,
        crypto.randomUUID(),r.id,p.historicoCentavos,p.valorCentavos,userId,
        JSON.stringify({motivo,baixas_anteriores:JSON.parse(String(r.baixas_json)),valor_pago_anterior:r.valor_pago_real_centavos}), 'CONCILIACAO:'+token+':'+r.id))
  }
  for (const p of plano.parcelas) statements.push(db.prepare(`UPDATE rateio_despesas SET valor_pago_real_centavos=?,
    baixas_json=json_set(baixas_json,'$[0].valor_centavos',?), atualizado_em=CURRENT_TIMESTAMP WHERE id=?`).bind(p.valorCentavos,p.valorCentavos,p.id))
  await commitSettlement(db,statements)
  return {ok:true,valor_pago_centavos:plano.totalCentavos,parcelas:plano.parcelas.map(({evento,...p})=>({...p,historicoCentavos:p.valorCentavos,pagoRegistradoCentavos:p.valorCentavos}))}
}
