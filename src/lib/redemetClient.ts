/**
 * Cliente server-side da API REDEMET/DECEA (meteorologia de aeródromo).
 *
 * A chave `REDMET_API_KEY` vive só no Worker (secret do Cloudflare) e nunca
 * deve ir para o navegador. Documentação oficial:
 * - https://ajuda.decea.mil.br/artigos/api-redemet-aerodromos-info
 * - https://ajuda.decea.mil.br/artigos/api-redemet-mensagem-metar
 * - https://ajuda.decea.mil.br/artigos/api-redemet-mensagem-taf
 * - https://ajuda.decea.mil.br/artigos/api-redemet-mensagem-sigmet
 * - https://ajuda.decea.mil.br/artigos/api-redemet-produtos-radar
 */

const REDEMET_BASE_URL = 'https://api-redemet.decea.mil.br'

export interface RedemetMessage {
  id_localidade?: string
  validade_inicial?: string
  validade_final?: string
  mens?: string
  recebimento?: string
}

export interface RedemetWeather {
  icao: string
  metar: string
  taf: string
  /** Data/hora da observação no formato devolvido pela REDMET (UTC). */
  observedAt: string | null
}

export interface RedemetAirport {
  icao: string
  name: string
  lat: number | null
  lon: number | null
}

function redemetDateHour(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}`
}

/** Formato YYYYMMDDHHII usado por alguns produtos (ex.: SIGMET). */
function redemetDateHourMinute(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${redemetDateHour(date)}${pad(date.getUTCMinutes())}`
}

async function fetchRedemetJson(url: URL, timeoutMs = 12_000): Promise<any> {
  // A REDMET aceita a chave por query (`api_key`) ou pelo header `X-Api-Key`;
  // enviamos os dois (a URL já traz api_key). Nunca logar a URL nem o header.
  const apiKey = url.searchParams.get('api_key') ?? ''
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: 'application/json',
      ...(apiKey ? { 'X-Api-Key': apiKey } : {}),
      'User-Agent': 'ShareBrasil/1.0 (aplicativo aviacao civil; contato@sharebrasil.com.br)',
    },
  })
  if (!response.ok) throw new Error(`REDMET respondeu HTTP ${response.status}`)
  const data: any = await response.json().catch(() => null)
  if (!data || typeof data !== 'object') throw new Error('REDMET retornou resposta inválida')
  // Nunca logar a URL: ela contém api_key.
  if (data.status === false) throw new Error(`REDMET recusou a consulta: ${String(data.message ?? 'erro')}`)
  return data
}

/** Lista localidades brasileiras usando o endpoint oficial REDEMET/status. */
export async function fetchRedemetAirports(apiKey: string): Promise<RedemetAirport[]> {
  const key = apiKey.trim()
  if (!key) throw new Error('REDEMET_API_KEY ausente')
  const url = new URL(`${REDEMET_BASE_URL}/aerodromos/status`)
  url.search = new URLSearchParams({ api_key: key, pais: 'BRASIL' }).toString()
  const payload = await fetchRedemetJson(url)
  const rows = Array.isArray(payload?.data) ? payload.data : []
  return rows.map((row: any): RedemetAirport | null => {
    const icao = String(row?.[0] ?? '').trim().toUpperCase()
    if (!/^[A-Z0-9]{4}$/.test(icao)) return null
    const lat = Number(row?.[2]), lon = Number(row?.[3])
    return {
      icao,
      name: String(row?.[1] ?? icao).trim() || icao,
      lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
      lon: Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : null,
    }
  }).filter((item: RedemetAirport | null): item is RedemetAirport => item !== null)
}

/** Última mensagem (mais recente) de uma lista `data.data[]` da REDMET. */
export function latestRedemetMessage(payload: any, icao: string): RedemetMessage | null {
  const items: any[] = Array.isArray(payload?.data?.data)
    ? payload.data.data
    : Array.isArray(payload?.data)
      ? payload.data
      : []
  const own = items.filter((item) => String(item?.id_localidade ?? '').toUpperCase() === icao)
  const pool = own.length > 0 ? own : items
  if (pool.length === 0) return null
  // A API devolve em ordem cronológica; a última é a mais recente.
  return pool[pool.length - 1] as RedemetMessage
}

