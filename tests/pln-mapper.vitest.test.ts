import { describe, expect, it } from 'vitest'
import { mapearPayloadPln, textoIcao } from '../src/routes/pln/mapper'
import { validarFormulario } from '../src/routes/pln/validacao'

const base = {
  identificacao: 'PTABC', regraVoo: 'I' as const, tipoVoo: 'N' as const, numeroAeronaves: '1', tipoAeronave: 'C172', esteira: 'L' as const, equipamento: 'SDFGRWY/S',
  adep: 'SBSP', dataVoo: '2026-12-16', eobt: '10:30', velocidade: 'N0120', nivel: 'F085', rota: 'DCT', ades: 'SBJD', eet: '00:45',
  alternado1: 'SBKP', alternado2: '', outrasInformacoes: 'RMK/TESTE DOF/260101 ORGN/OLD', autonomia: '04:00', pessoasABordo: '2',
  radioEmergencia: 'UHF VHF ELT', sobrevivencia: 'S P D M J', coletes: 'J L F U V', botes: '', corAeronave: 'BRANCA', observacoes: '', piloto: 'PILOTO TESTE',
}
const identidade = { aftn: 'SBBRZXZ', filledBy: 'PILOTO TESTE', anacCode: '123456', phoneNumber: '11999999999' }

describe('integração PLN mapper e validação local', () => {
  it('mapeia um IFR completo com DOF/ORGN únicos e metadados de segurança', () => {
    const payload = mapearPayloadPln(base, identidade, false, new Date('2026-12-15T17:00:00.000Z'))
    expect(payload.icaoMessage.flightRule).toBe('I')
    expect(payload.icaoMessage.eobt).toBe('1030')
    expect(payload.icaoMessage.otherInfo).toBe('RMK/TESTE DOF/261216 ORGN/SBBRZXZ')
    expect(payload.supInfo.peopleOnBoard).toBe(2)
    expect(payload.supInfo.emergencyUhf).toBe(true)
    expect(payload.supInfo.survivalMaritime).toBe(true)
    expect(payload.signature.anacCode).toBe('123456')
    expect(payload.awareDcerta).toBe(false)
    expect(payload.systemData.presentationTime).toMatch(/^\d{2}:\d{2}:\d{2}\.000Z$/)
    expect(textoIcao(base, identidade)).toMatch(/^\(FPL-/)
  })

  it('mapeia VFR simples e deixa awareDcerta falso sem confirmação', () => {
    const vfr = { ...base, regraVoo: 'V' as const, tipoVoo: 'G' as const, outrasInformacoes: '', alternado1: '', pessoasABordo: 'TBN', autonomia: '' }
    const payload = mapearPayloadPln(vfr, identidade)
    expect(payload.icaoMessage.flightRule).toBe('V')
    expect(payload.supInfo.tbn).toBe(true)
    expect(payload.supInfo.peopleOnBoard).toBe('TBN')
    expect(payload.awareDcerta).toBe(false)
    expect(payload.icaoMessage.otherInfo).toBe('DOF/261216 ORGN/SBBRZXZ')
  })

  it('remove do Item 18 o bloco suplementar Item 19 anexado por hífens e preserva ORGN', () => {
    const form = { ...base, outrasInformacoes: 'PBN/B2C2D2O2S1 DOF/261224 OPR/TRANSPORTADORA ALDO-E/0430 P/003 R/VHF-A/BRANCA E PRETA-C/RODRIGO ORGN/OLD' }
    const payload = mapearPayloadPln(form, identidade)
    expect(payload.icaoMessage.otherInfo).toBe('PBN/B2C2D2O2S1 OPR/TRANSPORTADORA ALDO DOF/261216 ORGN/SBBRZXZ')
    expect(payload.icaoMessage.otherInfo).not.toContain('-')
  })

  it('mantém assinatura separada da tripulação e representa cadastro vazio de botes', () => {
    const form = { ...base, pilotoAnacCode: '130042', copilotoAnacCode: '987654' }
    const payload = mapearPayloadPln(form, { ...identidade, anacCode: '181383' })

    expect(payload.callSign).toBe(false)
    expect(payload.draftId).toBeNull()
    expect(payload.supInfo).toMatchObject({
      boatD: false, boatNumber: null, boatCapacity: null, boatRefuge: false, boatColor: '',
      pilot: 'PILOTO TESTE', anacCode: '130042', secondAnacCode: '987654',
    })
    expect(payload.signature.anacCode).toBe('181383')
  })

  it('bloqueia qualquer cadastro de botes enquanto o formato não estiver confirmado', () => {
    const errors = validarFormulario({ ...base, botes: '1 4 AMARELO' })
    expect(errors).toContainEqual({
      campo: 'botes',
      mensagem: 'Formato dos botes ainda não confirmado; limpe o campo antes de validar.',
    })
  })

  it('reporta campos inválidos por nome para o formulário', () => {
    const invalid = { ...base, adep: 'SB', ades: 'SB', eobt: '29:99', eet: '', velocidade: '120KT', nivel: 'FL085', equipamento: 'BAD', pessoasABordo: 'muitos' }
    const fields = validarFormulario(invalid).map(item => item.campo)
    for (const campo of ['adep','ades','eobt','eet','velocidade','nivel','equipamento','pessoasABordo']) expect(fields).toContain(campo)
    expect(validarFormulario({ ...base, outrasInformacoes: 'OPR/TRANSPORTADORA ALDO-E/0430' }))
      .toContainEqual({ campo: 'outrasInformacoes', mensagem: 'Campo 18 (Outros dados) não pode conter hífen; mantenha os dados do Item 19 nas informações suplementares.' })
  })
})
