import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { lerHistorico, registrarSinal, LIMITE_SINAL_S } from '../lib/rastreioHistorico'
import { validarPontosGps } from '../lib/gpsTripulante'
import { authenticatedColaborador, requireFlightCrewOrOperationsWriteAccess, requireShareInternal } from '../lib/auth'
import { checkRateLimit, clientIp } from '../lib/cache'
import { buscarResultadoPosicoes, RADAR_SBCY, type RadarRegional, configurarProvedor, configurarCacheCompartilhado, provedorIndisponivel, normalizarMatricula, type PosicaoAeronave, type ResultadoConsulta } from '../lib/adsbProvider'
import { jornadaOperacionalDisponivel, statusAgendamentoComJornadaSql } from '../lib/flightStatus'
import { parseCoord } from '../lib/geo'

export type RastreioBindings = { SHARE_DB: D1Database; CACHE_KV: KVNamespace; RATE_LIMITER: DurableObjectNamespace; INTERNAL_TOKEN?: string; ADSB_PROVIDER?: string; ADSB_REGIONAL_API_KEY?: string }
type Variables = Record<string, never>
export const rastreioRoutes = new Hono<{ Bindings: RastreioBindings; Variables: Variables }>()

type Coord = { lat: number; lon: number }
type PernaOperacao = {
  id: string; numero: number; jornada_numero: number
  origem: string; destino: string; status: string
  horario_ac: string | null; horario_dep: string | null; horario_pouso: string | null; horario_corte: string | null
  horario_ac_user_id: string | null; horario_dep_user_id: string | null
  horario_pouso_user_id: string | null; horario_corte_user_id: string | null
  horario_ac_usuario_nome: string | null; horario_dep_usuario_nome: string | null
  horario_pouso_usuario_nome: string | null; horario_corte_usuario_nome: string | null
  origem_coord: Coord | null; destino_coord: Coord | null
}

const STATUS_EM_SOLO = ['em_solo', 'em solo', 'pousado']

/** O corte da última perna encerra a exibição no painel, mas não apaga o histórico do agendamento. */
export function vooFinalizadoPorCorte(pernas: Array<Pick<PernaOperacao, 'horario_corte' | 'status'>>): boolean {
  const ultimaPerna = pernas[pernas.length - 1]
  return Boolean(ultimaPerna && (ultimaPerna.horario_corte || String(ultimaPerna.status || '').trim().toLowerCase() === 'cortado'))
}

rastreioRoutes.get('/api/rastreio/aeronave/matricula/:matricula', async (c) => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  if (!(await checkRateLimit(c, `rastreio-matricula:${clientIp(c)}`, 120))) {
    return c.json({ error: 'Limite de requisições atingido, tente novamente em instantes' }, 429)
  }

  c.header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
  const identificador = c.req.param('matricula').replace(/-/g, '').trim().toUpperCase()
  if (!/^(?:[0-9A-F]{6}|[A-Z0-9]{3,10})$/.test(identificador)) {
    return c.json({ error: 'matricula_ou_hex_invalido' }, 400)
  }

  prepararProvedor(c.env)
  try {
    const porHex = /^[0-9A-F]{6}$/.test(identificador)
    const { posicoes, disponivel } = await buscarResultadoPosicoes({
      hex: porHex ? [identificador] : [],
      matriculas: porHex ? [] : [identificador],
    })
    if (!disponivel) return c.json({ error: 'provedor_adsb_indisponivel' }, 503)

    const correspondentes = posicoes.filter((posicao) => porHex
      ? posicao.hex === identificador
      : normalizarMatricula(posicao.matricula || '') === identificador || normalizarMatricula(posicao.callsign || '') === identificador)
    return c.json({ ac: correspondentes.map((posicao) => ({
      hex: posicao.hex,
      r: posicao.matricula,
      flight: posicao.callsign,
      lat: posicao.lat,
      lon: posicao.lon,
      alt_baro: posicao.no_solo ? 'ground' : posicao.alt_ft,
      gs: posicao.gs_kt,
      track: posicao.rumo_graus,
      nav_heading: posicao.rumo_graus,
      baro_rate: posicao.vs_fpm,
      squawk: posicao.squawk,
      seen_pos: posicao.visto_ha_s,
    })) })
  } catch {
    return c.json({ error: 'erro_ao_buscar_dados_adsb' }, 502)
  }
})

/** Coordenadas do D1 podem vir em decimais, JSON ou GMS (15° S, 56° W).
 *  Usar o mesmo parser de coordenadas do AISWEB, em vez de Number() apenas. */
