import { minutosEntreHorarios } from './balancoOperacional'

/**
 * Mesma regra do Fechamento Balanço da Share Brasil:
 * tempo operacional AC→COR; voo DEP→POU; fallback nos tempos decimais
 * próprios (nunca trocar o denominador operacional pelo de voo).
 * TR/VT: uma etapa física dividida igualmente entre cotistas ativos.
 * Empréstimo: atribuir exclusivamente ao tomador identificado.
 */
export type VooPortal = Record<string, unknown> & { mes?: string; percentualAtribuido?: number }
export type CotaVooPortal = {
  id: string
  cliente_id: string | null
  socio_id: string | null
  percentual_sociedade: number | null
  status: string | null
}

const normalizar = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim()
const texto = (v: unknown) => String(v ?? '').trim()
const numero = (v: unknown): number | null => v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v)
const verdadeiro = (v: unknown) => v === true || Number(v) === 1 || String(v).toLowerCase() === 'true'
const horasDecimais = (v: unknown) => {
  const n = numero(v)
  return n === null || n < 0 ? null : n * 60
}

export const vooCompartilhadoPortal = (v: VooPortal) =>
  !verdadeiro(v.voo_emprestado) && ['TR - TRASLADO', 'VT - VOO TESTE'].includes(normalizar(v.natureza_voo))

export function temposVooPortal(v: VooPortal) {
  return {
    minutosOperacionais: minutosEntreHorarios(v.tempo_ac, v.tempo_cor) ?? horasDecimais(v.tempo_total),
    minutosVoo: minutosEntreHorarios(v.tempo_dep, v.tempo_pou) ?? horasDecimais(v.tempo_voo),
  }
}

/** A base é o vínculo exato da sessão, não apenas um cliente com várias aeronaves. */
export function percentualVooCotistaPortal(
  voo: VooPortal,
  cotista: Pick<CotaVooPortal, 'id' | 'cliente_id' | 'socio_id'>,
  ativos: readonly CotaVooPortal[],
): number {
  if (vooCompartilhadoPortal(voo)) {
    const participantes = ativos.filter(c =>
      (c.status === null || ['ATIVO', 'ATIVA'].includes(normalizar(c.status)))
      && Number(c.percentual_sociedade) > 0)
    return participantes.some(c => c.id === cotista.id) ? 100 / participantes.length : 0
  }
  const emprestado = verdadeiro(voo.voo_emprestado)
  // Mesmo voo emprestado com tomador não identificado NÃO volta ao cedente.
  const clienteVoo = texto(emprestado ? voo.cliente_tomador_emprestimo_id : voo.cliente_id)
  const socioVoo = texto(emprestado ? voo.socio_tomador_emprestimo_id : voo.socio_id)
  if (!clienteVoo && !socioVoo) return 0
  return (clienteVoo && cotista.cliente_id === clienteVoo)
    || (socioVoo && cotista.socio_id === socioVoo) ? 100 : 0
}

export function voosDoCotistaPortal(
  voos: readonly VooPortal[],
  cotista: CotaVooPortal,
  ativos: readonly CotaVooPortal[],
): VooPortal[] {
  return voos.flatMap(v => {
    const porcentagem = percentualVooCotistaPortal(v, cotista, ativos)
    return porcentagem > 0 ? [{ ...v, percentualAtribuido: porcentagem }] : []
  })
}

/**
 * Base de cobrança de manutenção por hora. Para voo emprestado, a hora é
 * atribuída ao titular/cedente registrado em cliente_id ou socio_id; os campos
 * *_tomador_emprestimo_id identificam quem usou a aeronave e não recebem esta
 * cobrança. Voos TR/VT continuam divididos igualmente entre cotas ativas.
 */
export function horasManutencaoPorCotistaPortal(
  voos: readonly VooPortal[],
  cotistas: readonly CotaVooPortal[],
  chaveCotista: (cotista: CotaVooPortal) => string = cotista => cotista.id,
): Map<string, number> {
  const horas = new Map<string, number>()
  const adicionar = (cotista: CotaVooPortal, minutos: number) => {
    const chave = texto(chaveCotista(cotista))
    if (chave) horas.set(chave, (horas.get(chave) ?? 0) + minutos / 60)
  }
  for (const voo of voos) {
    const minutos = temposVooPortal(voo).minutosOperacionais
    if (minutos === null || minutos <= 0) continue
    if (vooCompartilhadoPortal(voo)) {
      const participantes = cotistas.filter(c =>
        (c.status === null || ['ATIVO', 'ATIVA'].includes(normalizar(c.status)))
        && Number(c.percentual_sociedade) > 0)
      if (!participantes.length) continue
      for (const cotista of participantes) adicionar(cotista, minutos / participantes.length)
      continue
    }
    // Em voo cedido, cliente_id/socio_id representam o cotista titular que
    // recebe a hora de manutenção; os campos tomador identificam o usuário.
    const clienteTitular = texto(voo.cliente_id)
    const socioTitular = texto(voo.socio_id)
    if (!clienteTitular && !socioTitular) continue
    for (const cotista of cotistas) {
      if ((clienteTitular && cotista.cliente_id === clienteTitular)
        || (socioTitular && cotista.socio_id === socioTitular)) adicionar(cotista, minutos)
    }
  }
  return horas
}
