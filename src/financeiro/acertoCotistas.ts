import { calcularBalancoMensal, type AjusteBalanco, type PagamentoBalanco, type ParticipanteBalanco, type RateioBalanco } from './balancoMensal'

type DadosBalanco = {
  participantes: ParticipanteBalanco[]; rateios: RateioBalanco[]
  pagamentos: PagamentoBalanco[]; ajustes: AjusteBalanco[]
}

/** Aceita o parâmetro `meses` do dashboard ("2026-10,2026-11"); ignora valores inválidos. */
export function lerMesesAcerto(valor: string | undefined): string[] {
  return [...new Set(String(valor || '').split(',').map(mes => mes.trim())
    .filter(mes => /^20\d{2}-(0[1-9]|1[0-2])$/.test(mes)))].sort()
}

function resumir(balanco: ReturnType<typeof calcularBalancoMensal>) {
  const { linhas, ajustes: _ajustes, ...resultado } = balanco
  // A tela só precisa saber quem está com cada conta; o restante já está em `despesas`.
  return { ...resultado, linhas: linhas.map(r => ({ id: r.id, responsavelId: r.responsavelId ?? null })) }
}

/**
 * Acerto entre cotistas pronto para exibir. Tela e PDF mostram este resultado,
 * sem refazer a conta. `periodo` considera só os meses escolhidos; `acumulado`,
 * todo o histórico até o fim do último mês. As duas bases usam a mesma data de corte.
 */
export function calcularAcertoCotistas(dados: DadosBalanco, meses: string[]) {
  if (!meses.length) return null
  const [ano, mes] = meses[meses.length - 1].split('-').map(Number)
  const inicio = `${meses[0]}-01`
  const fim = new Date(Date.UTC(ano, mes, 0)).toISOString().slice(0, 10)
  const calcular = (de: string, somente?: string[]) => resumir(calcularBalancoMensal(
    dados.participantes, dados.rateios, dados.pagamentos, dados.ajustes, de, fim, somente,
  ))
  return { versao: 1 as const, meses, inicio, fim, periodo: calcular(inicio, meses), acumulado: calcular('2000-01-01') }
}
