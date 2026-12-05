import { magvar } from "magvar"

export interface RotaPublicada {
  route: string
  level: string
  type: string
  remarks: string
}

interface PerfilCruzeiro {
  minimoFt?: number | null
  maximoFt?: number | null
  tetoFt?: number | null
  maximoEstimadoFt?: number | null
  rvsm: boolean
  pbn: boolean
}

function tetoCalculavel(perfil: PerfilCruzeiro, vfr: boolean) {
  const limites = [perfil.maximoFt, perfil.tetoFt, perfil.maximoEstimadoFt].filter((valor): valor is number => Boolean(valor && valor > 0))
  if (!limites.length) return null
  // Sugestões dentro das faixas usuais. RVSM depende de aprovação cadastrada.
  return Math.min(...limites, vfr ? 14500 : perfil.rvsm ? 41000 : 28000)
}

function nivelPublicado(valor: string): number | null {
  const codigo = String(valor).trim().toUpperCase()
  const match = /^(?:FL?\s*)?(\d{3})$/.exec(codigo)
  return match ? Number(match[1]) * 100 : null
}

function nivelPeloRumo(minimo: number, maximo: number, vfr: boolean, rumo: number | null) {
  if (rumo == null) return null
  // Brasil: IFR ímpar e VFR par + 500 pés entre 000° e 179°.
  const inicial = rumo < 180 ? (vfr ? 4500 : 3000) : (vfr ? 3500 : 4000)
  const nivel = inicial + Math.floor((maximo - inicial) / 2000) * 2000
  return nivel >= Math.max(minimo, inicial) ? nivel : null
}

function codigoNivel(pes: number | null): string {
  return pes == null ? '' : `F${String(pes / 100).padStart(3, '0')}`
}

export function sugerirCruzeiro(rotas: RotaPublicada[], perfil: PerfilCruzeiro, regra: string, rumoMagnetico: number | null, adep: string, ades: string) {
  const vazio = { rota: '', nivel: '', observacoes: '' }
  if (regra === 'Y' || regra === 'Z') {
    return { ...vazio, aviso: 'Informe a rota, o nível inicial e o ponto de mudança entre IFR e VFR.' }
  }
  const vfr = regra === 'V'
  const teto = perfil.maximoFt || perfil.tetoFt ? tetoCalculavel(perfil, vfr) : null
  if (teto == null) {
    return { ...vazio, aviso: 'Cadastre os limites de cruzeiro da aeronave para sugerir a rota e o nível.' }
  }

  const piso = Math.max(0, perfil.minimoFt ?? 0)
  const candidatas = rotas.flatMap((publicada) => {
    const faixa = String(publicada.level).trim().toUpperCase()
    const tipo = String(publicada.type).trim().toUpperCase()
    const texto = publicada.route.trim().toUpperCase()
    const observacoes = String(publicada.remarks ?? '').trim()
    if ((vfr && tipo !== 'VFR') || (!vfr && (tipo === 'VFR' || tipo === 'SWAP'))) return []
    if (/\b(?:RNAV|RNP|PBN)\b/.test(`${texto} ${observacoes.toUpperCase()}`) && !perfil.pbn) return []

    const publicado = nivelPublicado(faixa)
    if (publicado == null && faixa !== 'H' && faixa !== 'L' && !(vfr && faixa === '')) return []
    if (vfr && faixa === 'H') return []
    const minimo = Math.max(piso, faixa === 'H' ? 25000 : 0)
    const maximo = Math.min(teto, faixa === 'L' ? 24500 : teto)
    if (minimo > maximo || (publicado != null && (publicado < minimo || publicado > maximo || publicado < 1000
        || publicado % 1000 !== (vfr ? 500 : 0)))) return []

    const pontos = texto.split(/\s+/)
    if (pontos[0] === adep) pontos.shift()
    if (pontos[pontos.length - 1] === ades) pontos.pop()
    const rota = pontos.join(' ')
    if (!rota || /(?:^|\s)(IFR|VFR)(?:\s|$)/.test(rota)) return []
    const nivel = publicado ?? nivelPeloRumo(minimo, maximo, vfr, rumoMagnetico)
    return [{ rota, nivel: codigoNivel(nivel), observacoes, preferencial: tipo === 'PREF' }]
  })

  const escolha = candidatas.find(item => item.nivel && item.preferencial)
    ?? candidatas.find(item => item.nivel)
    ?? candidatas.find(item => item.preferencial)
    ?? candidatas[0]
  if (escolha) {
    return {
      rota: escolha.rota,
      nivel: escolha.nivel,
      observacoes: escolha.observacoes,
      aviso: escolha.nivel
        ? 'Sugestão para planejamento. Confirme o nível na carta, os mínimos, as restrições e os NOTAM.'
        : 'Rota publicada na faixa da aeronave. Confirme o rumo magnético e o nível aplicável na carta.',
    }
  }
  const nivel = nivelPeloRumo(piso, teto, vfr, rumoMagnetico)
  return {
    ...vazio,
    nivel: codigoNivel(nivel),
    aviso: vfr
      ? 'Defina o trajeto VFR pelas cartas e corredores aplicáveis. Confirme o nível sugerido para o trajeto escolhido.'
      : 'Sem rota IFR publicada compatível. Defina a rota pelas cartas e confirme o nível sugerido para o trajeto escolhido.',
  }
}

export function estimarRumoMagnetico(lat1: number, lon1: number, lat2: number, lon2: number, data: Date) {
  const ano = data.getUTCFullYear()
  if (!(ano >= 2025 && ano < 2030) || (lat1 === lat2 && lon1 === lon2)) return null

  // Rumo inicial da linha direta, corrigido com o WMM2025 da NOAA/BGS.
  // Uma aerovia pode ter sentido e mínimos publicados diferentes desta referência.
  const rad = Math.PI / 180
  const delta = (lon2 - lon1) * rad
  const a = lat1 * rad
  const b = lat2 * rad
  const verdadeiro = Math.atan2(Math.sin(delta) * Math.cos(b),
    Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(delta)) / rad
  return (verdadeiro - magvar(lat1, lon1, 0, data) + 360) % 360
}
