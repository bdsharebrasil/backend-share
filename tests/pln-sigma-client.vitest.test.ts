import { describe, expect, it } from 'vitest'
import { assertSigmaConfigured, assertSigmaLoginConfigured, looksLikeInteractiveLogin, SIGMA_ENDPOINTS, sigmaRequest } from '../src/routes/pln/sigma-client'

describe('cliente SIGMA best-effort', () => {
  it('monta o login e a validação capturada; identifica envio como tentativa ainda não confirmada', async () => {
    expect(() => assertSigmaLoginConfigured()).not.toThrow()
    expect(SIGMA_ENDPOINTS.validateMessage.url).toBe('https://sigma.decea.mil.br/sigma-api/v1/plni/ats-message/validate')
    expect(SIGMA_ENDPOINTS.validateMessage.method).toBe('POST')
    expect(SIGMA_ENDPOINTS.sendMessage.url).toBe('https://sigma.decea.mil.br/sigma-api/v1/plni/ats-message/send')
    expect(() => assertSigmaConfigured()).not.toThrow()

    const operation = SIGMA_ENDPOINTS.validateMessage.buildRequest('token-teste', { icaoMessage: { type: 'FPL' } })
    expect(operation.headers).toMatchObject({ Authorization: 'Bearer token-teste', 'Content-Type': 'application/json' })
    expect(JSON.parse(String(operation.body))).toEqual({ icaoMessage: { type: 'FPL' } })
    await expect(SIGMA_ENDPOINTS.validateMessage.parseResponse(new Response(JSON.stringify({ status: 'WARNING', draftId: 123 }))))
      .resolves.toEqual({ status: 'WARNING', draftId: 123 })

    const request = SIGMA_ENDPOINTS.login.buildRequest('usuario-teste', 'senha-teste')
    expect(request.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json' })
    expect(JSON.parse(String(request.body))).toEqual({ username: 'usuario-teste', password: 'senha-teste' })
    await expect(SIGMA_ENDPOINTS.login.extractToken(new Response(JSON.stringify({ accessToken: 'token-teste' })))).resolves.toBe('token-teste')
    await expect(SIGMA_ENDPOINTS.login.extractToken(new Response(JSON.stringify({ accessToken: '' })))).resolves.toBeNull()

  })

  it('preserva o corpo e o status HTTP devolvidos pelo SIGMA', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Campo inválido' }), { status: 412 })
    try {
      await expect(sigmaRequest('validateMessage', 'token-teste', {})).rejects.toMatchObject({
        code: 'SIGMA_HTTP_ERRO', status: 412, sigmaStatus: 412, details: '{"message":"Campo inválido"}',
      })
    } finally { globalThis.fetch = originalFetch }
  })

  it('reconhece respostas de autenticação interativa sem tentar contorná-las', () => {
    expect(looksLikeInteractiveLogin('CAPTCHA required')).toBe(true)
    expect(looksLikeInteractiveLogin('gov.br autenticação em duas etapas')).toBe(true)
    expect(looksLikeInteractiveLogin('invalid username or password')).toBe(false)
  })
})
