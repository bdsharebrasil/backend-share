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
export type ResultadoConsulta = { posicoes: PosicaoAeronave[]; disponivel: boolean; retry_after_s?: number; consultado_em_ms?: number }
export type BuscadorCompartilhado = (hex: string[], matriculas: string[]) => Promise<ResultadoConsulta | null>

const CACHE_TTL_COM_CHAVE_MS = 20_000
// Abaixo dos 30 s de "ao_vivo": com 120 s a própria cache envelhecia a posição e o mapa perdia o sinal ao vivo mesmo com cota. Em 429 vale o Retry-After.
const CACHE_TTL_SEM_CHAVE_MS = 20_000
const FALLBACK_TTL_COM_POSICAO_MS = 2 * 60_000
const FALLBACK_TTL_VAZIO_MS = 30_000
const PROVEDORES_FALLBACK = ['adsb_fi', 'airplanes_live'] as const
type ProvedorAdsb = 'adsb_lol' | (typeof PROVEDORES_FALLBACK)[number]

const cache = new Map<string, { expiraEm: number; consultadoEm: number; posicoes: PosicaoAeronave[]; disponivel: boolean }>()
const cacheFallback = new Map<string, { consultadoEm: number; resultado: ResultadoConsulta }>()
const pendentes = new Map<string, Promise<ResultadoConsulta>>()
const bloqueadoAtePorProvedor = new Map<string, number>()
let ultimoProvedorIndisponivel = false
let provedorConfigurado: ProvedorAdsb = 'adsb_lol'
let apiKey = ''
let buscadorCompartilhado: BuscadorCompartilhado | undefined

function normalizarProvedor(valor: string | undefined): ProvedorAdsb {
  const solicitado = String(valor || '').trim().toLowerCase()
  if (solicitado === 'adsb_fi') return 'adsb_fi'
  if (solicitado === 'airplanes_live') return 'airplanes_live'
  if (solicitado && solicitado !== 'adsb_lol') {
    console.warn('[rastreio/provedor] provedor não suportado; usando adsb.lol', solicitado)
  }
  return 'adsb_lol'
}

function provedorBloqueadoAte(provedor: string): number {
  return bloqueadoAtePorProvedor.get(provedor) ?? 0
}

function bloquearProvedor(provedor: string, segundos: number): void {
  const ate = Date.now() + Math.max(30, segundos) * 1000
  bloqueadoAtePorProvedor.set(provedor, Math.max(provedorBloqueadoAte(provedor), ate))
}

export function configurarProvedor(valor: string | undefined, chave?: string): void {
  provedorConfigurado = normalizarProvedor(valor)
  apiKey = String(chave || '').trim()
}

/** Cache único entre cron e painel (Durable Object): sem isso cada isolate consome a cota do provedor separadamente. */
export function configurarCacheCompartilhado(buscador: BuscadorCompartilhado | undefined): void {
  buscadorCompartilhado = buscador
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
  const lista = encodeURIComponent(identificadores.join(','))
  if (provedor === 'adsb_fi') {
    const caminho = tipo === 'reg' ? 'registration' : tipo === 'hex' ? 'icao' : 'callsign'
    return `https://opendata.adsb.fi/api/v2/${caminho}/${lista}`
  }
  if (provedor === 'airplanes_live') {
    return `https://api.airplanes.live/v2/${tipo}/${lista}`
  }
  return `https://api.adsb.lol/v2/${tipo}/${lista}`
}

