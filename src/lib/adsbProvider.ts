// Verificar termos de uso e limites dos provedores para uso comercial em produção.

export type PosicaoAeronave = {
  hex: string
  matricula: string | null
  callsign: string | null
  lat: number
  lon: number
  alt_ft: number | null
  no_solo: boolean
  gs_kt: number | null
  rumo_graus: number | null
  vs_fpm: number | null
  visto_ha_s: number | null
  observado_em_ms?: number | null
  squawk: string | null
  fonte: string
}

type ReadsbAircraft = Record<string, unknown>
type ResultadoConsulta = { posicoes: PosicaoAeronave[]; disponivel: boolean }

const CACHE_TTL_MS = 10_000
// A API anônima do adsb.lol tem cota diária. Não insistir a cada atualização do painel.
const FALLBACK_TTL_MS = 180_000
const FALLBACK_COM_SINAL_TTL_MS = 45_000
const cache = new Map<string, { expiraEm: number; posicoes: PosicaoAeronave[]; disponivel: boolean }>()
const cacheFallback = new Map<string, { consultadoEm: number; resultado: ResultadoConsulta }>()
const pendentes = new Map<string, Promise<ResultadoConsulta>>()
let ultimoProvedorIndisponivel = false
let provedorConfigurado = ''

export function configurarProvedor(valor: string | undefined): void {
  provedorConfigurado = String(valor || '').trim().toLowerCase()
}

