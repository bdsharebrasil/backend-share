import { describe, expect, it } from 'vitest'
import { assertSigmaConfigured, assertSigmaLoginConfigured, looksLikeInteractiveLogin, SIGMA_ENDPOINTS, SigmaError } from '../src/routes/pln/sigma-client'

describe('cliente SIGMA seguro e fail-closed', () => {
  it('monta o login capturado e extrai o token sem expor outras operações não configuradas', async () => {
    expect(() => assertSigmaLoginConfigured()).not.toThrow()
    expect(SIGMA_ENDPOINTS.validateMessage.url).toBeNull()
    expect(SIGMA_ENDPOINTS.sendMessage.url).toBeNull()

    const request = SIGMA_ENDPOINTS.login.buildRequest('usuario-teste', 'senha-teste')
    expect(request.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json' })
    expect(JSON.parse(String(request.body))).toEqual({ username: 'usuario-teste', password: 'senha-teste' })
    await expect(SIGMA_ENDPOINTS.login.extractToken(new Response(JSON.stringify({ accessToken: 'token-teste' })))).resolves.toBe('token-teste')
    await expect(SIGMA_ENDPOINTS.login.extractToken(new Response(JSON.stringify({ accessToken: '' })))).resolves.toBeNull()

    expect(() => assertSigmaConfigured()).toThrowError(SigmaError)
    expect(() => assertSigmaConfigured()).toThrow('SIGMA_ENDPOINTS_TODO')
  })

  it('reconhece respostas de autenticação interativa sem tentar contorná-las', () => {
    expect(looksLikeInteractiveLogin('CAPTCHA required')).toBe(true)
    expect(looksLikeInteractiveLogin('gov.br autenticação em duas etapas')).toBe(true)
    expect(looksLikeInteractiveLogin('invalid username or password')).toBe(false)
  })
})
