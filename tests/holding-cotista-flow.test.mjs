import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("../src/worker.ts", import.meta.url), "utf8");
const frontend = await readFile(new URL("../../frontend/src/pages/GerenciarCotistas.tsx", import.meta.url), "utf8");
const api = await readFile(new URL("../../frontend/src/lib/colaborador-api.ts", import.meta.url), "utf8");

function blocoDaRota(path) {
  const start = worker.indexOf(`app.post('${path}',`);
  assert.notEqual(start, -1, `rota ausente: ${path}`);
  const end = worker.indexOf(`\napp.`, start + 1);
  return worker.slice(start, end < 0 ? worker.length : end);
}

test("primeiro sócio pode informar a aeronave quando a holding ainda não tem vínculo", () => {
  const rota = blocoDaRota("/api/sharebrasil/holdings/:id/socios");
  assert.match(rota, /const aeronaveInformada = String\(body\.aeronave_id \|\| ''\)\.trim\(\)/);
  assert.match(rota, /if \(!aeronaveInformada && !aeronavesHolding\.results\?\.length\)/);
  assert.match(rota, /const aeronaveId = aeronaveInformada \|\| aeronavesHolding\.results\[0\]\.aeronave_id/);
  assert.match(rota, /await c\.env\.SHARE_DB\.batch\(\[/);
});

test("vínculo de holding não grava o ID da holding como cliente e distribui pelos sócios existentes", () => {
  const rota = blocoDaRota("/api/sharebrasil/holdings/:id/aeronave");
  assert.match(rota, /JOIN hold_socios hs ON hs\.id = ca\.socio_id/);
  assert.match(rota, /percentual \* Number\(item\.percentual_sociedade\) \/ totalBase/);
  assert.match(rota, /INSERT INTO cotista_aeronave \(id, socio_id, aeronave_id, percentual_sociedade, status\)/);
  assert.doesNotMatch(rota, /INSERT INTO cotista_aeronave \([^)]*cliente_id/);
});

test("frontend roteia holdings ao endpoint próprio e solicita aeronave para o primeiro sócio", () => {
  assert.match(api, /function vincularAeronaveHolding\(holdingId/);
  assert.match(frontend, /if \(aberto && ehHolding\)\s*await vincularAeronaveHolding/);
  assert.match(frontend, /const primeiroSocio = sociosDoCotista\.length === 0/);
  assert.match(frontend, /\{\s*aeronave_id: aeronaveId\s*\}/);
});