export function coordenadaAerodromo(valor: unknown): Coord | null {
  let latRaw: unknown
  let lonRaw: unknown
  if (valor && typeof valor === 'object') {
    const objeto = valor as Record<string, unknown>
    latRaw = objeto.lat ?? objeto.latitude
    lonRaw = objeto.lon ?? objeto.lng ?? objeto.longitude
  } else {
    const texto = String(valor ?? '').trim()
    if (texto.startsWith('{')) {
      try { return coordenadaAerodromo(JSON.parse(texto) as unknown) } catch { return null }
    }
    const partes = texto.split(/\s*[,;|]\s*/)
    if (partes.length === 2) [latRaw, lonRaw] = partes
    else {
      const decimalComEspaco = texto.match(/^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/)
      if (!decimalComEspaco) return null
      latRaw = decimalComEspaco[1]
      lonRaw = decimalComEspaco[2]
    }
  }
  const lat = parseCoord(latRaw)
  const lon = parseCoord(lonRaw)
  return lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
    ? { lat, lon } : null
}

function icao(valor: unknown): string {
  return String(valor || '').trim().toUpperCase()
}

function statusRastreio(posicao: PosicaoAeronave | null, semIdentificador: boolean, indisponivel: boolean): string {
  if (semIdentificador) return 'sem_identificador'
  if (indisponivel) return 'indisponivel'
  if (!posicao || posicao.visto_ha_s === null || posicao.visto_ha_s < 0 || posicao.visto_ha_s > LIMITE_SINAL_S) return 'sem_sinal'
  if (posicao.visto_ha_s > 30) return 'atrasado'
  return 'ao_vivo'
}

export function statusOperacaoRastreio(statusBruto: string, rastreio: PosicaoAeronave | null): 'acionado' | 'em_voo' | 'em_solo' | 'aguardando' | 'encerrada' {
  const normalizado = String(statusBruto || '').trim().toLowerCase()
  if (['encerrada', 'concluida'].includes(normalizado)) return 'encerrada'
  // O sinal atual também vale quando a tripulação ainda não preencheu AC/DEP/POU.
  if (rastreio && rastreio.visto_ha_s !== null && rastreio.visto_ha_s >= 0 && rastreio.visto_ha_s <= 30) {
    if (!rastreio.no_solo) return 'em_voo'
    return normalizado === 'aprovada' ? 'aguardando' : 'em_solo'
  }
  if (STATUS_EM_SOLO.includes(normalizado)) return 'em_solo'
  if (normalizado === 'acionado') return 'acionado'
  return ['decolado', 'em_voo'].includes(normalizado) ? 'em_voo' : 'aguardando'
}

/** Cron e painel compartilham uma única consulta ao provedor via Durable Object (cache de 20 s, uma instância global). */
function prepararProvedor(env: RastreioBindings, frota = false): void {
  configurarProvedor(env.ADSB_PROVIDER, env.ADSB_REGIONAL_API_KEY)
  const limiter = env.RATE_LIMITER
  if (!limiter?.idFromName) {
    configurarCacheCompartilhado(undefined)
    return
  }
  configurarCacheCompartilhado(async (hex, matriculas) => {
    try {
      const id = limiter.idFromName('adsb-frota-compartilhado-v1')
      const resposta = await limiter.get(id).fetch('https://adsb-frota/adsb-frota', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hex, matriculas, frota }),
      })
      if (!resposta.ok) return null
      const dados = await resposta.json() as ResultadoConsulta
      return Array.isArray(dados.posicoes) && typeof dados.disponivel === 'boolean' ? dados : null
    } catch {
      return null
    }
  })
}

/** Uma aeronave não pode alimentar dois agendamentos simultaneamente. Prioriza o horário mais próximo. */
export function selecionarAgendamentosParaRastreio<T extends { id: string; aeronave_id: string | null; horario_previsto_agendamento: string | null; data_agendada: string }>(itens: T[], agora = Date.now()): T[] {
  const escolhidos = new Map<string, T>()
  const prioridade = (item: T) => {
    const estado = 'status_bruto' in item ? String(item.status_bruto).trim().toLowerCase() : ''
    if (['decolado', 'em_voo', 'em_rota'].includes(estado)) return 2
    return Number(['acionado', ...STATUS_EM_SOLO].includes(estado))
  }
  const distancia = (item: T) => {
    const inicio = Date.parse(item.horario_previsto_agendamento || `${String(item.data_agendada).slice(0, 10)}T15:00:00Z`)
    return Number.isFinite(inicio) ? Math.abs(inicio - agora) : Infinity
  }
  for (const item of itens) {
    const chave = item.aeronave_id || item.id
    const anterior = escolhidos.get(chave)
    if (!anterior || prioridade(item) > prioridade(anterior)
      || (prioridade(item) === prioridade(anterior) && distancia(item) < distancia(anterior))) escolhidos.set(chave, item)
  }
  return [...escolhidos.values()]
}

