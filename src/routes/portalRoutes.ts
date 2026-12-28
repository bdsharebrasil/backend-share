import { parcelasDoRateio } from '../financeiro/baixasRateio'
import { Hono, Context } from "hono"
import { carregarCustosPortal, mesesAte, premissasHistoricasPortal, calcularCamadasPortal } from "../financeiro/portalCustos"
import { anoReferenciaPrevisao, construirPrevisao } from "../financeiro/portalPrevisao"
import { montarRelatorioGeral, type CustoBruto, type VooMes } from "../financeiro/relatorioGeralCotista"
import { buildLancamentoSemRateioPredicate } from "../financeiro/cotistaDashboard"
import { checkRateLimit, clientIp } from "../lib/cache"
import { normalizarHorarioAgendamento } from "../lib/schedule"
import { buscarReservaDuplicada, RESERVA_DUPLICADA_SQL, respostaReservaDuplicada, type ReservaDuplicadaParametros } from "../lib/reservaDuplicada"
import { haversineKm } from "../lib/geo"
import { buscarPosicoes, configurarProvedor, type PosicaoAeronave } from "../lib/adsbProvider"
import { jornadaOperacionalDisponivel, statusAgendamentoComJornadaSql } from "../lib/flightStatus"
import { buscarAerodromosOficiais } from "../lib/aerodromosOficiais"
import { parseNomesPassageiros, validarPassageirosAgendamento } from "../lib/pesoBalanceamento"
import { getShareBrasilObject, shareBrasilBucket } from '../lib/storage'
import { dashboardCotistaRoutes } from '../financeiro/dashboardCotistaRoutes'

type Bindings = { SHARE_DB: D1Database; SHARE_FILES?: R2Bucket; FILES: R2Bucket; AISWEB_API_KEY?: string; AISWEB_API_PASS?: string; REDEMET_API_KEY?: string; REDMET_API_KEY?: string; CACHE_KV: KVNamespace; RATE_LIMITER: DurableObjectNamespace; CLIENT_SESSION_SECRET?: string; CLIENT_SESSION_TTL_SECONDS?: string; INTERNAL_TOKEN?: string; ADSB_PROVIDER?: string; TELEGRAM_BOT_TOKEN?: string }
type Variables = Record<string, never>

export const portalRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

const log = { debug: (...args: unknown[]) => console.debug(...args), warn: (...args: unknown[]) => console.warn(...args), error: (...args: unknown[]) => console.error(...args) }
type PortalUser = {
  id: string
  login: string
  nome_exibicao: string | null
  url_avatar: string | null
  cliente_id: string | null
  socio_id: string | null
  principal_id: string | null
  permissoes: PortalFeature[] | null
}

export type PortalFeature = 'agendamento' | 'financeiro' | 'aeronave' | 'manutencao'

function parsePortalPermissions(value: unknown): PortalFeature[] | null {
  if (value == null || value === '') return null
  try {
    const parsed = JSON.parse(String(value))
    if (!Array.isArray(parsed)) return []
    const valid = new Set<PortalFeature>(['agendamento', 'financeiro', 'aeronave', 'manutencao'])
    return [...new Set(parsed.filter((item): item is PortalFeature => typeof item === 'string' && valid.has(item as PortalFeature)))]
  } catch {
    return []
  }
}

export function portalHasFeature(user: PortalUser, feature: PortalFeature): boolean {
  return !user.principal_id || user.permissoes === null || user.permissoes.includes(feature)
}

export function portalFeatureForPath(path: string): PortalFeature | null {
  if (/^\/api\/portal\/(aerodromos|disponibilidade|solicitacoes|tomadores-emprestimo|simulador)(\/|$)/.test(path) || path === '/api/portal/diario-bordo') return 'agendamento'
  if (/^\/api\/portal\/(financeiro|balanco|abastecimentos|baixas|comprovantes)(\/|$)/.test(path)) return 'financeiro'
  if (/^\/api\/portal\/aeronave(\/|$)/.test(path)) return 'aeronave'
  if (/^\/api\/portal\/documentos(\/|$)/.test(path)) return 'aeronave'
  if (path === '/api/portal/manutencao') return 'manutencao'
  return null
}

async function portalUserColumns(db: D1Database): Promise<Set<string>> {
  const schema = await db.prepare('SELECT name FROM pragma_table_info(?1)').bind('user_cliente').all<{ name: string }>()
  return new Set((schema.results || []).map(column => String(column.name)))
}

async function portalUserForLogin(db: D1Database, login: string): Promise<(PortalUser & { senha: string }) | null> {
  const columns = await portalUserColumns(db)
  if (!columns.has('cotista_id')) throw new Error('user_cliente sem coluna cotista_id')
  const principalSelect = columns.has('principal_id') ? 'u.principal_id' : 'NULL AS principal_id'
  const permissionsSelect = columns.has('permissoes') ? 'u.permissoes' : 'NULL AS permissoes'
  const row = await db.prepare(`
    SELECT u.id, u.login, u.senha, u.nome_exibicao, u.url_avatar, ${principalSelect}, ${permissionsSelect},
      ca.cliente_id AS cliente_id, ca.socio_id AS socio_id
    FROM user_cliente u
    LEFT JOIN cotista_aeronave ca ON ca.id = u.cotista_id
    WHERE lower(u.login) = ?1
    LIMIT 1
  `).bind(login).first<Record<string, unknown>>()
  if (!row) return null
  return {
    id: String(row.id), login: String(row.login), senha: String(row.senha || ''),
    nome_exibicao: row.nome_exibicao == null ? null : String(row.nome_exibicao),
    url_avatar: row.url_avatar == null ? null : String(row.url_avatar),
    cliente_id: row.cliente_id == null ? null : String(row.cliente_id),
    socio_id: row.socio_id == null ? null : String(row.socio_id),
    principal_id: row.principal_id == null ? null : String(row.principal_id),
    permissoes: parsePortalPermissions(row.permissoes),
  }
}

type PortalCliente = {
  id: string
  razao_social: string | null
  cnpj: string | null
  inscricao_estadual: string | null
  proprietario: string | null
  endereco: string | null
  cidade: string | null
  uf: string | null
  contato_financeiro: string | null
  telefone_financeiro: string | null
  telefone_cliente: string | null
  telefone_outro: string | null
  email_principal: string | null
  emails: string
  url_logo: string | null
  status: string | null
  holding: number
  codigo_cliente: string | null
  observacoes: string | null
}

type PortalSocio = {
  id: string
  cliente_id: string
  nome: string
  cpf: string
  email_principal: string | null
  emails: string
  endereco: string | null
  cidade: string | null
  uf: string | null
  contato_financeiro: string | null
  telefone_financeiro: string | null
  telefone: string | null
  observacoes: string | null
}

type PortalParticipacao = {
  id: string
  cliente_id: string | null
  socio_id: string | null
  aeronave_id: string
  percentual_sociedade: number
  modelo_aeronave: string | null
  matricula_registro: string | null
  fabricante: string | null
  modelo: string | null
  numero_serie: string | null
  nome_proprietario: string | null
  status: string | null
  ano: string | null
  base: string | null
  preco_hora: string | null
  url_imagem: string | null
  velocidade_cruzeiro: string | null
  tipo_aeronave: string | null
}

type PortalSession = PortalUser & { exp: number }
const portalEncoder = new TextEncoder()
const portalDecoder = new TextDecoder()
const PORTAL_SESSION_TTL = 8 * 60 * 60
const MAX_RESERVATION_DAYS = 30
const MAX_RESERVATION_PASSENGERS = 20
// O workerd em produção limita PBKDF2 a 100.000 iterações.
const PORTAL_PBKDF2_ITERATIONS = 100_000

function portalValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function portalReservationEnd(start: string, days: number): string {
  return new Date(Date.parse(`${start}T00:00:00Z`) + (days - 1) * 86_400_000).toISOString().slice(0, 10)
}

function portalBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function portalFromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4)
  const binary = atob(normalized)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}

function portalArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer
}

async function portalHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', portalEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function portalHashPassword(password: string, salt: Uint8Array, iterations = PORTAL_PBKDF2_ITERATIONS): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', portalEncoder.encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: portalArrayBuffer(salt), iterations, hash: 'SHA-256' }, key, 256)
  return new Uint8Array(bits)
}

function portalEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let result = 0
  for (let index = 0; index < left.length; index += 1) result |= left[index] ^ right[index]
  return result === 0
}

async function portalVerifyPassword(password: string, stored: string): Promise<{ valid: boolean; legacy: boolean }> {
  const parts = stored.split('$')
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') {
    const valid = portalEqual(portalEncoder.encode(stored), portalEncoder.encode(password))
    return { valid, legacy: valid }
  }
  const iterations = Number(parts[1])
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 1_000_000) return { valid: false, legacy: false }
  try {
    const hash = await portalHashPassword(password, portalFromBase64Url(parts[2]), iterations)
    return { valid: portalEqual(hash, portalFromBase64Url(parts[3])), legacy: false }
  } catch {
    return { valid: false, legacy: false }
  }
}

export async function portalCreatePasswordHash(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  return `pbkdf2_sha256$${PORTAL_PBKDF2_ITERATIONS}$${portalBase64Url(salt)}$${portalBase64Url(await portalHashPassword(password, salt))}`
}

function portalSessionSecret(c: Context<{ Bindings: Bindings; Variables: Variables }>): string {
  const secret = c.env.CLIENT_SESSION_SECRET || c.env.INTERNAL_TOKEN
  if (!secret) throw new Error('Segredo de sessão não configurado')
  return secret
}

async function portalTokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', portalEncoder.encode(token))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function portalCreateSession(user: PortalUser, c: Context<{ Bindings: Bindings; Variables: Variables }>): Promise<{ token: string; expires_at: string }> {
  const exp = Math.floor(Date.now() / 1000) + Number(c.env.CLIENT_SESSION_TTL_SECONDS || PORTAL_SESSION_TTL)
  const encoded = portalBase64Url(portalEncoder.encode(JSON.stringify({ ...user, exp })))
  const signature = portalBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', await portalHmacKey(portalSessionSecret(c)), portalEncoder.encode(encoded))))
  return { token: `${encoded}.${signature}`, expires_at: new Date(exp * 1000).toISOString() }
}

export async function portalSession(c: Context<{ Bindings: Bindings; Variables: Variables }>): Promise<PortalUser | null> {
  const authorization = c.req.header('authorization')
  if (!authorization?.startsWith('Bearer ')) return null
  const [encoded, signature] = authorization.slice(7).trim().split('.')
  if (!encoded || !signature) return null
  try {
    const valid = await crypto.subtle.verify('HMAC', await portalHmacKey(portalSessionSecret(c)), portalArrayBuffer(portalFromBase64Url(signature)), portalEncoder.encode(encoded))
    const session = JSON.parse(portalDecoder.decode(portalFromBase64Url(encoded))) as PortalSession
    if (!valid || !session.id || !session.login || session.exp <= Math.floor(Date.now() / 1000)) return null
    const revoked = await c.env.SHARE_DB.prepare('SELECT token_hash FROM portal_sessoes_revogadas WHERE token_hash = ?1 AND expires_at > ?2 LIMIT 1')
      .bind(await portalTokenHash(authorization.slice(7).trim()), Math.floor(Date.now() / 1000)).first()
    if (revoked) return null
    const columns = await portalUserColumns(c.env.SHARE_DB)
    const principalSelect = columns.has('principal_id') ? 'u.principal_id' : 'NULL AS principal_id'
    const permissionsSelect = columns.has('permissoes') ? 'u.permissoes' : 'NULL AS permissoes'
    const current = await c.env.SHARE_DB.prepare(`
      SELECT u.id, u.login, u.nome_exibicao, u.url_avatar, ${principalSelect}, ${permissionsSelect},
             ca.cliente_id, ca.socio_id
        FROM user_cliente u
        LEFT JOIN cotista_aeronave ca ON ca.id = u.cotista_id
       WHERE u.id = ?1 LIMIT 1
    `).bind(session.id).first<Record<string, unknown>>()
    if (!current || !current.cliente_id && !current.socio_id) return null
    return {
      id: String(current.id), login: String(current.login),
      nome_exibicao: current.nome_exibicao == null ? null : String(current.nome_exibicao),
      url_avatar: current.url_avatar == null ? null : String(current.url_avatar),
      cliente_id: current.cliente_id == null ? null : String(current.cliente_id),
      socio_id: current.socio_id == null ? null : String(current.socio_id),
      principal_id: current.principal_id == null ? null : String(current.principal_id),
      permissoes: parsePortalPermissions(current.permissoes),
    }
  } catch {
    return null
  }
}

async function portalClientId(c: Context<{ Bindings: Bindings; Variables: Variables }>, user: PortalUser): Promise<string |null> {
  if (user.cliente_id) return user.cliente_id
  return null
}

async function portalContext(c: Context<{ Bindings: Bindings; Variables: Variables }>, user: PortalUser) {
  const db = c.env.SHARE_DB
  const clienteId = await portalClientId(c, user)
  const [cliente, socio, participacoes] = await Promise.all([
    clienteId
      ? db.prepare('SELECT id, razao_social, cnpj, inscricao_estadual, proprietario, endereco, cidade, uf, contato_financeiro, telefone_financeiro, telefone_cliente, telefone_outro, email_principal, emails, url_logo, status, holding, codigo_cliente, observacoes FROM cliente WHERE id = ?1').bind(clienteId).first<PortalCliente>()
      : Promise.resolve(null),
    user.socio_id
      ? db.prepare('SELECT id, cliente_id, nome, cpf, email_principal, emails, endereco, cidade, uf, contato_financeiro, telefone_financeiro, telefone, observacoes FROM hold_socios WHERE id = ?1').bind(user.socio_id).first<PortalSocio>()
      : Promise.resolve(null),
    db.prepare('SELECT ca.id, ca.cliente_id, ca.socio_id, ca.aeronave_id, ca.percentual_sociedade, ca.modelo_aeronave, a.matricula_registro, a.fabricante, a.modelo, a.numero_serie, a.nome_proprietario, a.status, a.ano, a.base, a.preco_hora, a.url_imagem, a.velocidade_cruzeiro, a.tipo_aeronave FROM cotista_aeronave ca LEFT JOIN aeronave a ON a.id = ca.aeronave_id WHERE ca.cliente_id = ?1 OR ca.socio_id = ?2 ORDER BY ca.criado_em DESC').bind(user.cliente_id, user.socio_id).all<PortalParticipacao>(),
  ])

  return { user, cliente: cliente ?? null, socio: socio ?? null, participacoes: participacoes.results }
}

