import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { notifyChecklistAbastecimento } from "../src/preparacao/notificacoes.ts";

const worker = await readFile(new URL("../src/worker.ts", import.meta.url), "utf8");
const inicio = worker.indexOf("app.post('/api/interno/agendamento/:id/checklist'");
const fim = worker.indexOf("// ─── Share Brasil: ponto", inicio);
const checklist = worker.slice(inicio, fim);
test("abastecimento criado pelo checklist notifica uma vez cada destinatário ativo do financeiro e da administração", async (t) => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, tipo_user TEXT, departamento TEXT, status TEXT);
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);
    CREATE TABLE notificacoes (
      id TEXT PRIMARY KEY, id_from TEXT, departamento_destinatario TEXT, status TEXT, mensagem TEXT
    );
    INSERT INTO user_profiles VALUES
      ('autor', 'admin', NULL, 'ativo'),
      ('financeiro', 'Financeiro', NULL, 'ATIVO'),
      ('master', NULL, NULL, 'active'),
      ('admin', 'Administrador', NULL, NULL),
      ('administrativo', NULL, 'Administrativo', 'ativo'),
      ('financeiro-administrativo', NULL, ' Financeiro - Administrativo ', ' Ativo '),
      ('inativo', 'financeiro_master', NULL, 'inativo'),
      ('operacoes', NULL, 'Operações', 'ativo');
    INSERT INTO usuarios_funcoes VALUES ('master', 'Financeiro Master'), ('admin', 'Admin'), ('inativo', 'Financeiro');
  `);
  const db = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql.replace(/\?1\b/g, "?"));
      return {
        bind(...values) {
          return {
            all: async () => ({ results: stmt.all(...values) }),
            run: async () => stmt.run(...values),
          };
        },
      };
    },
    batch(statements) {
      return Promise.all(statements.map((stmt) => stmt.run()));
    },
  };

  await notifyChecklistAbastecimento(db, "ab-123", "autor", "V-012", "SBGR");

  const notificacoes = sqlite.prepare("SELECT * FROM notificacoes ORDER BY departamento_destinatario").all();
  assert.deepEqual(notificacoes.map((item) => item.departamento_destinatario), [
    "admin", "administrativo", "financeiro", "financeiro-administrativo", "master",
  ]);
  for (const item of notificacoes) {
    assert.equal(item.id_from, "abastecimento/ab-123");
    assert.equal(item.status, "nao_lida");
    assert.match(item.mensagem, /V-012 em SBGR.*finalizar o registro no financeiro/);
  }
});

test("notificação só é disparada quando uma nova linha de abastecimento foi inserida", () => {
  assert.match(checklist, /let abastecimentoCriado = false/);
  assert.match(checklist, /abastecimentoCriado = true/);
  assert.equal([...checklist.matchAll(/notifyChecklistAbastecimento\(/g)].length, 1);
  assert.match(checklist, /if \(abastecimentoCriado && abastecimentoId\) await notifyChecklistAbastecimento/);
});