/** Busca as coordenadas dos aeródromos em lotes (limite de parâmetros do D1). */
async function coordenadasPorIcao(db: D1Database, icaos: string[]): Promise<Map<string, Coord | null>> {
  const unicos = [...new Set(icaos.filter(Boolean))]
  const resultado = new Map<string, Coord | null>()
  for (let i = 0; i < unicos.length; i += 50) {
    const lote = unicos.slice(i, i + 50)
    const rows = await db.prepare(`SELECT upper(trim(designativo_icao)) AS icao, coordenadas FROM aerodromo
      WHERE upper(trim(designativo_icao)) IN (${lote.map(() => '?').join(', ')})`).bind(...lote).all<{ icao: string; coordenadas: string | null }>()
    for (const row of rows.results || []) resultado.set(row.icao, coordenadaAerodromo(row.coordenadas))
  }
  return resultado
}

/** Todas as pernas (da jornada principal) de cada solicitação, em ordem: jornada, depois número da perna. */
async function buscarPernas(db: D1Database, solicitacaoIds: string[]): Promise<Map<string, Omit<PernaOperacao, 'origem_coord' | 'destino_coord'>[]>> {
  const porSolicitacao = new Map<string, Omit<PernaOperacao, 'origem_coord' | 'destino_coord'>[]>()
  for (let i = 0; i < solicitacaoIds.length; i += 50) {
    const lote = solicitacaoIds.slice(i, i + 50)
    const rows = await db.prepare(`
    SELECT j.solicitacao_id, j.numero_jornada, p.id, p.numero, p.origem, p.destino, p.status,
      p.horario_ac, p.horario_dep, p.horario_pouso, p.horario_corte,
      p.horario_ac_user_id, p.horario_dep_user_id, p.horario_pouso_user_id, p.horario_corte_user_id,
      COALESCE(NULLIF(trim(u_ac.nome_exibicao), ''), NULLIF(trim(u_ac.nome_completo), '')) AS horario_ac_usuario_nome,
      COALESCE(NULLIF(trim(u_dep.nome_exibicao), ''), NULLIF(trim(u_dep.nome_completo), '')) AS horario_dep_usuario_nome,
      COALESCE(NULLIF(trim(u_pou.nome_exibicao), ''), NULLIF(trim(u_pou.nome_completo), '')) AS horario_pouso_usuario_nome,
      COALESCE(NULLIF(trim(u_cor.nome_exibicao), ''), NULLIF(trim(u_cor.nome_completo), '')) AS horario_corte_usuario_nome
    FROM jornadas_voo j
    JOIN pernas_jornada_voo p ON p.jornada_id = j.id
    LEFT JOIN user_profiles u_ac ON u_ac.id = p.horario_ac_user_id
    LEFT JOIN user_profiles u_dep ON u_dep.id = p.horario_dep_user_id
    LEFT JOIN user_profiles u_pou ON u_pou.id = p.horario_pouso_user_id
    LEFT JOIN user_profiles u_cor ON u_cor.id = p.horario_corte_user_id
    WHERE j.jornada_principal_id IS NULL AND j.solicitacao_id IN (${lote.map(() => '?').join(', ')})
    ORDER BY j.solicitacao_id, j.numero_jornada, p.numero`).bind(...lote).all<any>()
    for (const row of rows.results || []) {
      const lista = porSolicitacao.get(row.solicitacao_id) || []
      lista.push({
        id: row.id, numero: row.numero, jornada_numero: row.numero_jornada,
        origem: icao(row.origem), destino: icao(row.destino), status: String(row.status || 'programada'),
        horario_ac: row.horario_ac || null, horario_dep: row.horario_dep || null,
        horario_pouso: row.horario_pouso || null, horario_corte: row.horario_corte || null,
        horario_ac_user_id: row.horario_ac_user_id || null, horario_dep_user_id: row.horario_dep_user_id || null,
        horario_pouso_user_id: row.horario_pouso_user_id || null, horario_corte_user_id: row.horario_corte_user_id || null,
        horario_ac_usuario_nome: row.horario_ac_usuario_nome || null, horario_dep_usuario_nome: row.horario_dep_usuario_nome || null,
        horario_pouso_usuario_nome: row.horario_pouso_usuario_nome || null, horario_corte_usuario_nome: row.horario_corte_usuario_nome || null,
      })
      porSolicitacao.set(row.solicitacao_id, lista)
    }
  }
  return porSolicitacao
}

