import { portalBaixasRoutes } from '../src/financeiro/portalBaixasRoutes.ts';
import { parcelasDoRateio } from '../src/financeiro/baixasRateio.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { financeiroRoutes } from '../src/financeiroRoutes.ts';
import { contextoBaixaCotista, pagamentosContextoBaixa, reclassificarPagamentoDiretoShare, settleCotista, settleReceivable } from '../src/financeiro/FinanceiroKernel.ts';
import { calcularCompensacaoBalanco, consolidarRateiosLancamentos } from '../src/financeiro/cotistaDashboard.ts';

function banco(comLancamento = true) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE lancamentos (id TEXT PRIMARY KEY, tipo_caixa TEXT, grupo_categoria TEXT DEFAULT 'CAIXA CLIENTE', fluxo TEXT, status TEXT, data_pagamento TEXT, pago_diretamente INTEGER, atualizado_em TEXT, aeronave_id TEXT, origem_id TEXT, origem_tipo TEXT, reembolsavel INTEGER, valor_centavos INTEGER NOT NULL CHECK(valor_centavos > 0));
    ALTER TABLE lancamentos ADD COLUMN registrado_por TEXT;
    CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, aeronave_id TEXT);
    CREATE TABLE rateio_despesas (id TEXT PRIMARY KEY, lancamento_id TEXT, cotista_id TEXT, aeronave_id TEXT, valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, status TEXT, data_pagamento TEXT, pago_por TEXT, pago_diretamente INTEGER, atualizado_em TEXT);
    ALTER TABLE rateio_despesas ADD COLUMN baixas_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE rateio_despesas ADD COLUMN registrado_por TEXT;
    CREATE TABLE financeiro_baixa_revisoes (chave TEXT PRIMARY KEY, revisao INTEGER NOT NULL);
    CREATE TABLE contas_areceber (id TEXT, lancamentos_id TEXT, recibos_saida_id TEXT, nf_saida_id TEXT, status TEXT);
    CREATE TABLE reembolsos (conta_receber_id TEXT, lancamento_cliente_id TEXT);
    CREATE TABLE envio_despesas (id TEXT PRIMARY KEY, lancamento_id TEXT, tipo TEXT, tipo_caixa TEXT, grupo_categoria TEXT DEFAULT 'CAIXA CLIENTE', descricao TEXT, aeronave_id TEXT, status TEXT, atualizado_em TEXT, pago_por TEXT, pago_diretamente INTEGER, valor REAL, valor_total_despesa REAL, rateio_linhas_json TEXT, anexos_json TEXT, movimentacao_id TEXT);
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, status TEXT, tipo_user TEXT, departamento TEXT, nome_exibicao TEXT, nome_completo TEXT);
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);
    INSERT INTO user_profiles VALUES ('usuario', 'ATIVO', 'user', NULL, NULL, 'Nome da Analista'),
      ('leitor', 'ATIVO', 'Administrativo', NULL, NULL, 'Nome do Leitor');
    INSERT INTO usuarios_funcoes VALUES ('usuario', 'Financeiro');
    INSERT INTO cotista_aeronave VALUES ('a','av'), ('b','av');
    INSERT INTO rateio_despesas (id,lancamento_id,cotista_id,aeronave_id,valor_rateado_centavos,valor_pago_real_centavos,status) VALUES ('ra','l','a','av',500000,NULL,'EM_ABERTO'), ('rb','l','b','av',500000,NULL,'EM_ABERTO');
  `);
  if (comLancamento) sqlite.exec("INSERT INTO lancamentos (id,tipo_caixa,fluxo,status,aeronave_id,valor_centavos) VALUES ('l','CLIENTE','SAIDA','EM_ABERTO','av',1000000)");
  else sqlite.exec("INSERT INTO envio_despesas (id,lancamento_id,tipo,tipo_caixa,aeronave_id,status) VALUES ('envio','l','cliente','CLIENTE','av','EMAIL_ENVIADO')");
  const prepare = (sql, values = []) => ({
    bind(...v) { return prepare(sql,v); },
    async first() { return sqlite.prepare(sql).get(...values) || null; },
    async all() { return {results:sqlite.prepare(sql).all(...values)}; },
    async run() { return sqlite.prepare(sql).run(...values); },
  });
  return { sqlite, prepare, async batch(stmts) { sqlite.exec('BEGIN'); try { const result=[];for(const s of stmts)result.push(await s.run());sqlite.exec('COMMIT');return result; }catch(e){sqlite.exec('ROLLBACK');throw e;} } };
}
const baixa = (cotista, valor=500000, extra={}) => ({pagamentos:[{idempotency_key:`pagamento-${cotista}-${valor}`,tipo_pagador:'COTISTA',pagador_cotista_id:cotista,valor_centavos:valor,data_pagamento:cotista==='a'?'2026-11-01':'2026-11-08',forma_pagamento:'PIX',comprovante_url:`https://documentos.test/${cotista}.pdf`,rateios:[{rateio_id:`r${cotista}`,valor_centavos:valor}],...extra}]});

function bancoBaixaCard(comRateio = true) {
  const db = banco(true);
  db.sqlite.exec(`
    ALTER TABLE lancamentos ADD COLUMN descricao TEXT DEFAULT 'Despesa original';
    ALTER TABLE lancamentos ADD COLUMN data_emissao TEXT DEFAULT '2026-11-01';
    ALTER TABLE lancamentos ADD COLUMN data_vencimento TEXT;
    ALTER TABLE lancamentos ADD COLUMN periodicidade TEXT;
    ALTER TABLE lancamentos ADD COLUMN categoria_cliente_id TEXT;
    ALTER TABLE lancamentos ADD COLUMN categoria_nome TEXT;
    ALTER TABLE lancamentos ADD COLUMN fornecedores_favoritos_id TEXT;
    ALTER TABLE lancamentos ADD COLUMN fornecedor_nome TEXT;
    ALTER TABLE lancamentos ADD COLUMN tipo_rateio TEXT;
    ALTER TABLE lancamentos ADD COLUMN observacoes TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN status TEXT DEFAULT 'ativo';
    ALTER TABLE cotista_aeronave ADD COLUMN percentual_sociedade REAL DEFAULT 50;
    ALTER TABLE rateio_despesas ADD COLUMN valor_total_centavos INTEGER DEFAULT 1000000;
    ALTER TABLE rateio_despesas ADD COLUMN descricao_despesa TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN data_emissao TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN data_vencimento TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN periodicidade TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN categoria_id TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN categoria_nome TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN fornecedor_id TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN tipo_rateio TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN percentual_sociedade REAL;
    ALTER TABLE rateio_despesas ADD COLUMN percentual_uso REAL;
    ALTER TABLE rateio_despesas ADD COLUMN observacoes TEXT;
    CREATE TABLE categoria_movimentacao_cliente (id TEXT PRIMARY KEY, nome TEXT);
    INSERT INTO categoria_movimentacao_cliente VALUES ('cat-nova', 'Manutenção');
    CREATE TABLE fornecedores_favoritos (id TEXT PRIMARY KEY, nome_completo TEXT, apelido TEXT);
    INSERT INTO fornecedores_favoritos VALUES ('forn-novo', 'Fornecedor Novo', 'Fornecedor Novo');
    CREATE TABLE fornecedores_combustivel (id TEXT, nome_fornecedor TEXT);
    CREATE TABLE agenda_contatos_fornecedores (id TEXT, razao_social TEXT, empresa TEXT, nome_contato_responsavel TEXT);
    UPDATE lancamentos SET descricao = 'Despesa original', data_emissao = '2026-11-01' WHERE id = 'l';
  `);
  if (!comRateio) db.sqlite.exec("DELETE FROM rateio_despesas WHERE lancamento_id = 'l'");
  return db;
}

