import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [kernel, routes] = await Promise.all([
  readFile(new URL("../src/financeiro/FinanceiroKernel.ts", import.meta.url), "utf8"),
  readFile(new URL("../src/financeiroRoutes.ts", import.meta.url), "utf8"),
]);
const storage = await readFile(new URL("../src/lib/storage.ts", import.meta.url), "utf8");

const settleReceivable = kernel.slice(
  kernel.indexOf("export async function settleReceivable("),
  kernel.indexOf("export async function enqueueFinance(", kernel.indexOf("export async function settleReceivable(")),
);
const baixaLancamento = routes.slice(
  routes.indexOf("financeiroRoutes.post('/lancamentos/:id/baixa'"),
  routes.indexOf("financeiroRoutes.post('/lancamentos/:id/duplicar'", routes.indexOf("financeiroRoutes.post('/lancamentos/:id/baixa'")),
);
const settleCotista = kernel.slice(
  kernel.indexOf('export async function settleCotista('),
  kernel.indexOf('function receiptReplayMatches(', kernel.indexOf('export async function settleCotista(')),
);

test("baixa conciliada identifica receita do caixa Share e marca os rateios como pagos diretamente", () => {
  assert.match(settleReceivable, /const isShareRevenue = upper\(shareLancamento\?\.tipo_caixa\) === 'SHARE'\s*&& \['ENTRADA', 'RECEITA'\]\.includes\(upper\(shareLancamento\?\.fluxo\)\)/);
  assert.match(settleReceivable, /rateioColumns\?\.has\('pago_diretamente'\) && \(holdingSaida \|\| isShareRevenue\)[\s\S]*pago_diretamente: holdingSaida \? \(paymentForRateio\.saida_pagamento === 'CONTA_COTISTA' \? 1 : 0\) : 1/);
  assert.match(settleReceivable, /isShareRevenue \? \{ pago_diretamente: holdingSaida \? \(lastPayment\.saida_pagamento === 'CONTA_COTISTA' \? 1 : 0\) : 1 \} : \{\}/);
});

test("baixa simples marca pago_diretamente apenas para lançamento de receita no caixa Share", () => {
  assert.match(baixaLancamento, /SELECT tipo_caixa, origem_tipo, reembolsavel, fluxo FROM lancamentos WHERE id = \?/);
  assert.match(baixaLancamento, /String\(principal\?\.tipo_caixa\)\.toUpperCase\(\) === 'SHARE'[\s\S]*?\['ENTRADA', 'RECEITA'\]\.includes\(String\(principal\?\.fluxo\)\.toUpperCase\(\)\)[\s\S]*?sets\.push\('pago_diretamente = 1'\)/);
});

test("idempotência da baixa direta usa prefixo literal, sem padrão LIKE/GLOB", () => {
  assert.match(settleCotista, /requestKey\.length > 128/);
  assert.match(settleCotista, /substr\(idempotency_key, 1, \?\) = \?/);
  assert.doesNotMatch(settleCotista, /idempotency_key LIKE/);
});

test("baixa de contas a pagar aceita lançamento Share pendente sem obrigação vinculada", () => {
  const rota = routes.slice(routes.indexOf("financeiroRoutes.post('/contas-apagar/:id/baixa'"));
  assert.match(rota, /SELECT id FROM contas_apagar WHERE id = \?/);
  assert.match(rota, /SELECT id FROM lancamentos WHERE id = \?/);
  assert.match(rota, /settleShareExpense\(db, id, body/);
});

test("upload de comprovante aceita lançamento pendente sem conta a pagar", () => {
  const rota = routes.slice(routes.indexOf("financeiroRoutes.post('/contas-apagar/:id/comprovante-upload'"));
  assert.match(rota, /SELECT id, status FROM lancamentos WHERE id = \?/);
  assert.match(rota, /const lancamentoId = conta\?\.lancamentos_id \?\? lancamento\?\.id/);
  assert.match(rota, /UPDATE lancamentos SET comprovante_url/);
});

test("leitura de PDF ausente no R2 não converte ausência em erro 500", () => {
  assert.match(storage, /Number\(dados\.code\) === 10007/);
  assert.match(storage, /specified key does not exist/);
  assert.match(storage, /return alternativa \? tentarObjeto\(bucket, alternativa\) : null/);
});