export async function carregarVoosRastreio(env: RastreioBindings, solicitacaoId?: string, somenteColeta = false) {
  prepararProvedor(env, true)
  const db = env.SHARE_DB
  const aeronaveSchema = await db.prepare("SELECT name FROM pragma_table_info('aeronave')").all<{ name: string }>()
  const possuiIcaoHex = (aeronaveSchema.results || []).some((column) => column.name === 'icao_hex')
  const colunaIcaoHex = possuiIcaoHex ? 'a.icao_hex' : 'NULL AS icao_hex'

  // Status operacional vem da ÚLTIMA PERNA da jornada mais recente (decolado / acionado / em_solo / aprovada ...)
  const jornadaDisponivel = await jornadaOperacionalDisponivel(db)
  const statusSql = statusAgendamentoComJornadaSql(jornadaDisponivel)

  const agora = Date.now()
  const hoje = "date(?1, '-3 hours')"
  const naData = (alias: 's' | 'v') => `date(${alias}.data_agendada) <= ${hoje}
    AND date(${alias}.data_agendada, '+' || (max(COALESCE(${alias}.dias_duracao, 1), 1) - 1) || ' days') >= ${hoje}`
  const pernasAindaEmOperacao = jornadaDisponivel ? `OR EXISTS (
    SELECT 1 FROM jornadas_voo j
    JOIN pernas_jornada_voo p ON p.jornada_id = j.id
    WHERE j.solicitacao_id = s.id AND j.jornada_principal_id IS NULL
      AND lower(trim(j.status)) NOT IN ('encerrada', 'cancelada')
      AND p.horario_corte IS NULL AND lower(trim(p.status)) NOT IN ('cortado', 'cancelada')
      AND datetime(COALESCE(p.horario_pouso, p.horario_dep, p.horario_ac)) >= datetime(?1, '-36 hours')
  )` : ''
  const rows = await db.prepare(`
    WITH base AS (
      SELECT s.*, ${statusSql} AS status_calc
      FROM solicitacoes_reserva_voo s
      WHERE ${solicitacaoId ? 's.id = ?2' : 's.solicitacao_origem_id IS NULL AND s.excluida_em IS NULL'}
    )
    SELECT s.id, s.numero_voo, s.solicitacao_origem_id, v.id AS vinculado_hoje, CASE WHEN ${naData('s')} THEN 1 ELSE 0 END AS agendamento_hoje,
      v.origem AS origem_vinculada, v.destino AS destino_vinculado, v.horario_previsto_agendamento AS horario_vinculado,
      s.status_calc AS status_bruto, s.aeronave_id,
      s.origem, s.destino, s.data_agendada, s.horario_previsto_agendamento, a.matricula_registro, a.modelo, ${colunaIcaoHex},
      COALESCE(hs.nome, cl.razao_social) AS cotista_nome,
      COALESCE(tp.nome_completo, fp.nome_completo) AS piloto_nome,
      COALESCE(tc.nome_completo, fc.nome_completo) AS copiloto_nome
    FROM base s
    LEFT JOIN solicitacoes_reserva_voo v ON v.id = ${solicitacaoId ? 'NULL' : `(
      SELECT v.id FROM solicitacoes_reserva_voo v
      WHERE v.solicitacao_origem_id = s.id AND v.excluida_em IS NULL
        AND lower(trim(v.status)) = 'aprovada' AND ${naData('v')}
      ORDER BY v.data_agendada, v.horario_previsto_agendamento, v.criado_em, v.id LIMIT 1
    )`}
    LEFT JOIN aeronave a ON a.id = s.aeronave_id
    LEFT JOIN hold_socios hs ON hs.id = s.socio_id
    LEFT JOIN cliente cl ON cl.id = s.cliente_id
    LEFT JOIN tripulacao tp ON tp.id = s.piloto_id
    LEFT JOIN tripulacao_freelancer fp ON fp.id = s.piloto_id
    LEFT JOIN tripulacao tc ON tc.id = s.copiloto_id
    LEFT JOIN tripulacao_freelancer fc ON fc.id = s.copiloto_id
    ${solicitacaoId ? '' : `WHERE s.status_calc IN ('aprovada', 'decolado', 'acionado', 'em_solo', 'em solo', 'pousado')
      AND ((${naData('s')}) OR v.id IS NOT NULL ${pernasAindaEmOperacao})`}
    ORDER BY s.criado_em DESC`).bind(new Date(agora).toISOString(), ...(solicitacaoId ? [solicitacaoId] : [])).all<any>()

  const itens = rows.results || []
  const idsOperacao = itens.map((item) => item.solicitacao_origem_id || item.id)

  // Pernas reais de cada operação: a perna é a referência de rota, não a solicitação
  const pernasPorSolicitacao = jornadaDisponivel
    ? await buscarPernas(db, [...new Set<string>(idsOperacao)])
    : new Map<string, Omit<PernaOperacao, 'origem_coord' | 'destino_coord'>[]>()
  // Uma perna anterior cortada não encerra um voo com outra perna ainda aberta.
  // O acesso por ID continua retornando todas as pernas, mesmo após o último corte.
  const itensParaRastreio = solicitacaoId
    ? itens
    : itens.filter((item) => item.vinculado_hoje || !vooFinalizadoPorCorte(pernasPorSolicitacao.get(item.id) || []))
  // A frota completa entra na consulta também no cron: assim cron e painel usam a mesma chave de cache compartilhado (1 consulta a cada 20 s para todos).
  const aeronavesRegistradas = solicitacaoId ? [] : ((await db.prepare(`
    SELECT a.id, a.matricula_registro, a.modelo, ${colunaIcaoHex}
    FROM aeronave a
    WHERE trim(COALESCE(a.matricula_registro, '')) <> ''
  `).all<{ id: string; matricula_registro: string; modelo: string | null; icao_hex: string | null }>()).results || [])
  const coordenadas = somenteColeta ? new Map<string, Coord | null>() : await coordenadasPorIcao(db, [
    ...itensParaRastreio.flatMap((item) => [icao(item.origem), icao(item.destino), icao(item.origem_vinculada), icao(item.destino_vinculado)]),
    ...itensParaRastreio.flatMap((item) => (pernasPorSolicitacao.get(item.solicitacao_origem_id || item.id) || []).flatMap((perna) => [perna.origem, perna.destino])),
  ])

  const emVoo = solicitacaoId ? [] : selecionarAgendamentosParaRastreio(itensParaRastreio.map(item => {
    const pernas = pernasPorSolicitacao.get(item.id) || []
    if (item.vinculado_hoje && (vooFinalizadoPorCorte(pernas) || (!item.agendamento_hoje && !pernas.length))) {
      return { ...item, status_bruto: 'aprovada', horario_previsto_agendamento: item.horario_vinculado }
    }
    return item
  }), agora)
  // Cron não deve consumir a cota diária dos provedores gratuitos quando não há nenhum voo elegível para gravar histórico.
  if (somenteColeta && emVoo.length === 0) return []
  const alvosRastreio = solicitacaoId ? emVoo : [...emVoo, ...aeronavesRegistradas]
  const { posicoes, disponivel } = await buscarResultadoPosicoes({
    hex: [...new Set(alvosRastreio.map((item) => item.icao_hex).filter(Boolean))],
    matriculas: [...new Set(alvosRastreio.map((item) => item.matricula_registro).filter(Boolean))],
  })
  const porChave = new Map<string, PosicaoAeronave>()
  const matriculasEsperadas = new Set([...emVoo, ...aeronavesRegistradas].map((item) => normalizarMatricula(item.matricula_registro || '')).filter(Boolean))
  posicoes.forEach((item) => {
    porChave.set(item.hex.toUpperCase(), item)
    if (item.matricula) porChave.set(normalizarMatricula(item.matricula), item)
    // Algumas estações fornecem apenas o callsign. Só associar se ele for
    // exatamente a matrícula cadastrada, evitando vincular um voo de terceiros.
    const callsign = normalizarMatricula(item.callsign || '')
    if (callsign && matriculasEsperadas.has(callsign)) porChave.set(callsign, item)
  })
  // Aprende o HEX Mode-S somente quando matrícula/callsign coincide exatamente
  // com o cadastro; nunca infere o endereço a partir do modelo ou designador ICAO.
  if (possuiIcaoHex) {
    const hexPorAeronave = new Map<string, string>()
    for (const alvo of [...emVoo, ...aeronavesRegistradas]) {
      const matricula = normalizarMatricula(alvo.matricula_registro || '')
      if (!alvo.aeronave_id || alvo.icao_hex || !matricula) continue
      const posicao = porChave.get(matricula)
      const identidade = normalizarMatricula(posicao?.matricula || posicao?.callsign || '')
      if (posicao?.hex && identidade === matricula) hexPorAeronave.set(alvo.aeronave_id, posicao.hex)
    }
    if (hexPorAeronave.size) {
      await db.batch([...hexPorAeronave.entries()].map(([aeronaveId, hex]) =>
        db.prepare("UPDATE aeronave SET icao_hex = ?1 WHERE id = ?2 AND (icao_hex IS NULL OR trim(icao_hex) = '')").bind(hex, aeronaveId)
      ))
    }
  }

  const indisponivel = !disponivel

  const selecionados = new Set(emVoo.map((item) => item.id))
  const voosAgendados = itensParaRastreio.map((item) => {
    const identificador = String(item.icao_hex || '').trim().toUpperCase()
    const matricula = String(item.matricula_registro || '').trim().toUpperCase()
    const rastreio = selecionados.has(item.id) ? (porChave.get(identificador) || porChave.get(normalizarMatricula(matricula)) || null) : null
    const pernasOperacao = pernasPorSolicitacao.get(item.solicitacao_origem_id || item.id) || []
    const rotaVinculada = item.vinculado_hoje && (vooFinalizadoPorCorte(pernasOperacao) || (!item.agendamento_hoje && !pernasOperacao.length))
    const status = statusOperacaoRastreio(rotaVinculada ? 'aprovada' : item.status_bruto, rastreio)
    const semIdentificador = !/^[0-9A-F]{6}$/.test(identificador) && !matricula

    const pernas: PernaOperacao[] = (item.solicitacao_origem_id ? pernasOperacao.filter(perna => perna.id === item.id) : pernasOperacao).map((perna) => ({
      ...perna,
      origem_coord: coordenadas.get(perna.origem) ?? null,
      destino_coord: coordenadas.get(perna.destino) ?? null,
    }))
    const abertas = pernas.filter(perna => !perna.horario_corte && !['cortado', 'cancelada'].includes(perna.status.toLowerCase()))
    const iniciadas = abertas.filter(perna => perna.horario_ac || perna.horario_dep)
    const pernaAtual = iniciadas[iniciadas.length - 1] ?? abertas[0]
      ?? (rotaVinculada ? null : pernas[pernas.length - 1]) ?? null
    const origem = pernaAtual?.origem || icao(rotaVinculada ? item.origem_vinculada : item.origem) || null
    const destino = pernaAtual?.destino || icao(rotaVinculada ? item.destino_vinculado : item.destino) || null

    return {
      id: item.id as string, sem_agendamento: false, agendamento_hoje: item.agendamento_hoje === 1, data_agendada: item.data_agendada, status_agendamento: item.status_bruto, numero_voo: item.numero_voo || null, status, aeronave_id: item.aeronave_id || null,
      matricula_registro: item.matricula_registro || null, modelo: item.modelo || null, icao_hex: item.icao_hex || null,
      // rota da PERNA ATUAL (a da solicitação só entra se ainda não há perna)
      origem, destino,
      origem_coord: origem ? coordenadas.get(origem) ?? null : null,
      destino_coord: destino ? coordenadas.get(destino) ?? null : null,
      perna_atual: pernaAtual, pernas,
      trilha_id: pernaAtual?.id ?? (rotaVinculada ? item.vinculado_hoje as string : item.id as string),
      operacao_id: (item.solicitacao_origem_id || item.id) as string,
      horario_previsto_agendamento: item.horario_previsto_agendamento || null,
      cotista_nome: item.cotista_nome || null, piloto_nome: item.piloto_nome || null, copiloto_nome: item.copiloto_nome || null,
      rastreio, rastreio_status: statusRastreio(rastreio, semIdentificador, indisponivel),
      fonte_rastreio: rastreio?.fonte || null,
    }
  })
  // A aeronave só é suprimida da lista sem agendamento quando o voo dela já a mostra no painel com sinal; agendamento sem sinal, atrasado ou em solo não pode esconder uma aeronave transmitindo.
  const aeronavesComOperacao = new Set(
    voosAgendados
      .filter((voo) => Boolean(voo.rastreio && voo.rastreio.visto_ha_s !== null && voo.rastreio.visto_ha_s >= 0 && voo.rastreio.visto_ha_s <= LIMITE_SINAL_S
        && (voo.status !== 'aguardando' || (voo.rastreio_status === 'ao_vivo' && !voo.rastreio.no_solo))))
      .map((voo) => String(voo.aeronave_id || '')).filter(Boolean),
  )
  const voosSemAgendamento = aeronavesRegistradas.flatMap((aeronave) => {
    if (aeronavesComOperacao.has(aeronave.id)) return []
    const identificador = String(aeronave.icao_hex || '').trim().toUpperCase()
    const matricula = String(aeronave.matricula_registro || '').trim().toUpperCase()
    const rastreio = (identificador && porChave.get(identificador)) || porChave.get(normalizarMatricula(matricula)) || null
    if (!rastreio || rastreio.visto_ha_s === null || rastreio.visto_ha_s < 0 || rastreio.visto_ha_s > LIMITE_SINAL_S) return []
    const status = rastreio.no_solo ? 'em_solo' : rastreio.visto_ha_s <= 30 ? 'em_voo' : 'aguardando'
    return [{
      id: `adsb:${aeronave.id}`, sem_agendamento: true, agendamento_hoje: false, data_agendada: null, status_agendamento: null,
      numero_voo: rastreio.callsign || null, status, aeronave_id: aeronave.id,
      matricula_registro: aeronave.matricula_registro, modelo: aeronave.modelo || null, icao_hex: aeronave.icao_hex || null,
      origem: null, destino: null, origem_coord: null, destino_coord: null,
      horario_previsto_agendamento: null, cotista_nome: null, piloto_nome: null, copiloto_nome: null,
      perna_atual: null, pernas: [], rastreio, trilha_id: null, operacao_id: null,
      rastreio_status: statusRastreio(rastreio, false, indisponivel), fonte_rastreio: rastreio.fonte,
    }]
  })
  const voos = [...voosAgendados, ...voosSemAgendamento]

  const completos = []
  for (const voo of voos) {
    let gravacaoRastreio: 'indisponivel' | null = null
    if (!solicitacaoId && selecionados.has(voo.id) && voo.trilha_id && voo.operacao_id) {
      try {
        const estacionadoAntesDoVoo = voo.status === 'aguardando' && voo.rastreio?.no_solo
        const sinal = estacionadoAntesDoVoo && !await db.prepare(
          'SELECT 1 FROM rastreio_posicoes WHERE solicitacao_id = ?1 AND trilha_id = ?2 LIMIT 1',
        ).bind(voo.operacao_id, voo.trilha_id).first() ? null : voo.rastreio
        await registrarSinal(db, voo.operacao_id, voo.trilha_id, sinal, indisponivel)
      } catch (erro) {
        gravacaoRastreio = 'indisponivel'
        console.warn('[rastreio] falha ao registrar sinal', voo.id, erro instanceof Error ? erro.message : erro)
      }
    }
    if (somenteColeta) continue
    const historico = voo.operacao_id
      ? await lerHistorico(db, voo.operacao_id, voo.id !== voo.operacao_id ? voo.id : undefined)
      : { trilha: [], eventos: [], disponivel: false }
    completos.push({ ...voo, trilha: historico.trilha, eventos_rastreio: historico.eventos,
      historico_disponivel: historico.disponivel, gravacao_rastreio: gravacaoRastreio })
  }
  return completos
}

