import type { FormularioIcao } from './tipos'

const clean = (v: unknown) => String(v ?? '').trim().toUpperCase()
const hhmm = (v: unknown) => clean(v).replace(':', '')

/** Monta o texto ICAO da DLA (Delay Message) a partir do plano aprovado.
 *  A DLA cancela o adiamento e restabelece o EOBT original do FPL. */
export function textoDla(form: FormularioIcao): string {
  const indicativo = clean(form.identificacao) || 'SEM IND.'
  const adep = clean(form.adep) || '----'
  const ades = clean(form.ades) || '----'
  const eobt = hhmm(form.eobt) || '----'
  const data = /^\d{4}-\d{2}-\d{2}$/.test(String(form.dataVoo ?? '')) ? String(form.dataVoo) : ''
  const dof = data ? `DOF/${data.slice(2).replaceAll('-', '')} ` : ''
  return `(DLA-${indicativo}-${adep}${eobt}-${ades} ${dof}EOBT RESTABELECIDO CONFORME FPL APRESENTADO)`
}

/** Classifica a resposta do SIGMA/PLN em um tipo de mensagem exibível na aba. */
export function classificarResposta(statusSigma: unknown, notificationMessages: unknown): 'APROVACAO' | 'REJEICAO' | 'AVISO' | 'VALIDACAO' | 'OUTRO' {
  const status = clean(statusSigma)
  if (status === 'SUCCESS') return 'APROVACAO'
  if (status === 'WARNING') return 'AVISO'
  if (status === 'INVALID' || status === 'ERROR' || status === 'REJECTED') return 'REJEICAO'
  const textos = Array.isArray(notificationMessages) ? notificationMessages.map((item) => clean(item)).join(' ') : ''
  if (/(APROV|ACEIT|APPROV)/.test(textos)) return 'APROVACAO'
  if (/(REJEIT|RECUS|REJECT|INVALID|ERRO)/.test(textos)) return 'REJEICAO'
  return 'OUTRO'
}

export function tituloMensagem(tipo: string): string {
  const titulos: Record<string, string> = {
    APROVACAO: 'Plano aprovado',
    REJEICAO: 'Plano rejeitado',
    AVISO: 'Aviso do PLN/SIGMA',
    VALIDACAO: 'Resultado da validação',
    ENVIO: 'Envio ao PLN',
    OUTRO: 'Mensagem do PLN/SIGMA',
  }
  return titulos[tipo] ?? titulos.OUTRO
}
