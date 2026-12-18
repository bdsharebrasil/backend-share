import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [agents, routes] = await Promise.all([
  readFile(new URL("../src/financeiro/paymentAgents.ts", import.meta.url), "utf8"),
  readFile(new URL("../src/financeiro/enviosPagamentoRoutes.ts", import.meta.url), "utf8"),
]);
const migration = await readFile(new URL("../migrations/20261218_envio_despesas_origem_unica.sql", import.meta.url), "utf8");
const detector = agents.slice(agents.indexOf("export async function findMatchingClientRateios"), agents.indexOf("export type PaymentRequest"));
const createRoute = routes.slice(routes.indexOf("enviosPagamentoRoutes.post('/envios-pagamento',"), routes.indexOf("enviosPagamentoRoutes.get('/envios-pagamento',"));

test("detecção de rateio duplicado compara os campos documentais exigidos nas duas tabelas", () => {
  assert.match(detector, /matchSql\('rateio_despesas'\)/);
  assert.match(detector, /matchSql\('rateio_hold'\)/);
  for (const column of ["data_vencimento", "categoria_nome", "valor_total_centavos", "numero_nf", "numero_recibo", "numero_boleto", "numero_demonstrativo", "numero_voo"]) {
    assert.match(detector, new RegExp(`\\b${column}\\b`));
  }
  assert.match(detector, /url_nf, url_recibo, url_boleto,\s*url_demonstrativo, url_doc/);
});

test("envio duplicado de cliente sempre é bloqueado, sem possibilidade de confirmação manual", () => {
  assert.match(createRoute, /if \(input\.tipo === 'cliente'\)/);
  assert.doesNotMatch(createRoute, /confirmar_duplicidade/);
  assert.match(createRoute, /return c\.json\(\{ error: 'duplicidade_rateio', rateios \}, 409\)/);
  assert.ok(createRoute.indexOf("error: 'duplicidade_rateio'") < createRoute.indexOf("createPaymentRequest("));
});

test("origem estável da despesa tem unicidade por cotista e é gravada na criação", () => {
  assert.match(agents, /findOriginConflict\(db, input\)/);
  assert.match(agents, /INSERT INTO envio_despesas_origem/);
  assert.match(agents, /despesa_origem_ja_enviada/);
  assert.match(migration, /PRIMARY KEY \(origem_tipo, origem_id, cotista_id\)/);
  assert.match(migration, /RELATORIO_VIAGEM/);
});

test("conflito de origem retorna HTTP 409 e despesas de relatório preservam o ID de cada item", () => {
  assert.match(createRoute, /despesa_origem_ja_enviada/);
  assert.ok(routes.includes("id: `${row.id}:${index}`"));
});
