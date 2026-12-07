import test from 'node:test'
import assert from 'node:assert/strict'
import { isValidCpf, normalizeCpf, passwordResetRoutes } from '../src/routes/passwordResetRoutes.ts'

function makeEnv(profile = { id: 'user-123', email: 'demo@share-brasil.com', cpf: '529.982.247-25', data_nascimento: '1980-01-02', status: 'ativo' }) {
  const rateCounts = new Map()
  const RATE_LIMITER = {
    idFromName: name => name,
    get: id => ({
      fetch: async (_url, init) => {
        const { minuteWindow, perMinute } = JSON.parse(init.body)
        const key = `${id}:${minuteWindow}`
        const count = (rateCounts.get(key) ?? 0) + 1
        rateCounts.set(key, count)
        return Response.json({ allowed: count <= perMinute })
      },
    }),
  }
  return {
    RATE_LIMITER,
    SHARE_DB: {
      prepare: sql => ({
        bind: (...params) => ({
          all: async () => {
            assert.match(sql, /FROM user_profiles/)
            assert.deepEqual(params, ['52998224725'])
            return { results: Array.isArray(profile) ? profile : [profile] }
          },
        }),
      }),
    },
    SUPABASE_URL: 'https://supabase.example.test',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  }
}

const resetRequest = (cpf = '529.982.247-25', dataNascimento = '1980-01-02', novaSenha = 'senha6') => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '192.0.2.10' },
  body: JSON.stringify({ cpf, data_nascimento: dataNascimento, nova_senha: novaSenha }),
})

test('normaliza e valida CPF com dígitos verificadores', () => {
  assert.equal(normalizeCpf('529.982.247-25'), '52998224725')
  assert.equal(isValidCpf('52998224725'), true)
  assert.equal(isValidCpf('11111111111'), false)
  assert.equal(isValidCpf('52998224724'), false)
})

test('redefine senha com CPF e nascimento corretos sem expor o e-mail', async () => {
  const originalFetch = globalThis.fetch
  let supabaseRequest
  globalThis.fetch = async (url, init) => {
    supabaseRequest = { url: String(url), init }
    return Response.json({ id: 'user-123' })
  }
  try {
    const response = await passwordResetRoutes.request('/api/auth/password-reset', resetRequest(), makeEnv())
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { sucesso: true })
    assert.equal(supabaseRequest.init.method, 'PUT')
    assert.match(supabaseRequest.url, /\/auth\/v1\/admin\/users\/user-123$/)
    assert.equal(JSON.parse(supabaseRequest.init.body).password, 'senha6')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('retorna mensagem genérica e não altera a senha quando nascimento não confere', async () => {
  const originalFetch = globalThis.fetch
  let called = false
  globalThis.fetch = async () => {
    called = true
    return Response.json({ id: 'user-123' })
  }
  try {
    const response = await passwordResetRoutes.request('/api/auth/password-reset', resetRequest('529.982.247-25', '1981-01-02'), makeEnv())
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'dados_nao_conferem' })
    assert.equal(called, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('não altera senha quando mais de um perfil está cadastrado para o CPF', async () => {
  const originalFetch = globalThis.fetch
  let called = false
  globalThis.fetch = async () => {
    called = true
    return Response.json({ id: 'user-123' })
  }
  try {
    const duplicate = [
      { id: 'user-123', cpf: '529.982.247-25', data_nascimento: '1980-01-02', status: 'ativo' },
      { id: 'user-456', cpf: '52998224725', data_nascimento: '1980-01-02', status: 'ativo' },
    ]
    const response = await passwordResetRoutes.request('/api/auth/password-reset', resetRequest(), makeEnv(duplicate))
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'dados_nao_conferem' })
    assert.equal(called, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('rejeita senha com menos de seis caracteres', async () => {
  const originalFetch = globalThis.fetch
  let called = false
  globalThis.fetch = async () => {
    called = true
    return Response.json({ id: 'user-123' })
  }
  try {
    const response = await passwordResetRoutes.request('/api/auth/password-reset', resetRequest('529.982.247-25', '1980-01-02', '12345'), makeEnv())
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'dados_nao_conferem' })
    assert.equal(called, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})