/** O cron persiste as posições sem carregar o mapa nem reler as trilhas completas. */
export async function coletarRastreioAgendado(env: RastreioBindings) {
  await carregarVoosRastreio(env, undefined, true)
}

// Radar informativo regional, não cria operações nem registra trajetórias de terceiros.
rastreioRoutes.get('/api/interno/radar/sbcy', async (c) => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  if (!(await checkRateLimit(c, `radar-sbcy:${clientIp(c)}`, 12))) return c.json({ error: 'limite_de_requisicoes' }, 429)
  c.header('Cache-Control', 'private, no-store')
  const chave = c.env.ADSB_REGIONAL_API_KEY?.trim()
  if (!chave) return c.json({ ...RADAR_SBCY, disponivel: false, configurado: false, atualizado_em: null, aeronaves: [] })
  // Uma única instância global por região, inclusive com várias TVs/POPs.
  const id = c.env.RATE_LIMITER.idFromName('radar-regional-sbcy-v2')
  const resposta = await c.env.RATE_LIMITER.get(id).fetch('https://rate-limiter/radar-sbcy', { method: 'POST' })
  if (!resposta.ok) return c.json({ ...RADAR_SBCY, disponivel: false, configurado: true, atualizado_em: null, aeronaves: [] }, 503)
  const dados = await resposta.json<RadarRegional>()
  return c.json({ ...RADAR_SBCY, configurado: true, ...dados })
})