function bancoReembolso(comLancamento = true) {
  const db = banco(comLancamento);
  db.sqlite.exec(`
    ALTER TABLE cotista_aeronave ADD COLUMN cliente_id TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN socio_id TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN status TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN codigo_cliente TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN percentual_sociedade REAL DEFAULT 50;
    CREATE TABLE cliente (id TEXT PRIMARY KEY, razao_social TEXT);
    CREATE TABLE hold_socios (id TEXT PRIMARY KEY, holding_id TEXT, nome TEXT);
    CREATE TABLE contas_bancarias (id TEXT PRIMARY KEY, ativo INTEGER, tipo_caixa TEXT, banco TEXT, numero_conta TEXT);
    INSERT INTO contas_bancarias VALUES ('share', 1, 'SHARE', 'Sicredi', ''), ('holding', 1, 'HOLDING', 'Bradesco', '');
    CREATE TABLE categoria_movimentacao_cliente (id TEXT PRIMARY KEY);
    INSERT INTO categoria_movimentacao_cliente VALUES ('cat-cliente');
    CREATE TABLE categoria_movimentacao_share (id TEXT PRIMARY KEY, nome TEXT, grupo_categoria TEXT, categoria_cliente_id TEXT);
    INSERT INTO categoria_movimentacao_share VALUES ('cat-share', 'Manutenção', 'DESPESAS REEMBOLSÁVEIS', 'cat-cliente');
    CREATE TABLE contas_apagar (id TEXT PRIMARY KEY, lancamentos_id TEXT REFERENCES lancamentos(id),
      data_vencimento TEXT, valor_centavos INTEGER, data_pagamento TEXT, status TEXT, banco_pagamento TEXT, comprovante_pagamento_url TEXT);
    ALTER TABLE contas_areceber ADD COLUMN valor_centavos INTEGER;
    ALTER TABLE contas_areceber ADD COLUMN data_recebimento TEXT;
    ALTER TABLE contas_areceber ADD COLUMN data_pagamento TEXT;
    ALTER TABLE contas_areceber ADD COLUMN banco_recebimento TEXT;
    ALTER TABLE contas_areceber ADD COLUMN comprovante_recebimento_url TEXT;
    CREATE TABLE financeiro_vinculos (id TEXT PRIMARY KEY, origem_tipo TEXT, origem_id TEXT, destino_tipo TEXT, destino_id TEXT);
    ALTER TABLE reembolsos ADD COLUMN id TEXT;
    ALTER TABLE reembolsos ADD COLUMN lancamento_origem_id TEXT REFERENCES lancamentos(id);
    ALTER TABLE reembolsos ADD COLUMN valor_centavos INTEGER;
    ALTER TABLE reembolsos ADD COLUMN status TEXT;
    ALTER TABLE reembolsos ADD COLUMN recebido_em TEXT;
    ALTER TABLE reembolsos ADD COLUMN idempotency_key TEXT;
    CREATE TABLE auditoria_financeira (id TEXT PRIMARY KEY, entidade TEXT, entidade_id TEXT, operacao TEXT);
    ALTER TABLE lancamentos ADD COLUMN descricao TEXT;
    ALTER TABLE lancamentos ADD COLUMN data_emissao TEXT;
    ALTER TABLE lancamentos ADD COLUMN escopo_financeiro TEXT;
    ALTER TABLE lancamentos ADD COLUMN conta_bancaria_id TEXT;
    ALTER TABLE lancamentos ADD COLUMN forma_pagamento TEXT;
    ALTER TABLE lancamentos ADD COLUMN comprovante_url TEXT;
    ALTER TABLE lancamentos ADD COLUMN reembolso_quitado INTEGER;
    ALTER TABLE lancamentos ADD COLUMN idempotency_key TEXT;
    UPDATE lancamentos SET descricao = 'Despesa original', valor_centavos = 1000000, data_emissao = '2026-11-01';
    ALTER TABLE rateio_despesas ADD COLUMN valor_total_centavos INTEGER DEFAULT 1000000;
    ALTER TABLE rateio_despesas ADD COLUMN descricao_despesa TEXT DEFAULT 'Despesa original';
    ALTER TABLE rateio_despesas ADD COLUMN data_emissao TEXT DEFAULT '2026-11-01';
    ALTER TABLE rateio_despesas ADD COLUMN categoria_id TEXT DEFAULT 'cat-cliente';
    ALTER TABLE rateio_despesas ADD COLUMN categoria_nome TEXT DEFAULT 'Manutenção';
    ALTER TABLE rateio_despesas ADD COLUMN origem_tipo TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN origem_id TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN percentual_uso REAL DEFAULT 50;
  `);
  const colunas = {
    lancamentos: ['cotista_aeronave_id', 'categoria_share_id', 'categoria_cliente_id', 'categoria_nome',
      'periodicidade', 'fornecedores_favoritos_id', 'fornecedor_nome', 'subcategoria_1', 'subcategoria_2', 'subcategoria_3',
      'subcategoria_4', 'data_vencimento', 'colaborador_id', 'criado_por', 'pago_por', 'tipo_rateio', 'observacoes', 'valor_efetivo_baixa_centavos',
      'numero_nf', 'numero_recibo', 'numero_boleto', 'numero_doc', 'numero_demonstrativo',
      'url_nf', 'url_recibo', 'url_boleto', 'url_doc', 'url_demonstrativo', 'anexos_json'],
    contas_apagar: ['descricao', 'aeronave_id', 'categoria_id', 'categoria_nome', 'fornecedor_id', 'origem_tipo', 'criado_por'],
    contas_areceber: ['data_vencimento', 'descricao', 'categoria_nome', 'aeronave_id', 'cotista_id', 'origem_tipo',
      'idempotency_key', 'criado_por', 'atualizado_em', 'origem_id'],
    reembolsos: ['cotista_id', 'colaborador_id', 'criado_por', 'atualizado_em'],
    auditoria_financeira: ['valor_anterior_centavos', 'valor_novo_centavos', 'usuario_id', 'motivo', 'idempotency_key'],
  };
  for (const [tabela, campos] of Object.entries(colunas)) {
    for (const campo of campos) db.sqlite.exec(`ALTER TABLE ${tabela} ADD COLUMN ${campo} TEXT`);
  }
  return db;
}

const baixaFornecedor = {
  idempotency_key: 'correcao-1', rateio_id: 'rb', valor_centavos: 500000, data_pagamento: '2026-11-08',
  conta_bancaria_id: 'share', forma_pagamento: 'PIX', comprovante_url: '/fornecedor.pdf', status_reembolso: 'PENDENTE',
};

