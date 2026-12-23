import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { checkRateLimit } from '../../lib/cache'
import { getAuthenticatedUserId } from '../../lib/auth'
import { mapearPayloadPln, textoIcao, type SigmaIdentity } from './mapper'
import { validarFormulario } from './validacao'
import { textoDla, classificarResposta, tituloMensagem } from './dla'
import type { FormularioIcao } from './tipos'
import { assertSigmaConfigured, assertSigmaLoginConfigured, SigmaError, sigmaLogin, sigmaRequest } from './sigma-client'

type Env = {
  SHARE_DB: D1Database; CACHE_KV: KVNamespace; RATE_LIMITER: DurableObjectNamespace
  SUPABASE_URL?: string; SUPABASE_ANON_KEY?: string; SUPABASE_SERVICE_ROLE_KEY?: string; VITE_SUPABASE_PUBLISHABLE_KEY?: string
  SIGMA_USUARIO_KEY?: string; SIGMA_SENHA_KEY?: string; SIGMA_AFTN_SENDER?: string; PLN_ENVIO_HABILITADO?: string
}
type Variables = { plnUserId: string }
export const plnRoutes = new Hono<{ Bindings: Env; Variables: Variables }>()
const CACHE_PREFIX = 'pln:sigma:session:v1:'
const VALIDATION_TTL_SECONDS = 15 * 60
const noStore = (c: any) => { c.header('Cache-Control', 'no-store'); c.header('Pragma', 'no-cache') }

plnRoutes.use('/pln/*', bodyLimit({ maxSize: 32_768, onError: c => c.json({ erro: 'requisicao_muito_grande' }, 413) }))
plnRoutes.use('/pln/*', async (c, next) => {
  noStore(c)
  const userId = await getAuthenticatedUserId(c as any)
  if (!userId) return c.json({ erro: 'nao_autorizado' }, 401)
  c.set('plnUserId', userId)
  await next()
})

async function limit(c: any, operation: 'conectar' | 'desconectar' | 'validar' | 'enviar', max: number) {
  try {
    if (await checkRateLimit(c, `pln:${operation}:${c.get('plnUserId')}`, max)) return true
    c.header('Retry-After', '60')
    return false
  } catch { return null }
}
function hasCredentials(env: Env) { return Boolean(env.SIGMA_USUARIO_KEY?.trim() && env.SIGMA_SENHA_KEY) }
async function sessionCacheKey(env: Env) {
  return `${CACHE_PREFIX}${await digest(env.SIGMA_USUARIO_KEY?.trim() ?? '')}`
}
function mask(value: string | undefined) {
  const s = value?.trim() ?? ''
  if (!s) return null
  if (s.length < 3) return `${s[0] ?? ''}•••`
  return `${s[0]}${'•'.repeat(Math.min(8, s.length - 2))}${s.slice(-1)}`
}
async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}
function formBody(value: unknown): FormularioIcao | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const fields = ['identificacao','regraVoo','tipoVoo','numeroAeronaves','tipoAeronave','esteira','equipamento','adep','dataVoo','eobt','velocidade','nivel','rota','ades','eet','alternado1','alternado2','outrasInformacoes','autonomia','pessoasABordo','radioEmergencia','sobrevivencia','coletes','botes','corAeronave','observacoes','piloto']
  if (fields.some(key => typeof v[key] !== 'string')) return null
  const crewCodeFields = ['pilotoAnacCode', 'copilotoAnacCode']
  if (crewCodeFields.some(key => v[key] !== undefined && typeof v[key] !== 'string')) return null
  return {
    ...Object.fromEntries(fields.map(key => [key, v[key]])),
    pilotoAnacCode: typeof v.pilotoAnacCode === 'string' ? v.pilotoAnacCode : '',
    copilotoAnacCode: typeof v.copilotoAnacCode === 'string' ? v.copilotoAnacCode : '',
  } as unknown as FormularioIcao
}
async function cachedToken(c: any): Promise<string> {
  const env = c.env as Env
  assertSigmaLoginConfigured()
  if (!hasCredentials(env)) throw new SigmaError('SIGMA_CREDENCIAIS_DO_WORKER_NAO_CONFIGURADAS', 503)
  const cacheKey = await sessionCacheKey(env)
  const cached = await env.CACHE_KV.get(cacheKey)
  if (cached) return cached
  const token = await sigmaLogin(env.SIGMA_USUARIO_KEY!.trim(), env.SIGMA_SENHA_KEY!)
  await env.CACHE_KV.put(cacheKey, token, { expirationTtl: 240 })
  return token
}
async function callWithSession<T>(c: any, name: 'getUserDetails' | 'getAftnAddress' | 'validateMessage' | 'sendMessage', body?: unknown): Promise<T> {
  const env = c.env as Env
  const cacheKey = await sessionCacheKey(env)
  let token = await cachedToken(c)
  try { return await sigmaRequest<T>(name, token, body) }
  catch (error) {
    if (!(error instanceof SigmaError) || error.code !== 'SIGMA_SESSAO_EXPIRADA' || (name !== 'getUserDetails' && name !== 'getAftnAddress')) throw error
    await env.CACHE_KV.delete(cacheKey)
    token = await cachedToken(c)
    return await sigmaRequest<T>(name, token, body)
  }
}
function safeError(error: unknown) {
  if (error instanceof SigmaError) return { erro: error.code, status: error.status, detalhe: error.details, sigmaStatus: error.sigmaStatus }
  return { erro: 'PLN_INDISPONIVEL', status: 503 }
}

