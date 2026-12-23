import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const ler = (p) => readFile(new URL('../' + p, import.meta.url), 'utf8');
const compilar = (s) =>
  ts.transpileModule(s, { compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.ESNext } }).outputText;

function funcoes(codigo, nomes, deps = {}) {
  const texto = compilar(codigo).replace(/\bexport /g, '');
  return Function(...Object.keys(deps), texto + ';return {' + nomes.join(',') + '}')(...Object.values(deps));
}

function handler(source, method, path, deps) {
  const ast = ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true);
  let encontrado;
  const visitar = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === method &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === path
    )
      encontrado = node.arguments.at(-1);
    ts.forEachChild(node, visitar);
  };
  visitar(ast);
  assert.ok(encontrado, `Handler ausente: ${path}`);
  return Function(...Object.keys(deps), compilar('const executar = ' + encontrado.getText(ast)) + ';return executar')(
    ...Object.values(deps),
  );
}

const ais = await ler('src/routes/aiswebRoutes.ts');
const astAis = ts.createSourceFile('ais.ts', ais, ts.ScriptTarget.Latest, true);
const nomes = ['metarNumber', 'decodeMetar', 'normalizeMet'];
const normalizadores = funcoes(
  astAis.statements
    .filter((n) => ts.isFunctionDeclaration(n) && [...nomes, 'chaveRedemet'].includes(n.name?.text))
    .map((n) => n.getText(astAis))
    .join('\n'),
  [...nomes, 'chaveRedemet'],
  { log: { debug() {}, warn() {}, error() {} } },
);
const { codigoAerodromoValido } = funcoes(await ler('src/lib/aerodromo.ts'), ['codigoAerodromoValido']);

const contexto = ({ params = {}, query = {}, env = {} } = {}) => ({
  req: { param: (k) => params[k], query: (k) => query[k] },
  env,
  json: (body, status = 200) => ({ body, status }),
  header: () => {},
});

function montarDeps(extra = {}) {
  return {
    codigoAerodromoValido,
    ...normalizadores,
    chaveRedemet: normalizadores.chaveRedemet,
    requireAiswebRateLimit: async () => true,
    cachedFetch: async (_c, _key, _ttl, fn) => fn(),
    fetchAisweb: async () => ({
      metar: { loc: 'SBBR', metar: 'METAR SBBR 231200Z 14008KT 9999 SCT030 26/20 Q1015=' },
      taf: 'TAF SBBR 231100Z 2312/2418 14008KT 9999 SCT030=',
    }),
    fetchRedemetWeather: async () => {
      throw new Error('REDMET não configurada no teste base');
    },
    fetchRedemetSigmets: async () => [],
    fetchRedemetSigwx: async () => ({ imagemInferior: null, imagemSuperior: null }),
    fetchRedemetRadar: async () => ({ tipo: 'maxcappi', frames: [] }),
    REDEMET_RADAR_TIPOS: ['maxcappi', '10km', '07km', '05km', '03km'],
    log: { warn() {}, error() {}, debug() {} },
    ...extra,
  };
}

test('weather usa REDMET quando a chave está presente e mantém o contrato', async () => {
  const weather = handler(ais, 'get', '/api/weather/:icao', montarDeps({
    fetchRedemetWeather: async (key, icao) => {
      assert.equal(key, 'chave-redemet-teste');
      assert.equal(icao, 'SBBR');
      return {
        icao,
        metar: 'METAR SBBR 231200Z 14008KT 9999 SCT030 26/20 Q1015=',
        taf: 'TAF SBBR 231100Z 2312/2418 14008KT 9999 SCT030=',
        observedAt: '23/12/2026 12:00(UTC)',
      };
    },
  }));
  const resposta = await weather(
    contexto({ params: { icao: 'SBBR' }, env: { REDMET_API_KEY: 'chave-redemet-teste' } }),
  );
  assert.equal(resposta.status, 200);
  assert.equal(resposta.body.source, 'REDEMET/DECEA');
  assert.equal(resposta.body.loc, 'SBBR');
  assert.match(resposta.body.metar, /METAR SBBR/);
  assert.equal(resposta.body.temperature_c, 26);
  assert.equal(resposta.body.qnh_hpa, 1015);
  assert.equal(resposta.body.wind.speed_kt, 8);
});

test('weather cai para AISWEB quando a REDMET falha', async () => {
  const weather = handler(ais, 'get', '/api/weather/:icao', montarDeps({
    fetchRedemetWeather: async () => {
      throw new Error('REDMET HTTP 500');
    },
  }));
  const resposta = await weather(
    contexto({ params: { icao: 'SBBR' }, env: { REDMET_API_KEY: 'chave-redemet-teste' } }),
  );
  assert.equal(resposta.status, 200);
  assert.equal(resposta.body.source, 'AISWEB/DECEA');
  assert.match(resposta.body.metar, /METAR SBBR/);
});

