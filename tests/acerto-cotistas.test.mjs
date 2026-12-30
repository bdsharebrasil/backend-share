import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { calcularAcertoCotistas, lerMesesAcerto } from '../src/financeiro/acertoCotistas.ts'

const participantes = ['a', 'b'].map(id => ({ id, nome: id.toUpperCase(), dominio: 'CLIENTES' }))
const rateio = (id, participanteId, extra = {}) => ({
  id, participanteId, dominio: 'CLIENTES', origemChave: 'L:1', competencia: '2026-11-10', categoria: 'Hangar', descricao: 'Hangar', tipo: 'FIXO',
  devido: 50000, pagoReal: 0, pagadorId: null, direto: false, dataPagamento: null, status: 'EM_ABERTO', responsavelId: null, ...extra,
})
const parcela = (id, valor, data, extra = {}) => ({ id, rateioId: 'r-a', pagadorId: 'a', valor, data, status: 'CONFIRMADO', tipoPagador: 'COTISTA', ...extra })
const acerto = (rateios, pagamentos, meses = ['2026-11']) => calcularAcertoCotistas({ participantes, rateios, pagamentos, ajustes: [] }, meses)
const saldoA = base => { const { pagoCentavos, saldoCentavos } = base.saldos.find(s => s.id === 'a'); return [pagoCentavos, saldoCentavos] }

test('parcelas em meses diferentes contam só até o corte, embora o resumo tenha a última data', () => {
  const rs = [rateio('r-a', 'a', { pagoReal: 50000, pagadorId: 'a', direto: true, dataPagamento: '2026-12-15' }), rateio('r-b', 'b')]
  const ps = [parcela('p1', 30000, '2026-11-20'), parcela('p2', 20000, '2026-12-15')]
  assert.deepEqual(saldoA(acerto(rs, ps).periodo), [30000, -20000])
  const dezembro = acerto(rs, ps, ['2026-12'])
  assert.deepEqual(saldoA(dezembro.periodo), [0, 0])
  assert.deepEqual(saldoA(dezembro.acumulado), [50000, 0])
})

test('pagamento do caixa da Share não vira crédito do cotista', () => {
  const resumo = { pagoReal: 50000, pagadorId: 'a', direto: true, dataPagamento: '2026-11-20' }
  const share = parcela('p1', 50000, '2026-11-20', { pagadorId: null, tipoPagador: 'SHARE' })
  assert.deepEqual(saldoA(acerto([rateio('r-a', 'a', resumo), rateio('r-b', 'b')], [share]).periodo), [0, -50000])
  const misto = [{ ...share, valor: 20000 }, parcela('p2', 30000, '2026-11-20')]
  assert.deepEqual(saldoA(acerto([rateio('r-a', 'a', resumo), rateio('r-b', 'b')], misto).periodo), [30000, -20000])
})

test('reembolso recebido sem pagador no resumo é creditado a quem pagou a parcela', () => {
  const r = acerto([rateio('r-a', 'a', { pagoReal: 50000, dataPagamento: '2026-11-20', status: 'REEMBOLSADO' }), rateio('r-b', 'b')], [parcela('p1', 50000, '2026-11-20')])
  assert.deepEqual(saldoA(r.periodo), [50000, 0])
})

test('período ignora meses não escolhidos; acumulado soma todo o histórico até o fim', () => {
  const outubro = rateio('r-o', 'a', { origemChave: 'L:2', competencia: '2026-10-05' })
  const r = acerto([outubro, rateio('r-a', 'a')], [], ['2026-09', '2026-11'])
  assert.equal(r.periodo.custoTotalCentavos, 50000)
  assert.equal(r.acumulado.custoTotalCentavos, 100000)
  assert.deepEqual([r.inicio, r.fim], ['2026-09-01', '2026-11-30'])
  assert.deepEqual(r.periodo.linhas, [{ id: 'r-a', responsavelId: null }])
})

test('aviso detalhado aponta a despesa e os rateios', () => {
  const r = acerto([rateio('r-a', 'a'), rateio('r-a2', 'a')], [])
  const aviso = r.periodo.avisosDetalhados.find(a => a.mensagem.startsWith('Mesma despesa repetida'))
  assert.deepEqual(aviso.despesas[0].rateios.map(x => [x.id, x.participante, x.valorCentavos]), [['r-a', 'A', 50000], ['r-a2', 'A', 50000]])
  assert.deepEqual(r.periodo.avisosDetalhados.map(a => a.mensagem), r.periodo.avisos)
})

test('meses do dashboard são validados, ordenados e sem repetição', () => {
  assert.deepEqual(lerMesesAcerto('2026-11,2026-09, 2026-11,2026-13,x'), ['2026-09', '2026-11'])
  assert.deepEqual(lerMesesAcerto('__nenhum__'), [])
  assert.equal(acerto([], [], []), null)
})

test('snapshot de fechamento não inclui avisos detalhados, preservando o hash de meses já fechados', () => {
  const fonte = readFileSync(new URL('../src/financeiro/FinanceiroOperations.ts', import.meta.url), 'utf8')
  assert.match(fonte, /const \{ avisosDetalhados: _avisosDetalhados, \.\.\.balanco \} = calcularBalancoMensal\(/)
})

test('dashboard entrega o acerto dos meses pedidos pela tela', () => {
  const fonte = readFileSync(new URL('../src/financeiro/dashboardCotistaRoutes.ts', import.meta.url), 'utf8')
  assert.match(fonte, /calcularAcertoCotistas\(dados, lerMesesAcerto\(c\.req\.query\('meses'\)\)\)/)
  assert.match(fonte, /acerto_cotistas: acertoCotistas,/)
})
