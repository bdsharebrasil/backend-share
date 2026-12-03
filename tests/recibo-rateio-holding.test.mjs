import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { programarReciboHolding } from "../src/financeiro/FinanceiroKernel.ts";

function fixture(tipo) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE recibos (id TEXT PRIMARY KEY, status TEXT, rateado INTEGER DEFAULT 0, numero_recibo TEXT, url_recibo TEXT, lancamento_id TEXT);
    CREATE TABLE hold_socios (id TEXT PRIMARY KEY, holding_id TEXT);
    CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, socio_id TEXT, aeronave_id TEXT, percentual_sociedade REAL, cliente_id TEXT);
    CREATE TABLE categoria_movimentacao_share (id TEXT, categoria_cliente_id TEXT, nome TEXT, grupo_categoria TEXT);
    CREATE TABLE categoria_movimentacao_cliente (id TEXT, nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT);
    CREATE TABLE movimentos_holding (id TEXT PRIMARY KEY, holding_id TEXT NOT NULL, socio_id TEXT, aeronave_id TEXT, tipo_caixa TEXT,
      fluxo TEXT, valor_centavos INTEGER, status TEXT, numero_recibo TEXT, subcategoria_2 TEXT);
    CREATE TABLE rateio_hold (id TEXT PRIMARY KEY, movimento_id TEXT REFERENCES movimentos_holding(id), aeronave_id TEXT, socio_id TEXT, percentual_uso REAL,
      percentual_sociedade REAL, valor_rateado_centavos INTEGER, origem_tipo TEXT, origem_id TEXT, email_enviado_em TEXT, status TEXT, subcategoria_2 TEXT);
    CREATE TABLE financeiro_vinculos (id TEXT PRIMARY KEY, origem_tipo TEXT, origem_id TEXT, destino_tipo TEXT, destino_id TEXT, tipo_vinculo TEXT);
    CREATE TABLE contas_areceber (id TEXT PRIMARY KEY, origem_tipo TEXT, origem_id TEXT, movimentos_id TEXT REFERENCES movimentos_holding(id), lancamentos_id TEXT, valor_centavos INTEGER, status TEXT, data_vencimento TEXT, descricao TEXT, aeronave_id TEXT, categoria_nome TEXT, criado_por TEXT, idempotency_key TEXT);
    CREATE TABLE auditoria_financeira (id TEXT, entidade TEXT, entidade_id TEXT, operacao TEXT, valor_anterior_centavos INTEGER,
      valor_novo_centavos INTEGER, usuario_id TEXT, motivo TEXT, idempotency_key TEXT);
    CREATE TABLE lancamentos (id TEXT PRIMARY KEY, aeronave_id TEXT, abastecimentos_id TEXT, cotista_aeronave_id TEXT, cliente_id TEXT,
      descricao TEXT, categoria_share_id TEXT, categoria_cliente_id TEXT, categoria_nome TEXT, grupo_categoria TEXT, fluxo TEXT, tipo_caixa TEXT,
      valor_centavos INTEGER, status TEXT, escopo_financeiro TEXT, data_emissao TEXT, data_vencimento TEXT, numero_voo TEXT, numero_doc TEXT,
      subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT, fornecedores_favoritos_id TEXT, fornecedor_nome TEXT,
      pago_diretamente INTEGER, reembolsavel INTEGER, reembolso_quitado INTEGER, numero_recibo TEXT, url_recibo TEXT, origem_tipo TEXT,
      origem_id TEXT, idempotency_key TEXT, criado_por TEXT, observacoes TEXT);
    INSERT INTO recibos (id, status) VALUES ('recibo-1', 'EMITIDO');
    INSERT INTO hold_socios VALUES ('socio-1', 'holding-1'), ('socio-2', 'holding-1'), ('socio-3', 'holding-1'), ('socio-4', 'holding-2');
    INSERT INTO cotista_aeronave (id, socio_id, aeronave_id, percentual_sociedade) VALUES ('a1', 'socio-1', 'aeronave-1', 70), ('a2', 'socio-2', 'aeronave-1', 20), ('a3', 'socio-2', 'aeronave-1', 20),
      ('a4', 'socio-3', 'aeronave-1', 10), ('a5', 'socio-4', 'aeronave-1', 100), ('a6', 'socio-4', 'outra-aeronave', 100);
    INSERT INTO categoria_movimentacao_share VALUES ('share-1', 'cliente-1', 'Taxas Share', 'DESPESAS REEMBOLSÁVEIS');
    INSERT INTO categoria_movimentacao_cliente (id, nome, subcategoria_2) VALUES ('cliente-1', 'TAXAS', 'TARIFA');
  `);
  const db = {
    prepare(sql) {
      let values = [];
      const params = () => sql.includes("?1") ? Object.fromEntries(values.map((value, i) => [i + 1, value])) : null;
      return {
        bind(...args) { values = args; return this; },
        async first() { const named = params(); return sqlite.prepare(sql).get(...(named ? [named] : values)) ?? null; },
        async all() { const named = params(); return { results: sqlite.prepare(sql).all(...(named ? [named] : values)) }; },
        executar() { return sqlite.prepare(sql).run(...values); },
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const result = statements.map((statement) => statement.executar());
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const recibo = {
    id: "recibo-1", holding_id: "holding-1", aeronave_id: "aeronave-1",
    status: "EMITIDO", tipo_recibo: tipo, valor: 100,
    data_emissao: "2026-12-03", descricao: "Taxa aeroportuária",
    categoria_movimentacao_id: "share-1", categoria_despesa_subcategoria: "TARIFA",
  };
  return { sqlite, db, recibo };
}

for (const tipo of ["recibo_pagamento", "recibo_colaborador", "recibo_reembolso"]) {
  test(`${tipo} divide a despesa por sócio da aeronave e mantém o total em reenvios`, async () => {
    const { sqlite, db, recibo } = fixture(tipo);
    await programarReciboHolding(db, recibo, "usuario-1", true);
    const rateios = sqlite.prepare("SELECT * FROM rateio_hold ORDER BY socio_id").all();
    assert.deepEqual(rateios.map((row) => row.socio_id), ["socio-1", "socio-2", "socio-3"]);
    assert.deepEqual(rateios.map((row) => row.valor_rateado_centavos), [34, 33, 33]);
    assert.deepEqual(rateios.map((row) => row.percentual_sociedade), [70, 20, 10]);
    assert.ok(rateios.every((row) => row.subcategoria_2 === "TARIFA" && row.movimento_id === recibo.id && row.status === "EM_ABERTO"));
    assert.equal(sqlite.prepare("SELECT status FROM recibos").get().status, "EMAIL_ENVIADO");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM contas_areceber").get().total, tipo === "recibo_reembolso" ? 1 : 0);
    if (tipo === "recibo_reembolso") {
      const lancamento = sqlite.prepare("SELECT * FROM lancamentos").get();
      assert.equal(lancamento.tipo_caixa, "SHARE");
      assert.equal(lancamento.fluxo, "SAIDA");
      assert.equal(lancamento.valor_centavos, 100);
      assert.equal(sqlite.prepare("SELECT lancamentos_id FROM contas_areceber").get().lancamentos_id, lancamento.id);
    }
    assert.equal((await programarReciboHolding(db, { ...recibo, status: "EMAIL_ENVIADO" }, "usuario-1")).idempotent, true);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM movimentos_holding").get().total, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM rateio_hold").get().total, 3);
    sqlite.close();
  });
}

test("não programa rateio quando o recibo foi cancelado durante o envio", async () => {
  const { sqlite, db, recibo } = fixture("recibo_pagamento");
  sqlite.exec("UPDATE recibos SET status = 'CANCELADO'");
  await assert.rejects(programarReciboHolding(db, recibo, "usuario-1", true));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM movimentos_holding").get().total, 0);
  sqlite.close();
});
