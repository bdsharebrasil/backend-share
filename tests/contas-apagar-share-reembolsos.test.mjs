import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mapConta, projetarCamposContaPagar, projetarCamposFonteBaixa } from "../src/financeiro/contas.ts";

const source = await readFile(new URL("../src/financeiro/contasRoutes.ts", import.meta.url), "utf8");
const sourceContas = await readFile(new URL("../src/financeiro/contas.ts", import.meta.url), "utf8");
const start = source.indexOf("async function consultarContas");
const end = source.indexOf("contasRoutes.get('/contas-apagar'", start);
const consulta = source.slice(start, end);

test("contas a pagar preserva filtro padrão e permite recuperar obrigação Share reembolsável vinculada", () => {
  assert.match(consulta, /const incluirReembolsos = c\.req\.query\('incluirReembolsos'\) === 'true'/);
  assert.match(consulta, /const reembolsavelMovimentoHolding = schema\.get\('movimentos_holding'\)\?\.has\('reembolsavel'\) \? 'mh\.reembolsavel' : '0'/);
  assert.match(consulta, /if \(incluirReembolsos\)\s*\{\s*filtros\.push\("NULLIF\(TRIM\(cp\.colaborador_id\), ''\) IS NULL"\)\s*\} else \{[\s\S]*?COALESCE\(\$\{reembolsavelLancamento\}, \$\{reembolsavelMovimentoHolding\}, 0\) = 0[\s\S]*?NOT LIKE '%REEMBOLS%'/);
  assert.match(consulta, /UPPER\(COALESCE\(cp\.origem_tipo, ''\)\) <> 'RELATORIO_DESPESA_VIAGEM'/);
});

test("listagem de contas a pagar resolve o nome do colaborador associado", () => {
  assert.match(consulta, /LEFT JOIN user_profiles up_colaborador ON up_colaborador\.id = cp\.colaborador_id/);
  assert.match(consulta, /up_colaborador\.nome_exibicao[\s\S]*up_colaborador\.nome_completo[\s\S]*up_colaborador\.email[\s\S]*AS colaborador_nome/);
});


test("conta a pagar projeta detalhes da despesa a partir de lancamentos e movimentos_holding", () => {
  assert.match(consulta, /projetarCamposContaPagar\(schema, alias\)/);
  assert.doesNotMatch(consulta, /SELECT \$\{alias\}\.\*/);
  assert.match(consulta, /LEFT JOIN movimentos_holding mh ON mh\.id = cp\.movimentos_id/);
  assert.match(consulta, /projetarCamposFonteBaixa\(schema, 'l', 'mh', alias\)/);
  assert.match(consulta, /AS tem_conta_areceber/);
});

test("projeção de contas a pagar limita colunas mesmo com schemas legados muito largos", () => {
  const colunas = new Set([
    "id",
    "lancamentos_id",
    "movimentos_id",
    ...Array.from({ length: 2100 }, (_, index) => `campo_legado_${index}`),
  ]);
  const projecao = projetarCamposContaPagar(new Map([["contas_apagar", colunas]]), "cp");
  assert.ok(projecao.split(", ").length <= 50);
  assert.match(projecao, /cp\.lancamentos_id AS lancamentos_id/);
  assert.doesNotMatch(projecao, /campo_legado_/);
});

test("projeção combinada de obrigação e fonte respeita o limite de 100 colunas do D1", () => {
  const schema = new Map([
    ["contas_apagar", new Set()],
    ["lancamentos", new Set()],
    ["movimentos_holding", new Set()],
  ]);
  const base = projetarCamposContaPagar(schema, "cp");
  const fonte = projetarCamposFonteBaixa(schema, "l", "mh", "cp");
  const colunasConsultaContas = base.split(", ").length + fonte.split(", ").length + 11;
  const colunasConsultaSolicitacoes = base.split(", ").length + fonte.split(", ").length + 5;
  assert.ok(colunasConsultaContas <= 100);
  assert.ok(colunasConsultaSolicitacoes <= 100);
});

test("mapper preserva subcategorias e classificação do movimento principal", () => {
  const conta = mapConta({ id: "cp-1", movimento_subcategoria_1: "Motor", movimento_subcategoria_2: "Revisão", movimento_tipo_rateio: "VARIAVEL", movimento_reembolsavel: "1", movimento_reembolso_quitado: "0" });
  assert.deepEqual(conta.subcategorias, ["Motor", "Revisão"]);
  assert.equal(conta.tipoRateio, "VARIAVEL");
  assert.equal(conta.reembolsavel, true);
  assert.equal(conta.reembolsoQuitado, false);
});

test("projeção e mapper disponibilizam o nome registrado na baixa", () => {
  const schema = new Map([
    ["lancamentos", new Set(["registrado_por"])],
    ["movimentos_holding", new Set(["registrado_por"])],
  ]);
  const fonte = projetarCamposFonteBaixa(schema, "l", "mh", "cp");
  assert.match(fonte, /CASE WHEN cp\.movimentos_id IS NOT NULL THEN mh\.registrado_por ELSE l\.registrado_por END AS lancamento_registrado_por/);
  assert.match(sourceContas, /registradoPor: row\.lancamento_registrado_por \?\? row\.movimento_registrado_por/);
  assert.equal(mapConta({ lancamento_registrado_por: "Nome de Exibição" }).registradoPor, "Nome de Exibição");
});

test("mapper prioriza os detalhes da tabela principal e classifica as três naturezas", () => {
  const principal = mapConta({
    id: "cp-1",
    descricao: "Descrição do espelho",
    lancamento_descricao: "Descrição do lançamento",
    categoria_nome: "Categoria do espelho",
    lancamento_categoria_nome: "Categoria do lançamento",
    lancamento_fornecedor_nome: "Fornecedor principal",
    fornecedor_nome: "Fornecedor do espelho",
    tipo_caixa: "CLIENTE",
    fluxo: "SAIDA",
  });
  assert.equal(principal.descricao, "Descrição do lançamento");
  assert.equal(principal.categoriaNome, "Categoria do lançamento");
  assert.equal(principal.fornecedor, "Fornecedor principal");
  assert.equal(principal.naturezaBaixa, "PAGAMENTO_DIRETO");
  assert.equal(principal.rotuloNaturezaBaixa, "Pagamento direto");

  const recebimento = mapConta({ tipo_caixa: "SHARE", fluxo: "ENTRADA", tem_conta_areceber: 1 });
  assert.equal(recebimento.naturezaBaixa, "RECEBIMENTO_SHARE");
  assert.equal(recebimento.rotuloNaturezaBaixa, "Reembolso Share");

  const despesaShare = mapConta({ tipo_caixa: "SHARE", fluxo: "SAIDA", reembolsavel: 1 });
  assert.equal(despesaShare.naturezaBaixa, "DESPESA_SHARE");
  assert.equal(despesaShare.rotuloNaturezaBaixa, "Despesa Share");
});
