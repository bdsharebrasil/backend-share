import test from "node:test";
import assert from "node:assert/strict";
import { calcularRateioDiretoRelatorio, resumoFinanceiroRelatorio, registrarDespesaDiretaRelatorioViagem, sincronizarRelatorioViagemFinanceiro } from "../src/relatorioFinanceiro.ts";

const columns = [
  "id", "aeronave_id", "holding_id", "socio_id", "colaborador_id", "data_emissao", "data_vencimento", "data_pagamento",
  "descricao", "descricao_despesa", "fornecedor_nome", "numero_doc", "numero_voo", "url_doc", "cotista_aeronave_id",
  "cliente_id", "categoria_share_id", "categoria_cliente_id", "categoria_nome", "grupo_categoria", "subcategoria_1", "subcategoria_2", "subcategoria_3", "subcategoria_4", "status", "fluxo", "tipo_caixa", "valor_centavos", "pago_por",
  "pago_diretamente", "reembolsavel", "reembolso_quitado", "forma_pagamento", "observacoes", "criado_por", "origem_tipo",
  "origem_id", "idempotency_key", "lancamento_id", "lancamentos_id", "cotista_id", "movimentos_id", "movimento_id",
  "movimento_holding_id", "favorecido", "tripulante_id", "categoria_id", "percentual_sociedade", "percentual_uso", "valor_total_centavos",
  "valor_rateado_centavos", "valor_pago_real_centavos", "tipo_rateio", "periodicidade", "escopo_financeiro", "documento_numero",
];

function fakeDb(kind = "CLIENTE", existingData = null) {
  const db = {
    batched: [],
    executed: [],
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) {
          this.values = values;
          return this;
        },
        async first() {
          if (sql.includes("SELECT id AS holding_id FROM holdings")) return kind === "HOLDING" && this.values[0] === "holding-1" ? { holding_id: "holding-1" } : null;
          if (sql.includes("SELECT holding_id FROM hold_socios")) return { holding_id: "holding-1" };
          if (sql.includes("SELECT id, nome, subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4")) return { id: "b4016b98-7b4c-4f18-9f8d-d7b03cd4d300", nome: "DESPESAS DE VIAGEM", subcategoria_1: null, subcategoria_2: "RELATORIO DE VIAGEM", subcategoria_3: null, subcategoria_4: null };
          if (sql.includes("SELECT id FROM cliente WHERE")) return { id: "cliente-1" };
          if (sql.includes("SELECT user_id FROM tripulacao")) return { user_id: "colaborador-1" };
          if (existingData && sql.includes("SELECT id, status FROM contas_apagar")) return existingData.payable || null;
          if (existingData && sql.includes("idempotency_key = ?2")) return { id: existingData.costId };
          if (existingData && sql.includes("SELECT data_emissao FROM lancamentos")) return { data_emissao: "2026-10-10" };
          return null;
        },
        async all() {
          if (sql.includes("pragma_table_info")) return { results: columns.map((name) => ({ name })) };
          if (existingData && sql.includes("FROM financeiro_vinculos")) return { results: existingData.links };
          if (existingData && sql.includes("FROM rateio_despesas r")) return { results: existingData.rateios };
          if (sql.includes("FROM cotista_aeronave ca") && sql.includes("INNER JOIN hold_socios")) {
            return kind === "HOLDING" ? { results: [
              { id: "cotista-aeronave-1", socio_id: "socio-1", holding_id: "holding-1", percentual_sociedade: 60, nome: "Sócio 1" },
              { id: "cotista-aeronave-2", socio_id: "socio-2", holding_id: "holding-1", percentual_sociedade: 40, nome: "Sócio 2" },
            ] } : { results: [] };
          }
          if (sql.includes("FROM cotista_aeronave ca")) {
            return { results: [{ id: "cotista-aeronave-1", socio_id: null, holding_id: null, percentual_sociedade: 40, nome: "Cotista" }] };
          }
          return { results: [] };
        },
        async run() {
          db.executed.push(this);
          return { success: true, meta: { changes: 0 } };
        },
      };
      return statement;
    },
    async batch(statements) {
      this.batched.push(...statements);
      return [];
    },
  };
  return db;
}

