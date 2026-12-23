import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { financeiroRoutes } from '../src/financeiroRoutes.ts';
import { excluirLancamentosEmCascata } from '../src/financeiro/exclusaoLancamentos.ts';

function banco() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE lancamentos (id TEXT PRIMARY KEY, tipo_caixa TEXT, fluxo TEXT, status TEXT, valor_centavos INTEGER,
      origem_tipo TEXT, origem_id TEXT, idempotency_key TEXT, descricao TEXT, aeronave_id TEXT);
    CREATE TABLE contas_apagar (id TEXT PRIMARY KEY, lancamentos_id TEXT, status TEXT, valor_centavos INTEGER);
    CREATE TABLE contas_areceber (id TEXT PRIMARY KEY, lancamentos_id TEXT, status TEXT, valor_centavos INTEGER, idempotency_key TEXT);
    CREATE TABLE rateio_despesas (id TEXT PRIMARY KEY, lancamento_id TEXT, conta_apagar_id TEXT, conta_receber_id TEXT,
      cotista_id TEXT, status TEXT, valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, baixas_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE reembolsos (id TEXT PRIMARY KEY, conta_receber_id TEXT, lancamento_cliente_id TEXT, lancamento_origem_id TEXT, status TEXT);
    CREATE TABLE recibos (id TEXT PRIMARY KEY, lancamento_id TEXT, status TEXT);
    CREATE TABLE recibo_rateio (id TEXT PRIMARY KEY, recibo_id TEXT REFERENCES recibos(id), rateio_id TEXT REFERENCES rateio_despesas(id));
    CREATE TABLE custos_voos_emprestimo (id TEXT PRIMARY KEY, lancamento_id TEXT);
    CREATE TABLE envio_despesas (id TEXT PRIMARY KEY, lancamento_id TEXT, descricao TEXT);
    CREATE TABLE financeiro_vinculos (id TEXT PRIMARY KEY, origem_tipo TEXT, origem_id TEXT, destino_tipo TEXT, destino_id TEXT);
    CREATE TABLE financeiro_baixa_revisoes (chave TEXT PRIMARY KEY, revisao INTEGER NOT NULL);
    CREATE TABLE auditoria_financeira (id TEXT PRIMARY KEY, entidade TEXT, entidade_id TEXT, operacao TEXT, motivo TEXT, usuario_id TEXT);
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, status TEXT, tipo_user TEXT, departamento TEXT, nome_exibicao TEXT, nome_completo TEXT);
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);

    -- Reembolso completo: despesa cliente, saída Share ao fornecedor, entrada Share e recebível.
    INSERT INTO lancamentos VALUES
      ('cliente-saida', 'CLIENTE', 'SAIDA', 'EM_ABERTO', 142418, 'REEMBOLSO', 'reemb-1', NULL, 'Reembolso manutenção', 'av-1'),
      ('share-saida', 'SHARE', 'SAIDA', 'EM_ABERTO', 142418, 'REEMBOLSO', 'reemb-1', NULL, 'Reembolso manutenção', 'av-1'),
      ('share-entrada', 'SHARE', 'ENTRADA', 'EM_ABERTO', 142418, 'REEMBOLSO', 'reemb-1', NULL, 'Entrada reembolso', 'av-1'),
      ('outra-despesa', 'CLIENTE', 'SAIDA', 'EM_ABERTO', 5000, 'MANUAL', NULL, NULL, 'Sem relação', 'av-1');
    INSERT INTO contas_apagar VALUES ('cp-share-saida', 'share-saida', 'EM_ABERTO', 142418), ('cp-outra', 'outra-despesa', 'EM_ABERTO', 5000);
    INSERT INTO contas_areceber VALUES ('conta-reembolso', 'share-entrada', 'EM_ABERTO', 142418, NULL);
    INSERT INTO rateio_despesas VALUES ('r-estancia', 'cliente-saida', NULL, NULL, 'estancia', 'EM_ABERTO', 71209, 0, '[]'),
      ('r-outro', 'cliente-saida', NULL, NULL, 'outro', 'EM_ABERTO', 71209, 0, '[]'),
      ('r-saida', 'share-saida', 'cp-share-saida', NULL, 'estancia', 'EM_ABERTO', 142418, 0, '[]'),
      ('r-outra', 'outra-despesa', 'cp-outra', NULL, 'estancia', 'EM_ABERTO', 5000, 0, '[]');
    INSERT INTO reembolsos VALUES ('reemb-1', 'conta-reembolso', 'cliente-saida', 'share-saida', 'PENDENTE');
    INSERT INTO recibos VALUES ('rec-1', 'cliente-saida', 'EMITIDO');
    INSERT INTO recibo_rateio VALUES ('rr-1', 'rec-1', 'r-estancia');
    INSERT INTO financeiro_vinculos VALUES ('v1', 'REEMBOLSO', 'reemb-1', 'LANCAMENTO', 'share-entrada');
    INSERT INTO financeiro_baixa_revisoes VALUES ('receber:conta-reembolso', 1);
    INSERT INTO user_profiles VALUES ('gestor', 'ATIVO', 'user', NULL, NULL, 'Gestor');
  `);
  const wrap = (query, params = []) => ({
    bind(...args) { return wrap(query, args); },
    first: async () => sql.prepare(query).get(...params) ?? null,
    all: async () => ({ results: sql.prepare(query).all(...params) }),
    run: async () => ({ meta: { changes: sql.prepare(query).run(...params).changes } }),
  });
  const db = { prepare: wrap, batch: async (statements) => {
    sql.exec('BEGIN');
    try { const out = []; for (const st of statements) out.push(await st.run()); sql.exec('COMMIT'); return out; }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  } };
  return { sql, db };
}

const existe = (sql, tabela, id) => Boolean(sql.prepare(`SELECT 1 FROM ${tabela} WHERE id = ?`).get(id));

test('exclusão em cascata apaga despesa de reembolso, saída e entrada do Caixa Share e o banco', async () => {
  const { sql, db } = banco();
  try {
    // A linha do cotista no Financeiro Cotista é o rateio; a exclusão resolve para o lançamento pai.
    const resultado = await excluirLancamentosEmCascata(db, ['r-estancia'], null);
    assert.deepEqual([...resultado.excluidos].sort(), ['cliente-saida', 'share-entrada', 'share-saida']);
    assert.deepEqual([...resultado.caixaShare].sort(), ['share-entrada', 'share-saida']);
    assert.equal(resultado.reembolsos, 1);
    for (const [tabela, id] of [
      ['lancamentos', 'cliente-saida'], ['lancamentos', 'share-saida'], ['lancamentos', 'share-entrada'],
      ['contas_apagar', 'cp-share-saida'], ['contas_areceber', 'conta-reembolso'],
      ['rateio_despesas', 'r-estancia'], ['rateio_despesas', 'r-outro'], ['rateio_despesas', 'r-saida'], ['recibo_rateio', 'rr-1'],
      ['reembolsos', 'reemb-1'], ['recibos', 'rec-1'], ['financeiro_vinculos', 'v1'],
    ]) assert.equal(existe(sql, tabela, id), false, `${tabela}:${id} deveria ter sido apagado`);
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM financeiro_baixa_revisoes WHERE chave = 'receber:conta-reembolso'").get().n, 0);
    // Fora do reembolso, nada é tocado.
    assert.ok(existe(sql, 'lancamentos', 'outra-despesa'));
    assert.ok(existe(sql, 'rateio_despesas', 'r-outra'));
    assert.equal(sql.prepare("SELECT operacao FROM auditoria_financeira WHERE entidade_id = 'share-entrada'").get().operacao, 'EXCLUSAO');
  } finally { sql.close(); }
});

test('exclusão em cascata aceita vários lançamentos e reporta ids não encontrados', async () => {
  const { sql, db } = banco();
  try {
    const resultado = await excluirLancamentosEmCascata(db, ['outra-despesa', 'inexistente'], null);
    assert.deepEqual(resultado.excluidos, ['outra-despesa']);
    assert.deepEqual(resultado.recebidosNaoEncontrados, ['inexistente']);
    assert.equal(existe(sql, 'lancamentos', 'outra-despesa'), false);
    assert.equal(existe(sql, 'contas_apagar', 'cp-outra'), false);
    assert.ok(existe(sql, 'lancamentos', 'cliente-saida'));
  } finally { sql.close(); }
});

test('lançamento com baixa registrada exige perfil master e nada é apagado', async () => {
  const { sql, db } = banco();
  try {
    sql.exec("UPDATE lancamentos SET status = 'PAGO' WHERE id = 'outra-despesa'");
    await assert.rejects(excluirLancamentosEmCascata(db, ['outra-despesa'], 'gestor'),
      (error) => error.code === 'lancamento_baixado_edicao_restrita_gestor');
    assert.ok(existe(sql, 'lancamentos', 'outra-despesa'));
    await assert.rejects(excluirLancamentosEmCascata(db, [], null), (error) => error.code === 'selecao_vazia');
  } finally { sql.close(); }
});

test('rota POST /lancamentos/exclusao-em-lote responde com o resultado da cascata', async () => {
  const { sql, db } = banco();
  try {
    sql.exec("INSERT INTO usuarios_funcoes VALUES ('gestor', 'admin')");
    const app = new Hono()
      .use('*', async (c, next) => { c.set('userId', 'gestor'); await next(); })
      .route('/api/financeiro', financeiroRoutes);
    const resposta = await app.request('/api/financeiro/lancamentos/exclusao-em-lote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ['cliente-saida'] }),
    }, { SHARE_DB: db });
    assert.equal(resposta.status, 200);
    const corpo = await resposta.json();
    assert.equal(corpo.ok, true);
    assert.deepEqual([...corpo.excluidos].sort(), ['cliente-saida', 'share-entrada', 'share-saida']);
    assert.equal(existe(sql, 'reembolsos', 'reemb-1'), false);
  } finally { sql.close(); }
});

// Regressão do erro 500 em produção: o schema real de `rateio_despesas` não tem
// `conta_apagar_id`/`conta_receber_id` e a PK de `custos_voos_emprestimo` é
// `recibo_id`. Com FK ligada (como no D1), a cascata antiga lançava
// "no such column" e nada era excluído.
function bancoProducao() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON');
  sql.exec(`
    CREATE TABLE lancamentos (id TEXT PRIMARY KEY, tipo_caixa TEXT, fluxo TEXT, status TEXT, valor_centavos INTEGER,
      origem_tipo TEXT, origem_id TEXT, idempotency_key TEXT, descricao TEXT, aeronave_id TEXT);
    CREATE TABLE contas_apagar (id TEXT PRIMARY KEY, lancamentos_id TEXT, status TEXT, valor_centavos INTEGER);
    CREATE TABLE contas_areceber (id TEXT PRIMARY KEY, lancamentos_id TEXT, status TEXT, valor_centavos INTEGER, idempotency_key TEXT);
    CREATE TABLE rateio_despesas (id TEXT PRIMARY KEY, lancamento_id TEXT,
      cotista_id TEXT, status TEXT, valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, baixas_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE reembolsos (id TEXT PRIMARY KEY, conta_receber_id TEXT, lancamento_cliente_id TEXT, lancamento_origem_id TEXT, status TEXT);
    CREATE TABLE recibos (id TEXT PRIMARY KEY, lancamento_id TEXT, status TEXT);
    CREATE TABLE recibo_rateio (id TEXT PRIMARY KEY, recibo_id TEXT REFERENCES recibos(id), rateio_id TEXT REFERENCES rateio_despesas(id));
    CREATE TABLE custos_voos_emprestimo (recibo_id TEXT PRIMARY KEY NOT NULL REFERENCES recibos(id),
      lancamento_id TEXT UNIQUE NOT NULL REFERENCES lancamentos(id), voos_ids_json TEXT, criado_por TEXT, criado_em TEXT);
    CREATE TABLE envio_despesas (id TEXT PRIMARY KEY, lancamento_id TEXT, descricao TEXT);
    CREATE TABLE financeiro_vinculos (id TEXT PRIMARY KEY, origem_tipo TEXT, origem_id TEXT, destino_tipo TEXT, destino_id TEXT);
    CREATE TABLE financeiro_baixa_revisoes (chave TEXT PRIMARY KEY, revisao INTEGER NOT NULL);
    CREATE TABLE auditoria_financeira (id TEXT PRIMARY KEY, entidade TEXT, entidade_id TEXT, operacao TEXT, motivo TEXT, usuario_id TEXT);
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, status TEXT, tipo_user TEXT, departamento TEXT, nome_exibicao TEXT, nome_completo TEXT);
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);
    INSERT INTO lancamentos VALUES ('desp-1', 'CLIENTE', 'SAIDA', 'EM_ABERTO', 10000, 'MANUAL', NULL, NULL, 'Despesa teste', 'av-1');
    INSERT INTO contas_apagar VALUES ('cp-1', 'desp-1', 'EM_ABERTO', 10000);
    INSERT INTO rateio_despesas VALUES ('r-1', 'desp-1', 'cotista-1', 'EM_ABERTO', 10000, 0, '[]');
    INSERT INTO recibos VALUES ('rec-1', 'desp-1', 'EMITIDO');
    INSERT INTO recibo_rateio VALUES ('rr-1', 'rec-1', 'r-1');
    INSERT INTO custos_voos_emprestimo VALUES ('rec-1', 'desp-1', '[]', 'user-1', '2026-01-01');
  `);
  const wrap = (query, params = []) => ({
    bind(...args) { return wrap(query, args); },
    first: async () => sql.prepare(query).get(...params) ?? null,
    all: async () => ({ results: sql.prepare(query).all(...params) }),
    run: async () => ({ meta: { changes: sql.prepare(query).run(...params).changes } }),
  });
  const db = { prepare: wrap, batch: async (statements) => {
    sql.exec('BEGIN');
    try { const out = []; for (const st of statements) out.push(await st.run()); sql.exec('COMMIT'); return out; }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  } };
  return { sql, db };
}

test('schema real de produção (sem conta_* no rateio, PK recibo_id no custo) exclui com FK ligada', async () => {
  const { sql, db } = bancoProducao();
  try {
    const resultado = await excluirLancamentosEmCascata(db, ['r-1'], null);
    assert.deepEqual(resultado.excluidos, ['desp-1']);
    assert.equal(resultado.rateios, 1);
    for (const [tabela, id] of [
      ['lancamentos', 'desp-1'], ['contas_apagar', 'cp-1'], ['rateio_despesas', 'r-1'],
      ['recibos', 'rec-1'], ['recibo_rateio', 'rr-1'],
    ]) assert.equal(existe(sql, tabela, id), false, `${tabela}:${id} deveria ter sido apagado`);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM custos_voos_emprestimo').get().n, 0);
  } finally { sql.close(); }
});

test('muitos lançamentos não estouram o limite de parâmetros do D1', async () => {
  const { sql, db } = bancoProducao();
  try {
    const ids = [];
    for (let i = 0; i < 150; i += 1) {
      const id = `desp-lote-${i}`;
      ids.push(id);
      sql.prepare('INSERT INTO lancamentos VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'CLIENTE', 'SAIDA', 'EM_ABERTO', 100, 'MANUAL', null, null, 'Lote', 'av-1');
      sql.prepare('INSERT INTO rateio_despesas VALUES (?, ?, ?, ?, ?, ?, ?)').run(`r-lote-${i}`, id, 'cotista-1', 'EM_ABERTO', 100, 0, '[]');
    }
    const resultado = await excluirLancamentosEmCascata(db, ids, null);
    assert.equal(resultado.excluidos.length, 150);
    assert.equal(resultado.rateios, 150);
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM lancamentos WHERE id LIKE 'desp-lote-%'").get().n, 0);
  } finally { sql.close(); }
});

// Regressão do 500 em produção (2026-12-23): o D1 rejeita leitura de
// `sqlite_master`/`pragma_table_info(?)` com "D1_ERROR: not authorized:
// SQLITE_AUTH". A cascata antiga chamava isso em `carregarColunas` e toda
// exclusão em lote falhava antes de apagar qualquer coisa — enquanto a
// exclusão unitária (que só cancela via UPDATE) funcionava. Este dublê
// reproduz o bloqueio: qualquer consulta às tabelas de schema lança o
// mesmo erro, e a exclusão precisa concluir mesmo assim, detectando
// colunas por SELECT normal.
test('exclusão em lote funciona mesmo com D1 bloqueando sqlite_master/pragma (SQLITE_AUTH)', async () => {
  const { sql, db: base } = bancoProducao();
  try {
    const bloqueado = (query) => /sqlite_master|pragma_table_info/i.test(query);
    const wrap = (query, params = []) => ({
      bind(...args) { return wrap(query, args); },
      first: async () => {
        if (bloqueado(query)) throw new Error('D1_ERROR: not authorized: SQLITE_AUTH');
        return sql.prepare(query).get(...params) ?? null;
      },
      all: async () => {
        if (bloqueado(query)) throw new Error('D1_ERROR: not authorized: SQLITE_AUTH');
        return { results: sql.prepare(query).all(...params) };
      },
      run: async () => ({ meta: { changes: sql.prepare(query).run(...params).changes } }),
    });
    const dbD1 = { prepare: wrap, batch: base.batch };
    const resultado = await excluirLancamentosEmCascata(dbD1, ['r-1'], null);
    assert.deepEqual(resultado.excluidos, ['desp-1']);
    assert.equal(resultado.rateios, 1);
    assert.equal(existe(sql, 'lancamentos', 'desp-1'), false);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM custos_voos_emprestimo').get().n, 0);
  } finally { sql.close(); }
});
