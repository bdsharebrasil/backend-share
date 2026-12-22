import { instanteUtc, numeroMinutos } from './jornadaTempo'

export const LIMITES_SISTEMA_JORNADA = { dia: 540, semana: 2640, mes: 10560, posCorte: 30 } as const
/** Barreira de integridade de dados; não é o limite legal da jornada. */
export const MAX_JORNADA_INTEGRIDADE_MINUTOS = 24 * 60
export type FonteCalculoJornada = {
  horario_apresentacao?: string | null
  horario_corte?: string | null
  minutos_pos_corte?: number | string | null
  minutos_jornada?: number | string | null
  status?: string
  data?: string
  pernas?: Array<{ horario_ac?: string | null; horario_corte?: string | null; numero?: number }>
}
export function posCorteJornada(jornada: FonteCalculoJornada): number {
  return numeroMinutos(jornada.minutos_pos_corte) ?? LIMITES_SISTEMA_JORNADA.posCorte
}
export function minutosIntervalo(inicio: string | null | undefined, fim: string | null | undefined): number | null {
  const a = instanteUtc(inicio); const b = instanteUtc(fim)
  return a !== null && b !== null && b >= a ? Math.round((b - a) / 60_000) : null
}
function fimJornada(jornada: FonteCalculoJornada, fimPrevisto?: string | null): string | null {
  const pernas = [...(jornada.pernas || [])].sort((a, b) => (a.numero || 0) - (b.numero || 0))
  const ultima = pernas[pernas.length - 1]
  return fimPrevisto || (pernas.length ? ultima?.horario_corte : jornada.horario_corte) || null
}
export function jornadaExcedeIntegridade(jornada: FonteCalculoJornada, fimPrevisto?: string | null): boolean {
  const intervalo = minutosIntervalo(jornada.horario_apresentacao, fimJornada(jornada, fimPrevisto))
  return intervalo !== null && intervalo + posCorteJornada(jornada) > MAX_JORNADA_INTEGRIDADE_MINUTOS
}
export function calcularMinutosJornada(jornada: FonteCalculoJornada, fimPrevisto?: string | null, agora = new Date().toISOString()): number | null {
  const fim = fimPrevisto || fimJornada(jornada) || (jornada.status !== 'encerrada' ? agora : null)
  // AC não substitui apresentação. POU não substitui COR no histórico.
  const intervalo = minutosIntervalo(jornada.horario_apresentacao, fim)
  if (intervalo !== null) {
    const total = intervalo + posCorteJornada(jornada)
    return total <= MAX_JORNADA_INTEGRIDADE_MINUTOS ? total : null
  }
  // Legados sem timestamps completos continuam legíveis, mas não são recalculados.
  if (jornada.status === 'encerrada' && !fimPrevisto) return numeroMinutos(jornada.minutos_jornada)
  return null
}
export function referenciaJornada(jornada: FonteCalculoJornada, fimPrevisto?: string | null, agora = new Date().toISOString()): string {
  const pernas = jornada.pernas || []
  const corte = fimPrevisto || (pernas.length ? pernas[pernas.length - 1]?.horario_corte : jornada.horario_corte)
  const instante = instanteUtc(corte)
  if (instante !== null) return new Date(instante + posCorteJornada(jornada) * 60_000).toISOString()
  if (jornada.status === 'encerrada') {
    const apresentacao = instanteUtc(jornada.horario_apresentacao)
    if (apresentacao !== null) return new Date(apresentacao).toISOString()
    const data = instanteUtc(`${jornada.data?.slice(0, 10)}T23:59:59Z`)
    if (data !== null) return new Date(data).toISOString()
  }
  return agora
}

export type RegistroAcumulacao = FonteCalculoJornada & {
  id: string; tripulante_id?: string | null; jornada_principal_id?: string | null; data: string
}
export function somarAcumuladosRegistrados(registros: RegistroAcumulacao[], data: string, referencia: string, ignorarId = '') {
  const dia = instanteUtc(`${data.slice(0, 10)}T00:00:00Z`)
  const ref = instanteUtc(referencia)
  if (dia === null || ref === null) return { semana: 0, mes: 0, registros_incompletos: 1 }
  const inicioSemana = dia - 6 * 86_400_000
  const mesAlvo = data.slice(0, 7)
  const porRaiz = new Map<string, RegistroAcumulacao>()
  const ignorado = registros.find((registro) => registro.id === ignorarId)
  const raizIgnorada = ignorado?.jornada_principal_id || ignorado?.id
  for (const registro of registros) {
    if (registro.id === ignorarId || registro.status !== 'encerrada') continue
    const raiz = registro.jornada_principal_id || registro.id
    if (raizIgnorada && raiz === raizIgnorada) continue
    const chave = `${registro.tripulante_id || ''}:${raiz}`
    if (!porRaiz.has(chave) || registro.id === raiz) porRaiz.set(chave, registro)
  }
  let semana = 0; let mes = 0; let incompletos = 0
  for (const registro of porRaiz.values()) {
    const diaRegistro = instanteUtc(`${registro.data.slice(0, 10)}T00:00:00Z`)
    if (diaRegistro === null) { incompletos++; continue }
    if (diaRegistro > dia) continue
    const naSemana = diaRegistro >= inicioSemana
    const noMes = registro.data.slice(0, 7) === mesAlvo
    if (!naSemana && !noMes) continue
    const corte = instanteUtc(registro.horario_corte)
    const fim = corte !== null ? corte + posCorteJornada(registro) * 60_000 : null
    if (fim !== null && fim > ref) continue
    // Recalcula quando os timestamps existem; evita propagar um valor histórico
    // absurdo gravado em minutos_jornada.
    const minutos = calcularMinutosJornada(registro)
    if (minutos === null) { incompletos++; continue }
    if (fim === null) incompletos++
    if (naSemana) semana += minutos
    if (noMes) mes += minutos
  }
  return { semana, mes, registros_incompletos: incompletos }
}
