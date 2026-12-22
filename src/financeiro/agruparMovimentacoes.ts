type LinhaMovimentacao = Record<string, unknown>

type Voo = {
  id: string
  numero_voo: string
  periodo: string | null
  quantidade: number
  despesas: LinhaMovimentacao[]
}

type Aeronave = {
  id: string
  aeronave_id: string | null
  aeronave: string
  quantidade: number
  voos: Map<string, Voo>
}

type PastaCotista = {
  id: string
  nome: string
  tipo_cotista: string
  quantidade: number
  aeronaves: Map<string, Aeronave>
}

function texto(valor: unknown) {
  return String(valor ?? '').trim()
}

function dataLinha(row: LinhaMovimentacao) {
  return texto(row.data || row.data_emissao || row.data_despesa || row.criado_em).slice(0, 10)
}

function compararTextoNatural(a: unknown, b: unknown) {
  return texto(a).localeCompare(texto(b), 'pt-BR', { numeric: true, sensitivity: 'base' })
}

function ordenarVoo(voo: Voo) {
  voo.despesas.sort((a, b) => dataLinha(a).localeCompare(dataLinha(b)) || compararTextoNatural(a.numero_doc, b.numero_doc) || compararTextoNatural(a.id, b.id))
  return voo
}

function compararVoos(a: Voo, b: Voo) {
  const dataA = dataLinha(a.despesas[0] ?? {})
  const dataB = dataLinha(b.despesas[0] ?? {})
  return dataA.localeCompare(dataB) || compararTextoNatural(a.periodo, b.periodo) || compararTextoNatural(a.numero_voo, b.numero_voo)
}

export function agruparMovimentacoesFinanceiras(
  rows: LinhaMovimentacao[],
  classificarCotista: (nome: string) => string,
) {
  const pastas = new Map<string, PastaCotista>()

  for (const row of rows) {
    const numeroOriginal = String(row.numero_voo || '').trim()
    const mesNoNumero = numeroOriginal.match(/^(?:(\d{4})-(\d{2})|([01]?\d)\/(\d{4}))$/)
    const numeroVooInformado = mesNoNumero ? '' : numeroOriginal
    const numeroVoo = numeroVooInformado || 'Sem número de voo'
    const dataMovimentacao = dataLinha(row)
    const periodoChave = /^(\d{4})-(\d{2})/.exec(dataMovimentacao)
    const periodo = mesNoNumero
      ? `${mesNoNumero[2] ?? String(mesNoNumero[3]).padStart(2, '0')}/${mesNoNumero[1] ?? mesNoNumero[4]}`
      : periodoChave ? `${periodoChave[2]}/${periodoChave[1]}` : 'Período não informado'
    const nome = String(row.cotista_nome || 'Cotista não informado').trim() || 'Cotista não informado'
    const tipoCotista = classificarCotista(nome)
    const pastaId = `${tipoCotista}:${nome.toLocaleLowerCase()}`
    let pasta = pastas.get(pastaId)
    if (!pasta) {
      pasta = { id: pastaId, nome, tipo_cotista: tipoCotista, quantidade: 0, aeronaves: new Map() }
      pastas.set(pastaId, pasta)
    }

    const aeronaveId = String(row.aeronave_id || '').trim() || null
    const matricula = texto(row.aeronave_matricula || row.aeronave)
    const nomeAeronave = matricula || 'Aeronave não informada'
    const aeronaveKey = aeronaveId ? `id:${aeronaveId}` : `matricula:${nomeAeronave.toLocaleLowerCase()}`
    let aeronave = pasta.aeronaves.get(aeronaveKey)
    if (!aeronave) {
      aeronave = {
        id: `${pastaId}:${aeronaveKey}`,
        aeronave_id: aeronaveId,
        aeronave: nomeAeronave,
        quantidade: 0,
        voos: new Map(),
      }
      pasta.aeronaves.set(aeronaveKey, aeronave)
    }

    const vooKey = numeroVooInformado ? `voo:${numeroVooInformado}` : `sem-voo:${periodo}`
    let voo = aeronave.voos.get(vooKey)
    if (!voo) {
      voo = {
        id: `${aeronave.id}:${vooKey}`,
        numero_voo: numeroVoo,
        periodo: numeroVooInformado ? null : periodo,
        quantidade: 0,
        despesas: [],
      }
      aeronave.voos.set(vooKey, voo)
    }

    voo.despesas.push({ ...row, email: 'NÃO INFORMADO', valor: Number(row.valor || 0), data: row.data || row.data_emissao || null })
    voo.quantidade += 1
    aeronave.quantidade += 1
    pasta.quantidade += 1
  }

  return [...pastas.values()].map((pasta) => {
    const aeronaves = [...pasta.aeronaves.values()].map((aeronave) => ({
      ...aeronave,
      voos: [...aeronave.voos.values()].map(ordenarVoo).sort(compararVoos),
    })).sort((a, b) => compararTextoNatural(a.aeronave, b.aeronave))
    return {
      ...pasta,
      aeronaves,
      voos: aeronaves.flatMap((aeronave) => aeronave.voos),
    }
  })
}
