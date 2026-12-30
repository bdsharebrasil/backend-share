import { Hono, type Context } from 'hono'
import { requireFlightOperationAccess, requireShareInternal, extractSupabaseUserId } from '../lib/auth'
import { buscarPernaPlanejada, vincularPernaPlanejada } from '../lib/pernasPlanejadas'
import { validateWorkerSchema } from '../lib/schema'
import { uuid } from '../lib/strings'
import { sincronizarDiarioDaPerna, type ResultadoDiarioAutomatico } from '../lib/diarioAutomatico'
import { getAuthenticatedUserId } from '../lib/auth'
import { calcularMinutosJornada, jornadaExcedeIntegridade, LIMITES_SISTEMA_JORNADA, referenciaJornada, somarAcumuladosRegistrados } from '../lib/calculoJornada'
import { instanteUtc, limiteDiarioConfigurado } from '../lib/jornadaTempo'
import type { Env } from '../types/env'

type Bindings = Env & { JORNADA_LIMITE_DIARIO_MINUTOS?: string }
type Variables = Record<string, never>
export const jornadasRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()
/** Falha de sincronização não apaga horários já registrados; a API informa a
 * pendência e oferece sincronização retroativa no Diário do colaborador. */
async function sincronizarRascunhoSemPerderHorarios(
  db: D1Database, pernaId: string, userId: string | null,
): Promise<ResultadoDiarioAutomatico> {
  try { return await sincronizarDiarioDaPerna(db, pernaId, userId) }
  catch (e) {
    console.error('[jornada:diario-automatico]', e)
    return { status: 'dados_incompletos', detalhe: 'Horários registrados; o rascunho do Diário requer revisão. Abra o Diário e tente sincronizar.' }
  }
}


async function garantirTabelaJornadas(c: Context<{ Bindings: Bindings; Variables: Variables }>) {
  await validateWorkerSchema(c, [
    { table: 'jornadas_voo', columns: ['id', 'solicitacao_id', 'aeronave_id', 'data', 'horario_acionamento', 'horario_apresentacao', 'horario_decolagem', 'tripulante_id', 'funcao_tripulante', 'jornada_principal_id', 'status'] },
    { table: 'pernas_jornada_voo', columns: ['id', 'jornada_id', 'numero', 'origem', 'destino', 'horario_programado', 'horario_ac', 'horario_dep', 'horario_pouso', 'horario_corte', 'horario_ac_user_id', 'horario_dep_user_id', 'horario_pouso_user_id', 'horario_corte_user_id', 'passageiros', 'status'] },
  ])
}

function normalizarPernaJornada(perna: any) {
  return {
    ...perna,
    numero_passageiros: perna.numero_passageiros ?? (perna.passageiros == null ? 0 : Number(perna.passageiros)),
  }
}

function normalizarJornadaRegistro(jornada: any) {
  return {
    ...jornada,
    horario_dep: jornada.horario_dep ?? jornada.tempo_dep ?? null,
    horario_pouso: jornada.horario_pouso ?? jornada.horario_corte_inicio ?? null,
    horario_corte: jornada.horario_corte ?? jornada.horario_corte_final ?? null,
    pernas: Array.isArray(jornada.pernas) ? jornada.pernas.map(normalizarPernaJornada) : jornada.pernas,
  }
}
// Padrões operacionais herdados; não representam enquadramento legal universal.
const LIMITES_JORNADA = LIMITES_SISTEMA_JORNADA
const STATUS_JORNADA = ['em_solo', 'em_rota', 'pousado', 'encerrada'] as const

function normalizarNumeroPassageiros(valor: unknown): number | null {
  if (valor === undefined || valor === null || valor === '') return 0
  const numero = Number(valor)
  return Number.isInteger(numero) && numero >= 0 ? numero : null
}

function normalizarHorarioJornada(data: string, valor: unknown, referencia?: string | null): string | null {
  const texto = String(valor ?? '').trim()
  if (!texto) return null
  let instante: Date | null = null
  if (/^\d{4}-\d{2}-\d{2}T/.test(texto)) {
    const tempo = instanteUtc(texto)
    instante = tempo !== null ? new Date(tempo) : null
  } else if (/^\d{2}:\d{2}(?::\d{2})?$/.test(texto)) {
    const tempo = instanteUtc(`${data}T${texto.length === 5 ? `${texto}:00` : texto}Z`)
    instante = tempo !== null ? new Date(tempo) : null
  }
  if (!instante) return null
  const base = referencia ? new Date(referencia).getTime() : NaN
  if (Number.isFinite(base) && instante.getTime() < base && !/^\d{4}-\d{2}-\d{2}T/.test(texto)) {
    while (instante.getTime() < base) instante = new Date(instante.getTime() + 86_400_000)
  }
  if (Number.isFinite(base) && instante.getTime() < base) return null
  return instante.toISOString()
}

export function derivarHorarioApresentacao(acionamento: string): string | null {
  const instante = new Date(acionamento).getTime()
  return Number.isFinite(instante) ? new Date(instante - 30 * 60_000).toISOString() : null
}

function nivelAlertaJornada(minutos: number, limite: number): 'normal' | 'atencao' | 'critico' | 'excedido' {
  const pct = limite > 0 ? minutos / limite : 0
  return pct > 1 ? 'excedido' : pct >= 0.9 ? 'critico' : pct >= 0.75 ? 'atencao' : 'normal'
}

function minutosDaJornada(jornada: any, fimPrevisto?: string | null): number {
  return calcularMinutosJornada(jornada, fimPrevisto) ?? 0
}

async function sincronizarResumoJornada(db: D1Database, jornadaId: string) {
  const alvo = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(jornadaId).first<any>()
  if (!alvo) return []
  const raizId = alvo.jornada_principal_id || alvo.id
  const pernas = await db.prepare('SELECT * FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero').bind(raizId).all<any>()
  const registros = pernas.results || []
  const ultimaPerna = registros[registros.length - 1]
  const irmas = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1 OR jornada_principal_id = ?1').bind(raizId).all<any>()
  const atualizacoes = (irmas.results || []).map((item: any) => {
    const fase = ultimaPerna?.horario_pouso || ['em_solo', 'pousado'].includes(ultimaPerna?.status) ? 'em_solo'
      : ultimaPerna?.horario_dep || ultimaPerna?.status === 'em_voo' ? 'em_rota'
        : ultimaPerna?.horario_ac || item.horario_acionamento ? 'em_solo' : null
    const minutos = calcularMinutosJornada({ ...item, pernas: registros }, ultimaPerna?.horario_corte || undefined)
    return db.prepare(`UPDATE jornadas_voo SET horario_pouso = ?1, horario_corte = ?2, horario_decolagem = ?3,
        minutos_jornada = ?4, status = CASE WHEN status = 'encerrada' OR ?5 IS NULL THEN status ELSE ?5 END,
        atualizado_em = CURRENT_TIMESTAMP WHERE id = ?6`)
      .bind(ultimaPerna?.horario_pouso || null, ultimaPerna?.horario_corte || null,
        registros[0]?.horario_dep || null, minutos, fase, item.id)
  })
  if (atualizacoes.length) await db.batch(atualizacoes)
  return registros
}

async function acumuladoTripulante(db: D1Database, tripulanteId: string | null, data: string, referencia: string, ignorarId = '') {
  if (!tripulanteId) return { semana: 0, mes: 0, registros_incompletos: 1 }
  const registros = await db.prepare(`SELECT id, tripulante_id, jornada_principal_id, data, horario_apresentacao,
      horario_corte, minutos_pos_corte, minutos_jornada, status FROM jornadas_voo
    WHERE tripulante_id = ?1 AND status = 'encerrada'`).bind(tripulanteId).all<any>()
  return somarAcumuladosRegistrados(registros.results || [], data, referencia, ignorarId)
}

async function avaliarLimitesJornada(c: Context<{ Bindings: Bindings; Variables: Variables }>, jornada: any, fimPrevisto?: string | null) {
  const db = c.env.SHARE_DB
  const raizId = jornada.jornada_principal_id || jornada.id
  const minutos = minutosDaJornada(jornada, fimPrevisto)
  const referencia = referenciaJornada(jornada, fimPrevisto)
  const acumulado = await acumuladoTripulante(db, jornada.tripulante_id, jornada.data, referencia, jornada.id)
  const limiteDia = limiteDiarioConfigurado(jornada.limite_jornada_minutos, c.env.JORNADA_LIMITE_DIARIO_MINUTOS)
  const limiteSemana = Number(jornada.limite_semanal_minutos || LIMITES_JORNADA.semana)
  const limiteMes = Number(jornada.limite_mensal_minutos || LIMITES_JORNADA.mes)
  const semana = acumulado.semana + minutos
  const mes = acumulado.mes + minutos
  const pernasAbertas = await db.prepare("SELECT COUNT(*) AS total FROM pernas_jornada_voo WHERE jornada_id = ?1 AND status = 'em_voo'").bind(raizId).first<any>()
  const niveis = [nivelAlertaJornada(minutos, limiteDia), nivelAlertaJornada(semana, limiteSemana), nivelAlertaJornada(mes, limiteMes)]
  const ordem = ['normal', 'atencao', 'critico', 'excedido']
  return {
    jornada_id: jornada.id, tripulante_id: jornada.tripulante_id, data: jornada.data, minutos_jornada: minutos,
    limite_jornada_minutos: limiteDia, restante_minutos: limiteDia - minutos,
    nivel_alerta: niveis.reduce((maior, item) => (ordem.indexOf(item) > ordem.indexOf(maior) ? item : maior), 'normal'),
    semana: { minutos: semana, limite: limiteSemana, restante: limiteSemana - semana, nivel: niveis[1] },
    mes: { minutos: mes, limite: limiteMes, restante: limiteMes - mes, nivel: niveis[2] },
    pernas_abertas: Number(pernasAbertas?.total || 0),
    referencia_em: referencia,
    criterio_semanal: 'data da jornada e seis dias anteriores, em UTC',
    dados_incompletos: calcularMinutosJornada(jornada, fimPrevisto) === null || acumulado.registros_incompletos > 0
      || (jornada.status === 'encerrada' && !jornada.horario_corte && !jornada.pernas?.[jornada.pernas.length - 1]?.horario_corte),
    validacao_legal_completa: false,
  }
}