function cleanMessage(mens: unknown): string {
  // A REDMET termina METAR/TAF com "="; removemos só o final para o
  // decodeMetar compartilhado reconhecer QNH/temperatura normalmente.
  return String(mens ?? '').replace(/<br\s*\/?>/gi, '\n').trim().replace(/=\s*$/, '').trim()
}

/**
 * Busca METAR + TAF atuais de um aeródromo na REDMET.
 *
 * Estratégia defensiva (o formato de `aerodromos/info` pode não trazer o
 * METAR/TAF codificado):
 * 1. `GET /aerodromos/info?localidade&metar=sim&taf=sim` — se trouxer
 *    `metar`/`taf` codificados no `data`, usa-os.
 * 2. Senão, `GET /mensagens/metar/{icao}` e `GET /mensagens/taf/{icao}`
 *    na janela das últimas 3 horas, pegando a mensagem mais recente.
 * Lança erro se nada utilizável voltar — quem chama cai para a AISWEB.
 */
export async function fetchRedemetWeather(apiKey: string, icaoRaw: string): Promise<RedemetWeather> {
  const icao = icaoRaw.trim().toUpperCase()
  if (!/^[A-Z0-9]{4}$/.test(icao)) throw new Error(`Localidade REDMET inválida: ${icaoRaw}`)
  const key = apiKey.trim()
  if (!key) throw new Error('REDMET_API_KEY ausente')

  const now = new Date()
  const windowStart = new Date(now.getTime() - 3 * 60 * 60 * 1000)
  const dataIni = redemetDateHour(windowStart)
  const dataFim = redemetDateHour(now)

  // 1) Aeródromos/info (condições atuais + METAR/TAF codificados, se houver)
  const infoUrl = new URL(`${REDEMET_BASE_URL}/aerodromos/info`)
  infoUrl.search = new URLSearchParams({
    api_key: key,
    localidade: icao,
    metar: 'sim',
    taf: 'sim',
    datahora: redemetDateHour(now),
  }).toString()
  const info = await fetchRedemetJson(infoUrl)
  const infoData = info?.data && typeof info.data === 'object' ? info.data : {}
  let metar = cleanMessage(infoData?.metar?.metar ?? infoData?.metar ?? infoData?.METAR)
  let taf = cleanMessage(infoData?.taf?.taf ?? infoData?.taf ?? infoData?.TAF)
  const observedAt = typeof infoData?.['Data e Hora'] === 'string' ? infoData['Data e Hora'] : null

  // 2) Mensagens METAR/TAF recentes quando o info não traz o codificado
  const fetchLatest = async (kind: 'metar' | 'taf'): Promise<RedemetMessage | null> => {
    const url = new URL(`${REDEMET_BASE_URL}/mensagens/${kind}/${encodeURIComponent(icao)}`)
    const params = new URLSearchParams({
      api_key: key,
      data_ini: dataIni,
      data_fim: dataFim,
      page_tam: '10',
    })
    if (kind === 'taf') params.set('fim_linha', 'texto')
    url.search = params.toString()
    const payload = await fetchRedemetJson(url)
    return latestRedemetMessage(payload, icao)
  }

  if (!metar) {
    const latest = await fetchLatest('metar')
    metar = cleanMessage(latest?.mens)
  }
  if (!taf) {
    // TAF pode não existir no momento; falha aqui não derruba o METAR.
    try {
      const latest = await fetchLatest('taf')
      taf = cleanMessage(latest?.mens)
    } catch {
      taf = ''
    }
  }

  if (!metar && !taf) throw new Error(`REDMET sem METAR/TAF para ${icao}`)
  return { icao, metar, taf, observedAt }
}

export interface RedemetSigmet {
  fir: string
  numero: string | null
  validadeInicial: string | null
  validadeFinal: string | null
  mensagem: string
  fenomeno: string | null
  fenomenoCompleto: string | null
  cor: string | null
  transparencia: string | null
  /** Polígono [[lat, lon], ...] devolvido pela REDMET. */
  poligono: Array<[number, number]>
}

function parsePoligono(value: unknown): Array<[number, number]> {
  if (!Array.isArray(value)) return []
  const pontos: Array<[number, number]> = []
  for (const par of value) {
    if (!Array.isArray(par)) continue
    const lat = Number(par[0])
    const lon = Number(par[1])
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      pontos.push([lat, lon])
    }
  }
  return pontos
}

