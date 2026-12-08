import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const worker = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8');
const migration = await readFile(new URL('../migrations/20261208_colaborador_holerite_ciencias.sql', import.meta.url), 'utf8');
const routeStart = worker.indexOf("app.post('/api/colaborador/folha-pagamento/ciencia'");
const routeEnd = worker.indexOf("app.get('/api/colaborador/perfil'", routeStart);
const route = worker.slice(routeStart, routeEnd);
const listStart = worker.indexOf("app.get('/api/colaborador/folha-pagamento'");
const listEnd = worker.indexOf("app.get('/api/colaborador/folha-pagamento/anexos'", listStart);
const listRoute = worker.slice(listStart, listEnd);

test('ciência eletrônica exige sessão autenticada e chave holerite própria da competência', () => {
  assert.notEqual(routeStart, -1);
  assert.match(route, /authenticatedColaborador\(c\)/);
  assert.match(route, /match\[4\] !== colaborador\.id/);
  assert.match(route, /Number\(match\[2\]\) !== ano/);
  assert.match(route, /Number\(match\[3\]\) !== mes/);
  assert.match(route, /WHERE user_id = \?1 AND competencia_ano = \?2 AND competencia_mes = \?3/);
  assert.match(route, /pertenceAoColaborador/);
});

test('ciência registra hash, termo, instante e metadados de auditoria em operação idempotente', () => {
  assert.match(route, /crypto\.subtle\.digest\('SHA-256'/);
  assert.match(route, /INSERT OR IGNORE INTO colaborador_holerite_ciencias/);
  assert.match(route, /documento_sha256/);
  assert.match(route, /termoVersao/);
  assert.match(route, /CF-Connecting-IP/);
  assert.match(route, /User-Agent/);
  assert.match(route, /não constitui declaração de quitação nem comprova depósito do salário/);
});

test('listagem do perfil devolve rubricas, comprovantes e ciência associada ao arquivo', () => {
  assert.match(listRoute, /comprovantes_json/);
  assert.match(listRoute, /holerite_key/);
  assert.match(listRoute, /cienciasPorArquivo/);
  assert.match(listRoute, /documento_sha256/);
});

test('migration protege a trilha de ciência contra edição e exclusão', () => {
  assert.match(migration, /UNIQUE \(user_id, documento_key, documento_sha256\)/);
  assert.match(migration, /BEFORE UPDATE ON colaborador_holerite_ciencias/);
  assert.match(migration, /BEFORE DELETE ON colaborador_holerite_ciencias/);
});
