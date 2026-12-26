import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { registrarMovimentacaoHolding } from '../src/financeiro/FinanceiroOperations.ts'

function bancoDeTeste() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE user_profiles (id TEXT, status TEXT, tipo_user TEXT, departamento TEXT);
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);
    CREATE TABLE holdings (id TEXT PRIMARY KEY, aeronave_id TEXT);
    CREATE TABLE aeronave (id TEXT PRIMARY KEY, modelo TEXT, status TEXT);
    CREATE TABLE hold_socios (id TEXT PRIMARY KEY, holding_id TEXT);
    CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, socio_id TEXT, aeronave_id TEXT, status TEXT);
    CREATE TABLE contas_bancarias (id TEXT PRIMARY KEY, tipo_caixa TEXT, holding_id TEXT, ativo INTEGER);
    CREATE TABLE categoria_movimentacao_cliente (
      id TEXT PRIMARY KEY, nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT,
      subcategoria_3 TEXT, subcategoria_4 TEXT
    );
    CREATE TABLE movimentos_holding (
      id TEXT PRIMARY KEY, holding_id TEXT, socio_id TEXT, aeronave_id TEXT, tipo_caixa TEXT,
      data_emissao TEXT, data_vencimento TEXT, periodicidade TEXT, descricao TEXT, numero_doc TEXT,
      fornecedor_id TEXT, fornecedor_nome TEXT, categoria_id TEXT, categoria_nome TEXT,
      subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      grupo_categoria TEXT, fluxo TEXT, valor_centavos INTEGER, status TEXT, data_pagamento TEXT,
      conta_bancaria_id TEXT, forma_pagamento TEXT, pago_diretamente INTEGER, observacoes TEXT,
      criado_por TEXT, idempotency_key TEXT
    );
    CREATE TABLE rateio_hold (
      id TEXT PRIMARY KEY, movimento_id TEXT, aeronave_id TEXT, socio_id TEXT, data_emissao TEXT,
      data_vencimento TEXT, data_pagamento TEXT, categoria_id TEXT, categoria_nome TEXT,
      subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      tipo_rateio TEXT, percentual_sociedade REAL, percentual_uso REAL, valor_total_centavos INTEGER,
      valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, status TEXT,
      descricao_despesa TEXT, fornecedor_id TEXT, fornecedor TEXT, observacoes TEXT
    );
    INSERT INTO user_profiles VALUES ('financeiro', 'ativo', 'financeiro', NULL);
    INSERT INTO holdings VALUES ('holding-1', 'aeronave-1');
    INSERT INTO aeronave VALUES ('aeronave-1', 'Cessna 172', 'ativa');
    INSERT INTO hold_socios VALUES ('socio-1', 'holding-1');
    INSERT INTO cotista_aeronave VALUES ('cotista-1', 'socio-1', 'aeronave-1', 'ativo');
    INSERT INTO contas_bancarias VALUES ('conta-1', 'HOLDING', 'holding-1', 1);
  `)

  const db = {
    prepare(sql) {
      let values = []
      return {
        bind(...args) { values = args; return this },
        async first() { return sqlite.prepare(sql).get(...values) ?? null },
        async all() { return { results: sqlite.prepare(sql).all(...values) } },
        async run() {
          const result = sqlite.prepare(sql).run(...values)
          return { meta: { changes: Number(result.changes) } }
        },
      }
    },
    async batch(statements) {
      sqlite.exec('BEGIN')
      try {
        const results = []
        for (const statement of statements) results.push(await statement.run())
        sqlite.exec('COMMIT')
        return results
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }
  return { db, sqlite }
}

const aporte = {
  holding_id: 'holding-1',
  socio_id: 'socio-1',
  aeronave_id: 'aeronave-1',
  data_emissao: '2026-12-15',
  descricao: 'Aporte do sócio',
  fluxo: 'APORTE',
  valor_centavos: 125000,
  categoria_nome: 'categoria ignorada',
  grupo_categoria: 'grupo ignorado',
  tipo_rateio: 'EXTRA',
  conta_bancaria_id: 'conta-1',
  forma_pagamento: 'PIX',
}

test('aporte registra aeronave, categoria fixa, conta e rateio recebido de 100% ao depositante', async () => {
  const { db, sqlite } = bancoDeTeste()
  await registrarMovimentacaoHolding(db, aporte, 'financeiro')

  const movimento = sqlite.prepare('SELECT * FROM movimentos_holding').get()
  assert.equal(movimento.aeronave_id, 'aeronave-1')
  assert.equal(movimento.socio_id, 'socio-1')
  assert.equal(movimento.categoria_nome, 'ENTRADA BANCARIA')
  assert.equal(movimento.grupo_categoria, 'APORTE CLIENTE')
  assert.equal(movimento.conta_bancaria_id, 'conta-1')
  assert.equal(movimento.forma_pagamento, 'PIX')
  assert.equal(movimento.data_pagamento, '2026-12-15')
  assert.equal(movimento.status, 'APORTE_MENSAL')
  assert.equal(movimento.data_vencimento, null)

  const rateio = sqlite.prepare('SELECT * FROM rateio_hold').get()
  assert.equal(rateio.socio_id, 'socio-1')
  assert.equal(rateio.tipo_rateio, 'FIXO')
  assert.equal(rateio.percentual_sociedade, 100)
  assert.equal(rateio.valor_rateado_centavos, 125000)
  assert.equal(rateio.valor_pago_real_centavos, 125000)
  assert.equal(rateio.status, 'RECEBIDO')
})

test('aporte rejeita sócio sem vínculo ativo com a aeronave', async () => {
  const { db, sqlite } = bancoDeTeste()
  sqlite.prepare("UPDATE cotista_aeronave SET status = 'inativo'").run()

  await assert.rejects(
    registrarMovimentacaoHolding(db, aporte, 'financeiro'),
    error => error?.code === 'socio_aporte_sem_vinculo_aeronave',
  )
})

test('aporte exige conta bancária e forma de pagamento', async () => {
  const { db } = bancoDeTeste()

  await assert.rejects(
    registrarMovimentacaoHolding(db, { ...aporte, conta_bancaria_id: null }, 'financeiro'),
    error => error?.code === 'dados_aporte_incompletos',
  )
})

test('movimento holding exige subcategoria e persiste a posição cadastrada na categoria cliente', async () => {
  const { db, sqlite } = bancoDeTeste()
  sqlite.exec("INSERT INTO categoria_movimentacao_cliente VALUES ('cat-cma', 'SEGUROS', NULL, 'outro', 'C.M.A', NULL)")
  const movimento = {
    holding_id: 'holding-1', socio_id: 'socio-1', aeronave_id: 'aeronave-1',
    data_emissao: '2026-12-15', data_vencimento: '2027-01-15', periodicidade: 'ANUAL',
    descricao: 'Certificado médico', fluxo: 'SAIDA', valor_centavos: 10000,
    categoria_id: 'cat-cma', subcategoria_3: 'C.M.A',
    rateios: [{ socio_id: 'socio-1', percentual: 100, valor_centavos: 10000 }],
  }
  await assert.rejects(registrarMovimentacaoHolding(db, { ...movimento, subcategoria_3: null }, 'financeiro'),
    error => error?.code === 'subcategoria_cliente_obrigatoria')
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 0)

  await registrarMovimentacaoHolding(db, movimento, 'financeiro')
  const storedMovement = sqlite.prepare('SELECT categoria_id, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4 FROM movimentos_holding').get()
  const storedRateio = sqlite.prepare('SELECT categoria_id, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4 FROM rateio_hold').get()
  for (const stored of [storedMovement, storedRateio]) assert.deepEqual({ ...stored }, {
    categoria_id: 'cat-cma', subcategoria_1: null, subcategoria_2: null, subcategoria_3: 'C.M.A', subcategoria_4: null,
  })
})

test('movimento holding exige periodicidade para manutenção de aeronave', async () => {
  const { db, sqlite } = bancoDeTeste()
  sqlite.exec("INSERT INTO categoria_movimentacao_cliente VALUES ('cat-manutencao', 'MANUTENÇÃO AERONAVE', NULL, NULL, NULL, NULL)")
  await assert.rejects(registrarMovimentacaoHolding(db, {
    holding_id: 'holding-1', socio_id: 'socio-1', aeronave_id: 'aeronave-1',
    data_emissao: '2026-12-15', data_vencimento: '2027-01-15', descricao: 'Manutenção programada',
    fluxo: 'SAIDA', valor_centavos: 10000, categoria_id: 'cat-manutencao',
    rateios: [{ socio_id: 'socio-1', percentual: 100, valor_centavos: 10000 }],
  }, 'financeiro'), error => error?.code === 'periodicidade_categoria_obrigatoria')
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 0)
})

test('rateio do aporte não aparece como cobrança no balanço da aeronave', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE lancamentos (id TEXT, aeronave_id TEXT, origem_tipo TEXT, origem_id TEXT);
    CREATE TABLE envio_despesas (
      id TEXT, aeronave_id TEXT, tipo_caixa TEXT, tipo TEXT, lancamento_id TEXT,
      movimentos_holding_id TEXT, movimentacao_id TEXT
    );
    CREATE TABLE rateio_despesas (
      id TEXT, aeronave_id TEXT, cotista_id TEXT, lancamento_id TEXT, data_emissao TEXT,
      categoria_nome TEXT, descricao_despesa TEXT, tipo_rateio TEXT, valor_rateado_centavos INTEGER,
      valor_pago_real_centavos INTEGER, pago_por TEXT, pago_diretamente INTEGER, data_pagamento TEXT, status TEXT
    );
    CREATE TABLE movimentos_holding (id TEXT, aeronave_id TEXT, tipo_caixa TEXT, fluxo TEXT);
    CREATE TABLE hold_socios (id TEXT, holding_id TEXT);
    CREATE TABLE cotista_aeronave (id TEXT, socio_id TEXT, aeronave_id TEXT);
    CREATE TABLE rateio_hold (
      id TEXT, movimento_id TEXT, aeronave_id TEXT, socio_id TEXT, data_emissao TEXT,
      categoria_nome TEXT, descricao_despesa TEXT, tipo_rateio TEXT, valor_rateado_centavos INTEGER,
      valor_pago_real_centavos INTEGER, pago_por TEXT, pago_diretamente INTEGER, data_pagamento TEXT, status TEXT,
      origem_tipo TEXT, origem_id TEXT
    );
  `)
  sqlite.exec(await readFile(new URL('../migrations/20261215_aportes_holding_balanco.sql', import.meta.url), 'utf8'))
  sqlite.exec(`
    INSERT INTO hold_socios VALUES ('socio-1', 'holding-1');
    INSERT INTO cotista_aeronave VALUES ('cotista-1', 'socio-1', 'aeronave-1');
    INSERT INTO movimentos_holding VALUES
      ('aporte-1', 'aeronave-1', 'HOLD', 'APORTE'),
      ('despesa-1', 'aeronave-1', 'HOLD', 'SAIDA');
    INSERT INTO rateio_hold VALUES
      ('rateio-aporte', 'aporte-1', 'aeronave-1', 'socio-1', '2026-12-15', 'ENTRADA BANCARIA', 'Aporte', 'FIXO', 125000, 125000, NULL, 0, '2026-12-15', 'RECEBIDO', NULL, NULL),
      ('rateio-despesa', 'despesa-1', 'aeronave-1', 'socio-1', '2026-12-15', 'Hangar', 'Despesa', 'FIXO', 50000, 0, NULL, 0, NULL, 'EM_ABERTO', NULL, NULL);
  `)

  const ids = sqlite.prepare('SELECT id FROM vw_balanco_rateios ORDER BY id').all().map(row => row.id)
  assert.deepEqual(ids, ['HOLD:rateio-despesa'])
})
