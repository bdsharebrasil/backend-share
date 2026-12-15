import test from 'node:test'
import assert from 'node:assert/strict'
import { geoaiswebRoutes } from '../src/routes/geoaiswebRoutes.ts'

const capabilities = '<WMS_Capabilities><Capability><Layer><SRS>EPSG:3857</SRS><Layer><Name>ais:ENRC_H1</Name></Layer><Layer><Name>ais:ENRC_L1</Name></Layer></Layer></Capability></WMS_Capabilities>'

test('catálogo válido persiste em KV e é servido stale-if-error sem novo fetch durante backoff', async () => {
  const originalFetch = globalThis.fetch
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')
  const edge = new Map()
  const kv = new Map()
  const calls = []
  let upstreamFails = false
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    match: async request => edge.get(request.url)?.clone(),
    put: async (request, response) => { edge.set(request.url, new Response(await response.arrayBuffer(), { headers: response.headers })) },
    delete: async request => edge.delete(request.url),
  } } })
  globalThis.fetch = async input => {
    const url = new URL(input)
    calls.push(url)
    return upstreamFails ? new Response('<html>blocked</html>', { status: 403, headers: { 'content-type': 'text/html' } }) : new Response(capabilities, { headers: { 'content-type': 'text/xml' } })
  }
  const env = {
    CACHE_KV: {
      get: async key => kv.has(key) ? JSON.parse(kv.get(key)) : null,
      put: async (key, value) => { kv.set(key, value) },
    },
    RATE_LIMITER: { idFromName: name => name, get: () => ({ fetch: async () => Response.json({ allowed: true }) }) },
  }
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  const request = () => geoaiswebRoutes.fetch(new Request('https://worker.test/api/cartas/camadas'), env, ctx)
  try {
    const initial = await request()
    assert.equal(initial.status, 200)
    assert.equal(kv.size, 1)
    assert.equal(calls.length, 1)

    const catalogKey = [...kv.keys()][0]
    const stale = JSON.parse(kv.get(catalogKey))
    stale.fetchedAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    kv.set(catalogKey, JSON.stringify(stale))
    for (const key of edge.keys()) if (key.includes('/capabilities')) edge.delete(key)
    upstreamFails = true

    const recovered = await request()
    assert.equal(recovered.status, 200)
    assert.equal(calls.length, 3)
    assert.deepEqual((await recovered.json()).available, { alta: true, baixa: true })

    for (const key of edge.keys()) if (key.endsWith('/capabilities')) edge.delete(key)
    const duringBackoff = await request()
    assert.equal(duringBackoff.status, 200)
    assert.equal(calls.length, 3)
  } finally {
    globalThis.fetch = originalFetch
    if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches)
    else delete globalThis.caches
  }
})
