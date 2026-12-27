type Row = Record<string, unknown>

export type BlocoPrevisao = 'todo_mes' | 'renovacoes' | 'quando_voce_voa' | 'eventuais'
type Classificacao = { bloco: BlocoPrevisao | null; revisar: string | null }

/** Fonte única das categorias, subcategorias e exceções usadas na previsão. */
export const MAPA_PREVISAO = {
  aliases: {
    hangaragem: ['HANGARAGEM', 'HANGARAREM'],
    admTrip: ['ADM E TRIP SHARE BRASIL', 'ADM E TRIP'],
    horasVooFreelancer: ['HORAS DE VOO (FREELANCER)', 'HORAS DE VOO FREELANCER'],
    taxasAeroportuarias: ['TAXAS AEROPORTUARIAS E NAVEGACAO AEREA'],
    manutencao: ['MANUTENCAO AERONAVE'],
  },
  todoMes: {
    categorias: ['ADM SHARE BRASIL', 'CONTABILIDADE'],
    subcategorias: {
      hangaragem: ['HANGAR FIXO MENSAL'],
      admTrip: ['ADM E PILOTAGEM'],
      tripulantes: ['TRIPULACAO SHARE BRASIL', 'TRIPULACAO CLIENTE'],
    },
  },
  quandoVoceVoa: {
    categorias: ['COMBUSTIVEIS', 'DESPESAS DE VIAGEM', 'HORAS DE VOO (FREELANCER)', 'HORAS DE VOO FREELANCER'],
    subcategorias: {
      hangaragem: ['SERVICOS DE RAMPA', 'DIARIA HANGAR'],
      admTrip: ['N.F DIARIAS DE VOO', 'NF DIARIAS DE VOO'],
      despesasAeronave: ['COMISSARIA', 'LIMPEZA AERONAVE'],
      horasVoo: ['FREELANCER'],
    },
    taxasAeroportuarias: ['TAXAS AEROPORTUARIAS E NAVEGACAO AEREA'],
  },
  renovacoes: {
    categorias: ['SEGUROS', 'ASSINATURAS', 'TAXA FISTEL'],
    cma: ['C.M.A', 'C M A', 'CMA', 'RENOVACAO DE HABILITACAO', 'RENOVACAO DE HABILITACOES'],
    periodicidades: ['TRIMESTRAL', 'SEMESTRAL', 'ANUAL'],
  },
  manutencao: {
    periodicidadeVoo: ['A CADA 50 H', 'A CADA 100 H'],
    periodicidadeRenovacao: 'ANUAL',
  },
  exclusoes: ['ENTRADA BANCARIA', 'ENTRADAS BANCARIAS', 'ESTORNO', 'ESTORNOS', 'ESTORNADO', 'CANCELADO', 'CANCELADA'],
} as const

