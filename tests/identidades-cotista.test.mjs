import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../src/worker.ts", import.meta.url), "utf8");
const helperStart = source.indexOf("function identidadesAdicionais(");
const helperEnd = source.indexOf("\napp.get('/api/sharebrasil/clientes'", helperStart);
assert.notEqual(helperStart, -1);
assert.notEqual(helperEnd, -1);
const identitiesHelper = source.slice(helperStart, helperEnd);

function endpoint(method, path) {
  const start = source.indexOf(`app.${method}('${path}',`);
  assert.notEqual(start, -1);
  const end = source.indexOf("\napp.", start + 1);
  const route = source.slice(start, end);
  let handler;
  const code = ts.transpileModule(`${identitiesHelper}\n${route}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, {
    app: { [method]: (_path, run) => (handler = run) },
    shareBrasilUser: async () => ({ id: "gestor" }),
  });
  return handler;
}

function contexto(db, body, id = "cotista-1") {
  const adapter = {
    prepare(sql) {
      let params = [];
      const statement = {
        bind(...values) {
          params = values;
          return statement;
        },
        async run() {
          const result = db.prepare(sql).run(...params);
          return { meta: { changes: result.changes } };
        },
      };
      return statement;
    },
  };
  return {
    env: { SHARE_DB: adapter },
    req: { json: async () => body, param: () => id },
    json: (payload, status = 200) => ({ body: payload, status }),
    notFound: () => ({ status: 404 }),
  };
}

function clienteDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE cliente (
      id TEXT PRIMARY KEY, razao_social TEXT, cnpj TEXT, inscricao_estadual TEXT,
      proprietario TEXT, endereco TEXT, cep TEXT, cidade TEXT, uf TEXT,
      contato_financeiro TEXT, telefone_financeiro TEXT, telefone_cliente TEXT,
      telefone_outro TEXT, email_principal TEXT, status TEXT, codigo_cliente TEXT,
      observacoes TEXT, cnpjs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(cnpjs)),
      razao_socials TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(razao_socials)),
      atualizado_em TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, cliente_id TEXT, aeronave_id TEXT);
    INSERT INTO cliente (id, razao_social, cnpj) VALUES ('cotista-1', 'CARVALIMA TRANSPORTES LTDA', '11111111000111');
    INSERT INTO cotista_aeronave (id, cliente_id, aeronave_id) VALUES ('vinculo-1', 'cotista-1', 'aeronave-1');
  `);
  return db;
}

test("cotista atualiza identidades adicionais sem alterar nome/CNPJ principal ou criar outro vínculo", async () => {
  const db = clienteDb();
  try {
    const result = await endpoint("patch", "/api/sharebrasil/clientes/:id")(
      contexto(db, {
        cnpjs: ["22222222000122"],
        razao_socials: ["Agropecuaria Malibu"],
      }),
    );
    assert.equal(result.status, 200);
    const cliente = db.prepare("SELECT razao_social, cnpj, cnpjs, razao_socials FROM cliente WHERE id = ?").get("cotista-1");
    assert.equal(cliente.razao_social, "CARVALIMA TRANSPORTES LTDA");
    assert.equal(cliente.cnpj, "11111111000111");
    assert.deepEqual(JSON.parse(cliente.cnpjs), ["22222222000122"]);
    assert.deepEqual(JSON.parse(cliente.razao_socials), ["AGROPECUARIA MALIBU"]);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM cotista_aeronave WHERE cliente_id = ?").get("cotista-1").total, 1);
  } finally {
    db.close();
  }
});

test("cotista rejeita arrays adicionais sem pares correspondentes", async () => {
  const db = clienteDb();
  try {
    const result = await endpoint("patch", "/api/sharebrasil/clientes/:id")(
      contexto(db, { cnpjs: ["22222222000122"], razao_socials: [] }),
    );
    assert.equal(result.status, 400);
    const cliente = db.prepare("SELECT cnpjs, razao_socials FROM cliente WHERE id = ?").get("cotista-1");
    assert.deepEqual(JSON.parse(cliente.cnpjs), []);
    assert.deepEqual(JSON.parse(cliente.razao_socials), []);
  } finally {
    db.close();
  }
});

test("holding persiste CEP e arrays JSON nos campos existentes", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE holdings (
        id TEXT PRIMARY KEY, nome TEXT, cep TEXT,
        cnpjs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(cnpjs)),
        razao_socials TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(razao_socials))
      );
      INSERT INTO holdings (id, nome) VALUES ('holding-1', 'GRUPO PRINCIPAL');
    `);
    const result = await endpoint("patch", "/api/sharebrasil/holdings/:id")(
      contexto(db, {
        cep: "78000-000",
        cnpjs: ["33333333000133"],
        razao_socials: ["Empresa adicional"],
      }, "holding-1"),
    );
    assert.equal(result.status, 200);
    const holding = db.prepare("SELECT nome, cep, cnpjs, razao_socials FROM holdings WHERE id = ?").get("holding-1");
    assert.equal(holding.nome, "GRUPO PRINCIPAL");
    assert.equal(holding.cep, "78000-000");
    assert.deepEqual(JSON.parse(holding.cnpjs), ["33333333000133"]);
    assert.deepEqual(JSON.parse(holding.razao_socials), ["EMPRESA ADICIONAL"]);
  } finally {
    db.close();
  }
});
