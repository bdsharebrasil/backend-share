type FinanceiroAuthDb = {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = unknown>(): Promise<T | null>
    }
  }
}

import { getAuthenticatedUserId } from '../lib/auth'

type FinanceiroAuthContext = {
  env: { SHARE_DB: FinanceiroAuthDb; SUPABASE_URL?: string }
  req: { header(name: string): string | undefined }
}

const PAPEIS_FINANCEIROS = [
  'admin', 'administrador', 'gestor_master', 'gestormaster',
  'financeiro_master', 'financeiromaster', 'financeiro_admin',
  'financeiro', 'administrativo',
]

/** Allowlist estrita para edição de lançamentos; não inclui administrativo nem financeiro_admin. */
export const PAPEIS_EDICAO_LANCAMENTO = [
  'financeiro', 'financeiro_master', 'financeiromaster', 'gestor_master', 'gestormaster', 'admin', 'administrador',
] as const

export function usuarioPodeEditarLancamento(db: FinanceiroAuthDb, userId: string): Promise<boolean> {
  return usuarioTemPapel(db, userId, PAPEIS_EDICAO_LANCAMENTO)
}

const normalizarPapelSql = (coluna: string) =>
  `lower(replace(replace(trim(COALESCE(${coluna}, '')), ' ', '_'), '-', '_'))`

export async function usuarioTemPapel(
  db: FinanceiroAuthDb,
  userId: string,
  papeis: readonly string[],
): Promise<boolean> {
  if (!papeis.length) return false
  const placeholders = papeis.map(() => '?').join(', ')
  const row = await db.prepare(`
    SELECT 1 FROM user_profiles p
     WHERE p.id = ?
       AND (p.status IS NULL OR lower(p.status) IN ('ativo', 'active'))
       AND (
         ${normalizarPapelSql('p.tipo_user')} IN (${placeholders})
         OR ${normalizarPapelSql('p.departamento')} IN (${placeholders})
         OR EXISTS (
           SELECT 1 FROM usuarios_funcoes f
            WHERE f.user_id = p.id
              AND ${normalizarPapelSql('f.funcao')} IN (${placeholders})
         )
       )
     LIMIT 1
  `).bind(userId, ...papeis, ...papeis, ...papeis).first()
  return Boolean(row)
}

export async function usuarioPodeGerenciarFinanceiro(db: FinanceiroAuthDb, userId: string): Promise<boolean> {
  return usuarioTemPapel(db, userId, PAPEIS_FINANCEIROS)
}

export function usuarioPodeDarBaixaDireta(db: FinanceiroAuthDb, userId: string): Promise<boolean> {
  return usuarioTemPapel(db, userId, [
    'admin', 'administrador', 'gestor_master', 'gestormaster',
    'financeiro_master', 'financeiromaster', 'financeiro',
  ])
}

// Compartilhado entre a listagem e o acesso individual aos documentos.
export const ESCOPO_LEITURA_RELATORIO_SQL = `(r.criado_por = ?1 OR EXISTS (
  SELECT 1 FROM tripulacao t WHERE t.user_id = ?1
    AND (t.id = r.tripulacao_id OR t.id = r.tripulante_id_2)
))`

export async function usuarioPodeAcessarRelatorio(db: FinanceiroAuthDb, userId: string, relatorioId: string): Promise<boolean> {
  if (!userId || !relatorioId) return false
  if (await usuarioPodeGerenciarFinanceiro(db, userId)) return true
  const row = await db.prepare(`SELECT 1 FROM relatorio_despesa_viagem r
    WHERE r.id = ?2 AND ${ESCOPO_LEITURA_RELATORIO_SQL} LIMIT 1`).bind(userId, relatorioId).first()
  return Boolean(row)
}

export async function usuarioPodeAcessarRecibo(
  db: FinanceiroAuthDb,
  userId: string,
  reciboId: string,
): Promise<boolean> {
  if (!userId) return false
  if (await usuarioPodeGerenciarFinanceiro(db, userId)) return true
  const row = await db.prepare(
    'SELECT 1 FROM recibos WHERE id = ? AND criado_por = ? LIMIT 1',
  ).bind(reciboId, userId).first()
  return Boolean(row)
}

