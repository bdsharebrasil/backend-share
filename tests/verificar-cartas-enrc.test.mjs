import test from 'node:test'
import assert from 'node:assert/strict'
import { verificarCartas } from '../scripts/verificar-cartas-enrc.mjs'

// Fixture de transporte; a validação de conteúdo real permanece no teste com rede.
const png = Buffer.alloc(2001)
Buffer.from('89504e470d0a1a0a', 'hex').copy(png)
png.writeUInt32BE(256, 16)
png.writeUInt32BE(256, 20)
const catalog = () => Response.json({ available: { alta: true, baixa: true } })
const tile = () => new Response(png, { headers: { 'Content-Type': 'image/png' } })
const options = { aguardar: async () => {}, log: () => {} }

test('retenta catálogo e tile após 502 sem dispensar validação das duas famílias', async () => {
  const calls = new Map()
  await verificarCartas(async path => {
    const count = (calls.get(path) ?? 0) + 1
    calls.set(path, count)
    if (count === 1) return Response.json({ detail: 'GeoServer respondeu HTTP 403' }, { status: 502 })
    return path.endsWith('/camadas') ? catalog() : tile()
  }, options)
  assert.deepEqual([...calls.values()], [2, 2, 2])
})

test('403 persistente na origem mantém falha explícita após três tentativas', async () => {
  let calls = 0
  await assert.rejects(verificarCartas(async () => {
    calls++
    return Response.json({ detail: 'GeoServer GetCapabilities respondeu HTTP 403' }, { status: 502 })
  }, options), /\/api\/cartas\/camadas: HTTP 502.*HTTP 403/)
  assert.equal(calls, 3)
})

test('erro 404 no Worker falha imediatamente', async () => {
  let calls = 0
  await assert.rejects(verificarCartas(async () => {
    calls++
    return new Response('rota ausente', { status: 404 })
  }, options), /HTTP 404/)
  assert.equal(calls, 1)
})

test('catálogo incompleto e PNG inválido continuam reprovados', async () => {
  await assert.rejects(verificarCartas(async () => Response.json({ available: { alta: true, baixa: false } }), options), /baixa disponível/)
  await assert.rejects(verificarCartas(async path => path.endsWith('/camadas') ? catalog() : new Response('erro', { headers: { 'Content-Type': 'image/png' } }), options), /Expected values/)
})

test('falha de rede recebe novas tentativas e mantém limite de três consultas', async () => {
  let calls = 0
  await assert.rejects(verificarCartas(async () => {
    calls++
    throw new TypeError('fetch failed')
  }, options), /falha de rede: fetch failed/)
  assert.equal(calls, 3)
})