/** Normaliza o payload `data.data[]` da REDMET para SIGMETs com polígono. */
export function normalizeRedemetSigmets(payload: any): RedemetSigmet[] {
  const items: any[] = Array.isArray(payload?.data?.data)
    ? payload.data.data
    : Array.isArray(payload?.data)
      ? payload.data
      : []
  return items
    .map((item) => ({
      fir: String(item?.id_fir ?? '').trim(),
      numero: item?.no_mens != null ? String(item.no_mens) : null,
      validadeInicial: typeof item?.validade_inicial === 'string' ? item.validade_inicial : null,
      validadeFinal: typeof item?.validade_final === 'string' ? item.validade_final : null,
      mensagem: cleanMessage(item?.mens),
      fenomeno: typeof item?.fenomeno === 'string' ? item.fenomeno : null,
      fenomenoCompleto: typeof item?.fenomeno_comp === 'string' ? item.fenomeno_comp : null,
      cor: typeof item?.fenomeno_cor === 'string' ? item.fenomeno_cor : null,
      transparencia: typeof item?.fenomeno_transparencia === 'string' ? item.fenomeno_transparencia : null,
      poligono: parsePoligono(item?.lat_lon),
    }))
    .filter((sigmet) => sigmet.mensagem || sigmet.fir)
}

/**
 * SIGMETs vigentes do Brasil na REDMET.
 * `GET /mensagens/sigmet?pais=Brasil&data_ini&data_fim` (YYYYMMDDHHII).
 */
export async function fetchRedemetSigmets(apiKey: string, pais = 'Brasil'): Promise<RedemetSigmet[]> {
  const key = apiKey.trim()
  if (!key) throw new Error('REDMET_API_KEY ausente')
  const now = new Date()
  const inicio = new Date(now.getTime() - 6 * 60 * 60 * 1000)
  const url = new URL(`${REDEMET_BASE_URL}/mensagens/sigmet`)
  url.search = new URLSearchParams({
    api_key: key,
    pais: pais.trim() || 'Brasil',
    data_ini: redemetDateHourMinute(inicio),
    data_fim: redemetDateHourMinute(now),
    page_tam: '150',
  }).toString()
  const payload = await fetchRedemetJson(url)
  return normalizeRedemetSigmets(payload)
}

export interface RedemetSigwx {
  /** URL pública da imagem SIGWX (inferior ou superior). */
  imagemInferior: string | null
  imagemSuperior: string | null
}

function sigwxUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const texto = value.trim()
  if (!/^https?:\/\//i.test(texto)) return null
  try {
    const url = new URL(texto)
    return url.hostname.endsWith('decea.gov.br') || url.hostname.endsWith('decea.mil.br') ? url.toString() : null
  } catch {
    return null
  }
}

/** Aceita o retorno documentado (string com a URL) e variantes JSON defensivas. */
export function normalizeRedemetSigwx(payload: any): RedemetSigwx {
  if (typeof payload === 'string') {
    return { imagemInferior: sigwxUrl(payload), imagemSuperior: null }
  }
  const data = payload?.data ?? payload
  const imagemInferior =
    sigwxUrl(data?.imagem_inferior) ??
    sigwxUrl(data?.siginf) ??
    sigwxUrl(data?.inferior) ??
    sigwxUrl(data?.imagem) ??
    sigwxUrl(data?.url) ??
    sigwxUrl(data)
  const imagemSuperior =
    sigwxUrl(data?.imagem_superior) ?? sigwxUrl(data?.sigsup) ?? sigwxUrl(data?.superior)
  return { imagemInferior, imagemSuperior }
}

/**
 * Carta SIGWX atual. `GET /produtos/sigwx?api_key=...` devolve a URL da imagem
 * (ex.: https://redemet.decea.gov.br/sigwx/.../siginf06.png).
 */
