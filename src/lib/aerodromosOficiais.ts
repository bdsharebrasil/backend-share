import type { Context } from 'hono'
import { cachedFetch } from './cache'
import { fetchAisweb } from './aiswebClient'
import { fetchRedemetAirports } from './redemetClient'

export type AerodromoOficial = {
  icao: string
  name: string
  lat: number | null
  lon: number | null
}

type AerodromosContext = Context<any>

function texto(value: unknown): string {
  return String(value ?? '').trim()
}

function coordenada(value: unknown): number | null {
  const number = Number(String(value ?? '').replace(',', '.'))
  return Number.isFinite(number) ? number : null
}

function normalizarAisweb(data: any): AerodromoOficial[] {
  const items = Array.isArray(data?.item)
    ? data.item
    : data?.item
      ? [data.item]
      : Array.isArray(data)
        ? data
        : []
  return items.map((item: any): AerodromoOficial => {
    const icao = texto(item?.AeroCode ?? item?.IcaoCode ?? item?.icaoCode ?? item?.icao ?? item?.CodICAO).toUpperCase()
    return {
      icao,
      name: texto(item?.nome ?? item?.name ?? item?.AerodromeName) || icao,
      lat: coordenada(item?.latitude ?? item?.lat),
      lon: coordenada(item?.longitude ?? item?.lng ?? item?.lon),
    }
  }).filter((item: AerodromoOficial) => /^[A-Z0-9]{4}$/.test(item.icao))
}

export async function buscarAerodromosOficiais(c: AerodromosContext, cacheKey: string): Promise<{ rows: AerodromoOficial[]; source: 'AISWEB/DECEA' | 'REDEMET/DECEA' }> {
  const aiswebConfigured = Boolean(c.env.AISWEB_API_KEY?.trim() && c.env.AISWEB_API_PASS?.trim())
  const redemetKey = c.env.REDEMET_API_KEY?.trim() || c.env.REDMET_API_KEY?.trim()
  if (!aiswebConfigured && !redemetKey) throw new Error('API oficial de aeródromos não configurada')

  try {
    if (!aiswebConfigured) throw new Error('AISWEB não configurada')
    const data = await cachedFetch(c, `${cacheKey}-aisweb`, 1800, () => fetchAisweb(c, 'rotaer', {}))
    return { rows: normalizarAisweb(data), source: 'AISWEB/DECEA' }
  } catch (error) {
    if (!redemetKey) throw error
    const rows = await cachedFetch(c, `${cacheKey}-redemet`, 1800, () => fetchRedemetAirports(redemetKey))
    console.warn('[aerodromos-oficiais] AISWEB indisponível; usando REDEMET', error instanceof Error ? error.message : String(error))
    return { rows, source: 'REDEMET/DECEA' }
  }
}
