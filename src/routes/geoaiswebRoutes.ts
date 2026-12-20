import { Hono, type Context } from 'hono'
import { XMLParser } from 'fast-xml-parser'
import { checkRateLimit, clientIp } from '../lib/cache'

type Bindings = { CACHE_KV?: KVNamespace; RATE_LIMITER: DurableObjectNamespace }
type Family = 'alta' | 'baixa'
type Layer = { name: string; title: string; family: Family; bounds?: [number, number, number, number] }
type Catalog = { layers: Layer[]; supports3857: boolean; fetchedAt: string; endpoint?: string }

export const GEOAISWEB_WMS = 'https://geoaisweb.decea.mil.br/geoserver/ICA/wms'
const WMS_ENDPOINTS = [GEOAISWEB_WMS, 'https://geoaisweb.decea.mil.br/geoserver/ICA/ows']
const CACHE_ORIGIN = 'https://worker-cache.share-brasil.invalid'
const CAPABILITIES_CACHE = CACHE_ORIGIN + '/geoaisweb/v3/capabilities'
const CAPABILITIES_BACKOFF_CACHE = CACHE_ORIGIN + '/geoaisweb/v3/capabilities-refresh-backoff'
const CATALOG_KV_KEY = 'geoaisweb:v3:capabilities'
const CATALOG_CACHE_SECONDS = 6 * 60 * 60
const CATALOG_MAX_STALE_SECONDS = 30 * 24 * 60 * 60
const CATALOG_FAILURE_BACKOFF_SECONDS = 5 * 60
const MAX_ZOOM = 18
const WORLD_HALF = 20037508.342789244
const TILE_CACHE_SECONDS = 300
const routes = new Hono<{ Bindings: Bindings }>()
let catalogPending: Promise<Catalog> | undefined

function edgeCache(): Cache {
  return (caches as unknown as { default: Cache }).default
}

export function parseCatalog(xml: string): Catalog {
  if (!/<(?:\w+:)?(?:WMS_Capabilities|WMT_MS_Capabilities)\b/i.test(xml)) {
    throw new Error('O serviço oficial não retornou um documento WMS GetCapabilities válido')
  }
  const parsed = new XMLParser({ removeNSPrefix: true, ignoreAttributes: false, parseTagValue: false }).parse(xml)
  const root = parsed.WMS_Capabilities ?? parsed.WMT_MS_Capabilities
  const layers: Layer[] = []
  const list = (value: any): any[] => value == null ? [] : Array.isArray(value) ? value : [value]
  const value = (item: any): string => String(typeof item === 'object' ? item?.['#text'] ?? '' : item ?? '').trim()
  let supports3857 = false
  function visit(layer: any, inherited3857: boolean) {
    const supported = inherited3857 || [...list(layer.SRS), ...list(layer.CRS)].some(item => value(item).split(/\s+/).includes('EPSG:3857'))
    const name = value(layer.Name)
    const title = value(layer.Title)
    // Excluir os mapas-índice MAP_ENRCH_OTHER / MAP_ENRCL_OTHER do catálogo real.
    const match = name.split(':').pop()?.toUpperCase().replace(/[^A-Z0-9]/g, '').match(/^ENRC([HL])(?:[0-9]+|BRASIL)?$/)
    const family: Family | null = match ? (match[1] === 'H' ? 'alta' : 'baixa') : null
    const box = layer.LatLonBoundingBox
    const geographic = layer.EX_GeographicBoundingBox
    const rawBounds = box ? [box['@_minx'], box['@_miny'], box['@_maxx'], box['@_maxy']]
      : geographic ? [geographic.westBoundLongitude, geographic.southBoundLatitude, geographic.eastBoundLongitude, geographic.northBoundLatitude] : []
    const numbers = rawBounds.map(Number)
    const bounds = numbers.length === 4 && numbers.every(Number.isFinite) && numbers[0] < numbers[2] && numbers[1] < numbers[3]
      ? numbers as [number, number, number, number] : undefined
    if (name && family && supported && !layers.some(item => item.name === name)) {
      layers.push({ name, title: title || name, family, ...(bounds ? { bounds } : {}) })
      supports3857 = true
    }
    for (const child of list(layer.Layer)) visit(child, supported)
  }
  for (const layer of list(root?.Capability?.Layer)) visit(layer, false)
  return { layers, supports3857, fetchedAt: new Date().toISOString() }
}

