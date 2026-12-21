import assert from "node:assert/strict";
import test from "node:test";
import { normalizarDocumentosFinanceiros } from "../src/financeiro/documentosUrl.ts";

test("movimentações convertem chaves de armazenamento em rotas autenticadas", () => {
  const [linha] = normalizarDocumentosFinanceiros([{
    url_nf: "share/lancamento/lancamento-1/nf-123.pdf",
    url_boleto: "share/nf-boletos-clients/boleto-123.pdf",
    anexos_json: JSON.stringify([
      { nome: "Nota", url: "share/lancamento/lancamento-1/nf-123.pdf" },
      { nome: "Recibo", url: "/api/financeiro/recibos/anexos/recibo-1/arquivo" },
    ]),
  }]);

  assert.equal(
    linha.url_nf,
    "/api/financeiro/notas-saida/anexos/legacy/arquivo?key=share%2Flancamento%2Flancamento-1%2Fnf-123.pdf",
  );
  assert.equal(
    linha.url_boleto,
    "/api/financeiro/envios-pagamento/anexos/arquivo?key=share%2Fnf-boletos-clients%2Fboleto-123.pdf",
  );
  assert.deepEqual(JSON.parse(String(linha.anexos_json)), [
    { nome: "Nota", url: linha.url_nf },
    { nome: "Recibo", url: "/api/financeiro/recibos/anexos/recibo-1/arquivo" },
  ]);
});