function insertedRows(db, table) {
  return db.batched
    .filter((statement) => statement.sql.startsWith(`INSERT INTO ${table} `))
    .map((statement) => {
      const match = statement.sql.match(/INSERT INTO \w+ \((.*?)\) VALUES/);
      assert.ok(match, `esperava um INSERT, recebeu: ${statement.sql}`);
      const names = match[1].split(", ");
      return Object.fromEntries(names.map((name, index) => [name, statement.values[index]]));
    });
}

function report(overrides = {}) {
  return {
    id: "relatorio-1",
    reembolso_caixa_share: 1,
    status: "aprovado",
    numero_relatorio: "REL-001/26",
    data_inicio: "2026-10-10",
    data_fim: "2026-10-10",
    aeronave_id: "aeronave-1",
    cliente_id: "cliente-1",
    tripulacao_id: "tripulante-1",
    nome_tripulante: "Tripulante 1",
    despesas: [
      { valor: 50, pago_por: "sharebrasil" },
      { valor: 25, pago_por: "tripulante_1" },
      { valor: 10, pago_por: "cliente" },
    ],
    ...overrides,
  };
}

test("relatório de cotista direto cria um rateio único pelo total sem perder os reembolsos por pagador", async () => {
  const db = fakeDb();
  await sincronizarRelatorioViagemFinanceiro(db, report({ pdf_path: "https://example.test/relatorio.pdf" }), "usuario-1");

  const lancamentos = insertedRows(db, "lancamentos");
  const lancamentoReembolso = lancamentos.find((row) => row.idempotency_key === "RELATORIO_DESPESA_VIAGEM:relatorio-1:tripulante_1");
  const lancamentoCusto = lancamentos.find((row) => row.idempotency_key === "RELATORIO_DESPESA_VIAGEM:relatorio-1:CUSTO_INTEGRAL");
  assert.equal(lancamentos.length, 2);
  assert.equal(lancamentoReembolso?.categoria_nome, "RELATORIO DE VIAGEM");
  assert.equal(lancamentoReembolso?.categoria_share_id, "64fb90ae-dc29-4468-a2b3-1578f5c9bd06");
  assert.equal(lancamentoReembolso?.grupo_categoria, "DESPESAS REEMBOLSÁVEIS");
  assert.equal(lancamentoCusto?.grupo_categoria, "DESPESAS DE VIAGEM");
  assert.equal(lancamentoReembolso?.valor_centavos, 2500);
  assert.equal(lancamentoReembolso?.escopo_financeiro, "CAIXA_SHARE");
  assert.equal(lancamentoCusto?.categoria_nome, "DESPESAS DE VIAGEM");
  assert.equal(lancamentoCusto?.categoria_cliente_id, "b4016b98-7b4c-4f18-9f8d-d7b03cd4d300");
  assert.equal(lancamentoCusto?.subcategoria_1, null);
  assert.equal(lancamentoCusto?.subcategoria_2, "RELATORIO DE VIAGEM");
  assert.equal(lancamentoCusto?.valor_centavos, 8500);
  assert.equal(lancamentoCusto?.origem_tipo, "RELATORIO_DESPESA_VIAGEM");
  assert.equal(lancamentoCusto?.origem_id, "relatorio-1");
  assert.equal(lancamentoCusto?.data_emissao, "2026-10-10");
  assert.notEqual(lancamentoCusto?.idempotency_key, lancamentoReembolso?.idempotency_key);

  const recebiveis = insertedRows(db, "contas_areceber");
  assert.equal(recebiveis.length, 1);
  assert.equal(recebiveis[0].categoria_id, "a7555994-103d-4739-96a5-001c3bec1424");
  assert.equal(recebiveis[0].categoria_nome, "REEMBOLSO RELATORIO DE DESPESA DE VIAGENS recebido");
  assert.equal(recebiveis[0].valor_centavos, 7500);
  assert.equal(recebiveis[0].lancamentos_id, null);
  assert.equal(recebiveis[0].origem_id, "relatorio-1");
  assert.equal(recebiveis[0].idempotency_key, "RELATORIO_DESPESA_VIAGEM:relatorio-1:CONTA_RECEBER");
  const contasPagar = insertedRows(db, "contas_apagar");
  assert.equal(contasPagar.length, 1);
  assert.equal(contasPagar[0].escopo_financeiro, "CAIXA_SHARE");

  const rateios = insertedRows(db, "rateio_despesas");
  assert.equal(rateios.length, 1);
  assert.equal(rateios[0].valor_total_centavos, 8500);
  assert.equal(rateios[0].valor_rateado_centavos, 8500);
  assert.equal(rateios[0].percentual_uso, 100);
  assert.equal(rateios[0].lancamento_id, lancamentoCusto?.id);
  assert.equal(rateios[0].categoria_nome, "DESPESAS DE VIAGEM");
  assert.equal(rateios[0].categoria_id, "b4016b98-7b4c-4f18-9f8d-d7b03cd4d300");
  assert.equal(rateios[0].subcategoria_1, null);
  assert.equal(rateios[0].subcategoria_2, "RELATORIO DE VIAGEM");
  assert.equal(rateios[0].valor_pago_real_centavos, 1000);
  assert.equal(rateios[0].pago_por, "cotista-aeronave-1");
  assert.equal(rateios[0].pago_diretamente, 0, "pagamento parcial não marca o rateio todo como pago diretamente");
  assert.equal(rateios[0].numero_doc, "REL-001/26");
  assert.equal(rateios[0].documento_numero, "REL-001/26");
  assert.equal(rateios[0].url_doc, "https://example.test/relatorio.pdf");
  assert.equal(rateios[0].origem_tipo, "RELATORIO_DESPESA_VIAGEM");
});

