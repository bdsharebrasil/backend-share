import assert from 'node:assert/strict'
import { GEOAISWEB_WMS, parseCatalog, xyzBbox } from '../src/routes/geoaiswebRoutes.ts'

// Verificação real sem credenciais, executável no CI ou em qualquer máquina com Node + tsx.
let endpoint = GEOAISWEB_WMS
let response
for (const base of [
  GEOAISWEB_WMS,
  'https://geoaisweb.decea.mil.br/geoserver/ICA/ows',
  'https://geoaisweb.decea.mil.br/geoserver/ICA/wms',
  'https://geoaisweb.decea.mil.br/geoserver/wms',
]) {
  const url = new URL(base)
  url.search = new URLSearchParams({ service: 'WMS', version: '1.1.1', request: 'GetCapabilities' })
  try {
    const probe = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'ShareBrasil-Cartas/1.0', Accept: '*/*' } })
    console.log('GetCapabilities:', base, probe.status, probe.headers.get('content-type'))
    if (probe.ok) { response = probe; endpoint = base; break }
    console.log('Motivo:', (await probe.text()).match(/<title>(.*?)<\/title>/)?.[1])
  } catch (error) { console.log('Falha:', base, String(error)) }
}
assert.ok(response, 'Nenhum endpoint oficial respondeu com sucesso')
const xml = await response.text()
const catalog = parseCatalog(xml)
console.log('Camadas ENRC:', JSON.stringify(catalog.layers))
assert.equal(catalog.supports3857, true)
for (const family of ['alta', 'baixa']) {
  const layers = catalog.layers.filter(layer => layer.family === family)
  assert.ok(layers.length > 0, 'Família ausente: ' + family)
  // São Paulo: z=8 contém coordenadas que o código anterior rejeitava.
  const query = new URLSearchParams({
    SERVICE: 'WMS', VERSION: '1.1.1', REQUEST: 'GetMap',
    LAYERS: layers.map(layer => layer.name).join(','), STYLES: '',
    SRS: 'EPSG:3857', BBOX: xyzBbox(8, 94, 145), WIDTH: '256', HEIGHT: '256',
    FORMAT: 'image/png', TRANSPARENT: 'TRUE', EXCEPTIONS: 'application/vnd.ogc.se_xml',
  })
  const tile = await fetch(endpoint + '?' + query, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'ShareBrasil-Cartas/1.0', Accept: 'image/png' } })
  const body = Buffer.from(await tile.arrayBuffer())
  console.log('GetMap', family, tile.status, tile.headers.get('content-type'), body.length, 'bytes')
  if (!tile.ok || !tile.headers.get('content-type')?.startsWith('image/png')) console.log(body.toString('utf8').slice(0, 1000))
  assert.equal(tile.ok, true)
  assert.equal(body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(body.readUInt32BE(16), 256)
  assert.equal(body.readUInt32BE(20), 256)
  assert.ok(body.length > 2000, 'Tile suspeito: carta sem conteúdo no ponto de teste')
}
