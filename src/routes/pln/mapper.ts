import type { FormularioIcao } from './tipos'

export type SigmaIdentity = { aftn: string; filledBy: string; anacCode: string | null; phoneNumber: string | null }
const clean = (v: unknown) => String(v ?? '').trim().toUpperCase()
const hhmm = (v: unknown) => clean(v).replace(':', '')
const truth = (source: string, flag: string) => clean(source).includes(flag)

function otherInfo(form: FormularioIcao, aftn: string): string {
  const raw = clean(form.outrasInformacoes)
  const item19 = /-E\//i.exec(raw)
  let item18 = raw
  if (item19?.index !== undefined) {
    const suffix = raw.slice(item19.index)
    const nextIndicator = /\s+(?=(?:RMK|REG|TYP|PBN|NAV|DAT|SUR|DEP|DEST|DOF|SEL|CODE|DLE|OPR|ORGN|PER|ALTN|RALT|TALT|RIF|STS|COM|EET|TAS|IFP)\/)/i.exec(suffix)
    item18 = `${raw.slice(0, item19.index).trim()}${nextIndicator ? ` ${suffix.slice(nextIndicator.index).trim()}` : ''}`.trim()
  }
  const parts = item18.split(/\s+/).filter(Boolean)
  const withoutManaged = parts.filter(p => !/^(?:DOF|ORGN)\//.test(p))
  const date = String(form.dataVoo ?? '')
  const dof = /^\d{4}-\d{2}-\d{2}$/.test(date) ? `DOF/${date.slice(2).replaceAll('-', '')}` : ''
  const origin = clean(aftn) ? `ORGN/${clean(aftn)}` : ''
  return [...withoutManaged, dof, origin].filter(Boolean).join(' ')
}

export function mapearPayloadPln(form: FormularioIcao, identity: SigmaIdentity, awareDcerta = false, agora = new Date()) {
  const emergency = clean(form.radioEmergencia)
  const survival = clean(form.sobrevivencia)
  const vest = clean(form.coletes)
  const hasObservations = Boolean(String(form.observacoes ?? '').trim())
  const pob = String(form.pessoasABordo ?? '').trim()
  return {
    draftId: null as number | string | null,
    icaoMessage: {
      type: 'FPL', indicative: clean(form.identificacao), adep: clean(form.adep), eobt: hhmm(form.eobt), ades: clean(form.ades),
      flightRule: form.regraVoo, flightType: form.tipoVoo, number: Number(form.numeroAeronaves) || 1,
      aircraftType: clean(form.tipoAeronave), wakeTurbulence: clean(form.esteira), navCom: clean(form.equipamento),
      cruiseSpeed: clean(form.velocidade), flightLevel: clean(form.nivel), route: clean(form.rota), eet: hhmm(form.eet),
      firstAltn: clean(form.alternado1) || null, secondAltn: clean(form.alternado2) || null,
      otherInfo: otherInfo(form, identity.aftn), newEobt: null, slotCode: null, amendment: null,
    },
    awareDcerta,
    typeOfFlight: form.tipoVoo,
    callSign: false,
    completeFpl: true,
    originalFlightIntentionType: null,
    planId: null,
    supInfo: {
      autonomy: hhmm(form.autonomia), peopleOnBoard: /^(?:\d{1,3}|TBN)$/i.test(pob) ? (/^\d+$/.test(pob) ? Number(pob) : 'TBN') : null,
      tbn: /^TBN$/i.test(pob), emergencyUhf: truth(emergency, 'UHF'), emergencyVhf: truth(emergency, 'VHF'), emergencyElt: truth(emergency, 'ELT'),
      survivalS: truth(survival, 'S'), survivalPolar: truth(survival, 'P'), survivalDesert: truth(survival, 'D'), survivalMaritime: truth(survival, 'M'), survivalJungle: truth(survival, 'J'),
      coleteJ: truth(vest, 'J'), coleteLight: truth(vest, 'L'), coleteFluor: truth(vest, 'F'), coleteUhf: truth(vest, 'U'), coleteVhf: truth(vest, 'V'),
      boatD: false, boatNumber: null, boatCapacity: null, boatRefuge: false, boatColor: '',
      aircraftColor: clean(form.corAeronave), observation: String(form.observacoes ?? '').trim(), hasNoObservations: !hasObservations,
      pilot: String(form.piloto ?? '').trim(), anacCode: String(form.pilotoAnacCode ?? '').trim() || null,
      secondAnacCode: String(form.copilotoAnacCode ?? '').trim(),
    },
    signature: { filledBy: identity.filledBy, anacCode: identity.anacCode, phoneNumber: identity.phoneNumber },
    systemData: {
      messageType: 'FPL', presentationTime: `${agora.toISOString().slice(11, 19)}.000Z`, sender: clean(identity.aftn), priority: 'FF', id: null,
    },
  }
}

export function textoIcao(form: FormularioIcao, identity: SigmaIdentity): string {
  const p = mapearPayloadPln(form, identity)
  const f = p.icaoMessage
  const item13 = `${f.adep}${f.eobt}`
  const item15 = `${f.cruiseSpeed}${f.flightLevel} ${f.route}`.trim()
  const item16 = `${f.ades}${f.eet}${f.firstAltn ? ` ${f.firstAltn}` : ''}${f.secondAltn ? ` ${f.secondAltn}` : ''}`
  const item18 = f.otherInfo
  return `(FPL-${f.indicative}-${f.flightRule}${f.flightType}${f.number}-${f.aircraftType}/${f.wakeTurbulence}-${item13}-${item15}-${item16}${item18 ? `-${item18}` : ''})`
}
