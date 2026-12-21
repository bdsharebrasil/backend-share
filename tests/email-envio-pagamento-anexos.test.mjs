import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chaveStorageDoAnexo, selecionarAnexosEnvioPagamento } from "../src/financeiro/paymentEmailAttachments.ts";
import { getShareBrasilObject } from "../src/lib/storage.ts";

const source = await readFile(new URL("../src/routes/emailsRoutes.ts", import.meta.url), "utf8");
const uploadSource = await readFile(new URL("../src/financeiro/enviosPagamentoRoutes.ts", import.meta.url), "utf8");

test("resolve anexos por UUID a partir do envio persistido no rascunho", () => {
  const anexosSalvos = JSON.stringify([
    { id: "anexo-cotista-a", url: "https://files.example/share/a.pdf", cotista_id: "cotista-a" },
    { id: "anexo-cotista-b", url: "https://files.example/share/b.pdf", cotista_id: "cotista-b" },
    { id: "anexo-compartilhado", url: "https://files.example/share/shared.pdf" },
  ]);

  assert.deepEqual(
    selecionarAnexosEnvioPagamento(anexosSalvos, ["anexo-cotista-a", "anexo-cotista-b", "anexo-compartilhado"], "cotista-a"),
    [
      { id: "anexo-cotista-a", url: "https://files.example/share/a.pdf", cotista_id: "cotista-a" },
      { id: "anexo-compartilhado", url: "https://files.example/share/shared.pdf" },
    ],
  );
});

test("mantém anexos com escopo quando o email não é individualizado por cotista", () => {
  assert.deepEqual(
    selecionarAnexosEnvioPagamento([{ id: "anexo-1", cotista_id: "cotista-a" }], ["anexo-1"], ""),
    [{ id: "anexo-1", cotista_id: "cotista-a" }],
  );
});

test("preserva o anexo cujo contrato legado usa arquivo_url", () => {
  const anexo = { id: "50b2a2ab-4908-469c-8cbb-b8d53fbabc01", arquivo_url: "nf-boletos-clients/u/arquivo.pdf" };
  assert.deepEqual(selecionarAnexosEnvioPagamento([anexo], [anexo.id], "u"), [anexo]);
  assert.match(source, /chaveStorageDoAnexo\(anexo\)/);
});

test("resolve aliases legados e objetos aninhados", () => {
  assert.equal(chaveStorageDoAnexo({ key: "nf-boletos-clients/u/key.pdf" }), "nf-boletos-clients/u/key.pdf");
  assert.equal(chaveStorageDoAnexo({ arquivo: { caminho: "nf-boletos-clients/u/nested.pdf" } }), "nf-boletos-clients/u/nested.pdf");
});

test("extrai a chave de upload da URL relativa salva com query key codificada", () => {
  assert.equal(
    chaveStorageDoAnexo({ url: "/api/financeiro/envios-pagamento/anexos/arquivo?key=nf-boletos-clients%2Fu%2Farquivo.pdf" }),
    "nf-boletos-clients/u/arquivo.pdf",
  );
});

test("prefere um alias com chave de bucket autorizada a uma URL de apresentação", () => {
  assert.equal(
    chaveStorageDoAnexo({ storage_key: "/api/financeiro/anexos/arquivo", url: "nf-boletos-clients/u/arquivo.pdf" }),
    "nf-boletos-clients/u/arquivo.pdf",
  );
});

test("o envio falha se um UUID selecionado não existir no envio ou não estiver acessível no R2", () => {
  assert.match(source, /anexo_envio_despesa_nao_encontrado/);
  assert.match(source, /anexo_envio_despesa_indisponivel/);
  assert.match(source, /(?:share\\\/)?nf-boletos-clients/);
  assert.match(source, /getShareBrasilObject\(bucket, caminho\)/);
  assert.match(source, /chaveStorageDoAnexo\(anexo\)/);
  assert.match(source, /anexo_envio_despesa_invalido/);
  assert.match(source, /attachments: \[\.\.\.logoInline, \.\.\.anexos\]/);
  assert.match(source, /JSON\.stringify\(anexosDetalhes\), anexos\.length/);
});

test("novos uploads usam a raiz do bucket share, sem repetir o prefixo share/", () => {
  assert.match(uploadSource, /const key = `nf-boletos-clients\/\$\{userId\}\//);
  assert.match(uploadSource, /getShareBrasilObject\(bucket, key\)/);
});

test("uma chave antiga share/nf-boletos-clients é resolvida após migração para a raiz", async () => {
  const tentativas = [];
  const objetoRaiz = { key: "nf-boletos-clients/u/arquivo.pdf" };
  const bucket = {
    async get(key) {
      tentativas.push(key);
      return key === objetoRaiz.key ? objetoRaiz : null;
    },
  };

  const objeto = await getShareBrasilObject(bucket, `share/${objetoRaiz.key}`);

  assert.equal(objeto, objetoRaiz);
  assert.deepEqual(tentativas, [`share/${objetoRaiz.key}`, objetoRaiz.key]);
});

test("uma chave legada ainda é usada quando o objeto continua no caminho original", async () => {
  const chave = "share/nf-boletos-clients/u/arquivo.pdf";
  const objetoLegado = { key: chave };
  const tentativas = [];
  const bucket = {
    async get(key) {
      tentativas.push(key);
      return key === chave ? objetoLegado : null;
    },
  };

  assert.equal(await getShareBrasilObject(bucket, chave), objetoLegado);
  assert.deepEqual(tentativas, [chave]);
});
