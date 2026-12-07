import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { checkRateLimit, clientIp } from '../lib/cache'

type Bindings = {
  CACHE_KV: KVNamespace
  RATE_LIMITER: DurableObjectNamespace
  SHARE_DB: D1Database
  SUPABASE_URL?: string
  SUPABASE_SERVICE_ROLE_KEY?: string
}

type UserProfile = {
  id: string
  cpf: string | null
  data_nascimento: string | null
  status: string | null
}

const INVALID_DATA = { error: 'dados_nao_conferem' } as const

export function normalizeCpf(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\D/g, '') : ''
}

export function isValidCpf(cpf: string): boolean {
  if (!/^\d{11}$/.test(cpf) || /^([0-9])\1{10}$/.test(cpf)) return false
  const digits = cpf.split('').map(Number)
  const first = digits.slice(0, 9).reduce((sum, digit, index) => sum + digit * (10 - index), 0)
  const check1 = (first * 10) % 11 % 10
  const second = digits.slice(0, 10).reduce((sum, digit, index) => sum + digit * (11 - index), 0)
  const check2 = (second * 10) % 11 % 10
  return check1 === digits[9] && check2 === digits[10]
}

function normalizeBirthDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const date = value.trim()
  let iso: string
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) iso = date
  else {
    const brazilian = date.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
    if (!brazilian) return null
    iso = `${brazilian[3]}-${brazilian[2]}-${brazilian[1]}`
  }
  const parsed = new Date(`${iso}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) return null
  if (iso > new Date().toISOString().slice(0, 10)) return null
  return iso
}

function profileBirthDate(value: string | null): string | null {
  if (!value) return null
  const trimmed = value.trim()
  const isoDate = trimmed.match(/^\d{4}-\d{2}-\d{2}/)?.[0]
  if (isoDate) return normalizeBirthDate(isoDate)
  return normalizeBirthDate(trimmed)
}

export const passwordResetRoutes = new Hono<{ Bindings: Bindings }>()

passwordResetRoutes.use('/api/auth/password-reset', bodyLimit({ maxSize: 8192, onError: c => c.json({ error: 'dados_invalidos' }, 413) }))
passwordResetRoutes.post('/api/auth/password-reset', async c => {
  c.header('Cache-Control', 'no-store, max-age=0')
  c.header('Pragma', 'no-cache')
  if (!c.req.header('content-type')?.toLowerCase().startsWith('application/json')) {
    return c.json({ error: 'json_obrigatorio' }, 415)
  }

  let ipAllowed: boolean
  try {
    ipAllowed = await checkRateLimit(c, `password-reset:ip:${clientIp(c)}`, 5)
  } catch {
    return c.json({ error: 'servico_temporariamente_indisponivel' }, 503)
  }
  if (!ipAllowed) return c.json({ error: 'muitas_tentativas_tente_novamente' }, 429)

  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  if (!body) return c.json({ error: 'dados_invalidos' }, 400)

  const cpf = normalizeCpf(body.cpf)
  const nascimento = normalizeBirthDate(body.data_nascimento)
  const senha = typeof body.nova_senha === 'string' ? body.nova_senha : ''
  if (!isValidCpf(cpf) || !nascimento || senha.length < 12 || senha.length > 128) {
    return c.json(INVALID_DATA, 400)
  }

  let cpfAllowed: boolean
  try {
    cpfAllowed = await checkRateLimit(c, `password-reset:cpf:${cpf}`, 5)
  } catch {
    return c.json({ error: 'servico_temporariamente_indisponivel' }, 503)
  }
  if (!cpfAllowed) return c.json({ error: 'muitas_tentativas_tente_novamente' }, 429)

  const base = c.env.SUPABASE_URL?.trim().replace(/\/+$/, '')
  const serviceRoleKey = c.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  if (!base || !serviceRoleKey) return c.json({ error: 'servico_temporariamente_indisponivel' }, 503)

  try {
    const query = await c.env.SHARE_DB.prepare(
      `SELECT id, cpf, data_nascimento, status
       FROM user_profiles
       WHERE REPLACE(REPLACE(REPLACE(TRIM(COALESCE(cpf, '')), '.', ''), '-', ''), ' ', '') = ?1
       LIMIT 2`,
    ).bind(cpf).all<UserProfile>()
    const candidates = query.results ?? []
    // CPF duplicado não pode ser usado para escolher uma conta arbitrariamente.
    if (candidates.length !== 1 || !candidates[0].id) return c.json(INVALID_DATA, 400)
    const profile = candidates[0]
    const status = String(profile.status ?? '').trim().toUpperCase()
    if (normalizeCpf(profile.cpf) !== cpf || profileBirthDate(profile.data_nascimento) !== nascimento
      || ['INATIVO', 'DESATIVADO', 'BLOQUEADO'].includes(status)) return c.json(INVALID_DATA, 400)

    const response = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(profile.id)}`, {
      method: 'PUT',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: senha }),
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) {
      // Não registrar CPF, nascimento, e-mail ou conteúdo da resposta administrativa.
      console.error('[password-reset] supabase_admin_update_failed', response.status)
      return c.json({ error: 'servico_temporariamente_indisponivel' }, 503)
    }
    return c.json({ sucesso: true })
  } catch {
    return c.json({ error: 'servico_temporariamente_indisponivel' }, 503)
  }
})