function sigmaOperacoesConfiguradas(): boolean {
  try { assertSigmaConfigured(); return true } catch { return false }
}

plnRoutes.get('/pln/credenciais', c => {
  const cadastrado = hasCredentials(c.env)
  const integracaoConfigurada = sigmaOperacoesConfiguradas()
  const envioHabilitado = cadastrado && integracaoConfigurada && c.env.PLN_ENVIO_HABILITADO !== 'false'
  return c.json({
    cadastrado, usuarioMascarado: mask(c.env.SIGMA_USUARIO_KEY), atualizadoEm: null, origem: 'worker_secret',
    integracaoConfigurada, envioHabilitado,
    motivoIndisponibilidade: !cadastrado ? 'SIGMA_CREDENCIAIS_DO_WORKER_NAO_CONFIGURADAS'
      : !integracaoConfigurada ? 'SIGMA_ENDPOINTS_TODO'
        : c.env.PLN_ENVIO_HABILITADO === 'false' ? 'envio_pln_desabilitado' : null,
  })
})

plnRoutes.post('/pln/conectar', async c => {
  const allowed = await limit(c, 'conectar', 5)
  if (allowed === false) return c.json({ erro: 'limite_de_conexoes_excedido' }, 429)
  if (allowed === null) return c.json({ erro: 'rate_limit_indisponivel' }, 503)
  try {
    await cachedToken(c)
    return c.json({ conectado: true })
  } catch (error) {
    const e = safeError(error)
    return c.json({ erro: e.erro, detalhe: e.detalhe, sigmaStatus: e.sigmaStatus }, e.status as any)
  }
})

plnRoutes.post('/pln/desconectar', async c => {
  const allowed = await limit(c, 'desconectar', 5)
  if (allowed === false) return c.json({ erro: 'limite_de_desconexoes_excedido' }, 429)
  if (allowed === null) return c.json({ erro: 'rate_limit_indisponivel' }, 503)
  try {
    await c.env.CACHE_KV.delete(await sessionCacheKey(c.env))
    return c.json({ desconectado: true })
  } catch (error) {
    const e = safeError(error)
    return c.json({ erro: e.erro, detalhe: e.detalhe, sigmaStatus: e.sigmaStatus }, e.status as any)
  }
})

