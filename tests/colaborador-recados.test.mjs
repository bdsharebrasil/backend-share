import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../src/worker.ts", import.meta.url), "utf8");
function handler(user) {
  const start = source.indexOf("app.get('/api/colaborador/recados',");
  assert.notEqual(start, -1);
  const end = source.indexOf("\napp.", start + 1);
  const code = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let run;
  vm.runInNewContext(code, {
    app: { get: (_path, fn) => (run = fn) },
    authenticatedColaborador: async () => user,
  });
  return run;
}

function banco() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE user_profiles (
      id TEXT PRIMARY KEY, email TEXT, nome_completo TEXT, nome_exibicao TEXT, departamento TEXT
    );
    CREATE TABLE usuarios_funcoes (id TEXT PRIMARY KEY, user_id TEXT, funcao TEXT);
    CREATE TABLE recados (
      id TEXT PRIMARY KEY, criado_em TEXT, atualizado_em TEXT, autor_id TEXT,
      mensagem TEXT, fixado INTEGER, departamento_id TEXT, lido_por TEXT
    );
    INSERT INTO user_profiles VALUES
      ('autor', 'autor@example.test', 'AUTOR COMPLETO', 'Autora', 'Vendas'),
      ('leitor', 'leitor@example.test', 'LEITOR COMPLETO', 'Leitor A', 'Vendas'),
      ('leitor-2', 'leitor2@example.test', 'LEITOR B', NULL, 'Vendas'),
      ('outro', 'outro@example.test', 'OUTRA PESSOA', 'Outro', 'Vendas');
    INSERT INTO usuarios_funcoes VALUES ('dep-vendas', 'grupo', 'Vendas');
    INSERT INTO recados VALUES
      ('publico', '2026-12-15 10:00:00', '2026-12-15 10:05:00', 'autor', 'Aviso geral', 0, NULL, '["leitor","leitor-2"]'),
      ('departamento', '2026-12-15 09:00:00', '2026-12-15 09:05:00', 'autor', 'Aviso de vendas', 0, 'dep-vendas', '["leitor"]');
  `);
  return db;
}

function contexto(db) {
  return {
    env: {
      SHARE_DB: {
        prepare(sql) {
          let params = [];
          const cmd = {
            bind(...values) {
              params = values;
              return cmd;
            },
            async all() {
              return { results: db.prepare(sql).all(...params) };
            },
          };
          return cmd;
        },
      },
    },
    json: (body, status = 200) => ({ body, status }),
  };
}

test("autor vê nomes de leitores apenas no próprio recado público", async () => {
  const db = banco();
  try {
    const result = await handler({ id: "autor", departamento: "Vendas" })(contexto(db));
    const publico = result.body.find((item) => item.id === "publico");
    const departamento = result.body.find((item) => item.id === "departamento");
    assert.deepEqual(Array.from(publico.leitores), ["Leitor A", "LEITOR B"]);
    assert.equal(publico.pode_ver_leitores, true);
    assert.equal(Object.hasOwn(publico, "lido_por"), false);
    assert.equal(departamento.pode_ver_leitores, undefined);
    assert.equal(departamento.leitores, undefined);
  } finally {
    db.close();
  }
});

test("outro colaborador não recebe nomes nem IDs dos leitores", async () => {
  const db = banco();
  try {
    const result = await handler({ id: "outro", departamento: "Vendas" })(contexto(db));
    const publico = result.body.find((item) => item.id === "publico");
    assert.equal(publico.pode_ver_leitores, undefined);
    assert.equal(publico.leitores, undefined);
    assert.equal(Object.hasOwn(publico, "lido_por"), false);
    assert.equal(JSON.stringify(publico).includes("leitor-2"), false);
  } finally {
    db.close();
  }
});
