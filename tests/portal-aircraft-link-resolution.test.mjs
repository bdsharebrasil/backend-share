import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const portalRoutes = await readFile(new URL('../src/routes/portalRoutes.ts', import.meta.url), 'utf8');
const extrasRoutes = await readFile(new URL('../src/routes/portalClienteExtrasRoutes.ts', import.meta.url), 'utf8');

const selectedAircraftLookup = /a\.id = \?1 AND \(ca\.cliente_id = \?2 OR ca\.socio_id = \?3\)/;

test('rotas da aeronave selecionada autorizam pelo cliente/sócio autenticado e aeronave', () => {
  assert.ok((portalRoutes.match(new RegExp(selectedAircraftLookup.source, 'g')) || []).length >= 3,
    'dashboard, custos e simulador devem resolver a participação pela aeronave solicitada');
  assert.match(portalRoutes, /portalRoutes\.get\('\/api\/portal\/aeronave\/:aeronaveId\/rastreio'[\s\S]*?a\.id = \?1 AND \(ca\.cliente_id = \?2 OR ca\.socio_id = \?3\)[\s\S]*?\.bind\(aeronaveId, user\.cliente_id, user\.socio_id\)/);
  assert.doesNotMatch(portalRoutes, /ca\.id = \(SELECT cotista_id FROM user_cliente WHERE id = \?\d+ LIMIT 1\)/,
    'nenhuma rota de aeronave selecionada deve impor o cotista_id fixo da sessão');
});

test('balanço do cliente resolve o cotista_aeronave por cliente_id e aeronave_id', () => {
  assert.match(extrasRoutes, /SELECT ca\.id, ca\.aeronave_id FROM cotista_aeronave ca\s+WHERE ca\.cliente_id = \?1 AND ca\.aeronave_id = \?2 LIMIT 1/);
  assert.match(extrasRoutes, /\.bind\(user\.cliente_id, aeronaveSolicitada\)/);
  assert.match(extrasRoutes, /if \(!vinculo\?\.id \|\| !vinculo\.aeronave_id\) return c\.json\(\{ error: 'aeronave_nao_vinculada' \}, 404\)/);
});
