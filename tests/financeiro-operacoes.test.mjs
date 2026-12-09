import test from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { financeiroOperationsRoutes } from '../src/financeiro/FinanceiroOperationsRoutes.ts'

const app = new Hono()
app.use('*', async (c, next) => {
  c.set('userId', c.req.header('x-user-id') || null)
  await next()
})
app.route('/', financeiroOperationsRoutes)

function fakeDb(authorized = true) {
  return {
    prepare(sql) {
      if (/SELECT 1 FROM user_profiles/.test(sql)) return { bind() { return this }, first: async () => authorized ? ({ permitido: 1 }) : null }
      throw new Error(`O banco não deveria ser chamado para comando inválido: ${sql}`)
    },
  }
}

async function enviar(payload, userId = 'usuario-teste', db = fakeDb()) {
  return app.request('/operacoes', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(userId ? { 'x-user-id': userId } : {}) },
    body: JSON.stringify(payload),
  }, { SHARE_DB: db })
}

test('a API única rejeita operações desconhecidas no backend', async () => {
  const response = await enviar({ operacao: 'APAGAR', dados: {} })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'operacao_financeira_invalida')
})

test('o fechamento valida a competência antes de consultar o banco', async () => {
  const response = await enviar({ operacao: 'FECHAMENTO_BALANCO', dados: { aeronave_id: 'aeronave-1', competencia: '2026-13' } })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'fechamento_balanco_invalido')
})

test('a baixa exige identidade autenticada no servidor', async () => {
  const response = await enviar({
    operacao: 'BAIXA',
    dados: { alvo: 'CONTA_RECEBER', entidade_id: 'conta-1', pagamento: {} },
  }, null)
  assert.equal(response.status, 401)
  assert.equal((await response.json()).code, 'nao_autorizado')
})

test('a API única recusa usuário autenticado sem permissão financeira', async () => {
  const response = await enviar({ operacao: 'FECHAMENTO_BALANCO', dados: { aeronave_id: 'aeronave-1', competencia: '2026-12' } }, 'usuario-sem-papel', fakeDb(false))
  assert.equal(response.status, 403)
  assert.equal((await response.json()).code, 'caixa_share_nao_autorizado')
})

test('a movimentação de holding rejeita data e valor inválidos no servidor', async () => {
  const response = await enviar({
    operacao: 'MOVIMENTACAO_HOLDING',
    dados: { holding_id: 'holding-1', data_emissao: '2026-02-30', descricao: 'Despesa', fluxo: 'SAIDA', valor_centavos: 0 },
  })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'dados_movimento_holding_invalidos')
})

test('a baixa de movimento Holding valida a data e a conta no serviço central', async () => {
  const response = await enviar({
    operacao: 'BAIXA',
    dados: {
      alvo: 'MOVIMENTACAO_HOLDING',
      entidade_id: 'movimento-1',
      pagamento: { data_pagamento: '2026-02-30' },
    },
  })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'data_e_conta_bancaria_obrigatorias')
})

test('a API única requer comando tipado para rateio e conciliação', async () => {
  const rateio = await enviar({ operacao: 'RATEIO', dados: { comando: {} } })
  assert.equal(rateio.status, 400)
  assert.equal((await rateio.json()).code, 'rateio_financeiro_invalido')

  const conciliacao = await enviar({ operacao: 'CONCILIACAO', dados: { entidade_id: 'lancamento-1' } })
  assert.equal(conciliacao.status, 400)
  assert.equal((await conciliacao.json()).code, 'conciliacao_financeira_invalida')
})
