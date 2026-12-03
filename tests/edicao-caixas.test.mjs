import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { editarMovimentoHolding } from '../src/financeiro/editarMovimentoHolding.ts';
import { prepararCorrecaoFluxoShare } from '../src/financeiro/corrigirFluxoShare.ts';

function banco() {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql); let args = [];
      const query = { bind(...valores) { args = valores; return query; }, async first() { return stmt.get(...args) ?? null; }, async all() { return { results: stmt.all(...args) }; }, async run() { return stmt.run(...args); } };
      return query;
    },
    async batch(queries) { sqlite.exec('BEGIN'); try { const result = []; for (const q of queries) result.push(await q.run()); sqlite.exec('COMMIT'); return result; } catch (e) { sqlite.exec('ROLLBACK'); throw e; } },
  };
  sqlite.exec(`CREATE TABLE movimentos_holding (id TEXT PRIMARY KEY, holding_id TEXT, descricao TEXT, fluxo TEXT, valor_centavos INTEGER, data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, conta_bancaria_id TEXT, status TEXT, atualizado_em TEXT, pago_diretamente INTEGER DEFAULT 0);
    CREATE TABLE contas_bancarias (id TEXT PRIMARY KEY, holding_id TEXT, tipo_caixa TEXT);
    CREATE TABLE rateio_hold (id TEXT PRIMARY KEY, movimento_id TEXT, valor_rateado_centavos INTEGER, valor_total_centavos INTEGER, valor_pago_real_centavos INTEGER, descricao_despesa TEXT, data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, observacoes TEXT, status TEXT, atualizado_em TEXT, pago_diretamente INTEGER DEFAULT 0);
    CREATE TABLE lancamentos (id TEXT PRIMARY KEY, descricao TEXT, fluxo TEXT, tipo_caixa TEXT, valor_centavos INTEGER, data_emissao TEXT, data_vencimento TEXT, data_pagamento TEXT, conta_bancaria_id TEXT, comprovante_url TEXT, categoria_nome TEXT, categoria_share_id TEXT, status TEXT);
    CREATE TABLE contas_apagar (id TEXT PRIMARY KEY, lancamentos_id TEXT, movimentos_id TEXT, cotista_id TEXT, colaborador_id TEXT, descricao TEXT, valor_centavos INTEGER, data_vencimento TEXT, data_pagamento TEXT, banco_pagamento TEXT, comprovante_pagamento_url TEXT, categoria_id TEXT, categoria_nome TEXT, origem_tipo TEXT, status TEXT, atualizado_em TEXT);
    CREATE TABLE contas_areceber (id TEXT PRIMARY KEY, lancamentos_id TEXT, movimentos_id TEXT, cotista_id TEXT, descricao TEXT, valor_centavos INTEGER, data_vencimento TEXT, data_recebimento TEXT, data_pagamento TEXT, banco_recebimento TEXT, comprovante_recebimento_url TEXT, categoria_id TEXT, categoria_nome TEXT, origem_tipo TEXT, status TEXT, atualizado_em TEXT);
    INSERT INTO contas_bancarias VALUES ('h-bank', 'h', 'HOLDING'), ('other-bank', 'other', 'HOLDING'), ('s-bank', NULL, 'SHARE');
    INSERT INTO movimentos_holding (id, holding_id, descricao, fluxo, valor_centavos, data_emissao, data_vencimento, data_pagamento, conta_bancaria_id, status, atualizado_em)
      VALUES ('m', 'h', 'Despesa', 'SAIDA', 10000, '2026-12-01', '2026-12-05', '2026-12-02', 'h-bank', 'PAGO', NULL);
    INSERT INTO rateio_hold (id, movimento_id, valor_rateado_centavos, valor_total_centavos, valor_pago_real_centavos, status) VALUES ('r1', 'm', 5000, 10000, 5000, 'PAGO'), ('r2', 'm', 5000, 10000, 5000, 'PAGO');
    INSERT INTO contas_apagar (id, movimentos_id, descricao, valor_centavos, status, banco_pagamento) VALUES ('holding-pay', 'm', 'Despesa', 10000, 'PAGO', 'h-bank');`);
  return { db, sqlite };
}

test('edição de holding paga mantém rateios em centavos e atualiza dados da baixa sem outra liquidação', async () => {
  const { db, sqlite } = banco();
  await editarMovimentoHolding(db, 'm', { descricao: 'Corrigida', valor_centavos: 10001, data_pagamento: '2026-12-03', conta_bancaria_id: 'h-bank' });
  const rateios = sqlite.prepare('SELECT * FROM rateio_hold ORDER BY id').all();
  assert.equal(rateios.reduce((n, r) => n + r.valor_rateado_centavos, 0), 10001);
  assert.equal(rateios.reduce((n, r) => n + r.valor_pago_real_centavos, 0), 10001);
  assert.ok(rateios.every(r => r.descricao_despesa === 'Corrigida' && r.data_pagamento === '2026-12-03'));
  assert.equal(sqlite.prepare("SELECT valor_centavos FROM contas_apagar WHERE id = 'holding-pay'").get().valor_centavos, 10001);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM movimentos_holding').get().n, 1);
});