export async function portalTelegram(c: Context<{ Bindings: Bindings; Variables: Variables }>, message: string): Promise<void> {
  if (!c.env.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN não configurado')
  const company = await c.env.SHARE_DB.prepare('SELECT telegram_chat_id FROM empresa ORDER BY criado_em LIMIT 1').first<{ telegram_chat_id: string | null }>()
  const chatId = company?.telegram_chat_id?.trim()
  if (!chatId) throw new Error('telegram_chat_id não configurado')
  const response = await fetch(`https://api.telegram.org/bot${encodeURIComponent(c.env.TELEGRAM_BOT_TOKEN)}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text: message, parse_mode: 'HTML' }),
  })
  const result = await response.json().catch(() => ({})) as { ok?: boolean; error_code?: number; description?: string }
  if (!response.ok || !result.ok) {
    const detail = [result.error_code, result.description].filter(Boolean).join(' - ') || 'resposta inválida'
    throw new Error(`Telegram HTTP ${response.status}: ${detail}`)
  }
}

function portalTelegramText(row: Record<string, unknown>, fallbackName: string): string {
  const value = (key: string, fallback = '—') => String(row[key] ?? fallback).replace(/[&<>\"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;' }[char] || char))
  const aircraft = [row.matricula_registro, row.fabricante, row.modelo].filter(Boolean).join(' · ') || '—'
  return `<b>Nova solicitação de reserva de voo</b>\nCliente: <b>${value('cliente_razao_social', fallbackName)}</b>\nAeronave: ${value('aeronave_label', aircraft)}\nOrigem → destino: ${value('origem')} → ${value('destino')}\nData: ${value('data_agendada')} · Horário: ${value('horario_previsto_agendamento')}\nDuração: ${value('dias_duracao')} dia(s) · Passageiros: ${value('numero_passageiros')}\nVoo de empréstimo: ${value('voo_emprestado')}\nObservações: ${value('observacoes')}\nID: <code>${value('id')}</code>\nAcesse o Sistema Interno Share Brasil para aprovar ou reprovar.`
}

function portalConfirmationMessage(row: Record<string, unknown>): string | null {
  if (String(row.status || '').toLowerCase() !== 'aprovada' || !row.numero_voo) return null
  const nome = String(row.cotista_nome || 'cotista').trim()
  const data = String(row.data_agendada || '').slice(0, 10)
  const dataFormatada = data ? new Date(`${data}T00:00:00Z`).toLocaleDateString('pt-BR', { timeZone: 'UTC' }) : data
  const tripulante = String(row.piloto_nome || 'tripulante não informado').trim()
  return `Olá ${nome}, seu voo ${row.numero_voo} foi confirmado para o dia ${dataFormatada} com o tripulante ${tripulante}.`
}

portalRoutes.post('/api/portal/login', async c => {
  try {
    if (!(await checkRateLimit(c, `portal-login:${clientIp(c)}`, 12))) return c.json({ error: 'muitas_tentativas' }, 429)
    const body = await c.req.json<{ login?: string; senha?: string }>().catch(() => null)
    if (typeof body?.login !== 'string' || typeof body.senha !== 'string') {
      return c.json({ error: 'login_e_senha_obrigatorios' }, 400)
    }
    const login = body.login.trim().toLowerCase()
    const senha = body.senha
    if (!login || !senha) return c.json({ error: 'login_e_senha_obrigatorios' }, 400)
    if (login.length > 80 || senha.length > 128) return c.json({ error: 'credenciais_invalidas' }, 401)

    const row = await portalUserForLogin(c.env.SHARE_DB, login)
    const verification = row ? await portalVerifyPassword(senha, row.senha) : null
    if (!row || !verification?.valid) return c.json({ error: 'credenciais_invalidas' }, 401)
    if (Boolean(row.cliente_id) === Boolean(row.socio_id)) return c.json({ error: 'vinculo_usuario_invalido' }, 409)
    if (verification.legacy) await c.env.SHARE_DB.prepare('UPDATE user_cliente SET senha = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?').bind(await portalCreatePasswordHash(senha), row.id).run()

    const user: PortalUser = {
      id: row.id, login: row.login, nome_exibicao: row.nome_exibicao, url_avatar: row.url_avatar,
      cliente_id: row.cliente_id, socio_id: row.socio_id, principal_id: row.principal_id, permissoes: row.permissoes,
    }
    return c.json({ user, ...(await portalCreateSession(user, c)) })
  } catch (error: any) {
    log.error('[portal/login]', error?.message ?? error)
    return c.json({ error: 'portal_login_indisponivel' }, 500)
  }
})

portalRoutes.use('/api/portal/*', async (c, next) => {
  if (c.req.path === '/api/portal/login') return next()
  const user = await portalSession(c)
  if (!user) return c.json({ error: 'client_auth_required' }, 401)
  const feature = portalFeatureForPath(c.req.path)
  if (feature && !portalHasFeature(user, feature)) return c.json({ error: 'portal_feature_forbidden' }, 403)
  return next()
})

portalRoutes.post('/api/portal/logout', async c => {
  const token = c.req.header('authorization')?.slice(7).trim()
  if (!token) return c.json({ error: 'client_auth_required' }, 401)
  const encoded = token.split('.')[0]
  if (!encoded) return c.json({ error: 'client_auth_required' }, 401)
  const session = JSON.parse(portalDecoder.decode(portalFromBase64Url(encoded))) as PortalSession
  await c.env.SHARE_DB.prepare('INSERT INTO portal_sessoes_revogadas (token_hash, expires_at) VALUES (?1, ?2) ON CONFLICT(token_hash) DO UPDATE SET expires_at = excluded.expires_at')
    .bind(await portalTokenHash(token), session.exp).run()
  try {
    await c.env.SHARE_DB.prepare('DELETE FROM portal_sessoes_revogadas WHERE expires_at <= ?1')
      .bind(Math.floor(Date.now() / 1000)).run()
  } catch {
    // A revogação já foi persistida; a limpeza de registros expirados é acessória.
  }
  return c.body(null, 204)
})

portalRoutes.get('/api/portal/me', async c => c.json({ user: await portalSession(c) }))

portalRoutes.get('/api/portal/contexto', async c => {
  const user = await portalSession(c)
  if (!user) return c.json({ error: 'client_auth_required' }, 401)
  const contexto = await portalContext(c, user)
  if (!portalHasFeature(user, 'aeronave')) contexto.participacoes = []
  if (user.principal_id) {
    if (contexto.cliente) contexto.cliente = {
      ...contexto.cliente, cnpj: null, inscricao_estadual: null, proprietario: null,
      endereco: null, cidade: null, uf: null, contato_financeiro: null,
      telefone_financeiro: null, telefone_cliente: null, telefone_outro: null,
      email_principal: null, emails: '[]', url_logo: null, codigo_cliente: null, observacoes: null,
    }
    if (contexto.socio) contexto.socio = {
      ...contexto.socio, cpf: '', email_principal: null, emails: '[]', endereco: null,
      cidade: null, uf: null, contato_financeiro: null, telefone_financeiro: null,
      telefone: null, observacoes: null,
    }
  }
  return c.json(contexto)
})

async function despesasFinanceirasPortal(db: D1Database, user: PortalUser) {
  const participantId = user.cliente_id || user.socio_id
  const ownedAircraftFilter = user.cliente_id ? 'ca.cliente_id = ?1' : 'r.socio_id = ?1'
  const pagoEfetivo = `CASE WHEN pagamentos.rateio_id IS NOT NULL THEN pagamentos.valor_pago_centavos
    WHEN COALESCE(r.valor_pago_real_centavos, 0) > 0 THEN r.valor_pago_real_centavos
    WHEN UPPER(TRIM(COALESCE(r.status, ''))) IN ('PAGO', 'REEMBOLSADO', 'PAGO_DIRETAMENTE')
      THEN r.valor_rateado_centavos
    ELSE 0 END`
  const valorPago = `MIN(MAX(COALESCE(${pagoEfetivo}, 0), 0), MAX(COALESCE(r.valor_rateado_centavos, 0), 0))`
  const statusPagamento = `CASE WHEN ${valorPago} >= COALESCE(r.valor_rateado_centavos, 0) THEN 'PAGO'
                          WHEN ${valorPago} > 0 THEN 'PAGO_PARCIAL' ELSE 'EM_ABERTO' END`
  const paymentTable = parcelasDoRateio(user.cliente_id ? 'rateio_despesas' : 'rateio_hold')
  const paymentTotals = `LEFT JOIN (
    SELECT rateio_id,
           SUM(CASE WHEN UPPER(COALESCE(status, '')) = 'CONFIRMADO' THEN valor_centavos ELSE 0 END) AS valor_pago_centavos
      FROM ${paymentTable}
     GROUP BY rateio_id
  ) pagamentos ON pagamentos.rateio_id = r.id`
  // Anexo(s) só com as colunas de URL que existem na tabela do ambiente.
  const tabelaRateio = user.cliente_id ? 'rateio_despesas' : 'rateio_hold'
  const esquemaRateio = await db.prepare('SELECT name FROM pragma_table_info(?1)').bind(tabelaRateio)
    .all<{ name: string }>().catch(() => ({ results: [] as { name: string }[] }))
  const colunasRateio = new Set((esquemaRateio.results || []).map(col => String(col.name)))
  const candidatasAnexo = ['url_recibo', 'url_nf', 'url_boleto', 'url_doc', 'documento_url', 'url_demonstrativo', 'comprovante_url']
    .filter(col => colunasRateio.has(col))
  const colunasDocumento = ['url_nf', 'numero_nf', 'url_recibo', 'numero_recibo', 'url_boleto', 'numero_boleto', 'url_demonstrativo', 'numero_demonstrativo', 'url_doc', 'numero_doc', 'documento_url', 'documento_numero', 'comprovante_url', 'anexos_json']
    .filter(col => colunasRateio.has(col))
  const camposDocumento = colunasDocumento.map(col => `r.${col} AS ${col}`).join(', ')
  const selectDocumentos = camposDocumento ? `, ${camposDocumento}` : ''
  const anexoExpr = candidatasAnexo.length
    ? `COALESCE(${candidatasAnexo.map(col => `NULLIF(TRIM(r.${col}), '')`).join(', ')})`
    : 'NULL'
  const query = user.cliente_id
    ? `SELECT r.id, r.aeronave_id, r.data_emissao, r.data_vencimento, r.data_pagamento,
          r.descricao_despesa, r.categoria_nome, r.periodicidade, r.valor_rateado_centavos,
          ${valorPago} AS valor_pago_real_centavos,
          ${statusPagamento} AS status,
          ${anexoExpr} AS anexo_url,
          ${anexoExpr} AS url_recibo,
          'CLIENTE' AS tipo, a.matricula_registro${selectDocumentos}
       FROM rateio_despesas r
       INNER JOIN cotista_aeronave ca ON ca.id = r.cotista_id
       LEFT JOIN aeronave a ON a.id = r.aeronave_id
       ${paymentTotals}
      WHERE ${ownedAircraftFilter} AND UPPER(TRIM(COALESCE(r.status, ''))) NOT IN ('CANCELADO', 'CANCELADA', 'ESTORNO', 'ESTORNADO')
      ORDER BY date(r.data_emissao) DESC, r.id DESC`
    : `SELECT r.id, r.aeronave_id, r.data_emissao, r.data_vencimento, r.data_pagamento,
          r.descricao_despesa, r.categoria_nome, r.periodicidade, r.valor_rateado_centavos,
          ${valorPago} AS valor_pago_real_centavos,
          ${statusPagamento} AS status,
          ${anexoExpr} AS anexo_url,
          ${anexoExpr} AS url_recibo,
          'HOLDING' AS tipo, a.matricula_registro${selectDocumentos}
       FROM rateio_hold r
       INNER JOIN hold_socios hs ON hs.id = r.socio_id
       LEFT JOIN aeronave a ON a.id = r.aeronave_id
       ${paymentTotals}
      WHERE ${ownedAircraftFilter}
        AND EXISTS (SELECT 1 FROM cotista_aeronave ca WHERE ca.socio_id = hs.id AND ca.aeronave_id = r.aeronave_id)
        AND UPPER(TRIM(COALESCE(r.status, ''))) NOT IN ('CANCELADO', 'CANCELADA', 'ESTORNO', 'ESTORNADO')
      ORDER BY date(r.data_emissao) DESC, r.id DESC`
  const result = await db.prepare(query).bind(participantId).all<Record<string, unknown>>()
  return (result.results || []).map(row => {
    const documentos: Array<{ tipo: string; numero: string | null; url: string }> = []
    const adicionar = (tipo: string, url: unknown, numero: unknown) => {
      const valorUrl = String(url || '').trim()
      if (valorUrl && !documentos.some(doc => doc.url === valorUrl)) documentos.push({ tipo, numero: String(numero || '').trim() || null, url: valorUrl })
    }
    adicionar('Nota fiscal', row.url_nf, row.numero_nf)
    adicionar('Recibo', row.url_recibo, row.numero_recibo)
    adicionar('Boleto', row.url_boleto, row.numero_boleto)
    adicionar('Demonstrativo', row.url_demonstrativo, row.numero_demonstrativo)
    adicionar('Documento', row.url_doc || row.documento_url, row.numero_doc || row.documento_numero)
    adicionar('Comprovante', row.comprovante_url, null)
    try {
      const extras = JSON.parse(String(row.anexos_json || '[]'))
      if (Array.isArray(extras)) extras.forEach((doc: Record<string, unknown>) => adicionar(String(doc.nome || doc.tipo || 'Documento'), doc.url || doc.arquivo_url, doc.numero))
    } catch { /* ignore malformed legacy metadata */ }
    if (!documentos.length && row.anexo_url) adicionar('Anexo', row.anexo_url, null)
    return { ...row, documentos, quantidade_documentos: documentos.length }
  })
}

function resumirDespesasPortal(despesas: Record<string, unknown>[], mes?: string) {
  const inicial = { totalCentavos: 0, pagoCentavos: 0, abertas: 0, pagas: 0, mesCentavos: 0 }
  const resumo = despesas.reduce<typeof inicial>((acc, row) => {
    const esperado = Number(row.valor_rateado_centavos || 0)
    acc.totalCentavos += esperado
    acc.pagoCentavos += Number(row.valor_pago_real_centavos || 0)
    if (row.status === 'PAGO') acc.pagas++
    else acc.abertas++
    if (mes && String(row.data_emissao || '').slice(0, 7) === mes) acc.mesCentavos += esperado
    return acc
  }, inicial)
  return { ...resumo, abertoCentavos: resumo.totalCentavos - resumo.pagoCentavos }
}

portalRoutes.get('/api/portal/financeiro', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  const despesas = await despesasFinanceirasPortal(c.env.SHARE_DB, user)
  const { mesCentavos: _mesCentavos, ...resumo } = resumirDespesasPortal(despesas)
  return c.json({ tipo: user.cliente_id ? 'CLIENTE' : 'HOLDING', despesas, resumo })
})

// Leituras do Portal limitadas à aeronave e ao vínculo da sessão autenticada.
portalRoutes.get('/api/portal/documentos', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  if (!portalHasFeature(user, 'aeronave')) return c.json({ error: 'portal_feature_forbidden' }, 403)
  const aeronaveId = String(c.req.query('aeronave_id') || '')
  const db = c.env.SHARE_DB
  const vinculo = await db.prepare('SELECT id FROM cotista_aeronave WHERE aeronave_id = ?1 AND (cliente_id = ?2 OR socio_id = ?3) LIMIT 1').bind(aeronaveId, user.cliente_id, user.socio_id).first()
  if (!vinculo) return c.json({ error: 'aeronave_nao_vinculada' }, 404)
  const rows = await db.prepare(`SELECT d.id, d.nome, d.descricao, d.tipo_arquivo, d.tamanho_arquivo, d.tipo_documento, d.data_validade, d.criado_em, d.atualizado_em, d.aeronave_id
    FROM documentos_aeronave d WHERE d.aeronave_id = ?1
      AND NOT EXISTS (SELECT 1 FROM ctm_historico h WHERE h.modulo='documentos' AND h.registro_id=d.id AND h.acao='ARQUIVAR')
    ORDER BY CASE WHEN d.data_validade IS NULL OR trim(d.data_validade)='' THEN 1 ELSE 0 END, date(d.data_validade), lower(d.nome)`).bind(aeronaveId).all<Record<string, unknown>>()
  c.header('Cache-Control', 'private, no-store')
  return c.json({ documentos: (rows.results || []).map(row => ({ ...row, arquivo_url: `/api/portal/documentos/${encodeURIComponent(String(row.id))}/arquivo?aeronave_id=${encodeURIComponent(aeronaveId)}` })) })
})

portalRoutes.get('/api/portal/documentos/:id/arquivo', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  if (!portalHasFeature(user, 'aeronave')) return c.json({ error: 'portal_feature_forbidden' }, 403)
  const aeronaveId = String(c.req.query('aeronave_id') || '')
  const doc = await c.env.SHARE_DB.prepare(`SELECT d.caminho_arquivo, d.nome, d.tipo_arquivo FROM documentos_aeronave d
    JOIN cotista_aeronave ca ON ca.aeronave_id=d.aeronave_id AND (ca.cliente_id=?3 OR ca.socio_id=?4)
    WHERE d.id=?1 AND d.aeronave_id=?2 AND NOT EXISTS (SELECT 1 FROM ctm_historico h WHERE h.modulo='documentos' AND h.registro_id=d.id AND h.acao='ARQUIVAR') LIMIT 1`)
    .bind(c.req.param('id'), aeronaveId, user.cliente_id, user.socio_id).first<{ caminho_arquivo: string; nome: string; tipo_arquivo: string }>()
  if (!doc) return c.notFound()
  const object = await getShareBrasilObject(shareBrasilBucket(c), doc.caminho_arquivo)
  if (!object) return c.notFound()
  return new Response(object.body, { headers: { 'Content-Type': doc.tipo_arquivo || 'application/octet-stream', 'Content-Disposition': `inline; filename="${String(doc.nome || 'documento').replace(/["\\\r\n]/g, '_')}"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } })
})

