import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { contasRoutes } from '../src/financeiro/contasRoutes.ts';

function fixture(holdingNoLancamento) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE lancamentos (id TEXT PRIMARY KEY, data_emissao TEXT, periodicidade TEXT,
      numero_nf TEXT, numero_recibo TEXT, numero_doc TEXT, numero_demonstrativo TEXT,
      url_demonstrativo TEXT, url_nf TEXT, url_recibo TEXT, url_boleto TEXT, url_doc TEXT,
      origem_tipo TEXT, origem_id TEXT, fluxo TEXT, tipo_caixa TEXT, status TEXT,
      aeronave_id TEXT, cotista_aeronave_id TEXT, idempotency_key TEXT, fornecedor_nome TEXT,
      fornecedores_favoritos_id TEXT, email_enviado_em TEXT, conta_bancaria_id TEXT
      ${holdingNoLancamento ? ', holding_id TEXT, documento TEXT, tipo_documento TEXT' : ''});
    CREATE TABLE contas_areceber (id TEXT PRIMARY KEY, lancamentos_id TEXT, data_vencimento TEXT,
      criado_em TEXT, valor_centavos INTEGER, status TEXT, origem_tipo TEXT, origem_id TEXT,
      cotista_id TEXT, aeronave_id TEXT, movimentos_id TEXT, recibos_saida_id TEXT, nf_saida_id TEXT,
      idempotency_key TEXT);
    CREATE TABLE relatorio_despesa_viagem (id TEXT, pdf_url TEXT, pdf_path TEXT);
    CREATE TABLE cotista_aeronave (id TEXT, cliente_id TEXT, socio_id TEXT, codigo_cliente TEXT);
    CREATE TABLE cliente (id TEXT, razao_social TEXT);
    CREATE TABLE hold_socios (id TEXT, nome TEXT, holding_id TEXT);
    CREATE TABLE aeronave (id TEXT, matricula_registro TEXT);
    CREATE TABLE movimentos_holding (id TEXT, holding_id TEXT);
    CREATE TABLE holdings (id TEXT, nome TEXT);
    CREATE TABLE fornecedores_favoritos (id TEXT, nome_completo TEXT);
    CREATE TABLE reembolsos (id TEXT, conta_receber_id TEXT, lancamento_cliente_id TEXT);
    CREATE TABLE rateio_despesas (id TEXT, cotista_id TEXT, status TEXT, lancamento_id TEXT,
      valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, pago_por TEXT, pago_diretamente INTEGER);
    CREATE TABLE financeiro_vinculos (origem_tipo TEXT, origem_id TEXT, destino_tipo TEXT, destino_id TEXT);
    INSERT INTO holdings VALUES ('holding-1', 'Holding Exemplo');
    INSERT INTO hold_socios VALUES ('socio-1', 'Sócio Exemplo', 'holding-1');
    INSERT INTO cotista_aeronave VALUES ('cotista-1', NULL, 'socio-1', '001');
    INSERT INTO lancamentos (id, data_emissao, periodicidade, numero_nf, url_nf, url_boleto,
      fluxo, tipo_caixa, status, fornecedor_nome, fornecedores_favoritos_id, email_enviado_em, conta_bancaria_id)
      VALUES ('lancamento-1', '2026-12-01', 'MENSAL', 'NF-123', 'https://exemplo.test/nf.pdf',
      'https://exemplo.test/boleto.pdf', 'ENTRADA', 'SHARE', 'RECEBIDO', 'Fornecedor Exemplo',
      'fornecedor-1', '2026-12-02 10:00:00', 'banco-1');
    INSERT INTO contas_areceber (id, lancamentos_id, data_vencimento, valor_centavos, status, cotista_id)
      VALUES ('conta-1', 'lancamento-1', '2026-12-10', 12345, 'EM_ABERTO', 'cotista-1');
  `);
  const wrap = (query, params = []) => ({
    bind: (...values) => wrap(query, values),
    first: async () => sql.prepare(query).get(...params) ?? null,
    all: async () => ({ results: sql.prepare(query).all(...params) }),
  });
  return { sql, db: { prepare: wrap } };
}

for (const holdingNoLancamento of [false, true]) {
  test(`contas a receber consulta lançamento sem duplicar detalhes no espelho (holding no lançamento: ${holdingNoLancamento})`, async () => {
    const { sql, db } = fixture(holdingNoLancamento);
    try {
      if (holdingNoLancamento) sql.exec(`UPDATE lancamentos SET holding_id = 'holding-1', documento = 'DOC-123', tipo_documento = 'COMANDA'`);
      const response = await contasRoutes.request('/contas-areceber', {}, { SHARE_DB: db });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      const [conta] = body;
      assert.equal(conta.id, 'conta-1');
      assert.equal(conta.lancamentoId, 'lancamento-1');
      assert.equal(conta.dataEmissao, '2026-12-01');
      assert.equal(conta.periodicidade, 'MENSAL');
      assert.equal(conta.boletoUrl, 'https://exemplo.test/boleto.pdf');
      assert.equal(conta.nfUrl, 'https://exemplo.test/nf.pdf');
      assert.equal(conta.documento, holdingNoLancamento ? 'DOC-123' : 'NF-123');
      assert.equal(conta.tipoDocumento, holdingNoLancamento ? 'COMANDA' : null);
      assert.equal(conta.numeroNf, 'NF-123');
      assert.equal(conta.email_enviado_em, '2026-12-02 10:00:00');
      assert.equal(conta.contaBancariaId, 'banco-1');
      assert.equal(conta.fornecedorId, 'fornecedor-1');
      assert.equal(conta.holdingId, 'holding-1');
      assert.equal(conta.holdingNome, 'Holding Exemplo');
      assert.equal(conta.valor, 123.45);
      assert.equal(conta.status, 'EM_ABERTO');
      assert.equal(conta.dataVencimento, '2026-12-10');
    } finally { sql.close(); }
  });
}

test('recebível de relatório ligado à entrada Share ignora rateio de custo pago diretamente pelo cliente', async () => {
  const { sql, db } = fixture(false);
  sql.exec(`
    INSERT INTO lancamentos (id, data_emissao, fluxo, tipo_caixa, status, origem_tipo, origem_id, cotista_aeronave_id, idempotency_key)
      VALUES ('custo-cliente', '2026-10-13', 'SAIDA', 'CLIENTE', 'EM_ABERTO', 'RELATORIO_DESPESA_VIAGEM', 'relatorio-1', 'cotista-1', 'RELATORIO_DESPESA_VIAGEM:relatorio-1:CUSTO_INTEGRAL');
    INSERT INTO lancamentos (id, data_emissao, fluxo, tipo_caixa, status, origem_tipo, origem_id, cotista_aeronave_id, idempotency_key)
      VALUES ('cliente-saida', '2026-10-13', 'SAIDA', 'CLIENTE', 'EM_ABERTO', 'RELATORIO_DESPESA_VIAGEM', 'relatorio-1', 'cotista-1', 'RELATORIO_DESPESA_VIAGEM:relatorio-1:REEMBOLSO_CLIENTE:LANCAMENTO_CLIENTE');
    INSERT INTO lancamentos (id, data_emissao, fluxo, tipo_caixa, status, origem_tipo, origem_id, cotista_aeronave_id, idempotency_key)
      VALUES ('share-entrada', '2026-10-13', 'ENTRADA', 'SHARE', 'EM_ABERTO', 'RELATORIO_DESPESA_VIAGEM', 'relatorio-1', 'cotista-1', 'RELATORIO_DESPESA_VIAGEM:relatorio-1:REEMBOLSO_CLIENTE:LANCAMENTO_SHARE');
    INSERT INTO rateio_despesas (id, cotista_id, status, lancamento_id, valor_rateado_centavos, valor_pago_real_centavos, pago_por, pago_diretamente)
      VALUES ('rateio-custo', 'cotista-1', 'EM_ABERTO', 'custo-cliente', 234668, 26600, 'cotista-1', 0);
    INSERT INTO relatorio_despesa_viagem (id) VALUES ('relatorio-1');
    INSERT INTO contas_areceber (id, lancamentos_id, data_vencimento, valor_centavos, status, origem_tipo, origem_id, cotista_id, idempotency_key)
      VALUES ('recebivel-relatorio', 'cliente-saida', '2026-10-19', 208068, 'EM_ABERTO', 'RELATORIO_DESPESA_VIAGEM', 'relatorio-1', 'cotista-1', 'RELATORIO_DESPESA_VIAGEM:relatorio-1:CONTA_RECEBER');
  `);
  try {
    const response = await contasRoutes.request('/contas-areceber', {}, { SHARE_DB: db });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const conta = body.find(item => item.id === 'recebivel-relatorio');
    assert.ok(conta, 'recebível deveria aparecer na lista de entradas');
    assert.equal(conta.lancamentoId, 'share-entrada');
    assert.equal(conta.tipoCaixa, 'SHARE');
    assert.equal(conta.fonteLancamento, true);
    assert.equal(conta.conciliacaoErro, null);
    assert.equal(conta.valor, 2080.68);
    assert.deepEqual(conta.rateios, []);
    assert.equal(sql.prepare("SELECT valor_pago_real_centavos FROM rateio_despesas WHERE id = 'rateio-custo'").get().valor_pago_real_centavos, 26600,
      'o valor pago diretamente permanece no custo, não no recebimento da Share');
  } finally { sql.close(); }
});

test('recibo de receita Share sem rateio é baixa direta mesmo com cotista vinculado', async () => {
  const { sql, db } = fixture(false);
  sql.exec(`
    UPDATE lancamentos SET origem_tipo = 'RECIBO_SAIDA', origem_id = 'recibo-1' WHERE id = 'lancamento-1';
    UPDATE contas_areceber SET origem_tipo = 'RECIBO_SAIDA', origem_id = 'recibo-1', recibos_saida_id = 'recibo-1'
      WHERE id = 'conta-1';
  `);
  try {
    const response = await contasRoutes.request('/contas-areceber', {}, { SHARE_DB: db });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const conta = body.find(item => item.id === 'conta-1');
    assert.equal(conta.tipoCaixa, 'SHARE');
    assert.equal(conta.cotistaId, 'cotista-1');
    assert.equal(conta.fonteLancamento, true);
    assert.equal(conta.conciliacaoErro, null);
    assert.deepEqual(conta.rateios, []);
  } finally { sql.close(); }
});

test('listagem de 150 recebíveis respeita limite de 100 parâmetros do D1', async () => {
  const { sql, db } = fixture(false);
  for (let i = 2; i <= 150; i++) {
    sql.exec(`INSERT INTO lancamentos (id, fluxo, tipo_caixa) VALUES ('l-${i}', 'ENTRADA', 'SHARE');
      INSERT INTO contas_areceber (id, lancamentos_id, valor_centavos, status) VALUES ('c-${i}', 'l-${i}', 100, 'EM_ABERTO');`);
  }
  const prepare = db.prepare;
  db.prepare = query => {
    const statement = prepare(query);
    return { ...statement, bind(...values) {
      assert.ok(values.length <= 100, `D1: ${values.length} parâmetros excedem o limite`);
      return statement.bind(...values);
    }};
  };
  try {
    const response = await contasRoutes.request('/contas-areceber', {}, { SHARE_DB: db });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.length, 150);
  } finally { sql.close(); }
});

test('campos documentais opcionais ausentes no lançamento não quebram o espelho', async () => {
  const { sql, db } = fixture(false);
  sql.exec('ALTER TABLE lancamentos DROP COLUMN numero_demonstrativo; ALTER TABLE lancamentos DROP COLUMN url_demonstrativo;');
  try {
    const response = await contasRoutes.request('/contas-areceber', {}, { SHARE_DB: db });
    assert.equal(response.status, 200, JSON.stringify(await response.json()));
  } finally { sql.close(); }
});
