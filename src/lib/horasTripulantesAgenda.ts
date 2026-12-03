export type CadastroHorasTripulante = { id: string; canac: string | null; nome: string | null }
export type HorasPorComposicao = {
  pic_canac: string | null; pic_nome: string | null
  sic_canac: string | null; sic_nome: string | null
  minutos_7d: number; minutos_28d: number; minutos_ano: number
}

function numeroCanac(valor: string) {
  const digitos = valor.replace(/[.\s-]/g, '')
  return /^\d+$/.test(digitos) ? digitos.replace(/^0+/, '') : ''
}

function normalizarIdentificador(valor: string | null) {
  const texto = String(valor ?? '').trim().toLowerCase()
  return numeroCanac(texto) || texto
}

type Identidade = { id: string; nome: string | null; canac: string | null }
type Total = Identidade & {
  nome: string; identificacao_ambigua: boolean; minutos_7d: number; minutos_28d: number; minutos_ano: number
}

export function consolidarHorasTripulantesAgenda(linhas: HorasPorComposicao[], cadastro: CadastroHorasTripulante[]) {
  const porUuid = new Map<string, Identidade>()
  const porCodigo = new Map<string, Map<string, Identidade>>()
  for (const tripulante of cadastro) {
    const uuid = normalizarIdentificador(tripulante.id)
    const codigo = normalizarIdentificador(tripulante.canac)
    const canac = numeroCanac(codigo) || null
    // O mesmo CANAC numérico pode constar no cadastro interno e no de freelancers.
    const identidade = { id: canac ? 'canac:' + canac : 'cadastro:' + uuid, nome: tripulante.nome?.trim() || null, canac }
    porUuid.set(uuid, identidade)
    if (codigo) {
      const porIdentidade = porCodigo.get(codigo) ?? new Map<string, Identidade>()
      porIdentidade.set(identidade.id, identidade)
      porCodigo.set(codigo, porIdentidade)
    }
  }

  const totais = new Map<string, Total>()
  for (const linha of linhas) {
    const contabilizados = new Set<string>()
    const papeis = [{ referencia: linha.pic_canac, nome: linha.pic_nome }, { referencia: linha.sic_canac, nome: linha.sic_nome }]
    for (const papel of papeis) {
      const referencia = normalizarIdentificador(papel.referencia)
      const nomeDiario = papel.nome?.trim()
      if (!referencia && !nomeDiario) continue
      const candidatos = porCodigo.get(referencia)
      const cadastrado = porUuid.get(referencia) || (candidatos?.size === 1 ? candidatos.values().next().value : undefined)
      const canac = cadastrado?.canac ?? (numeroCanac(referencia) || null)
      const id = cadastrado?.id ?? (referencia ? 'referencia:' + referencia : 'nome:' + nomeDiario?.toUpperCase())
      if (contabilizados.has(id)) continue
      contabilizados.add(id)
      const total = totais.get(id) ?? {
        id, nome: cadastrado?.nome || nomeDiario || (canac ? 'CANAC ' + canac : 'Tripulante sem nome'),
        canac, identificacao_ambigua: !cadastrado && !canac,
        minutos_7d: 0, minutos_28d: 0, minutos_ano: 0,
      }
      total.minutos_7d += linha.minutos_7d
      total.minutos_28d += linha.minutos_28d
      total.minutos_ano += linha.minutos_ano
      totais.set(id, total)
    }
  }
  return [...totais.values()].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR') || a.id.localeCompare(b.id))
}
