import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { planejarMigracao } from '../scripts/migrar-baixas-rateio.mjs';
import { parcelasDoRateio } from '../src/financeiro/baixasRateio.ts';
import { contextoBaixaCotista, pagamentosContextoBaixa, createClientExpenseRateios, createDirectExternalExpense } from '../src/financeiro/FinanceiroKernel.ts';
import { carregarDadosBalancoMensal } from '../src/financeiro/balancoMensalRoutes.ts';
import { Hono } from 'hono';
import { notasSaidaRoutes } from '../src/financeiro/notasSaidaRoutes.ts';

function banco() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE aeronave (id TEXT PRIMARY KEY);
    CREATE TABLE cliente (id TEXT PRIMARY KEY, razao_social TEXT);
    CREATE TABLE holdings (id TEXT PRIMARY KEY);
    CREATE TABLE hold_socios (id TEXT PRIMARY KEY, holding_id TEXT REFERENCES holdings(id), nome TEXT);
    CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, aeronave_id TEXT REFERENCES aeronave(id), cliente_id TEXT REFERENCES cliente(id), socio_id TEXT REFERENCES hold_socios(id), percentual_sociedade REAL, codigo_cliente TEXT, status TEXT);
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, tipo_user TEXT);
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);
    CREATE TABLE categoria_movimentacao_share (id TEXT PRIMARY KEY, nome TEXT, grupo_categoria TEXT);
    CREATE TABLE categoria_movimentacao_cliente (id TEXT PRIMARY KEY, nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT);
    CREATE TABLE fornecedores_favoritos (id TEXT PRIMARY KEY);
    CREATE TABLE contas_bancarias (id TEXT PRIMARY KEY, banco TEXT, numero_conta TEXT, ativo INTEGER, tipo_caixa TEXT, holding_id TEXT);
    CREATE TABLE lancamentos (
      id TEXT PRIMARY KEY, aeronave_id TEXT REFERENCES aeronave(id), cotista_aeronave_id TEXT,
      colaborador_id TEXT, periodicidade TEXT, data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, descricao TEXT,
      fornecedores_favoritos_id TEXT, fornecedor_nome TEXT, categoria_share_id TEXT REFERENCES categoria_movimentacao_share(id),
      categoria_cliente_id TEXT REFERENCES categoria_movimentacao_cliente(id), categoria_nome TEXT, grupo_categoria TEXT,
      fluxo TEXT NOT NULL CHECK(fluxo IN ('RECEITA','ESTORNO','DESPESA','REEMBOLSO','ENTRADA','SAIDA')),
      tipo_caixa TEXT NOT NULL CHECK(tipo_caixa IN ('SHARE','CLIENTE','HOLDING')), valor_centavos INTEGER NOT NULL CHECK(valor_centavos > 0),
      status TEXT CHECK(status IN ('EM_ABERTO','PAGO','RECEBIDO')), numero_nf TEXT, url_nf TEXT, numero_recibo TEXT, url_recibo TEXT,
      conta_bancaria_id TEXT, comprovante_url TEXT, forma_pagamento TEXT, pago_por TEXT, pago_diretamente INTEGER DEFAULT 0 CHECK(pago_diretamente IN (0,1)),
      origem_tipo TEXT, origem_id TEXT, idempotency_key TEXT, email_enviado_em TEXT, email_enviado_id TEXT, criado_por TEXT,
      escopo_financeiro TEXT, cliente_id TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT, atualizado_em TEXT
    );
    CREATE TABLE movimentos_holding (
      id TEXT PRIMARY KEY, holding_id TEXT REFERENCES holdings(id), socio_id TEXT REFERENCES hold_socios(id), aeronave_id TEXT,
      escopo_financeiro TEXT, data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, descricao TEXT,
      categoria_id TEXT REFERENCES categoria_movimentacao_cliente(id), categoria_nome TEXT, grupo_categoria TEXT, fornecedor_nome TEXT,
      subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      fluxo TEXT, tipo_caixa TEXT, valor_centavos INTEGER, status TEXT, numero_nf TEXT, url_nf TEXT, email_enviado_em TEXT,
      conta_bancaria_id TEXT, comprovante_url TEXT, forma_pagamento TEXT, pago_por TEXT, pago_diretamente INTEGER, criado_por TEXT, atualizado_em TEXT
    );
    CREATE TABLE notas_fiscais_saida (
      id TEXT PRIMARY KEY, numero TEXT NOT NULL, lancamentos_id TEXT, cotista_id TEXT REFERENCES cotista_aeronave(id), aeronave_id TEXT REFERENCES aeronave(id),
      valor_total REAL, percentual REAL, descricao_servico TEXT NOT NULL, nome_categoria TEXT, categoria_id TEXT, subcategoria_1 TEXT,
      data_emissao TEXT NOT NULL, data_vencimento TEXT, status TEXT DEFAULT 'EM_ABERTO', arquivo_pdf_url TEXT, atualizado_em TEXT
    );
    CREATE TABLE contas_areceber (
      id TEXT PRIMARY KEY, data_vencimento TEXT, data_recebimento TEXT, data_pagamento TEXT, valor_centavos INTEGER NOT NULL CHECK(valor_centavos > 0),
      categoria_id TEXT REFERENCES categoria_movimentacao_share(id), categoria_nome TEXT, descricao TEXT, aeronave_id TEXT REFERENCES aeronave(id),
      cotista_id TEXT REFERENCES cotista_aeronave(id), lancamentos_id TEXT REFERENCES lancamentos(id), movimentos_id TEXT REFERENCES movimentos_holding(id),
      nf_saida_id TEXT REFERENCES notas_fiscais_saida(id), recibos_saida_id TEXT,
      status TEXT NOT NULL DEFAULT 'EM_ABERTO' CHECK(status IN ('EM_ABERTO','RECEBIDO','EM_ATRASO','PAGO','CANCELADO')),
      banco_recebimento TEXT REFERENCES contas_bancarias(id), comprovante_recebimento_url TEXT, criado_por TEXT,
      atualizado_em TEXT, origem_tipo TEXT, origem_id TEXT, idempotency_key TEXT UNIQUE, escopo_financeiro TEXT DEFAULT 'FINANCEIRO'
    );
    CREATE TABLE rateio_hold (
      id TEXT PRIMARY KEY, movimento_id TEXT, aeronave_id TEXT NOT NULL REFERENCES aeronave(id), socio_id TEXT NOT NULL REFERENCES hold_socios(id),
      data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, categoria_id TEXT REFERENCES categoria_movimentacao_cliente(id), categoria_nome TEXT,
      subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      periodicidade TEXT CHECK(periodicidade IN ('ÚNICO','EVENTUAL','MENSAL','BIMESTRAL','TRIMESTRAL','SEMESTRAL','ANUAL','A CADA 50 H','A CADA 100 H')),
      tipo_rateio TEXT NOT NULL CHECK(tipo_rateio IN ('FIXO','VARIAVEL_POR_VOO','VARIAVEL_POR_HORA','VARIAVEL_POR_USO','VOO_EMPRESTIMO')),
      percentual_sociedade REAL, percentual_uso REAL, valor_total_centavos INTEGER NOT NULL CHECK(valor_total_centavos > 0),
      valor_rateado_centavos INTEGER NOT NULL CHECK(valor_rateado_centavos > 0), valor_pago_real_centavos INTEGER NOT NULL DEFAULT 0 CHECK(valor_pago_real_centavos >= 0),
      pago_por TEXT, pago_diretamente INTEGER DEFAULT 0 CHECK(pago_diretamente IN (0,1)),
      status TEXT NOT NULL CHECK(status IN ('EM_ABERTO','PAGO','PAGO_DIRETAMENTE','RECEBIDO','SAIDA','ESTORNO','EM_ATRASO','ENTRADA','AGUARDANDO_REEMBOLSO','REEMBOLSADO','CANCELADO')),
      descricao_despesa TEXT, observacoes TEXT, atualizado_em TEXT, origem_tipo TEXT, origem_id TEXT, documento_numero TEXT, documento_url TEXT,
      numero_voo TEXT, numero_nf TEXT, url_nf TEXT, url_doc TEXT, email_enviado_em TEXT
    );
    CREATE TABLE rateio_despesas (
      id TEXT PRIMARY KEY, lancamento_id TEXT, categoria_id TEXT REFERENCES categoria_movimentacao_cliente(id), categoria_nome TEXT,
      subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT, cotista_id TEXT, aeronave_id TEXT REFERENCES aeronave(id),
      tipo_rateio TEXT, periodicidade TEXT, data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, fornecedor_id TEXT,
      descricao_despesa TEXT, pago_por TEXT, pago_diretamente INTEGER, percentual_sociedade REAL, percentual_uso REAL,
      valor_total_centavos INTEGER, valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, status TEXT,
      numero_recibo TEXT, url_recibo TEXT, numero_nf TEXT, url_nf TEXT, email_enviado_em TEXT, origem_tipo TEXT, url_doc TEXT, atualizado_em TEXT
    );
    CREATE TABLE envio_despesas (
      id TEXT PRIMARY KEY, aeronave_id TEXT REFERENCES aeronave(id), tipo TEXT, tipo_caixa TEXT,
      descricao TEXT, valor REAL, valor_total_despesa REAL, status TEXT, data_despesa TEXT,
      lancamento_id TEXT, movimentacao_id TEXT, movimentos_holding_id TEXT, criado_por TEXT, atualizado_em TEXT
    );
    CREATE TABLE auditoria_financeira (id TEXT PRIMARY KEY, entidade TEXT, entidade_id TEXT, operacao TEXT, valor_anterior_centavos INTEGER, valor_novo_centavos INTEGER, usuario_id TEXT, motivo TEXT, idempotency_key TEXT);
    CREATE TABLE financeiro_vinculos (id TEXT PRIMARY KEY, origem_tipo TEXT, origem_id TEXT, destino_tipo TEXT, destino_id TEXT, tipo_vinculo TEXT);
    CREATE TABLE financeiro_baixa_revisoes (chave TEXT PRIMARY KEY, revisao INTEGER NOT NULL);
    CREATE TABLE reembolsos (id TEXT, conta_receber_id TEXT, lancamento_cliente_id TEXT);
    INSERT INTO aeronave VALUES ('av');
    INSERT INTO holdings VALUES ('dga');
    INSERT INTO hold_socios VALUES ('socio', 'dga', 'Sócio DGA');
    INSERT INTO cliente VALUES ('cliente', 'Cliente comum');
    INSERT INTO cotista_aeronave VALUES ('ca-hold', 'av', NULL, 'socio', 50, 'DGA', 'ativo'), ('ca-cliente', 'av', 'cliente', NULL, 33.33, 'CLI', 'ativo');
    INSERT INTO user_profiles VALUES ('admin','admin');
    INSERT INTO categoria_movimentacao_share VALUES ('receita','Receita Share','RECEITAS');
    INSERT INTO categoria_movimentacao_cliente VALUES ('despesa','Administração','Gestão',NULL,NULL,NULL);
    INSERT INTO contas_bancarias VALUES ('banco-share','SICRED','123',1,'SHARE',NULL);
  `);
  sqlite.exec(planejarMigracao(sql => sqlite.prepare(sql).all()));
  const prepare = (sql, values = []) => ({
    bind(...v) { return prepare(sql, v); },
    async first() { return sqlite.prepare(sql).get(...values) ?? null; },
    async all() { return { results: sqlite.prepare(sql).all(...values) }; },
    async run() { return sqlite.prepare(sql).run(...values); },
  });
  // D1 serializa batches atômicos; a fila evita transações SQLite sobrepostas no teste concorrente.
  let queue = Promise.resolve();
  const db = { prepare, batch(statements) {
    const operation = queue.then(async () => {
      sqlite.exec('BEGIN');
      try { const results = []; for (const statement of statements) results.push(await statement.run()); sqlite.exec('COMMIT'); return results; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    });
    queue = operation.catch(() => {});
    return operation;
  } };
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('userId', 'admin'); await next(); });
  app.route('/', notasSaidaRoutes);
  const request = async (body, path = '/notas-saida', method = 'POST') => {
    const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { SHARE_DB: db });
    return { status: response.status, body: await response.json() };
  };
  return { sqlite, request, db };
}
const payload = (overrides = {}) => ({
  numero: '123', cotista_id: 'ca-hold', aeronave_id: 'av', valor_total: 1500,
  descricao_servico: 'Gestão mensal', categoria_receita_id: 'receita', categoria_id: 'despesa',
  subcategoria_1: 'Gestão',
  data_emissao: '2026-11-20', data_vencimento: '2026-11-25', status: 'EM_ABERTO', idempotency_key: 'nova-nota', ...overrides,
});
const pago = (source, overrides = {}) => payload({ status: 'PAGO', data_pagamento: '2026-11-23', conta_bancaria_id: 'banco-share', forma_pagamento: 'PIX', comprovante_url: 'https://documentos.test/pagamento.pdf', saida_pagamento: source, ...overrides });

test('cria NF de hold_socios em aberto com FKs imediatas e categorias dos dois financeiros', async () => {
  const { sqlite, request } = banco();
  const result = await request(payload());
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const conta = sqlite.prepare('SELECT * FROM contas_areceber').get();
  const rateio = sqlite.prepare('SELECT * FROM rateio_hold').get();
  assert.equal(conta.cotista_id, 'ca-hold');
  assert.equal(conta.nf_saida_id, result.body.nota.id);
  assert.equal(rateio.socio_id, 'socio');
  assert.equal(rateio.movimento_id, conta.movimentos_id);
  assert.equal(rateio.categoria_id, 'despesa');
  assert.equal(conta.categoria_id, 'receita');
  assert.equal(rateio.valor_pago_real_centavos, 0);
  assert.equal(rateio.status, 'EM_ABERTO');
  assert.equal(sqlite.prepare('PRAGMA foreign_key_check').all().length, 0);
});

for (const source of ['DGA_BRADESCO', 'CONTA_COTISTA']) {
  test(`criação paga ${source}: quita nota, recebível e rateio, com comprovante e repetição sem duplicar`, async () => {
    const { sqlite, request } = banco();
    const result = await request(pago(source));
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const rateio = sqlite.prepare('SELECT * FROM rateio_hold').get();
    const payment = sqlite.prepare(`SELECT * FROM ${parcelasDoRateio('rateio_hold')}`).get();
    assert.equal(rateio.pago_diretamente, source === 'CONTA_COTISTA' ? 1 : 0);
    assert.equal(rateio.valor_pago_real_centavos, 150000);
    assert.equal(rateio.data_pagamento, '2026-11-23');
    assert.equal(rateio.status, 'PAGO');
    assert.equal(payment.tipo_pagador, source === 'CONTA_COTISTA' ? 'COTISTA' : 'HOLDING');
    assert.equal(payment.pagador_cotista_id, source === 'CONTA_COTISTA' ? 'ca-hold' : null);
    assert.equal(payment.pagador_holding_id, source === 'DGA_BRADESCO' ? 'dga' : null);
    assert.equal(payment.comprovante_url, 'https://documentos.test/pagamento.pdf');
    assert.equal(payment.conta_bancaria_id, 'banco-share');
    assert.equal(sqlite.prepare('SELECT status FROM contas_areceber').get().status, 'RECEBIDO');
    assert.equal(sqlite.prepare('SELECT status FROM movimentos_holding').get().status, 'PAGO');
    assert.equal(result.body.nota.status, 'RECEBIDO');
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${parcelasDoRateio('rateio_despesas')}`).get().n, 0);
    const replay = await request(pago(source));
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.nota.id, result.body.nota.id);
    for (const table of ['notas_fiscais_saida','contas_areceber','rateio_hold','movimentos_holding']) {
      assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 1, table);
    }
  });
}