test("data de emissão do custo integral segue a data inicial do relatório, não a aprovação", async () => {
  const db = fakeDb();
  await sincronizarRelatorioViagemFinanceiro(db, report({
    data_inicio: "2026-10-04",
    aprovado_tripulante_1_em: "2026-10-13T20:00:00.000Z",
  }), "usuario-1");

  const custo = insertedRows(db, "lancamentos")
    .find((row) => row.idempotency_key === "RELATORIO_DESPESA_VIAGEM:relatorio-1:CUSTO_INTEGRAL");
  assert.equal(custo?.data_emissao, "2026-10-04");
});

test("custo integral exige uma data_inicio com formato de data", async () => {
  await assert.rejects(
    () => sincronizarRelatorioViagemFinanceiro(fakeDb(), report({ data_inicio: "" }), "usuario-1"),
    { message: "data_inicio_obrigatoria_para_custo_integral" },
  );
});

test("relatório de R$ 147,50 registra R$ 100,00 pagos diretamente e mantém R$ 47,50 a receber", async () => {
  const db = fakeDb();
  await sincronizarRelatorioViagemFinanceiro(db, report({
    despesas: [
      { valor: 100, pago_por: "cliente" },
      { valor: 47.5, pago_por: "tripulante_1" },
    ],
  }), "usuario-1");

  const lancamentos = insertedRows(db, "lancamentos");
  const custo = lancamentos.find((row) => row.idempotency_key === "RELATORIO_DESPESA_VIAGEM:relatorio-1:CUSTO_INTEGRAL");
  const reembolso = lancamentos.find((row) => row.idempotency_key === "RELATORIO_DESPESA_VIAGEM:relatorio-1:tripulante_1");
  const rateio = insertedRows(db, "rateio_despesas")[0];
  const recebivel = insertedRows(db, "contas_areceber")[0];

  assert.equal(custo?.valor_centavos, 14750);
  assert.equal(rateio.lancamento_id, custo?.id);
  assert.equal(rateio.valor_rateado_centavos, 14750);
  assert.equal(rateio.valor_pago_real_centavos, 10000);
  assert.equal(rateio.pago_diretamente, 0);
  assert.equal(rateio.status, "EM_ABERTO");
  assert.equal(reembolso?.valor_centavos, 4750);
  assert.equal(reembolso?.escopo_financeiro, "CAIXA_SHARE");
  assert.equal(recebivel.valor_centavos, 4750);
});

test("REL-WAT-004/26 cobra somente R$ 256 após excluir R$ 334 pagos pelo cliente", async () => {
  const relatorio = report({
    numero_relatorio: "REL-WAT-004/26 PR-MDL",
    despesas: [
      { valor: 66, pago_por: "tripulante_1" },
      { valor: 68, pago_por: "tripulante_1" },
      { valor: 5, pago_por: "tripulante_1" },
      { valor: 117, pago_por: "tripulante_1" },
      { valor: 334, pago_por: "Cliente" },
    ],
  });
  const resumo = resumoFinanceiroRelatorio(relatorio);
  assert.equal(resumo.custoCentavos, 59000);
  assert.equal(resumo.pagoPeloCotistaCentavos, 33400);
  assert.equal(resumo.aPagarCentavos, 25600);

  const db = fakeDb();
  await sincronizarRelatorioViagemFinanceiro(db, relatorio, "usuario-1");
  const recebivel = insertedRows(db, "contas_areceber")[0];
  assert.equal(recebivel.valor_centavos, 25600);
});

