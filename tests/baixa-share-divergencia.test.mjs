import test from 'node:test'
import assert from 'node:assert/strict'
import { dadosDivergenciaBaixa } from '../src/financeiro/FinanceiroKernel.ts'

test('baixa sem divergência preserva valor original e observação', () => {
  assert.deepEqual(dadosDivergenciaBaixa({observacoes:'Conferido'}, 20000), {efetivo:20000,motivo:null,observacoes:'Conferido'})
})
test('aceita acréscimo por boleto e desconto à vista', () => {
  assert.equal(dadosDivergenciaBaixa({valor_efetivo_baixa_centavos:22000,motivo_divergencia_baixa:'Taxa do boleto'},20000).efetivo,22000)
  assert.equal(dadosDivergenciaBaixa({valor_efetivo_baixa_centavos:15000,motivo_divergencia_baixa:'Desconto à vista'},20000).efetivo,15000)
})
test('aceita pagamento parcial sem exigir motivo de divergência', () => {
  assert.deepEqual(dadosDivergenciaBaixa({valor_efetivo_baixa_centavos:3000},6000), {
    efetivo:3000,
    motivo:null,
    observacoes:null,
  })
})
test('rejeita valores efetivos inválidos', () => {
  for (const valor of [0,-1,1.5,'22000',NaN]) {
    assert.throws(() => dadosDivergenciaBaixa({valor_efetivo_baixa_centavos:valor,motivo_divergencia_baixa:'Teste'},20000))
  }
})