portalRoutes.get('/api/portal/financeiro/relatorios-viagem', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  if (!portalHasFeature(user, 'financeiro')) return c.json({ error: 'portal_feature_forbidden' }, 403)
  const aeronaveId = String(c.req.query('aeronave_id') || '')
  const db = c.env.SHARE_DB
  const vinculo = await db.prepare('SELECT id FROM cotista_aeronave WHERE aeronave_id=?1 AND (cliente_id=?2 OR socio_id=?3) LIMIT 1').bind(aeronaveId, user.cliente_id, user.socio_id).first()
  if (!vinculo) return c.json({ error: 'aeronave_nao_vinculada' }, 404)
  const rows = await db.prepare(`SELECT r.id, r.numero_relatorio, r.numero_voo, r.data_inicio, r.data_fim, r.rota, r.total_valor, r.despesas, r.status, r.pdf_path, r.pdf_url
    FROM relatorio_despesa_viagem r WHERE r.aeronave_id=?1 AND ((?2 IS NOT NULL AND r.cliente_id=?2) OR (?3 IS NOT NULL AND r.socio_id=?3))
    ORDER BY date(r.data_inicio) DESC, r.criado_em DESC LIMIT 500`).bind(aeronaveId, user.cliente_id, user.socio_id).all<Record<string, unknown>>()
  c.header('Cache-Control', 'private, no-store')
  const relatorios = (rows.results || []).map(row => {
    let despesas: unknown[] = []
    try { const parsed = typeof row.despesas === 'string' ? JSON.parse(row.despesas) : row.despesas; if (Array.isArray(parsed)) despesas = parsed } catch { /* dados legados inválidos */ }
    return { ...row, despesas, pdf_url: row.pdf_path || row.pdf_url ? `/api/portal/financeiro/relatorios-viagem/${encodeURIComponent(String(row.id))}/pdf?aeronave_id=${encodeURIComponent(aeronaveId)}` : null }
  })
  return c.json({ relatorios })
})

portalRoutes.get('/api/portal/financeiro/relatorios-viagem/:id/pdf', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  if (!portalHasFeature(user, 'financeiro')) return c.json({ error: 'portal_feature_forbidden' }, 403)
  const aeronaveId = String(c.req.query('aeronave_id') || '')
  const row = await c.env.SHARE_DB.prepare(`SELECT r.pdf_path FROM relatorio_despesa_viagem r JOIN cotista_aeronave ca ON ca.aeronave_id=r.aeronave_id AND (ca.cliente_id=?3 OR ca.socio_id=?4)
    WHERE r.id=?1 AND r.aeronave_id=?2 AND ((?3 IS NOT NULL AND r.cliente_id=?3) OR (?4 IS NOT NULL AND r.socio_id=?4)) LIMIT 1`)
    .bind(c.req.param('id'), aeronaveId, user.cliente_id, user.socio_id).first<{ pdf_path: string | null }>()
  if (!row?.pdf_path) return c.notFound()
  const object = await getShareBrasilObject(shareBrasilBucket(c), row.pdf_path)
  if (!object) return c.notFound()
  return new Response(object.body, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } })
})

// Indicadores financeiros consolidados: somente para a aeronave do vínculo autenticado.
portalRoutes.get('/api/portal/financeiro/custos', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  const aeronaveId = String(c.req.query('aeronave_id') || '')
  const meses = [...new Set(String(c.req.query('meses') || new Date().toISOString().slice(0, 7)).split(','))].sort()
  if (!/^[0-9a-f-]{8,}$/i.test(aeronaveId) || !meses.length || meses.length > 36 || meses.some(m => !/^(20\d{2})-(0[1-9]|1[0-2])$/.test(m))) return c.json({ error: 'parametros_invalidos' }, 400)
  const vinculo = await c.env.SHARE_DB.prepare(`SELECT ca.id AS cotista_id, ca.percentual_sociedade, a.matricula_registro,
      (SELECT COUNT(*) FROM cotista_aeronave outras WHERE outras.aeronave_id = a.id AND LOWER(TRIM(COALESCE(outras.status, 'ativo'))) IN ('ativo', 'ativa')) AS quantidade_cotas
    FROM aeronave a JOIN cotista_aeronave ca ON ca.aeronave_id = a.id
    WHERE a.id = ?1 AND (ca.cliente_id = ?2 OR ca.socio_id = ?3)
    LIMIT 1`)
    .bind(aeronaveId, user.cliente_id, user.socio_id).first<{ cotista_id: string; percentual_sociedade: number; matricula_registro: string; quantidade_cotas: number }>()
  if (!vinculo) return c.json({ error: 'aeronave_nao_vinculada' }, 404)
  c.header('Cache-Control', 'private, no-store')
  const dados = await carregarCustosPortal(c.env.SHARE_DB, aeronaveId, vinculo.cotista_id, user.cliente_id, user.socio_id, meses)
  return c.json({ ...dados.resposta, vinculo, premissas: premissasHistoricasPortal(dados.rateios, dados.voos) })
})

/** Relatório geral da Análise de custos, com a linha consolidada e a tabela por cotista. */
portalRoutes.get('/api/portal/financeiro/relatorio-geral', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  if (!portalHasFeature(user, 'financeiro')) return c.json({ error: 'portal_feature_forbidden' }, 403)
  const aeronaveId = String(c.req.query('aeronave_id') || '')
  const anoTexto = String(c.req.query('ano') || new Date().getFullYear())
  const ano = Number(anoTexto)
  if (!/^[0-9a-f-]{8,}$/i.test(aeronaveId) || !/^20\d{2}$/.test(anoTexto) || !Number.isInteger(ano)) return c.json({ error: 'parametros_invalidos' }, 400)
  const db = c.env.SHARE_DB
  const vinculo = await db.prepare('SELECT ca.id FROM cotista_aeronave ca WHERE ca.aeronave_id=?1 AND (ca.cliente_id=?2 OR ca.socio_id=?3) LIMIT 1')
    .bind(aeronaveId, user.cliente_id, user.socio_id).first<{ id: string }>()
  if (!vinculo) return c.json({ error: 'aeronave_nao_vinculada' }, 404)

  const url = new URL(c.req.url)
  url.pathname = '/cotista/relatorio-geral'
  url.search = `?aeronave_id=${encodeURIComponent(aeronaveId)}&ano=${encodeURIComponent(anoTexto)}`
  const response = await dashboardCotistaRoutes.fetch(new Request(url, c.req.raw), c.env, c.executionCtx)
  if (!response.ok) return response
  const report = await response.json() as Record<string, any>
  const inicio = `${ano}-01-01`, fim = `${ano}-12-31`
  const cotistas = await db.prepare(`
    SELECT ca.id, ca.percentual_sociedade,
      COALESCE(NULLIF(TRIM(cl.razao_social), ''), NULLIF(TRIM(hs.nome), ''), NULLIF(TRIM(ca.codigo_cliente), ''), ca.id) AS nome,
      COALESCE((SELECT SUM(r.valor_rateado_centavos) FROM rateio_despesas r WHERE r.aeronave_id=ca.aeronave_id AND r.cotista_id=ca.id AND date(r.data_emissao) BETWEEN date(?2) AND date(?3) AND UPPER(COALESCE(r.status,'')) NOT IN ('CANCELADO','CANCELADA','ESTORNO','ESTORNADO')), 0) +
      COALESCE((SELECT SUM(rh.valor_rateado_centavos) FROM rateio_hold rh WHERE rh.aeronave_id=ca.aeronave_id AND rh.socio_id=ca.socio_id AND ca.socio_id IS NOT NULL AND date(rh.data_emissao) BETWEEN date(?2) AND date(?3) AND UPPER(COALESCE(rh.status,'')) NOT IN ('CANCELADO','CANCELADA','ESTORNO','ESTORNADO')), 0) AS total_centavos
    FROM cotista_aeronave ca LEFT JOIN cliente cl ON cl.id=ca.cliente_id LEFT JOIN hold_socios hs ON hs.id=ca.socio_id
    WHERE ca.aeronave_id=?1 ORDER BY nome
  `).bind(aeronaveId, inicio, fim).all<Record<string, unknown>>()
  const total = Number(report.total?.total || 0)
  return c.json({ ...report, divisor_media_mensal: 'meses_ativos', cotistas: (cotistas.results || []).map(row => ({
    id: row.id, nome: row.nome, percentual_sociedade: Number(row.percentual_sociedade || 0),
    total_centavos: Number(row.total_centavos || 0), percentual_total: total > 0 ? Number((Number(row.total_centavos || 0) / total * 100).toFixed(2)) : 0,
  })) })
})