async function usuarioAtivo(db: FinanceiroAuthDb, userId: string): Promise<boolean> {
  const profile = await db.prepare(`
    SELECT status FROM user_profiles WHERE id = ? LIMIT 1
  `).bind(userId).first<{ status?: string | null }>()
  if (profile) return profile.status == null || ['ativo', 'active'].includes(profile.status.toLowerCase())
  const crew = await db.prepare(`
    SELECT 1 FROM tripulacao
     WHERE user_id = ? AND lower(COALESCE(status, 'ativo')) IN ('ativo', 'active')
     LIMIT 1
  `).bind(userId).first()
  return Boolean(crew)
}

async function validarUsuarioSupabase(c: FinanceiroAuthContext): Promise<string | null> {
  return getAuthenticatedUserId(c as Parameters<typeof getAuthenticatedUserId>[0])
}
function usuarioPodeConsultarRelatorio(path: string, method: string): boolean {
  if (method !== 'GET') return false
  return path === '/relatorios-despesa-viagem/opcoes'
    || path === '/relatorios-despesa-viagem/minhas'
    || path === '/relatorios-despesa-viagem/meus-voos'
    || path === '/relatorios-despesa-viagem'
    || /^\/relatorios-despesa-viagem\/[^/]+$/.test(path)
    || /^\/relatorios-despesa-viagem\/[^/]+\/pdf$/.test(path)
    || /^\/relatorios-despesa-viagem\/[^/]+\/anexos\/[^/]+\/arquivo$/.test(path)
    || /^\/relatorios-despesa-viagem\/[^/]+\/anexos-tripulante\/[^/]+\/arquivo$/.test(path)
    || /^\/relatorios-despesa-viagem\/[^/]+\/anexos-rejeicao\/[^/]+\/arquivo$/.test(path)
}
function colaboradorPodeSolicitar(path: string, method: string): boolean {
  if (method === 'GET' && path === '/relatorios-despesa-viagem/minhas') return true
  if (method === 'GET' && path === '/relatorios-despesa-viagem/meus-voos') return true
  if (method === 'POST' && path === '/relatorios-despesa-viagem/iniciar-do-voo') return true
  if (method === 'POST' && /^\/relatorios-despesa-viagem\/[^/]+\/finalizar$/.test(path)) return true
  if (method === 'GET' && /^\/relatorios-despesa-viagem\/[^/]+\/pdf$/.test(path)) return true
  if (method === 'PUT' && /^\/relatorios-despesa-viagem\/[^/]+\/despesas-tripulante$/.test(path)) return true
  if (method === 'POST' && /^\/relatorios-despesa-viagem\/[^/]+\/anexos-tripulante$/.test(path)) return true
  if (method === 'DELETE' && /^\/relatorios-despesa-viagem\/[^/]+\/anexos-tripulante\/[^/]+$/.test(path)) return true
  if (method === 'GET' && /^\/relatorios-despesa-viagem\/[^/]+\/anexos-tripulante\/[^/]+\/arquivo$/.test(path)) return true
  if (method === 'POST' && /^\/relatorios-despesa-viagem\/[^/]+\/aprovacao$/.test(path)) return true
  if (method !== 'GET') return false
  return path === '/envios-pagamento/opcoes'
    || path === '/envios-pagamento/despesas-origem'
    || /^\/envios-pagamento\/aeronave\/[^/]+\/cotistas$/.test(path)
}
function usuarioPodeAcessarEnvioPagamento(path: string, method: string): boolean {
  if (method === 'GET' && path === '/envios-pagamento') return true
  if (method === 'GET' && path === '/envios-pagamento/anexos-opcoes') return true
  if (method === 'POST' && ['/envios-pagamento', '/envios-pagamento/anexos'].includes(path)) return true
  if (method === 'POST' && /^\/envios-pagamento\/[^/]+\/(?:converter|email-enviado)$/.test(path)) return true
  return ['GET', 'POST', 'PATCH', 'DELETE'].includes(method)
    && /^\/envios-pagamento\/rascunhos(?:\/[^/]+)?$/.test(path)
}
function usuarioPodeEmitirRecibo(path: string, method: string): boolean {
  if (method === 'GET' && ['/recibos', '/recibos/opcoes'].includes(path)) return true
  if (method === 'POST' && ['/recibos', '/recibos/anexos'].includes(path)) return true
  if (method === 'PATCH' && /^\/recibos\/[^/]+\/status$/.test(path)) return true
  if (method === 'POST' && /^\/recibos\/[^/]+\/pdf$/.test(path)) return true
  if (method === 'GET' && (
    /^\/recibos\/[^/]+\/pdf\/arquivo$/.test(path)
    || /^\/recibos\/anexos\/[^/]+\/arquivo$/.test(path)
    || /^\/recibos\/[^/]+\/anexo-original$/.test(path)
  )) return true
  return false
}
function usuarioPodeConsultarDashboard(path: string, method: string): boolean {
  return method === 'GET' && (
    path === '/dashboard/financeiro'
    || path === '/dashboard/financeiro/movimentacoes'
  )
}
function usuarioPodeConsultarBalancoCotista(path: string, method: string): boolean {
  return method === 'GET' && [
    '/cotista',
    '/cotista/dashboard',
    '/cotista/relatorio-geral',
    '/cotista/voos-emprestimos',
    '/cotista/balanco-mensal',
  ].includes(path)
}