test('PATCH de rateio aberto reconhece valorCentavos e não trata a baixa como alteração de rateio', async () => {
  const db = banco(false);
  db.sqlite.exec(`
    UPDATE envio_despesas SET lancamento_id = NULL WHERE id = 'envio';
    ALTER TABLE rateio_despesas ADD COLUMN percentual_sociedade REAL;
    ALTER TABLE rateio_despesas ADD COLUMN percentual_uso REAL;
    ALTER TABLE rateio_despesas ADD COLUMN valor_total_centavos INTEGER;
    DELETE FROM rateio_despesas WHERE id = 'rb';
    UPDATE rateio_despesas SET lancamento_id = 'envio', percentual_sociedade = 50, percentual_uso = 50, valor_total_centavos = 500000 WHERE lancamento_id = 'l';
  `);
  const app = new Hono().use('*', async (c, next) => { c.set('userId', 'usuario'); await next(); }).route('/api/financeiro', financeiroRoutes);
  const response = await app.request('/api/financeiro/lancamentos/envio', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      valor_centavos: 500000,
      rateios: [
        { id: 'ra', cotista_id: 'a', percentual: 100, valorCentavos: 500000 },
        { cotista_id: '260c69cd-3cd4-4551-828c-d8615f11e1a5', percentual: 0, valorCentavos: 0 },
      ],
    }),
  }, { SHARE_DB: db });
  assert.equal(response.status, 200);
  const row = db.sqlite.prepare("SELECT percentual_uso, valor_rateado_centavos, status FROM rateio_despesas WHERE id = 'ra'").get();
  assert.deepEqual({ ...row }, { percentual_uso: 100, valor_rateado_centavos: 500000, status: 'EM_ABERTO' });
});

test('reclassifica só o cotista pendente e cria os três movimentos com o reembolso aberto', async () => {
  const db = bancoReembolso();
  await settleCotista(db, 'l', baixa('a'), 'usuario');
  const original = db.sqlite.prepare("SELECT * FROM rateio_despesas WHERE id = 'ra'").get();
  const r = await reclassificarPagamentoDiretoShare(db, 'l', baixaFornecedor, 'usuario');
  assert.deepEqual(db.sqlite.prepare("SELECT * FROM rateio_despesas WHERE id = 'ra'").get(), original);
  const rateio = db.sqlite.prepare("SELECT * FROM rateio_despesas WHERE id = 'rb'").get();
  assert.equal(rateio.status, 'AGUARDANDO_REEMBOLSO');
  assert.equal(rateio.valor_pago_real_centavos, 0);
  assert.equal(rateio.pago_diretamente, 0);
  assert.equal(rateio.lancamento_id, r.lancamentoClienteId);
  assert.equal(rateio.registrado_por, 'Nome da Analista');
  const lancamentos = db.sqlite.prepare('SELECT * FROM lancamentos').all();
  const estados = new Map(lancamentos.map(l => [l.id, [l.tipo_caixa, l.fluxo, l.status, l.valor_centavos]]));
  assert.deepEqual(estados.get('l'), ['CLIENTE', 'SAIDA', 'PAGO', 500000]);
  assert.deepEqual(estados.get(r.lancamentoId), ['SHARE', 'ENTRADA', 'EM_ABERTO', 500000]);
  assert.deepEqual(estados.get(r.lancamentoClienteId), ['CLIENTE', 'SAIDA', 'EM_ABERTO', 500000]);
  assert.deepEqual(estados.get(r.lancamento_fornecedor_id), ['SHARE', 'SAIDA', 'PAGO', 500000]);
  assert.equal(db.sqlite.prepare('SELECT status FROM contas_areceber').get().status, 'EM_ABERTO');
  assert.equal(db.sqlite.prepare('SELECT banco_pagamento FROM contas_apagar').get().banco_pagamento, 'share');
  assert.equal((await reclassificarPagamentoDiretoShare(db, 'l', baixaFornecedor, 'usuario')).idempotent, true);
  await assert.rejects(reclassificarPagamentoDiretoShare(db, 'l', { ...baixaFornecedor, observacoes: 'Alterada' }, 'usuario'),
    { code: 'idempotencia_conflitante' });
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM reembolsos').get().n, 1);
  await settleCotista(db, r.lancamentoClienteId, baixa('b', 500000, {
    idempotency_key: 'recebimento-posterior', conta_bancaria_id: 'share',
  }), 'usuario');
  assert.equal(db.sqlite.prepare('SELECT status FROM reembolsos').get().status, 'REEMBOLSADO');
  assert.equal(db.sqlite.prepare('SELECT reembolso_quitado FROM lancamentos WHERE id = ?').get(r.lancamento_fornecedor_id).reembolso_quitado, 1);
  const recebido = db.sqlite.prepare("SELECT status, pago_por FROM rateio_despesas WHERE id = 'rb'").get();
  assert.equal(recebido.status, 'REEMBOLSADO');
  assert.equal(recebido.pago_por, 'b');
});

test('preserva parcela direta anterior e registra recebimento e comprovante próprios para o reembolso', async () => {
  const db = bancoReembolso(false);
  await settleCotista(db, 'l', baixa('b', 100000), 'usuario');
  const r = await reclassificarPagamentoDiretoShare(db, 'l', {
    ...baixaFornecedor, valor_centavos: 400000, status_reembolso: 'PAGO',
    data_recebimento: '2026-11-10', conta_recebimento_id: 'share', forma_recebimento: 'TRANSFERENCIA',
    comprovante_recebimento_url: '/recebimento.pdf',
  }, 'usuario');
  const origem = db.sqlite.prepare("SELECT * FROM rateio_despesas WHERE id = 'rb'").get();
  const reembolso = db.sqlite.prepare('SELECT * FROM rateio_despesas WHERE id = ?').get(r.rateio_ids[0]);
  assert.equal(origem.valor_rateado_centavos, 100000);
  assert.equal(origem.status, 'PAGO_DIRETAMENTE');
  assert.equal(JSON.parse(origem.baixas_json)[0].pagador_cotista_id, 'b');
  assert.equal(reembolso.status, 'REEMBOLSADO');
  assert.equal(JSON.parse(reembolso.baixas_json)[0].comprovante_url, '/recebimento.pdf');
  assert.equal(db.sqlite.prepare('SELECT status FROM contas_areceber').get().status, 'RECEBIDO');
  assert.equal(db.sqlite.prepare('SELECT comprovante_pagamento_url FROM contas_apagar').get().comprovante_pagamento_url, '/fornecedor.pdf');
  assert.equal(db.sqlite.prepare("SELECT status FROM rateio_despesas WHERE id = 'ra'").get().status, 'EM_ABERTO');
});

test('aceita débito automático no pagamento ao fornecedor e no recebimento do reembolso', async () => {
  const db = bancoReembolso(false);
  const r = await reclassificarPagamentoDiretoShare(db, 'l', {
    ...baixaFornecedor,
    forma_pagamento: 'DEBITO_AUTOMATICO',
    status_reembolso: 'PAGO',
    data_recebimento: '2026-11-10',
    conta_recebimento_id: 'share',
    forma_recebimento: 'DEBITO_AUTOMATICO',
  }, 'usuario');
  assert.equal(db.sqlite.prepare('SELECT forma_pagamento FROM lancamentos WHERE id = ?').get(r.lancamento_fornecedor_id).forma_pagamento, 'DEBITO_AUTOMATICO');
});