plnRoutes.post('/pln/validar', async c => {
  const allowed = await limit(c, 'validar', 10)
  if (allowed === false) return c.json({ erro: 'limite_de_validacoes_excedido' }, 429)
  if (allowed === null) return c.json({ erro: 'rate_limit_indisponivel' }, 503)
  if (!c.req.header('content-type')?.toLowerCase().includes('application/json')) return c.json({ erro: 'json_obrigatorio' }, 415)
  const body = await c.req.json<any>().catch(() => null)
  const formulario = formBody(body?.formulario)
  if (!formulario) return c.json({ erro: 'formulario_invalido' }, 400)
  const confirmacoes = body?.confirmacoes && typeof body.confirmacoes === 'object' ? body.confirmacoes : {}
  if (confirmacoes.awareDcerta !== undefined && typeof confirmacoes.awareDcerta !== 'boolean') return c.json({ erro: 'confirmacao_invalida' }, 400)
  try { assertSigmaConfigured() } catch (error) { const e = safeError(error); return c.json({ erro: e.erro, detalhe: e.detalhe, sigmaStatus: e.sigmaStatus }, e.status as any) }
  const erros = validarFormulario(formulario)
  if (erros.length) {
    const userId = c.get('plnUserId')
    const formHash = await digest(formulario)
    await audit(c, userId, formHash, formulario, { erros }, 'INVALID', null)
    await registrarMensagem(c, userId, 'REJEICAO', null, null, null, erros.map(item => `${item.campo}: ${item.mensagem}`).join('\n'))
    return c.json({ erro: 'formulario_invalido', status: 'INVALID', erros, warnings: [], submitButtonEnabled: false }, 422)
  }
  try {
    const identity = parseSigmaIdentity(body?.identidade, c.env.SIGMA_AFTN_SENDER)
    const awareDcerta = confirmacoes.awareDcerta === true
    const payload = mapearPayloadPln(formulario, identity, awareDcerta)
    const result = await callWithSession<any>(c, 'validateMessage', payload)
    // TODO DevTools: normalizar status/warnings/notificationMessages/draftId/compliance do JSON real.
    const status = result?.status
    if (status !== 'SUCCESS' && status !== 'WARNING') return c.json({ erro: 'SIGMA_RESPOSTA_VALIDACAO_NAO_RECONHECIDA' }, 502)
    const draftId = typeof result.draftId === 'number' && Number.isFinite(result.draftId)
      ? result.draftId
      : typeof result.draftId === 'string' && result.draftId.trim()
        ? result.draftId.trim()
        : null
    const payloadParaEnvio = { ...payload, draftId }
    const payloadHash = await digest(payloadParaEnvio)
    const userId = c.get('plnUserId')
    await c.env.SHARE_DB.prepare(`INSERT INTO pln_validacoes (user_id,payload_hash,form_hash,payload_json,status,expires_at,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(user_id,payload_hash) DO UPDATE SET form_hash=excluded.form_hash,payload_json=excluded.payload_json,status=excluded.status,expires_at=excluded.expires_at,created_at=excluded.created_at`)
      .bind(userId, payloadHash, await digest({ formulario, awareDcerta }), JSON.stringify(payloadParaEnvio), status, Date.now() + VALIDATION_TTL_SECONDS * 1000, new Date().toISOString()).run()
    await audit(c, userId, payloadHash, payloadParaEnvio, result, 'VALIDADO', null)
    const tipoValidacao = classificarResposta(status, result.notificationMessages)
    const textoValidacao = [
      `Status SIGMA: ${status}`,
      ...(Array.isArray(result.notificationMessages) ? result.notificationMessages.map((item: unknown) => typeof item === 'string' ? item : JSON.stringify(item)) : []),
      ...(Array.isArray(result.warnings) ? result.warnings.map((item: unknown) => `Aviso: ${typeof item === 'string' ? item : JSON.stringify(item)}`) : []),
      `Texto ICAO validado:\n${textoIcao(formulario, identity)}`,
    ].join('\n')
    await registrarMensagem(c, userId, tipoValidacao === 'OUTRO' ? 'VALIDACAO' : tipoValidacao, payloadHash, null, null, textoValidacao)
    return c.json({ status, warnings: Array.isArray(result.warnings) ? result.warnings : [], notificationMessages: Array.isArray(result.notificationMessages) ? result.notificationMessages.map((item: unknown) => typeof item === 'string' ? item : JSON.stringify(item)) : [], showComplianceModal: Boolean(result.showComplianceModal), currentField18: result.currentField18 ?? payload.icaoMessage.otherInfo, draftId, submitButtonEnabled: true, payloadHash, textoIcao: textoIcao(formulario, identity) })
  } catch (error) { const e = safeError(error); return c.json({ erro: e.erro, detalhe: e.detalhe, sigmaStatus: e.sigmaStatus }, e.status as any) }
})

