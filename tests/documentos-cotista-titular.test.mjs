import test from 'node:test'
import assert from 'node:assert/strict'
import { documentosVinculadosCotista } from '../src/financeiro/documentosCotista.ts'

const nota = { id: 'nf74', url: '/api/nf74.pdf', numero: '74', tipo: 'nf', cotista_id: 'estancia' }
const campos = [{ nome: 'Nota fiscal', url: nota.url, numero: '74', tipo: 'nota_fiscal' }]
const linha = (participante_id, locais = [], proprios = []) => ({
  origem_rateio: 'rateio_despesas', participante_id, anexos_json: JSON.stringify(locais),
  anexos_json_lancamento: JSON.stringify([nota]), urls_documentos_proprios: JSON.stringify(proprios),
})

test('nota individual de Estancia não aparece como documento de GA mesmo com fallback legado', () => {
  assert.deepEqual(documentosVinculadosCotista(linha('ga'), campos), [])
  const docs = documentosVinculadosCotista(linha('estancia', [nota], [nota.url]), campos)
  assert.equal(docs.length, 1)
  assert.equal(docs[0].cotistaId, 'estancia')
  assert.equal(docs[0].numero, '74')
})

test('anexo herdado sem titular não vira documento individual do cotista', () => {
  const row = { ...linha('ga'), anexos_json_lancamento: JSON.stringify([{ ...nota, cotista_id: null }]) }
  const [doc] = documentosVinculadosCotista(row, campos)
  assert.equal(doc.origemVinculo, 'lancamento')
  assert.equal(doc.cotistaId, null)
})

test('anexo realmente gravado no rateio legado conserva o vínculo local', () => {
  const row = { ...linha('ga', [], [nota.url]), anexos_json_lancamento: null }
  const [doc] = documentosVinculadosCotista(row, campos)
  assert.equal(doc.origemVinculo, 'rateio')
  assert.equal(doc.numero, '74')
})
