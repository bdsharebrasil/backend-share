import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const migration = await readFile(new URL("../migrations/20261222_status_despesa_paga_por_cotista.sql", import.meta.url), "utf8");

test("migração quita todo o rateio pago por um cotista e preserva grupos parciais", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE lancamentos (
        id TEXT PRIMARY KEY, status TEXT, data_pagamento TEXT, atualizado_em TEXT
      );
      CREATE TABLE rateio_despesas (
        id TEXT PRIMARY KEY, lancamento_id TEXT, valor_rateado_centavos INTEGER,
        valor_pago_real_centavos INTEGER, pago_diretamente INTEGER, data_pagamento TEXT, status TEXT
      );
      INSERT INTO lancamentos (id, status) VALUES ('pago-integral', 'EM_ATRASO'), ('parcial', 'EM_ATRASO');
      INSERT INTO rateio_despesas VALUES
        ('a', 'pago-integral', 3374, 0, 0, NULL, 'EM_ABERTO'),
        ('b', 'pago-integral', 2211, 6098, 1, '2026-12-03', 'EM_ABERTO'),
        ('c', 'pago-integral', 513, 0, 0, NULL, 'EM_ATRASO'),
        ('d', 'parcial', 700, 200, 1, '2026-12-03', 'PAGO_DIRETAMENTE'),
        ('e', 'parcial', 300, 0, 0, NULL, 'EM_ABERTO');
    `);

    db.exec(migration);

    const pagos = db.prepare("SELECT id, status FROM rateio_despesas WHERE lancamento_id = 'pago-integral' ORDER BY id").all();
    assert.deepEqual(pagos.map((row) => ({ ...row })), [
      { id: "a", status: "PAGO" },
      { id: "b", status: "PAGO_DIRETAMENTE" },
      { id: "c", status: "PAGO" },
    ]);
    assert.deepEqual({ ...db.prepare("SELECT status, data_pagamento FROM lancamentos WHERE id = 'pago-integral'").get() }, {
      status: "PAGO", data_pagamento: "2026-12-03",
    });
    assert.deepEqual({ ...db.prepare("SELECT status FROM lancamentos WHERE id = 'parcial'").get() }, { status: "EM_ATRASO" });
    assert.deepEqual(db.prepare("SELECT status FROM rateio_despesas WHERE lancamento_id = 'parcial' ORDER BY id").all().map((row) => ({ ...row })), [
      { status: "PAGO_DIRETAMENTE" },
      { status: "EM_ABERTO" },
    ]);
  } finally {
    db.close();
  }
});
