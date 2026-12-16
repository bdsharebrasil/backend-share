type OperationEndpoint = {
  url: string | null
  method: string | null
  // TODO DevTools: montar os headers/cookie/token e body no formato exato da chamada capturada.
  buildRequest: ((token: string, body?: unknown) => RequestInit) | null
  // TODO DevTools: interpretar o corpo/resposta real e normalizá-lo sem expor tokens.
  parseResponse: ((response: Response) => Promise<unknown>) | null
}

export const SIGMA_ENDPOINTS = {
  login: {
    url: 'https://sigma.decea.mil.br/sigma-api/v1/auth/login?source=PLNI_UI',
    method: 'POST',
    buildRequest: (usuario: string, senha: string): RequestInit => ({
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: usuario, password: senha }),
    }),
    extractToken: async (response: Response): Promise<string | null> => {
      let data: unknown
      try { data = await response.json() }
      catch { throw new SigmaError('SIGMA_RESPOSTA_LOGIN_NAO_RECONHECIDA', 503) }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null
      const token = (data as Record<string, unknown>).accessToken
      return typeof token === 'string' && token.trim() ? token.trim() : null
    },
  },
  validateMessage: { url: null, method: null, buildRequest: null, parseResponse: null } as OperationEndpoint,
  sendMessage: { url: null, method: null, buildRequest: null, parseResponse: null } as OperationEndpoint,
  getUserDetails: { url: null, method: null, buildRequest: null, parseResponse: null } as OperationEndpoint,
  getAftnAddress: { url: null, method: null, buildRequest: null, parseResponse: null } as OperationEndpoint,
} as const

export class SigmaError extends Error {
  constructor(readonly code: string, readonly status = 503) { super(code); this.name = 'SigmaError' }
}

export function looksLikeInteractiveLogin(text: string): boolean {
  return /captcha|gov\.br|\b2fa\b|two.?factor|autentica[cç][aã]o em duas etapas|c[oó]digo de verifica[cç][aã]o/i.test(text)
}
function interactiveRedirect(response: Response): boolean {
  return /gov\.br|captcha|two.?factor|2fa|verifica[cç][aã]o/i.test(response.headers.get('location') ?? '')
}

export function assertSigmaConfigured(): void {
  assertSigmaLoginConfigured()
  const operations = [SIGMA_ENDPOINTS.validateMessage, SIGMA_ENDPOINTS.sendMessage, SIGMA_ENDPOINTS.getUserDetails, SIGMA_ENDPOINTS.getAftnAddress]
  if (operations.some(endpoint => !endpoint.url || !endpoint.method || !endpoint.buildRequest || !endpoint.parseResponse)) {
    throw new SigmaError('SIGMA_ENDPOINTS_TODO', 503)
  }
}

export function assertSigmaLoginConfigured(): void {
  const login = SIGMA_ENDPOINTS.login
  if (!login.url || !login.method || !login.buildRequest || !login.extractToken) throw new SigmaError('SIGMA_ENDPOINTS_TODO', 503)
}

export async function sigmaLogin(usuario: string, senha: string): Promise<string> {
  const endpoint = SIGMA_ENDPOINTS.login
  if (!endpoint.url || !endpoint.method || !endpoint.buildRequest || !endpoint.extractToken) throw new SigmaError('SIGMA_ENDPOINTS_TODO', 503)
  let response: Response
  try {
    response = await fetch(endpoint.url, { ...endpoint.buildRequest(usuario, senha), method: endpoint.method, signal: AbortSignal.timeout(12_000), redirect: 'manual' })
  } catch { throw new SigmaError('SIGMA_INDISPONIVEL', 503) }
  const bodyText = await response.clone().text().catch(() => '')
  if (looksLikeInteractiveLogin(bodyText) || interactiveRedirect(response)) throw new SigmaError('SIGMA_EXIGE_2FA_OU_CAPTCHA', 401)
  if (response.status >= 300 && response.status < 400) throw new SigmaError('SIGMA_REDIRECT_LOGIN_NAO_RECONHECIDO', 503)
  if (!response.ok) throw new SigmaError(response.status === 401 || response.status === 403 ? 'SIGMA_CREDENCIAIS_INVALIDAS' : 'SIGMA_INDISPONIVEL', response.status === 401 || response.status === 403 ? 401 : 503)
  const token = await endpoint.extractToken(response)
  if (!token) throw new SigmaError('SIGMA_RESPOSTA_LOGIN_NAO_RECONHECIDA', 503)
  return token
}

export async function sigmaRequest<T>(name: 'getUserDetails' | 'getAftnAddress' | 'validateMessage' | 'sendMessage', token: string, body?: unknown): Promise<T> {
  const endpoint = SIGMA_ENDPOINTS[name]
  if (!endpoint.url || !endpoint.method || !endpoint.buildRequest || !endpoint.parseResponse) throw new SigmaError('SIGMA_ENDPOINTS_TODO', 503)
  // Não repetir nenhuma chamada até a captura comprovar a idempotência da operação.
  const attempts = 1
  for (let attempt = 0; attempt < attempts; attempt++) {
    let response: Response
    try {
      response = await fetch(endpoint.url, { ...endpoint.buildRequest(token, body), method: endpoint.method, signal: AbortSignal.timeout(15_000), redirect: 'manual' })
    } catch {
      if (attempt + 1 < attempts) continue
      throw new SigmaError('SIGMA_INDISPONIVEL', 503)
    }
    const bodyText = await response.clone().text().catch(() => '')
    if (looksLikeInteractiveLogin(bodyText) || interactiveRedirect(response)) throw new SigmaError('SIGMA_EXIGE_2FA_OU_CAPTCHA', 401)
    if (response.status >= 300 && response.status < 400) throw new SigmaError('SIGMA_REDIRECT_NAO_RECONHECIDO', 503)
    if (response.status === 401) throw new SigmaError('SIGMA_SESSAO_EXPIRADA', 401)
    if (!response.ok) {
      if (attempt + 1 < attempts && (response.status >= 500 || response.status === 429)) continue
      throw new SigmaError('SIGMA_INDISPONIVEL', 503)
    }
    try { return await endpoint.parseResponse(response) as T }
    catch { throw new SigmaError('SIGMA_RESPOSTA_NAO_RECONHECIDA', 503) }
  }
  throw new SigmaError('SIGMA_INDISPONIVEL', 503)
}
