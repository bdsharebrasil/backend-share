import type { FormularioIcao } from './tipos'

export type ErroCampo = { campo: keyof FormularioIcao; mensagem: string }

const hhmm = (v: string) => /^(?:[01]\d|2[0-3]):?[0-5]\d$/.test(v.trim())
const indicadores = new Set(['RMK', 'REG', 'TYP', 'PBN', 'NAV', 'DAT', 'OPR', 'RALT', 'DOF', 'ORGN', 'STS', 'COM', 'NAV', 'DEP', 'DEST', 'ALTN', 'CODE', 'DLE', 'PER', 'RIF', 'SEL', 'TAS', 'IFP', 'EET', 'PBN'])

export function validarFormulario(form: FormularioIcao): ErroCampo[] {
  const erros: ErroCampo[] = []
  const add = (campo: keyof FormularioIcao, mensagem: string) => erros.push({ campo, mensagem })
  const adep = String(form.adep ?? '').trim().toUpperCase()
  const ades = String(form.ades ?? '').trim().toUpperCase()
  if (!/^[A-Z0-9]{4}$/.test(adep)) add('adep', 'ADEP deve conter quatro caracteres alfanuméricos.')
  if (!/^[A-Z0-9]{4}$/.test(ades)) add('ades', 'ADES deve conter quatro caracteres alfanuméricos.')
  if (adep && ades && adep === ades) add('ades', 'ADEP e ADES devem ser diferentes.')
  if (!/^[A-Z0-9]{2,7}$/i.test(String(form.identificacao ?? '').trim())) add('identificacao', 'Indicativo deve conter de 2 a 7 caracteres alfanuméricos.')
  if (!hhmm(String(form.eobt ?? ''))) add('eobt', 'EOBT deve estar em HH:MM ou HHMM e ser válido.')
  if (!hhmm(String(form.eet ?? ''))) add('eet', 'EET deve estar em HH:MM ou HHMM e ser válido.')
  if (!/^(?:N\d{4}|K\d{4}|M\d{3})$/i.test(String(form.velocidade ?? '').trim())) add('velocidade', 'Velocidade deve usar N0000, K0000 ou M000.')
  if (!/^(?:F\d{3}|A\d{3}|S\d{4}|VFR)$/i.test(String(form.nivel ?? '').trim())) add('nivel', 'Nível deve usar F000, A000, S0000 ou VFR.')
  if (!/^[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}$/i.test(String(form.equipamento ?? '').trim())) add('equipamento', 'Equipamento deve usar o formato XXXX/Y.')
  const pob = String(form.pessoasABordo ?? '').trim()
  if (pob && !/^(?:\d{1,3}|TBN)$/i.test(pob)) add('pessoasABordo', 'Pessoas a bordo deve ser numérico ou TBN.')
  if (String(form.botes ?? '').trim()) add('botes', 'Formato dos botes ainda não confirmado; limpe o campo antes de validar.')
  const other = String(form.outrasInformacoes ?? '').trim().toUpperCase()
  if (other.includes('-')) add('outrasInformacoes', 'Campo 18 (Outros dados) não pode conter hífen; mantenha os dados do Item 19 nas informações suplementares.')
  for (const token of other.split(/\s+/).filter(Boolean)) {
    const slash = token.indexOf('/')
    const key = slash < 0 ? '' : token.slice(0, slash)
    if (key && !indicadores.has(key)) add('outrasInformacoes', `Indicador ICAO não reconhecido: ${key}/.`)
    if (['DOF', 'ORGN'].includes(key) && slash === token.length - 1) add('outrasInformacoes', `${key}/ precisa ter um valor.`)
  }
  const dataVoo = String(form.dataVoo ?? '')
  let dataValida = false
  if (/^\d{4}-\d{2}-\d{2}$/.test(dataVoo)) {
    const data = new Date(`${dataVoo}T00:00:00Z`)
    dataValida = !Number.isNaN(data.getTime()) && data.toISOString().slice(0, 10) === dataVoo
  }
  if (!dataValida) add('dataVoo', 'Data do voo inválida.')
  return erros
}