rastreioRoutes.get('/api/interno/voos-em-operacao', async (c) => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  if (!(await checkRateLimit(c, `rastreio:${clientIp(c)}`, 120))) return c.json({ error: 'Limite de requisições atingido, tente novamente em instantes' }, 429)
  c.header('Cache-Control', 'private, no-store')
  const voos = await carregarVoosRastreio(c.env)
  // Reservas sem sinal nem histórico aguardam no cronograma. Perder o sinal não remove o voo acompanhado.
  const voosAgendamento = voos.filter((voo) => !voo.sem_agendamento
    && (voo.status !== 'aguardando' || (voo.rastreio_status === 'ao_vivo' && !voo.rastreio?.no_solo) || voo.trilha.length > 0))
  const aeronavesVisiveis = new Set(voosAgendamento.map((voo) => String(voo.aeronave_id || '')).filter(Boolean))
  const voosSemAgendamentoVisiveis = voos.filter((voo) => voo.sem_agendamento
    && Boolean(voo.rastreio && voo.rastreio.visto_ha_s !== null && voo.rastreio.visto_ha_s >= 0 && voo.rastreio.visto_ha_s <= LIMITE_SINAL_S)
    && !aeronavesVisiveis.has(String(voo.aeronave_id || '')))
  return c.json({ atualizado_em: new Date().toISOString(), provedor_indisponivel: provedorIndisponivel(), voos: [...voosAgendamento, ...voosSemAgendamentoVisiveis] })
})

