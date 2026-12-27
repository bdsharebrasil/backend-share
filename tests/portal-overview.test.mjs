import test from 'node:test'
import assert from 'node:assert/strict'
import { portalRoutes } from '../src/routes/portalRoutes.ts'
import { bancoPortal, chamarPortal } from './fixtures/portal-cotista.mjs'

function prepararSaldo(sqlite) {
  const colunas = `id TEXT, aeronave_id TEXT, data_emissao TEXT, data_vencimento TEXT,
    data_pagamento TEXT, descricao_despesa TEXT, categoria_nome TEXT, periodicidade TEXT,
    valor_rateado_centavos INTEGER,
    valor_pago_real_centavos INTEGER, status TEXT, baixas_json TEXT DEFAULT '[]'`
  sqlite.exec(`
    CREATE TABLE rateio_despesas (cotista_id TEXT, ${colunas});
    CREATE TABLE rateio_hold (socio_id TEXT, ${colunas});
    CREATE TABLE solicitacoes_reserva_voo (
      id TEXT, aeronave_id TEXT, origem TEXT, destino TEXT, data_agendada TEXT, horario_previsto_agendamento TEXT, status TEXT
    );
    CREATE TABLE lancamentos_diario_bordo (
      id TEXT, aeronave_id TEXT, data_registro TEXT, aerodromo_partida TEXT, aerodromo_chegada TEXT, tempo_total REAL, tempo_voo REAL
    );
  `)
  const hoje = new Date().toISOString().slice(0, 10)
  const inserir = (tabela, dono) => sqlite.prepare(`INSERT INTO ${tabela}
    (${dono}, id, aeronave_id, data_emissao, valor_rateado_centavos, valor_pago_real_centavos, status, baixas_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const inserirCliente = inserir('rateio_despesas', 'cotista_id')
  const inserirSocio = inserir('rateio_hold', 'socio_id')
  const baixas = (...eventos) => JSON.stringify(eventos)
  inserirCliente.run('ca', 'parcial', 'air-a', hoje, 10000, 10000, 'PAGO', baixas(
    { valor_centavos: 4000, status: 'CONFIRMADO' }, { valor_centavos: 6000, status: 'PENDENTE' },
  ))
  inserirCliente.run('cb', 'legado-quitado', 'air-b', hoje, 2500, null, 'PAGO_DIRETAMENTE', '[]')
  inserirCliente.run('ca', 'legado-parcial', 'air-a', '2020-01-01', 2000, 500, 'PAGO_PARCIAL', '[]')
  inserirCliente.run('ca', 'baixa-estornada', 'air-a', hoje, 1000, 1000, 'PAGO', baixas({ valor_centavos: 1000, status: 'CANCELADO' }))
  inserirCliente.run('ca', 'cancelado', 'air-a', hoje, 800, 0, ' CANCELADO ', '[]')
  inserirCliente.run('cc', 'outro-cliente', 'air-c', hoje, 99000, 0, 'EM_ABERTO', '[]')
  inserirSocio.run('socio-a', 'holding', 'air-a', hoje, 3000, 3000, 'PAGO', baixas({ valor_centavos: 1000, status: 'CONFIRMADO' }))
  inserirSocio.run('socio-b', 'outro-socio', 'air-c', hoje, 88000, 0, 'EM_ABERTO', '[]')
  sqlite.prepare("INSERT INTO lancamentos_diario_bordo VALUES ('voo-real', 'air-a', ?, 'SBGR', 'SBSP', 1, 1)").run(hoje)
}

test('visão geral e financeiro calculam o mesmo saldo com baixas confirmadas e preservam pagamentos legados', async (t) => {
  const { sqlite, env } = bancoPortal(t)
  prepararSaldo(sqlite)
  const overview = await chamarPortal(portalRoutes, env, '/api/portal/overview')
  const financeiro = await chamarPortal(portalRoutes, env, '/api/portal/financeiro')
  assert.equal(overview.status, 200)
  assert.equal(financeiro.status, 200)
  const painel = await overview.json()
  const extrato = await financeiro.json()
  assert.deepEqual(painel.resumo, {
    ...extrato.resumo,
    totalCentavos: 15500, pagoCentavos: 7000, abertoCentavos: 8500, abertas: 3, pagas: 1, mesCentavos: 13500,
  })
  assert.deepEqual(Object.fromEntries(extrato.despesas.map(({ id, status }) => [id, status])), {
    'parcial': 'PAGO_PARCIAL', 'legado-quitado': 'PAGO', 'legado-parcial': 'PAGO_PARCIAL', 'baixa-estornada': 'EM_ABERTO',
  })
  assert.deepEqual(painel.voosRecentes.map(({ id }) => id), ['voo-real'])
})

test('saldo do sócio não duplica rateios com vínculo histórico e o delegado sem financeiro não recebe valores', async (t) => {
  const { sqlite, env } = bancoPortal(t)
  prepararSaldo(sqlite)
  const socio = await chamarPortal(portalRoutes, env, '/api/portal/overview', 'socio')
  assert.equal(socio.status, 200)
  assert.deepEqual((await socio.json()).resumo, {
    totalCentavos: 3000, pagoCentavos: 1000, abertoCentavos: 2000, abertas: 1, pagas: 0, mesCentavos: 3000,
  })
  const delegado = await chamarPortal(portalRoutes, env, '/api/portal/overview', 'delegado')
  assert.equal(delegado.status, 200)
  const painel = await delegado.json()
  assert.equal(painel.resumo.abertoCentavos, 0)
  assert.equal(painel.resumo.totalCentavos, 0)
  assert.equal(painel.voosRecentes[0].custo_centavos, 0)
  assert.equal((await chamarPortal(portalRoutes, env, '/api/portal/financeiro', 'delegado')).status, 403)
})