export async function fetchRedemetSigwx(apiKey: string): Promise<RedemetSigwx> {
  const key = apiKey.trim()
  if (!key) throw new Error('REDMET_API_KEY ausente')
  const url = new URL(`${REDEMET_BASE_URL}/produtos/sigwx`)
  url.search = new URLSearchParams({ api_key: key }).toString()
  const response = await fetch(url, {
    signal: AbortSignal.timeout(12_000),
    headers: {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': 'ShareBrasil/1.0 (aplicativo aviacao civil; contato@sharebrasil.com.br)',
    },
  })
  if (!response.ok) throw new Error(`REDMET SIGWX respondeu HTTP ${response.status}`)
  const text = await response.text()
  let payload: any = text.trim()
  try {
    payload = JSON.parse(text)
  } catch {
    // Corpo é a URL pura da imagem, conforme o exemplo oficial.
  }
  const sigwx = normalizeRedemetSigwx(payload)
  if (!sigwx.imagemInferior && !sigwx.imagemSuperior) {
    throw new Error('REDMET SIGWX sem imagem utilizável')
  }
  return sigwx
}

export type RedemetRadarTipo = 'maxcappi' | '10km' | '07km' | '05km' | '03km'

export const REDEMET_RADAR_TIPOS: RedemetRadarTipo[] = ['maxcappi', '10km', '07km', '05km', '03km']

export interface RedemetRadarFrame {
  localidade: string
  nome: string | null
  raioKm: number | null
  centro: [number, number] | null
  limites: { latMin: number; latMax: number; lonMin: number; lonMax: number } | null
  /** URL pública da imagem do eco (domínio oficial DECEA). */
  imagem: string
  data: string | null
}

function numeroOuNull(value: unknown): number | null {
  const numero = Number(value)
  return Number.isFinite(numero) ? numero : null
}

/** Extrai os frames com imagem do payload `data.radar[][]` da REDMET. */
export function normalizeRedemetRadar(payload: any, tipo: RedemetRadarTipo): RedemetRadarFrame[] {
  const grupos: any[] = Array.isArray(payload?.data?.radar) ? payload.data.radar : []
  const frames: RedemetRadarFrame[] = []
  for (const grupo of grupos) {
    const itens = Array.isArray(grupo) ? grupo : [grupo]
    for (const item of itens) {
      const imagem = sigwxUrl(item?.path)
      if (!imagem) continue
      const latCentro = numeroOuNull(item?.lat_center)
      const lonCentro = numeroOuNull(item?.lon_center)
      const latMin = numeroOuNull(item?.lat_min)
      const latMax = numeroOuNull(item?.lat_max)
      const lonMin = numeroOuNull(item?.lon_min)
      const lonMax = numeroOuNull(item?.lon_max)
      frames.push({
        localidade: String(item?.localidade ?? '').trim().toLowerCase(),
        nome: typeof item?.nome === 'string' ? item.nome : null,
        raioKm: numeroOuNull(item?.raio),
        centro: latCentro != null && lonCentro != null ? [latCentro, lonCentro] : null,
        limites:
          latMin != null && latMax != null && lonMin != null && lonMax != null
            ? { latMin, latMax, lonMin, lonMax }
            : null,
        imagem,
        data: typeof item?.data === 'string' ? item.data : null,
      })
    }
  }
  void tipo
  return frames
}

/**
 * Ecos de radar meteorológico REDMET.
 * `GET /produtos/radar/{tipo}?area&anima` — sem `area`, a API devolve o
 * conjunto de radares; mantemos só os frames com imagem utilizável.
 */
export async function fetchRedemetRadar(
  apiKey: string,
  tipoRaw = 'maxcappi',
  areaRaw?: string,
  animaRaw?: string,
): Promise<{ tipo: RedemetRadarTipo; frames: RedemetRadarFrame[] }> {
  const key = apiKey.trim()
  if (!key) throw new Error('REDMET_API_KEY ausente')
  const tipo = (REDEMET_RADAR_TIPOS.includes(tipoRaw as RedemetRadarTipo)
    ? tipoRaw
    : 'maxcappi') as RedemetRadarTipo
  const area = (areaRaw ?? '').trim().toLowerCase()
  const animaNumero = Math.min(15, Math.max(1, Number.parseInt(animaRaw ?? '5', 10) || 5))
  const params = new URLSearchParams({
    api_key: key,
    data: redemetDateHour(new Date()),
    anima: String(animaNumero),
  })
  if (area) params.set('area', area)
  const url = new URL(`${REDEMET_BASE_URL}/produtos/radar/${encodeURIComponent(tipo)}`)
  url.search = params.toString()
  const payload = await fetchRedemetJson(url)
  return { tipo, frames: normalizeRedemetRadar(payload, tipo) }
}