test('holding recusa conta de outra holding e preserva os registros', async () => {
  const { db, sqlite } = banco();
  await assert.rejects(editarMovimentoHolding(db, 'm', { descricao: 'Não salvar', conta_bancaria_id: 'other-bank' }), /própria holding/);
  assert.equal(sqlite.prepare("SELECT descricao FROM movimentos_holding WHERE id = 'm'").get().descricao, 'Despesa');
});

test('holding permite corrigir metadados de pagamento Share preservando a conta original', async () => {
  const { db, sqlite } = banco();
  sqlite.exec("UPDATE movimentos_holding SET conta_bancaria_id = 's-bank' WHERE id = 'm'");
  await editarMovimentoHolding(db, 'm', { descricao: 'Pago pela Share', conta_bancaria_id: 's-bank' });
  assert.equal(sqlite.prepare("SELECT conta_bancaria_id FROM movimentos_holding WHERE id = 'm'").get().conta_bancaria_id, 's-bank');
});

test('holding permite editar a descrição de um pagamento antigo sem data nem conta', async () => {
  const { db, sqlite } = banco();
  sqlite.exec("UPDATE movimentos_holding SET conta_bancaria_id = NULL, data_pagamento = NULL WHERE id = 'm'");
  await editarMovimentoHolding(db, 'm', { descricao: 'Descrição corrigida' });
  const movimento = sqlite.prepare("SELECT descricao, conta_bancaria_id, data_pagamento, status FROM movimentos_holding WHERE id = 'm'").get();
  assert.equal(movimento.descricao, 'Descrição corrigida');
  assert.equal(movimento.conta_bancaria_id, null);
  assert.equal(movimento.data_pagamento, null);
  assert.equal(movimento.status, 'PAGO');
});

test('movimento pago permite mudar para pagamento direto sem conta da holding e sincroniza os rateios', async () => {
  const { db, sqlite } = banco();
  await editarMovimentoHolding(db, 'm', { pago_diretamente: true, data_pagamento: '2026-12-02' });
  const movimento = sqlite.prepare("SELECT pago_diretamente, conta_bancaria_id, status FROM movimentos_holding WHERE id = 'm'").get();
  assert.equal(movimento.pago_diretamente, 1);
  assert.equal(movimento.conta_bancaria_id, null);
  assert.equal(movimento.status, 'PAGO');
  assert.deepEqual(sqlite.prepare('SELECT pago_diretamente FROM rateio_hold ORDER BY id').all().map(row => row.pago_diretamente), [1, 1]);
  assert.equal(sqlite.prepare("SELECT banco_pagamento FROM contas_apagar WHERE id = 'holding-pay'").get().banco_pagamento, null);
});

test('rateio parcialmente pago impede recálculo silencioso do total', async () => {
  const { db, sqlite } = banco();
  sqlite.exec("UPDATE rateio_hold SET valor_pago_real_centavos = 1000 WHERE id = 'r1'");
  await assert.rejects(editarMovimentoHolding(db, 'm', { valor_centavos: 20000 }), /pagamentos parciais/);
  assert.equal(sqlite.prepare("SELECT valor_centavos FROM movimentos_holding WHERE id = 'm'").get().valor_centavos, 10000);
});

test('saída da holding vinculada a receita Share não pode ser invertida isoladamente', async () => {
  const { db, sqlite } = banco();
  sqlite.exec("INSERT INTO contas_areceber (id, movimentos_id) VALUES ('nf', 'm')");
  await assert.rejects(editarMovimentoHolding(db, 'm', { fluxo: 'ENTRADA' }), /receita da Share/);
  assert.equal(sqlite.prepare("SELECT fluxo FROM movimentos_holding WHERE id = 'm'").get().fluxo, 'SAIDA');
});

function receitaErrada(sqlite) {
  sqlite.exec(`INSERT INTO lancamentos VALUES ('s', 'Receita', 'SAIDA', 'SHARE', 12000, '2026-12-01', '2026-12-05', '2026-12-02', 's-bank', 'proof.pdf', 'Receita', 'old-cat', 'PAGO');
    INSERT INTO contas_apagar (id, lancamentos_id, valor_centavos, status) VALUES ('wrong-pay', 's', 12000, 'PAGO');`);
}

test('correção de saída paga para receita prepara uma única conta recebida, com banco, data e comprovante', async () => {
  const { db, sqlite } = banco(); receitaErrada(sqlite);
  const body = { fluxo: 'ENTRADA', categoria_id: 'new-cat' };
  const statements = await prepararCorrecaoFluxoShare(db, 's', body);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM contas_areceber').get().n, 0, 'preparação não grava');
  assert.equal(body.status, 'RECEBIDO');
  await db.batch(statements);
  const receita = sqlite.prepare("SELECT * FROM contas_areceber WHERE lancamentos_id = 's'").get();
  assert.equal(receita.status, 'RECEBIDO'); assert.equal(receita.valor_centavos, 12000);
  assert.equal(receita.banco_recebimento, 's-bank'); assert.equal(receita.data_recebimento, '2026-12-02');
  assert.equal(receita.comprovante_recebimento_url, 'proof.pdf'); assert.equal(receita.categoria_id, 'new-cat');
  assert.equal(sqlite.prepare("SELECT status FROM contas_apagar WHERE id = 'wrong-pay'").get().status, 'CANCELADO');
});

