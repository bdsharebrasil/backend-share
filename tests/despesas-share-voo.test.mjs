import test from 'node:test'
import assert from 'node:assert/strict'
import { consultarDespesasShareVoo, mesclarDespesasShareVoo, totaisDespesasShareVoo, validarDespesasShareVooProntas } from '../src/despesasShareVoo.ts'

const voo = { numero_voo: '001', aeronave_id: 'a', cliente_id: 'c', socio_id: null }
const row = { id: 'e1', descricao: 'Hotel', valor: 120.35, valor_centavos: 12035, data_despesa: '2026-12-09', pago: 1 }
const db = rows => ({ prepare(sql) {
  assert.match(sql, /s\.id = e\.solicitacao_relatorio_id/)
  return { bind(...args) {
    assert.deepEqual(args, ['001', 'a', 'c', ''])
    return { all: async () => ({ results: rows }) }
  } }
} })

test('importa só pagamentos confirmados do voo e preserva centavos', async () => {
  const resultado = await consultarDespesasShareVoo(db([row, { ...row, id: 'e2', pago: 0 }]), voo)
  assert.equal(resultado.despesas.length, 1)
  assert.equal(resultado.despesas[0].id, 'envio-share:e1')
  assert.equal(resultado.despesas[0].pago_por, 'sharebrasil')
  assert.equal(resultado.despesas[0].valor, 120.35)
  assert.deepEqual(resultado.pendentes, ['e2'])
  assert.equal(totaisDespesasShareVoo(resultado.despesas).total_sharebrasil, 120.35)
})

test('sincronizar repetidamente não duplica e corrige alteração de valor', async () => {
  const { despesas } = await consultarDespesasShareVoo(db([row]), voo)
  const manual = { id: 'manual', categoria: 'Alimentação', valor: 45, pago_por: 'tripulante_1' }
  const primeira = mesclarDespesasShareVoo([manual, { ...despesas[0], valor: 1 }, despesas[0]], despesas)
  assert.deepEqual(primeira, [manual, ...despesas])
  assert.deepEqual(mesclarDespesasShareVoo(primeira, despesas), primeira)
  assert.equal(totaisDespesasShareVoo(primeira).total_valor, 165.35)
  await validarDespesasShareVooProntas(db([row]), voo, primeira)
  await assert.rejects(validarDespesasShareVooProntas(db([row]), voo, [manual]), /atualize_relatorio/)
  await assert.rejects(validarDespesasShareVooProntas(db([{ ...row, pago: 0 }]), voo, primeira), /pendentes_de_pagamento/)
})
