import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { geoaiswebRoutes } from '../src/routes/geoaiswebRoutes.ts'

// Falhas HTTP transitórias da fonte externa não devem encerrar a primeira tentativa.
// Respostas 200 continuam sujeitas à validação do catálogo e do PNG reais.
export async function verificarCartas(request, { aguardar = delay, log = console.log } = {}) {
  async function consultar(path) {
    for (let tentativa = 1; tentativa <= 3; tentativa++) {
      let response
      try {
        response = await request(path)
      } catch (error) {
        const message = `${path}: falha de rede: ${error instanceof Error ? error.message : String(error)}`
        if (tentativa === 3) throw new Error(message)
        log(`NOVA TENTATIVA ${tentativa}/3: ${message}`)
        await aguardar(tentativa * 1000)
        continue
      }
      if (response.ok) return response
      const detail = (await response.text()).slice(0, 2000)
      const message = `${path}: HTTP ${response.status} ${detail}`
      if (![429, 502, 503, 504].includes(response.status) || tentativa === 3) throw new Error(message)
      log(`NOVA TENTATIVA ${tentativa}/3: ${message}`)
      await aguardar(tentativa * 1000)
    }
  }
  const response = await consultar('/api/cartas/camadas')
  const catalog = await response.json()
  log('CATÁLOGO', response.status, JSON.stringify(catalog))
  assert.equal(catalog.available?.alta, true, 'Catálogo sem carta de alta disponível')
  assert.equal(catalog.available?.baixa, true, 'Catálogo sem carta de baixa disponível')
  for (const family of ['alta', 'baixa']) {
    const tile = await consultar('/api/cartas/enrc/' + family + '/8/94/145')
    const body = Buffer.from(await tile.arrayBuffer())
    log('TILE', family, tile.status, tile.headers.get('content-type'), body.length, 'bytes')
    assert.equal(tile.headers.get('content-type'), 'image/png')
    assert.equal(body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(body.readUInt32BE(16), 256)
    assert.equal(body.readUInt32BE(20), 256)
    assert.ok(body.length > 2000, 'Tile suspeito: carta sem conteúdo no ponto de teste')
  }
}

async function main() {
  // Exercita as próprias rotas do Worker com rede real. Apenas cache e rate limiter
  // são locais; catálogo e imagens vêm dos geosserviços oficiais, sem credenciais.
  const memory = new Map()
  const pending = []
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    match: async request => memory.get(request.url)?.clone(),
    put: async (request, response) => { memory.set(request.url, new Response(await response.arrayBuffer(), { headers: response.headers })) },
  } } })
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
    await verificarCartas(request)
  } finally {
    await Promise.all(pending)
    globalThis.fetch = networkFetch
    if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches)
    else delete globalThis.caches
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('FALHA NA VERIFICAÇÃO ENRC:', error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
