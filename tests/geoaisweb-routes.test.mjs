import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCatalog, parseTileCoordinates, xyzBbox, layersForTile } from '../src/routes/geoaiswebRoutes.ts'

const capabilities = `<?xml version="1.0"?><WMS_Capabilities version="1.1.1"><Capability><Request><GetMap><Format>image/png</Format></GetMap></Request><Layer><Title>GeoAISWEB</Title><SRS>EPSG:3857</SRS><Layer><Name>ais:ENRC_H9</Name><Title>ENRC HIGH H9</Title></Layer><Layer><Name>ais:ENRC_L4</Name><Title>ENRC LOW L4</Title></Layer><Layer><Name>ais:WAC_2946</Name><Title>WAC Belém</Title></Layer></Layer></Capability></WMS_Capabilities>`

test('descobre nomes ENRC-H e ENRC-L no catálogo sem fixar identificadores', () => {
  const catalog = parseCatalog(capabilities)
  assert.equal(catalog.supports3857, true)
  assert.deepEqual(catalog.layers.map(layer => [layer.name, layer.family]), [
    ['ais:ENRC_H9', 'alta'],
    ['ais:ENRC_L4', 'baixa'],
  ])
})

test('falha de forma segura quando o documento não é GetCapabilities WMS', () => {
  assert.throws(() => parseCatalog('<html>blocked</html>'), /documento WMS GetCapabilities válido/)
})

test('calcula a extensão mundial e o quadrante central em Web Mercator para XYZ', () => {
  const extent = 20037508.342789244
  assert.equal(xyzBbox(0, 0, 0), `${-extent},${-extent},${extent},${extent}`)
  const half = extent / 2
  assert.equal(xyzBbox(1, 1, 1), `0,${-extent},${extent},0`)
  assert.equal(half > 0, true)
})

test('aceita coordenadas XYZ reais do Brasil em todos os níveis até z=18', () => {
  for (let z = 0; z <= 18; z++) {
    const x = Math.floor(((-46.63 + 180) / 360) * 2 ** z)
    const lat = -23.55 * Math.PI / 180
    const y = Math.floor((1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2 * 2 ** z)
    assert.deepEqual(parseTileCoordinates(String(z), String(x), String(y)), { z, x, y })
  }
  assert.deepEqual(parseTileCoordinates('8', '100', '145'), { z: 8, x: 100, y: 145 })
  assert.deepEqual(parseTileCoordinates('18', '262143', '262143'), { z: 18, x: 262143, y: 262143 })
})

test('rejeita coordenadas fora do mundo, fracionárias e entradas inválidas', () => {
  for (const args of [['19','0','0'], ['0','1','0'], ['8','256','0'], ['8','0','256'], ['8','-1','0'], ['8','1.5','0'], ['', '', ''], ['NaN','0','0'], ['18','999999','0']]) {
    assert.equal(parseTileCoordinates(...args), null, args.join('/'))
  }
})

test('respeita CRS herdado, listas SRS e camadas nomeadas com subcamadas', () => {
  const xml = '<WMT_MS_Capabilities><Capability><Layer><SRS>EPSG:4326 EPSG:3857</SRS><Layer><Name>ais:ENRC_H</Name><Title>Alta</Title><Layer><Name>ais:ENRC_H1</Name><Title>H1</Title></Layer></Layer><Layer><Name>ais:ENRC_L2</Name><Title>Baixa</Title></Layer><Layer><Name>sem:ENRC_H2</Name><SRS>EPSG:4326</SRS></Layer></Layer></Capability></WMT_MS_Capabilities>'
  assert.deepEqual(parseCatalog(xml).layers.map(layer => layer.name), ['ais:ENRC_H', 'ais:ENRC_H1', 'ais:ENRC_L2', 'sem:ENRC_H2'])
})

test('não utiliza o CRS de uma camada não relacionada para liberar ENRC', () => {
  const xml = '<WMS_Capabilities><Capability><Layer><Layer><Name>ais:ENRC_H1</Name><CRS>EPSG:4326</CRS></Layer><Layer><Name>ais:WAC</Name><CRS>EPSG:3857</CRS></Layer></Layer></Capability></WMS_Capabilities>'
  assert.equal(parseCatalog(xml).supports3857, false)
  assert.deepEqual(parseCatalog(xml).layers, [])
})

test('catálogo real: exclui os mapas-índice e seleciona apenas as folhas da área visível', () => {
  const xml = '<WMT_MS_Capabilities><Capability><Layer><SRS>EPSG:3857</SRS><Layer><Name>ENRC_H4</Name><LatLonBoundingBox minx="-50" miny="-26" maxx="-42" maxy="-20"/></Layer><Layer><Name>ENRC_H1</Name><LatLonBoundingBox minx="-70" miny="-10" maxx="-60" maxy="0"/></Layer><Layer><Name>MAP_ENRCH_OTHER</Name><Title>Mapa Índice - Cartas ENRC - H</Title></Layer><Layer><Name>MAP_ENRCL_OTHER</Name><Title>Mapa Índice - Cartas ENRC - L</Title></Layer></Layer></Capability></WMT_MS_Capabilities>'
  const catalog = parseCatalog(xml)
  assert.deepEqual(catalog.layers.map(layer => layer.name), ['ENRC_H4', 'ENRC_H1'])
  assert.deepEqual(layersForTile(catalog, 'alta', 8, 94, 145).map(layer => layer.name), ['ENRC_H4'])
})
