import assert from 'node:assert/strict'
import { test } from 'node:test'
import { distribuirCentavos, calcularBalancoMensal } from '../src/financeiro/balancoMensal.ts'

const participantes = [{id:'C',nome:'CARVALIMA',dominio:'CLIENTES'},{id:'W',nome:'WATT',dominio:'CLIENTES'}]
const despesas = [
 ['122',719000,100,0,'C','2026-10-13'],
 ['123',719000,0,100,'W','2026-10-07'],
 ['3795',194023,63.38,36.62,'C','2026-10-15'],
 ['671',300000,50,50,'C','2026-10-12'],
 ['672',300000,50,50,'W','2026-10-12'],
 ['DECEA',98960,100,0,'C','2026-10-20'],
 ['INFRAERO',29762,100,0,'C','2026-10-19'],
 ['131',178000,100,0,'C','2026-10-20'],
 ['39198',464940,100,0,'C','2026-11-03'],
 ['61906',57000,50,50,'W','2026-11-27'],
]
test('PR-MDL outubro: custo por competência, pagamento até o corte, acerto por beneficiário',()=>{
 const rateios=[],pagamentos=[]
 for(const [doc,total,c,w,pagador,data] of despesas){
  const partes=distribuirCentavos(total,[c,w])
  for(const [i,valor] of partes.entries()){
   if(!valor)continue
   const participanteId=i===0?'C':'W', id=doc+':'+participanteId
   rateios.push({id,participanteId,dominio:'CLIENTES',origemChave:'LANCAMENTO:'+doc,competencia:'2026-10-01',categoria:'CUSTO',descricao:doc,tipo:'FIXO',devido:valor,pagoReal:valor,pagadorId:pagador,direto:true,dataPagamento:data,status:'PAGO'})
   pagamentos.push({id:'pag:'+id,rateioId:id,pagadorId:pagador,valor,data,status:'CONFIRMADO',tipoPagador:'COTISTA'})
  }
 }
 const outubro=calcularBalancoMensal(participantes,rateios,pagamentos,[],'2026-10-01','2026-10-31')
 assert.equal(outubro.custoTotalCentavos,3060685)
 assert.equal(outubro.pagoPessoalCentavos,2538745)
 assert.deepEqual(outubro.compensacoes,[{deId:'W',paraId:'C',valorCentavos:71051}])
 const quitado=calcularBalancoMensal(participantes,rateios,pagamentos,[],'2026-10-01','2026-12-07')
 assert.equal(quitado.custoTotalCentavos,3060685)
 assert.equal(quitado.pagoPessoalCentavos,3060685)
 assert.deepEqual(quitado.compensacoes,[{deId:'W',paraId:'C',valorCentavos:42551}])
 assert.equal(quitado.saldos.find(s=>s.id==='C').devidoCentavos,1942134)
 assert.equal(quitado.saldos.find(s=>s.id==='W').devidoCentavos,1118551)
})