test('mantém a despesa original quando a reclassificação falha ou o usuário não acessa o caixa Share', async () => {
  const db = bancoReembolso();
  const dbSemAcesso = bancoReembolso();
  dbSemAcesso.sqlite.prepare("DELETE FROM usuarios_funcoes WHERE user_id = 'usuario'").run();
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('userId', 'usuario'); await next(); });
  app.route('/api/financeiro', financeiroRoutes);
  const resposta = await app.request('/api/financeiro/cotista/lancamentos/l/baixa-share', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(baixaFornecedor),
  }, { SHARE_DB: dbSemAcesso });
  assert.equal(resposta.status, 403);
  await assert.rejects(reclassificarPagamentoDiretoShare(db, 'l', { ...baixaFornecedor, conta_bancaria_id: 'holding' }, 'usuario'),
    { code: 'conta_bancaria_share_invalida' });
  db.sqlite.exec("CREATE TRIGGER falhar_reembolso BEFORE INSERT ON reembolsos BEGIN SELECT RAISE(ABORT, 'falha de gravação'); END;");
  await assert.rejects(reclassificarPagamentoDiretoShare(db, 'l', baixaFornecedor, 'usuario'), /falha de gravação/);
  assert.equal(db.sqlite.prepare("SELECT status FROM rateio_despesas WHERE id = 'rb'").get().status, 'EM_ABERTO');
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n, 1);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM contas_apagar').get().n, 0);
});

test('duas baixas diretas têm datas e comprovantes individuais; nulo mantém pai em aberto', async () => {
  const db=banco();
  assert.equal((await contextoBaixaCotista(db,'l')).rateios.length,2);
  await settleCotista(db,'l',baixa('a'),'usuario');
  assert.equal(db.sqlite.prepare("SELECT registrado_por FROM rateio_despesas WHERE id='ra'").get().registrado_por, 'Nome da Analista');
  assert.equal(db.sqlite.prepare("SELECT registrado_por FROM lancamentos WHERE id='l'").get().registrado_por, 'Nome da Analista');
  assert.equal(db.sqlite.prepare("SELECT status FROM lancamentos WHERE id='l'").get().status,'EM_ABERTO');
  assert.equal(db.sqlite.prepare("SELECT status FROM rateio_despesas WHERE id='rb'").get().status,'EM_ABERTO');
  assert.equal(db.sqlite.prepare("SELECT valor_pago_real_centavos FROM rateio_despesas WHERE id='rb'").get().valor_pago_real_centavos,null);
  await settleCotista(db,'l',baixa('b'),'usuario');
  assert.equal(db.sqlite.prepare("SELECT status FROM lancamentos WHERE id='l'").get().status,'PAGO');
  const historico=db.sqlite.prepare(`SELECT rateio_id,data_pagamento,comprovante_url FROM ${parcelasDoRateio('rateio_despesas')} ORDER BY rateio_id`).all();
  assert.deepEqual(historico.map(r=>({...r})),[{rateio_id:'ra',data_pagamento:'2026-11-01',comprovante_url:'https://documentos.test/a.pdf'},{rateio_id:'rb',data_pagamento:'2026-11-08',comprovante_url:'https://documentos.test/b.pdf'}]);
  const registros = await pagamentosContextoBaixa(db, await contextoBaixaCotista(db,'ra'));
  assert.equal(registros.length,1); assert.equal(registros[0].rateio_id,'ra'); assert.equal(registros[0].comprovante_url,'https://documentos.test/a.pdf');
  assert.equal((await pagamentosContextoBaixa(db, await contextoBaixaCotista(db,'l'))).length,2);
  assert.equal((await settleCotista(db,'l',baixa('b'),'usuario')).idempotent,true);
  assert.equal(db.sqlite.prepare(`SELECT COUNT(*) n FROM ${parcelasDoRateio('rateio_despesas')}`).get().n,2);
});

