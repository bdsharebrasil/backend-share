import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Hono } from 'hono'
import { recibosRoutes } from '../src/financeiro/recibosRoutes.ts'

const financeKernel = readFileSync(new URL('../src/financeiro/FinanceiroKernel.ts', import.meta.url), 'utf8')
const receiptRoutes = readFileSync(new URL('../src/financeiro/recibosRoutes.ts', import.meta.url), 'utf8')

function ambiente({ grupo = 'DESPESAS REEMBOLSÁVEIS', status = 'EMITIDO' } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE recibos (
      id TEXT PRIMARY KEY, tipo_recibo TEXT, status TEXT, grupo_categoria TEXT,
      categoria_movimentacao_id TEXT, categoria_nome TEXT, data_vencimento TEXT,
      lancamento_id TEXT, valor INTEGER, descricao TEXT, aeronave_id TEXT,
      numero_recibo TEXT, url_recibo TEXT, colaborador_id TEXT
    );
    CREATE TABLE lancamentos (
      id TEXT PRIMARY KEY, status TEXT, tipo_caixa TEXT, fluxo TEXT,
      valor_centavos INTEGER, descricao TEXT, aeronave_id TEXT,
      fornecedores_favoritos_id TEXT, fornecedor_nome TEXT, categoria_share_id TEXT,
      categoria_cliente_id TEXT, categoria_nome TEXT, grupo_categoria TEXT,
      periodicidade TEXT, observacoes TEXT, data_vencimento TEXT,
      subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      escopo_financeiro TEXT, origem_tipo TEXT, origem_id TEXT,
      numero_recibo TEXT, url_recibo TEXT
    );
    CREATE TABLE contas_apagar (
      id TEXT PRIMARY KEY, data_vencimento TEXT, valor_centavos INTEGER,
      categoria_id TEXT, categoria_nome TEXT, descricao TEXT, aeronave_id TEXT,
      fornecedor_id TEXT, cotista_id TEXT, colaborador_id TEXT, lancamentos_id TEXT,
      boleto_url TEXT, criado_por TEXT, origem_tipo TEXT, idempotency_key TEXT,
      status TEXT, escopo_financeiro TEXT
    );
    CREATE TABLE categoria_movimentacao_cliente (
      id TEXT PRIMARY KEY, nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT,
      subcategoria_3 TEXT, subcategoria_4 TEXT
    );
    CREATE TABLE categoria_movimentacao_share (
      id TEXT PRIMARY KEY, nome TEXT, grupo_categoria TEXT, categoria_cliente_id TEXT
    );
    CREATE TABLE fornecedores_favoritos (
      id TEXT PRIMARY KEY, nome_completo TEXT, apelido TEXT
    );
    CREATE TABLE fornecedores_combustivel (id TEXT, nome_fornecedor TEXT);
    CREATE TABLE agenda_contatos_fornecedores (
      id TEXT, razao_social TEXT, empresa TEXT, nome_contato_responsavel TEXT
    );
    INSERT INTO categoria_movimentacao_cliente
      VALUES ('cliente-cat', 'DESPESAS AERONAVE', 'Operação', NULL, NULL, NULL);
    INSERT INTO categoria_movimentacao_share
      VALUES ('share-cat-aircraft', 'DESPESAS AERONAVE SHARE', 'DESPESAS REEMBOLSÁVEIS',
        'cliente-cat');
    INSERT INTO categoria_movimentacao_share
      VALUES ('share-cat-company', 'DESPESAS ADMINISTRATIVAS', 'DESPESAS EMPRESA',
        NULL);
    INSERT INTO recibos VALUES
      ('recibo-1', 'recibo_colaborador', '${status}', '${grupo}', 'share-cat-aircraft',
       'DESPESAS AERONAVE SHARE', '2026-12-21', 'lancamento-1', 3005,
       'Envio de documentos', 'aeronave-1', 'SHR-001/26',
       'https://share-brasil.com/recibos/recibo-1/gerado.pdf', 'colaborador-1');
    INSERT INTO lancamentos VALUES
      ('lancamento-1', 'EM_ABERTO', 'SHARE', 'SAIDA', 3005, 'Envio de documentos',
       'aeronave-1', NULL, NULL, 'share-cat-aircraft', NULL,
       'DESPESAS AERONAVE SHARE', 'DESPESAS REEMBOLSÁVEIS', 'ÚNICO', NULL,
       '2026-12-21', NULL, NULL, NULL, NULL, 'FINANCEIRO', 'DESPESA', 'lancamento-1', NULL, NULL);
    INSERT INTO contas_apagar VALUES
      ('conta-1', '2026-12-21', 3005, 'share-cat-aircraft', 'DESPESAS AERONAVE SHARE',
       'Envio de documentos', 'aeronave-1', NULL, NULL, 'colaborador-1', 'lancamento-1',
       NULL, 'user-1', 'DESPESA', 'initial-key', 'EM_ABERTO', 'FINANCEIRO');
  `)
  const prepare = (sql, values = []) => ({
    bind(...args) { return prepare(sql, args) },
    async first() { return sqlite.prepare(sql).get(...values) ?? null },
    async all() { return { results: sqlite.prepare(sql).all(...values) } },
    async run() {
      const result = sqlite.prepare(sql).run(...values)
      return { meta: { changes: Number(result.changes) } }
    },
  })
  const env = {
    SHARE_DB: {
      prepare,
      async batch(statements) {
        return statements.map((statement) => statement.run())
      },
    },
  }
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('userId', 'user-1')
    await next()
  })
  app.route('/api/financeiro', recibosRoutes)
  return { app, env, sqlite }
}

test('programa recibo de colaborador no caixa Share usando categoria de aeronave', async (t) => {
  const { app, env, sqlite } = ambiente()
  t.after(() => sqlite.close())

  const response = await app.request('/api/financeiro/recibos/recibo-1/programar-contas-apagar', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ categoria_id: 'cliente-cat', data_vencimento: '2027-01-15', linhas: [] }),
  }, env)

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    ok: true, conta_pagar_id: 'conta-1', rateio_ids: [], idempotent: true,
  })
  assert.deepEqual({ ...sqlite.prepare('SELECT data_vencimento, categoria_id, status, escopo_financeiro FROM contas_apagar').get() }, {
    data_vencimento: '2027-01-15', categoria_id: 'share-cat-aircraft', status: 'EM_ABERTO', escopo_financeiro: 'CAIXA_SHARE',
  })
  assert.deepEqual({ ...sqlite.prepare('SELECT categoria_cliente_id, categoria_share_id, origem_tipo, origem_id, escopo_financeiro, numero_recibo, url_recibo FROM lancamentos').get() }, {
    categoria_cliente_id: 'cliente-cat', categoria_share_id: 'share-cat-aircraft',
    origem_tipo: 'RECIBO', origem_id: 'recibo-1', escopo_financeiro: 'CAIXA_SHARE',
    numero_recibo: 'SHR-001/26', url_recibo: 'https://share-brasil.com/recibos/recibo-1/gerado.pdf',
  })
})

test('programa despesa empresa de colaborador com categoria Share', async (t) => {
  const { app, env, sqlite } = ambiente({ grupo: 'DESPESAS EMPRESA' })
  t.after(() => sqlite.close())

  const response = await app.request('/api/financeiro/recibos/recibo-1/programar-contas-apagar', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ categoria_id: 'share-cat-company', data_vencimento: '2027-01-20', linhas: [] }),
  }, env)

  assert.equal(response.status, 200)
  assert.equal(sqlite.prepare('SELECT categoria_id FROM contas_apagar').get().categoria_id, 'share-cat-company')
  assert.equal(sqlite.prepare('SELECT categoria_cliente_id FROM lancamentos').get().categoria_cliente_id, null)
  assert.equal(sqlite.prepare('SELECT status FROM contas_apagar').get().status, 'EM_ABERTO')
})

test('recusa programação de recibo de colaborador ainda não emitido', async (t) => {
  const { app, env, sqlite } = ambiente({ status: 'PDF_PENDENTE' })
  t.after(() => sqlite.close())

  const response = await app.request('/api/financeiro/recibos/recibo-1/programar-contas-apagar', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ categoria_id: 'cliente-cat', data_vencimento: '2027-01-15', linhas: [] }),
  }, env)

  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'recibo_precisa_estar_emitido' })
})

test('materializa despesa Share de colaborador sem rateio e converte categoria Cliente para Share', () => {
  const inicioBuilder = financeKernel.indexOf('async function buildReceiptColaborador(')
  const fimBuilder = financeKernel.indexOf('async function buildReceiptPagamento(', inicioBuilder)
  const builder = financeKernel.slice(inicioBuilder, fimBuilder)
  assert.match(builder, /WHERE categoria_cliente_id = \? ORDER BY id LIMIT 1/)
  assert.match(builder, /categoria_id: categoriaShare\.id/)
  assert.match(builder, /categoria_cliente_id: categoriaCliente\?\.id \?\? null/)
  assert.match(builder, /tipo_caixa: 'SHARE'/)
  assert.match(builder, /sem_rateio: true/)
  assert.match(builder, /idempotency_key: `recibo-colaborador:\$\{receiptId\}`/)

  const inicioProgramacao = receiptRoutes.indexOf('async function programarReciboColaborador(')
  const fimProgramacao = receiptRoutes.indexOf('\n}\n', inicioProgramacao)
  const programacao = receiptRoutes.slice(inicioProgramacao, fimProgramacao)
  assert.match(programacao, /await finalizarRecibo\(db, String\(receipt\.id\), userId, \{ data_vencimento: dataVencimento \}\)/)
  assert.match(programacao, /rateio_ids: \[\]/)
})
