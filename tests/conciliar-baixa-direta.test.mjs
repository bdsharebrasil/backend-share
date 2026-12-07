import test from 'node:test'
import assert from 'node:assert/strict'
import { planejarConciliacaoDireta as planejar } from '../src/financeiro/conciliarBaixaDireta.ts'
const pai={id:'pneu',tipo_caixa:'CLIENTE',fluxo:'SAIDA',status:'PAGO',pago_diretamente:1,reembolsavel:0,valor_centavos:194023,data_pagamento:'2026-10-15'}
const linha=(id,cotista,valor,pago,evento={})=>({id,cotista_id:cotista,valor_rateado_centavos:valor,valor_total_centavos:194023,valor_pago_real_centavos:pago,status:'PAGO_DIRETAMENTE',pago_diretamente:1,pago_por:'c',data_pagamento:'2026-10-15',baixas_json:JSON.stringify([{id:'p-'+id,rateio_id:id,status:'CONFIRMADO',tipo_pagador:'COTISTA',pagador_cotista_id:'c',valor_centavos:194023,data_pagamento:'2026-10-15',...evento}])})
test('PR-MDL: concilia apenas aplicações duplicadas, mantendo CARVALIMA como pagadora',()=>{
 const rows=[linha('r1','c',122972,194023),linha('r2','w',71051,0)]
 const original=structuredClone(rows)
 const p=planejar(pai,rows)
 assert.equal(p.totalCentavos,194023)
 assert.equal(p.historicoCentavos,388046)
 assert.deepEqual(p.parcelas.map(r=>r.valorCentavos),[122972,71051])
 assert.equal(p.pagadorId,'c')
 assert.deepEqual(rows,original)
})
test('não concilia pagamentos corretos, parciais, contas vinculadas ou pagadores distintos',()=>{
 for(const rows of [
  [linha('r1','c',122972,122972,{valor_centavos:122972}),linha('r2','w',71051,71051,{valor_centavos:71051})],
  [linha('r1','c',122972,194023),linha('r2','w',71051,0,{conta_receber_id:'conta'})],
  [linha('r1','c',122972,194023),linha('r2','w',71051,0,{pagador_cotista_id:'w'})],
  [linha('r1','c',194023,194023),linha('r2','w',194023,0)],
 ]) assert.throws(()=>planejar(pai,rows),/conciliacao_direta_nao_aplicavel/)
})
