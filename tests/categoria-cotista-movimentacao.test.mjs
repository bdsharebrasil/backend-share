import assert from "node:assert/strict";
import test from "node:test";
import { criarClassificadorCategoriaCotista } from "../src/financeiro/categoriaCotistaMovimentacao.ts";

test("classifica sócios hold e holdings pelos nomes do cadastro, sem diferenciar caixa e acentos", () => {
  const classificar = criarClassificadorCategoriaCotista(
    ["Armando", "Dejalmo", "Guavira"],
    ["Holding Azul"],
  );

  assert.equal(classificar("ARMANDO"), "socio_hold");
  assert.equal(classificar("Déjalmo"), "socio_hold");
  assert.equal(classificar("GUAVIRA"), "socio_hold");
  assert.equal(classificar("HOLDING AZUL"), "holding");
  assert.equal(classificar("Cliente Exemplo"), "cliente");
});

test("classifica nomes agregados somente quando todos pertencem à mesma categoria", () => {
  const classificar = criarClassificadorCategoriaCotista(
    ["Armando", "Dejalmo"],
    [],
  );

  assert.equal(classificar("Armando, Dejalmo"), "socio_hold");
  assert.equal(classificar("Armando, Cliente Exemplo"), "cliente");
});