test('weather sem REDMET_API_KEY usa AISWEB diretamente', async () => {
  let chamouRedemet = false;
  const weather = handler(ais, 'get', '/api/weather/:icao', montarDeps({
    fetchRedemetWeather: async () => {
      chamouRedemet = true;
      throw new Error('não deveria chamar');
    },
  }));
  const resposta = await weather(contexto({ params: { icao: 'SBGR' }, env: {} }));
  assert.equal(resposta.status, 200);
  assert.equal(resposta.body.source, 'AISWEB/DECEA');
  assert.equal(chamouRedemet, false);
});

test('weather rejeita ICAO inválido antes de consultar qualquer fonte', async () => {
  const weather = handler(ais, 'get', '/api/weather/:icao', montarDeps());
  const resposta = await weather(
    contexto({ params: { icao: 'SB!R' }, env: { REDMET_API_KEY: 'chave-redemet-teste' } }),
  );
  assert.equal(resposta.status, 400);
});

test('config CARTO devolve a chave pública somente quando configurada', async () => {
  const carto = handler(ais, 'get', '/api/carto/config', montarDeps());
  const comChave = await carto(contexto({ env: { CARTO_API_KEY: ' chave-carto-teste ' } }));
  assert.deepEqual(comChave.body, { configured: true, key: 'chave-carto-teste' });
  const semChave = await carto(contexto({ env: {} }));
  assert.deepEqual(semChave.body, { configured: false, key: null });
});

