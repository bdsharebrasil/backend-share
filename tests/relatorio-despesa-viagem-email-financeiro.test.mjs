import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("../src/worker.ts", import.meta.url), "utf8");
const emailRoutes = await readFile(new URL("../src/routes/emailsRoutes.ts", import.meta.url), "utf8");
const routeStart = worker.indexOf("app.post('/api/financeiro/relatorios-despesa-viagem/:id/enviar-cliente'");
const routeEnd = worker.indexOf("app.post('/api/public/relatorios-despesa-viagem/aprovacao/:token'", routeStart);
const reportEmailRoute = worker.slice(routeStart, routeEnd);
const reportEmailAssociation = emailRoutes.slice(emailRoutes.indexOf("} else if (prefix === 'relatorio_pdf')"), emailRoutes.indexOf("} else if (prefix === 'envio_despesa')"));

test("programação registra o financeiro antes do disparo e só o e-mail conclui o envio", () => {
  assert.match(reportEmailRoute, /\['aprovado', 'enviado_cliente'\]/);
  assert.match(reportEmailRoute, /reservarProgramacaoEmailRelatorio/);
  assert.doesNotMatch(reportEmailRoute, /SET status = 'enviado_cliente'/);
  assert.match(emailRoutes, /lancamento_relatorio_viagem_nao_confirmado/);
  assert.match(emailRoutes, /INSERT INTO relatorio_viagem_email/);
  assert.match(emailRoutes, /SET status = 'enviado_cliente'/);
  assert.doesNotMatch(reportEmailRoute, /UPDATE movimentos_holding/);
});

test("envio do PDF do relatório também associa emails a lançamentos quando não existe financeiro_vinculos", () => {
  assert.match(reportEmailAssociation, /SELECT id FROM lancamentos[\s\S]*?origem_tipo = 'RELATORIO_DESPESA_VIAGEM' AND origem_id = \?1/);
  assert.match(reportEmailAssociation, /lancamentoIds\.push/);
});
