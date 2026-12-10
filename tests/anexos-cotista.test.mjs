import test from 'node:test'
import assert from 'node:assert/strict'
import { listarAnexosEditaveis, camposAnexosEditados } from '../src/financeiro/anexosCotista.ts'

const nota = '/api/nota.pdf'
const boleto = '/api/boleto.pdf'
const source = (table, row) => ({ table, row, columns: new Set(Object.keys(row)) })

test('lista uma vez o mesmo arquivo no JSON, nas colunas legadas e nos rateios', () => {
  const pai = source('lancamentos', { url_nf: nota, numero_nf: '123', anexos_json: JSON.stringify([{ url: nota, nome: 'Nota fiscal', numero: '123' }]) })
  const rateio = source('rateio_despesas', { url_nf: nota, numero_nf: '123', url_boleto: boleto, numero_boleto: '456' })
  const docs = listarAnexosEditaveis([pai, rateio])
  assert.equal(docs.length, 2)
  assert.equal(docs.find(d => d.url === nota).compartilhado, true)
})

test('corrige número de um documento sem modificar outros anexos ou dados financeiros', () => {
  const row = { url_nf: nota, numero_nf: '123', numero_doc: '123', valor_centavos: 90000, status: 'PAGO', comprovante_url: '/api/pagamento.pdf', anexos_json: JSON.stringify([{ id: 'a', url: nota, numero: '123', cotista_id: 'c' }, { id: 'b', url: boleto, numero: '456' }]) }
  const changes = camposAnexosEditados(source('rateio_despesas', row), [{ url: nota, numero: '789', excluir: false }])
  assert.equal(changes.numero_nf, '789')
  assert.equal(changes.numero_doc, '789')
  assert.deepEqual(JSON.parse(changes.anexos_json), [{ id: 'a', url: nota, numero: '789', cotista_id: 'c' }, { id: 'b', url: boleto, numero: '456' }])
  for (const campo of ['valor_centavos', 'status', 'comprovante_url']) assert.ok(!(campo in changes))
})

test('remove todas as representações do arquivo selecionado inclusive quando é o último', () => {
  const row = { url_doc: nota, numero_doc: '123', documento_url: nota, documento_numero: '123', anexos_json: JSON.stringify([{ arquivo_url: nota, numero: '123' }]) }
  const changes = camposAnexosEditados(source('rateio_hold', row), [{ url: nota, numero: '123', excluir: true }])
  assert.deepEqual(changes, { anexos_json: '[]', url_doc: null, numero_doc: null, documento_url: null, documento_numero: null })
})

test('substitui URL sem perder a identidade e os metadados do anexo', () => {
  const row = { url_nf: nota, numero_nf: '123', anexos_json: JSON.stringify([{ id: 'a', arquivo_url: nota, tipo: 'nf', numero: '123', cotista_id: 'c' }]) }
  const changes = camposAnexosEditados(source('lancamentos', row), [{ url: nota, novo_url: '/api/nova.pdf', numero: '124', excluir: false }])
  assert.equal(changes.url_nf, '/api/nova.pdf')
  assert.deepEqual(JSON.parse(changes.anexos_json), [{ id: 'a', arquivo_url: '/api/nova.pdf', url: '/api/nova.pdf', tipo: 'nf', numero: '124', cotista_id: 'c' }])
})
