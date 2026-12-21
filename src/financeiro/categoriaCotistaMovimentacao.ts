export type CategoriaCotistaMovimentacao = 'cliente' | 'holding' | 'socio_hold'

function normalizarNome(nome: string) {
  return nome
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('pt-BR')
}

export function criarClassificadorCategoriaCotista(
  nomesSociosHold: string[],
  nomesHoldings: string[],
) {
  const sociosHold = new Set(nomesSociosHold.map(normalizarNome).filter(Boolean))
  const holdings = new Set(nomesHoldings.map(normalizarNome).filter(Boolean))

  return (nome: string): CategoriaCotistaMovimentacao => {
    const nomeNormalizado = normalizarNome(nome)
    if (sociosHold.has(nomeNormalizado)) return 'socio_hold'
    if (holdings.has(nomeNormalizado)) return 'holding'

    const partes = nome.split(',').map(normalizarNome).filter(Boolean)
    const categorias = partes.map((parte) =>
      sociosHold.has(parte) ? 'socio_hold' : holdings.has(parte) ? 'holding' : null,
    )
    if (categorias.length > 0 && categorias.every((categoria) => categoria === 'socio_hold')) return 'socio_hold'
    if (categorias.length > 0 && categorias.every((categoria) => categoria === 'holding')) return 'holding'
    return 'cliente'
  }
}
