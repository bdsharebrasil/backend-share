import test from 'node:test'
import assert from 'node:assert/strict'
import { geoaiswebRoutes } from '../src/routes/geoaiswebRoutes.ts'

const capabilities = '<WMT_MS_Capabilities><Capability><Layer><SRS>EPSG:3857</SRS><Layer><Name>ais:ENRC_H1</Name></Layer><Layer><Name>ais:ENRC_L1</Name></Layer></Layer></Capability></WMT_MS_Capabilities>'
// PNG completo de 1x1 para validar o transporte; dimensões do GetMap são conferidas separadamente.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4WQAAAAASUVORK5CYII=', 'base64')

test('HTTP: zoom, famílias, cache, concorrência e rejeição de respostas inválidas', async t => {
  const originalFetch = globalThis.fetch
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')
  const memory = new Map()
  const calls = []
  const pending = []
  let mode = 'png'
  let rateCalls = 0
  const env = { RATE_LIMITER: {
    idFromName: name => name,
    get: () => ({ fetch: async () => { rateCalls++; return Response.json({ allowed: true }) } }),
  } }
  const ctx = { waitUntil: promise => pending.push(promise), passThroughOnException() {} }
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    match: async request => memory.get(request.url)?.clone(),
    put: async (request, response) => { memory.set(request.url, new Response(await response.arrayBuffer(), { headers: response.headers })) },
    delete: async request => memory.delete(request.url),
  } } })
  globalThis.fetch = async input => {
    const url = new URL(input)
    calls.push(url)
    if (mode === 'blocked') return new Response('Forbidden', { status: 403 })
    if (url.searchParams.get('request') === 'GetCapabilities') return new Response(capabilities)
    if (mode === 'primary-down' && url.pathname.endsWith('/wms')) return new Response('indisponível', { status: 403 })
    if (mode === 'xml') return new Response('<ServiceException>erro</ServiceException>', { headers: { 'Content-Type': 'text/xml' } })
    if (mode === 'fake-png') return new Response('not a png', { headers: { 'Content-Type': 'image/png' } })
    return new Response(png, { headers: { 'Content-Type': 'image/png' } })
  }
  const request = path => geoaiswebRoutes.fetch(new Request('https://worker.test' + path), env, ctx)
  try {
    await t.test('403 nos dois endpoints mantém 502 sem cache e recupera na próxima consulta', async () => {
      mode = 'blocked'
      const response = await request('/api/cartas/camadas')
      assert.equal(response.status, 502)
      assert.match((await response.json()).detail, /GetCapabilities respondeu HTTP 403/)
      assert.equal(calls.length, 2)
      assert.equal([...memory.keys()].some(key => key.includes('capabilities-refresh-backoff')), true)
      mode = 'png'
      for (const key of memory.keys()) if (key.includes('capabilities-refresh-backoff')) memory.delete(key)
      assert.equal((await request('/api/cartas/camadas')).status, 200)
    })
    await t.test('coordenadas de três ou mais dígitos retornam PNG de alta e baixa', async () => {
      for (const family of ['alta', 'baixa']) {
        const response = await request('/api/cartas/enrc/' + family + '/8/100/145')
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('content-type'), 'image/png')
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
        const map = calls.at(-1).searchParams
        assert.equal(map.get('LAYERS'), family === 'alta' ? 'ais:ENRC_H1' : 'ais:ENRC_L1')
        assert.equal(map.get('CRS'), 'EPSG:3857')
        assert.equal(map.get('WIDTH'), '256')
        assert.equal(map.get('HEIGHT'), '256')
        assert.equal(map.get('BBOX').split(',').length, 4)
      }
      await Promise.all(pending.splice(0))
    })
    await t.test('tile em cache funciona sem consultar catálogo nem rate limiter', async () => {
      const count = calls.length
      const rates = rateCalls
      for (const key of memory.keys()) if (key.includes('capabilities')) memory.delete(key)
      const response = await request('/api/cartas/enrc/alta/8/100/145')
      assert.equal(response.status, 200)
      assert.equal(calls.length, count)
      assert.equal(rateCalls, rates)
    })
    await t.test('requisições simultâneas compartilham uma única descoberta de catálogo', async () => {
      calls.length = 0
      const responses = await Promise.all([request('/api/cartas/enrc/alta/8/101/145'), request('/api/cartas/enrc/baixa/8/101/145')])
      assert.ok(responses.every(response => response.status === 200))
      assert.equal(calls.filter(url => url.searchParams.get('request') === 'GetCapabilities').length, 1)
      await Promise.all(pending.splice(0))
    })
    await t.test('coordenadas inválidas são 400 antes de consultar a fonte', async () => {
      const count = calls.length
      assert.equal((await request('/api/cartas/enrc/alta/8/256/145')).status, 400)
      assert.equal(calls.length, count)
    })
    await t.test('usa o outro endpoint oficial quando o primeiro falha', async () => {
      mode = 'primary-down'
      const response = await request('/api/cartas/enrc/alta/8/104/145')
      assert.equal(response.status, 200)
      assert.equal(calls.at(-1).pathname.endsWith('/ows'), true)
      await Promise.all(pending.splice(0))
    })
    await t.test('erros XML e falsos PNG nunca entram no cache', async () => {
      for (const [index, value] of ['xml', 'fake-png'].entries()) {
        mode = value
        const path = '/api/cartas/enrc/alta/8/' + (102 + index) + '/145'
        assert.equal((await request(path)).status, 502)
        await Promise.all(pending.splice(0))
        assert.equal([...memory.keys()].some(key => key.endsWith('/8/' + (102 + index) + '/145')), false)
      }
    })
  } finally {
    await Promise.all(pending)
    globalThis.fetch = originalFetch
    if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches)
    else delete globalThis.caches
  }
})
