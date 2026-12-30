import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createExpense, createDirectExternalExpense } from '../src/financeiro/FinanceiroKernel.ts';
import { validatePaymentRequest, createPaymentRequest, convertPaymentRequest } from '../src/financeiro/paymentAgents.ts';
import { enviosPagamentoRoutes } from '../src/financeiro/enviosPagamentoRoutes.ts';
import { movimentosHoldingRoutes } from '../src/financeiro/movimentosHoldingRoutes.ts';

function ambiente(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE holdings (id TEXT PRIMARY KEY, nome TEXT, fluxo_financeiro TEXT);
    CREATE TABLE hold_socios (id TEXT PRIMARY KEY, holding_id TEXT, nome TEXT);
    CREATE TABLE cliente (id TEXT PRIMARY KEY, razao_social TEXT);
    CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, aeronave_id TEXT, cliente_id TEXT, socio_id TEXT, percentual_sociedade REAL, codigo_cliente TEXT, status TEXT);
    CREATE TABLE categoria_movimentacao_cliente (id TEXT PRIMARY KEY, nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT);
    -- O schema Share real não possui as subcategorias da tabela de cliente.
    CREATE TABLE categoria_movimentacao_share (id TEXT PRIMARY KEY, nome TEXT, grupo_categoria TEXT, tipo TEXT);
    CREATE TABLE fornecedores_favoritos (id TEXT PRIMARY KEY, apelido TEXT, nome_completo TEXT);
    CREATE TABLE fornecedores_combustivel (id TEXT PRIMARY KEY, nome_cidade TEXT, nome_fornecedor TEXT);
    CREATE TABLE agenda_contatos_fornecedores (id TEXT PRIMARY KEY, razao_social TEXT, empresa TEXT, nome_contato_responsavel TEXT);
    CREATE TABLE aeronave (id TEXT PRIMARY KEY, matricula_registro TEXT, fabricante TEXT, modelo TEXT);
    CREATE TABLE solicitacoes_reserva_voo (
      id TEXT, solicitacao_origem_id TEXT, numero_voo TEXT, data_agendada TEXT, aeronave_id TEXT,
      cliente_id TEXT, socio_id TEXT, origem TEXT, destino TEXT, status TEXT, excluida_em TEXT
    );
    CREATE TABLE relatorio_despesa_viagem (
      numero_voo TEXT, aeronave_id TEXT, cliente_id TEXT, socio_id TEXT, status TEXT
    );
    CREATE TABLE envio_despesas (
      id TEXT PRIMARY KEY, tipo TEXT, descricao TEXT, valor REAL, valor_total_despesa REAL, data_despesa TEXT,
      vencimento TEXT, aeronave_id TEXT, observacoes TEXT, status TEXT, criado_por TEXT, grupo_categoria TEXT,
      tipo_caixa TEXT, pago_diretamente INTEGER, pago_por TEXT, fornecedor_id TEXT, categoria_id TEXT,
      categoria_cliente_id TEXT, rateio_linhas_json TEXT, anexos_json TEXT, periodicidade TEXT, tipo_rateio TEXT,
      colaborador_id TEXT, abastecimento_json TEXT, solicitacao_compra_id TEXT, criado_em TEXT, fornecedor TEXT,
      categoria_nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      numero_voo TEXT, lancamento_id TEXT, movimentacao_id TEXT, movimentos_holding_id TEXT, atualizado_em TEXT
    );
    CREATE TABLE movimentos_holding (
      id TEXT PRIMARY KEY, holding_id TEXT NOT NULL, socio_id TEXT, aeronave_id TEXT, tipo_caixa TEXT,
      escopo_financeiro TEXT, data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, descricao TEXT,
      abastecimentos_id TEXT, fornecedor_nome TEXT, fornecedor_id TEXT REFERENCES fornecedores_favoritos(id), periodicidade TEXT,
      categoria_id TEXT REFERENCES categoria_movimentacao_cliente(id), categoria_nome TEXT, grupo_categoria TEXT,
      colaborador_id TEXT, fluxo TEXT, valor_centavos INTEGER, pago_diretamente INTEGER, status TEXT,
      numero_doc TEXT, numero_recibo TEXT, url_recibo TEXT, numero_nf TEXT, url_nf TEXT, numero_boleto TEXT,
      url_boleto TEXT, url_doc TEXT, numero_demonstrativo TEXT, url_demonstrativo TEXT, criado_por TEXT, observacoes TEXT,
      subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT, numero_voo TEXT, origem_tipo TEXT, origem_id TEXT, anexos_json TEXT
    );
    CREATE TABLE rateio_hold (
      id TEXT PRIMARY KEY, movimento_id TEXT REFERENCES movimentos_holding(id), aeronave_id TEXT, socio_id TEXT,
      categoria_id TEXT REFERENCES categoria_movimentacao_cliente(id), categoria_nome TEXT,
      valor_total_centavos INTEGER, valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER,
      percentual_uso REAL, percentual_sociedade REAL, pago_por TEXT, pago_diretamente INTEGER,
      data_pagamento TEXT, status TEXT, origem_tipo TEXT, origem_id TEXT, subcategoria_2 TEXT, numero_voo TEXT
    );
    CREATE TABLE lancamentos (id TEXT PRIMARY KEY);
    CREATE TABLE contas_apagar (id TEXT PRIMARY KEY);
    CREATE TABLE contas_areceber (id TEXT PRIMARY KEY);
    CREATE TABLE reembolsos (id TEXT PRIMARY KEY);
    CREATE TABLE financeiro_vinculos (id TEXT PRIMARY KEY, origem_tipo TEXT, origem_id TEXT, destino_tipo TEXT, destino_id TEXT, tipo_vinculo TEXT);
    CREATE TABLE auditoria_financeira (id TEXT, entidade TEXT, entidade_id TEXT, operacao TEXT, valor_anterior_centavos INTEGER, valor_novo_centavos INTEGER, usuario_id TEXT, motivo TEXT, idempotency_key TEXT);
    INSERT INTO holdings VALUES ('holding','Holding Share','share'), ('holding-propria','Holding própria','propria');
    INSERT INTO hold_socios VALUES ('s1','holding','Sócio 1'), ('s2','holding','Sócio 2');
    INSERT INTO cotista_aeronave VALUES ('c1','air',NULL,'s1',60,'01','ativo'), ('c2','air',NULL,'s2',40,'02','ativo');
    INSERT INTO categoria_movimentacao_cliente VALUES ('cat-cliente','MANUTENÇÃO',NULL,'PEÇAS',NULL,NULL);
    INSERT INTO categoria_movimentacao_share VALUES ('cat-share','ADMINISTRAÇÃO','RECEITAS OPERACIONAIS','entrada');
    INSERT INTO fornecedores_favoritos VALUES ('fornecedor','Oficina','Oficina');
  `);
  const consultas = [];
  const prepare = (query, values = []) => {
    const args = () => /\?\d+/.test(query)
      ? [Object.fromEntries(values.map((value, i) => [String(i + 1), value]))] : values;
    const run = () => ({ meta: { changes: Number(sql.prepare(query).run(...args()).changes) } });
    return {
      bind: (...v) => prepare(query, v),
      first: async () => { consultas.push(query); return sql.prepare(query).get(...args()) ?? null; },
      all: async () => { consultas.push(query); return { results: sql.prepare(query).all(...args()) }; },
      run: async () => { consultas.push(query); return run(); },
    };
  };
  const db = { prepare, async batch(statements) {
    sql.exec('BEGIN');
    try { const results = []; for (const statement of statements) results.push(await statement.run()); sql.exec('COMMIT'); return results; }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  } };
  return { sql, db, consultas, env: { SHARE_DB: db } };
}

const payload = {
  tipo: 'cliente', descricao: 'Peças para manutenção', valor_centavos: 100001,
  data_despesa: '2026-12-03', data_vencimento: '2026-12-10', aeronave_id: 'air',
  categoria_id: 'cat-cliente', fornecedor_id: 'fornecedor', subcategoria_2: 'PEÇAS',
  numero_voo: '0123', idempotency_key: 'envio-direto-holding',
  rateio_linhas: [
    { cotista_id: 'c1', percentual: 60, percentual_sociedade: 60, valor_centavos: 60001 },
    { cotista_id: 'c2', percentual: 40, percentual_sociedade: 40, valor_centavos: 40000 },
  ],
  anexos: [{ id: 'anexo', tipo: 'nf', numero: '123', url: 'https://example.com/nota.pdf' }],
};

test('envio direto Holding grava somente obrigação Holding e rateios em aberto, com categoria cliente e documentos', async (t) => {
  const { sql, db, consultas } = ambiente(t);
  const input = validatePaymentRequest(payload);
  assert.equal(input.categoria_cliente_id, 'cat-cliente');
  const envio = await createPaymentRequest(db, input, 'funcionaria');
  const handlers = { createExpense, createDirectExternalExpense, createReimbursement() { assert.fail('Envio direto não gera reembolso Share'); } };
  const result = await convertPaymentRequest(db, envio, handlers, 'funcionaria');
  assert.equal(result.lancamento_id, null);
  const movimento = sql.prepare('SELECT * FROM movimentos_holding').get();
  assert.equal(movimento.id, envio.id);
  assert.equal(movimento.tipo_caixa, 'HOLD');
  assert.equal(movimento.holding_id, 'holding');
  assert.equal(movimento.categoria_id, 'cat-cliente');
  assert.equal(movimento.categoria_nome, 'MANUTENÇÃO');
  assert.equal(movimento.fornecedor_id, 'fornecedor');
  assert.equal(movimento.subcategoria_2, 'PEÇAS');
  assert.equal(movimento.numero_voo, '0123');
  assert.equal(movimento.origem_id, envio.id);
  assert.equal(movimento.valor_centavos, 100001);
  assert.equal(movimento.status, 'EM_ABERTO');
  assert.equal(movimento.data_pagamento, null);
  assert.equal(movimento.pago_diretamente, 0);
  assert.equal(movimento.numero_nf, '123');
  assert.equal(movimento.url_nf, 'https://example.com/nota.pdf');
  const rateios = sql.prepare('SELECT * FROM rateio_hold ORDER BY socio_id').all();
  assert.deepEqual(rateios.map((r) => r.valor_rateado_centavos), [60001, 40000]);
  assert.ok(rateios.every((r) => r.categoria_id === 'cat-cliente' && r.status === 'EM_ABERTO' && r.valor_pago_real_centavos === 0 && !r.pago_por && !r.data_pagamento));
  for (const table of ['lancamentos', 'contas_apagar', 'contas_areceber', 'reembolsos']) {
    assert.equal(sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
  assert.ok(!consultas.some((q) => /FROM categoria_movimentacao_share/.test(q)));
  assert.equal((await convertPaymentRequest(db, envio, handlers, 'funcionaria')).idempotent, true);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 1);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM rateio_hold').get().n, 2);
});

test('FIXO aceita percentual_uso societário e rejeita percentual diferente da cota registrada', async (t) => {
  const { sql, db } = ambiente(t);
  const linhaFixa = {
    ...payload,
    tipo_rateio: 'FIXO',
    rateio_linhas: [{ cotista_id: 'c1', percentual: 100, percentual_uso: 60, percentual_sociedade: 60, valor_centavos: 100001 }],
  };
  const envio = await createPaymentRequest(db, validatePaymentRequest(linhaFixa), 'funcionaria');
  const linhasSalvas = JSON.parse(sql.prepare('SELECT rateio_linhas_json FROM envio_despesas WHERE id = ?').get(envio.id).rateio_linhas_json);
  assert.equal(linhasSalvas[0].percentual_uso, 60);

  await assert.rejects(
    () => createPaymentRequest(db, validatePaymentRequest({
      ...linhaFixa,
      idempotency_key: 'fixed-share-mismatch',
      rateio_linhas: [{ ...linhaFixa.rateio_linhas[0], percentual_uso: 55 }],
    }), 'funcionaria'),
    /rateio_fixo_deve_seguir_percentual_sociedade/,
  );
});

test('envio cliente com anexo exclusivo preserva pagador programado sem marcar pagamento', async (t) => {
  const { sql, db } = ambiente(t);
  const envio = await createPaymentRequest(db, validatePaymentRequest({
    ...payload,
    idempotency_key: 'pagador-programado-cliente',
    cotista_pagador_id: 'c1',
    pago_por: 'c1',
    anexos: [{ id: 'anexo', tipo: 'nf', numero: '123', url: 'https://example.com/nota.pdf', cotista_id: 'c1' }],
  }), 'funcionaria');
  assert.equal(envio.pago_por, 'c1');
  await convertPaymentRequest(db, envio, { createExpense, createDirectExternalExpense }, 'funcionaria');
  const rateios = sql.prepare('SELECT * FROM rateio_hold ORDER BY socio_id').all();
  assert.ok(rateios.every((r) => r.pago_por === 'c1' && r.status === 'EM_ABERTO' && r.valor_pago_real_centavos === 0 && !r.data_pagamento));
});

test('opções carregam categorias Share sem subcategorias inexistentes e preservam as categorias cliente', async (t) => {
  const { env } = ambiente(t);
  const response = await enviosPagamentoRoutes.request('/envios-pagamento/opcoes', {}, env);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.categorias[0].id, 'cat-share');
  assert.equal(result.categorias_cliente[0].subcategoria_2, 'PEÇAS');
});

for (const origem of ['agenda', 'combustivel', 'legado']) {
  test(`reenvio do histórico com fornecedor ${origem} preserva a despesa sem violar a FK dos favoritos`, async (t) => {
    const { sql, db } = ambiente(t);
    if (origem === 'agenda') sql.exec("INSERT INTO agenda_contatos_fornecedores VALUES ('fornecedor-externo','Oficina da agenda',NULL,NULL)");
    if (origem === 'combustivel') sql.exec("INSERT INTO fornecedores_combustivel VALUES ('fornecedor-externo','São Paulo','Posto de combustível')");
    const envio = await createPaymentRequest(db, validatePaymentRequest({
      ...payload, fornecedor_id: 'fornecedor-externo', fornecedor: 'Nome salvo no histórico',
    }), 'funcionaria');
    const handlers = { createExpense, createDirectExternalExpense };
    await convertPaymentRequest(db, envio, handlers, 'funcionaria');
    const movimento = sql.prepare('SELECT * FROM movimentos_holding').get();
    assert.equal(movimento.fornecedor_id, null);
    assert.equal(movimento.fornecedor_nome, origem === 'agenda' ? 'Oficina da agenda' : origem === 'combustivel' ? 'Posto de combustível' : 'Nome salvo no histórico');
    assert.equal(movimento.status, 'EM_ABERTO');
    assert.equal(movimento.numero_nf, '123');
    assert.equal(movimento.valor_centavos, payload.valor_centavos);
    assert.equal(sql.prepare('SELECT fornecedor_id FROM envio_despesas').get().fornecedor_id, 'fornecedor-externo');
    assert.equal((await convertPaymentRequest(db, envio, handlers, 'funcionaria')).idempotent, true);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 1);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n, 0);
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
  });
}

test('reenvio após falha de finalização recupera o movimento criado e não duplica rateios', async (t) => {
  const { sql, db } = ambiente(t);
  sql.exec("INSERT INTO agenda_contatos_fornecedores VALUES ('fornecedor-externo','Oficina da agenda',NULL,NULL)");
  const envio = await createPaymentRequest(db, validatePaymentRequest({ ...payload, fornecedor_id: 'fornecedor-externo' }), null);
  const batch = db.batch.bind(db);
  let chamadas = 0;
  db.batch = async (statements) => {
    if (++chamadas === 2) throw new Error('Falha temporária ao vincular a conversão ao envio');
    return batch(statements);
  };
  const handlers = { createExpense, createDirectExternalExpense };
  await assert.rejects(convertPaymentRequest(db, envio, handlers, null), /Falha temporária/);
  assert.equal(sql.prepare('SELECT status FROM envio_despesas').get().status, 'PENDENTE');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 1);
  await convertPaymentRequest(db, sql.prepare('SELECT * FROM envio_despesas').get(), handlers, null);
  assert.equal(sql.prepare('SELECT status FROM envio_despesas').get().status, 'CONVERTIDO');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 1);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM rateio_hold').get().n, 2);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
});

test('categoria antiga inválida retorna orientação e mantém o envio disponível para correção', async (t) => {
  const { sql, db } = ambiente(t);
  const envio = await createPaymentRequest(db, validatePaymentRequest({ ...payload, categoria_id: 'cat-share' }), null);
  await assert.rejects(convertPaymentRequest(db, envio, { createExpense, createDirectExternalExpense }, null), (erro) => {
    assert.equal(erro.code, 'categoria_holding_invalida');
    assert.equal(erro.status, 400);
    return true;
  });
  assert.equal(sql.prepare('SELECT status FROM envio_despesas').get().status, 'PENDENTE');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 0);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM rateio_hold').get().n, 0);
});

test('envio Holding legado recupera a categoria cliente mesmo com categoria_cliente_id vazio', async (t) => {
  const { sql, db } = ambiente(t);
  const envio = await createPaymentRequest(db, validatePaymentRequest(payload), null);
  sql.prepare('UPDATE envio_despesas SET categoria_cliente_id = NULL WHERE id = ?').run(envio.id);
  await convertPaymentRequest(db, { ...envio, categoria_cliente_id: null }, { createExpense, createDirectExternalExpense }, null);
  assert.equal(sql.prepare('SELECT categoria_id FROM movimentos_holding').get().categoria_id, 'cat-cliente');
  assert.equal(sql.prepare('SELECT categoria_id FROM rateio_hold').get().categoria_id, 'cat-cliente');
});

test('envio marcado Holding sem sócio válido retorna ao estado anterior e não cai no caixa Share', async (t) => {
  const { sql, db } = ambiente(t);
  const envio = await createPaymentRequest(db, validatePaymentRequest(payload), null);
  await assert.rejects(convertPaymentRequest(db, { ...envio, rateio_linhas_json: '[{"cotista_id":"inexistente"}]' }, {
    createExpense() { assert.fail('Não pode criar despesa sem identificar a holding'); },
    createDirectExternalExpense() { assert.fail('Não pode criar despesa sem identificar a holding'); },
  }, null), /socio_holding_obrigatorio/);
  assert.equal(sql.prepare('SELECT status FROM envio_despesas').get().status, 'PENDENTE');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n, 0);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 0);
});

test('indicador conta obrigações Holding sem multiplicar rateios e desaparece após pagamento ou cancelamento', async (t) => {
  const { sql, db, env } = ambiente(t);
  const envio = await createPaymentRequest(db, validatePaymentRequest(payload), null);
  await convertPaymentRequest(db, envio, { createExpense, createDirectExternalExpense }, null);
  const quantidade = async () => (await (await movimentosHoldingRoutes.request('/movimentos-holding/resumo-pagamentos', {}, env)).json()).quantidade;
  assert.equal(await quantidade(), 1);
  sql.exec(`INSERT INTO movimentos_holding(id,holding_id,tipo_caixa,fluxo,status,pago_diretamente) VALUES
    ('entrada','holding','HOLD','ENTRADA','EM_ABERTO',0),
    ('direta','holding','HOLD','SAIDA','EM_ABERTO',1),
    ('cancelada','holding','HOLD','SAIDA','CANCELADO',0),
    ('paga','holding','HOLD','SAIDA','PAGO',0),
    ('propria','holding-propria','HOLD','SAIDA','EM_ABERTO',0),
    ('share','holding','SHARE','SAIDA','EM_ABERTO',0);`);
  assert.equal(await quantidade(), 1);
  sql.prepare('UPDATE movimentos_holding SET status = ? WHERE id = ?').run('PAGO', envio.id);
  assert.equal(await quantidade(), 0);
  sql.prepare('UPDATE movimentos_holding SET status = ? WHERE id = ?').run('EM_ATRASO', envio.id);
  assert.equal(await quantidade(), 1);
  sql.prepare('UPDATE movimentos_holding SET status = ? WHERE id = ?').run('CANCELADO', envio.id);
  assert.equal(await quantidade(), 0);
  const insert = sql.prepare("INSERT INTO movimentos_holding(id,holding_id,tipo_caixa,fluxo,status,pago_diretamente) VALUES (?,'holding','HOLD','SAIDA','EM_ABERTO',0)");
  for (let i = 0; i < 501; i++) insert.run(`pendente-${i}`);
  assert.equal(await quantidade(), 501);
});
