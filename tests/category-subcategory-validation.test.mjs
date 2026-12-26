import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createPaymentRequest } from '../src/financeiro/paymentAgents.ts'
import { categoriaExigePeriodicidade, resolverCategoriaCliente, categoriaClienteVinculadaShare } from '../src/financeiro/categoriaClienteSubcategorias.ts'

const kernel = await readFile(new URL('../src/financeiro/FinanceiroKernel.ts', import.meta.url), 'utf8')
const operations = await readFile(new URL('../src/financeiro/FinanceiroOperations.ts', import.meta.url), 'utf8')
const routes = await readFile(new URL('../src/financeiroRoutes.ts', import.meta.url), 'utf8')
const payableRoutes = await readFile(new URL('../src/financeiro/contasRoutes.ts', import.meta.url), 'utf8')
const sendRoutes = await readFile(new URL('../src/financeiro/enviosPagamentoRoutes.ts', import.meta.url), 'utf8')

function fakeDb({ category = null, shareCategoryClient = null } = {}) {
  return {
    prepare(sql) {
      let bound = []
      return {
        bind(...values) { bound = values; return this },
        async first() {
          if (sql.includes('FROM categoria_movimentacao_cliente')) return category && category.id === bound[0] ? category : null
          if (sql.includes('FROM categoria_movimentacao_share')) return shareCategoryClient ? { categoria_cliente_id: shareCategoryClient } : null
          return null
        },
        async all() { return { results: [] } },
        async run() { return { meta: { changes: 0 } } },
      }
    },
  }
}

const categoria = {
  id: 'cliente-1', nome: 'SEGUROS',
  subcategoria_1: null, subcategoria_2: 'ASSINATURAS',
  subcategoria_3: 'C.M.A', subcategoria_4: null,
}

test('resolução valida subcategoria obrigatória e grava somente na posição configurada', async () => {
  const db = fakeDb({ category: categoria })
  const missing = await resolverCategoriaCliente(db, 'cliente-1', {})
  assert.equal(missing.erro, 'subcategoria_cliente_obrigatoria')

  const selected = await resolverCategoriaCliente(db, 'cliente-1', { subcategoria_3: 'C.M.A' })
  assert.equal(selected.erro, null)
  assert.deepEqual(selected.categoria, {
    id: 'cliente-1', nome: 'SEGUROS',
    subcategoria_1: null, subcategoria_2: null, subcategoria_3: 'C.M.A', subcategoria_4: null,
  })
  assert.equal((await resolverCategoriaCliente(db, 'cliente-1', { subcategoria_4: 'não pertence' })).erro, 'subcategoria_cliente_invalida')
  assert.equal((await resolverCategoriaCliente(db, 'cliente-inexistente', { subcategoria_3: 'C.M.A' })).erro, 'categoria_cliente_invalida')
})

test('posição explícita diferencia subcategorias com nomes repetidos', async () => {
  const categoriaRepetida = { id: 'cliente-1', nome: 'ADM', subcategoria_1: 'Geral', subcategoria_2: 'Geral', subcategoria_3: null, subcategoria_4: null }
  const db = fakeDb({ category: categoriaRepetida })
  const selected = await resolverCategoriaCliente(db, 'cliente-1', { subcategoria_2: 'Geral' })
  assert.deepEqual(selected.categoria, {
    id: 'cliente-1', nome: 'ADM',
    subcategoria_1: null, subcategoria_2: 'Geral', subcategoria_3: null, subcategoria_4: null,
  })
  assert.equal((await resolverCategoriaCliente(db, 'cliente-1', { subcategoria: 'Geral' })).erro, 'subcategoria_cliente_invalida')
  assert.equal((await resolverCategoriaCliente(db, 'cliente-1', { subcategoria_4: 'Geral' })).erro, 'subcategoria_cliente_invalida')
})

test('categoria Share é convertida apenas pelo vínculo categoria_cliente_id', async () => {
  const db = fakeDb({ category: categoria, shareCategoryClient: 'cliente-1' })
  const id = await categoriaClienteVinculadaShare(db, 'share-1')
  assert.equal(id, 'cliente-1')
  const selected = await resolverCategoriaCliente(db, id, { categoria_despesa_subcategoria: 'ASSINATURAS' })
  assert.equal(selected.categoria.subcategoria_2, 'ASSINATURAS')
  assert.equal(selected.categoria.subcategoria_3, null)
})