portalRoutes.get('/api/portal/financeiro/previsao', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  if (!portalHasFeature(user, 'financeiro')) return c.json({ error: 'portal_feature_forbidden' }, 403)
  const aeronaveId = String(c.req.query('aeronave_id') || '')
  const anoTexto = String(c.req.query('ano') || new Date().getFullYear())
  const ano = Number(anoTexto)
  if (!/^[0-9a-f-]{8,}$/i.test(aeronaveId) || !/^20\d{2}$/.test(anoTexto) || !Number.isInteger(ano) || ano < 2000 || ano > 2100) return c.json({ error: 'parametros_invalidos' }, 400)
  const vinculo = await c.env.SHARE_DB.prepare(`SELECT ca.id AS cotista_id FROM aeronave a JOIN cotista_aeronave ca ON ca.aeronave_id=a.id
    WHERE a.id=?1 AND (ca.cliente_id=?2 OR ca.socio_id=?3) LIMIT 1`).bind(aeronaveId,user.cliente_id,user.socio_id).first<{cotista_id:string}>()
  if (!vinculo) return c.json({ error: 'aeronave_nao_vinculada' }, 404)
  c.header('Cache-Control','private, no-store')
  const db=c.env.SHARE_DB, table=user.socio_id?'rateio_hold':'rateio_despesas'
  const schema=async(t:string)=>new Set((await db.prepare('SELECT name FROM pragma_table_info(?1)').bind(t).all<{name:string}>()).results?.map(x=>x.name)||[])
  const cols=await schema(table)
  const categoriaCols=await schema('categoria_movimentacao_cliente')
  const vencCols=await schema('aeronave_vencimentos')
  const rows:Record<string,unknown>[]=[]
  const ownerColumn=user.socio_id?'socio_id':'cotista_id'
  if(['id','aeronave_id','data_emissao','valor_rateado_centavos',ownerColumn].every(k=>cols.has(k))){
    const optional=['data_emissao','data_vencimento','categoria_id','categoria_nome','subcategoria_1','subcategoria_2','subcategoria_3','subcategoria_4','periodicidade','status','valor_total_centavos','valor_rateado_centavos','descricao_despesa','documento_url','url_recibo','url_nf','url_boleto','url_demonstrativo','url_doc','origem_id','movimento_id','lancamento_id']
    const select=['id',...optional].map(k=>`${cols.has(k)?`r.${k}`:'NULL'} AS ${k}`).join(',')
    const owner=`r.${ownerColumn}=?2`
    const ownerId=user.socio_id?user.socio_id:vinculo.cotista_id
    const catId=cols.has('categoria_id')?'r.categoria_id':"NULL"
    const catName=cols.has('categoria_nome')?'r.categoria_nome':'NULL'
    const idPreenchido=`NULLIF(TRIM(COALESCE(${catId},'')),'') IS NOT NULL`
    // ID presente resolve pelo cadastro; se o ID não apontar para categoria
    // conhecida, usa o nome avulso (categoria_nome) em vez de '' — assim a
    // despesa não perde a categoria por uma referência quebrada.
    const resolved=categoriaCols.has('id')&&categoriaCols.has('nome')
      ? `CASE WHEN ${idPreenchido} THEN COALESCE(NULLIF(TRIM((SELECT cm.nome FROM categoria_movimentacao_cliente cm WHERE cm.id=${catId} LIMIT 1)),''), COALESCE(${catName},'')) ELSE COALESCE(${catName},'') END`
      : `CASE WHEN ${idPreenchido} THEN '' ELSE COALESCE(${catName},'') END`
    // Janela rolante: últimos 12 meses completos anteriores ao mês atual.
    // O parâmetro `ano` é mantido por compatibilidade, mas não limita mais a
    // busca — na virada de ano (janeiro) os dados vêm dos 12 meses anteriores.
    const referenciaMes=new Date().toISOString().slice(0,7)
    const mesesJanela=mesesAte(referenciaMes,13).slice(0,12)
    const fimMes=mesesJanela[mesesJanela.length-1]
    // Grupos de renovação precisam de emissões anteriores à janela para
    // estimar o próximo vencimento; buscamos desde 24 meses completos atrás.
    const mesesBusca=mesesAte(referenciaMes,25).slice(0,24)
    const inicioBusca=mesesBusca[0]
    const result=await db.prepare(`SELECT ${select}, ${resolved} AS categoria_resolvida FROM ${table} r WHERE r.aeronave_id=?1 AND ${owner} AND TRIM(COALESCE(r.data_emissao,''))<>'' AND substr(r.data_emissao,1,7)>=?3 AND substr(r.data_emissao,1,7)<=?4 AND UPPER(TRIM(COALESCE(${cols.has('status')?'r.status':"''"},''))) NOT IN ('CANCELADO','CANCELADA','ESTORNO','ESTORNADO')`).bind(aeronaveId,ownerId,inicioBusca,fimMes).all<Record<string,unknown>>()
    rows.push(...(result.results||[]))
  }
  let vencimentos:Record<string,unknown>[]=[]
  if(vencCols.size && ['id','aeronave_id','categoria','descricao','data_vencimento'].every(k=>vencCols.has(k))){
    const vr=await db.prepare('SELECT id,categoria,descricao,data_vencimento FROM aeronave_vencimentos WHERE aeronave_id=?1').bind(aeronaveId).all<Record<string,unknown>>()
    vencimentos=vr.results||[]
  }
  // Totais da aeronave inteira no ano de referência, montados com as mesmas
  // fontes do "Resumo Geral" (dashboardCotistaRoutes /cotista/relatorio-geral):
  // rateios de todas as cotas agrupados sem duplicar, lançamentos sem rateio,
  // rateio holding e movimentos holding sem rateio. Só agregados saem daqui —
  // nenhuma linha ou valor individual de outro cotista é exposto.
  let resumoGeralAeronave:{ total_centavos:number|null; custo_hora_centavos:number|null; media_mensal_centavos:number|null; h_ttl:number|null }|null=null
  let horasAeronaveAno:number|null=null
  let referenciaPrevisao:{ ano:number; parcial:boolean; meses_fechados:number }|null=null
  try {
    const hojeIso=new Date().toISOString().slice(0,10)
    const schemas=await Promise.all(['rateio_despesas','rateio_hold','lancamentos','movimentos_holding','lancamentos_diario_bordo','abastecimentos'].map(t=>schema(t)))
    const [colsRateio,colsRateioHold,colsLanc,colsMovHold,colsDiario,colsAbast]=schemas
    const schemaMapa=new Map<string,Set<string>>([['lancamentos',colsLanc],['rateio_despesas',colsRateio]])
    const anosMovimento=new Set<number>()
    // Anos com movimento da aeronave inteira (só meses): decide o ano de
    // referência — último ano fechado; ano em andamento parcial quando já
    // houver meses fechados com movimento.
    const somarAno=(linhas:Record<string,unknown>[]|undefined)=>{
      for(const l of linhas||[]){ const m=String(l.mes??'').slice(0,7); const y=Number(m.slice(0,4)); if(/^\d{4}-\d{2}$/.test(m)&&Number.isInteger(y)) anosMovimento.add(y) }
    }
    const naoCanc=(temStatus:boolean,alias:string)=>temStatus?`UPPER(COALESCE(${alias}.status,''))<>'CANCELADO'`:'1=1'
    if(colsRateio.has('aeronave_id')&&colsRateio.has('data_emissao')&&colsRateio.has('valor_rateado_centavos')){
      somarAno((await db.prepare(`SELECT DISTINCT substr(data_emissao,1,7) AS mes FROM rateio_despesas WHERE aeronave_id=?1 AND ${naoCanc(colsRateio.has('status'),'rateio_despesas')}`).bind(aeronaveId).all<Record<string,unknown>>()).results)
    }
    if(colsRateioHold.has('aeronave_id')&&colsRateioHold.has('data_emissao')){
      somarAno((await db.prepare(`SELECT DISTINCT substr(data_emissao,1,7) AS mes FROM rateio_hold WHERE aeronave_id=?1 AND ${naoCanc(colsRateioHold.has('status'),'rateio_hold')}`).bind(aeronaveId).all<Record<string,unknown>>()).results)
    }
    if(colsDiario.has('aeronave_id')&&colsDiario.has('data_registro')&&colsDiario.has('tempo_total')){
      somarAno((await db.prepare(`SELECT DISTINCT substr(data_registro,1,7) AS mes FROM lancamentos_diario_bordo WHERE aeronave_id=?1`).bind(aeronaveId).all<Record<string,unknown>>()).results)
    }
    const referencia=anoReferenciaPrevisao(hojeIso,anosMovimento)
    referenciaPrevisao=referencia
    const inicioAno=`${referencia.ano}-01-01`, fimAno=`${referencia.ano}-12-31`
    const custos:CustoBruto[]=[]
    if(colsRateio.has('aeronave_id')&&colsRateio.has('data_emissao')&&colsRateio.has('valor_rateado_centavos')&&colsRateio.has('lancamento_id')){
      const sel=(col:string,alias:string)=>colsRateio.has(col)?`MIN(r.${col}) AS ${alias}`:`NULL AS ${alias}`
      const rr=await db.prepare(`SELECT MIN(r.data_emissao) AS data, ${sel('categoria_nome','categoria')}, ${sel('tipo_rateio','tipo_rateio')}, ${sel('periodicidade','periodicidade')}, ${sel('descricao_despesa','descricao')}, SUM(r.valor_rateado_centavos) AS rateado FROM rateio_despesas r WHERE r.aeronave_id=?1 AND ${naoCanc(colsRateio.has('status'),'r')} AND date(r.data_emissao)>=date(?2) AND date(r.data_emissao)<=date(?3) GROUP BY COALESCE(r.lancamento_id,r.id)`).bind(aeronaveId,inicioAno,fimAno).all<Record<string,unknown>>()
      for(const r of rr.results||[]) custos.push({data:String(r.data??''),categoria:r.categoria as string|null,tipo_rateio:r.tipo_rateio as string|null,periodicidade:r.periodicidade as string|null,descricao:r.descricao as string|null,valor_centavos:Number(r.rateado)||0})
    }
    if(colsLanc.has('aeronave_id')&&colsLanc.has('data_emissao')&&colsLanc.has('valor_centavos')&&colsLanc.has('fluxo')&&colsRateio.has('id')){
      const predicado=buildLancamentoSemRateioPredicate(schemaMapa)
      const excluiEmprestado=colsAbast.has('voo_emprestado')&&colsLanc.has('abastecimentos_id')?" AND NOT EXISTS (SELECT 1 FROM abastecimentos ab WHERE ab.id=l.abastecimentos_id AND ab.voo_emprestado=1)":''
      const ll=await db.prepare(`SELECT l.data_emissao AS data, ${colsLanc.has('categoria_nome')?'l.categoria_nome':'NULL'} AS categoria, ${colsLanc.has('grupo_categoria')?'l.grupo_categoria':'NULL'} AS grupo, ${colsLanc.has('periodicidade')?'l.periodicidade':'NULL'} AS periodicidade, ${colsLanc.has('descricao')?'l.descricao':'NULL'} AS descricao, l.valor_centavos FROM lancamentos l WHERE l.aeronave_id=?1 AND UPPER(COALESCE(l.fluxo,''))='SAIDA' AND ${naoCanc(colsLanc.has('status'),'l')} AND date(l.data_emissao)>=date(?2) AND date(l.data_emissao)<=date(?3) AND ${predicado}${excluiEmprestado}`).bind(aeronaveId,inicioAno,fimAno).all<Record<string,unknown>>()
      for(const r of ll.results||[]) custos.push({data:String(r.data??''),categoria:r.categoria as string|null,grupo:r.grupo as string|null,periodicidade:r.periodicidade as string|null,descricao:r.descricao as string|null,valor_centavos:Number(r.valor_centavos)||0})
    }
    const holdingColumn=colsRateioHold.has('movimento_id')?'movimento_id':'movimento_holding_id'
    if(colsRateioHold.has('aeronave_id')&&colsRateioHold.has('data_emissao')&&colsRateioHold.has('valor_rateado_centavos')&&colsRateioHold.has(holdingColumn)){
      const sel=(col:string,alias:string)=>colsRateioHold.has(col)?`MIN(r.${col}) AS ${alias}`:`NULL AS ${alias}`
      const rr=await db.prepare(`SELECT MIN(r.data_emissao) AS data, ${sel('categoria_nome','categoria')}, ${sel('tipo_rateio','tipo_rateio')}, ${sel('periodicidade','periodicidade')}, ${sel('descricao_despesa','descricao')}, SUM(r.valor_rateado_centavos) AS rateado FROM rateio_hold r WHERE r.aeronave_id=?1 AND ${naoCanc(colsRateioHold.has('status'),'r')} AND date(r.data_emissao)>=date(?2) AND date(r.data_emissao)<=date(?3) GROUP BY COALESCE(r.${holdingColumn},r.id)`).bind(aeronaveId,inicioAno,fimAno).all<Record<string,unknown>>()
      for(const r of rr.results||[]) custos.push({data:String(r.data??''),categoria:r.categoria as string|null,tipo_rateio:r.tipo_rateio as string|null,periodicidade:r.periodicidade as string|null,descricao:r.descricao as string|null,valor_centavos:Number(r.rateado)||0})
    }
    if(colsMovHold.has('aeronave_id')&&colsMovHold.has('data_emissao')&&colsMovHold.has('valor_centavos')&&colsRateioHold.has(holdingColumn)){
      const mm=await db.prepare(`SELECT mh.data_emissao AS data, ${colsMovHold.has('categoria_nome')?'mh.categoria_nome':'NULL'} AS categoria, ${colsMovHold.has('grupo_categoria')?'mh.grupo_categoria':'NULL'} AS grupo, ${colsMovHold.has('periodicidade')?'mh.periodicidade':'NULL'} AS periodicidade, ${colsMovHold.has('descricao')?'mh.descricao':'NULL'} AS descricao, mh.valor_centavos FROM movimentos_holding mh WHERE mh.aeronave_id=?1 AND ${colsMovHold.has('tipo_caixa')?"mh.tipo_caixa='HOLD' AND":""} UPPER(COALESCE(${colsMovHold.has('fluxo')?'mh.fluxo':"''"},''))='SAIDA' AND ${naoCanc(colsMovHold.has('status'),'mh')} AND date(mh.data_emissao)>=date(?2) AND date(mh.data_emissao)<=date(?3) AND NOT EXISTS (SELECT 1 FROM rateio_hold rh WHERE rh.${holdingColumn}=mh.id AND ${naoCanc(colsRateioHold.has('status'),'rh')})`).bind(aeronaveId,inicioAno,fimAno).all<Record<string,unknown>>()
      for(const r of mm.results||[]) custos.push({data:String(r.data??''),categoria:r.categoria as string|null,grupo:r.grupo as string|null,periodicidade:r.periodicidade as string|null,descricao:r.descricao as string|null,valor_centavos:Number(r.valor_centavos)||0})
    }
    let voos:VooMes[]=[]
    if(colsDiario.has('aeronave_id')&&colsDiario.has('data_registro')&&colsDiario.has('tempo_total')){
      const vv=await db.prepare(`SELECT substr(data_registro,1,7) AS mes, COALESCE(SUM(${colsDiario.has('tempo_voo')?'tempo_voo':'0'}),0) AS h_voo, COALESCE(SUM(tempo_total),0) AS h_ttl, COALESCE(SUM(${colsDiario.has('pousos_total')?'pousos_total':'0'}),0) AS pousos, COALESCE(SUM(${colsDiario.has('distancia_nm')?'distancia_nm':'0'}),0) AS distancia_nm, COALESCE(SUM(${colsDiario.has('litros_combustivel_abastecido')?'litros_combustivel_abastecido':'0'}),0) AS litros, COUNT(DISTINCT date(data_registro)) AS dias_voo FROM lancamentos_diario_bordo WHERE aeronave_id=?1 AND date(data_registro)>=date(?2) AND date(data_registro)<=date(?3) GROUP BY substr(data_registro,1,7)`).bind(aeronaveId,inicioAno,fimAno).all<Record<string,unknown>>()
      voos=(vv.results||[]).map(r=>({mes:String(r.mes??''),h_voo:Number(r.h_voo)||0,h_ttl:Number(r.h_ttl)||0,pousos:Number(r.pousos)||0,distancia_nm:Number(r.distancia_nm)||0,litros:Number(r.litros)||0,dias_voo:Number(r.dias_voo)||0}))
    }
    horasAeronaveAno=voos.reduce((s,v)=>s+(Number(v.h_ttl)||0),0)||null
    let nCotas=1
    try { const cc=await db.prepare('SELECT COUNT(*) AS n FROM cotista_aeronave WHERE aeronave_id=?1').bind(aeronaveId).first<{n:number}>(); nCotas=Math.max(1,Number(cc?.n||1)) } catch { nCotas=1 }
    const relatorio=montarRelatorioGeral(custos,voos,referencia.ano,nCotas)
    const totalAeronave=Number(relatorio.total.total)||0
    const hTtl=Number(relatorio.total.operacional.h_ttl)||0
    resumoGeralAeronave={
      total_centavos:custos.length||hTtl>0?totalAeronave:null,
      custo_hora_centavos:hTtl>0?Math.round(totalAeronave/hTtl):null,
      media_mensal_centavos:referencia.meses_fechados>0?Math.round(totalAeronave/referencia.meses_fechados):null,
      h_ttl:hTtl>0?hTtl:null,
    }
    if(horasAeronaveAno===null&&hTtl>0) horasAeronaveAno=hTtl
  } catch { resumoGeralAeronave=null; horasAeronaveAno=null }
  let horas:number|null=null
  try { const ref=new Date().toISOString().slice(0,7); const custo=await carregarCustosPortal(db,aeronaveId,vinculo.cotista_id,user.cliente_id,user.socio_id,mesesAte(ref,13).slice(0,12),12); const m=custo.resposta.resumo.cotista.minutos_operacionais; horas=m>0?m/60:null } catch { horas=null }
  const result=construirPrevisao({aeronaveId,ano,despesas:rows,vencimentos,horasCotista:horas,horasAeronaveAno,resumoGeralAeronave,referencia:referenciaPrevisao})
  return c.json(result)
})

