import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { calcularBalancoMensal, distribuirCentavos } from '../src/financeiro/balancoMensal.ts'
// Lançamentos do controle PT-OPC (set e out/26): [data, quem está com a conta, centavos, % do cotista a]
const notas = JSON.parse(readFileSync(new URL('./fixtures/balanco-pt-opc.json', import.meta.url)))
test('acerto acumulado do PT-OPC bate com a planilha', () => {
  const linhas = notas.flatMap(([data, quem, valor, pct], i) => {
    const partes = distribuirCentavos(valor, [pct, 100 - pct])
    return ['a', 'b'].map((id, j) => ({ id: `${i}${id}`, participanteId: id, dominio: 'CLIENTES', origemChave: `LANCAMENTO:${i}`,
      competencia: data, categoria: '', descricao: '', tipo: '', devido: partes[j], pagoReal: 0, pagadorId: null, direto: false,
      dataPagamento: null, status: 'EM_ABERTO', responsavelId: quem })).filter(l => l.devido)
  })
  const r = calcularBalancoMensal(['a', 'b'].map(id => ({ id, nome: id, dominio: 'CLIENTES' })), linhas, [], [], '2000-01-01', '2026-10-31')
  console.log(r.compensacoes)
  assert.equal(r.compensacoes[0].deId, 'a')
  assert.ok(Math.abs(r.compensacoes[0].valorCentavos - 593503) <= 2)
})
