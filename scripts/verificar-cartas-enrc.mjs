import assert from 'node:assert/strict'
import { geoaiswebRoutes } from '../src/routes/geoaiswebRoutes.ts'

// Exercita as próprias rotas do Worker com rede real. Apenas cache e rate limiter
// são locais; catálogo e imagens vêm dos geosserviços oficiais, sem credenciais.
const memory = new Map()
const pending = []
globalThis.caches = { default: {
  match: async request => memory.get(request.url)?.clone(),
  put: async (request, response) => { memory.set(request.url, new Response(await response.arrayBuffer(), { headers: response.headers })) },
} }
const env = { RATE_LIMITER: {
  idFromName: name => name,
  get: () => ({ fetch: async () => Response.json({ allowed: true }) }),
} }
const ctx = { waitUntil: promise => pending.push(promise), passThroughOnException() {} }
const networkFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  const response = await networkFetch(input, init)
  console.log('ORIGEM', url.pathname, url.searchParams.get('request') ?? url.searchParams.get('REQUEST'), url.searchParams.get('LAYERS') ?? '', response.status, response.headers.get('content-type'))
  return response
}
const request = path => process.argv.includes('--producao')
  ? networkFetch('https://api.share-brasil.com' + path, { signal: AbortSignal.timeout(120000) })
  : geoaiswebRoutes.fetch(new Request('https://worker.test' + path), env, ctx)
try {
  const response = await request('/api/cartas/camadas')
  const catalog = await response.json()
  console.log('CATÁLOGO', response.status, JSON.stringify(catalog))
  assert.equal(response.status, 200)
  assert.equal(catalog.available.alta, true)
  assert.equal(catalog.available.baixa, true)
  for (const family of ['alta', 'baixa']) {
    const tile = await request('/api/cartas/enrc/' + family + '/8/94/145')
    const body = Buffer.from(await tile.arrayBuffer())
    console.log('TILE', family, tile.status, tile.headers.get('content-type'), body.length, 'bytes')
    if (!tile.ok) console.log(body.toString('utf8'))
    assert.equal(tile.status, 200)
    assert.equal(tile.headers.get('content-type'), 'image/png')
    assert.equal(body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(body.readUInt32BE(16), 256)
    assert.equal(body.readUInt32BE(20), 256)
    assert.ok(body.length > 2000, 'Tile suspeito: carta sem conteúdo no ponto de teste')
  }
} finally {
  await Promise.all(pending)
  globalThis.fetch = networkFetch
}