rastreioRoutes.get('/api/interno/solicitacoes/:id/rastreio', async (c) => {
  if (!(await requireShareInternal(c))) return c.json({ error: 'internal_auth_required' }, 401)
  if (!(await checkRateLimit(c, `rastreio-historico:${clientIp(c)}`, 120))) return c.json({ error: 'Limite de requisições atingido, tente novamente em instantes' }, 429)
  c.header('Cache-Control', 'private, no-store')
  const voos = await carregarVoosRastreio(c.env, c.req.param('id'))
  if (!voos.length) return c.json({ error: 'agendamento_nao_encontrado' }, 404)
  return c.json(voos[0])
})

// Escopo por voo: identidade e escala sempre verificadas antes do provedor ou D1.
rastreioRoutes.get('/api/colaborador/meus-voos/:id/acompanhamento', async c => {
  const id = c.req.param('id')
  if (!(await requireFlightCrewOrOperationsWriteAccess(c, id))) return c.json({ error: 'Acesso ao voo negado.' }, 403)
  if (!(await checkRateLimit(c, `trip-live:${clientIp(c)}`, 120))) return c.json({ error: 'Aguarde para atualizar.' }, 429)
  c.header('Cache-Control', 'private, no-store')
  const voos = await carregarVoosRastreio(c.env, id)
  const voo = voos[0]
  if (!voo) return c.json({ error: 'Voo não encontrado.' }, 404)
  const agora = Date.now(), dep = Date.parse(voo.perna_atual?.horario_dep || '')
  const atual = !['encerrada','concluida','concluido','cancelada','cancelado','excluida'].includes(String(voo.status_agendamento || '').toLowerCase()) && !vooFinalizadoPorCorte(voo.pernas) && (
    voo.agendamento_hoje
    || (Number.isFinite(dep) && dep <= agora && agora - dep < 36 * 3600_000))
  let posicao: PosicaoAeronave | null = null
  let indisponivel = false
  if (atual) {
    prepararProvedor(c.env)
    try {
      const { posicoes, disponivel } = await buscarResultadoPosicoes({ hex: voo.icao_hex ? [voo.icao_hex] : [], matriculas: voo.matricula_registro ? [voo.matricula_registro] : [] })
      posicao = posicoes.find(p => (voo.icao_hex && p.hex.toUpperCase() === voo.icao_hex.toUpperCase())
        || (voo.matricula_registro && normalizarMatricula(p.matricula || p.callsign || '') === normalizarMatricula(voo.matricula_registro))) || null
      indisponivel = !disponivel
    } catch { indisponivel = true }
  }
  const idade = posicao?.visto_ha_s
  const observado = idade != null && idade >= 0 ? new Date(posicao?.observado_em_ms ?? (Date.now() - idade * 1000)).toISOString() : null
  return c.json({ ...voo, rastreio: posicao, rastreio_status: atual ? statusRastreio(posicao, false, indisponivel) : 'historico', observado_em: observado, consultado_em: new Date(agora).toISOString() })
})