portalRoutes.get('/api/portal/aeronave/:aeronaveId/dashboard', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  const aeronaveId = c.req.param('aeronaveId')
  const ano = Number(c.req.query('ano') || new Date().getFullYear())
  if (!/^[0-9a-f-]{8,}$/i.test(aeronaveId) || !Number.isInteger(ano) || ano < 2000 || ano > 2100) return c.json({ error: 'parametros_invalidos' }, 400)
  const inicio = `${ano}-01-01`
  const fim = `${ano}-12-31`
  const vinculo = await c.env.SHARE_DB.prepare(`SELECT ca.id AS cotista_id, ca.percentual_sociedade, a.id, a.matricula_registro, a.fabricante, a.modelo, a.tipo_aeronave, a.ano, a.base, a.status, a.url_imagem
    FROM aeronave a JOIN cotista_aeronave ca ON ca.aeronave_id = a.id
   WHERE a.id = ?1 AND (ca.cliente_id = ?2 OR ca.socio_id = ?3)
   LIMIT 1`).bind(aeronaveId, user.cliente_id, user.socio_id).first<Record<string, unknown>>()
  if (!vinculo) return c.json({ error: 'aeronave_nao_vinculada' }, 404)
  const rateioTable = user.cliente_id ? 'rateio_despesas' : 'rateio_hold'
  const rateioJoin = user.cliente_id ? 'JOIN cotista_aeronave ca ON ca.id = r.cotista_id' : ''
  const rateioOwner = user.cliente_id ? 'ca.id = ?2' : 'r.socio_id = ?2'
  const rateioOwnerId = user.cliente_id ? String(vinculo.cotista_id || '') : String(user.socio_id || '')
  // Curiosidades seguem os meses selecionados no portal (parâmetro `meses`);
  // sem ele, valem o ano inteiro consultado.
  const mesesParam = String(c.req.query('meses') || '').split(',').map(s => s.trim())
    .filter(s => /^\d{4}-\d{2}$/.test(s) && s.startsWith(`${ano}-`))
  const mesesSlots = mesesParam.map((_, i) => `?${4 + i}`).join(',')
  const filtroMeses = mesesParam.length ? ` AND substr(data_registro, 1, 7) IN (${mesesSlots})` : ''
  const filtroMesesL = mesesParam.length ? ` AND substr(l.data_registro, 1, 7) IN (${mesesSlots})` : ''
  const [voos, destinos, vooMaisLongo, categorias, usoCotista, curiosidadePeriodo, curiosidadeMensal, trechoMaisLongo] = await Promise.all([
    c.env.SHARE_DB.prepare(`SELECT COUNT(DISTINCT id) AS voos, COALESCE(SUM(COALESCE(tempo_total, tempo_voo, 0)), 0) AS horas,
        COALESCE(SUM(COALESCE(tempo_voo, 0)), 0) AS tempo_voo_horas, COALESCE(SUM(COALESCE(pousos_total, 0)), 0) AS pousos,
        COALESCE(SUM(COALESCE(distancia_nm, 0)), 0) AS distancia_nm, COALESCE(SUM(COALESCE(horas_noturnas, 0)), 0) AS horas_noturnas
      FROM lancamentos_diario_bordo WHERE aeronave_id = ?1 AND date(data_registro) BETWEEN date(?2) AND date(?3)`).bind(aeronaveId, inicio, fim).first<Record<string, unknown>>(),
    c.env.SHARE_DB.prepare(`SELECT COALESCE(NULLIF(TRIM(l.aerodromo_chegada), ''), NULLIF(TRIM(l.trecho), ''), 'Não informado') AS destino, COUNT(*) AS quantidade
      FROM lancamentos_diario_bordo l JOIN aeronave a ON a.id = l.aeronave_id
     WHERE l.aeronave_id = ?1 AND date(l.data_registro) BETWEEN date(?2) AND date(?3)
       ${filtroMesesL}
       AND TRIM(COALESCE(NULLIF(l.aerodromo_chegada, ''), NULLIF(l.trecho, ''), '')) <> ''
       AND (TRIM(COALESCE(a.base, '')) = '' OR UPPER(TRIM(COALESCE(NULLIF(l.aerodromo_chegada, ''), NULLIF(l.trecho, ''), ''))) <> UPPER(TRIM(a.base)))
     GROUP BY destino ORDER BY quantidade DESC, destino LIMIT 5`).bind(aeronaveId, inicio, fim, ...mesesParam).all<Record<string, unknown>>(),
    c.env.SHARE_DB.prepare(`SELECT data_registro, aerodromo_partida, aerodromo_chegada,
        COALESCE(NULLIF(tempo_voo, 0), tempo_total, 0) AS tempo_voo
      FROM lancamentos_diario_bordo WHERE aeronave_id = ?1 AND date(data_registro) BETWEEN date(?2) AND date(?3)
      ORDER BY COALESCE(NULLIF(tempo_voo, 0), tempo_total, 0) DESC, date(data_registro) DESC LIMIT 1`).bind(aeronaveId, inicio, fim).first<Record<string, unknown>>(),
    c.env.SHARE_DB.prepare(`SELECT COALESCE(NULLIF(TRIM(r.categoria_nome), ''), 'Sem categoria') AS categoria, COALESCE(SUM(r.valor_rateado_centavos), 0) AS valor_centavos
      FROM ${rateioTable} r ${rateioJoin}
     WHERE r.aeronave_id = ?1 AND ${rateioOwner} AND UPPER(COALESCE(r.status, '')) NOT IN ('CANCELADO', 'CANCELADA', 'ESTORNO', 'ESTORNADO')
       AND date(r.data_emissao) BETWEEN date(?3) AND date(?4) GROUP BY categoria ORDER BY valor_centavos DESC LIMIT 5`).bind(aeronaveId, rateioOwnerId, inicio, fim).all<Record<string, unknown>>(),
    c.env.SHARE_DB.prepare(`SELECT COUNT(DISTINCT l.id) AS etapas, COALESCE(SUM(COALESCE(l.tempo_total, l.tempo_voo, 0)), 0) AS horas,
        COALESCE(SUM(COALESCE(l.pousos_total, 0)), 0) AS pousos
      FROM lancamentos_diario_bordo l WHERE l.aeronave_id = ?1 AND date(l.data_registro) BETWEEN date(?2) AND date(?3)
        AND ((COALESCE(NULLIF(l.cliente_tomador_emprestimo_id, ''), l.cliente_id) = ?4 AND ?4 IS NOT NULL)
          OR (COALESCE(NULLIF(l.socio_tomador_emprestimo_id, ''), l.socio_id) = ?5 AND ?5 IS NOT NULL))`).bind(aeronaveId, inicio, fim, user.cliente_id, user.socio_id).first<Record<string, unknown>>()
    ,
    c.env.SHARE_DB.prepare(`SELECT COUNT(DISTINCT id) AS etapas,
        COALESCE(SUM(COALESCE(NULLIF(tempo_voo, 0), tempo_total, 0)), 0) AS tempo_voo_horas,
        COALESCE(SUM(COALESCE(tempo_total, tempo_voo, 0)), 0) AS tempo_total_horas,
        COALESCE(SUM(COALESCE(pousos_total, 0)), 0) AS pousos,
        COALESCE(SUM(COALESCE(distancia_nm, 0)), 0) AS distancia_nm,
        COALESCE(SUM(COALESCE(horas_noturnas, 0)), 0) AS horas_noturnas,
        COALESCE(SUM(COALESCE(horas_diurnas, 0)), 0) AS horas_diurnas
      FROM lancamentos_diario_bordo WHERE aeronave_id = ?1 AND date(data_registro) BETWEEN date(?2) AND date(?3)${filtroMeses}`).bind(aeronaveId, inicio, fim, ...mesesParam).first<Record<string, unknown>>(),
    c.env.SHARE_DB.prepare(`SELECT substr(data_registro, 1, 7) AS mes, COUNT(DISTINCT id) AS etapas,
        COALESCE(SUM(COALESCE(NULLIF(tempo_voo, 0), tempo_total, 0)), 0) AS tempo_voo_horas,
        COALESCE(SUM(COALESCE(pousos_total, 0)), 0) AS pousos,
        COALESCE(SUM(COALESCE(distancia_nm, 0)), 0) AS distancia_nm,
        COALESCE(SUM(COALESCE(horas_noturnas, 0)), 0) AS horas_noturnas
      FROM lancamentos_diario_bordo WHERE aeronave_id = ?1 AND date(data_registro) BETWEEN date(?2) AND date(?3)
      GROUP BY mes ORDER BY mes`).bind(aeronaveId, inicio, fim).all<Record<string, unknown>>(),
    c.env.SHARE_DB.prepare(`SELECT data_registro, aerodromo_partida, aerodromo_chegada, trecho,
        COALESCE(distancia_nm, 0) AS distancia_nm, COALESCE(NULLIF(tempo_voo, 0), tempo_total, 0) AS tempo_voo
      FROM lancamentos_diario_bordo WHERE aeronave_id = ?1 AND date(data_registro) BETWEEN date(?2) AND date(?3)${filtroMeses}
        AND COALESCE(distancia_nm, 0) > 0
      ORDER BY distancia_nm DESC, COALESCE(NULLIF(tempo_voo, 0), tempo_total, 0) DESC LIMIT 1`).bind(aeronaveId, inicio, fim, ...mesesParam).first<Record<string, unknown>>(),
  ])
  // As duas visões são apuradas pela mesma fonte do Balanço: rateio por
  // emissão e horas atribuídas pelo diário (AC–COR / DEP–POU / TR/VT).
  // O custo/hora exibido em "Minha aeronave" usa o MESMO período do
  // Financeiro (meses selecionados); o ano inteiro fica em `anoCompleto`.
  // Antes o dashboard apurava o ano todo e o Financeiro só os meses
  // selecionados — por isso os valores divergiam.
  const mesesCusto = mesesParam.length ? mesesParam : null
  const mesesAno = Array.from({ length: 12 }, (_, i) => `${ano}-${String(i + 1).padStart(2, '0')}`)
  const espelho = (await carregarCustosPortal(c.env.SHARE_DB, aeronaveId,
    String(vinculo.cotista_id), user.cliente_id, user.socio_id, mesesCusto || mesesAno, 12)).resposta
  const espelhoAno = mesesCusto ? (await carregarCustosPortal(c.env.SHARE_DB, aeronaveId,
    String(vinculo.cotista_id), user.cliente_id, user.socio_id, mesesAno, 12)).resposta : espelho
  const aeronaveResumo = espelho.resumo.aeronave
  const cotaResumo = espelho.resumo.cotista
  const horas = aeronaveResumo.minutos_operacionais / 60
  const custoCentavos = aeronaveResumo.total_centavos
  const horasUso = cotaResumo.minutos_operacionais / 60
  const percentualSociedade = Number(vinculo.percentual_sociedade || 0)
  const percentualUso = horas > 0 ? Number(((horasUso / horas) * 100).toFixed(1)) : 0
  const valoresCustosMes = new Map(espelhoAno.mensal.map(row => [row.mes, row.cotista.total_centavos]))
  const horasVoadaMes = new Map(espelhoAno.mensal.map(row => [row.mes, row.cotista.minutos_operacionais / 60]))
  // Etapas/pousos/distância por mês (diário): antes o `mensal` só trazia
  // horas e o front somava campos inexistentes, zerando duração média e etapas.
  const curiosidadeMes = new Map((curiosidadeMensal.results || []).map(row => [String(row.mes || ''), row]))
  const mensal = Array.from({ length: 12 }, (_, index) => {
    const mes = `${ano}-${String(index + 1).padStart(2, '0')}`
    const valorCentavos = valoresCustosMes.get(mes) || 0
    const horasMesAtual = horasVoadaMes.get(mes) || 0
    const resumoMes = espelhoAno.mensal.find(item => item.mes === mes)?.cotista
    const linha = curiosidadeMes.get(mes)
    const etapasMes = Number(linha?.etapas || 0)
    return { mes, valorCentavos, horas: Number(horasMesAtual.toFixed(4)),
      custoHoraCentavos: resumoMes?.custo_hora_centavos ?? 0,
      voos: etapasMes, etapasRegistradas: etapasMes, etapas: etapasMes,
      pousos: Number(linha?.pousos || 0),
      tempoVooHoras: Number(Number(linha?.tempo_voo_horas || 0).toFixed(4)),
      distanciaNm: Number(Number(linha?.distancia_nm || 0).toFixed(2)),
      horasNoturnas: Number(Number(linha?.horas_noturnas || 0).toFixed(4)) }
  })
  const destinosMaisVisitados = await Promise.all((destinos.results || []).map(async row => {
    const destino = String(row.destino || 'Não informado')
    const aerodromo = await c.env.SHARE_DB.prepare('SELECT coordenadas FROM aerodromo WHERE UPPER(TRIM(designativo_icao)) = UPPER(TRIM(?1)) LIMIT 1')
      .bind(destino).first<{ coordenadas?: string }>().catch(() => null)
    return { destino, quantidade: Number(row.quantidade || 0), coordenadas: aerodromo?.coordenadas || null }
  }))
  const etapasPeriodo = Number(curiosidadePeriodo?.etapas || 0)
  const tempoVooPeriodo = Number(curiosidadePeriodo?.tempo_voo_horas || 0)
  const tempoTotalPeriodo = Number(curiosidadePeriodo?.tempo_total_horas || 0)
  const distanciaPeriodoNm = Number(curiosidadePeriodo?.distancia_nm || 0)
  const horasNoturnasPeriodo = Number(curiosidadePeriodo?.horas_noturnas || 0)
  // Mesma fórmula do Financeiro (resumoCustosPortal): total do período ÷
  // minutos operacionais do período. `custoHoraCentavos` já vem assim;
  // o fallback recalcula quando o motor retorna null (ex.: etapa sem tempo).
  const custoHoraPeriodo = aeronaveResumo.custo_hora_centavos
    ?? (horas > 0 && custoCentavos > 0 ? Math.round(custoCentavos / horas) : null)
  return c.json({
    aeronave: vinculo,
    ano,
    estatisticas: {
      voos: Number(voos?.voos || 0), etapasRegistradas: Number(voos?.voos || 0), pousos: Number(voos?.pousos || 0),
      horas: Number(horas.toFixed(4)), tempoVooHoras: Number((aeronaveResumo.minutos_voo / 60).toFixed(4)),
      horasOperacionaisAeronave: Number(horas.toFixed(4)),
      horasOperacionaisCotista: Number(horasUso.toFixed(4)),
      horasVooAeronave: Number((aeronaveResumo.minutos_voo / 60).toFixed(4)),
      horasVooCotista: Number((cotaResumo.minutos_voo / 60).toFixed(4)),
      custoTotalAeronaveCentavos: custoCentavos,
      custoCotistaCentavos: cotaResumo.total_centavos,
      custoHoraAeronaveCentavos: custoHoraPeriodo,
      custoHoraCotistaCentavos: cotaResumo.custo_hora_centavos
        ?? (horasUso > 0 && cotaResumo.total_centavos > 0 ? Math.round(cotaResumo.total_centavos / horasUso) : null),
      // Período da apuração do custo/hora (mesmo do Financeiro) + ano completo p/ conferência.
      custoHoraPeriodoMeses: mesesCusto || mesesAno,
      custoHoraAeronaveAnoCentavos: espelhoAno.resumo.aeronave.custo_hora_centavos,
      custoHoraCotistaAnoCentavos: espelhoAno.resumo.cotista.custo_hora_centavos,
      destinoMaisVisitado: destinosMaisVisitados[0]?.destino || 'Não informado',
      custoHoraCentavos: custoHoraPeriodo ?? 0, custoTotalCentavos: custoCentavos,
      vooMaisLongo: vooMaisLongo ? {
        data: String(vooMaisLongo.data_registro || ''), origem: String(vooMaisLongo.aerodromo_partida || ''),
        destino: String(vooMaisLongo.aerodromo_chegada || ''), horas: Number(Number(vooMaisLongo.tempo_voo || 0).toFixed(2)),
      } : null,
    },
    // Agregado do período selecionado (`meses`) para os cards de Curiosidades.
    // `duracaoMediaHoras` usa tempo de voo (DEP–POU); a total operacional
    // (AC–COR) vai junto para conferência.
    curiosidades: {
      meses: mesesParam,
      etapasRegistradas: etapasPeriodo,
      voos: etapasPeriodo,
      pousos: Number(curiosidadePeriodo?.pousos || 0),
      tempoVooHoras: Number(tempoVooPeriodo.toFixed(4)),
      tempoTotalHoras: Number(tempoTotalPeriodo.toFixed(4)),
      duracaoMediaHoras: etapasPeriodo > 0 && tempoVooPeriodo > 0 ? Number((tempoVooPeriodo / etapasPeriodo).toFixed(4)) : null,
      duracaoMediaTotalHoras: etapasPeriodo > 0 && tempoTotalPeriodo > 0 ? Number((tempoTotalPeriodo / etapasPeriodo).toFixed(4)) : null,
      distanciaNm: Number(distanciaPeriodoNm.toFixed(2)),
      distanciaKm: Number((distanciaPeriodoNm * 1.852).toFixed(2)),
      horasNoturnas: Number(horasNoturnasPeriodo.toFixed(4)),
      horasDiurnas: Number(Number(curiosidadePeriodo?.horas_diurnas || 0).toFixed(4)),
      percentualNoturno: tempoVooPeriodo > 0 && horasNoturnasPeriodo > 0
        ? Number(((horasNoturnasPeriodo / tempoVooPeriodo) * 100).toFixed(1)) : null,
      destinoMaisVisitado: destinosMaisVisitados[0]?.destino || null,
      destinosMaisVisitados,
      trechoMaisLongo: trechoMaisLongo ? {
        data: String(trechoMaisLongo.data_registro || ''),
        origem: String(trechoMaisLongo.aerodromo_partida || ''),
        destino: String(trechoMaisLongo.aerodromo_chegada || ''),
        trecho: String(trechoMaisLongo.trecho || ''),
        distanciaNm: Number(Number(trechoMaisLongo.distancia_nm || 0).toFixed(2)),
        distanciaKm: Number((Number(trechoMaisLongo.distancia_nm || 0) * 1.852).toFixed(2)),
        horas: Number(Number(trechoMaisLongo.tempo_voo || 0).toFixed(2)),
      } : null,
      vooMaisLongo: vooMaisLongo ? {
        data: String(vooMaisLongo.data_registro || ''), origem: String(vooMaisLongo.aerodromo_partida || ''),
        destino: String(vooMaisLongo.aerodromo_chegada || ''), horas: Number(Number(vooMaisLongo.tempo_voo || 0).toFixed(2)),
      } : null,
    },
    destinosMaisVisitados,
    usoCota: {
      percentualSociedade, horasCotista: Number(horasUso.toFixed(2)),
      etapasCotista: cotaResumo.etapas_atribuidas, pousosCotista: Number(usoCotista?.pousos || 0),
      percentualUso, diferencaPontos: Number((percentualUso - percentualSociedade).toFixed(1)),
    },
    mensal,
    projecaoCustos: {
      // Natureza econômica do mesmo classificador do fechamento, nunca tipo_rateio.
      fixoCentavos: cotaResumo.grupos.fixos.valor_centavos,
      variavelPorVooCentavos: 0,
      variavelPorHoraCentavos: cotaResumo.grupos.variaveis.valor_centavos,
      extraCentavos: cotaResumo.grupos.extras.valor_centavos,
      naoClassificadosCentavos: cotaResumo.grupos.nao_classificados.valor_centavos,
      combustivelCentavos: espelho.combustivel_cotista_centavos,
    },
    categorias: (categorias.results || []).map(row => ({ categoria: String(row.categoria || 'Sem categoria'), valorCentavos: Number(row.valor_centavos || 0) })),
  })
})
portalRoutes.get('/api/portal/overview', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  const today = new Date().toISOString().slice(0, 10)
  const podeAgendar = portalHasFeature(user, 'agendamento')
  const podeVerFinanceiro = portalHasFeature(user, 'financeiro')
  const rateioTable = user.cliente_id ? 'rateio_despesas' : 'rateio_hold'
  const recenteRateioJoin = user.cliente_id ? 'JOIN cotista_aeronave rca ON rca.id = r.cotista_id' : 'JOIN cotista_aeronave rca ON rca.socio_id = r.socio_id AND rca.aeronave_id = r.aeronave_id'
  const recenteRateioOwner = user.cliente_id ? '(rca.cliente_id = ?1 OR rca.socio_id = ?2)' : '(rca.socio_id = ?1 OR rca.socio_id = ?2)'
  const [proximoVoo, voosRecentes, despesas] = await Promise.all([
    c.env.SHARE_DB.prepare(`SELECT s.id, s.aeronave_id, s.origem, s.destino, s.data_agendada, s.horario_previsto_agendamento, s.status, a.matricula_registro
      FROM solicitacoes_reserva_voo s JOIN cotista_aeronave ca ON ca.aeronave_id = s.aeronave_id LEFT JOIN aeronave a ON a.id = s.aeronave_id
     WHERE (ca.cliente_id = ?1 OR ca.socio_id = ?2) AND date(s.data_agendada) >= date(?3)
       AND lower(trim(COALESCE(s.status, ''))) IN ('pendente', 'aprovada', 'acionado', 'decolado', 'em_voo', 'em_solo')
     ORDER BY date(s.data_agendada), s.horario_previsto_agendamento LIMIT 1`).bind(user.cliente_id, user.socio_id, today).first<Record<string, unknown>>(),
    c.env.SHARE_DB.prepare(`SELECT DISTINCT l.id, l.data_registro, l.aerodromo_partida, l.aerodromo_chegada, l.tempo_total, l.tempo_voo, a.matricula_registro,
        COALESCE((SELECT SUM(r.valor_rateado_centavos) FROM ${rateioTable} r ${recenteRateioJoin}
          WHERE r.aeronave_id = l.aeronave_id AND date(r.data_emissao) = date(l.data_registro) AND UPPER(COALESCE(r.status, '')) NOT IN ('CANCELADO', 'CANCELADA', 'ESTORNO', 'ESTORNADO')
            AND ${recenteRateioOwner}), 0) AS custo_centavos
      FROM lancamentos_diario_bordo l JOIN cotista_aeronave ca ON ca.aeronave_id = l.aeronave_id LEFT JOIN aeronave a ON a.id = l.aeronave_id
     WHERE (ca.cliente_id = ?1 OR ca.socio_id = ?2) ORDER BY date(l.data_registro) DESC, l.id DESC LIMIT 3`).bind(user.cliente_id, user.socio_id).all<Record<string, unknown>>(),
    podeVerFinanceiro ? despesasFinanceirasPortal(c.env.SHARE_DB, user) : [],
  ])
  const resumo = resumirDespesasPortal(despesas, today.slice(0, 7))
  return c.json({
    proximoVoo: podeAgendar ? proximoVoo : null,
    voosRecentes: podeAgendar ? (voosRecentes.results || []).map(row => ({
      ...row, custo_centavos: podeVerFinanceiro ? row.custo_centavos : 0,
    })) : [],
    resumo,
    manutencao: { mensagem: 'Consulte a área de Manutenções para ver os registros disponíveis.' },
  })
})
portalRoutes.get('/api/portal/aerodromos', async c => {
  const query = (c.req.query('q') || '').trim().toLowerCase().slice(0, 60)
  const semAcento = (value: unknown) =>
    String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const termo = semAcento(query)
  // 1) Fonte principal: tabela local `aerodromo` (mesma usada pelo simulador
  //    e pelo agendamento interno). É rápida e não depende de API externa.
  try {
    const local = await c.env.SHARE_DB.prepare(
      `SELECT id, nome, designativo_icao, coordenadas FROM aerodromo
        WHERE trim(COALESCE(designativo_icao, '')) <> ''
        ORDER BY designativo_icao LIMIT 5000`
    ).all<{ id: string; nome: string; designativo_icao: string; coordenadas: string | null }>()
    const rows = local.results || []
    if (rows.length) {
      const aerodromos = rows
        .filter(item => !termo
          || semAcento(item.designativo_icao).includes(termo)
          || semAcento(item.nome).includes(termo))
        .slice(0, 50)
        .map(item => ({
          id: item.designativo_icao,
          nome: item.nome || item.designativo_icao,
          designativo_icao: item.designativo_icao,
          coordenadas: item.coordenadas || null,
        }))
      return c.json({ aerodromos, source: 'banco_local' })
    }
  } catch (error) {
    log.error('[portal/aerodromos] falha ao consultar tabela aerodromo:', error instanceof Error ? error.message : String(error))
  }
  // 2) Fallback: APIs oficiais (AISWEB/REDEMET) quando a tabela está vazia.
  try {
    const { rows, source } = await buscarAerodromosOficiais(c, 'portal-aerodromos')
    const aerodromos = rows
      .filter(item => !termo || semAcento(item.icao).includes(termo) || semAcento(item.name).includes(termo))
      .sort((a, b) => a.icao.localeCompare(b.icao))
      .slice(0, 50)
      .map(item => ({
        id: item.icao,
        nome: item.name,
        designativo_icao: item.icao,
        coordenadas: item.lat !== null && item.lon !== null ? `${item.lat},${item.lon}` : null,
      }))
    return c.json({ aerodromos, source })
  } catch (error) {
    log.error('[portal/aerodromos] falha ao consultar APIs oficiais:', error instanceof Error ? error.message : String(error))
    return c.json({ aerodromos: [], source: 'indisponivel' })
  }
})

