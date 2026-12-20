import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, access } from "node:fs/promises";

const worker = await readFile(new URL("../src/worker.ts", import.meta.url), "utf8");
async function optionalSource(path) {
  try { await access(path); return await readFile(path, "utf8"); } catch { return null; }
}
const frontend = await optionalSource(new URL("../../frontend/src/pages/GerenciarCotistas.tsx", import.meta.url));
const api = await optionalSource(new URL("../../frontend/src/lib/colaborador-api.ts", import.meta.url));

function blocoDaRota(path, method = "post") {
  const start = worker.indexOf(`app.${method}('${path}',`);
  assert.notEqual(start, -1, `rota ausente: ${path}`);
  const end = worker.indexOf("\napp.", start + 1);
  return worker.slice(start, end < 0 ? worker.length : end);
}

test("holding salva o código, fluxo financeiro e aeronave sem criar sócio junto", () => {
  const rota = blocoDaRota("/api/sharebrasil/holdings");
  assert.match(rota, /INSERT INTO holdings[\s\S]*codigo_cliente, aeronave_id/);
  assert.match(rota, /body\.codigo_cliente \|\| null, aeronaveId/);
  assert.doesNotMatch(rota, /INSERT INTO hold_socios/);
  if (frontend !== null) {
    assert.match(frontend, /aeronave_id: novaAeronaveId \|\| null/);
    assert.doesNotMatch(frontend, /Primeiro sócio da holding/);
  }
});

test("criar sócio requer aeronave cadastrada na holding e gera cotista com código e modelo", () => {
  const rota = blocoDaRota("/api/sharebrasil/holdings/:id/socios");
  assert.match(rota, /if \(!aeronaveId\) return c\.json\(\{ error: 'holding_sem_aeronave_vinculada'/);
  assert.match(rota, /INSERT INTO cotista_aeronave \(id, socio_id, aeronave_id, percentual_sociedade, modelo_aeronave, codigo_cliente, status\)/);
  assert.match(rota, /aeronave\.modelo \|\| null, holding\.codigo_cliente/);
  assert.match(rota, /await c\.env\.SHARE_DB\.batch\(statements\)/);
});

test("vincular/alterar aeronave mantém holding como titular integral e sincroniza os cotistas-sócios", () => {
  const rota = blocoDaRota("/api/sharebrasil/holdings/:id/aeronave");
  assert.match(rota, /UPDATE holdings SET aeronave_id = \?/);
  assert.match(rota, /UPDATE cotista_aeronave SET aeronave_id = \?, modelo_aeronave = \?, codigo_cliente = \?, status = \?/);
  assert.match(rota, /aeronave\.modelo \|\| null, holding\.codigo_cliente/);
  assert.match(rota, /percentual_sociedade: 100/);
  assert.doesNotMatch(rota, /INSERT INTO cotista_aeronave \([^)]*cliente_id/);
});

test("desvincular aeronave limpa o ativo da holding e inativa vínculos de sócios preservando histórico", () => {
  const rota = blocoDaRota("/api/sharebrasil/holdings/:id/aeronave", "delete");
  assert.match(rota, /UPDATE holdings SET aeronave_id = NULL/);
  assert.match(rota, /UPDATE cotista_aeronave\s+SET status = 'inativo'/);
});

test("cliente é criado sem aeronave e vira cotista apenas ao usar o endpoint de vínculo", () => {
  const rota = blocoDaRota("/api/sharebrasil/clientes/:id/aeronave");
  assert.match(rota, /INSERT INTO cotista_aeronave \(id, cliente_id, aeronave_id, percentual_sociedade, codigo_cliente, modelo_aeronave, status\)/);
  if (frontend !== null) {
    assert.match(frontend, /Cliente criado\. Vincule a aeronave para gerar o cotista\./);
    assert.match(frontend, /await vincularAeronaveCliente\(aberto/);
  }
});

test("frontend exibe a aeronave única da holding, desvinculação e percentuais individuais dos sócios", () => {
  if (api !== null) {
    assert.match(api, /function vincularAeronaveHolding\(holdingId/);
    assert.match(api, /function desvincularAeronaveHolding\(holdingId/);
  }
  if (frontend !== null) {
    assert.match(frontend, /100% da holding/);
    assert.match(frontend, /desvincularAeronaveDaHolding/);
    assert.match(frontend, /Administração financeira da holding/);
    assert.match(frontend, /vinculos\.find\(.*socio_id/s);
  }
});
