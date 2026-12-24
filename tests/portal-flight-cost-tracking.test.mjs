import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/routes/portalRoutes.ts', import.meta.url), 'utf8');

test('simulador de voo possui POST autenticado e calcula custo completo com dados reais de rota/aeronave', () => {
  assert.match(source, /portalRoutes\.post\('\/api\/portal\/simulador\/voo'/);
  assert.match(source, /a\.id = \?1 AND \(ca\.cliente_id = \?2 OR ca\.socio_id = \?3\)/);
  assert.doesNotMatch(source, /ca\.id = \(SELECT cotista_id FROM user_cliente WHERE id = \?\d+ LIMIT 1\)/);
  assert.match(source, /haversineKm\(origemCoord\.lat, origemCoord\.lon, destinoCoord\.lat, destinoCoord\.lon\) \/ 1\.852/);
  assert.match(source, /const distanciaRotaNm = distanciaNm \* 1\.05/);
  assert.match(source, /const tempoHoras = distanciaRotaNm \/ velocidade \+ 0\.15/);
  assert.match(source, /const trechos = idaVolta \? 2 : 1/);
  assert.match(source, /const combustivel = Math\.round\(consumo \* tempoHoras \* precoMedio \* 100\) \* trechos/);
  assert.match(source, /manutencao_reservas_centavos/);
  assert.match(source, /aviso: custosCompletos \? null : 'estimativa parcial'/);
  assert.match(source, /\^\[A-Z0-9\]\{4\}\$/);
  assert.match(source, /if \(!String\(aircraft\.tipo_aeronave \|\| ''\)\.trim\(\)\) return null/);
  assert.match(source, /abastecimentos_historico_12m/);
  assert.match(source, /preco_combustivel_indisponivel/);
});

test('rastreio limita acesso à aeronave vinculada e não retorna posição para outro cotista', () => {
  assert.match(source, /portalRoutes\.get\('\/api\/portal\/aeronave\/:aeronaveId\/rastreio'/);
  assert.match(source, /a\.id = \?1 AND \(ca\.cliente_id = \?2 OR ca\.socio_id = \?3\)[\s\S]*?\.bind\(aeronaveId, user\.cliente_id, user\.socio_id\)/);
  assert.match(source, /Cache-Control', 'private, no-store, no-cache, must-revalidate'/);
  assert.match(source, /if \(!isOwnFlight\) return c\.json\(\{ status: 'em_voo' \}\)/);
  assert.match(source, /return c\.json\(\{ status: 'em_voo', posicao: \{/);
  assert.match(source, /status: 'sem_voo'/);
  assert.doesNotMatch(source, /return c\.json\(\{[^\n]*rastreio: position/);
});

test('rastreio do portal usa status operacional da jornada e confirma voo aprovado com ADS-B recente', () => {
  assert.match(source, /statusAgendamentoComJornadaSql\(await jornadaOperacionalDisponivel\(c\.env\.SHARE_DB\)\)/);
  assert.match(source, /status IN \('decolado', 'em_voo', 'em voo', 'em_rota', 'em rota'\)/);
  assert.match(source, /status = 'aprovada'[\s\S]*datetime\('now', '-6 hours'\)[\s\S]*datetime\('now', '\+2 hours'\)/);
  assert.match(source, /!position\.no_solo && position\.visto_ha_s !== null && position\.visto_ha_s <= 30/);
});