// Tomadores de voo de empréstimo: clientes e sócios/holdings pesquisáveis
// para o campo "Quem vai usar a aeronave emprestada" no agendamento.
portalRoutes.get('/api/portal/tomadores-emprestimo', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  const query = (c.req.query('q') || '').trim().toLowerCase().slice(0, 60)
  const like = `%${query}%`
  const db = c.env.SHARE_DB
  const [clientes, socios] = await Promise.all([
    query
      ? db.prepare("SELECT id, razao_social AS nome, codigo_cliente FROM cliente WHERE lower(COALESCE(status, 'ativo')) NOT IN ('inativo', 'cancelado') AND (lower(razao_social) LIKE ?1 OR lower(COALESCE(codigo_cliente, '')) LIKE ?1) ORDER BY razao_social LIMIT 20").bind(like).all<{ id: string; nome: string; codigo_cliente: string | null }>()
      : Promise.resolve({ results: [] as { id: string; nome: string; codigo_cliente: string | null }[] }),
    query
      ? db.prepare("SELECT hs.id, hs.nome, h.nome AS holding_nome FROM hold_socios hs LEFT JOIN holdings h ON h.id = hs.holding_id WHERE lower(hs.nome) LIKE ?1 ORDER BY hs.nome LIMIT 20").bind(like).all<{ id: string; nome: string; holding_nome: string | null }>()
      : Promise.resolve({ results: [] as { id: string; nome: string; holding_nome: string | null }[] }),
  ])
  const tomadores = [
    ...(clientes.results || []).map(item => ({ tipo: 'cliente' as const, id: item.id, nome: item.nome, detalhe: item.codigo_cliente || null })),
    ...(socios.results || []).map(item => ({ tipo: 'socio' as const, id: item.id, nome: item.nome, detalhe: item.holding_nome || null })),
  ]
  return c.json({ tomadores })
})

function parseAeroportoCoordinates(value: unknown): { lat: number; lon: number } | null {
  const parts = String(value || '').split(',').map(part => Number(part.trim()))
  if (parts.length !== 2 || !parts.every(Number.isFinite) || Math.abs(parts[0]!) > 90 || Math.abs(parts[1]!) > 180) return null
  return { lat: parts[0]!, lon: parts[1]! }
}

