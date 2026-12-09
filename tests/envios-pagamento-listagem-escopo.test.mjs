import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/financeiro/enviosPagamentoRoutes.ts", import.meta.url), "utf8");
const inicio = source.indexOf("enviosPagamentoRoutes.get('/envios-pagamento',");
const fim = source.indexOf("enviosPagamentoRoutes.get('/envios-pagamento/opcoes',", inicio);
const rota = source.slice(inicio, fim);

test("histórico lista envios de todas as aeronaves para usuários autenticados", () => {
  assert.doesNotMatch(rota, /e\.criado_por\s*=\s*\?/);
  assert.doesNotMatch(rota, /usuarioPodeGerenciarFinanceiro/);
  assert.match(rota, /if \(tipo\)\s*\{\s*filtros\.push\('e\.tipo = \?'\)/);
  assert.match(rota, /WHERE \$\{filtros\.join\(' AND '\)\}/);
  assert.match(rota, /listarTodos\(c\.env\.SHARE_DB, query, \.\.\.parametros\)/);
});
