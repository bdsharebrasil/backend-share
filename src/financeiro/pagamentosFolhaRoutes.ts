import { Hono } from 'hono'
import { extrairHolerite, extrairIdentidadeHolerite } from './holeriteOcr'
import { identidadeHoleriteCorresponde, validarHolerite } from './holerite'
import { usuarioPodeAcessarCaixaShare } from './access'
import { checkRateLimit } from '../lib/cache'
import {
  idDeterministicoPagamentoFolha,
  parcelaDecimoTerceiro,
  validarRegistroPagamentoFolha,
  type HoleritePagamentoFolha,
  type RegistrarPagamentoFolha,
  type RotuloPagamentoFolha,
} from './pagamentosFolha'

type Bindings = {
  SHARE_DB: D1Database
  SHARE_FILES?: R2Bucket
  FILES?: R2Bucket
  GEMINI_API_KEY?: string
  CACHE_KV: KVNamespace
  RATE_LIMITER: DurableObjectNamespace
}
type Variables = { userId: string | null }
type PagamentoAtual = {
  id: string
  rotulo: RotuloPagamentoFolha | null
  status: string
  lancamento_status: string | null
  valor_centavos: number
  tipo_pagamento: string
  data_pagamento: string | null
  data_prevista: string
  conta_pagamento_id: string | null
  holerite_url: string | null
  comprovante_url: string | null
  comprovantes_json: string | null
  holerite_dados_json: string | null
  observacoes: string | null
  idempotency_key: string | null
}
type EmpresaContexto = { empresaId: string; colaborador: { id: string; nome_completo: string; nome_exibicao: string | null; cpf: string | null; status: string | null } }

export const pagamentosFolhaRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()
const ROTULOS = new Set<RotuloPagamentoFolha>(['SALARIO', 'FERIAS', '13_P1', '13_P2', 'BENEFICIO', 'HORAS_VOO', 'EXTRA', 'RESCISAO', 'ADIANTAMENTO'])
const EXTENSOES: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
const TAMANHO_MAXIMO_ANEXO = 10 * 1024 * 1024
export const EMPRESA_FOLHA_SHARE = 'de09adbe-953a-45eb-b5a1-c24656b59b77'

function erro(c: any, error: string, status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 503) {
  return c.json({ error }, status)
}

async function autorizar(c: any): Promise<{ userId: string } | { resposta: Response }> {
  const userId = c.get('userId') as string | null
  const authorization = c.req.header('authorization')
  if (!userId || !authorization?.startsWith('Bearer ')) return { resposta: erro(c, 'nao_autorizado', 401) }


  const role = await c.env.SHARE_DB.prepare(`
    SELECT 1 FROM user_profiles p
     WHERE p.id = ? AND lower(replace(replace(trim(COALESCE(p.tipo_user, '')), ' ', '_'), '-', '_')) IN
       ('admin', 'administrador', 'gestor_master', 'gestormaster', 'financeiro_master', 'financeiromaster', 'rh')
    UNION ALL
    SELECT 1 FROM usuarios_funcoes f
     WHERE f.user_id = ? AND lower(replace(replace(trim(COALESCE(f.funcao, '')), ' ', '_'), '-', '_')) IN
       ('admin', 'administrador', 'gestor_master', 'gestormaster', 'financeiro_master', 'financeiromaster', 'rh')
    LIMIT 1`).bind(userId, userId).first()
  if (!role) return { resposta: erro(c, 'pagamentos_folha_nao_autorizado', 403) }
  return { userId }
}

async function empresasDoUsuario(db: D1Database, userId: string): Promise<string[]> {
  const rows = await db.prepare(`
    SELECT empresa_id FROM contratos_trabalho WHERE user_id = ? AND upper(COALESCE(status, '')) IN ('ATIVO', 'SUSPENSO')
    UNION
    SELECT empresa_id FROM usuarios_empresas WHERE usuario_id = ? AND upper(COALESCE(status, '')) = 'ATIVO'
  `).bind(userId, userId).all<{ empresa_id: string }>()
  return [...new Set((rows.results ?? []).map((row) => String(row.empresa_id)).filter(Boolean))]
}

async function resolverContextoColaborador(db: D1Database, userId: string, actorId: string, empresaSolicitada?: string | null): Promise<EmpresaContexto | null> {
  const colaborador = await db.prepare(`
    SELECT id, nome_completo, nome_exibicao, cpf, status FROM user_profiles WHERE id = ? LIMIT 1
  `).bind(userId).first<EmpresaContexto['colaborador']>()
  if (!colaborador) return null

  const [empresasColaborador, empresasAtor] = await Promise.all([
    empresasDoUsuario(db, userId),
    empresasDoUsuario(db, actorId),
  ])
  const empresaId = EMPRESA_FOLHA_SHARE
  if (empresaSolicitada && empresaSolicitada !== empresaId) return null
  if (empresasColaborador.length && !empresasColaborador.includes(empresaId)) return null
  if (!await db.prepare('SELECT id FROM empresa WHERE id = ?').bind(empresaId).first()) return null
  if (empresasAtor.length && !empresasAtor.includes(empresaId)) return null
  return { empresaId, colaborador }
}

async function validarColaboradorAtivo(db: D1Database, userId: string, actorId: string, empresaId?: string | null): Promise<EmpresaContexto | null> {
  const contexto = await resolverContextoColaborador(db, userId, actorId, empresaId)
  if (!contexto || ['inativo', 'inactive', 'desligado'].includes(String(contexto.colaborador.status ?? '').trim().toLowerCase())) return null
  return contexto
}

async function empresaDoHoleriteCorresponde(db: D1Database, empresaId: string, cnpj: string | null) {
  if (!cnpj) return true
  const empresa = await db.prepare('SELECT * FROM empresa WHERE id = ?').bind(empresaId).first<{ cnpj?: string | null }>()
  const somenteNumeros = (valor: string) => valor.replace(/\D/g, '')
  return !empresa?.cnpj || somenteNumeros(empresa.cnpj) === somenteNumeros(cnpj)
}

function queryPagamentos(empresaId: string, ano: number, mes: number) {
  return `SELECT p.*, l.id AS lancamento_rh_id,
      (SELECT json_group_array(json_object('id', c.id, 'url', c.url))
         FROM pagamentos_folha_comprovantes c WHERE c.pagamento_id = p.id) AS comprovantes_json
    FROM pagamentos_folha p
    LEFT JOIN lancamentos_financeiros_rh l ON l.origem_tipo = 'PAGAMENTO_FOLHA' AND l.origem_id = p.id
    WHERE p.empresa_id = ? AND p.competencia_ano = ? AND p.competencia_mes = ? AND p.status <> 'CANCELADO'
    ORDER BY COALESCE((SELECT nome_exibicao FROM user_profiles WHERE id = p.user_id),
                      (SELECT nome_completo FROM user_profiles WHERE id = p.user_id), p.user_id), p.user_id, p.rotulo`
}

