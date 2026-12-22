import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { agruparMovimentacoesFinanceiras } from "../src/financeiro/agruparMovimentacoes.ts";

const source = await readFile(new URL("../src/financeiroRoutes.ts", import.meta.url), "utf8");
const grouping = await readFile(new URL("../src/financeiro/agruparMovimentacoes.ts", import.meta.url), "utf8");

test("movimentações financeiras não misturam abastecimentos operacionais ainda não convertidos", () => {
  const inicio = source.indexOf("financeiroRoutes.get('/dashboard/financeiro/movimentacoes'");
  const fim = source.indexOf("financeiroRoutes.post('/lancamentos/despesa'", inicio);
  const route = source.slice(inicio, fim);

  assert.match(grouping, /const numeroOriginal = String\(row\.numero_voo \|\| ''\)/);
  assert.match(grouping, /const mesNoNumero = numeroOriginal\.match/);
  assert.match(grouping, /const vooKey = numeroVooInformado \? `voo:\$\{numeroVooInformado\}` : `sem-voo:\$\{periodo\}`/);
  assert.doesNotMatch(grouping, /if \(!numeroVoo\) continue/);
  assert.doesNotMatch(route, /'abastecimento' AS origem/);
  assert.doesNotMatch(route, /\.\.\.abastecimentos\.map/);
  assert.match(route, /const consultaAbastecimentosPendentes/);
});

test("movimentações expõem abastecimentos pré-voo que ainda precisam de dados fiscais", () => {
  const inicio = source.indexOf("financeiroRoutes.get('/dashboard/financeiro/movimentacoes'");
  const fim = source.indexOf("financeiroRoutes.post('/lancamentos/despesa'", inicio);
  const route = source.slice(inicio, fim);
  assert.match(route, /abastecimentosPendentes/);
  assert.match(route, /lower\(trim\(COALESCE\(a\.status, ''\)\)\) = 'gerado pré voo'/);
  assert.match(route, /a\.numero_nf/);
  assert.match(route, /a\.nota_url/);
  assert.match(route, /abastecimentos_pendentes: abastecimentosPendentes/);
  assert.match(route, /NULLIF\(trim\(COALESCE\(a\.numero_nf, ''\)\), ''\) IS NULL OR NULLIF\(trim\(COALESCE\(a\.nota_url, ''\)\), ''\) IS NULL/);
  assert.match(route, /c\.req\.query\('somente'\) === 'abastecimentos_pendentes'/);
  assert.match(route, /return c\.json\(\{ abastecimentos_pendentes: abastecimentosPendentes \}\)/);
});

test("movimentações retornam a categoria do cotista identificada pelo cadastro", () => {
  const inicio = source.indexOf("financeiroRoutes.get('/dashboard/financeiro/movimentacoes'");
  const fim = source.indexOf("financeiroRoutes.post('/lancamentos/despesa'", inicio);
  const route = source.slice(inicio, fim);

  assert.match(route, /SELECT nome FROM hold_socios/);
  assert.match(route, /SELECT nome FROM holdings/);
  assert.match(grouping, /tipo_cotista: tipoCotista/);
});

test("movimentações exibem envios de despesa somente após conversão financeira", () => {
  const inicio = source.indexOf("financeiroRoutes.get('/dashboard/financeiro/movimentacoes'");
  const fim = source.indexOf("financeiroRoutes.post('/lancamentos/despesa'", inicio);
  const route = source.slice(inicio, fim);

  assert.match(route, /UPPER\(COALESCE\(e\.status,''\)\) IN \('CONVERTIDO','CONCLUIDO'\)/);
});

test("movimentações incluem URLs documentais das origens financeiras", () => {
  const inicio = source.indexOf("financeiroRoutes.get('/dashboard/financeiro/movimentacoes'");
  const fim = source.indexOf("financeiroRoutes.post('/lancamentos/despesa'", inicio);
  const route = source.slice(inicio, fim);

  for (const campo of ["a.nota_url", "r.url_recibo", "l.comprovante_url", "relatorio_pdf_url", "rd.url_nf", "l.url_doc"]) {
    assert.ok(route.includes(campo), `a resposta deve carregar ${campo}`);
  }
  assert.match(route, /e\.anexos_json/);
  assert.match(route, /normalizarDocumentosFinanceiros\(rows\)/);
});

test("movimentações separam aeronaves dentro da pasta do mesmo cotista", () => {
  const pastas = agruparMovimentacoesFinanceiras([
    { cotista_nome: "EBL", aeronave_id: "air-550", aeronave_matricula: "550", numero_voo: "V1", valor: 10 },
    { cotista_nome: "EBL", aeronave_id: "air-550", aeronave_matricula: "550", numero_voo: "V2", valor: 20 },
    { cotista_nome: "EBL", aeronave_id: "air-pa31", aeronave_matricula: "PT-EBL", numero_voo: "V1", valor: 30 },
  ], () => "cliente");

  assert.equal(pastas.length, 1);
  assert.equal(pastas[0].quantidade, 3);
  assert.equal(pastas[0].voos.length, 3, "mantém a lista de voos esperada pelas telas existentes");
  assert.deepEqual(pastas[0].aeronaves.map(({ aeronave_id, quantidade }) => [aeronave_id, quantidade]), [
    ["air-550", 2],
    ["air-pa31", 1],
  ]);
  assert.deepEqual(pastas[0].aeronaves.map(({ voos }) => voos.map(({ numero_voo }) => numero_voo)), [
    ["V1", "V2"],
    ["V1"],
  ]);
});

test("competência mensal em numero_voo é normalizada e não duplica o mês", () => {
  const pastas = agruparMovimentacoesFinanceiras([
    { cotista_nome: "ESTANCIA BAHIA LTDA", aeronave_id: "pt-ojg", aeronave_matricula: "PT-OJG", numero_voo: "10/2026", data: "2026-10-15", valor: 10, categoria_nome: "Taxas" },
    { cotista_nome: "ESTANCIA BAHIA LTDA", aeronave_id: "pt-ojg", aeronave_matricula: "PT-OJG", numero_voo: "2026-10", data: "2026-10-01", valor: 20, categoria_nome: "Taxas" },
  ], () => "cliente");

  assert.equal(pastas[0].aeronaves[0].voos.length, 1);
  assert.equal(pastas[0].aeronaves[0].voos[0].periodo, "10/2026");
  assert.equal(pastas[0].aeronaves[0].voos[0].despesas.length, 2);
  assert.deepEqual(pastas[0].aeronaves[0].voos[0].despesas.map((despesa) => despesa.categoria_nome), ["Taxas", "Taxas"]);
});

test("consulta de movimentações retorna categoria e aeronave por rateio/cotista", () => {
  const inicio = source.indexOf("financeiroRoutes.get('/dashboard/financeiro/movimentacoes'");
  const fim = source.indexOf("financeiroRoutes.post('/lancamentos/despesa'", inicio);
  const route = source.slice(inicio, fim);

  assert.match(route, /LEFT JOIN rateio_despesas rd ON rd\.lancamento_id=COALESCE\(e\.lancamento_id,e\.id\)/);
  assert.match(route, /COALESCE\(rd\.categoria_nome,\$\{envioCategoria\}\) AS categoria_nome/);
  assert.match(route, /COALESCE\(cl2\.razao_social,hs2\.nome,ca2\.codigo_cliente/);
  assert.match(route, /rd\.valor_rateado_centavos\/100\.0 AS valor/);
  assert.match(route, /COALESCE\(\$\{rhCategoria\}, \$\{mhCategoria\}\) AS categoria_nome/);
});