export function statusPerna(p: { horario_ac?: string | null; horario_corte?: string | null; horario_pouso?: string | null; horario_dep?: string | null }) {
  if (p.horario_corte) return 'cortado'
  if (p.horario_pouso) return 'em_solo'
  if (p.horario_dep) return 'em_voo'
  if (p.horario_ac) return 'acionado'
  return 'programada'
}

export function statusAgendamentoDaPerna(fase: string) {
  if (fase === 'cortado' || fase === 'em_solo' || fase === 'pousado') return 'em_solo'
  if (fase === 'em_voo') return 'decolado'
  if (fase === 'programada') return 'aprovada'
  return fase
}

export function determinarStatusAgendamentoVoo(statusAtual: string, faseAtual?: string | null) {
  const status = String(statusAtual || '').trim().toLowerCase()
  if (['encerrada', 'concluida', 'cancelada', 'reprovada', 'pendente'].includes(status)) return status
  const fase = String(faseAtual || '').trim().toLowerCase()
  if (fase === 'em_solo' || fase === 'pousado') return 'em_solo'
  if (fase === 'decolado' || ['em_voo', 'em_rota', 'em voo'].includes(fase)) return 'decolado'
  if (fase === 'acionado') return 'acionado'
  if (['em_voo', 'em_rota', 'em voo'].includes(status)) return 'decolado'
  return status
}

export function checklistPreVooConcluido(status: unknown) {
  return String(status || '').trim().toLowerCase() === 'concluido'
}

async function checklistDoAgendamentoConcluido(db: D1Database, agendamentoId: string) {
  const checklist = await db.prepare('SELECT status FROM checklists_pre_voo WHERE solicitacao_id = ?1 ORDER BY criado_em DESC LIMIT 1')
    .bind(agendamentoId).first<{ status: string | null }>()
  return checklistPreVooConcluido(checklist?.status)
}

export function agendamentoPermiteIniciarJornada(status: unknown) {
  const normalizado = String(status || '').trim().toLowerCase().replace(/\s+/g, '_')
  return ['aprovada', 'acionado', 'decolado', 'em_rota', 'em_voo', 'em_solo'].includes(normalizado)
}
export function agendamentoPermiteCompletarHorarios(status: unknown, fasePerna?: unknown) {
  const normalizado = String(status || '').trim().toLowerCase().replace(/\s+/g, '_')
  if (['encerrada', 'concluida', 'cancelada', 'reprovada', 'pendente'].includes(normalizado)) return false
  const fase = String(fasePerna || '').trim().toLowerCase().replace(/\s+/g, '_')
  if (normalizado === 'aprovada' && fase === 'programada') return true
  if (['acionado', 'decolado', 'em_rota', 'em_voo', 'em_solo', 'pousado'].includes(normalizado)) return true
  return ['acionado', 'em_voo', 'em_solo', 'pousado'].includes(fase)
}

async function sincronizarStatusAgendamentoVoo(db: D1Database, solicitacaoId: string) {
  const [agendamento, ultimaFase] = await Promise.all([
    db.prepare('SELECT status FROM solicitacoes_reserva_voo WHERE id = ?1').bind(solicitacaoId).first<{ status: string }>(),
    db.prepare(`SELECT CASE
        WHEN (CASE WHEN p.id IS NOT NULL THEN p.horario_pouso ELSE j.horario_pouso END) IS NOT NULL
          OR (p.id IS NOT NULL AND p.status IN ('em_solo', 'pousado'))
          OR (p.id IS NULL AND lower(trim(COALESCE(j.status, ''))) = 'pousado') THEN 'em_solo'
        WHEN (p.id IS NOT NULL AND p.horario_dep IS NOT NULL)
          OR (p.id IS NULL AND lower(trim(COALESCE(j.status, ''))) IN ('decolado', 'em_rota', 'em_voo', 'em voo')) THEN 'decolado'
        WHEN (p.id IS NOT NULL AND (p.horario_ac IS NOT NULL OR p.status = 'acionado'))
          OR (p.id IS NULL AND (j.horario_acionamento IS NOT NULL OR lower(trim(COALESCE(j.status, ''))) = 'acionado')) THEN 'acionado'
        WHEN p.id IS NULL AND lower(trim(COALESCE(j.status, ''))) = 'em_solo' THEN 'em_solo'
      END AS fase
      FROM jornadas_voo j
      LEFT JOIN pernas_jornada_voo p ON p.jornada_id = COALESCE(j.jornada_principal_id, j.id)
      WHERE j.solicitacao_id = ?1
      ORDER BY j.numero_jornada DESC, COALESCE(p.numero, 0) DESC, j.criado_em DESC, j.id DESC
      LIMIT 1`).bind(solicitacaoId).first<{ fase: string | null }>(),
  ])
  if (!agendamento) return
  const status = determinarStatusAgendamentoVoo(agendamento.status, ultimaFase?.fase)
  const resultado = await db.prepare('UPDATE solicitacoes_reserva_voo SET status = ?1, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?2 AND status IS ?3 AND excluida_em IS NULL')
    .bind(status, solicitacaoId, agendamento.status).run()
  if (resultado.meta.changes) return status
  return (await db.prepare('SELECT status FROM solicitacoes_reserva_voo WHERE id = ?').bind(solicitacaoId).first<{ status: string }>())?.status
}

/** Conclui os agendamentos dos trechos cuja jornada já está encerrada para toda a equipe. */
function concluirTrechosDaJornada(db: D1Database, solicitacaoId: string, raizId: string) {
  return db.prepare(`UPDATE solicitacoes_reserva_voo
    SET status = 'concluida', atualizado_em = CURRENT_TIMESTAMP
    WHERE solicitacao_origem_id = ?1 AND excluida_em IS NULL
      AND lower(trim(status)) IN ('aprovada','acionado','decolado','em_voo','em_rota','em_solo')
      AND EXISTS (
        SELECT 1 FROM pernas_jornada_voo p JOIN jornadas_voo j ON j.id = p.jornada_id
        WHERE p.id = solicitacoes_reserva_voo.id AND j.solicitacao_id = ?1
          AND j.id = ?2 AND j.status = 'encerrada'
          AND p.horario_pouso IS NOT NULL AND p.horario_corte IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM jornadas_voo jp
            WHERE (jp.id = j.id OR jp.jornada_principal_id = j.id) AND jp.status <> 'encerrada')
      )`).bind(solicitacaoId, raizId)
}

const DIA_MS = 86_400_000
/** Diferença em dias entre duas datas ISO (considera só o dia UTC). */
function diasEntre(de: string, para: string) {
  return Math.round((Date.parse(`${para.slice(0, 10)}T00:00:00Z`) - Date.parse(`${de.slice(0, 10)}T00:00:00Z`)) / DIA_MS)
}
function deslocarDias(valor: string | null | undefined, dias: number): string | null {
  if (!valor || !dias) return valor || null
  const instante = instanteUtc(valor)
  return instante === null ? valor : new Date(instante + dias * DIA_MS).toISOString()
}
function dataCivilValida(data: string) {
  const instante = Date.parse(`${data}T00:00:00Z`)
  return /^\d{4}-\d{2}-\d{2}$/.test(data) && Number.isFinite(instante) && new Date(instante).toISOString().slice(0, 10) === data
}

/** O agendamento vinculado ao trecho acompanha a mudança de dia do voo real. */
function deslocarAgendamentoDoTrecho(db: D1Database, pernaId: string, jornadaId: string, solicitacaoId: string, dias: number) {
  return db.prepare(`UPDATE solicitacoes_reserva_voo
    SET data_agendada = date(data_agendada, ?1 || ' days'),
        horario_previsto_agendamento = CASE
          WHEN horario_previsto_agendamento LIKE '____-__-__T%' OR horario_previsto_agendamento LIKE '____-__-__ %'
            THEN date(substr(horario_previsto_agendamento, 1, 10), ?1 || ' days') || substr(horario_previsto_agendamento, 11)
          ELSE horario_previsto_agendamento END,
        atualizado_em = CURRENT_TIMESTAMP
    WHERE id = ?2 AND solicitacao_origem_id = ?3 AND excluida_em IS NULL
      AND EXISTS (SELECT 1 FROM pernas_jornada_voo WHERE id = ?2 AND jornada_id = ?4)`)
    .bind(String(dias), pernaId, solicitacaoId, jornadaId)
}

export function agruparJornadasVoo(registros: any[]) {
  const grupos = new Map<string, { raizId: string; registros: any[]; representante: any }>()
  for (const registro of registros) {
    const raizId = String(registro.jornada_principal_id || registro.id)
    const grupo = grupos.get(raizId) || { raizId, registros: [], representante: null }
    grupo.registros.push(registro)
    grupos.set(raizId, grupo)
  }
  return [...grupos.values()].map((grupo) => {
    grupo.representante = grupo.registros.find((item) => String(item.id) === grupo.raizId)
      || grupo.registros.find((item) => item.funcao_tripulante === 'PIC')
      || grupo.registros[0]
    return grupo
  }).sort((a, b) => Number(b.representante.numero_jornada || 0) - Number(a.representante.numero_jornada || 0)
    || String(b.representante.data || '').localeCompare(String(a.representante.data || ''))
    || a.raizId.localeCompare(b.raizId))
}

