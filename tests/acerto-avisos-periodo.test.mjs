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
test('duplicidade fora dos meses selecionados não contamina outubro; excesso real continua visível',()=>{
 const r=apurar([...rs,...agosto],ps)
 assert.equal(r.custoTotalCentavos,194023)
 assert.equal(r.pagoPessoalCentavos,388046)
 assert.equal(r.avisos.length,1)
 assert.match(r.avisos[0],/Pagamento supera o custo/)
 assert.ok(apurar([...rs,...agosto],ps,['2026-08']).avisos.some(a=>a.includes('Mesma despesa repetida')))
 assert.throws(()=>simularProximaDespesa(r,10000,[{id:'c',peso:50},{id:'w',peso:50}]),/Concilie/)
})
test('divergência entre valor pago registrado e histórico aparece sem inventar pagamento',()=>{
 const r=apurar(rs,[evento('p-c','r-c',122972),evento('p-w','r-w',71051)])
 assert.equal(r.pagoPessoalCentavos,194023)
 assert.equal(r.avisos.length,1)
 assert.match(r.avisos[0],/Histórico de baixas diverge/)
})
test('pneu conciliado integralmente por CARVALIMA: rateio correto sem alerta',()=>{
 const r=apurar([linha('r-c','c',122972,122972),linha('r-w','w',71051,71051)],[evento('p-c','r-c',122972),evento('p-w','r-w',71051)])
 assert.deepEqual(r.avisos,[])
 assert.deepEqual(r.compensacoes,[{deId:'w',paraId:'c',valorCentavos:71051}])
})
test('baixa posterior ao corte não é marcada como divergência do agregado atual',()=>{
 const r=apurar([linha('r-c','c',122972,122972),linha('r-w','w',71051,71051)],[evento('p-c','r-c',122972),{...evento('p-w','r-w',71051),data:'2026-11-01'}])
 assert.deepEqual(r.avisos,[])
 assert.equal(r.pagoPessoalCentavos,122972)
})
test('origem realmente ambígua permanece sinalizada',()=>{
 const r=apurar([linha('r-c','c',122972,0,{origemChave:'SEM_VINCULO:AMBIGUO:r-c',status:'EM_ABERTO'})],[])
 assert.ok(r.avisos.some(a=>a.includes('referência ambígua')))
})