test('nota paga de cliente comum também recebe e quita o espelho, sem holding', async () => {
  const { sqlite, request } = banco();
  const result = await request(pago(undefined, { cotista_id: 'ca-cliente' }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(sqlite.prepare('SELECT status FROM rateio_despesas').get().status, 'PAGO');
  assert.equal(sqlite.prepare("SELECT status FROM lancamentos WHERE tipo_caixa = 'CLIENTE'").get().status, 'PAGO');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 0);
});

for (const overrides of [{ data_pagamento: '' }, { data_pagamento: '2026-02-30' }, { conta_bancaria_id: 'inexistente' }, { saida_pagamento: undefined }]) {
  test(`dados de pagamento inválidos não persistem emissão: ${JSON.stringify(overrides)}`, async () => {
    const { sqlite, request } = banco();
    const result = await request(pago('CONTA_COTISTA', overrides));
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM notas_fiscais_saida').get().n, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n, 0);
  });
}

test('falha no histórico desfaz a nota, movimento, rateio e recebível juntos', async () => {
  const { sqlite, request } = banco();
  sqlite.exec("CREATE TRIGGER simular_falha BEFORE UPDATE OF baixas_json ON rateio_hold BEGIN SELECT RAISE(ABORT, 'falha simulada'); END");
  const result = await request(pago('DGA_BRADESCO'));
  assert.equal(result.status, 500);
  for (const table of ['notas_fiscais_saida','contas_areceber','rateio_hold','movimentos_holding','lancamentos']) {
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
});

for (const source of ['DGA_BRADESCO', 'CONTA_COTISTA']) {
  test(`baixa posterior de NF da holding: ${source}`, async () => {
    const { sqlite, request } = banco();
    const created = await request(payload());
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const payment = { idempotency_key: 'baixa-posterior', tipo_pagador: source === 'CONTA_COTISTA' ? 'COTISTA' : 'HOLDING', pagador_cotista_id: source === 'CONTA_COTISTA' ? 'ca-hold' : null, pagador_holding_id: source === 'DGA_BRADESCO' ? 'dga' : null, saida_pagamento: source, valor_centavos: 150000, data_pagamento: '2026-11-23', conta_bancaria_id: 'banco-share', comprovante_url: 'https://documentos.test/baixa.pdf' };
    const result = await request({ saida_pagamento: source, pagamentos: [payment] }, `/notas-saida/${created.body.nota.id}/dar-baixa`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(sqlite.prepare('SELECT pago_diretamente FROM rateio_hold').get().pago_diretamente, source === 'CONTA_COTISTA' ? 1 : 0);
    const replay = await request({ saida_pagamento: source, pagamentos: [payment] }, `/notas-saida/${created.body.nota.id}/dar-baixa`);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${parcelasDoRateio('rateio_hold')}`).get().n, 1);
    assert.equal(sqlite.prepare(`SELECT comprovante_url FROM ${parcelasDoRateio('rateio_hold')}`).get().comprovante_url, payment.comprovante_url);
  });
}

test('cotista_id da nota referencia cotista_aeronave; socio_id não substitui essa FK', async () => {
  const { sqlite, request } = banco();
  const result = await request(payload({ cotista_id: 'socio' }));
  assert.equal(result.status, 400);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM notas_fiscais_saida').get().n, 0);
});

test('PATCH não pode marcar nota paga sem histórico financeiro', async () => {
  const { sqlite, request } = banco();
  const result = await request(payload());
  const update = await request({ status: 'PAGO' }, `/notas-saida/${result.body.nota.id}`, 'PATCH');
  assert.equal(update.status, 409);
  assert.equal(update.body.code, 'status_exige_baixa');
  assert.equal(sqlite.prepare('SELECT status FROM contas_areceber').get().status, 'EM_ABERTO');
});

test('baixa simples com chave na raiz também resolve o cotista e o banco pelo ID', async () => {
  const { sqlite, request } = banco();
  sqlite.exec("INSERT INTO contas_bancarias VALUES ('outro-sicred','SICRED','456',1,'SHARE',NULL)");
  const created = await request(payload({ cotista_id: 'ca-cliente' }));
  const baixa = await request({ idempotency_key: 'baixa-simples', data_pagamento: '2026-11-23', conta_bancaria_id: 'outro-sicred', forma_pagamento: 'PIX' }, `/notas-saida/${created.body.nota.id}/dar-baixa`);
  assert.equal(baixa.status, 200, JSON.stringify(baixa.body));
  const payment = sqlite.prepare(`SELECT * FROM ${parcelasDoRateio('rateio_despesas')}`).get();
  assert.equal(payment.pagador_cotista_id, 'ca-cliente');
  assert.equal(payment.conta_bancaria_id, 'outro-sicred');
});

function prepararBalanco(sqlite) {
    sqlite.exec(`
      CREATE TABLE balanco_ajustes (id TEXT, origem_rateio_id TEXT, destino_rateio_id TEXT, valor_centavos INTEGER, motivo TEXT, aeronave_id TEXT);
      CREATE VIEW vw_balanco_rateios AS SELECT 'HOLD:' || r.id AS id, ca.id AS participante_id,
        'HOLD:' || hs.holding_id AS dominio, 'MOVIMENTO:' || r.movimento_id AS origem_chave,
        r.aeronave_id, r.categoria_nome, r.descricao_despesa, r.tipo_rateio, r.valor_rateado_centavos,
        r.valor_pago_real_centavos, r.pago_por, r.pago_diretamente, r.data_pagamento, r.status
        FROM rateio_hold r JOIN hold_socios hs ON hs.id = r.socio_id
        JOIN cotista_aeronave ca ON ca.socio_id = r.socio_id AND ca.aeronave_id = r.aeronave_id;
    `);
}

for (const source of ['DGA_BRADESCO', 'CONTA_COTISTA']) {
  test(`histórico e balanço da holding usam os eventos corretos: ${source}`, async () => {
    const { sqlite, request, db } = banco();
    const result = await request(pago(source));
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const share = sqlite.prepare("SELECT id FROM lancamentos WHERE tipo_caixa = 'SHARE'").get();
    const context = await contextoBaixaCotista(db, share.id);
    const history = await pagamentosContextoBaixa(db, context);
    assert.equal(history.length, 1);
    assert.equal(history[0].comprovante_url, 'https://documentos.test/pagamento.pdf');
    assert.equal(history[0].tipo_pagador, source === 'CONTA_COTISTA' ? 'COTISTA' : 'HOLDING');
    prepararBalanco(sqlite);
    const balance = await carregarDadosBalancoMensal(db, 'av', '2026-11-30');
    assert.equal(balance.pagamentos.length, 1);
    assert.equal(balance.pagamentos[0].rateioId, `HOLD:${sqlite.prepare('SELECT id FROM rateio_hold').get().id}`);
    const socio = balance.holdings[0].socios.find(s => s.id === 'ca-hold');
    assert.equal(socio.pagoCentavos, source === 'CONTA_COTISTA' ? 150000 : 0);
    assert.equal(sqlite.prepare('PRAGMA foreign_key_check').all().length, 0);
  });
}

test('exclusão da NF paga remove primeiro o histórico da holding e respeita todas as FKs', async () => {
  const { sqlite, request } = banco();
  const created = await request(pago('DGA_BRADESCO'));
  const response = await request(undefined, `/notas-saida/${created.body.nota.id}`, 'DELETE');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  for (const table of ['notas_fiscais_saida', 'contas_areceber', 'lancamentos', 'rateio_hold', 'movimentos_holding']) {
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
  assert.equal(sqlite.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('pagamentos parciais da holding mantêm saldo e aceitam repetição sem duplicar eventos', async () => {
  const { sqlite, request } = banco();
  const created = await request(payload());
  const url = `/notas-saida/${created.body.nota.id}/dar-baixa`;
  const payment = cents => ({ idempotency_key: `parcela-${cents}`, tipo_pagador: 'COTISTA', pagador_cotista_id: 'ca-hold', saida_pagamento: 'CONTA_COTISTA', valor_centavos: cents, data_pagamento: '2026-11-23', conta_bancaria_id: 'banco-share', comprovante_url: 'https://documentos.test/parcial.pdf' });
  const first = { saida_pagamento: 'CONTA_COTISTA', pagamentos: [payment(50000)] };
  assert.equal((await request(first, url)).status, 200);
  assert.equal((await request(first, url)).status, 200);
  assert.equal(sqlite.prepare('SELECT status FROM contas_areceber').get().status, 'EM_ABERTO');
  assert.equal(sqlite.prepare('SELECT valor_pago_real_centavos FROM rateio_hold').get().valor_pago_real_centavos, 50000);
  const final = await request({ saida_pagamento: 'CONTA_COTISTA', pagamentos: [payment(100000)] }, url);
  assert.equal(final.status, 200, JSON.stringify(final.body));
  assert.equal(sqlite.prepare('SELECT status FROM contas_areceber').get().status, 'RECEBIDO');
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${parcelasDoRateio('rateio_hold')}`).get().n, 2);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${parcelasDoRateio('rateio_despesas')}`).get().n, 0);
});

test('falha no histórico durante baixa posterior mantém nota e rateio em aberto', async () => {
  const { sqlite, request } = banco();
  const created = await request(payload());
  sqlite.exec("CREATE TRIGGER falha_baixa BEFORE UPDATE OF baixas_json ON rateio_hold BEGIN SELECT RAISE(ABORT, 'falha simulada'); END");
  const response = await request({ idempotency_key: 'falha-baixa', data_pagamento: '2026-11-23', conta_bancaria_id: 'banco-share', saida_pagamento: 'DGA_BRADESCO' }, `/notas-saida/${created.body.nota.id}/dar-baixa`);
  assert.equal(response.status, 500);
  assert.equal(sqlite.prepare('SELECT status FROM contas_areceber').get().status, 'EM_ABERTO');
  assert.equal(sqlite.prepare('SELECT status FROM notas_fiscais_saida').get().status, 'EM_ABERTO');
  assert.equal(sqlite.prepare('SELECT valor_pago_real_centavos FROM rateio_hold').get().valor_pago_real_centavos, 0);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${parcelasDoRateio('rateio_hold')}`).get().n, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM financeiro_baixa_revisoes').get().n, 0);
});

test('duas baixas concorrentes da holding não geram pagamento duplicado', async () => {
  const { sqlite, request } = banco();
  const created = await request(payload());
  const url = `/notas-saida/${created.body.nota.id}/dar-baixa`;
  const baixa = key => ({ idempotency_key: key, data_pagamento: '2026-11-23', conta_bancaria_id: 'banco-share', saida_pagamento: 'DGA_BRADESCO' });
  const results = await Promise.all([request(baixa('primeira-baixa'), url), request(baixa('segunda-baixa'), url)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${parcelasDoRateio('rateio_hold')}`).get().n, 1);
  assert.equal(sqlite.prepare(`SELECT SUM(valor_centavos) AS valor FROM ${parcelasDoRateio('rateio_hold')}`).get().valor, 150000);
});

test('NF com parcela anterior registrada no rateio aceita só o saldo e mantém as datas', async () => {
  const { sqlite, request } = banco();
  const nota = await request(payload());
  sqlite.exec("UPDATE rateio_hold SET valor_pago_real_centavos=50000, data_pagamento='2026-11-21', pago_diretamente=1, pago_por='ca-hold'");
  const pagamento = { idempotency_key: 'saldo-legado', tipo_pagador: 'COTISTA', pagador_cotista_id: 'ca-hold',
    saida_pagamento: 'CONTA_COTISTA', valor_centavos: 100000, data_pagamento: '2026-11-23', conta_bancaria_id: 'banco-share' };
  const url = `/notas-saida/${nota.body.nota.id}/dar-baixa`;
  assert.equal((await request({ saida_pagamento: 'CONTA_COTISTA', pagamentos: [pagamento] }, url)).status, 200);
  assert.equal(sqlite.prepare('SELECT status FROM contas_areceber').get().status, 'RECEBIDO');
  const parcelas = JSON.parse(sqlite.prepare('SELECT baixas_json FROM rateio_hold').get().baixas_json);
  assert.deepEqual(parcelas.map(p => [p.valor_centavos, p.data_pagamento]), [[50000, '2026-11-21'], [100000, '2026-11-23']]);
});

test('saldo bancário da holding considera só a parcela DGA e sua data efetiva', async () => {
  const { sqlite, request, db } = banco();
  prepararBalanco(sqlite);
  const nota = await request(payload());
  const url = `/notas-saida/${nota.body.nota.id}/dar-baixa`;
  for (const [saida, valor, data] of [['DGA_BRADESCO', 50000, '2026-11-21'], ['CONTA_COTISTA', 100000, '2026-11-24']]) {
    const pagamento = { saida_pagamento: saida, idempotency_key: saida, valor_centavos: valor, data_pagamento: data,
      conta_bancaria_id: 'banco-share', ...(saida === 'DGA_BRADESCO' ? { tipo_pagador: 'HOLDING', pagador_holding_id: 'dga' } : { tipo_pagador: 'COTISTA', pagador_cotista_id: 'ca-hold' }) };
    assert.equal((await request({ saida_pagamento: saida, pagamentos: [pagamento] }, url)).status, 200);
  }
  for (const [fim, saldo, pessoal] of [['2026-11-20', 0, 0], ['2026-11-21', -50000, 0], ['2026-11-24', -50000, 100000]]) {
    const { holdings } = await carregarDadosBalancoMensal(db, 'av', fim);
    assert.equal(holdings[0].saldoMovimentosAeronaveCentavos, saldo);
    assert.equal(holdings[0].socios[0].pagoCentavos, pessoal);
  }
});

test('converter envio direto de cliente cria rateios vinculados ao envio, sem lançamento no caixa', async () => {
  const { sqlite, db } = banco();
  sqlite.exec("INSERT INTO envio_despesas(id,aeronave_id,tipo,tipo_caixa,descricao,valor,status) VALUES ('envio','av','cliente','CLIENTE','Hangar',150,'EMAIL_ENVIADO')");
  const envio = { lancamento_id: 'envio', data: '2026-11-24', descricao: 'Hangar', valor_centavos: 15000,
    cotista_aeronave_id: 'ca-cliente', aeronave_id: 'av', categoria_cliente_id: 'despesa' };
  const criado = await createClientExpenseRateios(db, envio, 'admin', { internal: true });
  const repetido = await createClientExpenseRateios(db, envio, 'admin', { internal: true });
  assert.deepEqual(repetido.rateio_ids, criado.rateio_ids);
  assert.equal(repetido.idempotent,true);
  const registro = sqlite.prepare('SELECT * FROM rateio_despesas WHERE lancamento_id=?').all('envio');
  assert.equal(registro.length,1);
  assert.equal(registro[0].status,'EM_ABERTO');
  assert.equal(registro[0].valor_rateado_centavos,15000);
  assert.equal(registro[0].cotista_id,'ca-cliente');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n,0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n,0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM contas_areceber').get().n,0);
  assert.equal(sqlite.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('não converte rateio de cliente se o envio não existir ou for de outra aeronave', async()=>{
  const {sqlite,db}=banco();
  const envio={lancamento_id:'envio',data:'2026-11-24',descricao:'Hangar',valor_centavos:15000,
    cotista_aeronave_id:'ca-cliente',aeronave_id:'av',categoria_cliente_id:'despesa'};
  await assert.rejects(createClientExpenseRateios(db,envio,'admin',{internal:true}),{code:'envio_despesa_invalido'});
  sqlite.exec("INSERT INTO aeronave VALUES ('outra'); INSERT INTO envio_despesas(id,aeronave_id,tipo,tipo_caixa) VALUES ('envio','outra','cliente','CLIENTE')");
  await assert.rejects(createClientExpenseRateios(db,envio,'admin',{internal:true}),{code:'envio_despesa_invalido'});
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM rateio_despesas').get().n,0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n,0);
});

for (const holding of [false, true]) {
  test(`despesa paga diretamente pelo cotista usa o caixa correto (holding=${holding})`, async () => {
    const { sqlite, db } = banco();
    sqlite.prepare('INSERT INTO envio_despesas(id,aeronave_id,tipo,tipo_caixa,valor,valor_total_despesa,status) VALUES (?,?,?,?,?,?,?)').run('envio','av','cliente',holding?'HOLDING':'CLIENTE',150,150,'EMAIL_ENVIADO');
    const cotista = holding ? 'ca-hold' : 'ca-cliente';
    const comando = { lancamento_id: 'envio', data: '2026-11-24', descricao: 'Despesa direta', valor_centavos: 15000,
      idempotency_key: 'direta', tipo_caixa: holding ? 'HOLDING' : 'CLIENTE', aeronave_id: 'av', categoria_cliente_id: 'despesa',
      subcategoria_1: 'Gestão', cotista_aeronave_id: cotista, pago_diretamente: true, comprovante_url: 'pago.pdf' };
    const criado = await createDirectExternalExpense(db, comando, 'admin', { internal: true });
    const replay = await createDirectExternalExpense(db, comando, 'admin', { internal: true });
    assert.equal(replay.idempotent, true);
    assert.equal(replay.lancamento_id, criado.lancamento_id);
    assert.equal(replay.movimento_holding_id, criado.movimento_holding_id);
    const rateio = holding ? 'rateio_hold' : 'rateio_despesas';
    const vinculo = holding ? 'movimento_id' : 'lancamento_id';
    const registro = sqlite.prepare(`SELECT * FROM ${rateio} WHERE ${vinculo}=?`).get('envio');
    assert.equal(registro.pago_diretamente,1);
    assert.equal(registro.status,holding?'PAGO':'PAGO_DIRETAMENTE');
    assert.equal(registro.valor_rateado_centavos,15000);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n,0);
    if (holding) {
      const movimento=sqlite.prepare("SELECT * FROM movimentos_holding WHERE id='envio'").get();
      assert.equal(movimento.pago_diretamente,1);
      assert.equal(movimento.comprovante_url,'pago.pdf');
      assert.equal(movimento.conta_bancaria_id,null);
    } else {
      assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n,0);
      const fonte=sqlite.prepare("SELECT * FROM envio_despesas WHERE id='envio'").get();
      assert.equal(fonte.lancamento_id,'envio');
      assert.equal(fonte.movimentacao_id,null);
    }
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM contas_areceber').get().n,0);
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
    const parcelas = JSON.parse(sqlite.prepare(`SELECT baixas_json FROM ${rateio}`).get().baixas_json);
    assert.equal(parcelas.length, 1);
    assert.equal(parcelas[0].pagador_cotista_id, cotista);
    assert.equal(parcelas[0].comprovante_url, 'pago.pdf');
    assert.equal(registro.valor_pago_real_centavos, 15000);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM lancamentos WHERE tipo_caixa='SHARE'").get().n, 0);
  });
}
