import { describe, expect, it } from 'vitest'
import { assertSigmaConfigured, assertSigmaLoginConfigured, looksLikeInteractiveLogin, SIGMA_ENDPOINTS, SigmaError } from '../src/routes/pln/sigma-client'

describe('cliente SIGMA seguro e fail-closed', () => {
  it('não presume endpoint, método, parser, serializador ou header de sessão', () => {
    expect(SIGMA_ENDPOINTS.login.url).toBeNull()
    expect(SIGMA_ENDPOINTS.login.method).toBeNull()
    expect(SIGMA_ENDPOINTS.login.buildRequest).toBeNull()
    expect(SIGMA_ENDPOINTS.validateMessage.url).toBeNull()
    expect(SIGMA_ENDPOINTS.sendMessage.url).toBeNull()
    expect(() => assertSigmaLoginConfigured()).toThrowError(SigmaError)
    expect(() => assertSigmaConfigured()).toThrowError(SigmaError)
    expect(() => assertSigmaConfigured()).toThrow('SIGMA_ENDPOINTS_TODO')
  })

  it('reconhece respostas de autenticação interativa sem tentar contorná-las', () => {
    expect(looksLikeInteractiveLogin('CAPTCHA required')).toBe(true)
    expect(looksLikeInteractiveLogin('gov.br autenticação em duas etapas')).toBe(true)
    expect(looksLikeInteractiveLogin('invalid username or password')).toBe(false)
  })
})
