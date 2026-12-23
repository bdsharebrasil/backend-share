import test from 'node:test'
import assert from 'node:assert/strict'
import { calcularBalancoMensal, simularProximaDespesa } from '../src/financeiro/balancoMensal.ts'
const p = ['a','b'].map(id => ({ id, nome: id.toUpperCase(), dominio: 'CLIENTES' }))
const linha = id => ({ id: 'r-'+id, participanteId: id, dominio: 'CLIENTES', origemChave: 'LANCAMENTO:x', competencia: '2026-12-01',
  categoria: '', descricao: '', tipo: '', devido: 5000, pagoReal: 0, pagadorId: null, direto: false, dataPagamento: null, status: 'EM_ABERTO', responsavelId: 'a' })
test('despesa em aberto conta para quem está com a conta', () => {
  const r = calcularBalancoMensal(p, [linha('a'), linha('b')], [], [], '2026-12-01', '2026-12-31')
  assert.equal(r.pagoPessoalCentavos, 0)
  assert.deepEqual(r.saldos.map(s => s.saldoCentavos), [5000, -5000])
  assert.deepEqual(r.compensacoes, [{ deId: 'b', paraId: 'a', valorCentavos: 5000 }])
  const s = simularProximaDespesa(r, 10000, [{ id: 'a', peso: 50 }, { id: 'b', peso: 50 }])
  assert.equal(s.cenarios[0].pagadorId, 'b')
  assert.equal(s.cenarios[0].totalAcertoCentavos, 0)
  assert.deepEqual(s.cenarios[0].saldos.map(x => x.saldoCentavos), [0, 0])
})