plnRoutes.post('/pln/enviar', async c => {
  if (c.env.PLN_ENVIO_HABILITADO === 'false') return c.json({ erro: 'envio_pln_desabilitado' }, 403)
  try { assertSigmaConfigured() } catch (error) { const e = safeError(error); return c.json({ erro: e.erro, detalhe: e.detalhe, sigmaStatus: e.sigmaStatus }, e.status as any) }
  const allowed = await limit(c, 'enviar', 3)
  if (allowed === false) return c.json({ erro: 'limite_de_envios_excedido' }, 429)
  if (allowed === null) return c.json({ erro: 'rate_limit_indisponivel' }, 503)
  if (!c.req.header('content-type')?.toLowerCase().includes('application/json')) return c.json({ erro: 'json_obrigatorio' }, 415)
  const body = await c.req.json<any>().catch(() => null)
  const formulario = formBody(body?.formulario)
  const confirmacoes = body?.confirmacoes
  if (!formulario || !/^[a-f0-9]{64}$/.test(String(body?.payloadHash ?? '')) || !confirmacoes || typeof confirmacoes.awareDcerta !== 'boolean' || confirmacoes.revisadoPeloPiloto !== true) return c.json({ erro: 'confirmacao_ou_dados_invalidos' }, 400)
  const erros = validarFormulario(formulario)
  if (erros.length) return c.json({ erro: 'formulario_invalido', erros }, 422)
  const userId = c.get('plnUserId')
  const payloadHash = String(body.payloadHash)
  const formHash = await digest({ formulario, awareDcerta: confirmacoes.awareDcerta })
  const existing = await c.env.SHARE_DB.prepare('SELECT message_id FROM pln_envios WHERE user_id=?1 AND payload_hash=?2 LIMIT 1').bind(userId, payloadHash).first<{ message_id: string | null }>()
  if (existing?.message_id) return c.json({ erro: 'plano_ja_enviado', messageId: existing.message_id }, 409)
  if (existing) return c.json({ erro: 'envio_previamente_iniciado_sem_confirmacao_do_protocolo', messageId: null }, 409)
  const validation = await c.env.SHARE_DB.prepare('SELECT payload_json,status,form_hash,expires_at FROM pln_validacoes WHERE user_id=?1 AND payload_hash=?2 LIMIT 1').bind(userId, payloadHash).first<{ payload_json: string; status: string; form_hash: string; expires_at: number }>()
  if (!validation || validation.expires_at < Date.now() || validation.form_hash !== formHash || !['SUCCESS','WARNING'].includes(validation.status)) return c.json({ erro: 'validacao_ausente_expirada_ou_formulario_alterado' }, 409)
  let payload: unknown
  try { payload = JSON.parse(validation.payload_json) } catch { return c.json({ erro: 'payload_validado_corrompido' }, 409) }
  if (await digest(payload) !== payloadHash) return c.json({ erro: 'hash_do_payload_validado_nao_corresponde' }, 409)
  if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).awareDcerta !== confirmacoes.awareDcerta) return c.json({ erro: 'confirmacao_aware_dcerta_divergente_da_validacao' }, 409)
  const claimed = await c.env.SHARE_DB.prepare("INSERT OR IGNORE INTO pln_envios (user_id,payload_hash,status,created_at) VALUES (?1,?2,'ENVIANDO',?3)").bind(userId, payloadHash, new Date().toISOString()).run()
  if (!(claimed.meta?.changes)) return c.json({ erro: 'envio_concorrente_ou_ja_realizado' }, 409)
  try {
    // IMPORTANTE: no retry automático nesta chamada. Em timeout, o protocolo precisa ser conciliado manualmente.
    const response = await callWithSession<any>(c, 'sendMessage', payload)
    const messageId = typeof response?.messageId === 'string' && response.messageId ? response.messageId : null
    if (!messageId) {
      await c.env.SHARE_DB.prepare("UPDATE pln_envios SET status='RESULTADO_INCERTO' WHERE user_id=?1 AND payload_hash=?2").bind(userId, payloadHash).run()
      await audit(c, userId, payloadHash, payload, { erro: 'SIGMA_RESPOSTA_ENVIO_SEM_MESSAGE_ID' }, 'RESULTADO_INCERTO', null)
      return c.json({ erro: 'SIGMA_RESPOSTA_ENVIO_SEM_MESSAGE_ID', resposta: response, protocoloIncerto: true }, 502)
    }
    await c.env.SHARE_DB.prepare("UPDATE pln_envios SET status='ENVIADO',message_id=?3 WHERE user_id=?1 AND payload_hash=?2").bind(userId, payloadHash, messageId).run()
    await audit(c, userId, payloadHash, payload, response, 'ENVIADO', messageId)
    const textoEnvio = [
      `Protocolo PLN: ${messageId}`,
      ...(Array.isArray(response.notificationMessages) ? response.notificationMessages.map((item: unknown) => typeof item === 'string' ? item : JSON.stringify(item)) : []),
    ].join('\n')
    await registrarMensagem(c, userId, 'ENVIO', payloadHash, messageId, null, textoEnvio)
    return c.json({ messageId, notificationMessages: Array.isArray(response.notificationMessages) ? response.notificationMessages : [] })
  } catch (error) {
    await c.env.SHARE_DB.prepare("UPDATE pln_envios SET status='RESULTADO_INCERTO' WHERE user_id=?1 AND payload_hash=?2").bind(userId, payloadHash).run().catch(() => undefined)
    await audit(c, userId, payloadHash, payload, { erro: 'resultado_indeterminado' }, 'RESULTADO_INCERTO', null).catch(() => undefined)
    await registrarMensagem(c, userId, 'REJEICAO', payloadHash, null, null, 'O envio ao PLN não foi confirmado. O protocolo ficou incerto e precisa ser conciliado no SIGMA antes de reenviar.').catch(() => undefined)
    const e = safeError(error)
    return c.json({ erro: e.erro, detalhe: e.detalhe, sigmaStatus: e.sigmaStatus, protocoloIncerto: true }, e.status as any)
  }
})