jornadasRoutes.get('/api/interno/agendamento/historico-operacional', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  const mesAtual = c.req.query('periodo') === 'mes-atual'
  const dias = Number(c.req.query('dias') || 30)
  if (!mesAtual && ![30, 90, 365].includes(dias)) return c.json({ error: 'periodo_invalido' }, 400)
  const resultado = await c.env.SHARE_DB.prepare(`
    SELECT p.id, s.id AS operacao_id, s.numero_voo, a.matricula_registro, j.id AS jornada_id,
      j.data, p.origem, p.destino, v.id AS trecho_agendado_id,
      COALESCE(p.horario_programado, v.horario_previsto_agendamento,
        CASE WHEN j.numero_jornada = 1 AND p.numero = 1 THEN s.horario_previsto_agendamento END) AS partida_prevista,
      p.horario_dep AS partida_real, p.horario_pouso AS chegada_real,
      CASE WHEN lower(trim(j.status)) = 'encerrada' THEN j.minutos_jornada END AS minutos_jornada
    FROM pernas_jornada_voo p
    JOIN jornadas_voo j ON j.id = p.jornada_id
    JOIN solicitacoes_reserva_voo s ON s.id = j.solicitacao_id
    LEFT JOIN solicitacoes_reserva_voo v ON v.id = p.id AND v.solicitacao_origem_id = s.id
    LEFT JOIN aeronave a ON a.id = j.aeronave_id
    WHERE j.jornada_principal_id IS NULL AND s.excluida_em IS NULL
      AND (p.horario_pouso IS NOT NULL OR p.horario_corte IS NOT NULL)
      AND date(j.data) BETWEEN date('now', '-3 hours', ?1) AND date('now', '-3 hours')
    ORDER BY date(j.data) DESC, p.horario_dep DESC, p.id
  `).bind(mesAtual ? 'start of month' : `-${dias - 1} days`).all()
  c.header('Cache-Control', 'private, no-store')
  return c.json({ etapas: resultado.results || [] })
})

// Consulta exclusiva para planejamento: não cria pernas nem recalcula/atualiza jornadas.
jornadasRoutes.get('/api/interno/agendamento/:id/pernas-plano', async c => {
  if (!(await requireFlightOperationAccess(c, c.req.param('id')))) return c.json({ error: 'flight_operation_forbidden' }, 403)
  try {
    await validateWorkerSchema(c, [
      { table: 'jornadas_voo', columns: ['id', 'solicitacao_id', 'numero_jornada', 'data'] },
      { table: 'pernas_jornada_voo', columns: ['id', 'jornada_id', 'numero', 'origem', 'destino', 'passageiros', 'horario_programado', 'horario_ac', 'horario_dep', 'horario_pouso', 'horario_corte', 'horario_ac_user_id', 'horario_dep_user_id', 'horario_pouso_user_id', 'horario_corte_user_id', 'status'] },
    ])
    const resultado = await c.env.SHARE_DB.prepare(`SELECT p.id, p.jornada_id, j.numero_jornada, j.data,
        p.numero, p.origem, p.destino, p.passageiros AS numero_passageiros, p.horario_programado,
        p.horario_ac, p.horario_dep, p.horario_pouso, p.horario_corte,
        p.horario_ac_user_id, p.horario_dep_user_id, p.horario_pouso_user_id, p.horario_corte_user_id, p.status
      FROM pernas_jornada_voo p
      JOIN jornadas_voo j ON j.id = p.jornada_id
      WHERE j.solicitacao_id = ?1 OR p.id = ?1
      ORDER BY date(j.data), j.numero_jornada, p.numero, p.id`)
      .bind(c.req.param('id')).all()
    return c.json({ pernas: resultado.results || [] })
  } catch (error) {
    console.error('[pernas-plano] falha na consulta', error)
    return c.json({ error: 'pernas_voo_indisponiveis', detail: 'Não foi possível consultar os trechos deste voo. Tente novamente.' }, 503)
  }
})

jornadasRoutes.get('/api/interno/agendamento/:id/jornada', async c => {
  if (!(await requireFlightOperationAccess(c, c.req.param('id')))) return c.json({ error: 'flight_operation_forbidden' }, 403)
  try {
    await garantirTabelaJornadas(c)
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'O schema de jornadas não está disponível no banco operacional.'
    console.error('[jornada] schema incompatível', error)
    return c.json({ error: 'jornada_schema_incompativel', detail }, 503)
  }
  const idSolicitacao = c.req.param('id')
  const jornadas = await c.env.SHARE_DB.prepare('SELECT * FROM jornadas_voo WHERE solicitacao_id = ?1 ORDER BY numero_jornada DESC, date(data) DESC, id').bind(idSolicitacao).all<any>()
  const registrosBase = (jornadas.results || []).map(normalizarJornadaRegistro)
  const registros = await Promise.all(registrosBase.map(async (registro: any) => {
    if (!registro.tripulante_id) return registro
    const tripulante = await c.env.SHARE_DB.prepare(`SELECT COALESCE(t.nome_completo, f.nome_completo) AS tripulante_nome
      FROM (SELECT ?1 AS id) x
      LEFT JOIN tripulacao t ON t.id = x.id
      LEFT JOIN tripulacao_freelancer f ON f.id = x.id`).bind(registro.tripulante_id).first<{ tripulante_nome: string | null }>()
    return { ...registro, tripulante_nome: tripulante?.tripulante_nome || null }
  }))
  const grupos = agruparJornadasVoo(registros)
  const grupoAtual = grupos.find((grupo) => grupo.registros.some((j: any) => j.status !== 'encerrada')) || grupos[0]
  const principal = grupoAtual?.registros.find((j: any) => j.status !== 'encerrada' && j.id === grupoAtual.raizId)
    || grupoAtual?.registros.find((j: any) => j.status !== 'encerrada')
    || grupoAtual?.representante
  if (!principal) return c.json(null)
  const raiz = grupoAtual.raizId
  const pernas = await c.env.SHARE_DB.prepare('SELECT * FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero').bind(raiz).all<any>()
  let pernasNormalizadas = (pernas.results || []).map(normalizarPernaJornada)
  if (!pernasNormalizadas.length && principal.status !== 'encerrada' && (principal.horario_acionamento || principal.horario_decolagem || principal.horario_dep || principal.horario_pouso || principal.horario_corte)) {
    const voo = await c.env.SHARE_DB.prepare('SELECT origem, destino FROM solicitacoes_reserva_voo WHERE id = ?1').bind(idSolicitacao).first<{ origem: string | null; destino: string | null }>()
    const origem = String(voo?.origem || '').trim().toUpperCase()
    const destino = String(voo?.destino || '').trim().toUpperCase()
    if (origem && destino) {
      const horarioDep = principal.horario_decolagem || principal.horario_dep || null
      const status = statusPerna({ horario_dep: horarioDep, horario_pouso: principal.horario_pouso, horario_corte: principal.horario_corte })
      const pernaId = uuid()
      await c.env.SHARE_DB.prepare(`INSERT INTO pernas_jornada_voo (id, jornada_id, numero, origem, destino, passageiros, horario_ac, horario_dep, horario_pouso, horario_corte, status)
        VALUES (?, ?, 1, ?, ?, 0, ?, ?, ?, ?, ?)`).bind(pernaId, raiz, origem, destino, principal.horario_acionamento || null, horarioDep, principal.horario_pouso || null, principal.horario_corte || null, status === 'programada' && principal.status === 'em_rota' ? 'em_voo' : status).run()
      pernasNormalizadas = [(await c.env.SHARE_DB.prepare('SELECT * FROM pernas_jornada_voo WHERE id = ?1').bind(pernaId).first<any>())].filter(Boolean).map(normalizarPernaJornada)
    }
  }
  const doVoo = grupoAtual.registros
  // Os nomes já foram resolvidos pelo ID, inclusive freelancers. Cada grupo
  // conserva sua própria tripulação, sem recorrer à escala atual da operação.
  const equipeRegistrada = (registros: any[]) => registros.map(j => ({
    tripulante_id: j.tripulante_id ?? null,
    tripulante_nome: j.tripulante_nome ?? null,
    funcao_tripulante: j.funcao_tripulante ?? null,
  }))
  const historico = await Promise.all(grupos.map(async (grupo) => ({
    ...grupo.representante,
    equipe_registrada: equipeRegistrada(grupo.registros),
    pernas: (await c.env.SHARE_DB.prepare('SELECT * FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero').bind(grupo.raizId).all<any>()).results.map(normalizarPernaJornada),
  })))
  return c.json({
    ...principal,
    equipe_registrada: equipeRegistrada(doVoo),
    pernas: pernasNormalizadas,
    limites: await avaliarLimitesJornada(c, { ...principal, pernas: pernasNormalizadas }),
    tripulantes: await Promise.all(doVoo.map(async (j: any) => ({ ...j, pernas: pernasNormalizadas, limites: await avaliarLimitesJornada(c, { ...j, pernas: pernasNormalizadas }) }))),
    historico,
  })
})

jornadasRoutes.get('/api/interno/jornadas/:id/limites', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaJornadas(c)
  const jornada = await c.env.SHARE_DB.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(c.req.param('id')).first<any>()
  if (!jornada) return c.notFound()
  const pernas = await c.env.SHARE_DB.prepare('SELECT horario_ac, horario_corte FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero').bind(jornada.jornada_principal_id || jornada.id).all<any>()
  const corteFinal = normalizarHorarioJornada(String(jornada.data || ''), c.req.query('corte_final'), jornada.horario_apresentacao)
  if (c.req.query('corte_final') && !corteFinal) return c.json({ error: 'corte_final_invalido' }, 400)
  return c.json(await avaliarLimitesJornada(c, { ...jornada, pernas: pernas.results || [] }, corteFinal))
})