async function getCatalog(env: Bindings): Promise<Catalog> {
  if (catalogPending) return catalogPending
  catalogPending = (async () => {
    const cache = edgeCache()
    const cacheKey = new Request(CAPABILITIES_CACHE)
    const edgeCached = await cache.match(cacheKey)
    if (edgeCached) {
      console.info('[geoaisweb:catalog] cache hit', JSON.stringify({ layer: 'edge' }))
      return edgeCached.json<Catalog>()
    }

    let stored: Catalog | undefined
    try {
      stored = env.CACHE_KV ? await env.CACHE_KV.get<Catalog>(CATALOG_KV_KEY, 'json') ?? undefined : undefined
    } catch (error) {
      console.warn('[geoaisweb:catalog] KV read failed', error instanceof Error ? error.message : String(error))
    }
    const ageSeconds = (catalog?: Catalog) => catalog ? Math.max(0, (Date.now() - Date.parse(catalog.fetchedAt)) / 1000) : Infinity
    const staleCatalog = stored && ageSeconds(stored) <= CATALOG_MAX_STALE_SECONDS ? stored : undefined
    if (stored && ageSeconds(stored) <= CATALOG_CACHE_SECONDS) {
      const response = new Response(JSON.stringify(stored), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CATALOG_CACHE_SECONDS}` } })
      await cache.put(cacheKey, response).catch((error: unknown) => console.warn('[geoaisweb:cache]', String(error)))
      console.info('[geoaisweb:catalog] cache hit', JSON.stringify({ layer: 'kv', ageSeconds: Math.floor(ageSeconds(stored)) }))
      return stored
    }

    const backoffKey = new Request(CAPABILITIES_BACKOFF_CACHE)
    const inBackoff = await cache.match(backoffKey)
    if (inBackoff) {
      if (staleCatalog) {
        console.warn('[geoaisweb:catalog] serving stale catalog during upstream retry backoff', JSON.stringify({ ageSeconds: Math.floor(ageSeconds(staleCatalog)) }))
        return staleCatalog
      }
      throw new Error('GeoServer GetCapabilities em período de espera após falha recente')
    }

    let lastError: unknown
    for (const endpoint of WMS_ENDPOINTS) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 8_000)
      const startedAt = Date.now()
      try {
        const url = new URL(endpoint)
        url.search = new URLSearchParams({ service: 'WMS', version: '1.1.1', request: 'GetCapabilities' }).toString()
        const response = await fetch(url, { signal: controller.signal, headers: { Accept: '*/*', 'User-Agent': 'ShareBrasil-Cartas/1.0' } })
        const contentType = response.headers.get('content-type') ?? ''
        const responseHeaders = Object.fromEntries(['content-type', 'server', 'cf-ray', 'location'].map(name => [name, response.headers.get(name)]).filter(([, value]) => value))
        const body = await response.text()
        if (!response.ok) {
          const kind = /html/i.test(contentType) || /^\s*(?:<!doctype\s+html|<html)/i.test(body) ? 'HTML/bloqueio' : /xml/i.test(contentType) || /^\s*</.test(body) ? 'XML' : 'corpo não identificado'
          console.error('[geoaisweb:catalog] upstream rejected', JSON.stringify({ endpoint, status: response.status, headers: responseHeaders, bodyPreview: body.slice(0, 200), bodyKind: kind, elapsedMs: Date.now() - startedAt }))
          throw new Error(`GeoServer GetCapabilities respondeu HTTP ${response.status} (${kind})`)
        }
        const catalog = { ...parseCatalog(body), endpoint }
        if (!catalog.supports3857) throw new Error('O catálogo oficial não publica camadas ENRC em EPSG:3857')
        const payload = JSON.stringify(catalog)
        const cacheResponse = new Response(payload, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CATALOG_CACHE_SECONDS}` } })
        await cache.put(cacheKey, cacheResponse).catch((error: unknown) => console.warn('[geoaisweb:cache]', String(error)))
        await cache.delete(backoffKey).catch((error: unknown) => console.warn('[geoaisweb:cache]', String(error)))
        if (env.CACHE_KV) await env.CACHE_KV.put(CATALOG_KV_KEY, payload, { expirationTtl: CATALOG_MAX_STALE_SECONDS }).catch((error: unknown) => console.warn('[geoaisweb:cache:kv]', String(error)))
        console.info('[geoaisweb:catalog] upstream success', JSON.stringify({ endpoint, status: response.status, headers: responseHeaders, contentLength: body.length, elapsedMs: Date.now() - startedAt }))
        return catalog
      } catch (error) {
        lastError = error
        if (!(error instanceof Error && /respondeu HTTP/.test(error.message))) {
          console.error('[geoaisweb:catalog] upstream request failed', JSON.stringify({ endpoint, elapsedMs: Date.now() - startedAt, timedOut: controller.signal.aborted, error: error instanceof Error ? error.message : String(error) }))
        }
      } finally {
        clearTimeout(timeout)
      }
    }
    const backoff = new Response('retry later', { headers: { 'Cache-Control': `public, max-age=${CATALOG_FAILURE_BACKOFF_SECONDS}` } })
    await cache.put(backoffKey, backoff).catch((error: unknown) => console.warn('[geoaisweb:cache]', String(error)))
    if (staleCatalog) {
      console.warn('[geoaisweb:catalog] serving stale catalog after upstream failure', JSON.stringify({ ageSeconds: Math.floor(ageSeconds(staleCatalog)), error: lastError instanceof Error ? lastError.message : String(lastError) }))
      return staleCatalog
    }
    throw lastError
  })()
  try { return await catalogPending } finally { catalogPending = undefined }
}

