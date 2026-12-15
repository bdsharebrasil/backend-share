import test from 'node:test'
import assert from 'node:assert/strict'
import { mapearPayloadPln, textoIcao } from '../src/routes/pln/mapper.ts'
import { validarFormulario } from '../src/routes/pln/validacao.ts'

const base = {
  identificacao: 'PTABC', regraVoo: 'I', tipoVoo: 'N', numeroAeronaves: '1', tipoAeronave: 'C172', esteira: 'L', equipamento: 'SDFGRWY/S',
  adep: 'SBSP', dataVoo: '2026-12-16', eobt: '10:30', velocidade: 'N0120', nivel: 'F085', rota: 'DCT', ades: 'SBJD', eet: '00:45',
  alternado1: 'SBKP', alternado2: '', outrasInformacoes: 'RMK/TESTE DOF/260101 ORGN/OLD', autonomia: '04:00', pessoasABordo: '2',
  radioEmergencia: 'UHF VHF ELT', sobrevivencia: 'S P D M J', coletes: 'J L F U V', botes: '', corAeronave: 'BRANCA', observacoes: '', piloto: 'PILOTO TESTE',
}
const identidade = { aftn: 'SBBRZXZ', filledBy: 'PILOTO TESTE', anacCode: '123456', phoneNumber: '11999999999' }

test('mapeia FPL IFR completo, DOF/ORGN únicos e códigos de emergência/sobrevivência', () => {
  const payload = mapearPayloadPln(base, identidade, false, new Date('2026-12-15T17:00:00.000Z'))
  assert.equal(payload.icaoMessage.flightRule, 'I')
  assert.equal(payload.icaoMessage.eobt, '1030')
  assert.equal(payload.icaoMessage.otherInfo, 'RMK/TESTE DOF/261216 ORGN/SBBRZXZ')
  assert.equal(payload.supInfo.peopleOnBoard, 2)
  assert.equal(payload.supInfo.emergencyUhf, true)
  assert.equal(payload.supInfo.survivalMaritime, true)
  assert.equal(payload.signature.anacCode, '123456')
  assert.match(payload.systemData.presentationTime, /^\d{2}:\d{2}:\d{2}\.000Z$/)
  assert.match(textoIcao(base, identidade), /^\(FPL-/)
})

test('mapeia VFR simples e mantém confirmação awareDcerta falsa por padrão', () => {
  const vfr = { ...base, regraVoo: 'V', tipoVoo: 'G', outrasInformacoes: '', alternado1: '', pessoasABordo: 'TBN', autonomia: '' }
  const payload = mapearPayloadPln(vfr, identidade)
  assert.equal(payload.icaoMessage.flightRule, 'V')
  assert.equal(payload.supInfo.tbn, true)
  assert.equal(payload.supInfo.peopleOnBoard, 'TBN')
  assert.equal(payload.awareDcerta, false)
  assert.equal(payload.icaoMessage.otherInfo, 'DOF/261216 ORGN/SBBRZXZ')
})

test('rejeita campos inválidos e lista o campo correspondente', () => {
  const invalid = { ...base, adep: 'SB', ades: 'SB', eobt: '29:99', eet: '', velocidade: '120KT', nivel: 'FL085', equipamento: 'BAD', pessoasABordo: 'muitos' }
  const fields = validarFormulario(invalid).map(item => item.campo)
  for (const campo of ['adep','ades','eobt','eet','velocidade','nivel','equipamento','pessoasABordo']) assert.ok(fields.includes(campo), `campo ${campo}`)
})