jornadasRoutes.post('/api/interno/agendamento/:id/jornada', async c => {
  if (!(await requireFlightOperationAccess(c, c.req.param('id')))) return c.json({ error: 'flight_operation_forbidden' }, 403)
  await garantirTabelaJornadas(c)
  const db = c.env.SHARE_DB
  const idSolicitacao = c.req.param('id')
  const body = await c.req.json<Record<string, any>>().catch(() => ({} as Record<string, any>))
  if (body.aguardar_horarios === true) return c.json({ error: 'planejamento_nao_cria_jornada', detail: 'Use Novo agendamento. A jornada só começa ao registrar o acionamento.' }, 400)
  const planejada = body.perna_planejada_id ? await buscarPernaPlanejada(db, String(body.perna_planejada_id), idSolicitacao) : null
  if (body.perna_planejada_id && (!planejada || planejada.status !== 'PLANEJADA')) return c.json({ error: 'perna_planejada_indisponivel' }, 409)
  if (planejada) Object.assign(body, { origem: planejada.origem, destino: planejada.destino, numero_passageiros: planejada.numero_passageiros })
  const voo = await db.prepare('SELECT * FROM solicitacoes_reserva_voo WHERE id = ?1').bind(idSolicitacao).first<any>()
  if (!voo || voo.excluida_em) return c.notFound()
  if (voo.solicitacao_origem_id) return c.json({ error: 'use_solicitacao_original', solicitacao_id: voo.solicitacao_origem_id }, 409)
  const statusVoo = String(voo.status || '').trim().toLowerCase()
  if (statusVoo === 'encerrada' || statusVoo === 'concluida') return c.json({ error: 'agendamento_encerrado', detail: 'Operações encerradas são somente leitura e não podem receber nova jornada.' }, 409)
  if (!agendamentoPermiteIniciarJornada(statusVoo)) return c.json({ error: 'agendamento_nao_aprovado', detail: 'A jornada só pode ser iniciada para um agendamento aprovado, em voo ou em solo.' }, 409)
  if (!await checklistDoAgendamentoConcluido(db, planejada?.id || idSolicitacao)) {
    return c.json({ error: 'checklist_pre_voo_obrigatorio', detail: 'Conclua o checklist pré-voo deste agendamento para registrar o acionamento.' }, 409)
  }
  if (planejada && await db.prepare("SELECT id FROM jornadas_voo WHERE solicitacao_id = ?1 AND status <> 'encerrada' LIMIT 1").bind(idSolicitacao).first()) {
    return c.json({ error: 'jornada_ja_iniciada', detail: 'Já existe uma jornada aberta. Atualize a operação para registrar este voo como a próxima perna.' }, 409)
  }
  const tripulantes = (Array.isArray(body.tripulantes) && body.tripulantes.length
    ? body.tripulantes
    : [{ tripulante_id: voo.piloto_id, funcao: 'PIC' }, { tripulante_id: voo.copiloto_id, funcao: 'SIC' }]
  ).filter((item: any) => item?.tripulante_id)
    .map((item: any) => ({ tripulante_id: String(item.tripulante_id), funcao: item.funcao === 'SIC' ? 'SIC' : 'PIC' }))
  if (!tripulantes.length) return c.json({ error: 'tripulante_obrigatorio' }, 400)
  if (!tripulantes.some((item: any) => item.funcao === 'PIC')) tripulantes[0].funcao = 'PIC'
  for (const item of tripulantes) {
    // Verifica jornada aberta em QUALQUER voo (não só nesta solicitação): um tripulante não pode
    // estar em duas jornadas simultâneas, senão os limites de 9h/44h/176h ficam furados enquanto
    // a jornada duplicada nunca é encerrada (e por isso nunca soma nos acumulados).
    const aberta = await db.prepare(`SELECT j.id, j.solicitacao_id, s.numero_voo,
        COALESCE(t.nome_completo, f.nome_completo) AS tripulante_nome
      FROM jornadas_voo j
      LEFT JOIN solicitacoes_reserva_voo s ON s.id = j.solicitacao_id
      LEFT JOIN tripulacao t ON t.id = j.tripulante_id
      LEFT JOIN tripulacao_freelancer f ON f.id = j.tripulante_id
      WHERE j.tripulante_id = ?1 AND j.status <> 'encerrada' LIMIT 1`)
      .bind(item.tripulante_id).first<{ id: string; solicitacao_id: string; numero_voo: string | null; tripulante_nome: string | null }>()
    if (aberta) {
      return c.json({
        error: aberta.solicitacao_id === idSolicitacao ? 'jornada_ja_iniciada' : 'tripulante_em_jornada_outro_voo',
        tripulante_id: item.tripulante_id, jornada_id: aberta.id, solicitacao_id: aberta.solicitacao_id,
        numero_voo: aberta.numero_voo || voo.numero_voo || null, tripulante_nome: aberta.tripulante_nome || null,
        detail: aberta.solicitacao_id === idSolicitacao ? undefined : 'Este tripulante já tem uma jornada em aberto em outro voo. Encerre-a antes de iniciar uma nova.',
      }, 409)
    }
  }
  const posCorte = body.minutos_pos_corte === undefined ? LIMITES_JORNADA.posCorte : Number(body.minutos_pos_corte)
  if (![30, 45].includes(posCorte)) return c.json({ error: 'pos_corte_invalido', detail: 'Selecione 30 minutos para voo doméstico ou 45 para internacional.' }, 400)
  const data = String(body.data || voo.data_agendada || '')
  const origem = String(body.origem || body.aerodromo_partida || '').trim().toUpperCase()
  const destino = String(body.destino || body.aerodromo_chegada || '').trim().toUpperCase()
  const numeroPassageiros = normalizarNumeroPassageiros(body.numero_passageiros)
  if (numeroPassageiros === null) return c.json({ error: 'numero_passageiros_invalido' }, 400)
  const horarioProgramado = planejada ? normalizarHorarioJornada(planejada.data_prevista, planejada.horario_previsto) : null
  const apresentacaoInformada = normalizarHorarioJornada(data, body.horario_apresentacao || body.tripulacao_checkin_hora)
  const acionamentoInformado = normalizarHorarioJornada(data, body.horario_acionamento || body.tempo_ac, apresentacaoInformada)
  const apresentacao = apresentacaoInformada || (acionamentoInformado ? derivarHorarioApresentacao(acionamentoInformado) : null)
  const acionamento = acionamentoInformado || (apresentacaoInformada ? new Date(new Date(apresentacaoInformada).getTime() + 30 * 60_000).toISOString() : null)
  const userId = extractSupabaseUserId(c)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !origem || !destino || (!apresentacao || !acionamento)) return c.json({ error: 'data_rota_e_acionamento_obrigatorios', detail: 'Informe a data, partida, chegada e acionamento. Para planejar sem horários reais, agende uma próxima perna.' }, 400)
  if (new Date(acionamento).getTime() - new Date(apresentacao).getTime() !== 30 * 60_000) {
    return c.json({ error: 'apresentacao_deve_ser_30_minutos_antes_do_acionamento' }, 400)
  }
  const horarioDep = normalizarHorarioJornada(data, body.horario_dep || body.tempo_dep, acionamento || apresentacao)
  if ((body.horario_dep || body.tempo_dep) && !horarioDep) return c.json({ error: 'horario_dep_invalido' }, 400)
  if (body.horario_pouso) return c.json({ error: 'registre_chegada_na_perna', detail: 'Registre o pouso na perna após iniciar a jornada.' }, 400)
  const numero = await db.prepare('SELECT COALESCE(MAX(numero_jornada), 0) + 1 AS proximo FROM jornadas_voo WHERE solicitacao_id = ?1').bind(idSolicitacao).first<{ proximo: number }>()
  const numeroJornada = Number(numero?.proximo || 1)
  const idsCriadas: string[] = []
  const comandos: D1PreparedStatement[] = []
  let principalId: string | null = null
  let primeiraPernaId: string | null = null
  for (const item of tripulantes.sort((a: any) => (a.funcao === 'PIC' ? -1 : 1))) {
    const jornadaId = uuid()
    // A primeira inserção decide se a jornada ainda pode ser aberta. As outras
    // só entram se a jornada principal deste lote tiver sido criada.
    const condicaoInicio = principalId
      ? 'WHERE EXISTS (SELECT 1 FROM jornadas_voo WHERE id = ?)'
      : `WHERE EXISTS (SELECT 1 FROM solicitacoes_reserva_voo WHERE id = ? AND excluida_em IS NULL
          AND lower(trim(status)) IN ('aprovada', 'acionado', 'decolado', 'em_rota', 'em_voo', 'em_solo'))
         AND NOT EXISTS (SELECT 1 FROM jornadas_voo WHERE solicitacao_id = ? AND status <> 'encerrada')
         ${planejada ? "AND EXISTS (SELECT 1 FROM solicitacoes_reserva_voo WHERE id = ? AND lower(status) = 'aprovada' AND excluida_em IS NULL)" : ''}`
    const parametrosInicio = principalId ? [principalId] : [idSolicitacao, idSolicitacao, ...(planejada ? [planejada.id] : [])]
    comandos.push(db.prepare(`INSERT INTO jornadas_voo
        (id, solicitacao_id, aeronave_id, tripulante_id, funcao_tripulante, jornada_principal_id, numero_jornada, data,
         horario_apresentacao, horario_acionamento, horario_decolagem, horario_pouso, minutos_pos_corte, status, observacoes, criado_por)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       ${condicaoInicio}`)
      .bind(jornadaId, idSolicitacao, voo.aeronave_id, item.tripulante_id, item.funcao, principalId, numeroJornada, data,
         apresentacao, acionamento, horarioDep, null, posCorte, horarioDep ? 'em_rota' : 'em_solo',
        body.observacoes || null, extractSupabaseUserId(c), ...parametrosInicio))
    if (!principalId) {
      principalId = jornadaId
      primeiraPernaId = planejada?.id || uuid()
      comandos.push(db.prepare(`INSERT INTO pernas_jornada_voo
        (id, jornada_id, numero, origem, destino, passageiros, horario_programado, horario_ac, horario_dep, horario_ac_user_id, horario_dep_user_id, status)
        SELECT ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jornadas_voo WHERE id = ?)`)
        .bind(primeiraPernaId, jornadaId, origem, destino, numeroPassageiros, horarioProgramado, acionamento, horarioDep,
          acionamento ? userId : null, horarioDep ? userId : null,
          statusPerna({ horario_ac: acionamento, horario_dep: horarioDep }), jornadaId))
    }
    idsCriadas.push(jornadaId)
  }
  if (planejada && primeiraPernaId) comandos.push(vincularPernaPlanejada(db, planejada.id, idSolicitacao, horarioDep ? 'decolado' : 'acionado'))
  const resultados = await db.batch(comandos)
  if (!resultados[0]?.meta?.changes) return c.json({ error: 'agendamento_ou_jornada_alterados', detail: 'Atualize a operação e tente novamente.' }, 409)
  const criadas = await Promise.all(idsCriadas.map(id => db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(id).first<any>()))
  await db.prepare(`UPDATE solicitacoes_reserva_voo
      SET status = CASE
            WHEN ?2 IS NOT NULL AND lower(trim(status)) IN ('aprovada', 'acionado', 'decolado', 'em_rota', 'em rota', 'em_voo', 'em voo', 'em_solo', 'pousado') THEN 'decolado'
            WHEN ?1 IS NOT NULL AND lower(trim(status)) IN ('aprovada', 'acionado', 'decolado', 'em_rota', 'em rota', 'em_voo', 'em voo', 'em_solo', 'pousado') THEN 'acionado'
            ELSE status
          END,
          atualizado_em = CURRENT_TIMESTAMP
      WHERE id = ?3`).bind(acionamento, horarioDep, idSolicitacao).run()
  const pernas = await db.prepare('SELECT * FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero').bind(principalId).all<any>()
  const principal = criadas[0]
  const diarioBordo = primeiraPernaId && acionamento
    ? await sincronizarRascunhoSemPerderHorarios(db, primeiraPernaId, await getAuthenticatedUserId(c))
    : { status: 'aguardando_ac' as const }
  return c.json({
    ...principal,
    horario_programado: horarioProgramado,
    diario_bordo: diarioBordo,
    pernas: (pernas.results || []).map(normalizarPernaJornada),
    limites: await avaliarLimitesJornada(c, { ...principal, pernas: (pernas.results || []).map(normalizarPernaJornada) }),
    tripulantes: await Promise.all(criadas.map(async (item) => ({ ...item, pernas: (pernas.results || []).map(normalizarPernaJornada), limites: await avaliarLimitesJornada(c, { ...item, pernas: (pernas.results || []).map(normalizarPernaJornada) }) }))),
  }, 201)
})