test("repetir a sincronização atualiza custo e rateios sem trocar suas identidades", async () => {
  const db = fakeDb("CLIENTE", {
    costId: "custo-pai-existente",
    links: [
      { destino_tipo: "LANCAMENTO", destino_id: "custo-pai-existente" },
      { destino_tipo: "RATEIO_DESPESAS", destino_id: "rateio-existente" },
      { destino_tipo: "CONTA_PAGAR", destino_id: "conta-pagar-existente" },
    ],
    payable: { id: "conta-pagar-existente", status: "EM_ABERTO" },
    rateios: [{
      id: "rateio-existente", cotista_id: "cotista-aeronave-1", status: "EM_ABERTO",
      pago_diretamente: 0, valor_pago_real_centavos: 0, pago_por: null,
    }],
  });
  await sincronizarRelatorioViagemFinanceiro(db, report({
    data_inicio: "2026-10-04",
    aprovado_tripulante_1_em: "2026-10-13T20:00:00.000Z",
    pdf_path: "https://example.test/relatorio.pdf",
    despesas: [{ valor: 147.5, pago_por: "tripulante_1" }],
  }), "usuario-1");

  const reparoCategoria = db.executed.find((stmt) => stmt.sql.includes("UPDATE lancamentos SET valor_centavos"));
  assert.ok(reparoCategoria);
  assert.match(reparoCategoria.sql, /categoria_share_id = \?, categoria_nome = \?, grupo_categoria = \?/);
  assert.deepEqual(reparoCategoria.values.slice(-4, -1), ["64fb90ae-dc29-4468-a2b3-1578f5c9bd06", "RELATORIO DE VIAGEM", "DESPESAS REEMBOLSÁVEIS"]);
  assert.doesNotMatch(reparoCategoria.sql, /(?:status|data_pagamento|comprovante_url) =/);
  const updates = db.batched.filter((statement) => statement.sql.startsWith("UPDATE rateio_despesas SET"));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].values.at(-1), "rateio-existente");
  assert.equal(updates[0].values[0], "custo-pai-existente");
  assert.match(updates[0].sql, /numero_doc = \?, documento_numero = \?, url_doc = \?, origem_tipo = \?/);
  assert.deepEqual(updates[0].values.slice(-5, -1), ["REL-001/26", "REL-001/26", "https://example.test/relatorio.pdf", "RELATORIO_DESPESA_VIAGEM"]);
  const contaPagarAtualizada = db.batched.find((statement) => statement.sql.startsWith("UPDATE contas_apagar SET"));
  assert.ok(contaPagarAtualizada, "a conta a pagar existente deve ser atualizada");
  assert.match(contaPagarAtualizada.sql, /escopo_financeiro = 'CAIXA_SHARE'/);
  const custoAtualizado = db.batched.find((statement) => statement.sql.includes("escopo_financeiro = 'FINANCEIRO' WHERE id = ?"));
  assert.ok(custoAtualizado, "o lançamento de custo integral existente deve ser atualizado");
  assert.equal(custoAtualizado.values[3], "2026-10-04");
  assert.equal(insertedRows(db, "rateio_despesas").length, 0);
  assert.equal(insertedRows(db, "lancamentos").length, 0);
});

test("aprovação de holding gera somente o saldo a pagar a cada tripulante no Caixa Holding", async () => {
  for (const reembolso of [0, 1]) {
    const db = fakeDb("HOLDING");
    const relatorio = report({ socio_id: "socio-1", cliente_id: "holding-1", reembolso_caixa_share: reembolso,
      tripulante_id_2: "tripulante-2", nome_tripulante_2: "Copiloto",
      despesas: [...report().despesas, { valor: 12.50, pago_por: "tripulante_2" }],
    });
    await sincronizarRelatorioViagemFinanceiro(db, relatorio, "usuario-1");
    const movimentos = insertedRows(db, "movimentos_holding");
    assert.deepEqual(movimentos.map(m => [m.holding_id, m.tipo_caixa, m.fluxo, m.status, m.valor_centavos, m.fornecedor_nome]), [
      ["holding-1", "HOLD", "SAIDA", "EM_ABERTO", 2500, "Tripulante 1"],
      ["holding-1", "HOLD", "SAIDA", "EM_ABERTO", 1250, "Copiloto"],
    ]);
    for (const tabela of ["rateio_hold", "lancamentos", "contas_apagar", "contas_areceber"]) assert.deepEqual(insertedRows(db, tabela), []);
    assert.ok(db.batched.filter(s => s.sql.startsWith("INSERT INTO movimentos_holding")).every(s => s.sql.endsWith("ON CONFLICT(id) DO NOTHING")));
  }
});

