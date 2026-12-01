for (const path of ['templates/mapa/js/frontend_render_layers.js', 'templates/mapa/js/visualizador.js?v1.0.5', 'templates/mapa/js/mapa.min.js']) {
  try {
    const r = await fetch('https://geoaisweb.decea.mil.br/' + path, { signal: AbortSignal.timeout(15000) })
    const js = await r.text()
    console.log('JS', path, r.status)
    console.log((js.match(/.{0,200}(?:geoserver|ENRC_H|ENRC_L|WMTS|TileWMS|tileGrid).{0,200}/g) ?? []).slice(0, 40).join('\n'))
  } catch (error) { console.log(String(error)) }
}
for (const base of ['https://geoaisweb.decea.mil.br/geoserver/gwc/service/wmts?SERVICE=WMTS&REQUEST=GetCapabilities', 'https://geoaisweb.decea.mil.br/?i=cartas']) {
  try {
    const r = await fetch(base, { signal: AbortSignal.timeout(15000) })
    const body = await r.text()
    console.log('FONTE', base, r.status, r.headers.get('content-type'))
    console.log((body.match(/.{0,120}(?:ENRC_H|ENRC_L|TileMatrixSet|ResourceURL).{0,180}/g) ?? []).slice(0, 30).join('\n'))
  } catch (error) { console.log(String(error)) }
}

const half = 20037508.342789244, span = half * 2 / 256
const bbox = [-half + 94 * span, half - 146 * span, -half + 95 * span, half - 145 * span].join(',')
for (const layer of ['ICA:ENRC_H_BRASIL', 'ICA:ENRC_L_BRASIL', 'ICA:ENRC_H5', 'ICA:ENRC_L5']) {
  try {
    const query = new URLSearchParams({ SERVICE:'WMS', VERSION:'1.3.0', REQUEST:'GetMap', FORMAT:'image/png', TRANSPARENT:'true', LAYERS:layer, STYLES:'', CRS:'EPSG:3857', WIDTH:'256', HEIGHT:'256', BBOX:bbox, TILED:'true' })
    const r = await fetch('https://geoaisweb.decea.mil.br/geoserver/ICA/wms?' + query, { signal: AbortSignal.timeout(20000) })
    const data = Buffer.from(await r.arrayBuffer())
    console.log('MAPA OFICIAL', layer, r.status, r.headers.get('content-type'), data.length)
    if (!r.ok || !r.headers.get('content-type')?.startsWith('image/png')) console.log('DETALHE', data.toString('utf8').slice(0, 300))
  } catch (error) { console.log('MAPA OFICIAL', layer, String(error)) }
}