test('cliente REDMET usa aerodromos/info e mensagens como fallback de formato', async () => {
  const fonte = await ler('src/lib/redemetClient.ts');
  const { fetchRedemetWeather, latestRedemetMessage } = funcoes(fonte, [
    'fetchRedemetWeather',
    'latestRedemetMessage',
  ]);
  const urls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    urls.push(url);
    if (url.pathname === '/aerodromos/info') {
      return Response.json({
        status: true,
        message: '',
        data: { Localidade: 'SBBR', 'Data e Hora': '23/12/2026 12:00(UTC)' },
      });
    }
    if (url.pathname === '/mensagens/metar/SBBR') {
      return Response.json({
        status: true,
        data: {
          data: [
            { id_localidade: 'SBBR', mens: 'METAR SBBR 231100Z 14005KT 9999 SCT030 25/20 Q1014=' },
            { id_localidade: 'SBBR', mens: 'METAR SBBR 231200Z 14008KT 9999 SCT030 26/20 Q1015=' },
          ],
        },
      });
    }
    if (url.pathname === '/mensagens/taf/SBBR') {
      return Response.json({
        status: true,
        data: {
          data: [{ id_localidade: 'SBBR', mens: 'TAF SBBR 231100Z 2312/2418 14008KT 9999 SCT030=' }],
        },
      });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const resultado = await fetchRedemetWeather('segredo-redemet', 'SBBR');
    assert.match(resultado.metar, /231200Z/);
    assert.match(resultado.taf, /TAF SBBR/);
    assert.equal(resultado.observedAt, '23/12/2026 12:00(UTC)');
    assert.ok(urls.every((u) => u.searchParams.get('api_key') === 'segredo-redemet'));
    assert.equal(latestRedemetMessage({ data: { data: [] } }, 'SBBR'), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('rotas de produtos REDMET devolvem 503 sem chave e dados com chave', async () => {
  const sigmet = handler(ais, 'get', '/api/redemet/sigmet', montarDeps({
    fetchRedemetSigmets: async (key, pais) => {
      assert.equal(key, 'chave-redemet-teste');
      assert.equal(pais, 'Brasil');
      return [{ fir: 'SBAO', numero: '6', mensagem: 'SBAO SIGMET 6 VALID', poligono: [[-27.917, -24.65]] }];
    },
  }));
  const sigwx = handler(ais, 'get', '/api/redemet/sigwx', montarDeps({
    fetchRedemetSigwx: async () => ({
      imagemInferior: 'https://redemet.decea.gov.br/sigwx/2026/12/23/siginf06.png',
      imagemSuperior: null,
    }),
  }));
  const radar = handler(ais, 'get', '/api/redemet/radar', montarDeps({
    fetchRedemetRadar: async (_key, tipo, area) => {
      assert.equal(tipo, 'maxcappi');
      assert.equal(area, 'ga');
      return { tipo, frames: [{ localidade: 'ga', imagem: 'https://estatico-redemet.decea.mil.br/radar/ga.png' }] };
    },
  }));
  const env = { REDMET_API_KEY: 'chave-redemet-teste' };

  const semChaveSigmet = await sigmet(contexto({ env: {} }));
  assert.equal(semChaveSigmet.status, 503);
  const comChaveSigmet = await sigmet(contexto({ env }));
  assert.equal(comChaveSigmet.status, 200);
  assert.equal(comChaveSigmet.body.total, 1);
  assert.equal(comChaveSigmet.body.sigmets[0].fir, 'SBAO');

  const comChaveSigwx = await sigwx(contexto({ env }));
  assert.equal(comChaveSigwx.status, 200);
  assert.match(comChaveSigwx.body.imagemInferior, /siginf06\.png$/);

  const radarInvalido = await radar(contexto({ env, query: { tipo: 'invalido' } }));
  assert.equal(radarInvalido.status, 400);
  const comChaveRadar = await radar(contexto({ env, query: { tipo: 'maxcappi', area: 'GA' } }));
  assert.equal(comChaveRadar.status, 200);
  assert.equal(comChaveRadar.body.total, 1);
});

test('cliente REDMET normaliza SIGMET, SIGWX e radar dos exemplos oficiais', async () => {
  const fonte = await ler('src/lib/redemetClient.ts');
  const {
    fetchRedemetSigmets,
    fetchRedemetSigwx,
    fetchRedemetRadar,
    normalizeRedemetSigmets,
    normalizeRedemetSigwx,
    normalizeRedemetRadar,
  } = funcoes(fonte, [
    'fetchRedemetSigmets',
    'fetchRedemetSigwx',
    'fetchRedemetRadar',
    'normalizeRedemetSigmets',
    'normalizeRedemetSigwx',
    'normalizeRedemetRadar',
  ]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/mensagens/sigmet') {
      return Response.json({
        status: true,
        data: {
          data: [{
            id_fir: 'SBAO',
            validade_inicial: '2020-03-29 11:25:00',
            validade_final: '2020-03-29 15:25:00',
            mens: 'SBAO SIGMET 6 VALID 291125/291525 SBAO ATLANTICO FIR EMBD TS=',
            no_mens: '6',
            fenomeno: 'TS',
            fenomeno_comp: 'EMBD TS FCST TOP FL420 STNR NC',
            fenomeno_cor: '#FF0000',
            fenomeno_transparencia: 'rgba(255, 0, 0,0.2)',
            lat_lon: [['-27.917', '-24.650'], ['-32.283', '-22.233']],
          }],
        },
      });
    }
    if (url.pathname === '/produtos/sigwx') {
      return new Response('https://redemet.decea.gov.br/sigwx/2021/05/17/siginf06.png', {
        headers: { 'Content-Type': 'text/plain' },
      });
    }
    if (url.pathname === '/produtos/radar/maxcappi') {
      return Response.json({
        status: true,
        data: {
          tipo: 'maxcappi',
          anima: ['10:20'],
          radar: [[
            { localidade: 'bv', nome: 'Radar - Boa Vista/RR', raio: 400, lat_center: '2.844', lon_center: '-60.700', lat_min: '-0.718', lat_max: '6.431', lon_min: '-64.298', lon_max: '-57.138', path: null },
            { localidade: 'ga', nome: 'Radar - Gama/DF', raio: 400, lat_center: '-15.976', lon_center: '-48.016', lat_min: '-19.560', lat_max: '-12.353', lon_min: '-51.816', lon_max: '-44.205', path: 'https://estatico-redemet.decea.mil.br/radar/ga.png', data: '2020-03-24 10:17:21' },
          ]],
        },
      });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const sigmets = await fetchRedemetSigmets('segredo-redemet');
    assert.equal(sigmets.length, 1);
    assert.deepEqual(sigmets[0].poligono, [[-27.917, -24.65], [-32.283, -22.233]]);
    assert.equal(sigmets[0].cor, '#FF0000');

    const sigwx = await fetchRedemetSigwx('segredo-redemet');
    assert.match(sigwx.imagemInferior, /siginf06\.png$/);
    assert.equal(normalizeRedemetSigwx('https://exemplo.com/siginf06.png').imagemInferior, null);

    const radar = await fetchRedemetRadar('segredo-redemet', 'maxcappi');
    assert.equal(radar.frames.length, 1);
    assert.equal(radar.frames[0].localidade, 'ga');
    assert.deepEqual(radar.frames[0].limites, { latMin: -19.56, latMax: -12.353, lonMin: -51.816, lonMax: -44.205 });
    assert.equal(normalizeRedemetSigmets({ data: { data: [] } }).length, 0);
    assert.equal(normalizeRedemetRadar({ data: { radar: [] } }, 'maxcappi').length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