test('baixa-card cria rateio somente após decisão explícita e salva múltiplos pagamentos e metadados', async () => {
  const db = bancoBaixaCard(false);
  const app = new Hono().use('*', async (c, next) => { c.set('userId', 'usuario'); await next(); }).route('/api/financeiro', financeiroRoutes);
  const payload = {
    criar_rateio: true,
    descricao: 'Revisão de motor',
    valor_centavos: 1000000,
    data_emissao: '2026-12-01',
    data_vencimento: '2026-12-20',
    periodicidade: 'ÚNICO',
    categoria_id: 'cat-nova',
    fornecedor_id: 'forn-novo',
    rateios: [
      { id: 'card-a', cotista_id: 'a', percentual: 40, valor_centavos: 400000 },
      { id: 'card-b', cotista_id: 'b', percentual: 60, valor_centavos: 600000 },
    ],
    pagamentos: [
      { idempotency_key: 'card-pagamento-a', tipo_pagador: 'COTISTA', pagador_cotista_id: 'a', valor_centavos: 400000,
        data_pagamento: '2026-12-02', forma_pagamento: 'PIX', comprovante_url: '/comprovante-a.pdf',
        rateios: [{ rateio_id: 'card-a', valor_centavos: 400000 }] },
      { idempotency_key: 'card-pagamento-b', tipo_pagador: 'COTISTA', pagador_cotista_id: 'b', valor_centavos: 600000,
        data_pagamento: '2026-12-03', forma_pagamento: 'TRANSFERENCIA', comprovante_url: '/comprovante-b.pdf' },
    ],
  };
  const request = (body) => app.request('/api/financeiro/lancamentos/l/baixa-card', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, { SHARE_DB: db });

  const semDecisao = await request({ ...payload, criar_rateio: false });
  assert.equal(semDecisao.status, 409);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM rateio_despesas WHERE lancamento_id = 'l'").get().n, 0);

  const resposta = await request(payload);
  assert.equal(resposta.status, 200, await resposta.text());
  assert.equal(db.sqlite.prepare("SELECT descricao FROM lancamentos WHERE id = 'l'").get().descricao, 'Revisão de motor');
  assert.equal(db.sqlite.prepare("SELECT data_vencimento FROM lancamentos WHERE id = 'l'").get().data_vencimento, '2026-12-20');
  assert.equal(db.sqlite.prepare("SELECT status FROM lancamentos WHERE id = 'l'").get().status, 'PAGO');
  const rateios = db.sqlite.prepare("SELECT * FROM rateio_despesas WHERE lancamento_id = 'l' ORDER BY cotista_id").all();
  assert.deepEqual(rateios.map((r) => [r.cotista_id, r.valor_rateado_centavos, r.categoria_id, r.fornecedor_id]), [
    ['a', 400000, 'cat-nova', 'forn-novo'], ['b', 600000, 'cat-nova', 'forn-novo'],
  ]);
  const pagamentos = await pagamentosContextoBaixa(db, await contextoBaixaCotista(db, 'l'));
  assert.deepEqual(pagamentos.map((p) => [p.pagador_cotista_id, p.data_pagamento, p.comprovante_url]), [
    ['a', '2026-12-02', '/comprovante-a.pdf'], ['b', '2026-12-03', '/comprovante-b.pdf'],
  ]);
  assert.equal((await (await request(payload)).json()).idempotent, true);
  assert.equal(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${parcelasDoRateio('rateio_despesas')}`).get().n, 2);
});

test('baixa-card ajusta valores e percentuais do rateio aberto na mesma transação da baixa', async () => {
  const db = bancoBaixaCard();
  const app = new Hono().use('*', async (c, next) => { c.set('userId', 'usuario'); await next(); }).route('/api/financeiro', financeiroRoutes);
  const response = await app.request('/api/financeiro/lancamentos/l/baixa-card', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      descricao: 'Despesa ajustada na baixa',
      valor_centavos: 1000000,
      data_emissao: '2026-11-01',
      data_vencimento: '2026-11-20',
      categoria_id: 'cat-nova',
      fornecedor_id: 'forn-novo',
      rateios: [
        { id: 'ra', cotista_id: 'a', percentual: 60, valorCentavos: 600000 },
        { id: 'rb', cotista_id: 'b', percentual: 40, valorCentavos: 400000 },
      ],
      pagamentos: [{
        idempotency_key: 'ajuste-na-baixa',
        tipo_pagador: 'COTISTA',
        pagador_cotista_id: 'a',
        valor_centavos: 600000,
        data_pagamento: '2026-11-02',
        rateios: [{ rateio_id: 'ra', valor_centavos: 600000 }],
      }],
    }),
  }, { SHARE_DB: db });
  assert.equal(response.status, 200, await response.text());
  const rows = db.sqlite.prepare("SELECT cotista_id, percentual_uso, valor_rateado_centavos, valor_pago_real_centavos FROM rateio_despesas WHERE lancamento_id = 'l' ORDER BY cotista_id").all();
  assert.deepEqual(rows.map((row) => [row.cotista_id, row.percentual_uso, row.valor_rateado_centavos, row.valor_pago_real_centavos]), [
    ['a', 60, 600000, 600000], ['b', 40, 400000, null],
  ]);
  assert.equal(db.sqlite.prepare("SELECT descricao FROM lancamentos WHERE id = 'l'").get().descricao, 'Despesa ajustada na baixa');
});

test('baixa-card não cria rateio para lançamento que já foi baixado', async () => {
  const db = bancoBaixaCard(false);
  db.sqlite.exec("UPDATE lancamentos SET status = 'PAGO' WHERE id = 'l'");
  const app = new Hono().use('*', async (c, next) => { c.set('userId', 'usuario'); await next(); }).route('/api/financeiro', financeiroRoutes);
  const resposta = await app.request('/api/financeiro/lancamentos/l/baixa-card', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ criar_rateio: true, valor_centavos: 1000000, rateios: [
      { id: 'paid-a', cotista_id: 'a', percentual: 50, valor_centavos: 500000 },
      { id: 'paid-b', cotista_id: 'b', percentual: 50, valor_centavos: 500000 },
    ] }),
  }, { SHARE_DB: db });
  assert.equal(resposta.status, 409);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM rateio_despesas WHERE lancamento_id = 'l'").get().n, 0);
});

test('baixa-card desfaz metadados, rateios e pagamentos se qualquer statement falhar', async () => {
  const db = bancoBaixaCard(false);
  db.sqlite.exec("CREATE TRIGGER falhar_baixa_card BEFORE UPDATE OF baixas_json ON rateio_despesas BEGIN SELECT RAISE(ABORT, 'falha de baixa card'); END;");
  const app = new Hono().use('*', async (c, next) => { c.set('userId', 'usuario'); await next(); }).route('/api/financeiro', financeiroRoutes);
  const payload = {
    criar_rateio: true, descricao: 'Não deve persistir', valor_centavos: 1000000,
    data_emissao: '2026-12-01', data_vencimento: '2026-12-20',
    rateios: [
      { id: 'rollback-a', cotista_id: 'a', percentual: 50, valor_centavos: 500000 },
      { id: 'rollback-b', cotista_id: 'b', percentual: 50, valor_centavos: 500000 },
    ],
    pagamentos: [
      { idempotency_key: 'rollback-a', tipo_pagador: 'COTISTA', pagador_cotista_id: 'a', valor_centavos: 500000,
        data_pagamento: '2026-12-02', rateios: [{ rateio_id: 'rollback-a', valor_centavos: 500000 }] },
      { idempotency_key: 'rollback-b', tipo_pagador: 'COTISTA', pagador_cotista_id: 'b', valor_centavos: 500000,
        data_pagamento: '2026-12-03', rateios: [{ rateio_id: 'rollback-b', valor_centavos: 500000 }] },
    ],
  };
  const resposta = await app.request('/api/financeiro/lancamentos/l/baixa-card', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  }, { SHARE_DB: db });
  assert.equal(resposta.status, 500);
  assert.equal(db.sqlite.prepare("SELECT descricao FROM lancamentos WHERE id = 'l'").get().descricao, 'Despesa original');
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM rateio_despesas WHERE lancamento_id = 'l'").get().n, 0);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM financeiro_baixa_revisoes').get().n, 0);
});

test('pagamento parcial preserva saldo, rejeita excesso e respeita seleção de rateio', async () => {
  const db=banco();await settleCotista(db,'ra',baixa('a',200000),'usuario');
  assert.equal(db.sqlite.prepare("SELECT status FROM rateio_despesas WHERE id='ra'").get().status,'EM_ABERTO');
  await assert.rejects(settleCotista(db,'ra',baixa('a',900000),'usuario'),e=>e.code==='despesa_excedida');
  await assert.rejects(settleCotista(db,'ra',baixa('b'),'usuario'),e=>e.code==='rateio_fora_da_conta');
  await settleCotista(db,'ra',baixa('a',300000),'usuario');
  assert.equal(db.sqlite.prepare("SELECT status FROM lancamentos WHERE id='l'").get().status,'EM_ABERTO');
});

test('um cotista pode registrar pagamento integral da despesa 50/50 em sua própria linha de rateio', async () => {
  const db = banco();
  await settleCotista(db, 'l', baixa('a', 1000000), 'usuario');
  const rateios = db.sqlite.prepare('SELECT id, valor_rateado_centavos, valor_pago_real_centavos, status FROM rateio_despesas ORDER BY id').all();
  assert.deepEqual(rateios.map(({ id, valor_rateado_centavos, valor_pago_real_centavos, status }) => [id, valor_rateado_centavos, valor_pago_real_centavos, status]), [
    ['ra', 500000, 1000000, 'PAGO_DIRETAMENTE'],
    ['rb', 500000, null, 'PAGO'],
  ]);
  assert.equal(db.sqlite.prepare("SELECT status FROM lancamentos WHERE id='l'").get().status, 'PAGO');
  const grupo = consolidarRateiosLancamentos(rateios.map((rateio) => ({
    ...rateio, origem_rateio: 'rateio_despesas', lancamento_id: 'l', participante_id: rateio.id === 'ra' ? 'a' : 'b',
    valor_pago_real_centavos: rateio.valor_pago_real_centavos ?? 0,
  })))[0];
  assert.equal(grupo.status, 'PAGO');
  assert.equal(grupo.valor_pago_real_centavos, 1000000);
});

test('um único cotista paga 100% da despesa rateada em três cotas em uma vez', async () => {
  const db = banco();
  db.sqlite.exec(`
    DELETE FROM rateio_despesas;
    INSERT INTO cotista_aeronave VALUES ('tunna','av');
    INSERT INTO rateio_despesas (id,lancamento_id,cotista_id,aeronave_id,valor_rateado_centavos,valor_pago_real_centavos,status) VALUES
      ('r-tunna','l','tunna','av',15766,0,'EM_ABERTO'),
      ('r-b','l','b','av',15767,0,'EM_ABERTO'),
      ('r-c','l','c','av',15767,0,'EM_ABERTO');
    UPDATE lancamentos SET valor_centavos = 47300 WHERE id = 'l';
  `);
  await settleCotista(db, 'l', {
    pagamentos: [{
      idempotency_key: 'pagamento-unico-tunna-47300',
      tipo_pagador: 'COTISTA',
      pagador_cotista_id: 'tunna',
      valor_centavos: 47300,
      data_pagamento: '2026-01-26',
      forma_pagamento: 'PIX',
      rateios: [
        { rateio_id: 'r-tunna', valor_centavos: 15766 },
        { rateio_id: 'r-b', valor_centavos: 15767 },
        { rateio_id: 'r-c', valor_centavos: 15767 },
      ],
    }],
  }, 'usuario');
  const rateios = db.sqlite.prepare('SELECT id, cotista_id, valor_rateado_centavos, valor_pago_real_centavos, pago_por, status FROM rateio_despesas ORDER BY cotista_id').all();
  assert.deepEqual(rateios.map(({ id, valor_rateado_centavos, valor_pago_real_centavos, pago_por, status }) => [id, valor_rateado_centavos, valor_pago_real_centavos, pago_por, status]), [
    ['r-b', 15767, 0, 'tunna', 'PAGO_DIRETAMENTE'],
    ['r-c', 15767, 0, 'tunna', 'PAGO_DIRETAMENTE'],
    ['r-tunna', 15766, 47300, 'tunna', 'PAGO_DIRETAMENTE'],
  ]);
  // Cada cota liquidada registra sua parcela: a da pagadora com o desembolso
  // integral e as demais com valor 0 (sem duplicar o pagamento).
  const parcelasPorRateio = db.sqlite.prepare('SELECT id, baixas_json FROM rateio_despesas ORDER BY id').all()
    .map((linha) => ({ id: linha.id, parcelas: JSON.parse(linha.baixas_json || '[]') }));
  assert.deepEqual(parcelasPorRateio.map(({ id, parcelas }) => [id, parcelas.length, parcelas[0]?.pagador_cotista_id, parcelas[0]?.valor_centavos, parcelas[0]?.status]), [
    ['r-b', 1, 'tunna', 0, 'CONFIRMADO'],
    ['r-c', 1, 'tunna', 0, 'CONFIRMADO'],
    ['r-tunna', 1, 'tunna', 47300, 'CONFIRMADO'],
  ]);
  assert.equal(parcelasPorRateio.reduce((soma, item) => soma + item.parcelas.reduce((s, p) => s + Number(p.valor_centavos || 0), 0), 0), 47300, 'o desembolso total não é duplicado nas cotas alheias');
  assert.equal(db.sqlite.prepare("SELECT status FROM lancamentos WHERE id='l'").get().status, 'PAGO');
});

test('contexto da baixa expõe a programação do envio com pagador único', async () => {
  const db = banco();
  db.sqlite.exec(`
    DELETE FROM rateio_despesas;
    INSERT INTO cotista_aeronave VALUES ('tunna','av');
    INSERT INTO rateio_despesas (id,lancamento_id,cotista_id,aeronave_id,valor_rateado_centavos,valor_pago_real_centavos,status,pago_por,pago_diretamente) VALUES
      ('r-tunna','l','tunna','av',15766,0,'EM_ABERTO','tunna',0),
      ('r-b','l','b','av',15767,0,'EM_ABERTO','tunna',0),
      ('r-c','l','c','av',15767,0,'EM_ABERTO','tunna',0);
    UPDATE lancamentos SET valor_centavos = 47300, origem_tipo = 'ENVIO_DESPESA', origem_id = 'envio-programado' WHERE id = 'l';
    INSERT INTO envio_despesas (id,lancamento_id,tipo,tipo_caixa,grupo_categoria,descricao,aeronave_id,status,pago_por,pago_diretamente,valor,valor_total_despesa,rateio_linhas_json,anexos_json)
    VALUES ('envio-programado','l','cliente','CLIENTE','CAIXA CLIENTE','Recibo Power Bank','av','CONVERTIDO','tunna',0,473.00,473.00,
      '[{"cotista_id":"tunna","percentual":33.333,"valor_centavos":15766,"pago_por":"tunna"},{"cotista_id":"b","percentual":33.333,"valor_centavos":15767,"pago_por":"tunna"},{"cotista_id":"c","percentual":33.334,"valor_centavos":15767,"pago_por":"tunna"}]',
      '[{"id":"anexo-1","tipo":"recibo","numero":"001","url":"https://example.com/recibo.pdf","cotista_id":"tunna"}]');
  `);
  const contexto = await contextoBaixaCotista(db, 'l');
  assert.equal(contexto.programacao_pagamento.pagador_cotista_id, 'tunna');
  assert.equal(contexto.programacao_pagamento.pagamento_unico, true);
  assert.equal(contexto.programacao_pagamento.tipo, 'cliente');
  assert.deepEqual(contexto.programacao_pagamento.cotista_ids, ['tunna', 'b', 'c']);
  assert.equal(contexto.programacao_pagamento.valor_total_centavos, 47300);
  assert.ok(contexto.rateios.every((rateio) => rateio.status === 'EM_ABERTO' && Number(rateio.valor_pago_real_centavos || 0) === 0));
});

test('envio sem lançamento só conclui após os dois cotistas, inclusive saldo nulo', async () => {
  const db=banco(false);await settleCotista(db,'l',baixa('a'),'usuario');
  assert.equal(db.sqlite.prepare('SELECT status FROM envio_despesas').get().status,'EMAIL_ENVIADO');
  await settleCotista(db,'l',baixa('b'),'usuario');assert.equal(db.sqlite.prepare('SELECT status FROM envio_despesas').get().status,'CONCLUIDO');
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n,0);
  assert.equal(db.sqlite.prepare(`SELECT SUM(valor_centavos) AS total FROM ${parcelasDoRateio('rateio_despesas')} WHERE status='CONFIRMADO'`).get().total,1000000);
});

for(const ordem of [false,true])test(`agrupamento não herda status pago do primeiro cotista (ordem=${ordem})`,()=>{
  const rows=[{id:'a',origem_rateio:'rateio_despesas',lancamento_id:'l',status:'PAGO_DIRETAMENTE',data_pagamento:'2026-11-01',valor_rateado_centavos:500000,valor_pago_real_centavos:500000},{id:'b',origem_rateio:'rateio_despesas',lancamento_id:'l',status:'EM_ABERTO',valor_rateado_centavos:500000,valor_pago_real_centavos:null}];
  if(ordem)rows.reverse();const [grupo]=consolidarRateiosLancamentos(rows);assert.equal(grupo.status,'EM_ABERTO');assert.equal(grupo.data_pagamento,null);assert.equal(grupo.valor_pago_real_centavos,500000);
  rows.forEach(r=>{r.status='PAGO_DIRETAMENTE';r.valor_pago_real_centavos=500000;});assert.equal(consolidarRateiosLancamentos(rows)[0].status,'PAGO');
});

test('duas confirmações concorrentes não baixam a mesma parcela duas vezes', async () => {
  const db=banco();
  const resultados=await Promise.allSettled([settleCotista(db,'l',baixa('a'),'usuario'),settleCotista(db,'l',baixa('a',500000,{idempotency_key:'outra-tentativa'}),'usuario')]);
  assert.equal(resultados.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(resultados.filter(r=>r.status==='rejected').length,1);
  assert.equal(db.sqlite.prepare(`SELECT COUNT(*) n FROM ${parcelasDoRateio('rateio_despesas')}`).get().n,1);
  assert.equal(db.sqlite.prepare("SELECT status FROM lancamentos WHERE id='l'").get().status,'EM_ABERTO');
});

test('complementar um rateio anterior conserva o valor, a data e o pagador originais', async () => {
  const db = banco();
  db.sqlite.exec("UPDATE rateio_despesas SET valor_pago_real_centavos=200000, data_pagamento='2026-10-20', pago_diretamente=1, pago_por='b' WHERE id='ra'");
  await settleCotista(db, 'ra', baixa('a', 300000), 'usuario');
  const parcelas = await pagamentosContextoBaixa(db, await contextoBaixaCotista(db, 'ra'));
  assert.deepEqual(parcelas.map(p => [p.pagador_cotista_id, p.valor_centavos, p.data_pagamento]), [
    ['b', 200000, '2026-10-20'], ['a', 300000, '2026-11-01'],
  ]);
});

test('conferência de comprovante do portal quita só o rateio enviado e aceita repetição', async () => {
  const db = banco();
  db.sqlite.exec(`ALTER TABLE rateio_despesas ADD COLUMN descricao_despesa TEXT;
    ALTER TABLE rateio_despesas ADD COLUMN data_vencimento TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN cliente_id TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN socio_id TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN codigo_cliente TEXT;
    CREATE TABLE cliente(id TEXT, razao_social TEXT);
    CREATE TABLE hold_socios(id TEXT, nome TEXT);
    CREATE TABLE aeronave(id TEXT, matricula_registro TEXT);`);
  const prova = { id: 'prova', status: 'PENDENTE', forma_pagamento: 'COMPROVANTE_PORTAL', valor_centavos: 500000,
    pagador_cotista_id: 'a', comprovante_url: 'portal-cliente/comprovantes/rateio/ra/prova.pdf' };
  db.sqlite.prepare("UPDATE rateio_despesas SET baixas_json=? WHERE id='ra'").run(JSON.stringify([prova]));
  const app = new Hono().use('*', async (c, next) => { c.set('userId', 'usuario'); await next(); }).route('/', portalBaixasRoutes);
  const aprovar = () => app.request('/solicitacoes-baixa-portal/prova/aprovar', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data_pagamento: '2026-11-24' }),
  }, { SHARE_DB: db });
  assert.equal((await aprovar()).status, 200);
  assert.equal((await (await aprovar()).json()).idempotent, true);
  const pendentes = await portalBaixasRoutes.request('/solicitacoes-baixa-portal', {}, { SHARE_DB: db });
  assert.deepEqual((await pendentes.json()).solicitacoes, []);
  assert.equal(db.sqlite.prepare("SELECT status FROM rateio_despesas WHERE id='rb'").get().status, 'EM_ABERTO');
  const pagamentos = await pagamentosContextoBaixa(db, await contextoBaixaCotista(db, 'ra'));
  assert.equal(pagamentos.length, 1);
  assert.equal(pagamentos[0].comprovante_url, prova.comprovante_url);
});

test('fechamento valida o perfil e registra baixa direta por sócio sem movimentar a conta da holding', async () => {
  const db = banco();
  db.sqlite.exec(`
    ALTER TABLE cotista_aeronave ADD COLUMN socio_id TEXT;
    ALTER TABLE cotista_aeronave ADD COLUMN status TEXT;
    UPDATE cotista_aeronave SET socio_id = id;
    ALTER TABLE contas_areceber ADD COLUMN movimentos_id TEXT;
    ALTER TABLE envio_despesas ADD COLUMN movimentos_holding_id TEXT;
    CREATE TABLE hold_socios (id TEXT, nome TEXT);
    CREATE TABLE movimentos_holding (id TEXT PRIMARY KEY, aeronave_id TEXT, descricao TEXT, tipo_caixa TEXT,
      fluxo TEXT, status TEXT, pago_diretamente INTEGER, data_pagamento TEXT, conta_bancaria_id TEXT, registrado_por TEXT, atualizado_em TEXT, valor_centavos INTEGER NOT NULL CHECK(valor_centavos > 0));
    CREATE TABLE rateio_hold (id TEXT PRIMARY KEY, movimento_id TEXT, aeronave_id TEXT, socio_id TEXT,
      valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, status TEXT, data_pagamento TEXT,
      pago_por TEXT, pago_diretamente INTEGER, registrado_por TEXT, atualizado_em TEXT, baixas_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE contas_apagar (movimentos_id TEXT, status TEXT, data_pagamento TEXT, banco_pagamento TEXT, atualizado_em TEXT);
    INSERT INTO hold_socios VALUES ('a', 'Sócio A'), ('b', 'Sócio B');
    INSERT INTO movimentos_holding (id,aeronave_id,descricao,tipo_caixa,fluxo,status,valor_centavos) VALUES ('mh','av','Despesa Hold','HOLD','SAIDA','EM_ABERTO',1000000);
    INSERT INTO rateio_hold (id,movimento_id,aeronave_id,socio_id,valor_rateado_centavos,status)
      VALUES ('ra','mh','av','a',500000,'EM_ABERTO'), ('rb','mh','av','b',500000,'EM_ABERTO');
    INSERT INTO contas_apagar (movimentos_id,status) VALUES ('mh','EM_ABERTO');
  `);
  let userId = 'leitor';
  const app = new Hono().use('*', async (c, next) => { c.set('userId', userId); await next(); }).route('/', financeiroRoutes);
  const caminho = (cotista) => '/fechamento-cotista/baixa/rateio_hold/r' + cotista;
  const confirmar = (cotista) => app.request(caminho(cotista), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(baixa(cotista)),
  }, { SHARE_DB: db });
  assert.equal((await confirmar('a')).status, 403);

  userId = 'usuario';
  db.sqlite.exec("INSERT INTO contas_areceber (id, movimentos_id, status) VALUES ('cr', 'mh', 'EM_ABERTO')");
  assert.equal((await confirmar('a')).status, 409);
  db.sqlite.exec("UPDATE contas_areceber SET status = 'CANCELADO'");
  assert.equal((await confirmar('a')).status, 200);
  assert.equal(db.sqlite.prepare("SELECT status FROM movimentos_holding WHERE id = 'mh'").get().status, 'EM_ABERTO');
  assert.equal(db.sqlite.prepare("SELECT registrado_por FROM rateio_hold WHERE id = 'ra'").get().registrado_por, 'Nome da Analista');
  assert.equal(db.sqlite.prepare("SELECT registrado_por FROM rateio_hold WHERE id = 'rb'").get().registrado_por, null);
  const leitura = await app.request(caminho('a'), {}, { SHARE_DB: db });
  assert.equal(leitura.status, 200);
  const contexto = await leitura.json();
  assert.equal(contexto.pagamentos[0].comprovante_url, 'https://documentos.test/a.pdf');
  assert.equal(contexto.rateios[0].registrado_por, 'Nome da Analista');
  assert.equal(contexto.movimento.id, 'mh');
  assert.equal(contexto.descricao, 'Despesa Hold');
  assert.equal(contexto.naturezaBaixa, 'PAGAMENTO_DIRETO');
  assert.equal(contexto.rotuloNaturezaBaixa, 'Pagamento direto');
  assert.equal((await confirmar('b')).status, 200);
  const mov = db.sqlite.prepare("SELECT status, pago_diretamente, conta_bancaria_id, registrado_por FROM movimentos_holding WHERE id = 'mh'").get();
  assert.deepEqual({ ...mov }, { status: 'PAGO', pago_diretamente: 1, conta_bancaria_id: null, registrado_por: 'Nome da Analista' });
  assert.equal(db.sqlite.prepare("SELECT status FROM contas_apagar WHERE movimentos_id = 'mh'").get().status, 'PAGO');
  assert.equal((await (await confirmar('b')).json()).idempotent, true);
});

test('um cotista quita toda despesa no fechamento mantendo custos e crédito do pagador', async () => {
  const db = banco();
  const pagamento = baixa('a', 1000000, { rateios: [
    {rateio_id:'ra',valor_centavos:500000}, {rateio_id:'rb',valor_centavos:500000},
  ]});
  await settleCotista(db, 'ra', pagamento, 'usuario', [], 'rateio_despesas');
  const rows = db.sqlite.prepare('SELECT * FROM rateio_despesas ORDER BY id').all();
  assert.deepEqual(rows.map(r => r.valor_rateado_centavos), [500000,500000]);
  assert.deepEqual(rows.map(r => r.pago_por), ['a','a']);
  assert.deepEqual(rows.map(r => r.valor_pago_real_centavos), [1000000,0]);
  assert.deepEqual(rows.map(r => r.status), ['PAGO_DIRETAMENTE','PAGO_DIRETAMENTE']);
  const pagos = db.sqlite.prepare(`SELECT pagador_cotista_id, SUM(valor_centavos) AS valor FROM ${parcelasDoRateio('rateio_despesas')} WHERE status='CONFIRMADO' GROUP BY pagador_cotista_id`).all();
  assert.equal(pagos.length,1);
  assert.equal(pagos[0].pagador_cotista_id,'a');
  assert.equal(pagos[0].valor,1000000);
  const balanco = calcularCompensacaoBalanco(rows.map(r => ({...r, participante_id:r.cotista_id, participante_nome:r.cotista_id, fluxo:'SAIDA'})));
  assert.equal(balanco.saldos.find(r => r.cotistaId === 'a').saldoCentavos,500000);
  assert.equal(balanco.saldos.find(r => r.cotistaId === 'b').saldoCentavos,-500000);
  assert.equal((await settleCotista(db, 'ra', pagamento, 'usuario', [], 'rateio_despesas')).idempotent,true);
});

test('baixa parcial permite conciliar valor e percentuais do rateio e persiste os dados informados', async () => {
  const db = bancoBaixaCard();
  db.sqlite.exec('CREATE TABLE contas_apagar (id TEXT, lancamentos_id TEXT, status TEXT, valor_centavos INTEGER, atualizado_em TEXT)');
  db.sqlite.exec('ALTER TABLE contas_areceber ADD COLUMN valor_centavos INTEGER; ALTER TABLE contas_areceber ADD COLUMN atualizado_em TEXT');
  const preparar = db.prepare;
  db.prepare = (sql, values) => {
    if (sql.includes('SELECT id, "rateio_despesas" AS origem FROM rateio_despesas WHERE id = ?')) {
      return { bind() { return this; }, async first() { return null; } };
    }
    if (sql.includes('SELECT lancamento_id AS id, "rateio_despesas_pai" AS origem FROM rateio_despesas')) {
      return { bind() { return this; }, async first() { return { id: 'l', origem: 'rateio_despesas_pai' }; } };
    }
    return preparar(sql, values);
  };
  await settleCotista(db, 'ra', baixa('a', 250000), 'usuario');

  const app = new Hono().use('*', async (c, next) => { c.set('userId', 'usuario'); await next(); }).route('/', financeiroRoutes);
  const response = await app.request('/lancamentos/l', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      valor_centavos: 1000000,
      rateios: [
        { cotista_id: 'a', percentual: 60, valor_centavos: 600000 },
        { cotista_id: 'b', percentual: 40, valor_centavos: 400000 },
      ],
    }),
  }, { SHARE_DB: db });

  assert.equal(response.status, 200, await response.clone().text());
  const rows = db.sqlite.prepare('SELECT cotista_id, percentual_uso, valor_rateado_centavos FROM rateio_despesas ORDER BY cotista_id').all();
  assert.deepEqual(rows.map(r => [r.cotista_id, r.percentual_uso, r.valor_rateado_centavos]), [
    ['a', 60, 600000], ['b', 40, 400000],
  ]);
  assert.equal(db.sqlite.prepare("SELECT valor_centavos FROM lancamentos WHERE id = 'l'").get().valor_centavos, 1000000);
  assert.equal(db.sqlite.prepare(`SELECT SUM(valor_centavos) AS total FROM ${parcelasDoRateio('rateio_despesas')} WHERE status = 'CONFIRMADO'`).get().total, 250000);
});


test('impede baixa de grupo com soma dos rateios superior à despesa vinculada', async () => {
  const db = banco();
  db.sqlite.exec("UPDATE rateio_despesas SET valor_rateado_centavos=1000000 WHERE lancamento_id='l'");
  await assert.rejects(settleCotista(db,'ra',baixa('a'),'usuario'), {code:'rateio_total_divergente'});
  assert.equal(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${parcelasDoRateio('rateio_despesas')}`).get().n,0);
  assert.equal(db.sqlite.prepare("SELECT status FROM lancamentos WHERE id='l'").get().status,'EM_ABERTO');
});