export function parseTileCoordinates(zRaw: string, xRaw: string, yRaw: string) {
  // Em z=18, x/y chegam a 262143. O limite antigo de dois dígitos rejeitava tiles válidos.
  if (!/^\d{1,2}$/.test(zRaw) || ![xRaw, yRaw].every(value => /^\d{1,6}$/.test(value))) return null
  const z = Number(zRaw), x = Number(xRaw), y = Number(yRaw)
  if (z > MAX_ZOOM || x >= 2 ** z || y >= 2 ** z) return null
  return { z, x, y }
}

export function xyzBbox(z: number, x: number, y: number): string {
  const span = (WORLD_HALF * 2) / 2 ** z
  const minX = -WORLD_HALF + x * span
  const maxX = minX + span
  const maxY = WORLD_HALF - y * span
  const minY = maxY - span
  return `${minX},${minY},${maxX},${maxY}`
}

export function layersForTile(catalog: Catalog, family: Family, z: number, x: number, y: number): Layer[] {
  const n = 2 ** z
  const latitude = (row: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * row / n))) * 180 / Math.PI
  const west = x / n * 360 - 180, east = (x + 1) / n * 360 - 180
  const south = latitude(y + 1), north = latitude(y)
  const familyLayers = catalog.layers.filter(layer => layer.family === family)
  const mosaic = familyLayers.find(layer => /ENRC[_-]?[HL][_-]?BRASIL$/i.test(layer.name))
  if (mosaic) return [mosaic]
  const fullCoverage = familyLayers.find(layer => layer.bounds && layer.bounds[0] <= west && layer.bounds[2] >= east && layer.bounds[1] <= south && layer.bounds[3] >= north)
  if (fullCoverage) return [fullCoverage]
  const intersecting = familyLayers.filter(layer => !layer.bounds || (
    layer.bounds[0] <= east && layer.bounds[2] >= west && layer.bounds[1] <= north && layer.bounds[3] >= south
  ))
  // Fora da cobertura, o WMS ainda devolve o PNG transparente nas dimensões pedidas.
  return intersecting.length ? intersecting : familyLayers
}