function itemKey(requestKey: string, empresaId: string, rotulo: RotuloPagamentoFolha) {
  return `${requestKey}:${empresaId}:${rotulo}`
}

function holeriteEfetivo(item: RegistrarPagamentoFolha['itens'][number], payload: RegistrarPagamentoFolha): HoleritePagamentoFolha {
  return item.holerite ?? { url: payload.holerite_url, dados: payload.holerite_dados }
}

/** Só reutiliza documento já persistido para a mesma rubrica, valor e competência.
 * Nunca aceita uma leitura ou arquivo diferente como se fosse o documento anterior. */
function mesmoHoleriteSalvo(row: PagamentoAtual, item: RegistrarPagamentoFolha['itens'][number], holerite: HoleritePagamentoFolha, ignorarValor = false) {
  if (!holerite.url || !holerite.dados || !row.holerite_dados_json || row.status === 'CANCELADO'
    || row.rotulo !== item.rotulo || row.tipo_pagamento !== item.tipo_pagamento
    || (!ignorarValor && Number(row.valor_centavos) !== item.valor_centavos) || row.holerite_url !== holerite.url) return false
  try {
    return JSON.stringify(validarHolerite(JSON.parse(row.holerite_dados_json))) === JSON.stringify(holerite.dados)
  } catch { return false }
}

function primeiroDiaCompetencia(ano: number, mes: number) {
  return `${ano}-${String(mes).padStart(2, '0')}-01`
}

// Executada dentro do mesmo batch das alterações: uma baixa concorrente não
// pode ser desfeita nem permitir inclusão/exclusão parcial da competência.
function guardarCompetenciaAberta(db: D1Database, empresaId: string, payload: Pick<RegistrarPagamentoFolha,'user_id'|'ano'|'mes'>, rotulo?: RotuloPagamentoFolha) {
  return db.prepare(`SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM pagamentos_folha p LEFT JOIN lancamentos_financeiros_rh l
      ON l.origem_tipo='PAGAMENTO_FOLHA' AND l.origem_id=p.id
    WHERE p.empresa_id=? AND p.user_id=? AND p.competencia_ano=? AND p.competencia_mes=?
      AND (p.status='PAGO' OR l.status='PAGO')
      AND (? IS NULL OR p.rotulo = ?)
  ) THEN 1 ELSE json('pagamento_concorrente') END`).bind(empresaId,payload.user_id,payload.ano,payload.mes,rotulo ?? null,rotulo ?? null)
}

async function verificarContaPagamento(db: D1Database, contaId: string | null): Promise<boolean> {
  if (!contaId) return true
  const row = await db.prepare(`SELECT id FROM contas_bancarias WHERE id = ? AND COALESCE(ativo, 1) = 1 AND upper(COALESCE(tipo_caixa, 'SHARE')) = 'SHARE' LIMIT 1`).bind(contaId).first()
  return Boolean(row)
}

function assinaturaDeArquivoValida(tipo: string, bytes: ArrayBuffer): boolean {
  const conteudo = new Uint8Array(bytes)
  if (tipo === 'application/pdf') return new TextDecoder().decode(conteudo.subarray(0, 5)) === '%PDF-'
  if (tipo === 'image/png') return [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => conteudo[index] === byte)
  if (tipo === 'image/jpeg') return conteudo[0] === 255 && conteudo[1] === 216 && conteudo[2] === 255
  if (tipo === 'image/webp') return new TextDecoder().decode(conteudo.subarray(0, 4)) === 'RIFF' && new TextDecoder().decode(conteudo.subarray(8, 12)) === 'WEBP'
  return false
}

async function carregarAtuais(db: D1Database, empresaId: string, payload: Pick<RegistrarPagamentoFolha, 'user_id' | 'ano' | 'mes'>): Promise<PagamentoAtual[]> {
  const result = await db.prepare(`
    SELECT p.*, l.status AS lancamento_status,
      (SELECT json_group_array(json_object('id', c.id, 'url', c.url))
         FROM pagamentos_folha_comprovantes c WHERE c.pagamento_id = p.id) AS comprovantes_json
      FROM pagamentos_folha p
      LEFT JOIN lancamentos_financeiros_rh l ON l.origem_tipo = 'PAGAMENTO_FOLHA' AND l.origem_id = p.id
     WHERE p.empresa_id = ? AND p.user_id = ? AND p.competencia_ano = ? AND p.competencia_mes = ?
  `).bind(empresaId, payload.user_id, payload.ano, payload.mes).all<PagamentoAtual>()
  return result.results ?? []
}

async function idempotencyConflitante(db: D1Database, keys: string[], empresaId: string, payload: Pick<RegistrarPagamentoFolha, 'user_id' | 'ano' | 'mes'>): Promise<boolean> {
  if (!keys.length) return false
  const placeholders = keys.map(() => '?').join(', ')
  const [pagamentos, lancamentos] = await Promise.all([
    db.prepare(`SELECT idempotency_key, empresa_id, user_id, competencia_ano AS ano, competencia_mes AS mes, rotulo FROM pagamentos_folha WHERE idempotency_key IN (${placeholders})`).bind(...keys).all<{ idempotency_key: string; empresa_id: string; user_id: string; ano: number; mes: number; rotulo: string }>(),
    db.prepare(`SELECT l.idempotency_key, l.empresa_id, p.user_id, p.competencia_ano AS ano, p.competencia_mes AS mes, p.rotulo
      FROM lancamentos_financeiros_rh l JOIN pagamentos_folha p ON p.id = l.origem_id
      WHERE l.idempotency_key IN (${placeholders}) AND l.empresa_id = ? AND l.origem_tipo = 'PAGAMENTO_FOLHA'`).bind(...keys, empresaId).all<{ idempotency_key: string; empresa_id: string; user_id: string; ano: number; mes: number; rotulo: string }>(),
  ])
  return [...(pagamentos.results ?? []), ...(lancamentos.results ?? [])].some((row) => {
    const rotuloEsperado = row.idempotency_key.slice(row.idempotency_key.lastIndexOf(':') + 1)
    return row.empresa_id !== empresaId || row.user_id !== payload.user_id || Number(row.ano) !== payload.ano || Number(row.mes) !== payload.mes || row.rotulo !== rotuloEsperado
  })
}

function validarUrlAnexo(url: string | null, tipo: 'holerite' | 'comprovante', contexto: EmpresaContexto, payload: RegistrarPagamentoFolha): boolean {
  if (!url) return true
  if (!url.startsWith('/api/financeiro/pagamentos-folha/anexos?')) return false
  const key = new URL(url, 'https://share-brasil.invalid').searchParams.get('key')
  if (!key) return false
  const esperado = new RegExp(`^financeiro/pagamentos-folha/${contexto.empresaId}/${payload.ano}/${String(payload.mes).padStart(2, '0')}/${payload.user_id}/${tipo}/[A-Za-z0-9-]+\\.(pdf|jpg|png|webp)$`)
  return esperado.test(key)
}