plnRoutes.get('/pln/historico', async c => {
  const rows = await c.env.SHARE_DB.prepare('SELECT payload_hash,status,message_id,created_at FROM pln_envios WHERE user_id=?1 ORDER BY created_at DESC LIMIT 50').bind(c.get('plnUserId')).all<{ payload_hash: string; status: string; message_id: string | null; created_at: string }>()
  return c.json({ envios: rows.results ?? [] })
})

async function registrarMensagem(c: any, userId: string, tipo: string, payloadHash: string | null, messageId: string | null, planoId: string | null, texto: string) {
  await c.env.SHARE_DB.prepare('INSERT INTO pln_mensagens (id,user_id,tipo,titulo,texto,payload_hash,message_id,plano_id,status,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)')
    .bind(crypto.randomUUID(), userId, tipo, tituloMensagem(tipo), texto, payloadHash, messageId, planoId, 'NAO_LIDA', new Date().toISOString()).run()
}

plnRoutes.get('/pln/mensagens', async c => {
  const userId = c.get('plnUserId')
  const rows = await c.env.SHARE_DB.prepare('SELECT id,tipo,titulo,texto,payload_hash,message_id,plano_id,status,lida_em,created_at FROM pln_mensagens WHERE user_id=?1 ORDER BY created_at DESC LIMIT 100').bind(userId).all<any>()
  const mensagens = rows.results ?? []
  const naoLidas = mensagens.filter((item: any) => item.status === 'NAO_LIDA').length
  return c.json({ mensagens, naoLidas })
})

