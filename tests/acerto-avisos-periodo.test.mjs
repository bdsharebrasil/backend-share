import test from 'node:test'
import assert from 'node:assert/strict'
import { calcularBalancoMensal, simularProximaDespesa } from '../src/financeiro/balancoMensal.ts'

const participantes = [{ id: 'c', nome: 'CARVALIMA', dominio: 'CLIENTES' }, { id: 'w', nome: 'WATT', dominio: 'CLIENTES' }]
const linha = (id, participanteId, devido, pagoReal, extra={}) => ({
 id, participanteId, devido, pagoReal, dominio:'CLIENTES', origemChave:'LANCAMENTO:pneu', competencia:'2026-10-01',
 descricao:'COMPRA DE PNEU E CAMARA DE AR', categoria:'MANUTENÇÃO', tipo:'VARIAVEL_POR_VOO', pagadorId:'c', direto:true,
 dataPagamento:'2026-10-15', status:'PAGO_DIRETAMENTE', ...extra
})
const evento = (id,rateioId,valor) => ({id,rateioId,valor,pagadorId:'c',tipoPagador:'COTISTA',data:'2026-10-15',status:'CONFIRMADO'})
const apurar = (rs,ps,meses=['2026-10']) => calcularBalancoMensal(participantes,rs,ps,[],'2026-08-01','2026-10-31',meses)
const rs=[linha('r-c','c',122972,194023),linha('r-w','w',71051,0)]
const ps=[evento('p-c','r-c',194023),evento('p-w','r-w',194023)]
const agosto=[linha('ago-1','c',279000,0,{origemChave:'LANCAMENTO:abastecimento',competencia:'2026-08-21',status:'EM_ABERTO'}),linha('ago-2','c',279000,0,{origemChave:'LANCAMENTO:abastecimento',competencia:'2026-08-21',status:'EM_ABERTO'})]
test('histórico duplicado do pneu não infla pagamento ou bloqueia acerto',()=>{
 const r=apurar([...rs,...agosto],ps)
 assert.equal(r.custoTotalCentavos,194023)
 assert.equal(r.pagoPessoalCentavos,194023)
 assert.ok(r.avisos.some(a=>a.includes('Parcelas divergem')))
 assert.deepEqual(r.compensacoes,[{deId:'w',paraId:'c',valorCentavos:71051}])
 assert.equal(r.despesas[0].excessoCentavos,0)
 assert.ok(apurar([...rs,...agosto],ps,['2026-08']).avisos.some(a=>a.includes('Mesma despesa repetida')))
 assert.throws(()=>simularProximaDespesa(r,10000,[{id:'c',peso:50},{id:'w',peso:50}]),/Concilie/)
})
test('histórico vazio, divergente, estornado ou com outro pagador não altera o estado atual',()=>{
 const esperado=apurar(rs,[])
 for(const eventos of [ps,[evento('p-c','r-c',122972),evento('p-w','r-w',71051)], [{...ps[0],pagadorId:'w',status:'ESTORNADO'}]]) {
  const atual=apurar(rs,eventos)
  assert.deepEqual(atual.saldos,esperado.saldos)
  assert.deepEqual(atual.compensacoes,esperado.compensacoes)
  assert.equal(atual.pagoPessoalCentavos,esperado.pagoPessoalCentavos)
  assert.equal(atual.avisos.some(a=>a.includes('Parcelas divergem')),eventos[0].status!=='ESTORNADO')
 }
})
test('zero atual nunca recupera valor de uma baixa antiga',()=>{
 const r=apurar(rs.map(x=>({...x,pagoReal:0,status:'EM_ABERTO'})),ps)
 assert.equal(r.pagoPessoalCentavos,0)
 assert.deepEqual(r.compensacoes,[])
 assert.ok(r.avisos.some(a=>a.includes('Parcelas divergem')))
})
test('novo pagador registrado prevalece sobre pagador antigo',()=>{
 const r=apurar([linha('r-c','c',122972,0,{pagadorId:'w'}),linha('r-w','w',71051,194023,{pagadorId:'w'})],ps)
 assert.equal(r.pagoPessoalCentavos,194023)
 assert.deepEqual(r.compensacoes,[{deId:'c',paraId:'w',valorCentavos:122972}])
 assert.ok(r.avisos.some(a=>a.includes('Parcelas divergem')))
})
test('excesso verdadeiro no valor atual permanece sinalizado',()=>{
 const r=apurar([linha('r-c','c',122972,194023),linha('r-w','w',71051,194023)],ps)
 assert.equal(r.pagoPessoalCentavos,388046)
 assert.ok(r.avisos.some(a=>a.includes('Pagamento supera o custo')))
 assert.throws(()=>simularProximaDespesa(r,10000,[{id:'c',peso:50},{id:'w',peso:50}]),/Concilie/)
 
})
test('data do pagamento atual determina o corte, não a data do histórico',()=>{
 const r=apurar([linha('r-c','c',122972,122972),linha('r-w','w',71051,71051,{dataPagamento:'2026-11-01'})],ps)
 assert.ok(r.avisos.some(a=>a.includes('Parcelas divergem')))
 assert.equal(r.pagoPessoalCentavos,122972)
})
test('origem realmente ambígua permanece sinalizada',()=>{
 const r=apurar([linha('r-c','c',122972,0,{origemChave:'SEM_VINCULO:AMBIGUO:r-c',status:'EM_ABERTO'})],[])
 assert.ok(r.avisos.some(a=>a.includes('referência ambígua')))
})