test('troca inversa cria conta a pagar e mantém idempotência após atualizar o lançamento', async () => {
  const { db, sqlite } = banco(); receitaErrada(sqlite);
  sqlite.exec("UPDATE lancamentos SET fluxo = 'ENTRADA', status = 'RECEBIDO' WHERE id = 's'; DELETE FROM contas_apagar WHERE id = 'wrong-pay'; INSERT INTO contas_areceber (id, lancamentos_id, valor_centavos, status) VALUES ('old-revenue', 's', 12000, 'RECEBIDO')");
  const body = { fluxo: 'SAIDA' }; await db.batch(await prepararCorrecaoFluxoShare(db, 's', body));
  assert.equal(body.status, 'PAGO');
  assert.equal(sqlite.prepare("SELECT status FROM contas_apagar WHERE lancamentos_id = 's'").get().status, 'PAGO');
  sqlite.exec("UPDATE lancamentos SET fluxo = 'SAIDA', status = 'PAGO' WHERE id = 's'");
  assert.deepEqual(await prepararCorrecaoFluxoShare(db, 's', { fluxo: 'SAIDA' }), []);
});

test('edição de direção mantém documentos e obrigações de cotistas protegidos', async () => {
  const { db, sqlite } = banco(); receitaErrada(sqlite);
  sqlite.exec("UPDATE contas_apagar SET cotista_id = 'cotista' WHERE id = 'wrong-pay'");
  await assert.rejects(prepararCorrecaoFluxoShare(db, 's', { fluxo: 'ENTRADA' }), /cotistas/);
  assert.equal(sqlite.prepare("SELECT status FROM contas_apagar WHERE id = 'wrong-pay'").get().status, 'PAGO');
});

test('edição aberta atualiza tipo, percentuais e valores por sócio preservando soma exata', async () => {
  const { db, sqlite } = banco();
  sqlite.exec(`ALTER TABLE rateio_hold ADD COLUMN socio_id TEXT;
    ALTER TABLE rateio_hold ADD COLUMN tipo_rateio TEXT;
    ALTER TABLE rateio_hold ADD COLUMN percentual_sociedade REAL;
    ALTER TABLE rateio_hold ADD COLUMN percentual_uso REAL;
    UPDATE movimentos_holding SET status = 'EM_ABERTO', data_pagamento = NULL WHERE id = 'm';
    UPDATE rateio_hold SET status = 'EM_ABERTO', valor_pago_real_centavos = 0, socio_id = CASE id WHEN 'r1' THEN 's1' ELSE 's2' END,
      percentual_sociedade = 50, percentual_uso = 50 WHERE movimento_id = 'm';`);
  await editarMovimentoHolding(db, 'm', {
    valor_centavos: 10000,
    tipo_rateio: 'VARIAVEL_POR_VOO',
    rateios: [
      { socio_id: 's1', percentual_uso: 60, valor_rateado_centavos: 6000 },
      { socio_id: 's2', percentual_uso: 40, valor_rateado_centavos: 4000 },
    ],
  });
  const linhas = sqlite.prepare('SELECT tipo_rateio, percentual_uso, valor_rateado_centavos FROM rateio_hold ORDER BY id').all();
  assert.deepEqual(linhas.map((r) => [r.tipo_rateio, r.percentual_uso, r.valor_rateado_centavos]), [
    ['VARIAVEL_POR_VOO', 60, 6000], ['VARIAVEL_POR_VOO', 40, 4000],
  ]);
});

test('edição de rateio rejeita distribuição que não fecha com total e percentuais', async () => {
  const { db, sqlite } = banco();
  sqlite.exec(`ALTER TABLE rateio_hold ADD COLUMN socio_id TEXT;
    ALTER TABLE rateio_hold ADD COLUMN percentual_sociedade REAL;
    ALTER TABLE rateio_hold ADD COLUMN percentual_uso REAL;
    UPDATE movimentos_holding SET status = 'EM_ABERTO', data_pagamento = NULL WHERE id = 'm';
    UPDATE rateio_hold SET status = 'EM_ABERTO', valor_pago_real_centavos = 0, socio_id = CASE id WHEN 'r1' THEN 's1' ELSE 's2' END,
      percentual_sociedade = 50, percentual_uso = 50 WHERE movimento_id = 'm';`);
  await assert.rejects(editarMovimentoHolding(db, 'm', {
    rateios: [
      { socio_id: 's1', percentual_uso: 50, valor_rateado_centavos: 4000 },
      { socio_id: 's2', percentual_uso: 50, valor_rateado_centavos: 4000 },
    ],
  }), /somar o total exato/);
  assert.equal(sqlite.prepare("SELECT valor_rateado_centavos FROM rateio_hold WHERE id = 'r1'").get().valor_rateado_centavos, 5000);
});