test('Enviar pagamento rejeita categoria cliente com subcategorias sem seleção', async () => {
  const db = fakeDb({ category: categoria })
  const request = {
    idempotency_key: 'test-key', tipo: 'cliente', categoria_id: 'cliente-1', categoria_cliente_id: 'cliente-1',
    subcategoria_1: null, subcategoria_2: null, subcategoria_3: null, subcategoria_4: null,
  }
  await assert.rejects(createPaymentRequest(db, request, 'user-1'), error => error?.message === 'subcategoria_cliente_obrigatoria')
})

test('backend exige escolha de periodicidade para manutenção de aeronave', async () => {
  assert.equal(categoriaExigePeriodicidade('MANUTENÇÃO AERONAVE'), true)
  assert.equal(categoriaExigePeriodicidade('Manutenção de Aeronave'), true)
  assert.equal(categoriaExigePeriodicidade('SEGUROS'), false)

  const categoriaManutencao = { id: 'cliente-1', nome: 'MANUTENÇÃO AERONAVE', subcategoria_1: null, subcategoria_2: null, subcategoria_3: null, subcategoria_4: null }
  const db = fakeDb({ category: categoriaManutencao })
  const request = {
    idempotency_key: 'maintenance-key', tipo: 'cliente', categoria_id: 'cliente-1', categoria_cliente_id: 'cliente-1',
    periodicidade: null, subcategoria_1: null, subcategoria_2: null, subcategoria_3: null, subcategoria_4: null,
  }
  await assert.rejects(createPaymentRequest(db, request, 'user-1'), error => error?.message === 'periodicidade_categoria_obrigatoria')
})

test('fluxos de lançamento e conta a pagar chamam validação de categoria cliente no backend', () => {
  const createExpense = kernel.slice(kernel.indexOf('export async function createExpense('), kernel.indexOf('export async function createDirectExternalExpense('))
  const issueRevenue = kernel.slice(kernel.indexOf('export async function issueRevenue('), kernel.indexOf('export async function', kernel.indexOf('export async function issueRevenue(') + 1))
  const payableCreate = payableRoutes.slice(payableRoutes.indexOf("contasRoutes.post('/contas-apagar'"), payableRoutes.indexOf("contasRoutes.get('/contas-areceber'"))
  assert.match(createExpense, /resolveClientCategoryMetadata\(db, categoriaClienteId, command\)/)
  assert.match(createExpense, /categoriaClienteVinculadaShare/)
  assert.match(issueRevenue, /resolveClientCategoryMetadata\(db, categoriaClienteId, command\)/)
  assert.match(payableCreate, /await createExpense\(/)
  assert.match(sendRoutes, /createPaymentRequest\(c\.env\.SHARE_DB, input/)
})

test('rateio usa categoria cliente e subcategorias nas tabelas de cliente e holding', () => {
  const rateioRoute = routes.slice(routes.indexOf("financeiroRoutes.post('/dashboard/financeiro/movimentacoes/:origemTipo/:origemId/rateio'"), routes.indexOf("financeiroRoutes.get('/dashboard/financeiro/movimentacoes'"))
  assert.match(rateioRoute, /categoriaClienteDaOrigemRateio/)
  assert.match(rateioRoute, /categoria_id: categoriaId/)
  assert.match(rateioRoute, /subcategoria_1: subcategorias\.subcategoria_1/)
  assert.match(rateioRoute, /INSERT INTO rateio_despesas[\s\S]*?subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4/)
  assert.match(rateioRoute, /INSERT INTO rateio_hold[\s\S]*?subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4/)
  assert.doesNotMatch(rateioRoute, /const categoriaId = origem\.source\.categoria_share_id/)
})

test('novo movimento holding mantém subcategorias no movimento e no rateio', () => {
  const createHolding = operations.slice(operations.indexOf('export async function registrarMovimentacaoHolding('), operations.indexOf('async function fecharBalancoMensal('))
  assert.match(createHolding, /resolverCategoriaCliente\(db, categoriaId, data\)/)
  assert.match(createHolding, /categoriaExigePeriodicidade\(categoria\.nome\)/)
  assert.match(createHolding, /subcategoria_1, subcategoria_2, subcategoria_3, subcategoria_4/)
  assert.match(createHolding, /categoriaSubcategorias\.subcategoria_3/)
})