export async function autorizarRequisicaoFinanceira(
  c: FinanceiroAuthContext,
  pathname: string,
  method: string,
): Promise<{ autorizado: true; userId: string } | { autorizado: false; status: 401 | 403 }> {
  const userId = await validarUsuarioSupabase(c)
  if (!userId) return { autorizado: false, status: 401 }

  const path = pathname.replace(/^\/api\/financeiro/, '') || '/'
  if (path === '/pagamentos-folha' || path.startsWith('/pagamentos-folha/')) {
    return { autorizado: true, userId }
  }
  // A listagem filtra o escopo na consulta. Detalhe, PDF e todos os tipos de
  // anexo exigem vínculo ao relatório ou papel financeiro antes de ler o R2.
  if (usuarioPodeConsultarRelatorio(path, method)) {
    const recurso = path.match(/^\/relatorios-despesa-viagem\/([^/]+)(?:\/pdf|\/anexos(?:-tripulante|-rejeicao)?\/[^/]+\/arquivo)?$/)
    if (recurso && !['opcoes', 'minhas', 'meus-voos', 'despesas-share'].includes(recurso[1])) {
      let relatorioId: string
      try { relatorioId = decodeURIComponent(recurso[1]) } catch { return { autorizado: false, status: 403 } }
      if (!await usuarioPodeAcessarRelatorio(c.env.SHARE_DB, userId, relatorioId)) return { autorizado: false, status: 403 }
    }
    return { autorizado: true, userId }
  }
  if (usuarioPodeConsultarDashboard(path, method)) {
    return { autorizado: true, userId }
  }
  if (usuarioPodeConsultarBalancoCotista(path, method)) {
    return { autorizado: true, userId }
  }
  if ((['PATCH', 'DELETE'].includes(method) && /^\/lancamentos\/[^/]+$/.test(path))
    || (['GET', 'POST', 'PATCH'].includes(method) && /^\/lancamentos\/[^/]+\/anexos$/.test(path))) {
    return await usuarioPodeEditarLancamento(c.env.SHARE_DB, userId)
      ? { autorizado: true, userId }
      : { autorizado: false, status: 403 }
  }
  if (usuarioPodeAcessarEnvioPagamento(path, method)) {
    return { autorizado: true, userId }
  }
  if (usuarioPodeEmitirRecibo(path, method)) {
    return { autorizado: true, userId }
  }

  if (colaboradorPodeSolicitar(path, method)) {
    return await usuarioAtivo(c.env.SHARE_DB, userId)
      ? { autorizado: true, userId }
      : { autorizado: false, status: 403 }
  }

  return await usuarioPodeGerenciarFinanceiro(c.env.SHARE_DB, userId)
    ? { autorizado: true, userId }
    : { autorizado: false, status: 403 }
}


/** Papéis autorizados a corrigir lançamentos depois de uma baixa confirmada. */
export async function usuarioPodeEditarLancamentoPago(db: FinanceiroAuthDb, userId: string): Promise<boolean> {
  return usuarioTemPapel(db, userId, [
    'admin', 'administrador', 'gestor_master', 'gestormaster',
    'financeiro_master', 'financeiromaster',
  ])
}