jornadasRoutes.patch('/api/interno/jornadas/:id', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaJornadas(c)
  const db = c.env.SHARE_DB
  const atual = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(c.req.param('id')).first<any>()
  if (!atual) return c.notFound()
  if (!(await requireFlightOperationAccess(c, atual.solicitacao_id))) return c.json({ error: 'flight_operation_forbidden' }, 403)
  const body = await c.req.json<Record<string, any>>().catch(() => ({} as Record<string, any>))
  const data = String(body.data || atual.data)
  const apresentacao = body.horario_apresentacao !== undefined ? normalizarHorarioJornada(data, body.horario_apresentacao) : atual.horario_apresentacao
  const acionamento = body.horario_acionamento !== undefined ? normalizarHorarioJornada(data, body.horario_acionamento, apresentacao) : atual.horario_acionamento
  const ultimaPerna = await db.prepare('SELECT horario_pouso, horario_corte FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero DESC LIMIT 1').bind(atual.jornada_principal_id || atual.id).first<any>()
  const corteInicio = normalizarHorarioJornada(data, body.horario_pouso ?? ultimaPerna?.horario_pouso ?? atual.horario_pouso, acionamento || apresentacao)
  const corteFinal = normalizarHorarioJornada(data, body.horario_corte ?? ultimaPerna?.horario_corte ?? atual.horario_corte, corteInicio || acionamento || apresentacao)
  if (!apresentacao || !acionamento || new Date(acionamento).getTime() - new Date(apresentacao).getTime() !== 30 * 60_000) {
    return c.json({ error: 'apresentacao_deve_ser_30_minutos_antes_do_acionamento' }, 400)
  }
  const status = body.status ?? atual.status
  if (!STATUS_JORNADA.includes(status)) return c.json({ error: 'status_invalido' }, 400)
  let minutos: number | null = atual.minutos_jornada
  let nivel = atual.nivel_alerta
  if (status === 'encerrada') {
    if (!corteFinal) return c.json({ error: 'corte_final_obrigatorio' }, 400)
    const raizId = atual.jornada_principal_id || atual.id
    const abertas = await db.prepare("SELECT COUNT(*) AS total FROM pernas_jornada_voo WHERE jornada_id = ?1 AND (horario_pouso IS NULL OR horario_corte IS NULL)").bind(raizId).first<any>()
    if (Number(abertas?.total || 0)) return c.json({ error: 'perna_com_horarios_pendentes', detail: 'Registre pouso e corte de todas as pernas antes de encerrar a jornada.' }, 409)
    const irmas = await db.prepare(`SELECT * FROM jornadas_voo
      WHERE (id = ?1 OR jornada_principal_id = ?1)
        AND status <> 'encerrada'`).bind(raizId).all<any>()
    const alvos = (irmas.results || []).length ? irmas.results : [atual]
    const avaliacoes = await Promise.all(alvos.map(async (item: any) => {
      const pernasItem = await db.prepare('SELECT horario_ac, horario_corte FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero').bind(item.jornada_principal_id || item.id).all<any>()
      const fonte = { ...item, horario_apresentacao: apresentacao, pernas: pernasItem.results || [], horario_corte: corteFinal }
      return { item, impossivel: jornadaExcedeIntegridade(fonte, corteFinal), limites: await avaliarLimitesJornada(c, fonte, corteFinal) }
    }))
    const impossivel = avaliacoes.find(({ impossivel }) => impossivel)
    if (impossivel) return c.json({ error: 'jornada_impossivel', tripulante_id: impossivel.item.tripulante_id,
      detail: 'A jornada entre apresentação e corte excede 24 horas. Verifique e corrija os timestamps; confirmar_excedente não libera uma jornada fisicamente impossível.' }, 409)
    const excedido = avaliacoes.find(({ limites }) => limites.nivel_alerta === 'excedido')
    if (excedido && body.confirmar_excedente !== true) {
      return c.json({ error: 'limite_jornada_excedido', tripulante_id: excedido.item.tripulante_id, limites: excedido.limites,
        detail: 'A jornada ultrapassa um dos limites configurados para este tripulante. Reenvie com confirmar_excedente para registrar a exceção.' }, 409)
    }
    const encerrar = avaliacoes.map(({ item, limites }) => db.prepare(`UPDATE jornadas_voo
      SET horario_apresentacao = ?1, horario_acionamento = ?2, horario_pouso = ?3, horario_corte = ?4,
        data = ?5, status = 'encerrada', observacoes = ?6, minutos_jornada = ?7, nivel_alerta = ?8
      WHERE id = ?9 AND NOT EXISTS (SELECT 1 FROM pernas_jornada_voo
        WHERE jornada_id = ?10 AND (horario_pouso IS NULL OR horario_corte IS NULL))`)
      .bind(apresentacao, acionamento, corteInicio, corteFinal, data,
        item.id === atual.id ? (body.observacoes ?? atual.observacoes) : item.observacoes,
        limites.minutos_jornada, limites.nivel_alerta, item.id, raizId))
    const encerradas = await db.batch([...encerrar, concluirTrechosDaJornada(db, atual.solicitacao_id, raizId)])
    if (encerradas.slice(0, encerrar.length).some(resultado => !resultado.meta.changes)) return c.json({ error: 'agendamento_ou_jornada_alterados', detail: 'Atualize a jornada e confira os horários.' }, 409)
    const statusAgendamento = await sincronizarStatusAgendamentoVoo(db, atual.solicitacao_id)
    // O trecho vinculado é concluído; a solicitação raiz permanece aberta
    // para permitir outra jornada até o encerramento explícito da operação.
    const atualizada = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(atual.id).first<any>()
    return c.json({ ...atualizada, status_agendamento: statusAgendamento, limites: await avaliarLimitesJornada(c, atualizada),
      tripulantes: avaliacoes.map(({ item, limites }) => ({ id: item.id, tripulante_id: item.tripulante_id, funcao: item.funcao_tripulante, limites })) })
  }
  await db.prepare(`UPDATE jornadas_voo SET horario_apresentacao = ?1, horario_acionamento = ?2, horario_pouso = ?3,
      horario_corte = ?4, data = ?5, status = ?6, observacoes = ?7, minutos_jornada = ?8, nivel_alerta = ?9
     WHERE id = ?10`)
    .bind(apresentacao, acionamento, corteInicio, corteFinal, data, status, body.observacoes !== undefined ? body.observacoes : atual.observacoes, minutos, nivel, atual.id).run()
  const statusAgendamento = await sincronizarStatusAgendamentoVoo(db, atual.solicitacao_id)
  const jornada = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(atual.id).first<any>()
  return c.json({ ...jornada, status_agendamento: statusAgendamento, limites: await avaliarLimitesJornada(c, jornada) })
})

jornadasRoutes.delete('/api/interno/jornadas/:id', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaJornadas(c)
  const db = c.env.SHARE_DB
  const jornada = await db.prepare('SELECT id, jornada_principal_id, solicitacao_id FROM jornadas_voo WHERE id = ?1').bind(c.req.param('id')).first<any>()
  if (!jornada) return c.notFound()
  const raizId = jornada.jornada_principal_id || jornada.id
  const vinculada = await db.prepare(`SELECT id FROM pernas_jornada_voo WHERE jornada_id = ?1 AND lancamento_diario_id IS NOT NULL LIMIT 1`).bind(raizId).first<any>()
  if (vinculada) return c.json({ error: 'jornada_com_diario_vinculado', detail: 'Não é possível excluir uma jornada que possui perna lançada no Diário de Bordo.' }, 409)
  await db.batch([
    db.prepare('DELETE FROM pernas_jornada_voo WHERE jornada_id = ?1').bind(raizId),
    db.prepare('DELETE FROM jornadas_voo WHERE id = ?1 OR jornada_principal_id = ?1').bind(raizId),
  ])
  return c.json({ success: true, id: raizId, solicitacao_id: jornada.solicitacao_id })
})

jornadasRoutes.delete('/api/interno/jornadas/:jornadaId/pernas/:pernaId', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaJornadas(c)
  const db = c.env.SHARE_DB
  const perna = await db.prepare('SELECT id, jornada_id, lancamento_diario_id FROM pernas_jornada_voo WHERE id = ?1 AND jornada_id = ?2').bind(c.req.param('pernaId'), c.req.param('jornadaId')).first<any>()
  if (!perna) return c.notFound()
  if (perna.lancamento_diario_id) return c.json({ error: 'perna_ja_lancada_no_diario', detail: 'Não é possível excluir uma perna que possui lançamento no Diário de Bordo.' }, 409)
  await db.prepare('DELETE FROM pernas_jornada_voo WHERE id = ?1').bind(perna.id).run()
  await sincronizarResumoJornada(db, perna.jornada_id)
  return c.json({ success: true, id: perna.id, jornada_id: perna.jornada_id })
})

