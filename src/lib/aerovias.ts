export interface SegmentoWfs {
  geometry?: { type?: string; coordinates?: number[][] }
  properties?: Record<string, unknown>
}

export interface PerfilAerovia {
  minimoFt?: number | null
  maximoFt?: number | null
  tetoFt?: number | null
  maximoEstimadoFt?: number | null
  rvsm: boolean
  pbn: boolean
}

type No = { ident: string; lat: number; lon: number }
type Aresta = { de: string; para: string; aerovia: string; comprimento: number; minimo: number; maximo: number; rumo: number; tipo: string; emenda: string }

const numero = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').trim())
  return Number.isFinite(n) ? n : null
}
const ident = (v: unknown) => String(v ?? '').trim().toUpperCase()
const distanciaNm = (a: No, b: No) => {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2
  return 3440.065 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
}

function limitFt(value: unknown, unit: unknown): number | null {
  const n = numero(value)
  if (n == null) return null
  const u = ident(unit)
  if (u === 'FL') return n * 100
  if (u === 'FT' || u === 'F') return n
  return null
}

/**
 * Busca uma cadeia contígua de fixos em segmentos WFS DECEA. Não cria DCT
 * fictício para conectividade ausente e não trata a rota como autorização ATC.
 */
export function rotearAerovias(features: SegmentoWfs[], origem: No, destino: No, perfil: PerfilAerovia, dataVoo: Date) {
  const nos = new Map<string, No>()
  const arestas: Aresta[] = []
  const minPerfil = Math.max(0, perfil.minimoFt ?? 0)
  const teto = [perfil.maximoFt, perfil.tetoFt, perfil.maximoEstimadoFt, perfil.rvsm ? 41000 : 28000]
    .filter((v): v is number => v != null && v > 0)
  if (!teto.length) return null
  const maxPerfil = Math.min(...teto)
  if (minPerfil > maxPerfil) return null
  for (const feature of features) {
    const p = feature.properties ?? {}
    const coords = feature.geometry?.coordinates
    if (!coords || coords.length < 2) continue
    const effectiva = Date.parse(String(p.emenda ?? p.effectived ?? ''))
    if (!Number.isFinite(effectiva) || effectiva > dataVoo.getTime()) continue
    const futura = Date.parse(String(p.emenda_futura ?? ''))
    if (Number.isFinite(futura) && futura <= dataVoo.getTime()) continue
    const tipo = ident(p.code_type)
    if (tipo === 'RNAV' && !perfil.pbn) continue
    if (!['RNAV', 'CONV'].includes(tipo)) continue

    const from = ident(p.from_fix_ident), to = ident(p.to_fix_ident)
    const aPk = String(p.from_fix_pk ?? ''), bPk = String(p.to_fix_pk ?? '')
    if (!from || !to || !aPk || !bPk) continue
    const aId = `${from}:${aPk}`, bId = `${to}:${bPk}`
    const first = coords[0], last = coords[coords.length - 1]
    if (!Array.isArray(first) || !Array.isArray(last)) continue
    const a: No = { ident: from, lon: Number(first[0]), lat: Number(first[1]) }
    const b: No = { ident: to, lon: Number(last[0]), lat: Number(last[1]) }
    if (![a.lat, a.lon, b.lat, b.lon].every(Number.isFinite)) continue
    const lo = limitFt(p.lower_limit, p.uom_lower_limit)
    const hi = limitFt(p.upper_limit, p.uom_upper_limit)
    const minLevel = limitFt(p.minimumn_level, p.uom_minimumn_level)
    // Sem limites publicados compreensíveis, não usar a aresta para sugerir nível.
    if (lo == null || hi == null || lo > hi) continue
    if (p.minimumn_level != null && minLevel == null) continue
    const minimo = Math.max(lo, minLevel ?? lo)
    if (minimo > maxPerfil || hi < minPerfil) continue
    const len = numero(p.segment_length)
    const comprimento = len != null && len > 0 ? len : distanciaNm(a, b)
    const direcao = ident(p.direction)
    const rumo = numero(p.initial_magnetic_track)
    const reverso = numero(p.reverse_magnetic_track)
    if (!['FORWARD', 'BACKWARD', 'BOTH'].includes(direcao)
      || ((direcao === 'FORWARD' || direcao === 'BOTH') && rumo == null)
      || ((direcao === 'BACKWARD' || direcao === 'BOTH') && reverso == null)) continue
    const areovia = ident(p.text_designator)
    if (!areovia) continue
    nos.set(aId, a); nos.set(bId, b)
    const emenda = String(p.emenda ?? p.effectived ?? '').slice(0, 10)
    if (direcao === 'FORWARD' || direcao === 'BOTH') arestas.push({ de: aId, para: bId, aerovia: areovia, comprimento, minimo, maximo: hi, rumo: rumo!, tipo, emenda })
    if (direcao === 'BACKWARD' || direcao === 'BOTH') arestas.push({ de: bId, para: aId, aerovia: areovia, comprimento, minimo, maximo: hi, rumo: reverso!, tipo, emenda })
  }

  const candidatos = [...nos.entries()]
  const maisProximo = (p: No) => candidatos.map(([id, n]) => ({ id, distancia: distanciaNm(p, n) })).sort((a, b) => a.distancia - b.distancia)[0]
  const inicio = maisProximo(origem), fim = maisProximo(destino)
  // O WFS não fornece procedimentos SID/STAR. Limitar a conexão direta ao fixo
  // terminal muito próximo e identificá-la como item a confirmar pelo piloto.
  if (!inicio || !fim || inicio.distancia > 20 || fim.distancia > 20) return null

  const adj = new Map<string, Aresta[]>()
  for (const e of arestas) adj.set(e.de, [...(adj.get(e.de) ?? []), e])
  const custo = new Map<string, number>([[inicio.id, 0]])
  const anterior = new Map<string, Aresta>()
  const visitados = new Set<string>()
  while (true) {
    let atual: string | null = null, menor = Infinity
    for (const [id, valor] of custo) if (!visitados.has(id) && valor < menor) { atual = id; menor = valor }
    if (!atual || atual === fim.id) break
    visitados.add(atual)
    for (const e of adj.get(atual) ?? []) {
      const novo = menor + e.comprimento
      if (novo < (custo.get(e.para) ?? Infinity)) { custo.set(e.para, novo); anterior.set(e.para, e) }
    }
  }
  if (!custo.has(fim.id)) return null
  const caminho: Aresta[] = []
  for (let n = fim.id; n !== inicio.id;) {
    const e = anterior.get(n)
    if (!e) return null
    caminho.unshift(e); n = e.de
  }
  const minimoRota = Math.max(...caminho.map(e => e.minimo))
  const maximoRota = Math.min(...caminho.map(e => e.maximo))
  const min = Math.max(minPerfil, minimoRota), max = Math.min(maxPerfil, maximoRota)
  if (min > max) return null
  // Regra semicircular IFR usando o rumo inicial da perna terminal para leste/oeste;
  // a seleção permanece uma proposta e deve ser conferida na carta/AIP vigente.
  const rumoInicial = caminho[0]!.rumo
  const primeiroNivel = rumoInicial < 180 ? 3000 : 4000
  const nivel = primeiroNivel + Math.floor((max - primeiroNivel) / 2000) * 2000
  if (nivel < min || nivel < 1000) return null

  const pontos = [caminho[0]!.de, ...caminho.map(e => e.para)]
  const fixos = pontos.map(id => nos.get(id)!.ident)
  const tokens: string[] = []
  if (inicio.distancia > 0.1) tokens.push('DCT')
  tokens.push(fixos[0]!)
  for (let i = 0; i < caminho.length;) {
    const airway = caminho[i]!.aerovia
    let j = i
    while (j + 1 < caminho.length && caminho[j + 1]!.aerovia === airway) j++
    tokens.push(airway, fixos[j + 1]!)
    i = j + 1
  }
  if (fim.distancia > 0.1) tokens.push('DCT')
  const emendas = [...new Set(caminho.map(e => e.emenda).filter(Boolean))]
  return {
    route: tokens.join(' '),
    level: `F${String(nivel / 100).padStart(3, '0')}`,
    distance_nm: Math.round(custo.get(fim.id)! + inicio.distancia + fim.distancia),
    fixes: [...new Set(fixos)],
    route_points: pontos.map(id => ({ ident: nos.get(id)!.ident, lat: nos.get(id)!.lat, lon: nos.get(id)!.lon })),
    airway_names: [...new Set(caminho.map(e => e.aerovia))],
    source: 'GeoAISWEB/DECEA',
    cycle: emendas.length ? `Emenda WFS efetiva: ${emendas.join(', ')}` : 'Emenda WFS não identificada',
    warning: 'Rota preliminar derivada dos segmentos WFS DECEA; valide DCT terminal, SID/STAR, cartas/AIP, sentido, nível, NOTAM e disponibilidade ATC antes do lançamento manual. O sistema não confirma aceitação operacional.',
  }
}
