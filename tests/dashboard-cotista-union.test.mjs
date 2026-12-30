import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { buildLancamentoSemRateioPredicate, dashboardCotistaRoutes } from "../src/financeiro/dashboardCotistaRoutes.ts";
import { calcularCompensacaoBalanco, consolidarRateiosLancamentos } from "../src/financeiro/cotistaDashboard.ts";

const source = await readFile(new URL("../src/financeiro/dashboardCotistaRoutes.ts", import.meta.url), "utf8");
const financeRoutes = await readFile(new URL("../src/financeiroRoutes.ts", import.meta.url), "utf8");
const cotistaDashboardSource = await readFile(new URL("../src/financeiro/cotistaDashboard.ts", import.meta.url), "utf8");

test("dashboard expõe tipo_rateio sem substituir a origem técnica", () => {
  assert.match(source, /tipo: row\.origem_rateio \?\? null, tipoRateio: row\.tipo_rateio \?\? null/);
});

test("dashboard cotista expõe registradoPor tanto no lançamento quanto em cada rateio", () => {
  assert.equal((source.match(/registrado_por'], 'registrado_por'/g) || []).length, 4);
  assert.match(source, /registradoPor: row\.registrado_por \?\? null/);
  assert.match(source, /registradoPor: rateio\.registrado_por \?\? null/);
  assert.match(cotistaDashboardSource, /registrado_por: row\.registrado_por/);
  assert.match(financeRoutes, /rateios: contexto\.rateios/);
});

function projectionColumnCount(branch) {
  const selectIndex = branch.search(/\bSELECT\b/i);
  assert.notEqual(selectIndex, -1, "cada ramificação deve iniciar com SELECT");

  let fromIndex = -1;
  let searchDepth = 0;
  let searchInString = false;
  for (let index = selectIndex + "SELECT".length; index < branch.length; index += 1) {
    const character = branch[index];
    if (searchInString) {
      if (character === "'" && branch[index + 1] === "'") index += 1;
      else if (character === "'") searchInString = false;
      continue;
    }
    if (character === "'") searchInString = true;
    else if (character === "(") searchDepth += 1;
    else if (character === ")") searchDepth -= 1;
    else if (searchDepth === 0 && /^FROM\b/i.test(branch.slice(index))) {
      fromIndex = index;
      break;
    }
  }
  assert.notEqual(fromIndex, -1, "cada ramificação deve conter FROM");

  const projection = branch
    .slice(selectIndex + "SELECT".length, fromIndex)
    .replace(/\$\{[^{}]*\}/g, "NULL");
  let columns = 1;
  let parenthesisDepth = 0;
  let inString = false;

  for (let index = 0; index < projection.length; index += 1) {
    const character = projection[index];
    if (inString) {
      if (character === "'" && projection[index + 1] === "'") index += 1;
      else if (character === "'") inString = false;
      continue;
    }
    if (character === "'") inString = true;
    else if (character === "(") parenthesisDepth += 1;
    else if (character === ")") parenthesisDepth -= 1;
    else if (character === "," && parenthesisDepth === 0) columns += 1;
  }
  return columns;
}

test("dashboard Cotista mantém a mesma projeção nas quatro fontes do UNION ALL", () => {
  const query = source.match(/const rows = await listarTodos\(db, `([\s\S]*?)`, \.\.\.paramsCliente/);
  assert.ok(query, "consulta consolidada do dashboard deve existir");

  const branches = query[1].split(/\bUNION ALL\b/i);
  assert.equal(branches.length, 4, "esperadas as fontes cliente, holding, lançamentos e movimentos");

  const columnCounts = branches.map(projectionColumnCount);
  assert.equal(
    new Set(columnCounts).size,
    1,
    `todas as projeções precisam ter a mesma quantidade de colunas; obtido: ${columnCounts.join(", ")}`,
  );

  const descriptionSlots = [
    /COALESCE\(l\.data_emissao, r\.data_emissao\) AS data,\s*COALESCE\(NULLIF\(TRIM\(l\.descricao\), ''\), r\.descricao_despesa\) AS descricao,/,
    /COALESCE\(mh\.data_emissao, r\.data_emissao\) AS data,\s*COALESCE\(NULLIF\(TRIM\(mh\.descricao\), ''\), r\.descricao_despesa\) AS descricao,/,
    /l\.data_emissao AS data,\s*l\.descricao AS descricao,/,
    /mh\.data_emissao AS data,\s*mh\.descricao AS descricao,/,
  ];
  branches.forEach((branch, index) => {
    assert.match(branch, descriptionSlots[index], `a fonte ${index + 1} deve preencher a coluna descricao na mesma posição`);
  });
});


test("dashboard Cotista prioriza a data de envio registrada no rateio ou lançamento", () => {
  assert.match(source, /COALESCE\(l\.email_enviado_em, r\.email_enviado_em\) AS email_enviado_em/);
  assert.match(source, /COALESCE\(mh\.email_enviado_em, r\.email_enviado_em\) AS email_enviado_em/);
});

test("dashboard Cotista propaga reembolsavel do lançamento-pai para o rateio", () => {
  assert.match(source, /COALESCE\(l\.reembolsavel, 0\) AS reembolsavel/);
  assert.match(source, /COALESCE\(l\.reembolso_quitado, 0\) AS reembolso_quitado/);
});

test("dashboard Cotista converte IDs de fornecedor em nomes antes de responder", () => {
  assert.match(source, /SELECT id, nome FROM \([\s\S]*FROM fornecedores_favoritos/);
  assert.match(source, /nome_fornecedor AS nome, 2 AS prioridade FROM fornecedores_combustivel/);
  assert.match(source, /agenda_contatos_fornecedores/);
  assert.match(source, /fornecedoresPorId\.get\(String\(row\.fornecedor_id/);
});

test("dashboard Cotista recupera fornecedor, número e PDF do lançamento vinculado ao rateio", () => {
  const queryStart = source.indexOf("const rows = await listarTodos(db, `");
  const queryEnd = source.indexOf("`, ...paramsCliente", queryStart);
  assert.notEqual(queryStart, -1, "consulta consolidada do dashboard deve existir");
  assert.notEqual(queryEnd, -1, "consulta consolidada do dashboard deve terminar corretamente");
  const clienteBranch = source.slice(queryStart, queryEnd).split(/\bUNION ALL\b/i)[0];
  assert.match(clienteBranch, /COALESCE\(l\.fornecedores_favoritos_id, r\.fornecedor_id\) AS fornecedor_id/);
  assert.match(clienteBranch, /NULLIF\(TRIM\(l\.fornecedor_nome\), ''\) AS fornecedor_nome/);
  assert.match(clienteBranch, /NULLIF\(TRIM\(l\.numero_nf\), ''\)[\s\S]*NULLIF\(TRIM\(r\.documento_numero\), ''\)\s*\) AS numero_doc/);
  assert.match(clienteBranch, /COALESCE\(NULLIF\(l\.url_doc, ''\), NULLIF\(\$\{colunaOpcional\('lancamentos', 'l', 'documento_url'\)\}, ''\), NULLIF\(r\.url_doc, ''\), NULLIF\(\$\{colunaOpcional\('rateio_despesas', 'r', 'documento_url'\)\}, ''\)\) AS url_doc/);
  assert.equal((clienteBranch.match(/LEFT JOIN lancamentos l ON l\.id = r\.lancamento_id/g) || []).length, 1);
});

test("dashboard não referencia fornecedor inexistente em rateio_despesas", () => {
  const queryStart = source.indexOf("const rows = await listarTodos(db, `");
  const queryEnd = source.indexOf("`, ...paramsCliente", queryStart);
  const clienteBranch = source.slice(queryStart, queryEnd).split(/\bUNION ALL\b/i)[0];
  assert.doesNotMatch(clienteBranch, /\br\.fornecedor\b/);
  assert.match(clienteBranch, /NULLIF\(TRIM\(l\.fornecedor_nome\), ''\) AS fornecedor_nome/);
});

test("dashboard protege documento_url opcional de movimentos_holding", () => {
  assert.doesNotMatch(source, /NULLIF\(mh\.documento_url, ''\)/);
  assert.match(source, /colunaOpcional\('movimentos_holding', 'mh', 'documento_url'\)/);
});

test("solicitacoes-pagamento não expande a projeção de baixa com campos duplicados", () => {
  assert.doesNotMatch(financeRoutes, /projetarCamposFonteBaixa\(schema, 'l', 'mh', 'cp'\)/);
  assert.match(financeRoutes, /projetarCamposContaPagar\(schema, 'cp'\)/);
  assert.match(financeRoutes, /lancamento_data_emissao/);
});


test("balanço usa o pagamento real e mantém IDs na matriz de compensação", () => {
  const resultado = calcularCompensacaoBalanco([
    { participante_id: "cotista-a", participante_nome: "Cotista A", valor_rateado_centavos: 10000, valor_pago_real_centavos: 20000, pago_por: "cotista-a", fluxo: "SAIDA" },
    { participante_id: "cotista-b", participante_nome: "Cotista B", valor_rateado_centavos: 10000, valor_pago_real_centavos: 0, pago_por: null, fluxo: "SAIDA" },
  ]);
  const saldoA = resultado.saldos.find((saldo) => saldo.cotistaId === "cotista-a");
  const saldoB = resultado.saldos.find((saldo) => saldo.cotistaId === "cotista-b");
  assert.equal(saldoA?.saldoCentavos, 10000);
  assert.equal(saldoB?.saldoCentavos, -10000);
  assert.deepEqual(Object.keys(resultado.matrizCompensacao), ["cotista-a", "cotista-b"]);
  assert.equal(resultado.matrizCompensacao["cotista-a"]["cotista-b"], 10000);
  assert.doesNotMatch(JSON.stringify(resultado.matrizCompensacao), /Cotista A|Cotista B/);
});

test("consulta do balanço não limita o histórico e separa período exibido do acumulado", () => {
  assert.doesNotMatch(source, /ORDER BY 4 DESC, 1 DESC LIMIT 1000/);
  assert.match(source, /consolidarRateiosLancamentos\(rowsComDocumentos\.filter\(dentroDoPeriodo\)\)/);
  assert.match(source, /calcularBalancoMensal\(\s*dados\.participantes, dados\.rateios, dados\.pagamentos, dados\.ajustes/);
  assert.match(source, /const precisaBalancoDetalhado = Boolean\(aeronaveId && !cotistaId\)/);
  assert.match(source, /compensacao = null\s+balancoDetalhadoErro =/);
  assert.match(source, /\.\.\.\(compensacao \?\? \{\}\)/);
  assert.doesNotMatch(source, /filtrosCliente\.push\('date\(r\.data_emissao\) >= date\(\?\)'\)/);
  assert.doesNotMatch(source, /filtrosMovimento\.push\('date\(mh\.data_emissao\) >= date\(\?\)'\)/);
});

test("dashboard Cotista lê fornecedor e fornecedor_id do rateio_hold", () => {
  const queryStart = source.indexOf("const rows = await listarTodos(db, `");
  const queryEnd = source.indexOf("`, ...paramsCliente", queryStart);
  assert.notEqual(queryStart, -1, "consulta consolidada do dashboard deve existir");
  assert.notEqual(queryEnd, -1, "consulta consolidada do dashboard deve terminar corretamente");
  const holdBranch = source.slice(queryStart, queryEnd).split(/\bUNION ALL\b/i)[1];
  assert.ok(holdBranch);
  assert.match(holdBranch, /COALESCE\(mh\.fornecedor_id, r\.fornecedor_id\) AS fornecedor_id/);
  assert.match(holdBranch, /COALESCE\(NULLIF\(TRIM\(mh\.fornecedor_nome\), ''\), NULLIF\(TRIM\(\$\{colunaOpcional\('rateio_hold', 'r', 'fornecedor'\)\}\), ''\)\) AS fornecedor_nome/);
  assert.match(source, /row\.fornecedor_nome \?\? fornecedoresPorId\.get/);
});

test("dashboard Cotista filtra rateio_despesas por cotista_aeronave_id", () => {
  assert.match(
    source,
    /if \(cotistaAeronaveId && !cotistaSocioId\) \{ filtrosCliente\.push\('r\.cotista_id = \?'\); paramsCliente\.push\(cotistaAeronaveId\) \}/,
    "rateios do cliente devem usar o ID da relação cotista-aeronave",
  );
  assert.doesNotMatch(
    source,
    /filtrosCliente\.push\('r\.cotista_id = \?'\); paramsCliente\.push\(cotistaClienteId\)/,
    "rateios não podem ser filtrados pelo cliente_id",
  );
});

test("despesa legada de envios separados aparece como uma linha só com % e valor de cada cotista", () => {
  const rows = consolidarRateiosLancamentos([
    { id: "r-power-1", lancamento_id: "envio-1", origem_rateio: "rateio_despesas", participante_id: "cotista-1", participante_nome: "Cotista 1", percentual_uso: 33.33333333333333, valor_rateado_centavos: 15767, valor_total_centavos: 47300, valor_pago_real_centavos: 0, status: "EM_ABERTO", grupo_envio_legado: "4c54a8a5-dd27-4225-8c4e-5888442aa537" },
    { id: "r-power-2", lancamento_id: "envio-2", origem_rateio: "rateio_despesas", participante_id: "cotista-2", participante_nome: "Cotista 2", percentual_uso: 33.33333333333333, valor_rateado_centavos: 15767, valor_total_centavos: 47300, valor_pago_real_centavos: 0, status: "EM_ABERTO", grupo_envio_legado: "4c54a8a5-dd27-4225-8c4e-5888442aa537" },
    { id: "r-power-3", lancamento_id: "envio-3", origem_rateio: "rateio_despesas", participante_id: "cotista-3", participante_nome: "Cotista 3", percentual_uso: 33.33333333333333, valor_rateado_centavos: 15766, valor_total_centavos: 47300, valor_pago_real_centavos: 0, status: "EM_ABERTO", grupo_envio_legado: "4c54a8a5-dd27-4225-8c4e-5888442aa537" },
  ]);

  assert.equal(rows.length, 1, "os três envios da mesma operação viram um único item");
  assert.equal(rows[0].id, "grupo-legado:4c54a8a5-dd27-4225-8c4e-5888442aa537");
  assert.equal(rows[0].lancamento_id, null, "item legado não é um lançamento-pai");
  assert.equal(rows[0].grupo_envio_legado, "4c54a8a5-dd27-4225-8c4e-5888442aa537");
  assert.equal(rows[0].valor_rateado_centavos, 47300);
  assert.equal(rows[0].valor_total_centavos, 47300, "total do grupo legado é a soma das cotas");
  assert.equal(rows[0].rateio_linhas.length, 3);
  assert.deepEqual(rows[0].rateio_linhas.map((item) => item.valor_rateado_centavos), [15767, 15767, 15766]);
  assert.ok(rows[0].rateio_linhas.every((item) => Math.abs(item.percentual_uso - 33.33333333333333) < 0.0001));
});

test("hangaragem legada soma o total das cotas e recalcula o percentual de exibição", () => {
  const linhas = [
    { id: "h-1", lancamento_id: "envio-h1", origem_rateio: "rateio_despesas", participante_id: "cotista-a", participante_nome: "Cotista A", percentual_uso: 100, percentual_sociedade: 25, valor_rateado_centavos: 400000, valor_total_centavos: 400000, valor_pago_real_centavos: 0, pago_por: null, pago_diretamente: 0, status: "EM_ABERTO", grupo_envio_legado: "ca2e6e78-136a-4d1c-b331-2eba8b0eb6d5" },
    { id: "h-2", lancamento_id: "envio-h2", origem_rateio: "rateio_despesas", participante_id: "cotista-b", participante_nome: "Cotista B", percentual_uso: 100, percentual_sociedade: 25, valor_rateado_centavos: 400000, valor_total_centavos: 400000, valor_pago_real_centavos: 0, pago_por: null, pago_diretamente: 0, status: "EM_ABERTO", grupo_envio_legado: "ca2e6e78-136a-4d1c-b331-2eba8b0eb6d5" },
  ];
  const [grupo] = consolidarRateiosLancamentos(linhas);
  assert.equal(grupo.valor_total_centavos, 800000, "400000 + 400000 = R$ 8.000,00");
  assert.equal(grupo.valor_rateado_centavos, 800000);
  assert.ok(grupo.rateio_linhas.every((item) => Math.abs(item.percentual_exibicao - 50) < 0.0001), "cada cota é 50% do total do grupo");
  assert.equal(grupo.pago_por, null);
});

test("hangaragem de janeiro preserva os três pagadores distintos nas linhas", () => {
  const linhas = [
    { id: "j-1", lancamento_id: "envio-j1", origem_rateio: "rateio_despesas", participante_id: "cotista-a", participante_nome: "Cotista A", percentual_uso: 100, percentual_sociedade: 33.333, valor_rateado_centavos: 333334, valor_total_centavos: 333334, valor_pago_real_centavos: 333334, pago_por: "cotista-a", pago_diretamente: 1, status: "PAGO_DIRETAMENTE", grupo_envio_legado: "e7523d6e-c345-4072-9592-55642419405c" },
    { id: "j-2", lancamento_id: "envio-j2", origem_rateio: "rateio_despesas", participante_id: "cotista-b", participante_nome: "Cotista B", percentual_uso: 100, percentual_sociedade: 33.333, valor_rateado_centavos: 333333, valor_total_centavos: 333333, valor_pago_real_centavos: 333333, pago_por: "cotista-b", pago_diretamente: 1, status: "PAGO_DIRETAMENTE", grupo_envio_legado: "e7523d6e-c345-4072-9592-55642419405c" },
    { id: "j-3", lancamento_id: "envio-j3", origem_rateio: "rateio_despesas", participante_id: "cotista-c", participante_nome: "Cotista C", percentual_uso: 100, percentual_sociedade: 33.333, valor_rateado_centavos: 333333, valor_total_centavos: 333333, valor_pago_real_centavos: 333333, pago_por: "cotista-c", pago_diretamente: 1, status: "PAGO_DIRETAMENTE", grupo_envio_legado: "e7523d6e-c345-4072-9592-55642419405c" },
  ];
  const [grupo] = consolidarRateiosLancamentos(linhas);
  assert.equal(grupo.valor_total_centavos, 1000000, "333334 + 333333 + 333333 = R$ 10.000,00");
  assert.deepEqual(grupo.rateio_linhas.map((item) => item.pago_por), ["cotista-a", "cotista-b", "cotista-c"]);
  assert.equal(grupo.pago_por, null, "grupo com vários pagadores não afirma pagador único no item");
  assert.ok(grupo.rateio_linhas.every((item) => Math.abs(item.percentual_exibicao - item.valor_rateado_centavos / 10000) < 0.001));
});

test("projeção do UNION expõe grupo_envio_legado na mesma posição nas quatro fontes", () => {
  const query = source.match(/const rows = await listarTodos\(db, `([\s\S]*?)`, \.\.\.paramsCliente/);
  assert.ok(query, "consulta consolidada do dashboard deve existir");
  const branches = query[1].split(/\bUNION ALL\b/i);
  assert.equal(branches.length, 4);
  branches.forEach((branch, index) => {
    // A fonte de cliente projeta a coluna via selecionarColunaOpcional (o nome
    // aparece na lista de colunas e no alias); as demais usam NULL AS ...
    assert.ok(branch.includes("grupo_envio_legado"), `fonte ${index + 1} deve projetar grupo_envio_legado`);
    const aliasPos = Math.max(branch.indexOf("AS grupo_envio_legado"), branch.indexOf("'grupo_envio_legado')"));
    const baixaPos = branch.indexOf("AS baixa_direta");
    const totalPos = branch.indexOf("AS valor_total_centavos");
    assert.ok(baixaPos !== -1 && totalPos !== -1 && aliasPos > baixaPos && aliasPos < totalPos,
      `fonte ${index + 1}: grupo_envio_legado deve ficar entre baixa_direta e valor_total_centavos`);
  });
  assert.match(source, /grupoEnvioLegado: row\.grupo_envio_legado \? String\(row\.grupo_envio_legado\) : null/);
});

test("baixa do grupo legado resolve contexto e edição pelo grupo_envio_legado", () => {
  assert.match(financeRoutes, /id\.startsWith\('grupo-legado:'\)\) return \{ id, origem: 'rateio_despesas_pai' \}/);
  assert.match(financeRoutes, /grupo_envio_legado = \? AND UPPER\(COALESCE\(status,''\)\) <> 'CANCELADO'/);
});

test("dashboard Cotista consolida as linhas pelo lançamento pai e preserva os detalhes", () => {
  const rows = consolidarRateiosLancamentos([
    { id: "rateio-1", lancamento_id: "pai-1", origem_rateio: "rateio_despesas", participante_id: "cotista-1", participante_nome: "Cotista 1", percentual_uso: 50, valor_rateado_centavos: 300000, valor_pago_real_centavos: 0, status: "EM_ABERTO" },
    { id: "rateio-2", lancamento_id: "pai-1", origem_rateio: "rateio_despesas", participante_id: "cotista-2", participante_nome: "Cotista 2", percentual_uso: 50, valor_rateado_centavos: 300000, valor_pago_real_centavos: 300000, status: "PAGO" },
    { id: "rateio-3", lancamento_id: "pai-2", origem_rateio: "rateio_despesas", participante_id: "cotista-1", participante_nome: "Cotista 1", percentual_uso: 100, valor_rateado_centavos: 125000, status: "EM_ABERTO" },
    { id: "solto", origem_rateio: "lancamentos", valor_centavos: 70000 },
  ]);

  assert.equal(rows.length, 3, "duas despesas rateadas e um lançamento sem rateio devem resultar em três itens");
  assert.equal(rows[0].id, "pai-1", "o identificador do pai permite operar sobre todas as linhas do rateio");
  assert.equal(rows[0].lancamento_id, "pai-1");
  assert.equal(rows[0].valor_centavos, 600000);
  assert.equal(rows[0].valor_rateado_centavos, 600000);
  assert.equal(rows[0].valor_pago_real_centavos, 300000);
  assert.equal(rows[0].participante_nome, "Rateio entre cotistas");
  assert.equal(rows[0].rateio_linhas.length, 2);
  assert.deepEqual(rows[0].rateio_linhas.map((item) => item.cotista_nome), ["Cotista 1", "Cotista 2"]);
  assert.equal(rows[0].status, "EM_ABERTO", "um rateio pendente mantém o item pai pendente");
  assert.equal(rows[2].id, "solto", "lançamentos sem rateio permanecem inalterados");
});

test("dashboard marca o lançamento pago quando o total está quitado apesar de status atrasado obsoleto", () => {
  const [grupo] = consolidarRateiosLancamentos([
    { id: "r-1", lancamento_id: "pai", origem_rateio: "rateio_despesas", valor_rateado_centavos: 3374, valor_pago_real_centavos: 0, status: "EM_ABERTO" },
    { id: "r-2", lancamento_id: "pai", origem_rateio: "rateio_despesas", valor_rateado_centavos: 2211, valor_pago_real_centavos: 6098, status: "EM_ABERTO" },
    { id: "r-3", lancamento_id: "pai", origem_rateio: "rateio_despesas", valor_rateado_centavos: 513, valor_pago_real_centavos: 0, status: "EM_ATRASO" },
  ]);

  assert.equal(grupo.valor_rateado_centavos, 6098);
  assert.equal(grupo.valor_pago_real_centavos, 6098);
  assert.equal(grupo.status, "PAGO");
});

test("ações do lançamento consolidado reconhecem o ID-pai e atualizam o grupo de rateios", () => {
  assert.match(financeRoutes, /SELECT lancamento_id AS id, 'rateio_despesas_pai' AS origem FROM rateio_despesas WHERE lancamento_id = \? LIMIT 1/);
  assert.match(financeRoutes, /const colunaId = atualizarGrupoRateio \? 'lancamento_id' : 'id'/);
  assert.match(financeRoutes, /atualizacoesDescricaoVinculada\(db, origem, id, String\(body\.descricao\)\.trim\(\), lancamentoPaiId\)/);
  assert.match(financeRoutes, /valor_pago_real_centavos = valor_rateado_centavos/);
  assert.match(financeRoutes, /WHERE lancamento_id = \? AND UPPER\(COALESCE\(status, ''\)\) <> 'CANCELADO'/);
});

test("baixa genérica rejeita lançamento marcado como reembolsável", () => {
  assert.match(financeRoutes, /SELECT tipo_caixa, origem_tipo, reembolsavel, fluxo FROM lancamentos WHERE id = \?/);
  assert.match(financeRoutes, /lancamento_reembolsavel_nao_pode_ser_baixado/);
});

test("predicado de deduplicação não consulta colunas de origem ausentes no schema", () => {
  const schema = new Map([
    ["lancamentos", new Set(["fluxo"])],
    ["rateio_despesas", new Set(["lancamento_id", "status"])],
    ["reembolsos", new Set(["id"])],
  ]);

  const predicate = buildLancamentoSemRateioPredicate(schema);

  assert.match(predicate, /rd\.lancamento_id = l\.id/);
  assert.doesNotMatch(predicate, /rd\.origem_(tipo|id)/);
  assert.doesNotMatch(predicate, /rb\.lancamento_(cliente|origem)_id/);
  assert.doesNotMatch(predicate, /l\.origem_tipo/);
});

test("predicado de deduplicação usa vínculos de reembolso somente quando as colunas existem", () => {
  const schema = new Map([
    ["lancamentos", new Set(["fluxo", "origem_tipo", "origem_id"])],
    ["rateio_despesas", new Set(["lancamento_id", "status", "origem_tipo", "origem_id"])],
    ["reembolsos", new Set(["lancamento_cliente_id", "lancamento_origem_id"])],
  ]);

  const predicate = buildLancamentoSemRateioPredicate(schema);

  assert.match(predicate, /rb\.lancamento_origem_id/);
  assert.match(predicate, /rb\.lancamento_cliente_id/);
  assert.match(predicate, /rd\.origem_tipo = l\.origem_tipo/);
  assert.match(predicate, /rd\.origem_id = l\.origem_id/);
  assert.match(predicate, /AND NOT \(UPPER\(COALESCE\(l\.origem_tipo/);
});

test("predicado de deduplicação reconhece rateio ligado ao lançamento por envio_despesas", () => {
  const schema = new Map([
    ["lancamentos", new Set(["id", "aeronave_id", "origem_tipo", "origem_id"])],
    ["rateio_despesas", new Set(["id", "lancamento_id", "aeronave_id", "status"])],
    ["envio_despesas", new Set(["id", "lancamento_id", "aeronave_id"])],
  ]);
  const predicate = buildLancamentoSemRateioPredicate(schema);
  assert.match(predicate, /FROM envio_despesas e/);
  assert.match(predicate, /e\.id = rd\.lancamento_id/);
  assert.match(predicate, /e\.lancamento_id = l\.id/);

  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE lancamentos (id TEXT, aeronave_id TEXT, origem_tipo TEXT, origem_id TEXT);
      CREATE TABLE envio_despesas (id TEXT, lancamento_id TEXT, aeronave_id TEXT);
      CREATE TABLE rateio_despesas (id TEXT, lancamento_id TEXT, aeronave_id TEXT, status TEXT);
      INSERT INTO lancamentos VALUES ('pai-1', 'aeronave-1', NULL, NULL);
      INSERT INTO envio_despesas VALUES ('envio-1', 'pai-1', 'aeronave-1');
      INSERT INTO rateio_despesas VALUES ('rateio-1', 'envio-1', 'aeronave-1', 'EM_ABERTO');
    `);
    const apareceSozinho = sqlite.prepare(`SELECT ${predicate} AS aparece FROM lancamentos l WHERE l.id = ?`);
    assert.equal(apareceSozinho.get("pai-1").aparece, 0);

    sqlite.exec("DELETE FROM envio_despesas");
    assert.equal(apareceSozinho.get("pai-1").aparece, 1);
  } finally {
    sqlite.close();
  }
});

test("pagamento direto parcial reduz o saldo sem transformar o custo integral em pago", () => {
  const resultado = calcularCompensacaoBalanco([
    { participante_id: "cotista-1", participante_nome: "Cotista", valor_rateado_centavos: 14750, valor_pago_real_centavos: 10000, pago_por: "cotista-1", pago_diretamente: 0, status: "EM_ABERTO", fluxo: "SAIDA" },
  ]);
  assert.equal(resultado.saldos[0]?.totalDevidoCentavos, 14750);
  assert.equal(resultado.saldos[0]?.totalPagoCentavos, 10000);
  assert.equal(resultado.saldos[0]?.saldoCentavos, -4750);
});

test("pagamento direto por outro cotista credita o pagador sem apagar a despesa do participante", () => {
  const resultado = calcularCompensacaoBalanco([
    { participante_id: "cotista-devedor", participante_nome: "Devedor", valor_rateado_centavos: 8000, valor_pago_real_centavos: 8000, pago_por: "cotista-pagador", pago_diretamente: 1, status: "PAGO_DIRETAMENTE", fluxo: "SAIDA" },
  ]);
  const devedor = resultado.saldos.find((saldo) => saldo.cotistaId === "cotista-devedor");
  const pagador = resultado.saldos.find((saldo) => saldo.cotistaId === "cotista-pagador");
  assert.equal(devedor?.totalDevidoCentavos, 8000);
  assert.equal(devedor?.totalPagoCentavos, 0);
  assert.equal(pagador?.totalPagoCentavos, 8000);
});

test("dashboard exclui escopo CAIXA_SHARE da composição de custo", () => {
  assert.match(source, /COALESCE\(l\.escopo_financeiro, 'FINANCEIRO'\) = 'FINANCEIRO'/);
  assert.match(source, /COALESCE\(mh\.escopo_financeiro, 'FINANCEIRO'\) = 'FINANCEIRO'/);
  const schema = new Map([
    ["lancamentos", new Set(["fluxo", "escopo_financeiro"])],
    ["rateio_despesas", new Set(["lancamento_id", "status"])],
  ]);
  const predicate = buildLancamentoSemRateioPredicate(schema);
  assert.match(predicate, /COALESCE\(l\.escopo_financeiro, 'FINANCEIRO'\) <> 'CAIXA_SHARE'/);
});

test("cópia de cobrança do relatório não reaparece como despesa além do custo integral", () => {
  const schema = new Map([
    ["lancamentos", new Set(["fluxo", "origem_tipo", "idempotency_key", "escopo_financeiro"])],
    ["rateio_despesas", new Set(["lancamento_id", "status"])],
  ]);
  const predicate = buildLancamentoSemRateioPredicate(schema);
  assert.match(predicate, /RELATORIO_DESPESA_VIAGEM/);
  assert.match(predicate, /:LANCAMENTO_CLIENTE/);
});

test("balanço resolve documentos, aeronaves, fornecedores e pagadores acima do limite de parâmetros do D1", async () => {
  const lancamentos = Array.from({ length: 125 }, (_, i) => ({
    id: `lancamento-${i}`, aeronave_id: `aeronave-${i}`, fornecedor_id: `fornecedor-${i}`,
    pago_por: `pagador-${i}`, origem_rateio: "lancamentos", data: "2026-12-02",
  }));
  const consultasComIds = [];
  const db = {
    prepare(sql) {
      const executar = (...params) => {
        assert.ok(params.length <= 100, "D1 rejeita mais de 100 parâmetros em uma consulta");
        if (sql.includes("pragma_table_info")) {
          return { results: sql.includes("'lancamentos'") ? [{ name: "comprovante_url" }] : [] };
        }
        if (sql.includes("FROM rateio_despesas r")) return { results: lancamentos };
        assert.equal(params.length, 1);
        assert.match(sql, /json_each\(\?[1]?\)/);
        const ids = JSON.parse(params[0]);
        assert.equal(ids.length, lancamentos.length);
        consultasComIds.push(sql);
        return { results: ids.map((id) => ({
          id, comprovante_url: "/comprovante.pdf", matricula_registro: "PR-ABC",
          nome_completo: "Fornecedor", nome: "Pagador",
        })) };
      };
      return { all: async () => executar(), bind: (...params) => ({ all: async () => executar(...params) }) };
    },
  };
  const resposta = await dashboardCotistaRoutes.request("/balanco", {}, { SHARE_DB: db });
  assert.equal(resposta.status, 200);
  assert.equal(consultasComIds.length, 4);
  const dados = await resposta.json();
  assert.equal(dados.lancamentos.length, 125);
  assert.equal(dados.lancamentos[124].pagoPor, "Pagador");
  assert.equal(dados.lancamentos[124].documentos[0].url, "/comprovante.pdf");
});

test("SQL do balanço é válido quando a baixa direta está autorizada", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const colunas = [
    "id", "aeronave_id", "cotista_id", "socio_id", "cliente_id", "holding_id", "codigo_cliente",
    "data_emissao", "data_pagamento", "data_vencimento", "descricao_despesa", "descricao", "status",
    "tipo_caixa", "fluxo", "escopo_financeiro", "grupo_categoria", "origem_tipo", "origem_id",
    "idempotency_key", "reembolsavel", "valor_rateado_centavos", "valor_total_centavos",
    "valor_pago_real_centavos", "percentual_uso", "percentual_sociedade", "lancamento_id",
    "registrado_por", "movimento_id", "movimento_holding_id", "baixas_json",
  ];
  const sqls = [];
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async all() {
          if (sql.includes("pragma_table_info")) return { results: colunas.map((name) => ({ name })) };
          sqls.push(sql);
          try {
            sqlite.prepare(`EXPLAIN ${sql}`);
          } catch (error) {
            if (/syntax error|incomplete input|unrecognized token/i.test(String(error))) throw error;
          }
          return { results: [] };
        },
        async first() { return { autorizado: true }; },
      };
    },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("userId", "financeiro");
    await next();
  });
  app.route("/", dashboardCotistaRoutes);

  try {
    const resposta = await app.request("/cotista/dashboard?aeronave_id=av", {}, { SHARE_DB: db });
    assert.equal(resposta.status, 200);
    assert.ok(sqls.some((sql) => sql.includes("AS baixa_direta")));
  } finally {
    sqlite.close();
  }
});