function positiveNumber(value: unknown): number | null {
  const parsed = Number.parseFloat(String(value ?? '').trim().replace(',', '.'))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function normalizarTextoCombustivel(value: unknown): string {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim()
}

function combustivelPorTexto(value: unknown): 'JET' | 'AVGAS' | null {
  const text = normalizarTextoCombustivel(value)
  if (!text) return null
  if (/TURBO|TURBINA|JATO|JET|QAV|QUEROSENE|PT6/.test(text)) return 'JET'
  if (/PISTAO|PISTON|AVGAS|GAV|100LL/.test(text)) return 'AVGAS'
  return null
}

async function resolverTipoCombustivel(db: D1Database, aircraft: Record<string, unknown>): Promise<'JET' | 'AVGAS' | null> {
  if (!String(aircraft.tipo_aeronave || '').trim()) return null
  return combustivelPorTexto(aircraft.tipo_aeronave)
}
portalRoutes.post('/api/portal/simulador/voo', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  const body = await c.req.json<{ aeronave_id?: string; origem?: string; destino?: string; ida_e_volta?: boolean; dias_fora?: number; incluir_estrutura?: boolean; horas_ano?: number; quantidade_cotas?: number; dias_jornada?: number; passageiros?: number }>().catch(() => null)
  const aeronaveId = String(body?.aeronave_id || '').trim()
  const origem = String(body?.origem || '').trim().toUpperCase()
  const destino = String(body?.destino || '').trim().toUpperCase()
  if (!/^[0-9a-f-]{8,}$/i.test(aeronaveId) || !/^[A-Z0-9]{4}$/.test(origem) || !/^[A-Z0-9]{4}$/.test(destino) || origem === destino) {
    return c.json({ error: 'parametros_invalidos' }, 400)
  }
  const incluirEstrutura = body?.incluir_estrutura === true
  if (incluirEstrutura && !portalHasFeature(user, 'financeiro')) return c.json({ error: 'portal_feature_forbidden' }, 403)
  const horasAno = Number(body?.horas_ano), passageiros = Number(body?.passageiros), diasJornada = Number(body?.dias_jornada)
  const cotasCenario = body?.quantidade_cotas == null ? null : Number(body.quantidade_cotas)
  if (incluirEstrutura && (!Number.isFinite(horasAno) || horasAno < 1 || horasAno > 2000 || !Number.isInteger(passageiros) || passageiros < 1 || passageiros > MAX_RESERVATION_PASSENGERS || !Number.isInteger(diasJornada) || diasJornada < 1 || diasJornada > 31 || (cotasCenario !== null && (!Number.isInteger(cotasCenario) || cotasCenario < 1 || cotasCenario > 100)))) return c.json({ error: 'parametros_invalidos' }, 400)
  const idaVolta = body?.ida_e_volta === true
  const diasFora = idaVolta ? Math.min(30, Math.max(0, Math.trunc(Number(body?.dias_fora) || 0))) : 0
  const aircraftColumns = new Set((await c.env.SHARE_DB.prepare("SELECT name FROM pragma_table_info('aeronave')").all<{ name: string }>().catch(() => ({ results: [] }))).results?.map(column => column.name) || [])
  const optionalAircraftColumn = (name: string) => aircraftColumns.has(name) ? `a.${name}` : 'NULL'
  const aircraft = await c.env.SHARE_DB.prepare(`SELECT a.id, a.consumo_combustivel, a.velocidade_cruzeiro, ca.id AS cotista_id, ca.percentual_sociedade,
      a.tipo_aeronave, ${optionalAircraftColumn('custo_hora_complementar_centavos')} AS custo_hora_complementar_centavos,
      ${optionalAircraftColumn('taxas_trecho_centavos')} AS taxas_trecho_centavos,
      ${optionalAircraftColumn('custo_dia_pernoite_centavos')} AS custo_dia_pernoite_centavos,
      ${optionalAircraftColumn('reserva_manutencao_hora_centavos')} AS reserva_manutencao_hora_centavos,
      p.categoria AS performance_categoria, COALESCE(p.velocidade_cruzeiro_kt,
        (SELECT p2.velocidade_cruzeiro_kt FROM performance_aeronave p2
          WHERE lower(trim(p2.modelo)) = lower(trim(a.modelo)) ORDER BY p2.atualizado_em DESC LIMIT 1)) AS velocidade_cruzeiro_kt
    FROM aeronave a LEFT JOIN performance_aeronave p ON p.id = a.performance_aeronave_id
    JOIN cotista_aeronave ca ON ca.aeronave_id = a.id
    WHERE a.id = ?1 AND (ca.cliente_id = ?2 OR ca.socio_id = ?3)
    LIMIT 1`)
    .bind(aeronaveId, user.cliente_id, user.socio_id).first<Record<string, unknown>>()
  if (!aircraft) return c.json({ error: 'aeronave_nao_vinculada' }, 404)
  const aerodromos = await c.env.SHARE_DB.prepare(`SELECT designativo_icao, coordenadas FROM aerodromo
    WHERE upper(trim(designativo_icao)) IN (?1, ?2)`).bind(origem, destino).all<{ designativo_icao: string; coordenadas: string | null }>()
  const airportByCode = new Map((aerodromos.results || []).map(item => [String(item.designativo_icao).toUpperCase(), item]))
  const origemCoord = parseAeroportoCoordinates(airportByCode.get(origem)?.coordenadas)
  const destinoCoord = parseAeroportoCoordinates(airportByCode.get(destino)?.coordenadas)
  if (!origemCoord || !destinoCoord) return c.json({ error: 'coordenadas_aerodromo_indisponiveis' }, 422)
  const velocidade = positiveNumber(aircraft.velocidade_cruzeiro_kt) || positiveNumber(aircraft.velocidade_cruzeiro)
  const consumo = positiveNumber(aircraft.consumo_combustivel)
  if (!velocidade || !consumo) return c.json({ error: 'dados_aeronave_indisponiveis' }, 422)
  const distanciaNm = haversineKm(origemCoord.lat, origemCoord.lon, destinoCoord.lat, destinoCoord.lon) / 1.852
  const distanciaRotaNm = distanciaNm * 1.05
  const tempoHoras = distanciaRotaNm / velocidade + 0.15
  const trechos = idaVolta ? 2 : 1
  const tipoCombustivel = await resolverTipoCombustivel(c.env.SHARE_DB, aircraft)
  if (!tipoCombustivel) return c.json({ error: 'tipo_combustivel_indisponivel' }, 422)
  const colunaPreco = tipoCombustivel === 'JET' ? 'preco_jet' : 'preco_avgas'
  const airportPrices = await Promise.all([origem, destino].map(async icao => {
    const local = await c.env.SHARE_DB.prepare(`SELECT AVG(${colunaPreco}) AS media FROM fornecedores_combustivel
      WHERE upper(COALESCE(codigo_icao, '')) = ?1 AND COALESCE(${colunaPreco}, 0) > 0`).bind(icao).first<{ media: number | null }>().catch(() => null)
    if (positiveNumber(local?.media)) return { price: positiveNumber(local?.media)!, source: 'fornecedores_combustivel_icao' }
    // Último preço real conhecido na localidade (não média dos 12 meses).
    const historico = await c.env.SHARE_DB.prepare(`SELECT valor_unitario AS media FROM abastecimentos
      WHERE (upper(COALESCE(local, '')) = ?1 OR upper(COALESCE(trecho, '')) LIKE ?2)
        AND upper(COALESCE(tipo_combustivel, '')) LIKE ?3 AND COALESCE(valor_unitario, 0) > 0
        AND date(data) >= date('now', '-365 days')
      ORDER BY date(data) DESC, id DESC LIMIT 1`).bind(icao, `%${icao}%`, tipoCombustivel === 'JET' ? '%JET%' : '%AVGAS%').first<{ media: number | null }>().catch(() => null)
    if (positiveNumber(historico?.media)) return { price: positiveNumber(historico?.media)!, source: 'ultimo_abastecimento_local' }
    const nacional = await c.env.SHARE_DB.prepare(`SELECT AVG(${colunaPreco}) AS media FROM fornecedores_combustivel
      WHERE COALESCE(${colunaPreco}, 0) > 0`).first<{ media: number | null }>().catch(() => null)
    return positiveNumber(nacional?.media) ? { price: positiveNumber(nacional?.media)!, source: 'fornecedores_combustivel_media_banco' } : null
  }))
  const validPrices = airportPrices.filter((item): item is { price: number; source: string } => Boolean(item))
  if (!validPrices.length) return c.json({ error: 'preco_combustivel_indisponivel' }, 422)
  const precoMedio = validPrices.reduce((sum, item) => sum + item.price, 0) / validPrices.length
  const combustivel = Math.round(consumo * tempoHoras * precoMedio * 100) * trechos
  // Voo INDIVIDUAL: apenas gastos estimáveis por rota/tempo real de voo.
  // A reserva de manutenção por hora, quando cadastrada, prevalece sobre
  // o campo complementar para não somar duas estimativas do mesmo componente.
  // Não incluir aqui rateio de administração, mensalidade ou média anual.
  const valorCadastrado = (v: unknown) =>
    v != null && v !== '' && Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null
  const custoHoraManutencao = valorCadastrado(aircraft.reserva_manutencao_hora_centavos)
    ?? valorCadastrado(aircraft.custo_hora_complementar_centavos)
  const custoTaxaTrecho = valorCadastrado(aircraft.taxas_trecho_centavos)
  const complementar = custoHoraManutencao === null ? 0 : Math.round(custoHoraManutencao * tempoHoras * trechos)
  const taxas = custoTaxaTrecho === null ? 0 : custoTaxaTrecho * trechos
  const pernoite = valorCadastrado(aircraft.custo_dia_pernoite_centavos) === null ? 0
    : valorCadastrado(aircraft.custo_dia_pernoite_centavos)! * diasFora
  const custosCompletos = custoHoraManutencao !== null && custoTaxaTrecho !== null
    && (diasFora === 0 || valorCadastrado(aircraft.custo_dia_pernoite_centavos) !== null)
  let projecao = null
  if (incluirEstrutura) {
    const calendario = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).formatToParts(new Date())
    const ano = Number(calendario.find(p => p.type === 'year')?.value)
    const mes = Number(calendario.find(p => p.type === 'month')?.value)
    const anterior = new Date(Date.UTC(ano, mes - 2, 1))
    const referencia = `${anterior.getUTCFullYear()}-${String(anterior.getUTCMonth() + 1).padStart(2, '0')}`
    const meses = mesesAte(referencia, 12)
    const historico = await carregarCustosPortal(c.env.SHARE_DB, aeronaveId, String(aircraft.cotista_id), user.cliente_id, user.socio_id, meses)
    const premissas = premissasHistoricasPortal(historico.rateios, historico.voos)
    const cadastrado = (value: unknown) => value !== null && value !== undefined && value !== '' && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null
    const taxaCadastrada = cadastrado(aircraft.taxas_trecho_centavos)
    const taxaTrecho = taxaCadastrada ?? premissas.taxas_trecho_centavos
    const pernoiteCadastrado = cadastrado(aircraft.custo_dia_pernoite_centavos)
    const viagem = pernoiteCadastrado !== null ? pernoiteCadastrado * (diasJornada - 1) : premissas.viagem_dia_centavos !== null ? premissas.viagem_dia_centavos * diasJornada : null
    const reservaCadastrada = cadastrado(aircraft.reserva_manutencao_hora_centavos)
    const reservaHora = reservaCadastrada ?? cadastrado(aircraft.custo_hora_complementar_centavos) ?? premissas.reserva_hora_centavos
    const percentual = cotasCenario === null ? Number(aircraft.percentual_sociedade) / 100 : 1 / cotasCenario
    if (!Number.isFinite(percentual) || percentual <= 0 || percentual > 1) return c.json({ error: 'participacao_sociedade_indisponivel' }, 422)
    const camadas = calcularCamadasPortal({ horas: tempoHoras * trechos, horasAno, participacao: percentual, passageiros, dias: diasJornada,
      combustivel, taxas: taxaTrecho !== null ? taxaTrecho * trechos : null, viagem, fixoAnual: premissas.fixo_anual_centavos, reservaHora })
    const pendencias = [
      ...(taxaTrecho === null ? ['Taxas por trecho sem cadastro ou histórico.'] : []),
      ...(viagem === null ? ['Despesas de viagem sem cadastro ou histórico.'] : []),
      ...(premissas.fixo_anual_centavos === null ? ['Custos fixos sem histórico classificado.'] : []),
      ...(reservaHora === null ? ['Reserva de manutenção por hora sem cadastro ou histórico.'] : []),
      ...(premissas.nao_classificados_centavos > 0 ? ['Há despesas históricas sem natureza de custo; elas não foram projetadas.'] : []),
    ]
    projecao = { ...camadas, completo: camadas.completo && premissas.nao_classificados_centavos === 0,
      total_alocado_centavos: premissas.nao_classificados_centavos === 0 ? camadas.total_alocado_centavos : null,
      custo_hora_centavos: premissas.nao_classificados_centavos === 0 ? camadas.custo_hora_centavos : null,
      por_passageiro_centavos: premissas.nao_classificados_centavos === 0 ? camadas.por_passageiro_centavos : null,
      componentes: { combustivel_centavos: combustivel, taxas_centavos: taxaTrecho !== null ? taxaTrecho * trechos : null, viagem_centavos: viagem },
      meses_base: meses, meses_observados: premissas.meses_observados, percentual_participacao: percentual * 100,
      cotas_hipoteticas: cotasCenario, passageiros, pendencias,
      fontes: { fixos: 'media_mensal_historica_anualizada', taxas: taxaCadastrada !== null ? 'cadastro_aeronave' : 'media_por_etapa_registrada', viagem: pernoiteCadastrado !== null ? 'pernoite_cadastrado' : 'media_por_dia_com_voo', reservas: reservaCadastrada !== null ? 'reserva_cadastrada' : cadastrado(aircraft.custo_hora_complementar_centavos) !== null ? 'manutencao_e_reservas_cadastradas' : 'reserva_historica_por_hora' } }
  }
  return c.json({
    total_centavos: combustivel + complementar + taxas + pernoite,
    ...(projecao ? { projecao } : {}),
    distancia_nm: Number(distanciaRotaNm.toFixed(1)),
    tempo_voo_minutos: Math.max(1, Math.round(tempoHoras * 60)) * trechos,
    ida_e_volta: idaVolta,
    aviso: custosCompletos ? null : 'estimativa parcial',
    componentes: { combustivel_centavos: combustivel, manutencao_reservas_centavos: complementar, taxas_centavos: taxas, pernoite_centavos: pernoite },
    componentes_disponiveis: {
      combustivel: true,
      manutencao_reservas: custoHoraManutencao !== null,
      taxas: custoTaxaTrecho !== null,
      pernoite: diasFora === 0 || valorCadastrado(aircraft.custo_dia_pernoite_centavos) !== null,
    },
    modelo_estimativa: 'voo_individual',
    // Custo integral da rota; nenhuma parcela fixa mensal ou anual foi alocada.
    inclui_estrutura_fixa_mensal: false,
    combustivel: { tipo: tipoCombustivel, preco_medio: precoMedio, fonte: validPrices.map(item => item.source) },
  })
})

portalRoutes.get('/api/portal/aeronave/:aeronaveId/rastreio', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  const aeronaveId = c.req.param('aeronaveId')
  if (!/^[0-9a-f-]{8,}$/i.test(aeronaveId)) return c.json({ error: 'parametros_invalidos' }, 400)
  c.header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
  if (!(await checkRateLimit(c, `portal-rastreio:${user.id}:${clientIp(c)}`, 120))) return c.json({ error: 'muitas_tentativas' }, 429)
  const ownedAircraft = await c.env.SHARE_DB.prepare(`SELECT a.id FROM aeronave a JOIN cotista_aeronave ca ON ca.aeronave_id = a.id
    WHERE a.id = ?1 AND (ca.cliente_id = ?2 OR ca.socio_id = ?3) LIMIT 1`)
    .bind(aeronaveId, user.cliente_id, user.socio_id).first<{ id: string }>()
  if (!ownedAircraft) return c.json({ error: 'aeronave_nao_vinculada' }, 404)
  const schema = await c.env.SHARE_DB.prepare("SELECT name FROM pragma_table_info('aeronave')").all<{ name: string }>()
  const icaoColumn = (schema.results || []).some(column => column.name === 'icao_hex') ? 'a.icao_hex' : 'NULL AS icao_hex'
  const statusSql = statusAgendamentoComJornadaSql(await jornadaOperacionalDisponivel(c.env.SHARE_DB))
  const flight = await c.env.SHARE_DB.prepare(`WITH voos AS (
      SELECT ${statusSql} AS status, s.data_agendada, s.horario_previsto_agendamento,
        s.atualizado_em, s.criado_em, s.cliente_id, s.socio_id, s.cliente_emprestimo_id,
        s.socio_emprestimo_id, a.matricula_registro, ${icaoColumn}
      FROM solicitacoes_reserva_voo s LEFT JOIN aeronave a ON a.id = s.aeronave_id
      WHERE s.aeronave_id = ?1
    )
    SELECT * FROM voos
    WHERE status IN ('decolado', 'em_voo', 'em voo', 'em_rota', 'em rota')
      OR (status = 'aprovada' AND datetime(COALESCE(horario_previsto_agendamento, data_agendada || 'T00:00:00Z'))
        BETWEEN datetime('now', '-6 hours') AND datetime('now', '+2 hours'))
    ORDER BY COALESCE(atualizado_em, criado_em) DESC LIMIT 1`).bind(aeronaveId).first<Record<string, unknown>>()
  if (!flight) return c.json({ status: 'sem_voo' })
  const isOwnFlight = (user.cliente_id && [flight.cliente_id, flight.cliente_emprestimo_id].includes(user.cliente_id))
    || (user.socio_id && [flight.socio_id, flight.socio_emprestimo_id].includes(user.socio_id))
  if (!isOwnFlight) return c.json({ status: 'em_voo' })
  configurarProvedor(c.env.ADSB_PROVIDER)
  const positions = await buscarPosicoes({
    hex: flight.icao_hex ? [String(flight.icao_hex)] : [],
    matriculas: flight.matricula_registro ? [String(flight.matricula_registro)] : [],
  })
  const identifier = String(flight.icao_hex || '').trim().toUpperCase()
  const registration = String(flight.matricula_registro || '').trim().toUpperCase()
  const position: PosicaoAeronave | undefined = positions.find(item => item.hex === identifier || item.matricula === registration)
  const vooAprovadoConfirmado = flight.status === 'aprovada'
    && Boolean(position && !position.no_solo && position.visto_ha_s !== null && position.visto_ha_s <= 30)
  if (flight.status === 'aprovada' && !vooAprovadoConfirmado) return c.json({ status: 'sem_voo' })
  if (!position || position.visto_ha_s === null || position.visto_ha_s > 300) return c.json({ status: 'em_voo', posicao: null })
  return c.json({ status: 'em_voo', posicao: {
    lat: position.lat, lon: position.lon, altitude_ft: position.alt_ft, velocidade_kt: position.gs_kt,
    rumo_graus: position.rumo_graus, atualizado_ha_s: position.visto_ha_s,
  } })
})

portalRoutes.get('/api/portal/simulador/combustivel', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cliente_nao_vinculado' }, 409)
  const icao = (c.req.query('icao') || '').trim().toUpperCase()
  const tipo = (c.req.query('tipo') || '').trim().toUpperCase()
  if (!/^[A-Z]{4}$/.test(icao) || !['AVGAS', 'JET'].includes(tipo)) return c.json({ error: 'parametros_invalidos' }, 400)
  const coluna = tipo === 'JET' ? 'preco_jet' : 'preco_avgas'
  const db = c.env.SHARE_DB
  const local = await db.prepare(`SELECT AVG(${coluna}) AS media, COUNT(*) AS amostras FROM fornecedores_combustivel WHERE upper(COALESCE(codigo_icao, '')) = ?1 AND COALESCE(${coluna}, 0) > 0`).bind(icao).first<{ media: number | null; amostras: number }>().catch(() => null)
  if (local?.media && local.media > 0) return c.json({ icao, tipo, preco_medio: local.media, fonte: 'fornecedores_combustivel_icao', amostras: local.amostras })
  const nacional = await db.prepare(`SELECT AVG(${coluna}) AS media, COUNT(*) AS amostras FROM fornecedores_combustivel WHERE COALESCE(${coluna}, 0) > 0`).first<{ media: number | null; amostras: number }>().catch(() => null)
  if (nacional?.media && nacional.media > 0) return c.json({ icao, tipo, preco_medio: nacional.media, fonte: 'fornecedores_combustivel_media_banco', amostras: nacional.amostras })
  const historico = await db.prepare("SELECT AVG(valor_unitario) AS media, COUNT(*) AS amostras FROM abastecimentos WHERE (upper(COALESCE(local, '')) = ?1 OR upper(COALESCE(trecho, '')) LIKE ?2) AND upper(COALESCE(tipo_combustivel, '')) LIKE ?3 AND COALESCE(valor_unitario, 0) > 0 AND date(data) >= date('now', '-365 days')").bind(icao, `%${icao}%`, tipo === 'JET' ? '%JET%' : '%AVGAS%').first<{ media: number | null; amostras: number }>().catch(() => null)
  return c.json({ icao, tipo, preco_medio: historico?.media && historico.media > 0 ? historico.media : null, fonte: historico?.media ? 'abastecimentos_historico_12m' : 'indisponivel', amostras: historico?.amostras || 0 })
})