jornadasRoutes.post('/api/interno/agendamento/:id/finalizar', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaJornadas(c)
  const id = c.req.param('id')
  const agendamento = await c.env.SHARE_DB.prepare(`SELECT id, status, numero_voo FROM solicitacoes_reserva_voo
    WHERE id = ?1 AND excluida_em IS NULL AND solicitacao_origem_id IS NULL`).bind(id).first<any>()
  if (!agendamento) return c.notFound()
  if (!agendamentoPermiteIniciarJornada(agendamento.status)) return c.json({ error: 'agendamento_fora_da_operacao' }, 409)
  const db = c.env.SHARE_DB
  const jornadas = await db.prepare('SELECT id FROM jornadas_voo WHERE solicitacao_id = ?1').bind(id).all<any>()
  if (!jornadas.results?.length) return c.json({ error: 'jornada_obrigatoria', detail: 'Registre pelo menos uma jornada antes de finalizar a operação.' }, 409)

  // A solicitação raiz define o escopo: finalizar uma vez encerra a operação e
  // todos os registros ativos de jornada/agendamento de perna associados.
  const resultados = await db.batch([
    db.prepare(`UPDATE solicitacoes_reserva_voo
      SET status = 'encerrada', atualizado_em = CURRENT_TIMESTAMP
      WHERE id = ?1 AND excluida_em IS NULL AND solicitacao_origem_id IS NULL
        AND lower(trim(status)) IN ('aprovada', 'acionado', 'decolado', 'em_voo', 'em_rota', 'em_solo')
        AND EXISTS (SELECT 1 FROM jornadas_voo WHERE solicitacao_id = ?1)`).bind(id),
    db.prepare(`UPDATE jornadas_voo
      SET status = 'encerrada', atualizado_em = CURRENT_TIMESTAMP
      WHERE solicitacao_id = ?1
        AND EXISTS (SELECT 1 FROM solicitacoes_reserva_voo
          WHERE id = ?1 AND excluida_em IS NULL AND lower(trim(status)) = 'encerrada')`).bind(id),
    db.prepare(`UPDATE solicitacoes_reserva_voo
      SET status = 'encerrada', atualizado_em = CURRENT_TIMESTAMP
      WHERE solicitacao_origem_id = ?1 AND excluida_em IS NULL
        AND lower(trim(status)) IN ('aprovada', 'acionado', 'decolado', 'em_voo', 'em voo', 'em_rota', 'em_solo', 'pousado')
        AND EXISTS (SELECT 1 FROM solicitacoes_reserva_voo
          WHERE id = ?1 AND excluida_em IS NULL AND lower(trim(status)) = 'encerrada')`).bind(id),
  ])
  if (!resultados[0]?.meta.changes) {
    const raizAtual = await db.prepare('SELECT status FROM solicitacoes_reserva_voo WHERE id = ?1 AND excluida_em IS NULL').bind(id).first<any>()
    if (String(raizAtual?.status || '').trim().toLowerCase() !== 'encerrada') {
      return c.json({ error: 'agendamento_ou_jornada_alterados', detail: 'Atualize a operação e tente novamente.' }, 409)
    }
  }
  return c.json({ success: true, status: 'encerrada', id, numero_voo: agendamento.numero_voo })
})

jornadasRoutes.post('/api/interno/jornadas/:id/pernas', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaJornadas(c)
  const db = c.env.SHARE_DB
  let jornada = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(c.req.param('id')).first<any>()
  if (!jornada) return c.notFound()
  const raiz = jornada.jornada_principal_id || jornada.id
  if (raiz !== jornada.id) {
    jornada = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(raiz).first<any>()
    if (!jornada) return c.notFound()
  }
  if (!(await requireFlightOperationAccess(c, jornada.solicitacao_id))) return c.json({ error: 'flight_operation_forbidden' }, 403)
  if (jornada.status === 'encerrada') return c.json({ error: 'jornada_encerrada' }, 409)
  const emVoo = await db.prepare("SELECT id FROM pernas_jornada_voo WHERE jornada_id = ?1 AND status = 'em_voo' LIMIT 1").bind(jornada.id).first()
  if (emVoo) return c.json({ error: 'perna_anterior_em_voo', detail: 'Registre o pouso da perna anterior antes de abrir uma nova.' }, 409)
  const b = await c.req.json<Record<string, any>>().catch(() => ({} as Record<string, any>))
  const planejada = b.perna_planejada_id ? await buscarPernaPlanejada(db, String(b.perna_planejada_id), jornada.solicitacao_id) : null
  if (b.perna_planejada_id && (!planejada || planejada.status !== 'PLANEJADA')) return c.json({ error: 'perna_planejada_indisponivel' }, 409)
  if (planejada) {
    if (!await checklistDoAgendamentoConcluido(db, planejada.id)) {
      return c.json({ error: 'checklist_pre_voo_obrigatorio', detail: 'Conclua o checklist pré-voo deste agendamento para registrar o acionamento.' }, 409)
    }
    const anterior = await db.prepare('SELECT horario_pouso, horario_corte FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero DESC LIMIT 1')
      .bind(jornada.id).first<{ horario_pouso: string | null; horario_corte: string | null }>()
    if (anterior && (!anterior.horario_pouso || !anterior.horario_corte)) {
      return c.json({ error: 'perna_anterior_em_andamento', detail: 'Registre o pouso e o corte do voo anterior para iniciar o próximo.' }, 409)
    }
    Object.assign(b, { origem: planejada.origem, destino: planejada.destino, numero_passageiros: planejada.numero_passageiros })
  }
  const ultima = await db.prepare('SELECT COALESCE(MAX(numero), 0) AS n, MAX(COALESCE(horario_corte, horario_pouso, horario_dep, horario_ac)) AS ultimo FROM pernas_jornada_voo WHERE jornada_id = ?1').bind(jornada.id).first<any>()
  const referencia = ultima?.ultimo || jornada.horario_apresentacao
  const origem = String(b.origem || '').trim().toUpperCase()
  const destino = String(b.destino || '').trim().toUpperCase()
  const horarioProgramado = planejada
    ? normalizarHorarioJornada(planejada.data_prevista, planejada.horario_previsto)
    : normalizarHorarioJornada(jornada.data, b.horario_programado ?? b.horario_previsto ?? b.horario_ac ?? b.tempo_ac, referencia)
  const horarioAc = b.horario_ac !== undefined || b.tempo_ac !== undefined
    ? normalizarHorarioJornada(jornada.data, b.horario_ac ?? b.tempo_ac, referencia)
    : null
  if (planejada && !horarioAc) return c.json({ error: 'acionamento_obrigatorio', detail: 'A perna permanece planejada até registrar o acionamento.' }, 400)
  if (!origem || !destino || (!horarioProgramado && !horarioAc)) return c.json({ error: 'origem_destino_e_horario_programado_obrigatorios' }, 400)
  if ((b.horario_ac !== undefined || b.tempo_ac !== undefined) && !horarioAc) return c.json({ error: 'horario_ac_invalido' }, 400)
  const horarioDep = normalizarHorarioJornada(jornada.data, b.horario_dep ?? b.tempo_dep, horarioAc || horarioProgramado)
  const horarioPouso = normalizarHorarioJornada(jornada.data, b.horario_pouso ?? b.tempo_pou, horarioDep || horarioAc || horarioProgramado)
  const horarioCorte = normalizarHorarioJornada(jornada.data, b.horario_corte ?? b.tempo_cor, horarioPouso || horarioDep || horarioAc || horarioProgramado)
  if ((b.horario_dep ?? b.tempo_dep) && !horarioDep || (b.horario_pouso ?? b.tempo_pou) && !horarioPouso ||
      (b.horario_corte ?? b.tempo_cor) && !horarioCorte || horarioDep && !horarioAc ||
      horarioPouso && !horarioDep || horarioCorte && !horarioPouso) {
    return c.json({ error: 'sequencia_horarios_incompleta', detail: 'Informe os horários válidos na ordem AC, DEP, POU e COR.' }, 400)
  }
  const participantes = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1 OR jornada_principal_id = ?1').bind(jornada.id).all<any>()
  const avaliacoes = await Promise.all((participantes.results?.length ? participantes.results : [jornada]).map(async (participante: any) => ({
    participante, limites: await avaliarLimitesJornada(c, participante, horarioCorte || horarioPouso || horarioDep || horarioAc || horarioProgramado),
  })))
  const excedido = avaliacoes.find((avaliacao) => avaliacao.limites.nivel_alerta === 'excedido')
  const limitesPrevistos = excedido?.limites || avaliacoes[0].limites
  if (excedido && b.confirmar_excedente !== true) {
    return c.json({
      error: 'limite_jornada_excedido',
      tripulante_id: excedido.participante.tripulante_id,
      limites: limitesPrevistos,
      detail: 'Iniciar esta perna ultrapassa um dos limites configurados para um tripulante do grupo. Reenvie com confirmar_excedente para registrar a exceção.'
    }, 409)
  }
  const pernaId = planejada?.id || uuid()
  const numero = Number(ultima?.n || 0) + 1
  const numeroPassageiros = normalizarNumeroPassageiros(b.numero_passageiros)
  if (numeroPassageiros === null) return c.json({ error: 'numero_passageiros_invalido' }, 400)
  const status = statusPerna({ horario_ac: horarioAc, horario_dep: horarioDep, horario_pouso: horarioPouso, horario_corte: horarioCorte })
  const userId = extractSupabaseUserId(c)
  const inserir = db.prepare(`INSERT INTO pernas_jornada_voo
    (id, jornada_id, numero, origem, destino, passageiros, horario_programado, horario_ac, horario_dep, horario_pouso, horario_corte,
     horario_ac_user_id, horario_dep_user_id, horario_pouso_user_id, horario_corte_user_id, status)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    ${planejada ? "WHERE EXISTS (SELECT 1 FROM solicitacoes_reserva_voo WHERE id = ? AND lower(status) = 'aprovada' AND excluida_em IS NULL) AND EXISTS (SELECT 1 FROM jornadas_voo WHERE id = ? AND status <> 'encerrada')" : ""}`)
    .bind(pernaId, jornada.id, numero, origem, destino, numeroPassageiros, horarioProgramado, horarioAc, horarioDep, horarioPouso, horarioCorte,
      horarioAc ? userId : null, horarioDep ? userId : null, horarioPouso ? userId : null, horarioCorte ? userId : null, status, ...(planejada ? [planejada.id, jornada.id] : []))
  const resultados = await db.batch(planejada ? [inserir, vincularPernaPlanejada(db, planejada.id, jornada.solicitacao_id, horarioCorte ? 'concluida' : horarioPouso ? 'em_solo' : horarioDep ? 'decolado' : 'acionado')] : [inserir])
  if (!resultados[0]?.meta?.changes) return c.json({ error: 'agendamento_ou_jornada_alterados', detail: 'Atualize a operação e tente novamente.' }, 409)
  const pernas = await sincronizarResumoJornada(db, jornada.id)
  const statusAgendamento = await sincronizarStatusAgendamentoVoo(db, jornada.solicitacao_id)
  const diarioBordo = await sincronizarRascunhoSemPerderHorarios(db, pernaId, await getAuthenticatedUserId(c))
  return c.json({ diario_bordo: diarioBordo, id: pernaId, jornada_id: jornada.id, numero, origem, destino, numero_passageiros: numeroPassageiros, horario_programado: horarioProgramado, horario_ac: horarioAc, horario_dep: horarioDep, horario_pouso: horarioPouso, horario_corte: horarioCorte, status, status_agendamento: statusAgendamento, limites: await avaliarLimitesJornada(c, { ...jornada, pernas }) }, 201)
})