async function tile(c: Context<{ Bindings: Bindings }>, family: Family) {
  const coordinates = parseTileCoordinates(c.req.param('z') ?? '', c.req.param('x') ?? '', c.req.param('y') ?? '')
  if (!coordinates) return c.json({ error: 'Coordenadas XYZ fora dos limites suportados', code: 'coordenadas_invalidas' }, 400)
  const { z, x, y } = coordinates
  try {
    const cacheKey = new Request(`${CACHE_ORIGIN}/api/cartas/v3/enrc/${family}/${z}/${x}/${y}`)
    // Um tile já renderizado não depende de uma nova consulta ao catálogo ou ao DECEA.
    const cached = await edgeCache().match(cacheKey)
    if (cached) return new Response(cached.body, { status: cached.status, headers: cached.headers })
    if (!(await checkRateLimit(c as any, `geoaisweb:${clientIp(c as any)}`, 120))) {
      c.header('Retry-After', '60')
      return c.json({ error: 'Limite de tiles excedido', code: 'limite_tiles' }, 429)
    }
    const catalog = await getCatalog(c.env)
    const layers = layersForTile(catalog, family, z, x, y)
    if (!layers.length) return c.json({ error: `O catálogo oficial não publica camada ENRC-${family === 'alta' ? 'H' : 'L'}`, code: 'camada_ausente' }, 404)
    const query = new URLSearchParams({
      SERVICE: 'WMS', VERSION: '1.3.0', REQUEST: 'GetMap', LAYERS: layers.map(layer => layer.name.includes(':') ? layer.name : 'ICA:' + layer.name).join(','),
      STYLES: '', CRS: 'EPSG:3857', BBOX: xyzBbox(z, x, y), WIDTH: '256', HEIGHT: '256', FORMAT: 'image/png', TRANSPARENT: 'TRUE',
      TILED: layers.length === 1 ? 'true' : 'false',
    })
    let data: ArrayBuffer | undefined
    let lastError: unknown
    const endpoints = [...new Set([catalog.endpoint ?? GEOAISWEB_WMS, ...WMS_ENDPOINTS])]
    for (const endpoint of endpoints) {
      const controller = new AbortController()
      const startedAt = Date.now()
      const timeout = setTimeout(() => controller.abort(), 60_000)
      try {
        const upstream = await fetch(`${endpoint}?${query.toString()}`, { signal: controller.signal, headers: { Accept: 'image/png', 'User-Agent': 'ShareBrasil-Cartas/1.0' } })
        if (!upstream.ok) throw new Error('GeoServer GetMap respondeu HTTP ' + upstream.status)
        if (upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'image/png') throw new Error('GeoServer não retornou image/png')
        const body = await upstream.arrayBuffer()
        const signature = new Uint8Array(body, 0, Math.min(body.byteLength, 8))
        if (signature.length !== 8 || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => signature[index] === byte)) throw new Error('GeoServer não retornou um PNG válido')
        data = body
        console.info(`[geoaisweb:${family}] GetMap concluído`, JSON.stringify({ endpoint, elapsedMs: Date.now() - startedAt, status: upstream.status, bytes: body.byteLength }))
        break
      } catch (error) {
        lastError = error
        console.error(`[geoaisweb:${family}] GetMap falhou`, JSON.stringify({ endpoint, elapsedMs: Date.now() - startedAt, timedOut: controller.signal.aborted, error: error instanceof Error ? error.message : String(error) }))
      } finally {
        clearTimeout(timeout)
      }
    }
    if (!data) throw lastError
    const response = new Response(data, { headers: {
      'Content-Type': 'image/png', 'Cache-Control': `public, max-age=${TILE_CACHE_SECONDS}`,
      'X-Map-Source': 'GeoAISWEB/DECEA', 'X-Chart-Family': family,
    } })
    c.executionCtx.waitUntil(edgeCache().put(cacheKey, response.clone()).catch((error: unknown) => console.warn('[geoaisweb:cache]', String(error))))
    return response
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Falha desconhecida ao consultar GeoAISWEB'
    console.error(`[geoaisweb:${family}]`, message)
    return c.json({ error: 'Não foi possível carregar a carta aeronáutica', code: 'falha_cartas', detail: message }, 502)
  }
}

routes.get('/api/cartas/camadas', async c => {
  try {
    if (!(await checkRateLimit(c as any, `geoaisweb:catalog:${clientIp(c as any)}`, 30))) return c.json({ error: 'Limite de consultas excedido' }, 429)
    const catalog = await getCatalog(c.env)
    return c.json({
      source: 'GeoAISWEB/DECEA WMS', endpoint: catalog.endpoint ?? GEOAISWEB_WMS, authRequired: false, supports3857: catalog.supports3857,
      updatedAt: catalog.fetchedAt, validity: null,
      layers: { alta: catalog.layers.filter(layer => layer.family === 'alta'), baixa: catalog.layers.filter(layer => layer.family === 'baixa') },
      available: { alta: catalog.layers.some(layer => layer.family === 'alta'), baixa: catalog.layers.some(layer => layer.family === 'baixa') },
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Falha desconhecida ao consultar GeoAISWEB'
    console.error('[geoaisweb:catalog]', detail)
    return c.json({ error: 'Não foi possível consultar as camadas oficiais do GeoAISWEB', detail }, 502)
  }
})
routes.get('/api/cartas/enrc/alta/:z/:x/:y', c => tile(c, 'alta'))
routes.get('/api/cartas/enrc/baixa/:z/:x/:y', c => tile(c, 'baixa'))

export const geoaiswebRoutes = routes