test("holding inteira sem desembolso do tripulante não gera movimentos", async () => {
  const db = fakeDb("HOLDING");
  await sincronizarRelatorioViagemFinanceiro(db, report({ cliente_id: "holding-1", despesas: [{ valor: 10.01, pago_por: "sharebrasil" }] }), "usuario-1");
  assert.deepEqual(db.batched, []);
});

test("cliente direto mantém despesa no envio", async () => {
  const db = fakeDb();
  const relatorio = report({ reembolso_caixa_share: 0 });
  await sincronizarRelatorioViagemFinanceiro(db, relatorio, "usuario-1");
  assert.equal(db.batched.length, 0);
  await registrarDespesaDiretaRelatorioViagem(db, relatorio, "usuario-1", {
    vencimento: "2026-11-30", periodicidade: "EVENTUAL", tipoRateio: "VARIAVEL_POR_VOO", emailId: "email-1",
  });
  const [despesa] = insertedRows(db, "lancamentos");
  assert.equal(despesa.valor_centavos, 8500);
  assert.equal(despesa.tipo_caixa, "CLIENTE");
  assert.equal(insertedRows(db, "contas_apagar").length, 0);
  assert.equal(insertedRows(db, "contas_areceber").length, 0);
});

test("relatório sem pagador definido não lança no Caixa Share", async () => {
  assert.deepEqual(await sincronizarRelatorioViagemFinanceiro(fakeDb(), report({ reembolso_caixa_share: null }), "usuario-1"), {
    idempotent: true, destinos: [],
  });
});

test("pagamento direto discrimina saldos e despesa adiantada pela Share", () => {
  const resumo = resumoFinanceiroRelatorio(report({ reembolso_caixa_share: 0 }));
  assert.equal(resumo.custoCentavos, 8500);
  assert.equal(resumo.pagoPeloCotistaCentavos, 1000);
  assert.deepEqual(resumo.favorecidos, [
    { favorecido: "Tripulante 1", centavos: 2500 },
    { favorecido: "Share Brasil", centavos: 5000 },
  ]);
});

test("rateio por voo e por hora usam as bases confirmadas, com centavos exatos", () => {
  const cotistas = ["a", "b"].map(id => ({ id, nome: id, socio_id: null, holding_id: null, percentual_sociedade: 50 }));
  const valores = (tipo, bases, exclusivo = false) => calcularRateioDiretoRelatorio(100001, cotistas[0], cotistas, tipo, exclusivo, bases)
    .map(linha => linha.valor_rateado_centavos);
  assert.deepEqual(valores("FIXO", {}), [50001, 50000]);
  assert.deepEqual(valores("VARIAVEL_POR_VOO", { a: 6, b: 4 }), [60001, 40000]);
  assert.deepEqual(valores("VARIAVEL_POR_HORA", { a: 1.5, b: 2.5 }), [37500, 62501]);
  assert.deepEqual(valores("VARIAVEL_POR_USO", { a: 50, b: 50 }), [50001, 50000]);
  assert.deepEqual(valores("VOO_EMPRESTIMO", { a: 80, b: 20 }), [80001, 20000]);
  assert.deepEqual(valores("VARIAVEL_POR_VOO", {}, true), [100001]);
  assert.throws(() => valores("VARIAVEL_POR_VOO", {}), /base_rateio_incompleta/);
  assert.throws(() => valores("VOO_EMPRESTIMO", { a: 60 }), /base_rateio_incompleta/);
  assert.throws(() => valores("VARIAVEL_POR_USO", { a: 50, b: 49 }), /base_rateio_incompleta/);
  assert.throws(() => valores("VARIAVEL_POR_HORA", { terceiro: 4 }), /cotista_inelegivel/);
});
