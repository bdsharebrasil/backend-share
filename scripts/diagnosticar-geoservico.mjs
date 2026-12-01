const root = await fetch('https://geoaisweb.decea.mil.br/', { signal: AbortSignal.timeout(15000) })
const html = await root.text()
console.log('PÁGINA', root.status)
const links = [...html.matchAll(/(?:href|src)=["']([^"']*ENRC[^"']*\.tif[^"']*)/gi)].map(match => new URL(match[1], 'https://geoaisweb.decea.mil.br/').href)
console.log('GEOTIFFS', JSON.stringify([...new Set(links)]))
for (const url of links.filter(url => /[HL]5/i.test(url))) {
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(20000) })
    console.log('ARQUIVO', url, r.status, r.headers.get('content-type'), r.headers.get('content-range'), r.headers.get('content-length'))
    if (r.status === 206) console.log('ASSINATURA', Buffer.from(await r.arrayBuffer()).subarray(0, 16).toString('hex'))
    else await r.body?.cancel()
  } catch (error) { console.log('ARQUIVO', url, String(error)) }
}
