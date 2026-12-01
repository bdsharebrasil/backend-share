import { Hono, type Context } from 'hono'
import { XMLParser } from 'fast-xml-parser'
import { checkRateLimit, clientIp } from '../lib/cache'

type Bindings = { RATE_LIMITER: DurableObjectNamespace }
type Family = 'alta' | 'baixa'
type Layer = { name: string; title: string; family: Family }
type Catalog = { layers: Layer[]; supports3857: boolean; fetchedAt: string }

export const GEOAISWEB_WMS = 'https://geoaisweb.decea.mil.br/geoserver/ows'
const CACHE_ORIGIN = 'https://worker-cache.share-brasil.invalid'
const CAPABILITIES_CACHE = CACHE_ORIGIN + '/geoaisweb/v2/capabilities'
const MAX_ZOOM = 18
const WORLD_HALF = 20037508.342789244
const TILE_CACHE_SECONDS = 300
const routes = new Hono<{ Bindings: Bindings }>()
let catalogPending: Promise<Catalog> | undefined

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
    // Classificar pelo identificador primeiro: títulos de grupos podem mencionar ambas as famílias.
    const familyOf = (text: string): Family | null => {
      const normalized = text.toUpperCase().replace(/[^A-Z0-9]/g, '')
      return normalized.includes('ENRCH') ? 'alta' : normalized.includes('ENRCL') ? 'baixa' : null
    }
    const family = familyOf(name) ?? familyOf(title)
    if (name && family && supported && !layers.some(item => item.name === name)) {
      layers.push({ name, title: title || name, family })
      supports3857 = true
    }
    for (const child of list(layer.Layer)) visit(child, supported)
  }
  for (const layer of list(root?.Capability?.Layer)) visit(layer, false)
  return { layers, supports3857, fetchedAt: new Date().toISOString() }
}

async function getCatalog(): Promise<Catalog> {
  if (catalogPending) return catalogPending
  catalogPending = (async () => {
    const cache = caches.default
    const cacheKey = new Request(CAPABILITIES_CACHE)
    const cached = await cache.match(cacheKey)
    if (cached) return cached.json<Catalog>()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8_000)
    try {
      const url = new URL(GEOAISWEB_WMS)
      url.search = new URLSearchParams({ service: 'WMS', version: '1.1.1', request: 'GetCapabilities' }).toString()
      const response = await fetch(url, { signal: controller.signal, headers: { Accept: 'text/xml,application/xml', 'User-Agent': 'ShareBrasil-Cartas/1.0' } })
      if (!response.ok) throw new Error('GeoServer GetCapabilities respondeu HTTP ' + response.status)
      const catalog = parseCatalog(await response.text())
      if (!catalog.supports3857) throw new Error('O catálogo oficial não publica camadas ENRC em EPSG:3857')
      const payload = new Response(JSON.stringify(catalog), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } })
      await cache.put(cacheKey, payload).catch(error => console.warn('[geoaisweb:cache]', String(error)))
      return catalog
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new Error('Timeout ao consultar o GeoServer oficial após 8000ms')
      throw error
    } finally {
      clearTimeout(timeout)
    }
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

async function tile(c: Context<{ Bindings: Bindings }>, family: Family) {
  const coordinates = parseTileCoordinates(c.req.param('z') ?? '', c.req.param('x') ?? '', c.req.param('y') ?? '')
  if (!coordinates) return c.json({ error: 'Coordenadas XYZ fora dos limites suportados', code: 'coordenadas_invalidas' }, 400)
  const { z, x, y } = coordinates
  try {
    const cacheKey = new Request(`${CACHE_ORIGIN}/api/cartas/v2/enrc/${family}/${z}/${x}/${y}`)
    // Um tile já renderizado não depende de uma nova consulta ao catálogo ou ao DECEA.
    const cached = await caches.default.match(cacheKey)
    if (cached) return new Response(cached.body, { status: cached.status, headers: cached.headers })
    if (!(await checkRateLimit(c as any, `geoaisweb:${clientIp(c as any)}`, 120))) {
      c.header('Retry-After', '60')
      return c.json({ error: 'Limite de tiles excedido', code: 'limite_tiles' }, 429)
    }
    const catalog = await getCatalog()
    const layers = catalog.layers.filter(layer => layer.family === family)
    if (!layers.length) return c.json({ error: `O catálogo oficial não publica camada ENRC-${family === 'alta' ? 'H' : 'L'}`, code: 'camada_ausente' }, 404)
    const query = new URLSearchParams({
      SERVICE: 'WMS', VERSION: '1.1.1', REQUEST: 'GetMap', LAYERS: layers.map(layer => layer.name).join(','),
      STYLES: '', SRS: 'EPSG:3857', BBOX: xyzBbox(z, x, y), WIDTH: '256', HEIGHT: '256', FORMAT: 'image/png', TRANSPARENT: 'TRUE',
      EXCEPTIONS: 'application/vnd.ogc.se_xml',
    })
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 12_000)
    let data: ArrayBuffer
    try {
      const upstream = await fetch(`${GEOAISWEB_WMS}?${query.toString()}`, { signal: controller.signal, headers: { Accept: 'image/png', 'User-Agent': 'ShareBrasil-Cartas/1.0' } })
      if (!upstream.ok) throw new Error('GeoServer GetMap respondeu HTTP ' + upstream.status)
      const contentType = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      if (contentType !== 'image/png') throw new Error('GeoServer não retornou image/png')
      data = await upstream.arrayBuffer()
      const signature = new Uint8Array(data, 0, Math.min(data.byteLength, 8))
      if (signature.length !== 8 || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => signature[index] === byte)) {
        throw new Error('GeoServer não retornou um PNG válido')
      }
    } finally {
      clearTimeout(timeout)
    }
    const response = new Response(data, { headers: {
      'Content-Type': 'image/png', 'Cache-Control': `public, max-age=${TILE_CACHE_SECONDS}`,
      'X-Map-Source': 'GeoAISWEB/DECEA', 'X-Chart-Family': family,
    } })
    c.executionCtx.waitUntil(caches.default.put(cacheKey, response.clone()).catch(error => console.warn('[geoaisweb:cache]', String(error))))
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
    const catalog = await getCatalog()
    return c.json({
      source: 'GeoAISWEB/DECEA WMS', endpoint: GEOAISWEB_WMS, authRequired: false, supports3857: catalog.supports3857,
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