rastreioRoutes.post('/api/colaborador/meus-voos/:id/posicoes-gps', bodyLimit({ maxSize: 64000 }), async c => {
  const id = c.req.param('id'), usuario = await authenticatedColaborador(c)
  if (!usuario) return c.json({ error: 'Não autorizado.' }, 401)
  if (!(await requireFlightCrewOrOperationsWriteAccess(c, id))) return c.json({ error: 'Acesso ao voo negado.' }, 403)
  if (!(await checkRateLimit(c, `trip-gps:${usuario.id}`, 30))) return c.json({ error: 'Aguarde para sincronizar.' }, 429)
  if (Number(c.req.header('Content-Length') || 0) > 100_000) return c.json({ error: 'Lote muito grande.' }, 413)
  let pontos
  try { pontos = validarPontosGps((await c.req.json()).pontos) }
  catch (e) { return c.json({ error: e instanceof Error ? e.message : 'Lote inválido.' }, 400) }
  await c.env.SHARE_DB.batch(pontos.map(p => c.env.SHARE_DB.prepare(`INSERT OR IGNORE INTO rastreio_gps_tripulante
    (voo_id,user_id,ponto_id,lat,lon,registrado_em,precisao_m,alt_ft,gs_kt,rumo_graus)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(id,usuario.id,p.id,p.lat,p.lon,p.registrado_em,p.precisao_m,p.alt_ft,p.gs_kt,p.rumo_graus)))
  c.header('Cache-Control','private, no-store')
  return c.json({ recebidos: pontos.map(p => p.id), fonte: 'GPS_APARELHO' })
})