plnRoutes.post('/pln/mensagens/:id/ler', async c => {
  const userId = c.get('plnUserId')
  const id = c.req.param('id')
  const result = await c.env.SHARE_DB.prepare("UPDATE pln_mensagens SET status='LIDA',lida_em=?2 WHERE id=?1 AND user_id=?3").bind(id, new Date().toISOString(), userId).run()
  if (!result.meta?.changes) return c.json({ erro: 'mensagem_nao_encontrada' }, 404)
  return c.json({ ok: true })
})

plnRoutes.post('/pln/mensagens/:id/dla', async c => {
  const userId = c.get('plnUserId')
  const id = c.req.param('id')
  const body = await c.req.json<any>().catch(() => null)
  const motivo = typeof body?.motivo === 'string' ? body.motivo.trim().slice(0, 500) : ''
  const mensagem = await c.env.SHARE_DB.prepare('SELECT id,tipo,payload_hash,message_id,plano_id FROM pln_mensagens WHERE id=?1 AND user_id=?2 LIMIT 1').bind(id, userId).first<any>()
  if (!mensagem) return c.json({ erro: 'mensagem_nao_encontrada' }, 404)
  if (!['APROVACAO', 'ENVIO'].includes(mensagem.tipo)) return c.json({ erro: 'dla_requer_plano_aprovado' }, 422)
  let formulario: FormularioIcao | null = null
  if (mensagem.payload_hash) {
    const validacao = await c.env.SHARE_DB.prepare('SELECT payload_json FROM pln_validacoes WHERE user_id=?1 AND payload_hash=?2 LIMIT 1').bind(userId, mensagem.payload_hash).first<{ payload_json: string }>()
    if (validacao?.payload_json) {
      try {
        const payload = JSON.parse(validacao.payload_json) as any
        const f = payload?.icaoMessage ?? {}
        formulario = {
          identificacao: String(f.indicative ?? ''), regraVoo: String(f.flightRule ?? 'V'), tipoVoo: String(f.flightType ?? 'G'), numeroAeronaves: String(f.number ?? 1),
          tipoAeronave: String(f.aircraftType ?? ''), esteira: String(f.wakeTurbulence ?? ''), equipamento: String(f.navCom ?? ''),
          adep: String(f.adep ?? ''), dataVoo: '', eobt: String(f.eobt ?? ''), velocidade: String(f.cruiseSpeed ?? ''), nivel: String(f.flightLevel ?? ''),
          rota: String(f.route ?? ''), ades: String(f.ades ?? ''), eet: String(f.eet ?? ''), alternado1: String(f.firstAltn ?? ''),
          alternado2: String(f.secondAltn ?? ''), outrasInformacoes: String(f.otherInfo ?? ''), autonomia: '', pessoasABordo: '',
          radioEmergencia: '', sobrevivencia: '', coletes: '', botes: '', corAeronave: '', observacoes: '', piloto: '',
        } as FormularioIcao
      } catch { formulario = null }
    }
  }
  const planoId = typeof body?.planoId === 'string' && body.planoId.trim() ? body.planoId.trim() : (mensagem.plano_id ?? null)
  if (!formulario && planoId) {
    const plano = await c.env.SHARE_DB.prepare('SELECT payload_json FROM planos_voo WHERE id=?1 LIMIT 1').bind(planoId).first<{ payload_json: string }>()
    if (plano?.payload_json) {
      try {
        const salvo = JSON.parse(plano.payload_json) as any
        if (salvo?.created_by && salvo.created_by !== userId) return c.json({ erro: 'plano_nao_autorizado' }, 403)
        formulario = (salvo?.form ?? null) as FormularioIcao | null
      } catch { formulario = null }
    }
  }
  if (!formulario) return c.json({ erro: 'plano_original_nao_encontrado' }, 422)
  const texto = textoDla(formulario)
  const dlaId = crypto.randomUUID()
  const agora = new Date().toISOString()
  await c.env.SHARE_DB.prepare('INSERT INTO pln_dlas (id,user_id,plano_id,mensagem_id,payload_hash,protocolo,texto_dla,status,motivo,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)')
    .bind(dlaId, userId, planoId, id, mensagem.payload_hash ?? null, mensagem.message_id ?? null, texto, 'RASCUNHO', motivo || null, agora, agora).run()
  return c.json({ dla: { id: dlaId, texto_dla: texto, status: 'RASCUNHO', protocolo: mensagem.message_id ?? null, criado_em: agora } }, 201)
})