test('baixa da conta a receber de reembolso aplica o rateio editado no cartão (50/50, um cotista paga tudo, outro fica zerado)', async () => {
  const db = bancoReembolso();
  await settleCotista(db, 'l', baixa('a'), 'usuario');
  const r = await reclassificarPagamentoDiretoShare(db, 'l', baixaFornecedor, 'usuario');
  const conta = db.sqlite.prepare('SELECT id FROM contas_areceber').get().id;
  const resultado = await settleReceivable(db, conta, {
    pagamentos: [{
      idempotency_key: 'recebimento-rateio-editado', tipo_pagador: 'COTISTA', pagador_cotista_id: 'b',
      valor_centavos: 500000, data_pagamento: '2026-12-01', conta_bancaria_id: 'share', forma_pagamento: 'PIX',
      comprovante_url: '/reembolso.pdf',
      rateios: [{ rateio_id: 'rb', valor_centavos: 250000 }, { rateio_id: 'novo-a', valor_centavos: 250000 }],
    }],
    tipo_rateio: 'VARIAVEL_POR_USO',
    rateio_linhas: [
      { rateio_id: 'rb', cotista_id: 'b', percentual: 50, valor_pago_real_centavos: 250000, pago_por: 'b' },
      { rateio_id: 'novo-a', cotista_id: 'a', percentual: 50, valor_pago_real_centavos: 250000, pago_por: 'b' },
    ],
  }, 'usuario');
  assert.ok(resultado);
  const rb = db.sqlite.prepare("SELECT * FROM rateio_despesas WHERE id = 'rb'").get();
  assert.equal(rb.percentual_uso, 50);
  assert.equal(rb.valor_rateado_centavos, 250000);
  assert.equal(rb.status, 'REEMBOLSADO');
  const novo = db.sqlite.prepare("SELECT * FROM rateio_despesas WHERE cotista_id = 'a' AND lancamento_id = ?").get(r.lancamentoClienteId);
  assert.ok(novo, 'novo rateio do cotista a');
  assert.equal(novo.percentual_uso, 50);
  assert.equal(novo.valor_rateado_centavos, 250000);
  assert.equal(novo.valor_pago_real_centavos, 250000);
  assert.equal(novo.pago_por, 'b');
  assert.equal(db.sqlite.prepare('SELECT tipo_rateio FROM lancamentos WHERE id = ?').get(r.lancamentoClienteId).tipo_rateio, 'VARIAVEL_POR_USO');
});