jornadasRoutes.patch('/api/interno/jornadas/:jornadaId/pernas/:pernaId', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaJornadas(c)
  const db = c.env.SHARE_DB
  const perna = await db.prepare('SELECT * FROM pernas_jornada_voo WHERE id = ?1 AND jornada_id = ?2').bind(c.req.param('pernaId'), c.req.param('jornadaId')).first<any>()
  if (!perna) return c.notFound()
  const jornadaAcesso = await db.prepare(`SELECT j.solicitacao_id, s.status AS status_agendamento
    FROM jornadas_voo j LEFT JOIN solicitacoes_reserva_voo s ON s.id = j.solicitacao_id
    WHERE j.id = ?1`).bind(perna.jornada_id).first<{ solicitacao_id: string; status_agendamento: string | null }>()
  if (!jornadaAcesso || !(await requireFlightOperationAccess(c, jornadaAcesso.solicitacao_id))) return c.json({ error: 'flight_operation_forbidden' }, 403)
  if (!agendamentoPermiteCompletarHorarios(jornadaAcesso.status_agendamento, statusPerna(perna))) return c.json({ error: 'agendamento_fora_da_operacao', detail: 'Os horários da perna podem ser completados somente enquanto o agendamento estiver em voo ou em solo.' }, 409)
  if (perna.lancamento_diario_id) {
    const lancamento = await db.prepare('SELECT id, confirmado, assinado_pic FROM lancamentos_diario_bordo WHERE id = ?1')
      .bind(perna.lancamento_diario_id).first<{ id: string; confirmado: number; assinado_pic: string | null }>()
    if (!lancamento) return c.json({ error: 'diario_lancamento_inexistente' }, 409)
    if (Number(lancamento.confirmado) || lancamento.assinado_pic) {
      return c.json({ error: 'diario_ja_assinado', detail: 'Os horários desta perna já foram assinados pelo comandante.' }, 409)
    }
  }
  const jornada = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1').bind(perna.jornada_id).first<any>()
  const body = await c.req.json<Record<string, any>>().catch(() => ({} as Record<string, any>))
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'payload_invalido' }, 400)
  const alias: Record<string, string> = { tempo_ac: 'horario_ac', tempo_dep: 'horario_dep', tempo_pou: 'horario_pouso', tempo_cor: 'horario_corte' }
  for (const [de, para] of Object.entries(alias)) if (body[de] !== undefined && body[para] === undefined) body[para] = body[de]
  const valores: Record<string, unknown> = {}
  if (body.origem !== undefined) valores.origem = String(body.origem).trim().toUpperCase()
  if (body.destino !== undefined) valores.destino = String(body.destino).trim().toUpperCase()
  if (body.numero_passageiros !== undefined) {
    const numeroPassageiros = normalizarNumeroPassageiros(body.numero_passageiros)
    if (numeroPassageiros === null) return c.json({ error: 'numero_passageiros_invalido' }, 400)
    valores.passageiros = numeroPassageiros
  }
  const encadeamento = ['horario_ac', 'horario_dep', 'horario_pouso', 'horario_corte'] as const
  let referencia: string | null = jornada?.horario_apresentacao || null
  let etapaAusente = false
  for (const campo of encadeamento) {
    const informado = Object.prototype.hasOwnProperty.call(body, campo)
    const atual = informado ? body[campo] : perna[campo]
    const iso = normalizarHorarioJornada(String(jornada?.data || ''), atual, referencia)
    if (atual && !iso) return c.json({ error: 'horario_invalido', campo }, 400)
    if (iso && etapaAusente) return c.json({ error: 'sequencia_horarios_incompleta', campo,
      detail: 'Registre os horários anteriores antes desta etapa da perna.' }, 400)
    if (!iso) etapaAusente = true
    if (informado && iso !== normalizarHorarioJornada(String(jornada?.data || ''), perna[campo])) {
      valores[campo] = iso
      valores[`${campo}_user_id`] = iso ? extractSupabaseUserId(c) : null
    }
    referencia = iso || referencia
  }
  const fase = statusPerna(Object.fromEntries(encadeamento.map(campo => [
    campo, Object.prototype.hasOwnProperty.call(valores, campo) ? valores[campo] : perna[campo],
  ])))
  valores.status = fase
  const campos = Object.keys(valores)
  const gravacao = await db.prepare(`UPDATE pernas_jornada_voo SET ${campos.map((campo, i) => `${campo} = ?${i + 1}`).join(', ')}
    WHERE id = ?${campos.length + 1} AND horario_ac IS ?${campos.length + 2} AND horario_dep IS ?${campos.length + 3}
      AND horario_pouso IS ?${campos.length + 4} AND horario_corte IS ?${campos.length + 5}`)
    .bind(...campos.map(campo => valores[campo] ?? null), perna.id, ...encadeamento.map(campo => perna[campo] ?? null)).run()
  if (!gravacao.meta.changes) return c.json({ error: 'horarios_alterados', detail: 'Os horários foram alterados por outra pessoa. Recarregue a jornada.' }, 409)
  const faseVinculada = statusAgendamentoDaPerna(fase)
  await db.prepare(`UPDATE solicitacoes_reserva_voo SET status = ?1, atualizado_em = CURRENT_TIMESTAMP
    WHERE id = ?2 AND solicitacao_origem_id = ?3 AND excluida_em IS NULL
      AND lower(trim(status)) NOT IN ('encerrada', 'cancelada', 'reprovada', 'excluida')
      AND EXISTS (SELECT 1 FROM pernas_jornada_voo WHERE id = ?2 AND status = ?4)`)
    .bind(faseVinculada, perna.id, jornadaAcesso.solicitacao_id, fase).run()
  const acNovo = Object.prototype.hasOwnProperty.call(valores, 'horario_ac') ? valores.horario_ac as string | null : null
  const deslocamento = perna.horario_ac && acNovo ? diasEntre(perna.horario_ac, acNovo) : 0
  if (deslocamento) await deslocarAgendamentoDoTrecho(db, perna.id, perna.jornada_id, jornadaAcesso.solicitacao_id, deslocamento).run()
  const pernas = await sincronizarResumoJornada(db, perna.jornada_id)
  const atualizada = await db.prepare('SELECT * FROM pernas_jornada_voo WHERE id = ?1').bind(perna.id).first<any>()
  const statusAgendamento = jornada ? await sincronizarStatusAgendamentoVoo(db, jornada.solicitacao_id) : undefined
  const diarioBordo = await sincronizarRascunhoSemPerderHorarios(db, perna.id, await getAuthenticatedUserId(c))
  return c.json({ diario_bordo: diarioBordo, ...normalizarPernaJornada(atualizada), status_agendamento: statusAgendamento, limites: jornada ? await avaliarLimitesJornada(c, { ...jornada, pernas }) : null })
})

/**
 * Separa um trecho (e os seguintes) da jornada aberta: encerra a jornada atual no
 * corte do trecho anterior e abre outra, na data informada, para a mesma equipe.
 * Os horários do relógio são preservados; muda apenas o dia.
 */