function urlsComprovantes(json: string | null): string[] {
  try {
    const dados = json ? JSON.parse(json) : []
    return Array.isArray(dados) ? dados.map(item => typeof item?.url === 'string' ? item.url : '').filter(Boolean).sort() : []
  } catch { return [] }
}

pagamentosFolhaRoutes.get('/pagamentos-folha', async (c) => {
  const acesso = await autorizar(c)
  if ('resposta' in acesso) return acesso.resposta
  const ano = Number(c.req.query('ano'))
  const mes = Number(c.req.query('mes'))
  if (!Number.isInteger(ano) || ano < 2000 || ano > 9999) return erro(c, 'ano_invalido', 400)
  if (!Number.isInteger(mes) || mes < 1 || mes > 12) return erro(c, 'mes_invalido', 400)
  try {
    const db = c.env.SHARE_DB
    const empresas = await empresasDoUsuario(db, acesso.userId)
    if (empresas.length && !empresas.includes(EMPRESA_FOLHA_SHARE)) return erro(c, 'empresa_folha_nao_autorizada', 403)
    const opcoes = await db.prepare('SELECT * FROM empresa WHERE id = ?').bind(EMPRESA_FOLHA_SHARE).all<{ id: string; razao_social?: string; cnpj?: string }>()
    const empresaSolicitada = c.req.query('empresa_id')?.trim()
    if (empresaSolicitada && !opcoes.results?.some(e => e.id === empresaSolicitada)) return erro(c, 'empresa_folha_nao_autorizada', 403)
    const empresaId = empresaSolicitada || (opcoes.results?.length === 1 ? opcoes.results[0].id : null)
    const result = await db.prepare(`
      SELECT p.*, l.id AS lancamento_rh_id,
        (SELECT json_group_array(json_object('id', c.id, 'url', c.url))
           FROM pagamentos_folha_comprovantes c WHERE c.pagamento_id = p.id) AS comprovantes_json
        FROM pagamentos_folha p
        LEFT JOIN lancamentos_financeiros_rh l ON l.origem_tipo = 'PAGAMENTO_FOLHA' AND l.origem_id = p.id
       WHERE p.competencia_ano = ? AND p.competencia_mes = ? AND p.status <> 'CANCELADO' AND p.empresa_id = ?
       ORDER BY p.user_id, p.rotulo
    `).bind(ano, mes, empresaId).all<Record<string, unknown>>()
    const competencias = await db.prepare(`SELECT competencia_ano AS ano, competencia_mes AS mes, COUNT(*) AS total,
      SUM(CASE WHEN holerite_url IS NOT NULL THEN 1 ELSE 0 END) AS holerites
      FROM pagamentos_folha WHERE empresa_id = ? AND status <> 'CANCELADO'
      GROUP BY competencia_ano, competencia_mes ORDER BY competencia_ano DESC, competencia_mes DESC`)
      .bind(empresaId).all<{ ano: number; mes: number; total: number; holerites: number }>()
    return c.json({ pagamentos: result.results ?? [], competencias: competencias.results ?? [], empresas: (opcoes.results ?? []).map(e => ({ id: e.id, nome: e.razao_social || e.id, cnpj: e.cnpj || null })), empresa_id: empresaId, pode_marcar_pago: await usuarioPodeAcessarCaixaShare(db, acesso.userId) })
  } catch (error) {
    console.error('[pagamentos-folha] falha ao listar', error)
    return erro(c, 'falha_ao_listar_pagamentos_folha', 503)
  }
})