export const normalizarPrevisao = (valor: unknown) => String(valor ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toUpperCase()
  .replace(/\s+/g, ' ')
  .trim()

const categoriaDaLinha = (linha: Row) => {
  // Uma resolução vazia é intencional: significa que havia ID, mas ele não
  // apontou para categoria conhecida; nesse caso, não usamos nome avulso.
  const resolvida = linha.categoria_resolvida
  return normalizarPrevisao(resolvida !== undefined && resolvida !== null ? resolvida : linha.categoria_nome)
}
const periodicidadeDaLinha = (linha: Row) => normalizarPrevisao(linha.periodicidade)
const valoresSubcategoria = (linha: Row) => [1, 2, 3, 4]
  .map(i => String(linha[`subcategoria_${i}`] ?? '').trim())
  .filter(Boolean)
const subcategoriaDaLinha = (linha: Row) => {
  const valores = valoresSubcategoria(linha)
  return valores.length === 1 ? normalizarPrevisao(valores[0]) : ''
}
const estaEm = (valor: string, lista: readonly string[]) => lista.includes(valor)
const nomeEh = (categoria: string, lista: readonly string[]) => lista.includes(categoria)
const contemTermo = (texto: string, termos: readonly string[]) => termos.some(termo => texto.includes(termo))

/** Diária/rampa é custo de quando voa, em qualquer categoria/subcategoria. */
const DIARIA_RAMPA_TERMOS = ['DIARIA', 'DIARIAS', 'RAMPA'] as const
const ehDiariasRampa = (linha: Row, categoria: string) => {
  const texto = normalizarPrevisao([
    categoria,
    ...valoresSubcategoria(linha),
    linha.descricao_despesa ?? '',
  ].join(' '))
  return contemTermo(texto, DIARIA_RAMPA_TERMOS)
}

function deveExcluir(linha: Row, categoria: string) {
  const texto = normalizarPrevisao(`${linha.status ?? ''} ${categoria} ${linha.descricao_despesa ?? ''}`)
  const tokens = new Set(texto.split(/[^A-Z0-9]+/).filter(Boolean))
  return (MAPA_PREVISAO.exclusoes as readonly string[]).some(exclusao =>
    exclusao.includes(' ') ? texto.includes(exclusao) : tokens.has(exclusao),
  )
}

function classificarFallback(periodicidade: string): BlocoPrevisao {
  if (periodicidade === 'MENSAL') return 'todo_mes'
  if (estaEm(periodicidade, MAPA_PREVISAO.renovacoes.periodicidades)) return 'renovacoes'
  return 'eventuais'
}

/** Classifica um lançamento em exatamente um bloco, ou null se não for despesa. */
export function classificarPrevisao(linha: Row): Classificacao {
  const categoria = categoriaDaLinha(linha)
  const periodicidade = periodicidadeDaLinha(linha)
  const subcategorias = valoresSubcategoria(linha)
  const subcategoria = subcategoriaDaLinha(linha)
  const hangaragem = nomeEh(categoria, MAPA_PREVISAO.aliases.hangaragem)
  const revisar = subcategorias.length > 1
    ? 'Mais de uma subcategoria preenchida; revisar classificação'
    : hangaragem && subcategorias.length === 0
      ? 'Hangaragem sem subcategoria; revisar classificação'
      : null

  if (deveExcluir(linha, categoria)) return { bloco: null, revisar: null }

  // Diária e rampa nascem quando há voo — nunca em custo mensal fixo.
  // Vale para qualquer categoria (hangaragem, ADM e trip, despesas de viagem
  // etc.) e mesmo quando há mais de uma subcategoria preenchida.
  if (ehDiariasRampa(linha, categoria)) return { bloco: 'quando_voce_voa', revisar }

  if (hangaragem) {
    if (estaEm(subcategoria, MAPA_PREVISAO.todoMes.subcategorias.hangaragem)) return { bloco: 'todo_mes', revisar }
    if (estaEm(subcategoria, MAPA_PREVISAO.quandoVoceVoa.subcategorias.hangaragem)) return { bloco: 'quando_voce_voa', revisar }
    return { bloco: classificarFallback(periodicidade), revisar }
  }

  if (nomeEh(categoria, MAPA_PREVISAO.aliases.admTrip)) {
    if (estaEm(subcategoria, MAPA_PREVISAO.quandoVoceVoa.subcategorias.admTrip)) return { bloco: 'quando_voce_voa', revisar }
    if (estaEm(subcategoria, MAPA_PREVISAO.todoMes.subcategorias.admTrip)) return { bloco: 'todo_mes', revisar }
    if (estaEm(subcategoria, MAPA_PREVISAO.renovacoes.cma)) return { bloco: 'renovacoes', revisar }
  }

  if (categoria === 'TRIPULANTES') {
    if (estaEm(subcategoria, MAPA_PREVISAO.renovacoes.cma)) return { bloco: 'renovacoes', revisar }
    if (!subcategoria || estaEm(subcategoria, MAPA_PREVISAO.todoMes.subcategorias.tripulantes)) return { bloco: 'todo_mes', revisar }
  }

  if (estaEm(categoria, MAPA_PREVISAO.todoMes.categorias)) return { bloco: 'todo_mes', revisar }
  if (categoria === 'COMBUSTIVEIS' || categoria === 'DESPESAS DE VIAGEM'
    || nomeEh(categoria, MAPA_PREVISAO.aliases.horasVooFreelancer)
    || categoria === 'HORAS DE VOO (FREELANCER)') return { bloco: 'quando_voce_voa', revisar }
  if (estaEm(categoria, MAPA_PREVISAO.quandoVoceVoa.taxasAeroportuarias)) return { bloco: 'quando_voce_voa', revisar }
  if (categoria === 'HORAS DE VOO' && estaEm(subcategoria, MAPA_PREVISAO.quandoVoceVoa.subcategorias.horasVoo)) return { bloco: 'quando_voce_voa', revisar }
  if ((categoria === 'DESPESAS AERONAVE' || categoria === 'DESPESAS DE AERONAVE')
    && estaEm(subcategoria, MAPA_PREVISAO.quandoVoceVoa.subcategorias.despesasAeronave)) return { bloco: 'quando_voce_voa', revisar }

  // Seguros, assinaturas e taxa FISTEL são gastos anuais (renovações),
  // independentemente da periodicidade cadastrada no lançamento.
  if (categoria === 'SEGUROS' || categoria === 'SEGURO' || categoria === 'TAXA FISTEL'
    || categoria === 'ASSINATURAS' || categoria === 'ASSINATURA'
    || (categoria === 'TAXAS' && (subcategoria === 'FISTEL' || subcategorias.some(valor => normalizarPrevisao(valor) === 'FISTEL')))
    || (categoria === 'TAXAS' && contemTermo(normalizarPrevisao(linha.descricao_despesa ?? ''), ['FISTEL']))) {
    return { bloco: 'renovacoes', revisar }
  }

  if (nomeEh(categoria, MAPA_PREVISAO.aliases.manutencao)) {
    if (estaEm(periodicidade, MAPA_PREVISAO.manutencao.periodicidadeVoo)) return { bloco: 'quando_voce_voa', revisar }
    if (periodicidade === MAPA_PREVISAO.manutencao.periodicidadeRenovacao) return { bloco: 'renovacoes', revisar }
    return { bloco: 'eventuais', revisar }
  }

  return { bloco: classificarFallback(periodicidade), revisar }
}

const centavos = (valor: unknown): number | null => {
  if (valor === null || valor === undefined || valor === '') return null
  const numero = Number(valor)
  return Number.isFinite(numero) ? Math.round(numero) : null
}
const horas = (valor: unknown): number | null => {
  if (valor === null || valor === undefined || valor === '') return null
  const numero = Number(valor)
  return Number.isFinite(numero) ? numero : null
}

function diaValido(valor: unknown): string | null {
  const texto = String(valor ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(texto)) return null
  const data = new Date(`${texto}T00:00:00.000Z`)
  return Number.isFinite(data.getTime()) && data.toISOString().slice(0, 10) === texto ? texto : null
}
function hojeValido(valor?: string) {
  if (!valor) return new Date().toISOString().slice(0, 10)
  if (/^\d{4}-\d{2}$/.test(valor)) return `${valor}-01`
  return diaValido(valor) ?? new Date().toISOString().slice(0, 10)
}
function adicionarMeses(dia: string, quantidade: number) {
  const data = new Date(`${dia}T00:00:00.000Z`)
  const diaDoMes = data.getUTCDate()
  data.setUTCDate(1)
  data.setUTCMonth(data.getUTCMonth() + quantidade)
  const ultimoDia = new Date(Date.UTC(data.getUTCFullYear(), data.getUTCMonth() + 1, 0)).getUTCDate()
  data.setUTCDate(Math.min(diaDoMes, ultimoDia))
  return data.toISOString().slice(0, 10)
}
function mesDaLinha(linha: Row) {
  const data = diaValido(linha.data_emissao)
  return data ? data.slice(0, 7) : null
}
function mesesPeriodicidade(valor: unknown): number | null {
  const periodicidade = normalizarPrevisao(valor)
  const mapa: Record<string, number> = { MENSAL: 1, BIMESTRAL: 2, TRIMESTRAL: 3, SEMESTRAL: 6, ANUAL: 12 }
  return mapa[periodicidade] ?? null
}
function proximaDataPorPeriodicidade(ultimaEmissao: string | null, periodicidade: unknown, hoje: string) {
  const intervalo = mesesPeriodicidade(periodicidade)
  if (!ultimaEmissao || !intervalo) return null
  let proxima = adicionarMeses(ultimaEmissao, intervalo)
  let iteracoes = 0
  while (proxima <= hoje && iteracoes < 2400) {
    proxima = adicionarMeses(proxima, intervalo)
    iteracoes += 1
  }
  return proxima > hoje ? proxima : null
}
function chaveDespesa(linha: Row, indice: number) {
  return String(linha.movimento_id || linha.lancamento_id || linha.origem_id || linha.id || `linha-${indice}`)
}
function somarValores(linhas: Row[], campo: string): number | null {
  if (!linhas.length) return null
  const valores = linhas.map(linha => centavos(linha[campo]))
  return valores.some(valor => valor === null) ? null : valores.reduce<number>((total, valor) => total + (valor as number), 0)
}
function somarTotalAeronaveSemDuplicar(linhas: Row[]): number | null {
  if (!linhas.length) return null
  const unicos = new Map<string, number | null>()
  linhas.forEach((linha, indice) => {
    const chave = chaveDespesa(linha, indice)
    const valor = centavos(linha.valor_total_centavos)
    if (!unicos.has(chave)) unicos.set(chave, valor)
    else {
      const anterior = unicos.get(chave)
      if (anterior == null && valor !== null) unicos.set(chave, valor)
      else if (typeof anterior === 'number' && valor !== null) unicos.set(chave, Math.max(anterior, valor))
    }
  })
  const valores = [...unicos.values()]
  return valores.some(valor => valor === null) ? null : valores.reduce<number>((total, valor) => total + (valor as number), 0)
}
function linhaElegivel(linha: Row, bloco?: BlocoPrevisao): boolean {
  const data = diaValido(linha.data_emissao)
  const classificacao = classificarPrevisao(linha)
  return Boolean(data && classificacao.bloco && (!bloco || classificacao.bloco === bloco))
}
function tokensBusca(valor: unknown) {
  return normalizarPrevisao(valor).replace(/[^A-Z0-9]+/g, ' ').trim().split(/\s+/)
    .filter(token => token.length > 2 && !['AERONAVE', 'ANUAL', 'RENOVACAO', 'ASSINATURA', 'SEGURO'].includes(token))
}
function pontuacaoVencimento(linha: Row, vencimento: Row) {
  const descricaoLinha = normalizarPrevisao(linha.descricao_despesa)
  const descricaoVencimento = normalizarPrevisao(vencimento.descricao)
  if (!descricaoLinha || !descricaoVencimento) return 0
  if (descricaoLinha === descricaoVencimento || descricaoLinha.includes(descricaoVencimento) || descricaoVencimento.includes(descricaoLinha)) return 1
  const tokensLinha = new Set(tokensBusca(`${descricaoLinha} ${categoriaDaLinha(linha)}`))
  const tokensVencimento = new Set(tokensBusca(`${descricaoVencimento} ${vencimento.categoria ?? ''}`))
  if (!tokensLinha.size || !tokensVencimento.size) return 0
  const comuns = [...tokensLinha].filter(token => tokensVencimento.has(token)).length
  return comuns / Math.min(tokensLinha.size, tokensVencimento.size)
}
function gruposRenovacao(linhas: Row[]) {
  const grupos = new Map<string, Row[]>()
  linhas.forEach((linha, indice) => {
    if (!linhaElegivel(linha, 'renovacoes')) return
    const categoria = categoriaDaLinha(linha)
    const descricao = normalizarPrevisao(linha.descricao_despesa)
    const id = String(linha.id ?? indice)
    const seguro = categoria === 'SEGUROS'
    const chave = seguro
      ? `seguro:${descricao || id}`
      : `${String(linha.categoria_id ?? categoria)}:${categoria}:${descricao || id}`
    const grupo = grupos.get(chave) ?? []
    grupo.push(linha)
    grupos.set(chave, grupo)
  })
  return [...grupos.entries()].map(([chave, despesas]) => ({ chave, despesas }))
}

function comprovantesDaLinha(linha: Row) {
  const urls = ['documento_url', 'url_recibo', 'url_nf', 'url_boleto', 'url_demonstrativo', 'url_doc']
    .map(chave => String(linha[chave] ?? '').trim())
    .filter(Boolean)
  return [...new Set(urls)].map(url => ({ url, rotulo: 'Comprovante' }))
}

/**
 * Último valor da cota de um grupo de renovação: soma as parcelas rateadas
 * com a mesma data de emissão mais recente (sem duplicar a aeronave).
 */
function ultimoValorGrupo(despesas: Row[]) {
  const ordenadas = [...despesas].sort((a, b) => String(b.data_emissao ?? '').localeCompare(String(a.data_emissao ?? '')))
  const ultimaData = diaValido(ordenadas[0]?.data_emissao)
  const daUltimaEmissao = ultimaData
    ? ordenadas.filter(linha => diaValido(linha.data_emissao) === ultimaData)
    : []
  const valor = somarValores(daUltimaEmissao, 'valor_rateado_centavos')
  const comprovantes = [...new Map(
    daUltimaEmissao.flatMap(linha => comprovantesDaLinha(linha)).map(item => [item.url, item]),
  ).values()]
  return { valor_cotista_centavos: valor, comprovantes }
}

/**
 * Ano de referência do planejamento (mesma base do Resumo Geral da aeronave):
 * o último ano fechado. Se o ano em andamento já tiver meses fechados com
 * movimento, ele é usado como ano parcial (dividido pelos meses fechados,
 * com aviso). Mês corrente nunca entra.
 */
export function anoReferenciaPrevisao(hoje: string, anosComMovimento: ReadonlySet<number>) {
  const anoAtual = Number(hoje.slice(0, 4))
  const mesAtual = Number(hoje.slice(5, 7))
  const mesesFechadosAnoAtual = mesAtual - 1
  if (mesesFechadosAnoAtual > 0 && anosComMovimento.has(anoAtual)) {
    return { ano: anoAtual, parcial: true, meses_fechados: mesesFechadosAnoAtual }
  }
  return { ano: anoAtual - 1, parcial: false, meses_fechados: 12 }
}

export function construirPrevisao(input: {
  aeronaveId: string
  ano: number
  despesas: Row[]
  vencimentos?: Row[]
  horasCotista?: number | null
  /** H TTL da aeronave no ano de referência (Σ tempo_total do diário de bordo). */
  horasAeronaveAno?: number | null
  /** Total anual da aeronave segundo o Resumo Geral (para conferência). */
  resumoGeralAeronave?: { total_centavos?: number | null; custo_hora_centavos?: number | null; media_mensal_centavos?: number | null; h_ttl?: number | null } | null
  /** Ano de referência já decidido pela rota a partir do movimento da aeronave inteira. */
  referencia?: { ano: number; parcial: boolean; meses_fechados: number } | null
  atual?: string
}) {
  const hoje = hojeValido(input.atual)
  const inicioJanela = hoje
  const fimJanela = adicionarMeses(hoje, 12)
  const elegiveisTodas = input.despesas.filter(linha => linhaElegivel(linha))
  const anosComMovimento = new Set<number>()
  for (const linha of elegiveisTodas) {
    const mes = mesDaLinha(linha)
    if (mes) anosComMovimento.add(Number(mes.slice(0, 4)))
  }
  const referencia = input.referencia && Number.isInteger(input.referencia.ano) && input.referencia.meses_fechados > 0
    ? input.referencia
    : anoReferenciaPrevisao(hoje, anosComMovimento)
  const anoReferencia = referencia.ano
  const mesesFechados = referencia.meses_fechados
  const mesesAnoReferencia = Array.from({ length: 12 }, (_, i) => `${anoReferencia}-${String(i + 1).padStart(2, '0')}`)
  const mesesHistoricos = mesesFechados >= 12
    ? mesesAnoReferencia
    : mesesAnoReferencia.slice(0, mesesFechados)
  const chaves: BlocoPrevisao[] = ['todo_mes', 'renovacoes', 'quando_voce_voa', 'eventuais']
  const blocos = Object.fromEntries(chaves.map(chave => [chave, {
    total_cotista_centavos: null as number | null,
    total_aeronave_centavos: null as number | null,
    despesas: [] as Row[],
  }])) as Record<BlocoPrevisao, { total_cotista_centavos: number | null; total_aeronave_centavos: number | null; despesas: Row[] }>
  const elegiveis = elegiveisTodas
  // Linhas do ano de referência (fechado ou parcial até o último mês fechado):
  // é a mesma base de cálculo do Resumo Geral da aeronave.
  const mesesJanela = new Set(mesesHistoricos)
  const linhasAno = elegiveis.filter(linha => {
    const mes = mesDaLinha(linha)
    return mes !== null && mesesJanela.has(mes)
  })
  const revisao: Row[] = []

  const grupos = gruposRenovacao(elegiveis)
  const vencimentosValidos: Row[] = (input.vencimentos ?? []).flatMap((vencimento): Row[] => {
    const data = diaValido(vencimento.data_vencimento)
    if (!data) return []
    return [{ ...vencimento, data_vencimento: data }]
  })
  const usadosVencimentos = new Set<string>()
  const dataPorGrupo = new Map<string, string>()
  const vencimentoCorrespondente = new Map<string, Row>()
  const grupoPorVencimento = new Map<string, { chave: string; despesas: Row[] }>()

  for (const grupo of grupos) {
    const linhaReferencia = [...grupo.despesas].sort((a, b) => String(b.data_emissao ?? '').localeCompare(String(a.data_emissao ?? '')))[0]
    const candidatos = vencimentosValidos
      .filter(vencimento => !usadosVencimentos.has(String(vencimento.id)))
      .map(vencimento => ({ vencimento, pontuacao: pontuacaoVencimento(linhaReferencia, vencimento) }))
      .filter(candidato => candidato.pontuacao > 0)
      .sort((a, b) => b.pontuacao - a.pontuacao)
    const melhor = candidatos[0]
    const empate = melhor && candidatos[1]?.pontuacao === melhor.pontuacao
    if (melhor && !empate) {
      const id = String(melhor.vencimento.id)
      usadosVencimentos.add(id)
      dataPorGrupo.set(grupo.chave, String(melhor.vencimento.data_vencimento))
      vencimentoCorrespondente.set(grupo.chave, melhor.vencimento)
      grupoPorVencimento.set(id, grupo)
      continue
    }
    const ultima = [...grupo.despesas].sort((a, b) => String(b.data_emissao ?? '').localeCompare(String(a.data_emissao ?? '')))[0]
    dataPorGrupo.set(grupo.chave, proximaDataPorPeriodicidade(diaValido(ultima.data_emissao), ultima.periodicidade, hoje) ?? '')
  }

  for (const linha of linhasAno) {
    const classificacao = classificarPrevisao(linha)
    if (!classificacao.bloco) continue
    const grupo = classificacao.bloco === 'renovacoes'
      ? grupos.find(item => item.despesas.includes(linha))
      : undefined
    const despesa = {
      id: String(linha.id ?? ''),
      data_emissao: diaValido(linha.data_emissao),
      descricao: linha.descricao_despesa == null ? null : String(linha.descricao_despesa),
      // Categoria sempre presente no item: resolvida por ID, nome avulso ou
      // subcategoria — para o front nunca cair em "Sem categoria" à toa.
      categoria: categoriaDaLinha(linha) || valoresSubcategoria(linha)[0] || null,
      subcategoria: valoresSubcategoria(linha).length === 1 ? valoresSubcategoria(linha)[0] : null,
      subcategorias: valoresSubcategoria(linha),
      valor_cotista_centavos: centavos(linha.valor_rateado_centavos),
      total_aeronave_centavos: centavos(linha.valor_total_centavos),
      data_vencimento: grupo ? dataPorGrupo.get(grupo.chave) || null : diaValido(linha.data_vencimento),
      comprovantes: comprovantesDaLinha(linha),
    }
    blocos[classificacao.bloco].despesas.push(despesa)
    if (classificacao.revisar) revisao.push({ id: despesa.id, descricao: despesa.descricao ?? '', motivo: classificacao.revisar })
  }

  for (const chave of chaves) {
    const despesasAno = linhasAno.filter(linha => classificarPrevisao(linha).bloco === chave)
    if (!despesasAno.length) continue
    blocos[chave].total_cotista_centavos = somarValores(despesasAno, 'valor_rateado_centavos')
    blocos[chave].total_aeronave_centavos = somarTotalAeronaveSemDuplicar(despesasAno)
    blocos[chave].despesas.sort((a, b) => String(b.data_emissao ?? '').localeCompare(String(a.data_emissao ?? '')))
  }

  const historico_mensal = mesesHistoricos
    .map(mes => {
      const linhasMes = elegiveis.filter(linha => mesDaLinha(linha) === mes)
      return {
        mes,
        valor_cotista_centavos: somarValores(linhasMes, 'valor_rateado_centavos'),
        total_aeronave_centavos: somarTotalAeronaveSemDuplicar(linhasMes),
      }
    })

  // Médias do Resumo Geral: total do ano de referência ÷ meses fechados.
  // A classificação em blocos é a da previsão; os totais da aeronave por
  // bloco saem de valor_total sem duplicar (mesma despesa em vários cotistas).
  const divisorMeses = mesesFechados > 0 ? mesesFechados : null
  const mediaDoBloco = (chave: BlocoPrevisao) => {
    const total = blocos[chave].total_cotista_centavos
    return total !== null && divisorMeses !== null && divisorMeses > 0
      ? Math.round(total / divisorMeses)
      : null
  }
  const mediaTodoMes = mediaDoBloco('todo_mes')
  const renovacoesAnuais = blocos.renovacoes.total_cotista_centavos ?? 0
  const renovacoesMensal = divisorMeses !== null && divisorMeses > 0
    ? Math.round(renovacoesAnuais / divisorMeses)
    : null

  const despesasVooAno = linhasAno.filter(linha => classificarPrevisao(linha).bloco === 'quando_voce_voa')
  const totalVooCotista = somarValores(despesasVooAno, 'valor_rateado_centavos')
  const totalVooAeronave = somarTotalAeronaveSemDuplicar(despesasVooAno)
  const horasCotista = horas(input.horasCotista)
  const horasAeronaveAno = horas(input.horasAeronaveAno)
  // Total da aeronave do Resumo Geral (rateios de todas as cotas + lançamentos
  // sem rateio): é o total que bate com o quadro. Sem ele (uso interno/testes),
  // cai para a soma deduplicada de valor_total das linhas da cota.
  const resumoTotalAeronave = input.resumoGeralAeronave
    ? centavos(input.resumoGeralAeronave.total_centavos)
    : null
  // Custo por hora da aeronave: total anual do Resumo Geral ÷ H TTL da
  // aeronave no ano (mesma conta do custo/hora do quadro). O custo/hora da
  // cota usa o rateado do cotista ÷ horas operacionais atribuídas ao cotista.
  const custoHoraAeronave = resumoTotalAeronave !== null && horasAeronaveAno !== null && horasAeronaveAno > 0
    ? Math.round(resumoTotalAeronave / horasAeronaveAno)
    : totalVooAeronave !== null && horasAeronaveAno !== null && horasAeronaveAno > 0
      ? Math.round(totalVooAeronave / horasAeronaveAno)
      : null
  const custoHora = totalVooCotista !== null && horasCotista !== null && horasCotista > 0
    ? Math.round(totalVooCotista / horasCotista)
    : null

  // Totais do ano de referência: aeronave (o que bate com o Resumo Geral) e
  // cota do cotista (pelos rateios lançados), lado a lado.
  const totaisAno = {
    aeronave_centavos: resumoTotalAeronave ?? somarTotalAeronaveSemDuplicar(linhasAno),
    cotista_centavos: somarValores(linhasAno, 'valor_rateado_centavos'),
  }
  const mediaMensalAeronave = totaisAno.aeronave_centavos !== null && divisorMeses !== null && divisorMeses > 0
    ? Math.round(totaisAno.aeronave_centavos / divisorMeses)
    : null
  const mediaMensalCotista = totaisAno.cotista_centavos !== null && divisorMeses !== null && divisorMeses > 0
    ? Math.round(totaisAno.cotista_centavos / divisorMeses)
    : null

  const proximosVencimentos: Row[] = vencimentosValidos.map(vencimento => {
    const grupo = grupoPorVencimento.get(String(vencimento.id))
    const ultimo = grupo ? ultimoValorGrupo(grupo.despesas) : null
    return {
      id: String(vencimento.id),
      data_vencimento: String(vencimento.data_vencimento),
      descricao: String(vencimento.descricao ?? ''),
      categoria: vencimento.categoria == null ? null : String(vencimento.categoria),
      valor_cotista_centavos: ultimo?.valor_cotista_centavos ?? null,
      valor_estimado: ultimo !== null && ultimo.valor_cotista_centavos !== null,
      comprovantes: ultimo?.comprovantes ?? [],
    }
  })
  for (const grupo of grupos) {
    if (vencimentoCorrespondente.has(grupo.chave)) continue
    const data = dataPorGrupo.get(grupo.chave)
    if (!data) continue
    const referencia = [...grupo.despesas].sort((a, b) => String(b.data_emissao ?? '').localeCompare(String(a.data_emissao ?? '')))[0]
    const ultimo = ultimoValorGrupo(grupo.despesas)
    proximosVencimentos.push({
      id: `previsto-${grupo.chave}`,
      data_vencimento: data,
      descricao: String(referencia.descricao_despesa ?? categoriaDaLinha(referencia) ?? 'Renovação'),
      categoria: categoriaDaLinha(referencia) || null,
      valor_cotista_centavos: ultimo.valor_cotista_centavos,
      valor_estimado: ultimo.valor_cotista_centavos !== null,
      comprovantes: ultimo.comprovantes,
    })
  }
  const vencimentosNaJanela = proximosVencimentos
    .filter(vencimento => {
      const data = diaValido(vencimento.data_vencimento)
      return data !== null && data >= inicioJanela && data <= fimJanela
    })
    .sort((a, b) => String(a.data_vencimento).localeCompare(String(b.data_vencimento)))
  // Reserva mensal da cota: média mensal do cotista (todo mês + renovações
  // rateadas pelo divisor de meses fechados).
  const reservaMensal = mediaTodoMes !== null && renovacoesMensal !== null
    ? mediaTodoMes + renovacoesMensal
    : null
  const avisos: string[] = []
  if (referencia.parcial) {
    avisos.push(`Ano de ${anoReferencia} em andamento: valores divididos por ${mesesFechados} meses fechados.`)
  }
  if (mediaTodoMes !== null && renovacoesAnuais === 0) {
    avisos.push(`Sem renovações registradas em ${anoReferencia}: a estimativa considera R$ 0 para renovações.`)
  }
  if (mediaTodoMes === null) {
    avisos.push(`Sem despesas mensais em ${anoReferencia}: estimativa mensal indisponível.`)
  }

  return {
    aeronave_id: input.aeronaveId,
    ano: anoReferencia,
    ano_referencia: anoReferencia,
    ano_parcial: referencia.parcial,
    meses_fechados: mesesFechados,
    resumo_geral_aeronave: input.resumoGeralAeronave ? {
      total_centavos: totaisAno.aeronave_centavos,
      custo_hora_centavos: custoHoraAeronave,
      media_mensal_centavos: mediaMensalAeronave,
      h_ttl: horasAeronaveAno,
    } : null,
    periodo_base: {
      inicio: mesesHistoricos[0] ?? null,
      fim: mesesHistoricos[mesesHistoricos.length - 1] ?? null,
      meses: mesesHistoricos,
    },
    avisos,
    reserva_mensal_sugerida_centavos: reservaMensal,
    totais_ano: {
      aeronave_centavos: totaisAno.aeronave_centavos,
      cotista_centavos: totaisAno.cotista_centavos,
      media_mensal_aeronave_centavos: mediaMensalAeronave,
      media_mensal_cotista_centavos: mediaMensalCotista,
      h_ttl_aeronave: horasAeronaveAno,
      horas_cotista: horasCotista,
    },
    componentes: {
      media_todo_mes_centavos: mediaTodoMes,
      renovacoes_anuais_centavos: renovacoesAnuais,
      renovacoes_mensal_centavos: renovacoesMensal,
      custo_hora_centavos: custoHora,
      custo_hora_aeronave_centavos: custoHoraAeronave,
      horas_cotista_12m: horasCotista,
      horas_aeronave_ano: horasAeronaveAno,
    },
    blocos,
    proximos_vencimentos: vencimentosNaJanela,
    historico_mensal,
    revisao,
  }
}