portalRoutes.get('/api/portal/disponibilidade', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cliente_nao_vinculado' }, 409)
  const from = c.req.query('de') || new Date().toISOString().slice(0, 10)
  const to = c.req.query('ate') || from
  const aircraftSql = "SELECT DISTINCT a.id, a.matricula_registro, a.fabricante, a.modelo, a.tipo_aeronave, a.status, a.consumo_combustivel, a.velocidade_cruzeiro, a.preco_hora, COALESCE(p.velocidade_cruzeiro_kt, (SELECT p2.velocidade_cruzeiro_kt FROM performance_aeronave p2 WHERE lower(trim(p2.modelo)) = lower(trim(a.modelo)) ORDER BY p2.atualizado_em DESC LIMIT 1)) AS velocidade_cruzeiro_kt FROM aeronave a LEFT JOIN performance_aeronave p ON p.id = a.performance_aeronave_id JOIN cotista_aeronave ca ON ca.aeronave_id = a.id WHERE lower(a.status) = 'ativa' AND (ca.cliente_id = ?1 OR ca.socio_id = ?2) ORDER BY a.matricula_registro"
  const aircraftWithWeightSql = aircraftSql.replace('AS velocidade_cruzeiro_kt FROM aeronave', 'AS velocidade_cruzeiro_kt, (SELECT MAX(pb.peso_maximo_decolagem) FROM ctm_peso_balanceamento pb WHERE pb.aeronave_id = a.id) AS peso_maximo_decolagem FROM aeronave')
  const aircraftPromise = c.env.SHARE_DB.prepare(aircraftWithWeightSql).bind(user.cliente_id, user.socio_id).all().catch(async error => {
    log.warn('[portal] MTOW indisponível; usando a performance da aeronave sem peso máximo', error)
    return c.env.SHARE_DB.prepare(aircraftSql).bind(user.cliente_id, user.socio_id).all()
  })
  const [aircraft, reservations] = await Promise.all([
    aircraftPromise,
    c.env.SHARE_DB.prepare("SELECT aeronave_id, data_agendada, dias_duracao, status FROM solicitacoes_reserva_voo WHERE date(data_agendada) <= date(?2) AND date(data_agendada, '+' || (COALESCE(dias_duracao, 1) - 1) || ' days') >= date(?1) AND lower(trim(COALESCE(status, ''))) IN ('pendente', 'aprovada', 'acionado', 'decolado', 'em_voo', 'em_solo') ORDER BY data_agendada").bind(from, to).all(),
  ])
  return c.json({ from, to, aeronaves: aircraft.results, reservas: reservations.results })
})

portalRoutes.get('/api/portal/solicitacoes', async c => {
  const user = await portalSession(c)
  if (!user?.cliente_id && !user?.socio_id) return c.json([])
  const result = await c.env.SHARE_DB.prepare(`SELECT s.id, s.aeronave_id, s.origem, s.destino, s.data_agendada, s.horario_previsto_agendamento,
    s.dias_duracao, s.numero_passageiros, s.voo_emprestado, s.passageiros_json,
    s.cliente_emprestimo_id, s.socio_emprestimo_id,
    COALESCE(ce.razao_social, hs2.nome) AS tomador_emprestimo_nome,
    CASE WHEN s.cliente_emprestimo_id IS NOT NULL THEN 'cliente' WHEN s.socio_emprestimo_id IS NOT NULL THEN 'socio' END AS tomador_emprestimo_tipo,
    CASE WHEN lower(trim(COALESCE(s.status, ''))) = 'pendente'
      AND EXISTS (SELECT 1 FROM jornadas_voo j WHERE j.solicitacao_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM jornadas_voo j WHERE j.solicitacao_id = s.id AND lower(trim(COALESCE(j.status, ''))) <> 'encerrada')
      THEN 'encerrada' ELSE s.status END AS status,
    s.motivo_rejeicao, COALESCE(NULLIF(TRIM(s.numero_voo), ''),
      (SELECT NULLIF(TRIM(l.numero_voo), '') FROM pernas_jornada_voo p
        JOIN jornadas_voo j ON j.id = p.jornada_id JOIN lancamentos_diario_bordo l ON l.id = p.lancamento_diario_id
        WHERE j.solicitacao_id = s.id AND date(l.data_registro) = date(s.data_agendada)
          AND NULLIF(TRIM(l.numero_voo), '') IS NOT NULL ORDER BY p.numero LIMIT 1)) AS numero_voo,
    s.criado_em, a.matricula_registro, a.modelo,
    COALESCE(c.razao_social, hs.nome, 'Cotista') AS cotista_nome, COALESCE(t.nome_completo, tf.nome_completo) AS piloto_nome,
    COALESCE((SELECT MIN(l.data_registro || 'T' || l.tempo_dep || ':00Z') FROM pernas_jornada_voo p
      JOIN jornadas_voo j ON j.id = p.jornada_id JOIN lancamentos_diario_bordo l ON l.id = p.lancamento_diario_id
      WHERE j.solicitacao_id = s.id AND date(l.data_registro) = date(s.data_agendada)
        AND NULLIF(TRIM(l.tempo_dep), '') IS NOT NULL),
      (SELECT MIN(COALESCE(p.horario_dep, j.horario_acionamento)) FROM jornadas_voo j
      LEFT JOIN pernas_jornada_voo p ON p.jornada_id = COALESCE(j.jornada_principal_id, j.id)
      WHERE j.solicitacao_id = s.id AND COALESCE(p.horario_dep, j.horario_acionamento) IS NOT NULL),
      (SELECT MIN(j.horario_acionamento) FROM jornadas_voo j WHERE j.solicitacao_id = s.id)) AS horario_decolagem_real,
    COALESCE((SELECT MAX(l.data_registro || 'T' || l.tempo_pou || ':00Z') FROM pernas_jornada_voo p
      JOIN jornadas_voo j ON j.id = p.jornada_id JOIN lancamentos_diario_bordo l ON l.id = p.lancamento_diario_id
      WHERE j.solicitacao_id = s.id AND date(l.data_registro) = date(s.data_agendada)
        AND NULLIF(TRIM(l.tempo_pou), '') IS NOT NULL),
      (SELECT MAX(COALESCE(p.horario_pouso, j.horario_pouso)) FROM jornadas_voo j
      LEFT JOIN pernas_jornada_voo p ON p.jornada_id = COALESCE(j.jornada_principal_id, j.id)
      WHERE j.solicitacao_id = s.id AND COALESCE(p.horario_pouso, j.horario_pouso) IS NOT NULL),
      (SELECT MAX(j.horario_pouso) FROM jornadas_voo j WHERE j.solicitacao_id = s.id)) AS horario_pouso_real,
    COALESCE((SELECT CAST(ROUND(SUM(voo.tempo_voo) * 60) AS INTEGER) FROM (
      SELECT DISTINCT l.id, l.tempo_voo FROM pernas_jornada_voo p
      JOIN jornadas_voo j ON j.id = p.jornada_id JOIN lancamentos_diario_bordo l ON l.id = p.lancamento_diario_id
      WHERE j.solicitacao_id = s.id AND date(l.data_registro) = date(s.data_agendada) AND l.tempo_voo IS NOT NULL) voo),
    (SELECT CAST(ROUND(SUM((julianday(voo.horario_pouso) - julianday(voo.horario_dep)) * 1440)) AS INTEGER)
      FROM (SELECT DISTINCT p.id, p.horario_dep, p.horario_pouso FROM jornadas_voo j
        JOIN pernas_jornada_voo p ON p.jornada_id = COALESCE(j.jornada_principal_id, j.id)
        WHERE j.solicitacao_id = s.id AND p.horario_dep IS NOT NULL AND p.horario_pouso IS NOT NULL) voo)) AS tempo_voo_minutos
    FROM solicitacoes_reserva_voo s
    LEFT JOIN aeronave a ON a.id = s.aeronave_id LEFT JOIN cliente c ON c.id = s.cliente_id
    LEFT JOIN hold_socios hs ON hs.id = s.socio_id LEFT JOIN tripulacao t ON t.id = s.piloto_id
    LEFT JOIN cliente ce ON ce.id = s.cliente_emprestimo_id LEFT JOIN hold_socios hs2 ON hs2.id = s.socio_emprestimo_id
    LEFT JOIN tripulacao_freelancer tf ON tf.id = s.piloto_id
    WHERE s.cliente_id = ?1 OR s.socio_id = ?2 ORDER BY s.criado_em DESC`).bind(user?.cliente_id, user?.socio_id).all<Record<string, unknown>>()
  return c.json(result.results.map(row => ({
    ...row,
    mensagem_confirmacao: portalConfirmationMessage(row),
    passageiros: parseNomesPassageiros(row.passageiros_json),
  })))
})

portalRoutes.post('/api/portal/solicitacoes', async c => {
  const user = await portalSession(c)
  const clientId = user ? await portalClientId(c, user) : null
  if (!user?.cliente_id && !user?.socio_id) return c.json({ error: 'cotista_nao_vinculado' }, 409)
  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  if (!body || !body.aeronave_id || !body.origem || !body.destino || !body.data_agendada) return c.json({ error: 'campos_obrigatorios_ausentes' }, 400)
  const dataAgendada = String(body.data_agendada).trim()
  const hoje = new Date().toISOString().slice(0, 10)
  if (!portalValidIsoDate(dataAgendada) || dataAgendada < hoje) return c.json({ error: 'data_agendada_invalida' }, 400)
  const horarioPrevisto = body.horario_previsto_agendamento ? normalizarHorarioAgendamento(dataAgendada, body.horario_previsto_agendamento) : null
  if (body.horario_previsto_agendamento && !horarioPrevisto) return c.json({ error: 'horario_previsto_invalido' }, 400)
  const diasDuracao = body.dias_duracao == null ? 1 : Number(body.dias_duracao)
  const numeroPassageiros = body.numero_passageiros == null ? 1 : Number(body.numero_passageiros)
  if (!Number.isInteger(diasDuracao) || diasDuracao < 1 || diasDuracao > MAX_RESERVATION_DAYS) return c.json({ error: 'dias_duracao_invalido' }, 400)
  if (!Number.isInteger(numeroPassageiros) || numeroPassageiros < 1 || numeroPassageiros > MAX_RESERVATION_PASSENGERS) return c.json({ error: 'numero_passageiros_invalido' }, 400)
  // Nomes de passageiros (opcional): quando preenchidos, são validados e
  // persistidos em passageiros_json para alimentar o peso e balanceamento.
  const listaPassageiros = validarPassageirosAgendamento(body.passageiros ?? [], numeroPassageiros)
  if (!listaPassageiros.ok) return c.json({ error: listaPassageiros.error }, 400)
  // Voo de empréstimo: quem usa a aeronave emprestada (cliente ou sócio/holding).
  // Aceita voo_emprestado (sim/nao) e, por compatibilidade, os campos do
  // agendamento interno (cliente_emprestimo_id / socio_emprestimo_id) e os
  // tomadores do diário de bordo (cliente_tomador_emprestimo_id etc.).
  const vooEmprestadoBruto = String(body.voo_emprestado || 'nao').trim().toLowerCase()
  const clienteEmprestimoId = String(body.cliente_emprestimo_id || body.cliente_tomador_emprestimo_id || '').trim() || null
  const socioEmprestimoId = String(body.socio_emprestimo_id || body.socio_tomador_emprestimo_id || '').trim() || null
  if (clienteEmprestimoId && socioEmprestimoId) return c.json({ error: 'selecione_apenas_um_cedente' }, 400)
  const querEmprestimo = vooEmprestadoBruto === 'sim' || vooEmprestadoBruto === '1' || vooEmprestadoBruto === 'true'
  if (querEmprestimo && !clienteEmprestimoId && !socioEmprestimoId) return c.json({ error: 'tomador_emprestimo_obrigatorio' }, 400)
  const vooEmprestado = clienteEmprestimoId || socioEmprestimoId ? 'sim' : 'nao'
  if (clienteEmprestimoId && clienteEmprestimoId === (clientId || user?.cliente_id || '')) return c.json({ error: 'cedente_deve_ser_diferente_do_titular' }, 400)
  if (socioEmprestimoId && socioEmprestimoId === (user?.socio_id || '')) return c.json({ error: 'cedente_deve_ser_diferente_do_titular' }, 400)
  if (clienteEmprestimoId) {
    const cedente = await c.env.SHARE_DB.prepare('SELECT id FROM cliente WHERE id = ?1').bind(clienteEmprestimoId).first<{ id: string }>()
    if (!cedente) return c.json({ error: 'cliente_emprestimo_nao_encontrado' }, 400)
  }
  if (socioEmprestimoId) {
    const cedente = await c.env.SHARE_DB.prepare('SELECT id FROM hold_socios WHERE id = ?1').bind(socioEmprestimoId).first<{ id: string }>()
    if (!cedente) return c.json({ error: 'socio_emprestimo_nao_encontrado' }, 400)
  }
  const dataFim = portalReservationEnd(dataAgendada, diasDuracao)
  const aircraft = await c.env.SHARE_DB.prepare("SELECT DISTINCT a.id, a.status FROM aeronave a JOIN cotista_aeronave ca ON ca.aeronave_id = a.id WHERE a.id = ?1 AND lower(a.status) = 'ativa' AND (ca.cliente_id = ?2 OR ca.socio_id = ?3)").bind(String(body.aeronave_id), user?.cliente_id, user?.socio_id).first<{ id: string; status: string }>()
  if (!aircraft) return c.json({ error: 'aeronave_indisponivel' }, 409)
  const id = crypto.randomUUID()
  const parametrosDuplicidade: ReservaDuplicadaParametros = [id, aircraft.id, clientId, user?.socio_id || null, dataAgendada, diasDuracao]
  const duplicada = await buscarReservaDuplicada(c.env.SHARE_DB, parametrosDuplicidade)
  if (duplicada) return c.json(respostaReservaDuplicada(duplicada), 409)
  const conflict = await c.env.SHARE_DB.prepare("SELECT id FROM solicitacoes_reserva_voo WHERE aeronave_id = ?1 AND excluida_em IS NULL AND lower(trim(COALESCE(status, ''))) IN ('pendente', 'aprovada', 'acionado', 'decolado', 'em_voo', 'em_solo') AND date(data_agendada) <= date(?2) AND date(data_agendada, '+' || (COALESCE(dias_duracao, 1) - 1) || ' days') >= date(?3) LIMIT 1").bind(aircraft.id, dataFim, dataAgendada).first<{ id: string }>()
  if (conflict) return c.json({ error: 'aeronave_indisponivel_no_periodo' }, 409)
  const gravacao = await c.env.SHARE_DB.prepare(`INSERT INTO solicitacoes_reserva_voo (id, cliente_id, socio_id, cliente_emprestimo_id, socio_emprestimo_id, aeronave_id, voo_emprestado, origem, destino, data_agendada, horario_previsto_agendamento, dias_duracao, numero_passageiros, passageiros_json, status, observacoes, criado_em, atualizado_em) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendente', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP WHERE NOT EXISTS (${RESERVA_DUPLICADA_SQL})`).bind(id, clientId, user?.socio_id || null, clienteEmprestimoId, socioEmprestimoId, String(body.aeronave_id), vooEmprestado, String(body.origem), String(body.destino), dataAgendada, horarioPrevisto, diasDuracao, numeroPassageiros, JSON.stringify(listaPassageiros.nomes), body.observacoes ? String(body.observacoes) : null, ...parametrosDuplicidade).run()
  if (!gravacao.meta.changes) {
    const conflito = await buscarReservaDuplicada(c.env.SHARE_DB, parametrosDuplicidade)
    return c.json(conflito ? respostaReservaDuplicada(conflito) : { error: 'reserva_duplicada_cotista' }, 409)
  }
  const row = await c.env.SHARE_DB.prepare("SELECT s.*, c.razao_social AS cliente_razao_social, a.matricula_registro, a.fabricante, a.modelo FROM solicitacoes_reserva_voo s LEFT JOIN cliente c ON c.id = s.cliente_id LEFT JOIN aeronave a ON a.id = s.aeronave_id WHERE s.id = ?1").bind(id).first<Record<string, unknown>>()
  let notificationSent = true
  try {
    await portalTelegram(c, portalTelegramText(row || { ...body, id }, user?.nome_exibicao || 'Cliente'))
  } catch (error) {
    notificationSent = false
    log.error('[portal] telegram notification failed after saving request', error)
  }
  return c.json({ success: true, solicitacao_id: id, notification_sent: notificationSent, message: 'Solicitação enviada com sucesso. Aguarde a confirmação da coordenação.' }, 201)
})
