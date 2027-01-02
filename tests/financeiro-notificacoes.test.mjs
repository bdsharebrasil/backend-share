import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Hono } from 'hono'
import { notificacoesRoutes } from '../src/financeiro/notificacoes/routes.ts'

const migration = await readFile(new URL('../migrations/20261217_contas_apagar_lembrete_notificacao.sql', import.meta.url), 'utf8')
const migrationLembreteVencimento = await readFile(new URL('../migrations/20261218_contas_apagar_lembrete_dias_antes.sql', import.meta.url), 'utf8')
const migrationDataAgendada = await readFile(new URL('../migrations/20270102_contas_apagar_data_pagamento_agendada.sql', import.meta.url), 'utf8')

function ambiente(tipoUser = 'admin') {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, tipo_user TEXT, nome_exibicao TEXT, nome_completo TEXT, email TEXT);
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);
    CREATE TABLE contas_apagar (
      id TEXT PRIMARY KEY, lancamentos_id TEXT, movimentos_id TEXT, status TEXT,
      data_vencimento TEXT, valor_centavos INTEGER, descricao TEXT, categoria_nome TEXT,
      aeronave_id TEXT, cotista_id TEXT REFERENCES cotista_aeronave(id), fornecedor_id TEXT, colaborador_id TEXT,
      atualizado_em TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE lancamentos (
      id TEXT PRIMARY KEY, descricao TEXT, tipo_caixa TEXT, status TEXT, fornecedores_favoritos_id TEXT,
      fornecedor_nome TEXT
    );
    CREATE TABLE aeronave (id TEXT PRIMARY KEY, matricula_registro TEXT);
    CREATE TABLE cotista_aeronave (
      id TEXT PRIMARY KEY, cliente_id TEXT, socio_id TEXT, codigo_cliente TEXT
    );
    CREATE TABLE cliente (id TEXT PRIMARY KEY, razao_social TEXT);
    CREATE TABLE hold_socios (id TEXT PRIMARY KEY, nome TEXT);
    CREATE TABLE fornecedores_favoritos (id TEXT PRIMARY KEY, nome_completo TEXT, apelido TEXT);
    INSERT INTO user_profiles(id, tipo_user) VALUES ('u', '${tipoUser}');
    INSERT INTO cotista_aeronave(id, cliente_id, codigo_cliente) VALUES ('cotista-1', 'cliente-1', 'COT-01');
    INSERT INTO cliente(id, razao_social) VALUES ('cliente-1', 'Cliente do cotista');
  `)
  sqlite.exec(migration)
  sqlite.exec(migrationLembreteVencimento)
  sqlite.exec(migrationDataAgendada)

  const prepare = (sql, values = []) => ({
    bind(...args) { return prepare(sql, args) },
    async first() { return sqlite.prepare(sql).get(...values) ?? null },
    async all() { return { results: sqlite.prepare(sql).all(...values) } },
    async run() {
      const result = sqlite.prepare(sql).run(...values)
      return { meta: { changes: Number(result.changes) } }
    },
  })
  const env = { SHARE_DB: { prepare } }
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('userId', 'u')
    await next()
  })
  app.route('/api/financeiro/notificacoes', notificacoesRoutes)
  return { app, env, sqlite }
}

function inserirDespesa(sqlite, {
  id = 'despesa-1',
  tipoCaixa = 'SHARE',
  status = 'EM_ABERTO',
  lembrete = null,
  movimentosId = null,
  cotistaId = 'cotista-1',
  dataVencimento = '2026-12-20',
  diasAntes = null,
  dataAgendada = null,
  lancamentoStatus = 'EM_ABERTO',
} = {}) {
  sqlite.prepare('INSERT INTO lancamentos(id, descricao, tipo_caixa, status) VALUES (?, ?, ?, ?)').run(`l-${id}`, 'Reembolso colaborador', tipoCaixa, lancamentoStatus)
  sqlite.prepare(`
    INSERT INTO contas_apagar(id, lancamentos_id, movimentos_id, status, data_vencimento, valor_centavos, descricao, categoria_nome, cotista_id, colaborador_id, lembrete_30min, lembrete_dias_antes, data_pagamento_agendada)
    VALUES (?, ?, ?, ?, ?, 25000, 'Reembolso colaborador', 'Reembolso', ?, NULL, ?, ?, ?)
  `).run(id, `l-${id}`, movimentosId, status, dataVencimento, cotistaId, lembrete, diasAntes, dataAgendada)
}

test('notificações listam apenas despesas Share pendentes e incluem o beneficiário', async (t) => {
  const { app, env, sqlite } = ambiente()
  t.after(() => sqlite.close())
  sqlite.prepare("INSERT INTO user_profiles(id, nome_exibicao) VALUES ('colaborador-1', 'Augusto Silva')").run()
  inserirDespesa(sqlite)
  inserirDespesa(sqlite, { id: 'cliente', tipoCaixa: 'CLIENTE' })
  inserirDespesa(sqlite, { id: 'paga', status: 'PAGO' })
  inserirDespesa(sqlite, { id: 'adiada', lembrete: '2099-01-01T00:00:00.000Z' })
  inserirDespesa(sqlite, { id: 'agendada', dataAgendada: '2027-01-15' })
  inserirDespesa(sqlite, { id: 'lancamento-cancelado', lancamentoStatus: 'CANCELADO' })

  const response = await app.request('/api/financeiro/notificacoes', {}, env)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.despesas.map((despesa) => despesa.id), ['despesa-1'])
  assert.equal(body.despesas[0].beneficiario, 'Cliente do cotista')
  assert.equal(body.despesas[0].data_vencimento, '2026-12-20')
})

test('adiar notificação mantém a conta em aberto e ela volta a aparecer no horário agendado', async (t) => {
  const { app, env, sqlite } = ambiente()
  t.after(() => sqlite.close())
  inserirDespesa(sqlite)

  const inicio = Date.now()
  const response = await app.request('/api/financeiro/notificacoes/despesa-1/lembrar', { method: 'POST' }, env)
  const body = await response.json()
  const lembreteEm = Date.parse(body.lembrete_em)
  assert.equal(response.status, 200)
  assert.ok(lembreteEm >= inicio + 30 * 60 * 1000)
  assert.equal(sqlite.prepare("SELECT status FROM contas_apagar WHERE id = 'despesa-1'").get().status, 'EM_ABERTO')

  const listaAdiada = await app.request('/api/financeiro/notificacoes', {}, env)
  assert.deepEqual((await listaAdiada.json()).despesas, [])

  sqlite.prepare("UPDATE contas_apagar SET lembrete_30min = '2000-01-01T00:00:00.000Z' WHERE id = 'despesa-1'").run()
  const listaRetornada = await app.request('/api/financeiro/notificacoes', {}, env)
  assert.equal((await listaRetornada.json()).despesas.length, 1)

  const baixaAntiga = await app.request('/api/financeiro/notificacoes/despesa-1/baixa', { method: 'POST' }, env)
  assert.equal(baixaAntiga.status, 404)
  assert.equal(sqlite.prepare("SELECT status FROM contas_apagar WHERE id = 'despesa-1'").get().status, 'EM_ABERTO')
})

test('configurar lembrete de vencimento limita os dias e exibe a despesa na data de antecedência escolhida', async (t) => {
  const { app, env, sqlite } = ambiente()
  t.after(() => sqlite.close())
  const vencimentoFuturo = sqlite.prepare("SELECT date('now', '-3 hours', '+5 days') AS data").get().data
  inserirDespesa(sqlite, { dataVencimento: vencimentoFuturo, lembrete: '2099-01-01T00:00:00.000Z' })

  const response = await app.request('/api/financeiro/notificacoes/despesa-1/lembrete-vencimento', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dias_antes: 3 }),
  }, env)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { success: true, conta_pagar_id: 'despesa-1', dias_antes: 3 })
  assert.equal(sqlite.prepare("SELECT lembrete_dias_antes FROM contas_apagar WHERE id = 'despesa-1'").get().lembrete_dias_antes, 3)
  assert.equal(sqlite.prepare("SELECT lembrete_30min FROM contas_apagar WHERE id = 'despesa-1'").get().lembrete_30min, null)

  const antesDaData = await app.request('/api/financeiro/notificacoes', {}, env)
  assert.deepEqual((await antesDaData.json()).despesas, [])

  const dataDeAviso = sqlite.prepare("SELECT date('now', '-3 hours', '+3 days') AS data").get().data
  sqlite.prepare("UPDATE contas_apagar SET data_vencimento = ? WHERE id = 'despesa-1'").run(dataDeAviso)
  const naDataEscolhida = await app.request('/api/financeiro/notificacoes', {}, env)
  assert.equal((await naDataEscolhida.json()).despesas.length, 1)

  const valorInvalido = await app.request('/api/financeiro/notificacoes/despesa-1/lembrete-vencimento', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dias_antes: 4 }),
  }, env)
  assert.equal(valorInvalido.status, 400)
  assert.equal(sqlite.prepare("SELECT lembrete_dias_antes FROM contas_apagar WHERE id = 'despesa-1'").get().lembrete_dias_antes, 3)
})

test('lembrete por vencimento não aceita conta sem vencimento', async (t) => {
  const { app, env, sqlite } = ambiente()
  t.after(() => sqlite.close())
  inserirDespesa(sqlite, { dataVencimento: null })

  const response = await app.request('/api/financeiro/notificacoes/despesa-1/lembrete-vencimento', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dias_antes: 2 }),
  }, env)
  assert.equal(response.status, 404)
})

test('agendar pagamento atualiza a data prevista, suspende lembretes e valida a data', async (t) => {
  const { app, env, sqlite } = ambiente()
  t.after(() => sqlite.close())
  inserirDespesa(sqlite)

  const response = await app.request('/api/financeiro/notificacoes/despesa-1/agendar-pagamento', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data_vencimento: '2027-01-15' }),
  }, env)
  assert.equal(response.status, 200)
  assert.deepEqual(
    { ...sqlite.prepare("SELECT data_vencimento, data_pagamento_agendada, status, movimentos_id FROM contas_apagar WHERE id = 'despesa-1'").get() },
    { data_vencimento: '2027-01-15', data_pagamento_agendada: '2027-01-15', status: 'EM_ABERTO', movimentos_id: null },
  )
  const notificacoes = await app.request('/api/financeiro/notificacoes', {}, env)
  assert.deepEqual((await notificacoes.json()).despesas, [])

  const invalidDate = await app.request('/api/financeiro/notificacoes/despesa-1/agendar-pagamento', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data_vencimento: '2027-02-30' }),
  }, env)
  assert.equal(invalidDate.status, 400)
  assert.equal(sqlite.prepare("SELECT data_vencimento FROM contas_apagar WHERE id = 'despesa-1'").get().data_vencimento, '2027-01-15')
})

test('notificações financeiras não ficam acessíveis a gestor master', async (t) => {
  const { app, env, sqlite } = ambiente('gestor_master')
  t.after(() => sqlite.close())

  const response = await app.request('/api/financeiro/notificacoes', {}, env)
  assert.equal(response.status, 403)
})