pagamentosFolhaRoutes.post('/pagamentos-folha', async (c) => {
  const acesso = await autorizar(c)
  if ('resposta' in acesso) return acesso.resposta
  const raw = await c.req.json().catch(() => null)
  const corrigindoPago = c.req.query('corrigir_pago') === '1'
  const validacao = validarRegistroPagamentoFolha(raw, corrigindoPago)
  if ('erro' in validacao) return erro(c, validacao.erro, 400)
  const payload = validacao.valor
  const db = c.env.SHARE_DB

  try {
    if (payload.status_pagamento === 'PAGO' && !await usuarioPodeAcessarCaixaShare(db, acesso.userId)) return erro(c, 'baixa_folha_nao_autorizada', 403)
    const contexto = await validarColaboradorAtivo(db, payload.user_id, acesso.userId, payload.empresa_id)
    if (!contexto) return erro(c, 'colaborador_ou_empresa_nao_encontrado', 404)
    if (!(await verificarContaPagamento(db, payload.conta_pagamento_id))) return erro(c, 'conta_pagamento_invalida', 400)
    if (!validarUrlAnexo(payload.holerite_url, 'holerite', contexto, payload)
      || !validarUrlAnexo(payload.comprovante_url, 'comprovante', contexto, payload)
      || payload.itens.some(item => !validarUrlAnexo(holeriteEfetivo(item, payload).url, 'holerite', contexto, payload))
      || (payload.comprovantes ?? []).some(item => !validarUrlAnexo(item.url, 'comprovante', contexto, payload))) return erro(c, 'url_de_anexo_invalida', 400)
    const rotuloSolicitado = c.req.query('rotulo')
    if (rotuloSolicitado && (!ROTULOS.has(rotuloSolicitado as RotuloPagamentoFolha) || payload.itens.length !== 1 || payload.itens[0].rotulo !== rotuloSolicitado)) return erro(c, 'rotulo_pagamento_invalido', 400)
    const rotulo = rotuloSolicitado as RotuloPagamentoFolha | undefined
    const atuais = (await carregarAtuais(db, contexto.empresaId, payload)).filter(row => !rotulo || row.rotulo === rotulo)
    if (corrigindoPago) {
      if (!rotulo || payload.status_pagamento !== 'PAGO' || payload.itens.length !== 1) return erro(c, 'correcao_exige_pagamento_individual_pago', 400)
      const motivo = typeof raw?.motivo_correcao === 'string' ? raw.motivo_correcao.trim() : ''
      if (!motivo || motivo.length > 1000) return erro(c, 'motivo_correcao_obrigatorio', 400)
      if (typeof raw?.pagamento_id !== 'string' || !Object.prototype.hasOwnProperty.call(raw, 'versao_pagamento')
        || (raw.versao_pagamento !== null && typeof raw.versao_pagamento !== 'string')) return erro(c, 'versao_pagamento_obrigatoria', 400)
      const row = atuais.find(p => p.id === raw.pagamento_id)
      if (!row || row.status !== 'PAGO' || row.lancamento_status !== 'PAGO') return erro(c, 'pagamento_pago_nao_encontrado', 409)
      const item = payload.itens[0]
      const holerite = holeriteEfetivo(item, payload)
      const preservado = mesmoHoleriteSalvo(row, item, holerite, true)
      // Uma correção do valor efetivamente pago não reescreve o líquido do documento.
      // Documento novo exige leitura válida, competência, rubrica e valor compatíveis.
      const semLeituraAnterior = !row.holerite_dados_json && !holerite.dados && row.holerite_url === holerite.url
      if (!preservado && !semLeituraAnterior) {
        if (!holerite.url || !holerite.dados) return erro(c, 'substituicao_holerite_exige_leitura', 400)
        if (holerite.dados.totalLiquidoCentavos !== item.valor_centavos) return erro(c, 'liquido_ou_destino_divergente_do_holerite', 400)
        if (!identidadeHoleriteCorresponde(holerite.dados, contexto.colaborador)) return erro(c, 'holerite_de_outro_colaborador', 409)
        if (!await empresaDoHoleriteCorresponde(db, contexto.empresaId, holerite.dados.cnpj)) return erro(c, 'holerite_de_outra_empresa', 409)
      }
      const chave = itemKey(payload.idempotency_key, contexto.empresaId, rotulo)
      const documentos = payload.comprovantes === null ? urlsComprovantes(row.comprovantes_json) : payload.comprovantes.map(d => d.url).sort()
      const dadosJson = preservado || semLeituraAnterior ? row.holerite_dados_json : JSON.stringify(holerite.dados)
      const prevista = payload.data_prevista || row.data_prevista
      const depois = { valor_centavos: item.valor_centavos, data_prevista: prevista, data_pagamento: payload.data_pagamento,
        conta_pagamento_id: payload.conta_pagamento_id, observacoes: payload.observacoes, holerite_url: holerite.url,
        holerite_dados_json: dadosJson, comprovante_url: payload.comprovante_url, comprovantes: documentos }
      const resposta = async () => c.json({ ok: true, pagamentos: (await db.prepare(queryPagamentos(contexto.empresaId,payload.ano,payload.mes)).bind(contexto.empresaId,payload.ano,payload.mes).all()).results ?? [] })
      const anterior = { valor_centavos: Number(row.valor_centavos), data_prevista: row.data_prevista, data_pagamento: row.data_pagamento,
        conta_pagamento_id: row.conta_pagamento_id, observacoes: row.observacoes, holerite_url: row.holerite_url,
        holerite_dados_json: row.holerite_dados_json, comprovante_url: row.comprovante_url, comprovantes: urlsComprovantes(row.comprovantes_json) }
      if (row.idempotency_key === chave && JSON.stringify(anterior) === JSON.stringify(depois)) return resposta()
      if (row.idempotency_key !== raw.versao_pagamento || row.idempotency_key === chave) return erro(c, 'pagamento_alterado_recarregue_a_folha', 409)
      if (await idempotencyConflitante(db, [chave], contexto.empresaId, payload)) return erro(c, 'idempotency_key_reutilizada', 409)

      // O Caixa Share normalmente é espelho da folha. Um lançamento físico
      // legado pode ter outras conciliações: não alterar silenciosamente.
      const vinculo = await db.prepare("SELECT id FROM lancamentos WHERE upper(origem_tipo)='PAGAMENTO_FOLHA' AND origem_id=? AND upper(COALESCE(status,''))<>'CANCELADO' LIMIT 1").bind(row.id).first()
      if (vinculo) return erro(c, 'pagamento_possui_lancamento_financeiro_vinculado', 409)
      const parcela = parcelaDecimoTerceiro(rotulo)
      const comandos: D1PreparedStatement[] = [
        db.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM pagamentos_folha p JOIN lancamentos_financeiros_rh l
          ON l.origem_tipo='PAGAMENTO_FOLHA' AND l.origem_id=p.id
          WHERE p.id=? AND p.empresa_id=? AND p.user_id=? AND p.status='PAGO' AND l.status='PAGO'
          AND p.idempotency_key IS ? AND p.valor_centavos=? AND p.holerite_url IS ? AND p.holerite_dados_json IS ?)
          AND NOT EXISTS (SELECT 1 FROM lancamentos WHERE upper(origem_tipo)='PAGAMENTO_FOLHA' AND origem_id=? AND upper(COALESCE(status,''))<>'CANCELADO')
          THEN 1 ELSE json('pagamento_concorrente') END`).bind(row.id,contexto.empresaId,payload.user_id,row.idempotency_key,row.valor_centavos,row.holerite_url,row.holerite_dados_json,row.id),
      ]
      if (parcela) comandos.push(db.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM decimo_terceiro WHERE empresa_id=? AND user_id=? AND ano=? AND parcela=? AND status='PAGO') THEN 1 ELSE json('pagamento_concorrente') END`).bind(contexto.empresaId,payload.user_id,payload.ano,parcela))
      comandos.push(
        db.prepare(`INSERT INTO pagamentos_folha_correcoes (id,pagamento_id,empresa_id,corrigido_por,motivo,antes_json,depois_json)
          VALUES (?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),row.id,contexto.empresaId,acesso.userId,motivo,JSON.stringify(anterior),JSON.stringify(depois)),
        db.prepare(`UPDATE pagamentos_folha SET valor_centavos=?,data_prevista=?,data_pagamento=?,conta_pagamento_id=?,observacoes=?,
          holerite_url=?,holerite_dados_json=?,comprovante_url=?,idempotency_key=?,atualizado_em=CURRENT_TIMESTAMP WHERE id=?`)
          .bind(item.valor_centavos,prevista,payload.data_pagamento,payload.conta_pagamento_id,payload.observacoes,holerite.url,dadosJson,payload.comprovante_url,chave,row.id),
        db.prepare(`UPDATE lancamentos_financeiros_rh SET valor_centavos=?,data_vencimento=?,data_pagamento=?,conta_pagamento_id=?,idempotency_key=?,atualizado_em=CURRENT_TIMESTAMP
          WHERE origem_tipo='PAGAMENTO_FOLHA' AND origem_id=? AND empresa_id=?`)
          .bind(item.valor_centavos,prevista,payload.data_pagamento,payload.conta_pagamento_id,chave,row.id,contexto.empresaId),
      )
      if (payload.comprovantes !== null && JSON.stringify(documentos) !== JSON.stringify(anterior.comprovantes)) {
        comandos.push(db.prepare('DELETE FROM pagamentos_folha_comprovantes WHERE pagamento_id=?').bind(row.id))
        for (const url of documentos) comandos.push(db.prepare('INSERT INTO pagamentos_folha_comprovantes (id,pagamento_id,url,criado_por) VALUES (?,?,?,?)').bind(crypto.randomUUID(),row.id,url,acesso.userId))
      }
      if (parcela) comandos.push(db.prepare(`UPDATE decimo_terceiro SET valor_liquido_centavos=?,data_pagamento=?,atualizado_em=CURRENT_TIMESTAMP
        WHERE empresa_id=? AND user_id=? AND ano=? AND parcela=? AND status='PAGO'`).bind(item.valor_centavos,payload.data_pagamento,contexto.empresaId,payload.user_id,payload.ano,parcela))
      await db.batch(comandos)
      return resposta()
    }
    const documentosPreservados = new Map<RotuloPagamentoFolha, PagamentoAtual>()
    for (const item of payload.itens) {
      const holerite = holeriteEfetivo(item, payload)
      const existente = payload.status_pagamento === 'PAGO'
        ? atuais.find(row => mesmoHoleriteSalvo(row, item, holerite)) : undefined
      if (existente) { documentosPreservados.set(item.rotulo, existente); continue }
      const dados = holerite.dados
      if (dados && !identidadeHoleriteCorresponde(dados, contexto.colaborador)) return erro(c, 'holerite_de_outro_colaborador', 409)
      if (dados && !await empresaDoHoleriteCorresponde(db, contexto.empresaId, dados.cnpj)) return erro(c, 'holerite_de_outra_empresa', 409)
    }
    // Se todos os itens especificaram documento próprio, a leitura global não é gravada.
    if (payload.holerite_dados && payload.itens.every(item => item.holerite !== undefined)) {
      if (!identidadeHoleriteCorresponde(payload.holerite_dados, contexto.colaborador)) return erro(c, 'holerite_de_outro_colaborador', 409)
      if (!await empresaDoHoleriteCorresponde(db, contexto.empresaId, payload.holerite_dados.cnpj)) return erro(c, 'holerite_de_outra_empresa', 409)
    }
    if (atuais.some((row) => String(row.status).toUpperCase() === 'PAGO' || String(row.lancamento_status).toUpperCase() === 'PAGO')) {
      const ativos = atuais.filter(row=>row.status !== 'CANCELADO')
      const replay = payload.status_pagamento === 'PAGO' && ativos.length === payload.itens.length && payload.itens.every(item=>ativos.some(row=>
        row.rotulo===item.rotulo && row.tipo_pagamento===item.tipo_pagamento && row.status==='PAGO' && row.lancamento_status==='PAGO'
        && row.idempotency_key===itemKey(payload.idempotency_key, contexto.empresaId, item.rotulo)
        && Number(row.valor_centavos)===item.valor_centavos && row.data_pagamento===payload.data_pagamento
        && row.data_prevista===(payload.data_prevista || payload.data_pagamento || primeiroDiaCompetencia(payload.ano,payload.mes))
        && row.conta_pagamento_id===payload.conta_pagamento_id && row.holerite_url===holeriteEfetivo(item, payload).url
        && row.comprovante_url===payload.comprovante_url && row.observacoes===payload.observacoes
        && (payload.comprovantes === null || JSON.stringify(urlsComprovantes(row.comprovantes_json)) === JSON.stringify(payload.comprovantes.filter(doc => doc.rotulo === row.rotulo).map(doc => doc.url).sort()))
        && (documentosPreservados.get(item.rotulo)?.id === row.id || row.holerite_dados_json===(holeriteEfetivo(item, payload).dados ? JSON.stringify(holeriteEfetivo(item, payload).dados) : null))))
      if (replay) return c.json({ ok:true, pagamentos: (await db.prepare(queryPagamentos(contexto.empresaId,payload.ano,payload.mes)).bind(contexto.empresaId,payload.ano,payload.mes).all()).results ?? [], idempotent:true })
      return erro(c, 'pagamento_ja_pago_nao_pode_ser_alterado', 409)
    }

    const novosRotulos = new Set(payload.itens.map((item) => item.rotulo))
    const novasParcelas = payload.itens.map((item) => parcelaDecimoTerceiro(item.rotulo)).filter((parcela): parcela is 'PRIMEIRA' | 'SEGUNDA' => Boolean(parcela))
    if (novasParcelas.length) {
      const marks = novasParcelas.map(() => '?').join(', ')
      const decimos = await db.prepare(`SELECT parcela, status FROM decimo_terceiro WHERE empresa_id = ? AND user_id = ? AND ano = ? AND parcela IN (${marks})`)
        .bind(contexto.empresaId, payload.user_id, payload.ano, ...novasParcelas).all<{ parcela: string; status: string }>()
      if ((decimos.results ?? []).some((row) => String(row.status).toUpperCase() === 'PAGO')) return erro(c, 'decimo_terceiro_ja_pago_nao_pode_ser_alterado', 409)
    }

    const keys = payload.itens.map((item) => itemKey(payload.idempotency_key, contexto.empresaId, item.rotulo))
    if (await idempotencyConflitante(db, keys, contexto.empresaId, payload)) return erro(c, 'idempotency_key_reutilizada', 409)

    const statements: D1PreparedStatement[] = [guardarCompetenciaAberta(db,contexto.empresaId,payload,rotulo)]
    // Confere o documento salvo novamente dentro da transação, evitando baixa
    // de uma versão que outro usuário alterou entre leitura e gravação.
    for (const row of documentosPreservados.values()) {
      statements.push(db.prepare(`SELECT CASE WHEN EXISTS (
        SELECT 1 FROM pagamentos_folha WHERE id=? AND empresa_id=? AND user_id=?
          AND competencia_ano=? AND competencia_mes=? AND rotulo=? AND tipo_pagamento=?
          AND valor_centavos=? AND holerite_url IS ? AND holerite_dados_json IS ?
          AND status=? AND status NOT IN ('PAGO','CANCELADO')
      ) THEN 1 ELSE json('pagamento_concorrente') END`).bind(
        row.id, contexto.empresaId, payload.user_id, payload.ano, payload.mes, row.rotulo,
        row.tipo_pagamento, row.valor_centavos, row.holerite_url, row.holerite_dados_json, row.status))
    }
    const removidos = atuais.filter((row) => row.rotulo && ROTULOS.has(row.rotulo) && !novosRotulos.has(row.rotulo))
    const rotulos13Removidos = removidos.map((row) => row.rotulo && parcelaDecimoTerceiro(row.rotulo)).filter((parcela): parcela is 'PRIMEIRA' | 'SEGUNDA' => Boolean(parcela))
    if (rotulos13Removidos.length) {
      const marks = rotulos13Removidos.map(() => '?').join(', ')
      const decimos = await db.prepare(`SELECT parcela, status FROM decimo_terceiro WHERE empresa_id = ? AND user_id = ? AND ano = ? AND parcela IN (${marks})`)
        .bind(contexto.empresaId, payload.user_id, payload.ano, ...rotulos13Removidos).all<{ parcela: string; status: string }>()
      if ((decimos.results ?? []).some((row) => String(row.status).toUpperCase() === 'PAGO')) return erro(c, 'decimo_terceiro_ja_pago_nao_pode_ser_excluido', 409)
    }

    for (const row of removidos) {
      statements.push(db.prepare(`UPDATE lancamentos_financeiros_rh SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP
        WHERE origem_tipo = 'PAGAMENTO_FOLHA' AND origem_id = ? AND status <> 'PAGO'`).bind(row.id))
      statements.push(db.prepare("DELETE FROM pagamentos_folha WHERE id = ? AND empresa_id = ? AND status <> 'PAGO'").bind(row.id, contexto.empresaId))
      const parcela = row.rotulo ? parcelaDecimoTerceiro(row.rotulo) : null
      if (parcela) statements.push(db.prepare(`UPDATE decimo_terceiro SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP
        WHERE empresa_id = ? AND user_id = ? AND ano = ? AND parcela = ? AND status <> 'PAGO'`).bind(contexto.empresaId, payload.user_id, payload.ano, parcela))
    }

    const dataPrevista = payload.data_prevista || payload.data_pagamento || primeiroDiaCompetencia(payload.ano, payload.mes)
    for (const item of payload.itens) {
      const holerite = holeriteEfetivo(item, payload)
      const preservado = documentosPreservados.get(item.rotulo)
      const pagamentoId = preservado?.id ?? await idDeterministicoPagamentoFolha(`${contexto.empresaId}|${payload.user_id}|${payload.ano}|${payload.mes}|${item.rotulo}`)
      const chave = itemKey(payload.idempotency_key, contexto.empresaId, item.rotulo)
      const descricao = `Pagamento de folha - ${item.rotulo.replace('_', ' ')} - ${contexto.colaborador.nome_exibicao || contexto.colaborador.nome_completo} (${String(payload.mes).padStart(2, '0')}/${payload.ano})`
      statements.push(db.prepare(`
        INSERT INTO pagamentos_folha (
          id, empresa_id, folha_id, user_id, tipo_pagamento, rotulo, competencia_ano, competencia_mes,
          valor_centavos, data_prevista, data_pagamento, status, comprovante_url, holerite_url,
          conta_pagamento_id, observacoes, idempotency_key, criado_por, holerite_dados_json,
          aprovado_por, aprovado_em
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(empresa_id, user_id, competencia_ano, competencia_mes, rotulo) DO UPDATE SET
          tipo_pagamento = excluded.tipo_pagamento,
          valor_centavos = excluded.valor_centavos,
          data_prevista = excluded.data_prevista,
          data_pagamento = excluded.data_pagamento,
          status = excluded.status,
          comprovante_url = excluded.comprovante_url,
          holerite_url = excluded.holerite_url,
          conta_pagamento_id = excluded.conta_pagamento_id,
          observacoes = excluded.observacoes,
          idempotency_key = excluded.idempotency_key,
          holerite_dados_json = excluded.holerite_dados_json,
          aprovado_por = excluded.aprovado_por,
          aprovado_em = excluded.aprovado_em,
          atualizado_em = CURRENT_TIMESTAMP
        WHERE pagamentos_folha.status <> 'PAGO'
      `).bind(
        pagamentoId, contexto.empresaId, payload.user_id, item.tipo_pagamento, item.rotulo,
        payload.ano, payload.mes, item.valor_centavos, dataPrevista,
        payload.status_pagamento === 'PAGO' ? payload.data_pagamento : null, payload.status_pagamento,
        payload.comprovante_url, holerite.url, payload.conta_pagamento_id, payload.observacoes, chave, acesso.userId,
        preservado ? preservado.holerite_dados_json : holerite.dados ? JSON.stringify(holerite.dados) : null,
        payload.status_pagamento === 'PAGO' ? acesso.userId : null, payload.status_pagamento === 'PAGO' ? new Date().toISOString() : null,
      ))

      if (payload.comprovantes !== null) {
        statements.push(db.prepare('DELETE FROM pagamentos_folha_comprovantes WHERE pagamento_id = ?').bind(pagamentoId))
        for (const comprovante of payload.comprovantes.filter(doc => doc.rotulo === item.rotulo)) {
          statements.push(db.prepare(`INSERT INTO pagamentos_folha_comprovantes (id, pagamento_id, url, criado_por)
            VALUES (?, ?, ?, ?)`).bind(crypto.randomUUID(), pagamentoId, comprovante.url, acesso.userId))
        }
      }

      const lancamentoId = await idDeterministicoPagamentoFolha(`rh|pagamento-folha|${pagamentoId}`)
      statements.push(db.prepare(`
        INSERT INTO lancamentos_financeiros_rh (
          id, empresa_id, origem_tipo, origem_id, tipo, descricao, valor_centavos,
          data_vencimento, data_pagamento, status, conta_pagamento_id, criado_por, idempotency_key, aprovado_por, aprovado_em
        ) VALUES (?, ?, 'PAGAMENTO_FOLHA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(origem_tipo, origem_id) DO UPDATE SET
          tipo = excluded.tipo,
          descricao = excluded.descricao,
          valor_centavos = excluded.valor_centavos,
          data_vencimento = excluded.data_vencimento,
          data_pagamento = excluded.data_pagamento,
          status = excluded.status,
          conta_pagamento_id = excluded.conta_pagamento_id,
          aprovado_por = excluded.aprovado_por,
          aprovado_em = excluded.aprovado_em,
          idempotency_key = excluded.idempotency_key,
          atualizado_em = CURRENT_TIMESTAMP
        WHERE lancamentos_financeiros_rh.status <> 'PAGO'
      `).bind(lancamentoId, contexto.empresaId, pagamentoId, item.tipo_pagamento, descricao, item.valor_centavos, dataPrevista,
        payload.status_pagamento === 'PAGO' ? payload.data_pagamento : null, payload.status_pagamento === 'PAGO' ? 'PAGO' : 'AGUARDANDO_APROVACAO',
        payload.conta_pagamento_id, acesso.userId, chave, payload.status_pagamento === 'PAGO' ? acesso.userId : null,
        payload.status_pagamento === 'PAGO' ? new Date().toISOString() : null))

      const parcela = parcelaDecimoTerceiro(item.rotulo)
      if (parcela) statements.push(db.prepare(`
        INSERT INTO decimo_terceiro (
          id, empresa_id, user_id, ano, parcela, meses_trabalhados, salario_base_centavos,
          media_variaveis_centavos, valor_bruto_centavos, inss_centavos, irrf_centavos,
          valor_liquido_centavos, data_pagamento, status, aprovado_por, aprovado_em
        ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, 0, 0, ?, ?, ?, ?, ?)
        ON CONFLICT(empresa_id, user_id, ano, parcela) DO UPDATE SET
          valor_bruto_centavos = excluded.valor_bruto_centavos,
          valor_liquido_centavos = excluded.valor_liquido_centavos,
          data_pagamento = excluded.data_pagamento,
          status = excluded.status,
          aprovado_por = excluded.aprovado_por,
          aprovado_em = excluded.aprovado_em,
          atualizado_em = CURRENT_TIMESTAMP
        WHERE decimo_terceiro.status <> 'PAGO'
      `).bind(
        await idDeterministicoPagamentoFolha(`decimo-terceiro|${contexto.empresaId}|${payload.user_id}|${payload.ano}|${parcela}`),
        contexto.empresaId, payload.user_id, payload.ano, parcela, item.valor_centavos, item.valor_centavos,
        payload.status_pagamento === 'PAGO' ? payload.data_pagamento : null, payload.status_pagamento === 'PAGO' ? 'PAGO' : 'CALCULADO',
        payload.status_pagamento === 'PAGO' ? acesso.userId : null, payload.status_pagamento === 'PAGO' ? new Date().toISOString() : null,
      ))
    }

    if (statements.length) await db.batch(statements)
    const saved = await db.prepare(queryPagamentos(contexto.empresaId, payload.ano, payload.mes))
      .bind(contexto.empresaId, payload.ano, payload.mes).all<Record<string, unknown>>()
    return c.json({ ok: true, pagamentos: saved.results ?? [] })
  } catch (error) {
    if (error instanceof Error && /malformed JSON/i.test(error.message)) return erro(c, 'pagamento_alterado_recarregue_a_folha', 409)
    console.error('[pagamentos-folha] falha ao registrar', error)
    return erro(c, 'falha_ao_registrar_pagamentos_folha', 503)
  }
})

pagamentosFolhaRoutes.delete('/pagamentos-folha', async (c) => {
  const acesso = await autorizar(c)
  if ('resposta' in acesso) return acesso.resposta
  const userId = String(c.req.query('user_id') ?? '').trim()
  const ano = Number(c.req.query('ano'))
  const mes = Number(c.req.query('mes'))
  if (!userId || !Number.isInteger(ano) || ano < 2000 || ano > 9999) return erro(c, 'competencia_ou_usuario_invalido', 400)
  if (!Number.isInteger(mes) || mes < 1 || mes > 12) return erro(c, 'mes_invalido', 400)
  const db = c.env.SHARE_DB
  try {
    const contexto = await validarColaboradorAtivo(db, userId, acesso.userId, c.req.query('empresa_id'))
    if (!contexto) return erro(c, 'colaborador_ou_empresa_nao_encontrado', 404)
    const rotuloSolicitado = c.req.query('rotulo')
    if (rotuloSolicitado && !ROTULOS.has(rotuloSolicitado as RotuloPagamentoFolha)) return erro(c, 'rotulo_pagamento_invalido', 400)
    const rotulo = rotuloSolicitado as RotuloPagamentoFolha | undefined
    const atuais = (await carregarAtuais(db, contexto.empresaId, { user_id: userId, ano, mes })).filter(row => !rotulo || row.rotulo === rotulo)
    if (!atuais.length) return erro(c, 'pagamentos_nao_encontrados', 404)
    if (atuais.some((row) => String(row.status).toUpperCase() === 'PAGO' || String(row.lancamento_status).toUpperCase() === 'PAGO')) return erro(c, 'pagamento_ja_pago_nao_pode_ser_excluido', 409)

    const parcelas = atuais.map((row) => row.rotulo && parcelaDecimoTerceiro(row.rotulo)).filter((parcela): parcela is 'PRIMEIRA' | 'SEGUNDA' => Boolean(parcela))
    if (parcelas.length) {
      const marks = parcelas.map(() => '?').join(', ')
      const decimos = await db.prepare(`SELECT status FROM decimo_terceiro WHERE empresa_id = ? AND user_id = ? AND ano = ? AND parcela IN (${marks})`)
        .bind(contexto.empresaId, userId, ano, ...parcelas).all<{ status: string }>()
      if ((decimos.results ?? []).some((row) => String(row.status).toUpperCase() === 'PAGO')) return erro(c, 'decimo_terceiro_ja_pago_nao_pode_ser_excluido', 409)
    }

    const statements: D1PreparedStatement[] = [guardarCompetenciaAberta(db,contexto.empresaId,{user_id:userId,ano,mes},rotulo)]
    for (const row of atuais) {
      statements.push(db.prepare(`UPDATE lancamentos_financeiros_rh SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP
        WHERE origem_tipo = 'PAGAMENTO_FOLHA' AND origem_id = ? AND status <> 'PAGO'`).bind(row.id))
      statements.push(db.prepare("DELETE FROM pagamentos_folha WHERE id = ? AND empresa_id = ? AND status <> 'PAGO'").bind(row.id, contexto.empresaId))
      const parcela = row.rotulo && parcelaDecimoTerceiro(row.rotulo)
      if (parcela) statements.push(db.prepare(`UPDATE decimo_terceiro SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP
        WHERE empresa_id = ? AND user_id = ? AND ano = ? AND parcela = ? AND status <> 'PAGO'`).bind(contexto.empresaId, userId, ano, parcela))
    }
    await db.batch(statements)
    return c.json({ ok: true })
  } catch (error) {
    if (error instanceof Error && /malformed JSON/i.test(error.message)) return erro(c, 'pagamento_alterado_recarregue_a_folha', 409)
    console.error('[pagamentos-folha] falha ao excluir', error)
    return erro(c, 'falha_ao_excluir_pagamentos_folha', 503)
  }
})

pagamentosFolhaRoutes.post('/pagamentos-folha/ler-holerite', async (c) => {
  const acesso = await autorizar(c)
  if ('resposta' in acesso) return acesso.resposta
  if (!c.env.GEMINI_API_KEY) return erro(c, 'leitura_holerite_indisponivel', 503)
  try {
    const form = await c.req.formData()
    const raw = form.get('arquivo')
    if (!raw || typeof raw === 'string') return erro(c, 'arquivo_obrigatorio', 400)
    const file = raw as File
    if (!EXTENSOES[file.type]) return erro(c, 'formato_de_anexo_nao_permitido', 415)
    const limite = file.type === 'application/pdf' ? TAMANHO_MAXIMO_ANEXO : 5 * 1024 * 1024
    if (file.size < 1 || file.size > limite) return erro(c, 'tamanho_de_anexo_invalido', 413)
    const contexto = await validarColaboradorAtivo(c.env.SHARE_DB, String(form.get('user_id') || '').trim(), acesso.userId, String(form.get('empresa_id') || '').trim())
    if (!contexto) return erro(c, 'colaborador_ou_empresa_nao_encontrado', 404)
    const bytes = await file.arrayBuffer()
    if (!assinaturaDeArquivoValida(file.type, bytes)) return erro(c, 'conteudo_de_anexo_invalido', 415)
    if (!await checkRateLimit(c, `holerite:${acesso.userId}`, 10)) return erro(c, 'limite_de_leituras_holerite', 429)
    let leitura = await extrairHolerite(bytes, file.type, c.env.GEMINI_API_KEY)
    if (!identidadeHoleriteCorresponde(leitura, contexto.colaborador)) {
      const identidade = await extrairIdentidadeHolerite(bytes, file.type, c.env.GEMINI_API_KEY)
      if (!identidadeHoleriteCorresponde(identidade, contexto.colaborador)) return c.json({ error: 'holerite_de_outro_colaborador', message: 'A identificação lida no holerite não confere com o colaborador selecionado, mesmo após uma segunda leitura. Confira o arquivo e o cadastro.' }, 409)
      leitura = { ...leitura, ...identidade }
    }
    if (!await empresaDoHoleriteCorresponde(c.env.SHARE_DB, contexto.empresaId, leitura.cnpj)) return erro(c, 'holerite_de_outra_empresa', 409)
    return c.json({ leitura })
  } catch (error) {
    // O conteúdo da folha e a resposta bruta da IA não vão para logs.
    if (error instanceof Error && (/indisponivel|rate_limit_unavailable/i.test(error.message) || error.name === 'AbortError')) {
      return c.json({ error: 'leitura_holerite_indisponivel', message: 'O serviço de leitura está indisponível. Tente novamente ou anexe para preenchimento manual.' }, 503)
    }
    return c.json({ error: 'nao_foi_possivel_ler_holerite', message: 'Não foi possível ler o holerite com segurança. Confira a legibilidade e envie um único colaborador por arquivo.' }, 422)
  }
})

pagamentosFolhaRoutes.post('/pagamentos-folha/anexos', async (c) => {
  const acesso = await autorizar(c)
  if ('resposta' in acesso) return acesso.resposta
  const bucket = c.env.SHARE_FILES || c.env.FILES
  if (!bucket) return erro(c, 'armazenamento_de_anexos_indisponivel', 503)
  try {
    const form = await c.req.formData()
    const rawFile = form.get('arquivo') as unknown
    const tipo = String(form.get('tipo') ?? '')
    const userId = String(form.get('user_id') ?? '').trim()
    const ano = Number(form.get('ano'))
    const mes = Number(form.get('mes'))
    if (!rawFile || typeof rawFile !== 'object' || !('arrayBuffer' in rawFile) || !('type' in rawFile) || !('size' in rawFile)) return erro(c, 'arquivo_obrigatorio', 400)
    const file = rawFile as File
    if (tipo !== 'holerite' && tipo !== 'comprovante') return erro(c, 'tipo_anexo_invalido', 400)
    if (!userId || !Number.isInteger(ano) || ano < 2000 || ano > 9999 || !Number.isInteger(mes) || mes < 1 || mes > 12) return erro(c, 'competencia_ou_usuario_invalido', 400)
    const extensao = EXTENSOES[file.type]
    if (!extensao) return erro(c, 'formato_de_anexo_nao_permitido', 415)
    if (file.size < 1 || file.size > TAMANHO_MAXIMO_ANEXO) return erro(c, 'tamanho_de_anexo_invalido', 413)
    const contexto = await validarColaboradorAtivo(c.env.SHARE_DB, userId, acesso.userId, String(form.get('empresa_id') || '').trim())
    if (!contexto) return erro(c, 'colaborador_ou_empresa_nao_encontrado', 404)
    const rotuloSolicitado = String(form.get('rotulo') ?? '')
    if (rotuloSolicitado && !ROTULOS.has(rotuloSolicitado as RotuloPagamentoFolha)) return erro(c, 'rotulo_pagamento_invalido', 400)
    const atuais = (await carregarAtuais(c.env.SHARE_DB, contexto.empresaId, { user_id: userId, ano, mes })).filter(row => !rotuloSolicitado || row.rotulo === rotuloSolicitado)
    if (atuais.some((row) => String(row.status).toUpperCase() === 'PAGO' || String(row.lancamento_status).toUpperCase() === 'PAGO')) {
      if (form.get('corrigir_pago') !== '1' || !rotuloSolicitado || !await usuarioPodeAcessarCaixaShare(c.env.SHARE_DB, acesso.userId)) return erro(c, 'pagamento_ja_pago_nao_pode_ser_alterado', 409)
    }
    const bytes = await file.arrayBuffer()
    if (!assinaturaDeArquivoValida(file.type, bytes)) return erro(c, 'conteudo_de_anexo_invalido', 415)
    const key = `financeiro/pagamentos-folha/${contexto.empresaId}/${ano}/${String(mes).padStart(2, '0')}/${userId}/${tipo}/${crypto.randomUUID()}.${extensao}`
    await bucket.put(key, bytes, { httpMetadata: { contentType: file.type, contentDisposition: 'inline' } })
    const query = new URLSearchParams({ key }).toString()
    return c.json({ url: `/api/financeiro/pagamentos-folha/anexos?${query}` }, 201)
  } catch (error) {
    console.error('[pagamentos-folha] falha no upload', error)
    return erro(c, 'falha_ao_enviar_anexo_pagamento_folha', 503)
  }
})

pagamentosFolhaRoutes.get('/pagamentos-folha/anexos', async (c) => {
  const acesso = await autorizar(c)
  if ('resposta' in acesso) return acesso.resposta
  const key = String(c.req.query('key') ?? '')
  const match = /^financeiro\/pagamentos-folha\/([A-Za-z0-9_-]+)\/(\d{4})\/(\d{2})\/([A-Za-z0-9_-]+)\/(holerite|comprovante)\/([A-Za-z0-9-]+)\.(pdf|jpg|png|webp)$/.exec(key)
  if (!match) return erro(c, 'anexo_nao_encontrado', 404)
  const [, empresaId, ano, mes, ownerId] = match
  const bucket = c.env.SHARE_FILES || c.env.FILES
  if (!bucket) return erro(c, 'armazenamento_de_anexos_indisponivel', 503)
  try {
    const contexto = await resolverContextoColaborador(c.env.SHARE_DB, ownerId, acesso.userId, empresaId)
    if (!contexto || contexto.empresaId !== empresaId || Number(ano) < 2000 || Number(mes) < 1 || Number(mes) > 12) return erro(c, 'anexo_nao_encontrado', 404)
    const object = await bucket.get(key)
    if (!object) return erro(c, 'anexo_nao_encontrado', 404)
    const headers = new Headers({ 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' })
    const contentType = object.httpMetadata?.contentType
    if (contentType) headers.set('Content-Type', contentType)
    return new Response(object.body, { headers })
  } catch (error) {
    console.error('[pagamentos-folha] falha ao baixar anexo', error)
    return erro(c, 'falha_ao_carregar_anexo_pagamento_folha', 503)
  }
})
