import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Hono } from 'hono';
import { movimentosHoldingRoutes } from '../src/financeiro/movimentosHoldingRoutes.ts';

function ambiente() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE movimentos_holding (
      id TEXT PRIMARY KEY, tipo_caixa TEXT, holding_id TEXT, fluxo TEXT, status TEXT,
      data_pagamento TEXT, conta_bancaria_id TEXT, valor_centavos INTEGER, pago_diretamente INTEGER DEFAULT 0,
      forma_pagamento TEXT, comprovante_url TEXT, registrado_por TEXT, atualizado_em TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE lancamentos (
      id TEXT PRIMARY KEY, escopo_financeiro TEXT, aeronave_id TEXT, descricao TEXT,
      categoria_nome TEXT, grupo_categoria TEXT, fluxo TEXT, tipo_caixa TEXT,
      valor_centavos INTEGER, status TEXT, data_emissao TEXT, data_vencimento TEXT,
      origem_tipo TEXT, origem_id TEXT, idempotency_key TEXT, criado_por TEXT
    );
    CREATE TABLE contas_bancarias (id TEXT PRIMARY KEY, tipo_caixa TEXT, holding_id TEXT, ativo INTEGER);
    CREATE TABLE contas_areceber (
      id TEXT, movimentos_id TEXT, lancamentos_id TEXT, aeronave_id TEXT,
      data_vencimento TEXT, valor_centavos INTEGER, descricao TEXT, categoria_nome TEXT,
      origem_tipo TEXT, origem_id TEXT, idempotency_key TEXT, criado_por TEXT, status TEXT
    );
    CREATE TABLE financeiro_baixa_revisoes (chave TEXT PRIMARY KEY, revisao INTEGER NOT NULL);
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, tipo_user TEXT, departamento TEXT, status TEXT, nome_exibicao TEXT, nome_completo TEXT);
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);
    CREATE TABLE rateio_hold (
      id TEXT, movimento_id TEXT, status TEXT, data_pagamento TEXT,
      valor_pago_real_centavos INTEGER, valor_rateado_centavos INTEGER,
      pago_diretamente INTEGER DEFAULT 0, registrado_por TEXT, atualizado_em TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE contas_apagar (
      id TEXT, movimentos_id TEXT, status TEXT, data_pagamento TEXT,
      banco_pagamento TEXT, comprovante_pagamento_url TEXT, atualizado_em TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE envio_despesas (id TEXT, movimentos_holding_id TEXT, movimentacao_id TEXT, criado_por TEXT, descricao TEXT, status TEXT, atualizado_em TEXT);
    INSERT INTO movimentos_holding(id,tipo_caixa,holding_id,fluxo,status,valor_centavos) VALUES ('m','HOLD','h','SAIDA','EM_ABERTO',10000);
    INSERT INTO rateio_hold(id,movimento_id,status,valor_pago_real_centavos,valor_rateado_centavos) VALUES ('r','m','EM_ABERTO',0,10000);
    INSERT INTO contas_apagar(id,movimentos_id,status) VALUES ('ap','m','EM_ABERTO');
    INSERT INTO contas_bancarias(id,tipo_caixa,holding_id,ativo) VALUES ('share','SHARE',NULL,1),('holding','HOLDING','h',1);
    INSERT INTO user_profiles(id,tipo_user,status,nome_exibicao) VALUES ('u','financeiro','ativo','Usuário Teste');
  `);
  const prepare = (sql, values = []) => ({
    bind(...args) { return prepare(sql, args); },
    async first() { return sqlite.prepare(sql).get(...values) ?? null; },
    async all() { return { results: sqlite.prepare(sql).all(...values) }; },
    async run() { return { meta: sqlite.prepare(sql).run(...values) }; },
  });
  const env = { SHARE_DB: { prepare, async batch(statements) { for (const statement of statements) await statement.run(); } } };
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('userId', 'u'); await next(); });
  app.route('/api/financeiro', movimentosHoldingRoutes);
  return { sqlite, app, env };
}

test('baixa feita no caixa Share valida e registra a conta Share', async (t) => {
  const { sqlite, app, env } = ambiente();
  t.after(() => sqlite.close());
  const response = await app.request('/api/financeiro/movimentos-holding/m/baixa', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data_pagamento: '2026-12-02', conta_bancaria_id: 'share', caixa_origem: 'SHARE' }),
  }, env);
  assert.equal(response.status, 200);
  const movimento = { ...sqlite.prepare("SELECT status,conta_bancaria_id,pago_diretamente,registrado_por FROM movimentos_holding WHERE id='m'").get() };
  assert.deepEqual(movimento, { status: 'PAGO', conta_bancaria_id: 'share', pago_diretamente: 0, registrado_por: 'Usuário Teste' });
  assert.equal(sqlite.prepare("SELECT banco_pagamento FROM contas_apagar WHERE movimentos_id='m'").get().banco_pagamento, 'share');
  const reembolso = { ...sqlite.prepare("SELECT movimentos_id, valor_centavos, status, origem_tipo FROM contas_areceber WHERE movimentos_id='m'").get() };
  assert.deepEqual(reembolso, { movimentos_id: 'm', valor_centavos: 10000, status: 'EM_ABERTO', origem_tipo: 'REEMBOLSO_HOLDING' });
});

test('baixa Share repetida não duplica o reembolso da Holding', async (t) => {
  const { sqlite, app, env } = ambiente();
  t.after(() => sqlite.close());
  const body = { data_pagamento: '2026-12-02', conta_bancaria_id: 'share', caixa_origem: 'SHARE' };
  const request = () => app.request('/api/financeiro/movimentos-holding/m/baixa', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, env);
  assert.equal((await request()).status, 200);
  assert.equal((await request()).status, 200);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM contas_areceber WHERE movimentos_id='m'").get().total, 1);
});

test('baixa feita no caixa Holding aceita pagamento direto sem conta e marca rateios', async (t) => {
  const { sqlite, app, env } = ambiente();
  t.after(() => sqlite.close());
  const response = await app.request('/api/financeiro/movimentos-holding/m/baixa', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data_pagamento: '2026-12-02', caixa_origem: 'HOLDING', pago_diretamente: true }),
  }, env);
  assert.equal(response.status, 200);
  const movimento = { ...sqlite.prepare("SELECT status,conta_bancaria_id,pago_diretamente,registrado_por FROM movimentos_holding WHERE id='m'").get() };
  assert.deepEqual(movimento, { status: 'PAGO', conta_bancaria_id: null, pago_diretamente: 1, registrado_por: 'Usuário Teste' });
  const rateio = { ...sqlite.prepare("SELECT status,pago_diretamente,valor_pago_real_centavos FROM rateio_hold WHERE id='r'").get() };
  assert.deepEqual(rateio, { status: 'PAGO', pago_diretamente: 1, valor_pago_real_centavos: 10000 });
  assert.equal(sqlite.prepare("SELECT banco_pagamento FROM contas_apagar WHERE movimentos_id='m'").get().banco_pagamento, null);
});

test('reembolso de viagem ao tripulante só é baixado com a conta da própria holding', async (t) => {
  const { sqlite, app, env } = ambiente();
  t.after(() => sqlite.close());
  const id = 'relatorio-holding-reembolso:relatorio:tripulante_1';
  sqlite.prepare("INSERT INTO movimentos_holding (id,tipo_caixa,holding_id,fluxo,status,valor_centavos) VALUES (?,'HOLD','h','SAIDA','EM_ABERTO',2500)").run(id);
  sqlite.exec("INSERT INTO contas_bancarias VALUES ('outra','HOLDING','outra-holding',1)");
  const baixar = (dados) => app.request(`/api/financeiro/movimentos-holding/${encodeURIComponent(id)}/baixa`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data_pagamento: '2026-12-02', ...dados }),
  }, env);
  for (const dados of [
    { caixa_origem: 'SHARE', conta_bancaria_id: 'share' },
    { caixa_origem: 'HOLDING', pago_diretamente: true },
    { caixa_origem: 'HOLDING', conta_bancaria_id: 'outra' },
  ]) assert.equal((await baixar(dados)).status, 400);
  assert.equal((await baixar({ caixa_origem: 'HOLDING', conta_bancaria_id: 'holding' })).status, 200);
  assert.deepEqual({ ...sqlite.prepare('SELECT status, conta_bancaria_id FROM movimentos_holding WHERE id = ?').get(id) },
    { status: 'PAGO', conta_bancaria_id: 'holding' });
  for (const tabela of ['lancamentos', 'contas_areceber']) {
    assert.equal(sqlite.prepare(`SELECT count(*) AS total FROM ${tabela}`).get().total, 0);
  }
});
