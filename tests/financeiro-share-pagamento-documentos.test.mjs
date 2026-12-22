import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { settleShareExpense, settleShareRevenue, criarEntradaAvulsaShare } from '../src/financeiro/FinanceiroKernel.ts';
import { documentosRelatorio, colunaAnexosLancamento } from '../src/financeiro/documentosRelatorio.ts';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE lancamentos (id TEXT PRIMARY KEY, tipo_caixa TEXT, fluxo TEXT, status TEXT, valor_centavos INTEGER,
      reembolsavel INTEGER DEFAULT 1, reembolso_quitado INTEGER DEFAULT 0, pago_diretamente INTEGER DEFAULT 0,
      data_pagamento TEXT, conta_bancaria_id TEXT, comprovante_url TEXT, forma_pagamento TEXT, atualizado_em TEXT,
      origem_tipo TEXT, origem_id TEXT, idempotency_key TEXT, cotista_aeronave_id TEXT, registrado_por TEXT,
      aeronave_id TEXT, grupo_categoria TEXT, categoria_nome TEXT, descricao TEXT, tipo_rateio TEXT,
      data_emissao TEXT, data_vencimento TEXT, categoria_cliente_id TEXT);
    CREATE TABLE contas_apagar (id TEXT PRIMARY KEY, lancamentos_id TEXT, movimentos_id TEXT, status TEXT, valor_centavos INTEGER,
      data_pagamento TEXT, banco_pagamento TEXT, comprovante_pagamento_url TEXT, atualizado_em TEXT);
    CREATE TABLE contas_areceber (id TEXT PRIMARY KEY, lancamentos_id TEXT, valor_centavos INTEGER, status TEXT,
      origem_tipo TEXT, origem_id TEXT, cotista_id TEXT, idempotency_key TEXT, data_recebimento TEXT, data_pagamento TEXT,
      banco_recebimento TEXT, comprovante_recebimento_url TEXT, atualizado_em TEXT);
    CREATE TABLE rateio_despesas (id TEXT PRIMARY KEY, lancamento_id TEXT, cotista_id TEXT, aeronave_id TEXT,
      data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, periodicidade TEXT, categoria_id TEXT,
      categoria_nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      tipo_rateio TEXT, percentual_sociedade REAL, percentual_uso REAL, valor_total_centavos INTEGER,
      valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, pago_diretamente INTEGER, pago_por TEXT,
      status TEXT, descricao_despesa TEXT, origem_tipo TEXT, origem_id TEXT, registrado_por TEXT, criado_por TEXT,
      atualizado_em TEXT, baixas_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, aeronave_id TEXT, socio_id TEXT, percentual_sociedade REAL, status TEXT);
    CREATE TABLE contas_bancarias (id TEXT PRIMARY KEY, banco TEXT, numero_conta TEXT, tipo_caixa TEXT, ativo INTEGER);
    CREATE TABLE envio_despesas (id TEXT, descricao TEXT, criado_por TEXT, solicitacao_compra_id TEXT, lancamento_id TEXT, tipo TEXT, status TEXT);
    CREATE TABLE auditoria_financeira (id TEXT PRIMARY KEY, entidade TEXT, entidade_id TEXT, operacao TEXT,
      valor_anterior_centavos INTEGER, valor_novo_centavos INTEGER, usuario_id TEXT, motivo TEXT, idempotency_key TEXT);
    CREATE TABLE relatorio_despesa_viagem (id TEXT PRIMARY KEY, pdf_path TEXT);
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, nome_exibicao TEXT, nome_completo TEXT);
    INSERT INTO user_profiles VALUES ('gestor', 'Gestor Financeiro', 'Gestor');
    INSERT INTO contas_bancarias VALUES ('share', 'SICRED', '', 'SHARE', 1), ('hold', 'BRADESCO', '', 'HOLDING', 1);
    INSERT INTO lancamentos (id, tipo_caixa, fluxo, status, valor_centavos) VALUES ('despesa', 'SHARE', 'SAIDA', 'EM_ABERTO', 50000);
    INSERT INTO contas_areceber (id, status) VALUES ('recebimento-cliente', 'EM_ABERTO');
    INSERT INTO rateio_despesas (id, status) VALUES ('rateio-cliente', 'EM_ABERTO');
    INSERT INTO relatorio_despesa_viagem VALUES ('rel-1', 'share/relatorio_despesa_viagem/antigo.pdf');
  `);
  const wrap = (query, params = []) => ({
    bind(...args) { return wrap(query, args); },
    first: async () => sql.prepare(query).get(...params) ?? null,
    all: async () => ({ results: sql.prepare(query).all(...params) }),
    run: async () => ({ meta: { changes: sql.prepare(query).run(...params).changes } }),
  });
  const db = { prepare: wrap, batch: async statements => {
    sql.exec('BEGIN');
    try { const out = []; for (const st of statements) out.push(await st.run()); sql.exec('COMMIT'); return out; }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  }};
  return { sql, db };
}
const body = { data_pagamento: '2026-11-24', conta_bancaria_id: 'share', comprovante_pagamento_url: '/api/comprovante.pdf', forma_pagamento: 'PIX' };

for (const vinculada of [false, true]) test(`baixa Share ${vinculada ? 'com conta vinculada' : 'sem conta legada'} salva pagamento e preserva reembolso`, async () => {
  const { sql, db } = fixture();
  if (vinculada) sql.exec("INSERT INTO contas_apagar (id, lancamentos_id, status, valor_centavos) VALUES ('cp-1', 'despesa', 'EM_ABERTO', 50000)");
  await settleShareExpense(db, 'despesa', body, 'gestor');
  const pago = sql.prepare('SELECT * FROM lancamentos').get();
  assert.equal(pago.status, 'PAGO');
  assert.equal(pago.conta_bancaria_id, 'share');
  assert.equal(pago.comprovante_url, '/api/comprovante.pdf');
  assert.equal(pago.forma_pagamento, 'PIX');
  assert.equal(pago.registrado_por, 'Gestor Financeiro');
  assert.equal(pago.reembolso_quitado, 0);
  assert.equal(sql.prepare('SELECT status FROM contas_areceber').get().status, 'EM_ABERTO');
  assert.equal(sql.prepare('SELECT status FROM rateio_despesas').get().status, 'EM_ABERTO');
  assert.equal(sql.prepare('SELECT count(*) n FROM contas_apagar').get().n, vinculada ? 1 : 0);
  const replay = await settleShareExpense(db, 'despesa', body, 'gestor');
  assert.equal(replay.idempotent, true);
  assert.equal(sql.prepare('SELECT count(*) n FROM auditoria_financeira').get().n, 1);
});

test('recusa banco de holding, data inválida, cancelamento e origem fora do caixa Share', async () => {
  const { sql, db } = fixture();
  await assert.rejects(settleShareExpense(db, 'despesa', { ...body, conta_bancaria_id: 'hold' }, null), { code: 'conta_bancaria_share_invalida' });
  await assert.rejects(settleShareExpense(db, 'despesa', { ...body, data_pagamento: '2026-02-31' }, null), { code: 'data_pagamento_invalida' });
  sql.exec("UPDATE lancamentos SET status = 'CANCELADO'");
  await assert.rejects(settleShareExpense(db, 'despesa', body, null), { code: 'lancamento_cancelado' });
  sql.exec("UPDATE lancamentos SET status = 'EM_ABERTO', tipo_caixa = 'CLIENTE'");
  await assert.rejects(settleShareExpense(db, 'despesa', body, null), { code: 'pagamento_share_origem_invalida' });
  assert.equal(sql.prepare('SELECT count(*) n FROM auditoria_financeira').get().n, 0);
});

test('não escolhe arbitrariamente entre contas duplicadas ou canceladas', async () => {
  const { sql, db } = fixture();
  sql.exec("INSERT INTO contas_apagar (id, lancamentos_id, status) VALUES ('a', 'despesa', 'EM_ABERTO'), ('b', 'despesa', 'EM_ABERTO')");
  await assert.rejects(settleShareExpense(db, 'despesa', body, null), { code: 'vinculo_ambiguo' });
  sql.exec("UPDATE contas_apagar SET status = 'CANCELADO'");
  await assert.rejects(settleShareExpense(db, 'despesa', body, null), { code: 'conta_cancelada' });
});

test('baixa de relatório corrige o vínculo legado da conta para a entrada Share pareada', async () => {
  const { sql, db } = fixture();
  sql.exec(`
    INSERT INTO cotista_aeronave VALUES ('cotista-1', 'av-1', 'socio-1', 100, 'ATIVO');
    INSERT INTO lancamentos (id, tipo_caixa, fluxo, status, valor_centavos, origem_tipo, origem_id, idempotency_key, cotista_aeronave_id, aeronave_id, grupo_categoria)
      VALUES ('cliente-saida', 'CLIENTE', 'SAIDA', 'EM_ABERTO', 240566, 'RELATORIO_DESPESA_VIAGEM', 'rel-1', 'RELATORIO_DESPESA_VIAGEM:rel-1:REEMBOLSO_CLIENTE:LANCAMENTO_CLIENTE', 'cotista-1', 'av-1', 'REEMBOLSOS');
    INSERT INTO lancamentos (id, tipo_caixa, fluxo, status, valor_centavos, origem_tipo, origem_id, idempotency_key, cotista_aeronave_id, aeronave_id, grupo_categoria)
      VALUES ('share-entrada', 'SHARE', 'ENTRADA', 'EM_ABERTO', 240566, 'RELATORIO_DESPESA_VIAGEM', 'rel-1', 'RELATORIO_DESPESA_VIAGEM:rel-1:REEMBOLSO_CLIENTE:LANCAMENTO_SHARE', 'cotista-1', 'av-1', 'REEMBOLSOS');
    INSERT INTO contas_areceber (id, lancamentos_id, valor_centavos, status, origem_tipo, origem_id, cotista_id, idempotency_key)
      VALUES ('conta-relatorio', 'cliente-saida', 240566, 'EM_ABERTO', 'RELATORIO_DESPESA_VIAGEM', 'rel-1', 'cotista-1', 'RELATORIO_DESPESA_VIAGEM:rel-1:CONTA_RECEBER');
  `);
  try {
    await settleShareRevenue(db, 'share-entrada', { ...body, rateio_linhas: [
      { cotista_id: 'cotista-1', socio_id: 'socio-1', percentual: 100, valor_centavos: 240566 },
    ] }, 'gestor');
    const recebimento = sql.prepare("SELECT * FROM lancamentos WHERE id = 'share-entrada'").get();
    const conta = sql.prepare("SELECT * FROM contas_areceber WHERE id = 'conta-relatorio'").get();
    assert.equal(recebimento.status, 'RECEBIDO');
    assert.equal(recebimento.conta_bancaria_id, 'share');
    assert.equal(recebimento.registrado_por, 'Gestor Financeiro');
    assert.equal(conta.status, 'RECEBIDO');
    assert.equal(conta.lancamentos_id, 'share-entrada');
    assert.equal(conta.banco_recebimento, 'share');
    assert.equal(sql.prepare('SELECT count(*) AS total FROM auditoria_financeira').get().total, 1);
  } finally { sql.close(); }
});

test('recibo de receita Share sem rateio baixa direto com cotista e grava o usuário autenticado', async () => {
  const { sql, db } = fixture();
  sql.exec(`
    UPDATE lancamentos SET tipo_caixa = 'SHARE', fluxo = 'RECEITA', status = 'EM_ABERTO', valor_centavos = 50000,
      reembolsavel = 0, origem_tipo = 'RECIBO_SAIDA', origem_id = 'recibo-1', grupo_categoria = 'RECEITAS OPERACIONAIS',
      categoria_nome = 'ADM SHARE - RECIBO' WHERE id = 'despesa';
    UPDATE contas_areceber SET lancamentos_id = 'despesa', valor_centavos = 50000, status = 'EM_ABERTO',
      origem_tipo = 'RECIBO_SAIDA', origem_id = 'recibo-1', cotista_id = 'cotista-1' WHERE id = 'recebimento-cliente';
  `);
  try {
    await settleShareRevenue(db, 'despesa', { ...body, registrado_por: 'Nome informado pelo navegador' }, 'gestor');
    const lancamento = sql.prepare("SELECT * FROM lancamentos WHERE id = 'despesa'").get();
    const conta = sql.prepare("SELECT * FROM contas_areceber WHERE id = 'recebimento-cliente'").get();
    assert.equal(lancamento.status, 'RECEBIDO');
    assert.equal(lancamento.registrado_por, 'Gestor Financeiro');
    assert.equal(conta.status, 'RECEBIDO');
    assert.equal(sql.prepare("SELECT count(*) n FROM rateio_despesas WHERE lancamento_id = 'despesa'").get().n, 0);
    assert.equal(sql.prepare('SELECT count(*) n FROM auditoria_financeira WHERE usuario_id = ?').get('gestor').n, 1);
  } finally { sql.close(); }
});

test('baixa de entrada de reembolso cria o rateio completo a partir das linhas informadas', async () => {
  const { sql, db } = fixture();
  sql.exec(`
    INSERT INTO cotista_aeronave VALUES ('cotista-1', 'av-1', 'socio-1', 60, 'ATIVO'), ('cotista-2', 'av-1', 'socio-2', 40, 'ATIVO');
    INSERT INTO lancamentos (id, tipo_caixa, fluxo, status, valor_centavos, origem_tipo, origem_id, idempotency_key,
      aeronave_id, grupo_categoria, categoria_nome, descricao, tipo_rateio, data_emissao, data_vencimento)
      VALUES ('cliente-saida', 'CLIENTE', 'SAIDA', 'EM_ABERTO', 100000, 'RELATORIO_DESPESA_VIAGEM', 'rel-1',
        'RELATORIO_DESPESA_VIAGEM:rel-1:REEMBOLSO_CLIENTE:LANCAMENTO_CLIENTE', 'av-1', 'DESPESAS REEMBOLSÁVEIS',
        'Relatório de viagem', 'Despesa de viagem', 'EXTRA', '2026-11-01', '2026-11-24'),
      ('share-entrada', 'SHARE', 'ENTRADA', 'EM_ABERTO', 100000, 'RELATORIO_DESPESA_VIAGEM', 'rel-1',
        'RELATORIO_DESPESA_VIAGEM:rel-1:REEMBOLSO_CLIENTE:LANCAMENTO_SHARE', 'av-1', 'REEMBOLSOS ENTRADAS',
        'REEMBOLSOS ENTRADAS', 'Relatório de viagem', 'EXTRA', '2026-11-01', '2026-11-24');
    INSERT INTO contas_areceber (id, lancamentos_id, valor_centavos, status, origem_tipo, origem_id, cotista_id)
      VALUES ('conta-relatorio', 'share-entrada', 100000, 'EM_ABERTO', 'RELATORIO_DESPESA_VIAGEM', 'rel-1', 'cotista-1');
  `);
  try {
    const baixa = {
      ...body,
      idempotency_key: 'baixa-relatorio-rateio-1',
      registrado_por: 'Nome informado pelo navegador',
      rateio_linhas: [
        { cotista_id: 'cotista-1', socio_id: 'socio-1', percentual: 60, valor_centavos: 60000 },
        { cotista_id: 'cotista-2', socio_id: 'socio-2', percentual: 40, valor_centavos: 40000 },
      ],
    };
    await assert.rejects(settleShareRevenue(db, 'share-entrada', {
      ...baixa, rateio_linhas: [{ cotista_id: 'cotista-1', percentual: 90, valor_centavos: 90000 }],
    }, 'gestor'), { code: 'rateio_nao_confere_com_movimento' });
    await assert.rejects(settleShareRevenue(db, 'share-entrada', {
      ...baixa, rateio_linhas: [{ cotista_id: 'cotista-invalido', percentual: 100, valor_centavos: 100000 }],
    }, 'gestor'), { code: 'cotista_rateio_invalido' });
    sql.exec(`CREATE TRIGGER falha_rateio BEFORE INSERT ON rateio_despesas
      BEGIN SELECT RAISE(ABORT, 'falha simulada no rateio'); END`);
    await assert.rejects(settleShareRevenue(db, 'share-entrada', baixa, 'gestor'), /falha simulada no rateio/);
    assert.equal(sql.prepare("SELECT status FROM contas_areceber WHERE id='conta-relatorio'").get().status, 'EM_ABERTO');
    assert.equal(sql.prepare("SELECT status FROM lancamentos WHERE id='share-entrada'").get().status, 'EM_ABERTO');
    assert.equal(sql.prepare("SELECT count(*) n FROM rateio_despesas WHERE lancamento_id='cliente-saida'").get().n, 0);
    sql.exec('DROP TRIGGER falha_rateio');
    await settleShareRevenue(db, 'share-entrada', baixa, 'gestor');
    const rateios = sql.prepare(`SELECT cotista_id, percentual_uso, valor_rateado_centavos, valor_pago_real_centavos, status, registrado_por
      FROM rateio_despesas WHERE lancamento_id = 'cliente-saida' ORDER BY cotista_id`).all();
    assert.deepEqual(rateios.map((row) => ({ ...row })), [
      { cotista_id: 'cotista-1', percentual_uso: 60, valor_rateado_centavos: 60000, valor_pago_real_centavos: 60000, status: 'REEMBOLSADO', registrado_por: 'Gestor Financeiro' },
      { cotista_id: 'cotista-2', percentual_uso: 40, valor_rateado_centavos: 40000, valor_pago_real_centavos: 40000, status: 'REEMBOLSADO', registrado_por: 'Gestor Financeiro' },
    ]);
    assert.equal(sql.prepare(`SELECT count(*) n FROM rateio_despesas WHERE lancamento_id = 'cliente-saida' AND json_array_length(baixas_json) = 1`).get().n, 2);
    assert.equal(sql.prepare("SELECT status FROM contas_areceber WHERE id='conta-relatorio'").get().status, 'RECEBIDO');
    assert.equal(sql.prepare("SELECT status FROM lancamentos WHERE id='share-entrada'").get().status, 'RECEBIDO');
    assert.equal((await settleShareRevenue(db, 'share-entrada', baixa, 'gestor')).idempotent, true);
    assert.equal(sql.prepare("SELECT count(*) n FROM rateio_despesas WHERE lancamento_id='cliente-saida'").get().n, 2);
  } finally { sql.close(); }
});

test('relatórios legados por origem e chave R2 recebem URL autenticada; demais anexos são preservados', async () => {
  const { db } = fixture();
  const [origem, legado, reembolso, externo, lancamento] = await documentosRelatorio(db, [
    { origem_tipo: 'RELATORIO_DESPESA_VIAGEM', origem_id: 'rel-1' },
    { url_doc: 'share/relatorio_despesa_viagem/antigo.pdf' },
    { lancamento_origem_tipo: 'RELATORIO_DESPESA_VIAGEM', lancamento_origem_id: 'rel-1', url_nf: 'https://anexos.test/nota.pdf' },
    { url_doc: 'https://anexos.test/recibo.pdf' },
    { lancamento_url_doc: 'share/relatorio_despesa_viagem/antigo.pdf' },
  ]);
  assert.equal(origem.documentoUrl, '/api/financeiro/relatorios-despesa-viagem/rel-1/pdf');
  assert.equal(legado.url_doc, origem.documentoUrl);
  assert.equal(reembolso.url_nf, 'https://anexos.test/nota.pdf');
  assert.equal(reembolso.documentoUrl, origem.documentoUrl);
  assert.equal(externo.url_doc, 'https://anexos.test/recibo.pdf');
  assert.equal(lancamento.url_doc, origem.documentoUrl);
});

test('consulta de anexos funciona com e sem a coluna opcional no D1', async () => {
  const { sql, db } = fixture();
  assert.equal(await colunaAnexosLancamento(db), 'NULL AS anexos_json');
  sql.exec('ALTER TABLE lancamentos ADD COLUMN anexos_json TEXT');
  assert.equal(await colunaAnexosLancamento(db), 'l.anexos_json');
});

test('tarifa de boleto é entrada exclusiva Share: criação, retry e baixa sem alterar custo cliente', async()=>{
 const {sql,db}=fixture()
 sql.exec(`CREATE TABLE categoria_movimentacao_share(id TEXT PRIMARY KEY,nome TEXT,tipo TEXT,grupo_categoria TEXT,reembolsavel INTEGER,categoria_cliente_id TEXT);
 INSERT INTO categoria_movimentacao_share VALUES('tarifa','TARIFA DE BOLETO','entrada','OUTRAS ENTRADAS',0,NULL),('receita','ADM','entrada','RECEITAS',0,NULL);
 ALTER TABLE lancamentos ADD COLUMN categoria_share_id TEXT;
 ALTER TABLE lancamentos ADD COLUMN fornecedor_nome TEXT;
 ALTER TABLE lancamentos ADD COLUMN escopo_financeiro TEXT;
 ALTER TABLE contas_areceber ADD COLUMN categoria_id TEXT;
 ALTER TABLE contas_areceber ADD COLUMN categoria_nome TEXT;
 ALTER TABLE contas_areceber ADD COLUMN descricao TEXT;
 ALTER TABLE contas_areceber ADD COLUMN data_vencimento TEXT;
 ALTER TABLE contas_areceber ADD COLUMN escopo_financeiro TEXT;`)
 const input={descricao:'Tarifa boleto - reembolso cliente',categoria_id:'tarifa',valor_centavos:350,data_emissao:'2026-12-08',idempotency_key:'11111111-1111-4111-8111-111111111111',cotista_aeronave_id:'cotista',aeronave_id:'av',categoria_cliente_id:'custo',rateios:[{cotista_id:'cotista',percentual:100}]}
 const r=await criarEntradaAvulsaShare(db,input,'gestor')
 const l=sql.prepare('SELECT * FROM lancamentos WHERE id=?').get(r.id)
 assert.equal(l.fluxo,'ENTRADA');assert.equal(l.tipo_caixa,'SHARE');assert.equal(l.origem_tipo,'ENTRADA_AVULSA');assert.equal(l.grupo_categoria,'OUTRAS ENTRADAS');assert.equal(l.escopo_financeiro,'CAIXA_SHARE');assert.equal(l.reembolsavel,0);assert.equal(l.cotista_aeronave_id,null)
 assert.equal(l.status,'EM_ABERTO')
 assert.equal((await criarEntradaAvulsaShare(db,input,'gestor')).id,r.id)
 await assert.rejects(criarEntradaAvulsaShare(db,{...input,categoria_id:'receita'},'gestor'),{code:'categoria_entrada_avulsa_invalida'})
 assert.equal(sql.prepare('SELECT count(*) n FROM lancamentos').get().n,2)
 assert.equal(sql.prepare('SELECT count(*) n FROM contas_areceber WHERE lancamentos_id=?').get(r.id).n,1)
 await settleShareRevenue(db,r.id,{data_pagamento:'2026-12-08',conta_bancaria_id:'share',forma_pagamento:'PIX'},'gestor')
 assert.equal(sql.prepare('SELECT status FROM lancamentos WHERE id=?').get(r.id).status,'RECEBIDO')
 assert.equal(sql.prepare('SELECT status FROM contas_areceber WHERE lancamentos_id=?').get(r.id).status,'RECEBIDO')
 assert.equal(sql.prepare('SELECT status FROM rateio_despesas').get().status,'EM_ABERTO')
 assert.equal(sql.prepare("SELECT status FROM contas_areceber WHERE id='recebimento-cliente'").get().status,'EM_ABERTO')
 assert.equal(sql.prepare('SELECT count(*) n FROM contas_apagar').get().n,0)
 sql.close()
})

function fixtureReembolsoShare() {
  const { sql, db } = fixture();
  sql.exec(`
    CREATE TABLE reembolsos (id TEXT PRIMARY KEY, conta_receber_id TEXT, lancamento_cliente_id TEXT,
      lancamento_origem_id TEXT, status TEXT, recebido_em TEXT, atualizado_em TEXT);
    INSERT INTO cotista_aeronave VALUES ('estancia', 'av-1', 'socio-estancia', 100, 'ATIVO'), ('outro', 'av-1', 'socio-outro', 0, 'ATIVO');
    INSERT INTO lancamentos (id, tipo_caixa, fluxo, status, valor_centavos, origem_tipo, aeronave_id,
      grupo_categoria, categoria_nome, descricao, tipo_rateio, data_emissao, data_vencimento)
      VALUES ('cliente-saida', 'CLIENTE', 'SAIDA', 'EM_ABERTO', 142418, 'REEMBOLSO', 'av-1',
        'CAIXA CLIENTE', 'REEMBOLSO', 'Despesa lançada', 'EXTRA', '2026-09-01', '2026-09-15'),
      ('share-entrada', 'SHARE', 'ENTRADA', 'EM_ABERTO', 142418, 'REEMBOLSO', 'av-1',
        'REEMBOLSOS ENTRADAS', 'REEMBOLSOS ENTRADAS', 'Despesa lançada', 'EXTRA', '2026-09-01', '2026-09-15');
    INSERT INTO contas_areceber (id, lancamentos_id, valor_centavos, status, origem_tipo, origem_id, cotista_id)
      VALUES ('conta-reembolso', 'share-entrada', 142418, 'EM_ABERTO', 'REEMBOLSO', 'reemb-1', 'estancia');
    INSERT INTO reembolsos VALUES ('reemb-1', 'conta-reembolso', 'cliente-saida', 'despesa', 'PENDENTE', NULL, NULL);
  `);
  return { sql, db };
}

test('recebimento de reembolso aceita rateio 50/50 com um único cotista pagando o total', async () => {
  const { sql, db } = fixtureReembolsoShare();
  try {
    const baixa = {
      ...body,
      data_pagamento: '2026-09-15',
      idempotency_key: 'reembolso-estancia-rateio',
      descricao: 'Despesa lançada',
      tipo_rateio: 'VARIAVEL_POR_USO',
      rateio_linhas: [
        { cotista_id: 'outro', percentual: 50, valor_centavos: 71209, valor_pago_real_centavos: 0,
          tipo_pagador: 'COTISTA', pago_por: 'estancia', data_pagamento: '2026-09-15' },
        { cotista_id: 'estancia', percentual: 50, valor_centavos: 71209, valor_pago_real_centavos: 142418,
          tipo_pagador: 'COTISTA', pago_por: 'estancia', data_pagamento: '2026-09-15' },
      ],
    };
    await settleShareRevenue(db, 'share-entrada', baixa, 'gestor');
    const rateios = sql.prepare(`SELECT cotista_id, percentual_uso, tipo_rateio, valor_total_centavos, valor_rateado_centavos,
      valor_pago_real_centavos, pago_por, status FROM rateio_despesas WHERE lancamento_id = 'cliente-saida' ORDER BY cotista_id`).all();
    assert.deepEqual(rateios.map((row) => ({ ...row })), [
      { cotista_id: 'estancia', percentual_uso: 50, tipo_rateio: 'VARIAVEL_POR_USO', valor_total_centavos: 142418,
        valor_rateado_centavos: 71209, valor_pago_real_centavos: 142418, pago_por: 'estancia', status: 'REEMBOLSADO' },
      { cotista_id: 'outro', percentual_uso: 50, tipo_rateio: 'VARIAVEL_POR_USO', valor_total_centavos: 142418,
        valor_rateado_centavos: 71209, valor_pago_real_centavos: 0, pago_por: 'estancia', status: 'REEMBOLSADO' },
    ]);
    const estancia = sql.prepare("SELECT id FROM rateio_despesas WHERE cotista_id = 'estancia'").get();
    const parcelas = sql.prepare(`SELECT json_extract(value, '$.tipo_pagador') AS tipo_pagador, json_extract(value, '$.pagador_cotista_id') AS pagador_cotista_id,
      json_extract(value, '$.valor_centavos') AS valor_centavos FROM rateio_despesas, json_each(baixas_json) WHERE rateio_despesas.id = ?`).all(estancia.id);
    assert.equal(parcelas.length, 1);
    assert.equal(parcelas[0].tipo_pagador, 'COTISTA');
    assert.equal(parcelas[0].pagador_cotista_id, 'estancia');
    assert.equal(parcelas[0].valor_centavos, 142418);
    assert.equal(sql.prepare("SELECT status FROM lancamentos WHERE id = 'cliente-saida'").get().status, 'PAGO');
    assert.equal(sql.prepare("SELECT status FROM contas_areceber WHERE id = 'conta-reembolso'").get().status, 'RECEBIDO');
    assert.equal(sql.prepare("SELECT status FROM lancamentos WHERE id = 'share-entrada'").get().status, 'RECEBIDO');
  } finally { sql.close(); }
});

test('recebimento de reembolso substitui o rateio existente, independente de como estava', async () => {
  const { sql, db } = fixtureReembolsoShare();
  try {
    // Rateio legado: 100% do outro cotista, já com uma parcela confirmada.
    sql.exec(`INSERT INTO rateio_despesas (id, lancamento_id, cotista_id, aeronave_id, tipo_rateio, percentual_uso,
        valor_total_centavos, valor_rateado_centavos, valor_pago_real_centavos, status, baixas_json)
      VALUES ('rateio-legado', 'cliente-saida', 'outro', 'av-1', 'EXTRA', 100, 142418, 142418, 1000, 'AGUARDANDO_REEMBOLSO',
        '[{"id":"p1","status":"CONFIRMADO","valor_centavos":1000}]')`);
    await settleShareRevenue(db, 'share-entrada', {
      ...body,
      data_pagamento: '2026-09-15',
      tipo_rateio: 'VARIAVEL_POR_USO',
      rateio_linhas: [
        { cotista_id: 'outro', percentual: 50, valor_centavos: 71209, valor_pago_real_centavos: 0, tipo_pagador: 'COTISTA', pago_por: 'estancia' },
        { cotista_id: 'estancia', percentual: 50, valor_centavos: 71209, valor_pago_real_centavos: 142418, tipo_pagador: 'COTISTA', pago_por: 'estancia' },
      ],
    }, 'gestor');
    const legado = sql.prepare("SELECT percentual_uso, valor_rateado_centavos, valor_pago_real_centavos, pago_por, status, baixas_json FROM rateio_despesas WHERE id = 'rateio-legado'").get();
    assert.equal(legado.percentual_uso, 50);
    assert.equal(legado.valor_rateado_centavos, 71209);
    assert.equal(legado.valor_pago_real_centavos, 0);
    assert.equal(legado.pago_por, 'estancia');
    assert.equal(legado.status, 'REEMBOLSADO');
    const antigas = JSON.parse(legado.baixas_json).map((parcela) => parcela.status);
    assert.deepEqual(antigas, ['ESTORNADO']);
    assert.equal(sql.prepare("SELECT count(*) n FROM rateio_despesas WHERE cotista_id = 'estancia'").get().n, 1);
  } finally { sql.close(); }
});

test('recebimento de reembolso distribui valores pelo percentual quando o cartão não fecha o total', async () => {
  const { sql, db } = fixtureReembolsoShare();
  try {
    await settleShareRevenue(db, 'share-entrada', {
      ...body,
      data_pagamento: '2026-09-15',
      rateio_linhas: [
        { cotista_id: 'estancia', percentual: 30, valor_centavos: 0 },
        { cotista_id: 'outro', percentual: 70, valor_centavos: 0 },
      ],
    }, 'gestor');
    const valores = sql.prepare(`SELECT cotista_id, valor_rateado_centavos, valor_pago_real_centavos FROM rateio_despesas WHERE cotista_id IS NOT NULL ORDER BY cotista_id`).all()
      .map((row) => ({ ...row }));
    assert.deepEqual(valores, [
      { cotista_id: 'estancia', valor_rateado_centavos: 42725, valor_pago_real_centavos: 42725 },
      { cotista_id: 'outro', valor_rateado_centavos: 99693, valor_pago_real_centavos: 99693 },
    ]);
    assert.equal(sql.prepare('SELECT SUM(valor_rateado_centavos) total FROM rateio_despesas WHERE cotista_id IS NOT NULL').get().total, 142418);
  } finally { sql.close(); }
});