export function normalizarMatricula(valor: string): string {
  return String(valor || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/** Os provedores podem indexar PT-WSR ou PTWSR; consultar ambas sem duplicar a aeronave. */
export function variantesMatricula(valor: string): string[] {
  const simples = normalizarMatricula(valor)
  if (!simples) return []
  const prefixoBrasil = simples.match(/^(PP|PR|PS|PT)([A-Z0-9]{3})$/)
  return [...new Set(prefixoBrasil ? [`${prefixoBrasil[1]}-${prefixoBrasil[2]}`, simples] : [simples])]
}

function numero(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function correspondeAoIdentificador(posicao: PosicaoAeronave, hex: string[], matriculas: string[]): boolean {
  return hex.includes(posicao.hex)
    || matriculas.includes(normalizarMatricula(posicao.matricula || ''))
    || matriculas.includes(normalizarMatricula(posicao.callsign || ''))
}

function normalizar(item: ReadsbAircraft, fonte: string, recebidoEm: number): PosicaoAeronave | null {
  const lat = numero(item.lat)
  const lon = numero(item.lon)
  const hex = String(item.hex || '').trim().toUpperCase()
  if (!/^[0-9A-F]{6}$/.test(hex) || lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
  const altitude = item.alt_baro === 'ground' ? null : numero(item.alt_baro)
  const visto = numero(item.seen_pos) ?? numero(item.seen)
  return {
    hex,
    matricula: String(item.r || '').trim().toUpperCase() || null,
    callsign: String(item.flight || '').trim().toUpperCase() || null,
    lat,
    lon,
    alt_ft: altitude,
    no_solo: item.alt_baro === 'ground' || item.ground === true,
    gs_kt: numero(item.gs),
    rumo_graus: numero(item.track),
    vs_fpm: numero(item.baro_rate),
    visto_ha_s: visto,
    observado_em_ms: visto !== null && visto >= 0 ? recebidoEm - visto * 1000 : null,
    squawk: String(item.squawk || '').trim() || null,
    fonte,
  }
}

function endpoint(provedor: string, tipo: 'hex' | 'reg' | 'callsign', identificadores: string[]): string {
  const base = provedor === 'airplanes_live' ? 'https://api.airplanes.live' : 'https://api.adsb.lol'
  return `${base}/v2/${tipo}/${encodeURIComponent(identificadores.join(','))}`
}

/** Faz uma consulta em lote, sem transformar 1 erro HTTP em falha de todas as aeronaves. */
async function consultar(provedor: string, hex: string[], matriculas: string[]): Promise<ResultadoConsulta> {
  const alternativas = [...new Set(matriculas.flatMap(variantesMatricula))]
  const consultas: Array<{ tipo: 'hex' | 'reg' | 'callsign'; ids: string[] }> = []
  // A matrícula é prioritária porque o HEX informado no cadastro pode estar desatualizado.
  if (alternativas.length) consultas.push({ tipo: 'reg', ids: alternativas })
  if (hex.length) consultas.push({ tipo: 'hex', ids: hex })
  // Quando o cadastro do provedor não associa a matrícula ao Mode-S, o transponder
  // pode ainda anunciar PTWSR como callsign. A correspondência é validada no painel.
  if (matriculas.length) consultas.push({ tipo: 'callsign', ids: matriculas })
  if (!consultas.length) return { posicoes: [], disponivel: true }

  let respondeu = false
  let respostasOk = 0
  let aeronavesRecebidas = 0
  let posicoesValidas = 0
  let correspondencias = 0
  const idadesCorrespondentes: Array<number | null> = []
  const unicas = new Map<string, PosicaoAeronave>()
  for (const [indice, { tipo, ids }] of consultas.entries()) {
    // Airplanes.live limita as consultas públicas por segundo. Não fazer
    // tentativas consecutivas instantâneas quando a matrícula não é encontrada.
    if (indice > 0) await new Promise<void>((resolve) => setTimeout(resolve, 1100))
    const controlador = new AbortController()
    const timer = setTimeout(() => controlador.abort(), 6_000)
    try {
      const resposta = await fetch(endpoint(provedor, tipo, ids), {
        signal: controlador.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'ShareBrasil/1.0 (contato@sharebrasil.com.br)',
        },
        cf: { cacheTtl: 0 },
      })
      if (!resposta.ok) throw new Error(`adsb_${provedor}_${resposta.status}`)
      const corpo = await resposta.json() as { ac?: ReadsbAircraft[] }
      respondeu = true
      respostasOk += 1
      const recebidoEm = Date.now()
      const aeronaves = Array.isArray(corpo.ac) ? corpo.ac : []
      aeronavesRecebidas += aeronaves.length
      for (const bruto of aeronaves) {
        const item = normalizar(bruto, provedor, recebidoEm)
        if (!item) continue
        posicoesValidas += 1
        if (!correspondeAoIdentificador(item, hex, matriculas)) continue
        correspondencias += 1
        idadesCorrespondentes.push(item.visto_ha_s)
        const atual = unicas.get(item.hex)
        if (!atual || (item.visto_ha_s ?? Infinity) < (atual.visto_ha_s ?? Infinity)) unicas.set(item.hex, item)
      }
      // Só encerrar cedo quando a quantidade esperada tiver posição com idade válida.
      const recentes = [...unicas.values()].filter((item) => item.visto_ha_s !== null && item.visto_ha_s >= 0 && item.visto_ha_s <= 120).length
      if (recentes >= Math.max(hex.length, matriculas.length)) break
    } catch (erro) {
      console.warn('[rastreio/provedor] consulta falhou', provedor, tipo, erro instanceof Error ? erro.message : erro)
    } finally {
      clearTimeout(timer)
    }
  }
  const posicoes = envelhecer({ posicoes: [...unicas.values()], disponivel: respondeu }, Date.now()).posicoes
  const temPosicaoUtil = posicoes.some((item) => item.visto_ha_s !== null && item.visto_ha_s >= 0 && item.visto_ha_s <= 120)
  if (!temPosicaoUtil) {
    console.info('[rastreio/provedor] sem posição ADS-B utilizável', JSON.stringify({
      provedor,
      consultas: consultas.map(({ tipo }) => tipo),
      respostasHttpOk: respostasOk,
      aeronavesRecebidas,
      posicoesValidas,
      correspondencias,
      idadesCorrespondentes,
    }))
  }
  return { posicoes, disponivel: respondeu }
}

/** Não reciclar um ponto de 3 minutos atrás como se tivesse sido visto agora. */
function envelhecer(resultado: ResultadoConsulta, consultadoEm: number): ResultadoConsulta {
  const segundos = Math.max(0, (Date.now() - consultadoEm) / 1000)
  return {
    disponivel: resultado.disponivel,
    posicoes: resultado.posicoes.map((posicao) => ({
      ...posicao,
      visto_ha_s: posicao.observado_em_ms != null ? Math.max(0, (Date.now() - posicao.observado_em_ms) / 1000)
        : posicao.visto_ha_s === null ? null : posicao.visto_ha_s + segundos,
    })),
  }
}

function combinar(resultados: ResultadoConsulta[]): ResultadoConsulta {
  const posicoes = new Map<string, PosicaoAeronave>()
  for (const resultado of resultados) {
    for (const posicao of resultado.posicoes) {
      const atual = posicoes.get(posicao.hex)
      const idadePosicao = posicao.visto_ha_s !== null && posicao.visto_ha_s >= 0 ? posicao.visto_ha_s : Infinity
      const idadeAtual = atual?.visto_ha_s !== null && atual?.visto_ha_s !== undefined && atual.visto_ha_s >= 0 ? atual.visto_ha_s : Infinity
      if (!atual || idadePosicao < idadeAtual) posicoes.set(posicao.hex, posicao)
    }
  }
  return { posicoes: [...posicoes.values()], disponivel: resultados.some((resultado) => resultado.disponivel) }
}

async function buscarSemCache(hex: string[], matriculas: string[]): Promise<ResultadoConsulta> {
  const primario = provedorConfigurado === 'adsb_lol' ? 'adsb_lol' : 'airplanes_live'
  const secundario = primario === 'airplanes_live' ? 'adsb_lol' : 'airplanes_live'
  const principal = await consultar(primario, hex, matriculas)
  const esperado = Math.max(hex.length, matriculas.length)
  const recentes = principal.posicoes.filter((item) => item.visto_ha_s !== null && item.visto_ha_s >= 0 && item.visto_ha_s <= 120).length
  // Uma aeronave visível em outra rede pode faltar na primeira, mesmo com resposta HTTP 200.
  if (principal.disponivel && recentes >= esperado) return principal

  const chave = `${secundario}:${hex.join(',')}:${matriculas.join(',')}`
  const anterior = cacheFallback.get(chave)
  let outraFonte: ResultadoConsulta
  const validade = anterior?.resultado.posicoes.some(p => p.visto_ha_s != null && p.visto_ha_s <= 120)
    ? FALLBACK_COM_SINAL_TTL_MS : FALLBACK_TTL_MS
  if (anterior && Date.now() - anterior.consultadoEm < validade) {
    outraFonte = envelhecer(anterior.resultado, anterior.consultadoEm)
  } else {
    outraFonte = await consultar(secundario, hex, matriculas)
    // Evita esgotar a cota anônima, inclusive quando a fonte retorna vazio/429.
    if (cacheFallback.size > 300) cacheFallback.clear()
    cacheFallback.set(chave, { consultadoEm: Date.now(), resultado: outraFonte })
  }
  return combinar([principal, outraFonte])
}

type IdentificadoresAdsb = { hex: string[]; matriculas: string[] }

export async function buscarResultadoPosicoes(opts: IdentificadoresAdsb): Promise<ResultadoConsulta> {
  const hex = [...new Set(opts.hex.map((item) => item.trim().toUpperCase()).filter((item) => /^[0-9A-F]{6}$/.test(item)))].sort()
  const matriculas = [...new Set(opts.matriculas.map(normalizarMatricula).filter(Boolean))].sort()
  const chave = `${provedorConfigurado}:${hex.join(',')}|${matriculas.join(',')}`
  if (!hex.length && !matriculas.length) return { posicoes: [], disponivel: true }
  const armazenado = cache.get(chave)
  if (armazenado && armazenado.expiraEm > Date.now()) {
    return envelhecer(
      { posicoes: armazenado.posicoes, disponivel: armazenado.disponivel },
      armazenado.expiraEm - CACHE_TTL_MS,
    )
  }
  const existente = pendentes.get(chave)
  if (existente) return envelhecer(await existente, Date.now())
  const pendente = buscarSemCache(hex, matriculas)
  pendentes.set(chave, pendente)
  try {
    const resultado = await pendente
    cache.set(chave, {
      expiraEm: Date.now() + CACHE_TTL_MS,
      posicoes: resultado.posicoes,
      disponivel: resultado.disponivel,
    })
    return envelhecer(resultado, Date.now())
  } finally {
    pendentes.delete(chave)
  }
}

export async function buscarPosicoes(opts: IdentificadoresAdsb): Promise<PosicaoAeronave[]> {
  const resultado = await buscarResultadoPosicoes(opts)
  ultimoProvedorIndisponivel = !resultado.disponivel
  return resultado.posicoes
}

export function provedorIndisponivel(): boolean {
  return ultimoProvedorIndisponivel
}

/** Consulta regional separada da frota. Chave própria com cota adequada para o painel. */
export const RADAR_SBCY = { icao: 'SBCY', lat: -15.65, lon: -56.1175, raio_nm: 35 } as const
export const RADAR_INTERVALO_MS = 120_000
export type RadarRegional = { atualizado_em: string; aeronaves: PosicaoAeronave[]; disponivel: boolean; proxima_consulta_em?: number }
let radarRegionalCache: { ate: number; resultado: RadarRegional } | undefined
let radarRegionalPendente: Promise<RadarRegional> | undefined

export async function buscarRadarSbcy(apiKey: string): Promise<RadarRegional> {
  const agora = Date.now()
  if (radarRegionalCache && radarRegionalCache.ate > agora) return radarRegionalCache.resultado
  if (radarRegionalPendente) return radarRegionalPendente
  const consultarRadar = async (): Promise<RadarRegional> => {
    const controlador = new AbortController()
    const timer = setTimeout(() => controlador.abort(), 6000)
    let espera = RADAR_INTERVALO_MS
    let resultado: RadarRegional = { atualizado_em: new Date().toISOString(), aeronaves: [], disponivel: false }
    try {
      const { lat, lon, raio_nm } = RADAR_SBCY
      const resposta = await fetch(`https://api.adsb.lol/v2/point/${lat}/${lon}/${raio_nm}`, {
        signal: controlador.signal, headers: { Accept: 'application/json', 'x-api-key': apiKey },
        cf: { cacheTtl: 0 },
      })
      if (resposta.status === 429) {
        const retry = resposta.headers.get('Retry-After')
        const segundos = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : retry ? Date.parse(retry) - Date.now() : 0
        espera = Math.max(180_000, Number.isFinite(segundos) ? segundos : 0)
      } else if (resposta.ok) {
        const corpo = await resposta.json() as { ac?: ReadsbAircraft[] }
        const recebido = Date.now()
        const posicoes = new Map<string, PosicaoAeronave>()
        for (const bruto of Array.isArray(corpo.ac) ? corpo.ac : []) {
          const posicao = normalizar(bruto, 'adsb_lol', recebido)
          if (!posicao || posicao.visto_ha_s == null || posicao.visto_ha_s < 0 || posicao.visto_ha_s > 120) continue
          const atual = posicoes.get(posicao.hex)
          if (!atual || (atual.visto_ha_s ?? Infinity) > posicao.visto_ha_s) posicoes.set(posicao.hex, posicao)
        }
        resultado = { atualizado_em: new Date(recebido).toISOString(), aeronaves: [...posicoes.values()], disponivel: true }
      }
    } catch { espera = RADAR_INTERVALO_MS }
    finally { clearTimeout(timer) }
    resultado.proxima_consulta_em = Date.now() + espera
    radarRegionalCache = { ate: resultado.proxima_consulta_em, resultado }
    return resultado
  }
  radarRegionalPendente = consultarRadar()
  try { return await radarRegionalPendente } finally { radarRegionalPendente = undefined }
}
