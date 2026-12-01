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
