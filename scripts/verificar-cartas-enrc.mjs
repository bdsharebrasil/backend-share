import assert from 'node:assert/strict'
import { GEOAISWEB_WMS, parseCatalog, xyzBbox } from '../src/routes/geoaiswebRoutes.ts'

// Verificação real sem credenciais, executável no CI ou em qualquer máquina com Node + tsx.
const catalogUrl = new URL(GEOAISWEB_WMS)
catalogUrl.search = new URLSearchParams({ service: 'WMS', version: '1.1.1', request: 'GetCapabilities' })
const response = await fetch(catalogUrl, { signal: AbortSignal.timeout(20000) })
console.log('GetCapabilities:', response.status, response.headers.get('content-type'))
if (!response.ok) {
  console.log('Resposta do catálogo:', (await response.clone().text()).slice(0, 1400))
  for (const address of [
    'https://geoaisweb.decea.mil.br/geoserver/ows?service=WMS&version=1.1.1&request=GetCapabilities',
    'https://geoaisweb.decea.mil.br/',
    'https://api.share-brasil.com/api/cartas/camadas',
    'https://aisweb.decea.mil.br/?i=cartas&p=rotas',
  ]) {
    try {
      const probe = await fetch(address, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'ShareBrasil-Cartas/1.0', Accept: 'text/html,application/xml,*/*' } })
      const body = await probe.text()
      console.log('DIAGNÓSTICO', address, probe.status, probe.headers.get('content-type'), body.slice(0, 1400))
      if (probe.ok && body.includes('<script')) console.log('SCRIPTS', [...body.matchAll(/<script[^>]+src=["']([^"']+)/gi)].map(match => match[1]))
      if (probe.ok && body.includes('GeoTIFF')) console.log('LINKS CARTAS', [...body.matchAll(/(?:href|src)=["']([^"']+(?:tif|geoserver|download)[^"']*)/gi)].map(match => match[1]).slice(0, 30))
    } catch (error) { console.log('DIAGNÓSTICO', address, String(error)) }
  }
}
assert.equal(response.ok, true)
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
  const tile = await fetch(GEOAISWEB_WMS + '?' + query, { signal: AbortSignal.timeout(30000) })
  const body = Buffer.from(await tile.arrayBuffer())
  console.log('GetMap', family, tile.status, tile.headers.get('content-type'), body.length, 'bytes')
  if (!tile.ok || !tile.headers.get('content-type')?.startsWith('image/png')) console.log(body.toString('utf8').slice(0, 1000))
  assert.equal(tile.ok, true)
  assert.equal(body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(body.readUInt32BE(16), 256)
  assert.equal(body.readUInt32BE(20), 256)
}