jornadasRoutes.post('/api/interno/jornadas/:jornadaId/pernas/:pernaId/nova-jornada', async c => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaJornadas(c)
  const db = c.env.SHARE_DB
  const jornada = await db.prepare('SELECT * FROM jornadas_voo WHERE id = ?1 AND jornada_principal_id IS NULL').bind(c.req.param('jornadaId')).first<any>()
  if (!jornada) return c.notFound()
  if (!(await requireFlightOperationAccess(c, jornada.solicitacao_id))) return c.json({ error: 'flight_operation_forbidden' }, 403)
  const todas = (await db.prepare('SELECT * FROM pernas_jornada_voo WHERE jornada_id = ?1 ORDER BY numero').bind(jornada.id).all<any>()).results || []
  const posicao = todas.findIndex((p: any) => p.id === c.req.param('pernaId'))
  if (posicao < 0) return c.notFound()
  if (jornada.status === 'encerrada') return c.json({ error: 'jornada_encerrada', detail: 'Esta jornada já foi encerrada.' }, 409)
  if (posicao === 0) return c.json({ error: 'primeiro_trecho_da_jornada', detail: 'O primeiro trecho já é o início desta jornada. Escolha o trecho que começa a nova jornada.' }, 409)
  const agendamento = await db.prepare('SELECT status FROM solicitacoes_reserva_voo WHERE id = ?1 AND excluida_em IS NULL').bind(jornada.solicitacao_id).first<{ status: string }>()
  const mantidas = todas.slice(0, posicao)
  const movidas = todas.slice(posicao)
  if (!agendamento || !agendamentoPermiteCompletarHorarios(agendamento.status, statusPerna(movidas[0]))) {
    return c.json({ error: 'agendamento_fora_da_operacao', detail: 'Só é possível separar trechos enquanto a operação estiver aberta.' }, 409)
  }
  const ultimaMantida = mantidas[mantidas.length - 1]
  if (mantidas.some((p: any) => !p.horario_pouso || !p.horario_corte)) {
    return c.json({ error: 'perna_com_horarios_pendentes', detail: 'Registre pouso e corte dos trechos anteriores antes de abrir a nova jornada.' }, 409)
  }
  if (!movidas[0].horario_ac) return c.json({ error: 'acionamento_obrigatorio', detail: 'Registre o acionamento do trecho antes de abrir a nova jornada.' }, 409)

  const body = await c.req.json<Record<string, any>>().catch(() => ({} as Record<string, any>))
  const data = String(body?.data || '')
  if (!dataCivilValida(data)) return c.json({ error: 'data_invalida', detail: 'Informe a data do trecho.' }, 400)
  const dias = diasEntre(movidas[0].horario_ac, data)
  const novas = movidas.map((p: any, i: number) => ({
    id: p.id, numero: i + 1, original: p,
    horario_programado: deslocarDias(p.horario_programado, dias),
    horario_ac: deslocarDias(p.horario_ac, dias), horario_dep: deslocarDias(p.horario_dep, dias),
    horario_pouso: deslocarDias(p.horario_pouso, dias), horario_corte: deslocarDias(p.horario_corte, dias),
  }))
  const acionamento = novas[0].horario_ac!
  const apresentacao = derivarHorarioApresentacao(acionamento)
  if (!apresentacao || instanteUtc(apresentacao)! < instanteUtc(ultimaMantida.horario_corte)!) {
    return c.json({ error: 'nova_jornada_antes_do_corte', detail: 'Nesta data, o trecho começa antes do fim do trecho anterior. Escolha outra data.' }, 409)
  }

  // O Diário é documento da aeronave: assinado, fechado ou de outro mês exige revisão lá antes.
  if (dias) {
    for (const p of novas) {
      if (!p.original.lancamento_diario_id) continue
      const lancamento = await db.prepare(`SELECT l.confirmado, l.assinado_pic, m.ano, m.mes, m.fechado
        FROM lancamentos_diario_bordo l LEFT JOIN diario_mes m ON m.id = l.diario_mes_id WHERE l.id = ?1`)
        .bind(p.original.lancamento_diario_id).first<any>()
      if (!lancamento) return c.json({ error: 'diario_lancamento_inexistente', detail: 'O lançamento do trecho no Diário de Bordo não foi encontrado.' }, 409)
      if (Number(lancamento.confirmado) || lancamento.assinado_pic) return c.json({ error: 'diario_ja_assinado', detail: 'Este trecho já foi assinado no Diário de Bordo. A data não pode ser alterada por aqui.' }, 409)
      if (Number(lancamento.fechado)) return c.json({ error: 'diario_mes_fechado', detail: 'O mês deste trecho está fechado no Diário de Bordo.' }, 409)
      const competencia = p.horario_ac?.slice(0, 7)
      if (lancamento.ano && competencia !== `${lancamento.ano}-${String(lancamento.mes).padStart(2, '0')}`) {
        return c.json({ error: 'diario_outra_competencia', detail: 'A nova data cai em outro mês do Diário de Bordo. Revise o lançamento no Diário antes de mudar a data.' }, 409)
      }
    }
  }

  const equipe = (await db.prepare(`SELECT * FROM jornadas_voo WHERE id = ?1 OR jornada_principal_id = ?1
    ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END, id`).bind(jornada.id).all<any>()).results || []
  const abertas = equipe.filter((item: any) => item.status !== 'encerrada')
  const corte = ultimaMantida.horario_corte as string
  const avaliacoes = await Promise.all(abertas.map(async (item: any) => {
    const fonte = { ...item, pernas: mantidas, horario_corte: corte }
    return { item, impossivel: jornadaExcedeIntegridade(fonte, corte), limites: await avaliarLimitesJornada(c, fonte, corte) }
  }))
  if (avaliacoes.some(({ impossivel }) => impossivel)) {
    return c.json({ error: 'jornada_impossivel', detail: 'Mesmo sem este trecho, a jornada anterior passa de 24 horas. Comece a separação por um trecho anterior.' }, 409)
  }
  const excedido = avaliacoes.find(({ limites }) => limites.nivel_alerta === 'excedido')
  if (excedido && body.confirmar_excedente !== true) {
    return c.json({ error: 'limite_jornada_excedido', tripulante_id: excedido.item.tripulante_id, limites: excedido.limites,
      detail: 'A jornada que será encerrada ultrapassa um dos limites configurados para um tripulante.' }, 409)
  }

  const numero = await db.prepare('SELECT COALESCE(MAX(numero_jornada), 0) + 1 AS proximo FROM jornadas_voo WHERE solicitacao_id = ?1').bind(jornada.solicitacao_id).first<{ proximo: number }>()
  const novaId = uuid()
  const ultimaNova = novas[novas.length - 1]
  const status = ultimaNova.horario_dep && !ultimaNova.horario_pouso ? 'em_rota' : 'em_solo'
  const comandos: D1PreparedStatement[] = []
  abertas.forEach((item: any, indice: number) => {
    const principal = indice === 0
    // A primeira inserção só ocorre se nada mudou desde a leitura; o restante do lote depende dela.
    const condicao = principal
      ? `EXISTS (SELECT 1 FROM jornadas_voo WHERE id = ? AND status <> 'encerrada')
         AND (SELECT COUNT(*) FROM pernas_jornada_voo WHERE jornada_id = ?) = ?
         AND EXISTS (SELECT 1 FROM pernas_jornada_voo WHERE id = ? AND jornada_id = ? AND horario_ac IS ? AND horario_corte IS ?)
         AND EXISTS (SELECT 1 FROM pernas_jornada_voo WHERE id = ? AND jornada_id = ? AND horario_corte IS ?)`
      : 'EXISTS (SELECT 1 FROM jornadas_voo WHERE id = ?)'
    const parametros = principal
      ? [jornada.id, jornada.id, todas.length, movidas[0].id, jornada.id, movidas[0].horario_ac, movidas[0].horario_corte ?? null, ultimaMantida.id, jornada.id, corte]
      : [novaId]
    comandos.push(db.prepare(`INSERT INTO jornadas_voo
        (id, solicitacao_id, aeronave_id, tripulante_id, funcao_tripulante, jornada_principal_id, numero_jornada, data,
         horario_apresentacao, horario_acionamento, horario_decolagem, horario_pouso, horario_corte, minutos_pos_corte, status, criado_por)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${condicao}`)
      .bind(principal ? novaId : uuid(), jornada.solicitacao_id, item.aeronave_id ?? null, item.tripulante_id ?? null, item.funcao_tripulante ?? null,
        principal ? null : novaId, Number(numero?.proximo || 1), apresentacao.slice(0, 10), apresentacao, acionamento, novas[0].horario_dep,
        ultimaNova.horario_pouso, ultimaNova.horario_corte, item.minutos_pos_corte ?? LIMITES_JORNADA.posCorte, status,
        extractSupabaseUserId(c), ...parametros))
  })
  const seCriada = 'EXISTS (SELECT 1 FROM jornadas_voo WHERE id = ?)'
  for (const p of novas) {
    const fase = statusPerna(p)
    comandos.push(db.prepare(`UPDATE pernas_jornada_voo SET jornada_id = ?, numero = ?, horario_programado = ?, horario_ac = ?,
        horario_dep = ?, horario_pouso = ?, horario_corte = ? WHERE id = ? AND jornada_id = ? AND ${seCriada}`)
      .bind(novaId, p.numero, p.horario_programado, p.horario_ac, p.horario_dep, p.horario_pouso, p.horario_corte, p.id, jornada.id, novaId))
    if (dias) comandos.push(deslocarAgendamentoDoTrecho(db, p.id, novaId, jornada.solicitacao_id, dias))
    // Os gatilhos do banco concluem o trecho ao gravar o corte; aqui a jornada dele segue aberta.
    comandos.push(db.prepare(`UPDATE solicitacoes_reserva_voo SET status = ?, atualizado_em = CURRENT_TIMESTAMP
      WHERE id = ? AND solicitacao_origem_id = ? AND excluida_em IS NULL
        AND lower(trim(status)) NOT IN ('encerrada', 'cancelada', 'reprovada', 'excluida') AND ${seCriada}`)
      .bind(statusAgendamentoDaPerna(fase), p.id, jornada.solicitacao_id, novaId))
  }
  for (const { item, limites } of avaliacoes) {
    comandos.push(db.prepare(`UPDATE jornadas_voo SET horario_pouso = ?, horario_corte = ?, status = 'encerrada',
        minutos_jornada = ?, nivel_alerta = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ? AND ${seCriada}`)
      .bind(ultimaMantida.horario_pouso, corte, limites.minutos_jornada, limites.nivel_alerta, item.id, novaId))
  }
  comandos.push(concluirTrechosDaJornada(db, jornada.solicitacao_id, jornada.id))
  const resultados = await db.batch(comandos)
  if (!resultados[0]?.meta?.changes) return c.json({ error: 'agendamento_ou_jornada_alterados', detail: 'A jornada foi alterada por outra pessoa. Atualize e tente novamente.' }, 409)

  const statusAgendamento = await sincronizarStatusAgendamentoVoo(db, jornada.solicitacao_id)
  const userId = await getAuthenticatedUserId(c)
  const diarios: ResultadoDiarioAutomatico[] = []
  for (const p of novas) diarios.push(await sincronizarRascunhoSemPerderHorarios(db, p.id, userId))
  return c.json({
    jornada_encerrada_id: jornada.id, jornada_id: novaId, numero_jornada: Number(numero?.proximo || 1), data: apresentacao.slice(0, 10),
    trechos: novas.map(({ id, numero: n, horario_ac }) => ({ id, numero: n, horario_ac })),
    status_agendamento: statusAgendamento,
    diario_bordo: diarios.find(d => d.status === 'dados_incompletos' || d.status === 'mes_fechado') || diarios[0],
  }, 201)
})
