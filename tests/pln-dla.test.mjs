import test from 'node:test'
import assert from 'node:assert/strict'
import { textoDla, classificarResposta, tituloMensagem } from '../src/routes/pln/dla.ts'

const form = {
  identificacao: 'PTABC', regraVoo: 'I', tipoVoo: 'N', numeroAeronaves: '1', tipoAeronave: 'C172', esteira: 'L',
  equipamento: 'SDFGRWY/S', adep: 'SBSP', dataVoo: '2026-12-16', eobt: '10:30', velocidade: 'N0120', nivel: 'F085',
  rota: 'DCT', ades: 'SBJD', eet: '00:45', alternado1: '', alternado2: '', outrasInformacoes: '', autonomia: '',
  pessoasABordo: '2', radioEmergencia: '', sobrevivencia: '', coletes: '', botes: '', corAeronave: '', observacoes: '', piloto: '',
}

test('textoDla restabelece o EOBT do plano aprovado', () => {
  const texto = textoDla(form)
  assert.match(texto, /^\(DLA-PTABC-SBSP1030-SBJD /)
  assert.match(texto, /DOF\/261216/)
  assert.match(texto, /EOBT RESTABELECIDO/)
})

test('classificarResposta distingue aprovação, aviso e rejeição', () => {
  assert.equal(classificarResposta('SUCCESS', []), 'APROVACAO')
  assert.equal(classificarResposta('WARNING', []), 'AVISO')
  assert.equal(classificarResposta('INVALID', []), 'REJEICAO')
  assert.equal(classificarResposta(null, ['Plano aprovado com sucesso']), 'APROVACAO')
  assert.equal(tituloMensagem('APROVACAO'), 'Plano aprovado')
})