plnRoutes.get('/pln/dlas', async c => {
  const userId = c.get('plnUserId')
  const rows = await c.env.SHARE_DB.prepare('SELECT id,plano_id,mensagem_id,payload_hash,protocolo,texto_dla,status,motivo,created_at,updated_at FROM pln_dlas WHERE user_id=?1 ORDER BY created_at DESC LIMIT 50').bind(userId).all<any>()
  return c.json({ dlas: rows.results ?? [] })
})

plnRoutes.get('/pln/historico-detalhado', async c => {
  const userId = c.get('plnUserId')
  const rows = await c.env.SHARE_DB.prepare('SELECT id,payload_hash,status,message_id,timestamp,resposta_json FROM pln_auditoria WHERE user_id=?1 ORDER BY timestamp DESC LIMIT 50').bind(userId).all<any>()
  const itens = (rows.results ?? []).map((row: any) => {
    let resposta: unknown = null
    try { resposta = JSON.parse(row.resposta_json) } catch { resposta = null }
    const mensagens = resposta && typeof resposta === 'object' ? (resposta as any).notificationMessages : undefined
    const tipo = row.status === 'ENVIADO' ? 'ENVIO' : row.status === 'VALIDADO' ? classificarResposta((resposta as any)?.status, mensagens) : 'OUTRO'
    return { id: row.id, payload_hash: row.payload_hash, status: row.status, message_id: row.message_id, timestamp: row.timestamp, tipo, resposta }
  })
  return c.json({ historico: itens })
})

function parseSigmaIdentity(value: unknown, aftnSender: string | undefined): SigmaIdentity {
  const identity = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const filledBy = typeof identity.filledBy === 'string' ? identity.filledBy.trim() : ''
  const anacCode = typeof identity.anacCode === 'string' ? identity.anacCode.trim() : ''
  const phoneNumber = typeof identity.phoneNumber === 'string' ? identity.phoneNumber.trim() : ''
  if (!filledBy || !anacCode || !phoneNumber) throw new SigmaError('PERFIL_ASSINATURA_INCOMPLETO', 422)
  return { aftn: (aftnSender || 'SBSPSIGX').trim(), filledBy, anacCode, phoneNumber }
}
async function audit(c: any, userId: string, hash: string, payload: unknown, response: unknown, status: string, messageId: string | null) {
  await c.env.SHARE_DB.prepare('INSERT INTO pln_auditoria (id,user_id,payload_hash,payload_json,resposta_json,status,message_id,timestamp) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)')
    .bind(crypto.randomUUID(), userId, hash, JSON.stringify(payload), JSON.stringify(redactSensitive(response)), status, messageId, new Date().toISOString()).run()
}
function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !/(?:password|senha|token|cookie|authorization|secret|credential)/i.test(key))
    .map(([key, item]) => [key, redactSensitive(item)]))
}
