import assert from 'node:assert/strict'
import test from 'node:test'
import { buscarPosicoes, buscarResultadoPosicoes, configurarProvedor, normalizarMatricula, variantesMatricula, provedorIndisponivel } from '../src/lib/adsbProvider.ts'

test('matrícula brasileira permite formato com e sem hífen', () => {
  assert.equal(normalizarMatricula(' PT-WSR '), 'PTWSR')
  assert.deepEqual(variantesMatricula('ptwsr'), ['PT-WSR', 'PTWSR'])
  assert.deepEqual(variantesMatricula('PR-LRM'), ['PR-LRM', 'PRLRM'])
})

test('usa ADSB.lol por padrão, envia a chave e prioriza consulta por HEX', async () => {
  configurarProvedor(undefined, 'chave-adsb-teste')
  const anterior = globalThis.fetch
  const consultas = []
  globalThis.fetch = async (url, init) => {
    consultas.push({ url: String(url), headers: init.headers })
    return Response.json({ ac: [{ hex: 'E4A733', r: 'PT-WSR', flight: 'PTWSR', lat: -15.7, lon: -56.1, alt_baro: 12000, seen_pos: 3 }] })
  }
  try {
    const posicoes = await buscarPosicoes({ hex: ['E4A733'], matriculas: ['PT-WSR'] })
    assert.equal(posicoes.length, 1)
    assert.equal(posicoes[0].hex, 'E4A733')
    assert.equal(posicoes[0].fonte, 'adsb_lol')
    assert.equal(provedorIndisponivel(), false)
    assert.ok(consultas[0].url.includes('adsb.lol/v2/hex/E4A733'))
    assert.equal(consultas[0].headers['x-api-key'], 'chave-adsb-teste')
    assert.ok(!consultas.some(item => item.url.includes('airplanes.live')))
  } finally { globalThis.fetch = anterior }
})

test('consulta por matrícula recebe HEX e callsign exatos na resposta do ADSB.lol', async () => {
  configurarProvedor('adsb_lol', 'chave-registro')
  const anterior = globalThis.fetch
  const consultas = []
  globalThis.fetch = async (url, init) => {
    consultas.push(String(url))
    return Response.json({ ac: [{ hex: 'E49899', r: 'PR-LRM', flight: 'PRLRM', lat: -15.6, lon: -56.2, alt_baro: 17000, seen_pos: 2 }] })
  }
  try {
    const resultado = await buscarResultadoPosicoes({ hex: [], matriculas: ['PR-LRM'] })
    assert.equal(resultado.posicoes.length, 1)
    assert.equal(resultado.posicoes[0].matricula, 'PR-LRM')
    assert.equal(resultado.posicoes[0].hex, 'E49899')
    assert.ok(consultas[0].includes('adsb.lol/v2/reg/PR-LRM%2CPRLRM'))
  } finally { globalThis.fetch = anterior }
})

test('recupera por HEX quando a busca por matrícula não encontra o endereço cadastrado', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T12:00:00Z') })
  configurarProvedor('adsb_lol', 'chave-fallback')
  const anterior = globalThis.fetch
  const consultas = []
  globalThis.fetch = async url => {
    const endereco = String(url)
    consultas.push(endereco)
    if (endereco.includes('/v2/reg/')) return Response.json({ ac: [] })
    if (endereco.includes('/v2/hex/E4A733')) {
      return Response.json({ ac: [{ hex: 'E4A733', r: 'PT-WSR', flight: 'PTWSR', lat: -15.6, lon: -56.2, alt_baro: 15000, seen_pos: 4 }] })
    }
    return Response.json({ ac: [] })
  }
  try {
    const posicoes = await buscarPosicoes({ hex: ['E4A733'], matriculas: ['PT-WSR', 'PR-LRM'] })
    assert.equal(posicoes.length, 1)
    assert.equal(posicoes[0].hex, 'E4A733')
    assert.ok(consultas.some(url => url.includes('/v2/reg/')))
    assert.ok(consultas.some(url => url.includes('/v2/hex/E4A733')))
  } finally { globalThis.fetch = anterior }
})

