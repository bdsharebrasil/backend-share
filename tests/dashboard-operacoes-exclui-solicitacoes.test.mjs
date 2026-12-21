import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("../src/worker.ts", import.meta.url), "utf8");

test("dashboard de operações exclui solicitações apagadas da lista e dos totais", () => {
  const rota = worker.match(
    /app\.get\('\/api\/interno\/dashboard\/operacoes'[\s\S]*?\n\}\)/,
  )?.[0];

  assert.ok(rota, "a rota do dashboard de operações deve existir");
  assert.match(rota, /WHERE excluida_em IS NULL[\s\S]*date\(data_agendada\)/);
  assert.match(rota, /WHERE s\.excluida_em IS NULL[\s\S]*date\(s\.data_agendada\)/);
});