/** Faz uma consulta em lote, sem transformar 1 erro HTTP em falha de todas as aeronaves. */
async function consultar(provedor: string, hex: string[], matriculas: string[]): Promise<ResultadoConsulta> {
  const agora = Date.now()
  if (agora < provedorBloqueadoAte(provedor)) {
    return { posicoes: [], disponivel: false, retry_after_s: Math.ceil((provedorBloqueadoAte(provedor) - agora) / 1000) }
  }
  const alternativas = [...new Set(matriculas.flatMap(variantesMatricula))]
  // Uma chamada em lote por consulta: HEX quando já cobre os alvos, senão matrícula.
  const usarHex = hex.length > 0 && (matriculas.length === 0 || hex.length >= matriculas.length)
  const consultas: Array<{ tipo: 'hex' | 'reg'; ids: string[] }> = usarHex
    ? [{ tipo: 'hex', ids: hex }]
    : alternativas.length ? [{ tipo: 'reg', ids: alternativas }]
      : hex.length ? [{ tipo: 'hex', ids: hex }] : []
  if (!consultas.length) return { posicoes: [], disponivel: true }

  let respondeu = false
  let respostasOk = 0
  let aeronavesRecebidas = 0
  let posicoesValidas = 0
  let correspondencias = 0
  const idadesCorrespondentes: Array<number | null> = []
  const unicas = new Map<string, PosicaoAeronave>()
  for (const [indice, { tipo, ids }] of consultas.entries()) {
    // Evitar consultas consecutivas desnecessárias à API pública.
    if (indice > 0) await new Promise<void>((resolve) => setTimeout(resolve, 1100))
    const controlador = new AbortController()
    const timer = setTimeout(() => controlador.abort(), 6_000)
    try {
      const resposta = await fetch(endpoint(provedor, tipo, ids), {
        signal: controlador.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'ShareBrasil/1.0 (contato@sharebrasil.com.br)',
          ...(provedor === 'adsb_lol' && apiKey ? { 'x-api-key': apiKey } : {}),
        },
        cf: { cacheTtl: 0 },
      })
      if (resposta.status === 429) {
        const retry = resposta.headers.get('Retry-After')?.trim()
        const segundos = retry && /^\d+$/.test(retry) ? Math.max(30, Number(retry)) : 180
        bloquearProvedor(provedor, segundos)
        throw new Error(`adsb_${provedor}_429_retry_${segundos}`)
      }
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
  const bloqueado = provedorBloqueadoAte(provedor)
  return { posicoes, disponivel: respondeu, retry_after_s: bloqueado > Date.now() ? Math.ceil((bloqueado - Date.now()) / 1000) : undefined }
}

/** Não reciclar um ponto de 3 minutos atrás como se tivesse sido visto agora. */
function envelhecer(resultado: ResultadoConsulta, consultadoEm: number): ResultadoConsulta {
  const segundos = Math.max(0, (Date.now() - consultadoEm) / 1000)
  return {
    ...resultado,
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
  return { posicoes: [...posicoes.values()], disponivel: resultados.some((resultado) => resultado.disponivel), retry_after_s: resultados.find(resultado => resultado.retry_after_s)?.retry_after_s }
}

function contagemRecentes(posicoes: PosicaoAeronave[]): number {
  return posicoes.filter((item) => item.visto_ha_s !== null && item.visto_ha_s >= 0 && item.visto_ha_s <= 120).length
}

async function consultarComRecuperacaoHex(provedor: ProvedorAdsb, hex: string[], matriculas: string[]): Promise<ResultadoConsulta> {
  const principal = await consultar(provedor, hex, matriculas)
  const esperado = Math.max(hex.length, matriculas.length)
  if (principal.retry_after_s || contagemRecentes(principal.posicoes) >= esperado || !hex.length || hex.length >= matriculas.length) {
    return principal
  }

  // Só tenta recuperar pelo HEX quando a busca em lote por matrícula não encontrou
  // cobertura suficiente; respostas vazias expiram rápido (30 s) para não perder decolagens.
  const chave = `${provedor}:hex:${hex.join(',')}`
  const anterior = cacheFallback.get(chave)
  const ttlAnterior = anterior?.resultado.posicoes.length ? FALLBACK_TTL_COM_POSICAO_MS : FALLBACK_TTL_VAZIO_MS
  if (anterior && Date.now() - anterior.consultadoEm < ttlAnterior) {
    return combinar([principal, envelhecer(anterior.resultado, anterior.consultadoEm)])
  }

  const porHex = await consultar(provedor, hex, [])
  if (cacheFallback.size > 300) cacheFallback.clear()
  cacheFallback.set(chave, { consultadoEm: Date.now(), resultado: porHex })
  return combinar([principal, porHex])
}

async function buscarSemCache(hex: string[], matriculas: string[]): Promise<ResultadoConsulta> {
  const esperado = Math.max(hex.length, matriculas.length)
  const ordem: ProvedorAdsb[] = [
    provedorConfigurado,
    ...PROVEDORES_FALLBACK.filter((item) => item !== provedorConfigurado),
  ]

  const resultados: ResultadoConsulta[] = []
  for (const provedor of ordem) {
    const parcial = await consultarComRecuperacaoHex(provedor, hex, matriculas)
    resultados.push(parcial)
    const combinado = combinar(resultados)
    if (contagemRecentes(combinado.posicoes) >= esperado) {
      return combinado
    }
  }

  const final = combinar(resultados)
  if (!final.disponivel) {
    const menorEspera = Math.min(...resultados.map((item) => item.retry_after_s ?? Infinity))
    if (Number.isFinite(menorEspera)) final.retry_after_s = menorEspera
  }
  return final
}

type IdentificadoresAdsb = { hex: string[]; matriculas: string[] }

export async function buscarResultadoPosicoes(opts: IdentificadoresAdsb): Promise<ResultadoConsulta> {
  const hex = [...new Set(opts.hex.map((item) => item.trim().toUpperCase()).filter((item) => /^[0-9A-F]{6}$/.test(item)))].sort()
  const matriculas = [...new Set(opts.matriculas.map(normalizarMatricula).filter(Boolean))].sort()
  const chave = `${provedorConfigurado}:${hex.join(',')}|${matriculas.join(',')}`
  if (!hex.length && !matriculas.length) return { posicoes: [], disponivel: true }
  const ttlCache = apiKey ? CACHE_TTL_COM_CHAVE_MS : CACHE_TTL_SEM_CHAVE_MS
  const armazenado = cache.get(chave)
  if (armazenado && armazenado.expiraEm > Date.now()) {
    return envelhecer(
      { posicoes: armazenado.posicoes, disponivel: armazenado.disponivel },
      armazenado.consultadoEm,
    )
  }
  const existente = pendentes.get(chave)
  if (existente) return envelhecer(await existente, Date.now())
  const pendente = buscadorCompartilhado
    ? (async () => {
        try {
          return (await buscadorCompartilhado(hex, matriculas)) ?? await buscarSemCache(hex, matriculas)
        } catch {
          return buscarSemCache(hex, matriculas)
        }
      })()
    : buscarSemCache(hex, matriculas)
  pendentes.set(chave, pendente)
  try {
    const bruto = await pendente
    const resultado: ResultadoConsulta = { ...bruto, consultado_em_ms: bruto.consultado_em_ms ?? Date.now() }
    ultimoProvedorIndisponivel = !resultado.disponivel
    const ttlEfetivo = resultado.retry_after_s ? Math.max(30_000, Math.min(300_000, resultado.retry_after_s * 1000)) : ttlCache
    const restanteMs = Math.max(0, resultado.consultado_em_ms! + ttlEfetivo - Date.now())
    if (restanteMs > 0) {
      cache.set(chave, {
        expiraEm: Date.now() + restanteMs,
        consultadoEm: resultado.consultado_em_ms!,
        posicoes: resultado.posicoes,
        disponivel: resultado.disponivel,
      })
    }
    return envelhecer(resultado, resultado.consultado_em_ms!)
  } finally {
    pendentes.delete(chave)
  }
}

/** Consulta direta ao provedor, sem cache local nem compartilhado. Usada pelo Durable Object que faz o cache único. */
export async function buscarDiretoPosicoes(hex: string[], matriculas: string[]): Promise<ResultadoConsulta> {
  const hexLimpo = [...new Set(hex.map((item) => item.trim().toUpperCase()).filter((item) => /^[0-9A-F]{6}$/.test(item)))].sort()
  const matriculasLimpas = [...new Set(matriculas.map(normalizarMatricula).filter(Boolean))].sort()
  const resultado = await buscarSemCache(hexLimpo, matriculasLimpas)
  return { ...resultado, consultado_em_ms: resultado.consultado_em_ms ?? Date.now() }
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