test('sem chave, o cache não envelhece a posição além do limite de ao vivo', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T16:00:00Z') })
  configurarProvedor('adsb_lol')
  const anterior = globalThis.fetch
  let chamadas = 0
  globalThis.fetch = async () => {
    chamadas++
    return Response.json({ ac: [{ hex: 'E492BC', r: 'PT-OJG', flight: 'PTOJG', lat: -20.6, lon: -50, alt_baro: 31950, seen_pos: 1 }] })
  }
  try {
    for (let segundo = 0; segundo <= 300; segundo += 10) {
      const { posicoes } = await buscarResultadoPosicoes({ hex: [], matriculas: ['PT-OJG'] })
      assert.ok(posicoes[0].visto_ha_s <= 30, `posição com ${posicoes[0].visto_ha_s}s aos ${segundo}s`)
      t.mock.timers.tick(10_000)
    }
    assert.equal(chamadas, 16, 'o cache agrupa as consultas em janelas de 20 s')
  } finally { globalThis.fetch = anterior }
})

test('com chave, o cache também não envelhece a posição além do limite de ao vivo', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-23T13:00:00Z') })
  configurarProvedor('adsb_lol', 'chave-cache-20s')
  const anterior = globalThis.fetch
  let chamadas = 0
  globalThis.fetch = async () => {
    chamadas++
    return Response.json({ ac: [{ hex: 'E492BC', r: 'PT-OJG', flight: 'PTOJG', lat: -15.6, lon: -56.1, alt_baro: 10000, seen_pos: 1 }] })
  }
  try {
    for (let segundo = 0; segundo <= 60; segundo += 10) {
      const { posicoes } = await buscarResultadoPosicoes({ hex: [], matriculas: ['PT-OJG'] })
      assert.ok(posicoes[0].visto_ha_s <= 30, `posição com ${posicoes[0].visto_ha_s}s aos ${segundo}s`)
      t.mock.timers.tick(10_000)
    }
    assert.equal(chamadas, 4, 'com chave o cache agrupa em janelas de 20 s, sem envelhecer o sinal')
  } finally { globalThis.fetch = anterior }
})

test('usa adsb.fi e airplanes.live como fallback gratuito quando adsb.lol não retorna a aeronave', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T15:00:00Z') })
  configurarProvedor('adsb_lol', 'chave-fallback-free')
  const anterior = globalThis.fetch
  const chamadas = []
  globalThis.fetch = async (url) => {
    const endereco = String(url)
    chamadas.push(endereco)
    if (endereco.includes('adsb.lol')) return Response.json({ ac: [] })
    if (endereco.includes('opendata.adsb.fi/api/v2/icao/E4A734')) {
      return Response.json({ ac: [{ hex: 'E4A734', r: 'PT-FI1', flight: 'PTFI1', lat: -15.32, lon: -55.76, alt_baro: 9500, seen_pos: 5 }] })
    }
    return Response.json({ ac: [] })
  }
  try {
    const resultado = await buscarResultadoPosicoes({ hex: ['E4A734'], matriculas: ['PT-FI1'] })
    assert.equal(resultado.disponivel, true)
    assert.equal(resultado.posicoes.length, 1)
    assert.equal(resultado.posicoes[0].hex, 'E4A734')
    assert.equal(resultado.posicoes[0].fonte, 'adsb_fi')
    assert.ok(chamadas.some((url) => url.includes('adsb.lol')))
    assert.ok(chamadas.some((url) => url.includes('opendata.adsb.fi/api/v2/icao/E4A734')))
    assert.ok(!chamadas.some((url) => url.includes('airplanes.live')), 'para assim que encontra no primeiro fallback')
  } finally { globalThis.fetch = anterior }
})

test('HTTP 429 respeita Retry-After por provedor, tenta fallbacks gratuitos e bloqueia novas chamadas na janela', async () => {
  configurarProvedor('adsb_lol', 'chave-rate-limit')
  const anterior = globalThis.fetch
  const chamadas = []
  globalThis.fetch = async (url) => {
    chamadas.push(String(url))
    return new Response('rate limit', { status: 429, headers: { 'Retry-After': '90' } })
  }
  try {
    const primeira = await buscarResultadoPosicoes({ hex: [], matriculas: ['PT-429'] })
    const segunda = await buscarResultadoPosicoes({ hex: [], matriculas: ['PP-429'] })
    assert.equal(primeira.disponivel, false)
    assert.equal(primeira.retry_after_s, 90)
    assert.equal(segunda.disponivel, false)
    assert.equal(chamadas.length, 3, 'tenta adsb.lol, adsb.fi e airplanes.live uma única vez cada antes do bloqueio')
    assert.ok(chamadas[0].includes('adsb.lol'))
    assert.ok(chamadas[1].includes('opendata.adsb.fi/api/v2/registration/'))
    assert.ok(chamadas[2].includes('api.airplanes.live/v2/reg/'))
  } finally { globalThis.fetch = anterior }
})
