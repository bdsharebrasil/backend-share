import { Hono } from 'hono'

type Bindings = { SHARE_DB: D1Database }
type Variables = { userId: string | null }

export const notificacoesRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

async function requireNotificationAccess(c: any, next: () => Promise<void>): Promise<Response | void> {
  const userId = c.get('userId')
  if (!userId) return c.json({ error: 'nao_autorizado' }, 401)

  const autorizado = await c.env.SHARE_DB.prepare(`
    SELECT 1 FROM user_profiles p
     WHERE p.id = ? AND lower(replace(replace(trim(COALESCE(p.tipo_user, '')), ' ', '_'), '-', '_')) IN ('admin', 'administrador', 'financeiro_master', 'financeiromaster')
    UNION ALL
    SELECT 1 FROM usuarios_funcoes f
     WHERE f.user_id = ? AND lower(replace(replace(trim(COALESCE(f.funcao, '')), ' ', '_'), '-', '_')) IN ('admin', 'administrador', 'financeiro_master', 'financeiromaster')
    LIMIT 1`).bind(userId, userId).first()

  if (!autorizado) return c.json({ error: 'caixa_share_nao_autorizado' }, 403)
  await next()
}

function dataValida(data: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return false
  const dataUtc = new Date(`${data}T00:00:00.000Z`)
  return !Number.isNaN(dataUtc.valueOf()) && dataUtc.toISOString().slice(0, 10) === data
}

notificacoesRoutes.get('/', requireNotificationAccess, async (c) => {
  const despesas = await c.env.SHARE_DB.prepare(`
    SELECT cp.id, cp.valor_centavos, cp.data_vencimento, cp.lembrete_dias_antes, cp.descricao,
           cp.categoria_nome, l.descricao AS lancamento_descricao,
           a.matricula_registro AS aeronave,
           COALESCE(NULLIF(TRIM(cl.razao_social), ''), NULLIF(TRIM(hs.nome), ''), NULLIF(TRIM(ca.codigo_cliente), '')) AS socio_nome,
           COALESCE(
             NULLIF(TRIM(l.fornecedor_nome), ''),
             NULLIF(TRIM(ff.apelido), ''),
             NULLIF(TRIM(ff.nome_completo), ''),
             NULLIF(TRIM(up_colaborador.nome_exibicao), ''),
             NULLIF(TRIM(up_colaborador.nome_completo), ''),
             NULLIF(TRIM(up_colaborador.email), ''),
             NULLIF(TRIM(cl.razao_social), ''),
             NULLIF(TRIM(hs.nome), ''),
             NULLIF(TRIM(ca.codigo_cliente), '')
           ) AS beneficiario
    FROM contas_apagar cp
    JOIN lancamentos l ON l.id = cp.lancamentos_id
    LEFT JOIN aeronave a ON a.id = cp.aeronave_id
    LEFT JOIN cotista_aeronave ca ON ca.id = cp.cotista_id
    LEFT JOIN cliente cl ON cl.id = ca.cliente_id
    LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
    LEFT JOIN fornecedores_favoritos ff ON ff.id = COALESCE(cp.fornecedor_id, l.fornecedores_favoritos_id)
    LEFT JOIN user_profiles up_colaborador ON up_colaborador.id = cp.colaborador_id
    WHERE UPPER(COALESCE(cp.status, '')) = 'EM_ABERTO'
      AND cp.data_pagamento_agendada IS NULL
      AND cp.movimentos_id IS NULL
      AND UPPER(COALESCE(l.tipo_caixa, '')) = 'SHARE'
      AND UPPER(COALESCE(l.status, '')) <> 'CANCELADO'
      AND (cp.lembrete_30min IS NULL OR datetime(cp.lembrete_30min) <= datetime('now'))
      AND (
        cp.lembrete_dias_antes IS NULL
        OR date(cp.data_vencimento, '-' || cp.lembrete_dias_antes || ' days') <= date('now', '-3 hours')
      )
    ORDER BY date(cp.data_vencimento) ASC, cp.id ASC
  `).all<Record<string, unknown>>()

  return c.json({ despesas: despesas.results })
})

notificacoesRoutes.post('/:id/lembrar', requireNotificationAccess, async (c) => {
  const id = c.req.param('id')
  const lembreteEm = new Date(Date.now() + 30 * 60 * 1000).toISOString()
  const result = await c.env.SHARE_DB.prepare(`
    UPDATE contas_apagar
       SET lembrete_30min = ?, atualizado_em = CURRENT_TIMESTAMP
     WHERE id = ?
       AND UPPER(COALESCE(status, '')) = 'EM_ABERTO'
       AND data_pagamento_agendada IS NULL
       AND movimentos_id IS NULL
       AND EXISTS (
         SELECT 1 FROM lancamentos l
          WHERE l.id = contas_apagar.lancamentos_id
            AND UPPER(COALESCE(l.tipo_caixa, '')) = 'SHARE'
       )
  `).bind(lembreteEm, id).run()

  if (result.meta.changes === 0) {
    return c.json({ error: 'despesa_share_nao_encontrada_ou_nao_pendente' }, 404)
  }

  return c.json({ success: true, conta_pagar_id: id, lembrete_em: lembreteEm })
})

notificacoesRoutes.patch('/:id/lembrete-vencimento', requireNotificationAccess, async (c) => {
  const id = c.req.param('id')
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}))
  const diasAntes = body.dias_antes

  if (typeof diasAntes !== 'number' || !Number.isInteger(diasAntes) || ![1, 2, 3].includes(diasAntes)) {
    return c.json({ error: 'dias_antes_invalido', message: 'Escolha 1, 2 ou 3 dias antes do vencimento.' }, 400)
  }

  const result = await c.env.SHARE_DB.prepare(`
    UPDATE contas_apagar
       SET lembrete_dias_antes = ?, lembrete_30min = NULL, atualizado_em = CURRENT_TIMESTAMP
     WHERE id = ?
       AND UPPER(COALESCE(status, '')) = 'EM_ABERTO'
       AND data_pagamento_agendada IS NULL
       AND movimentos_id IS NULL
       AND data_vencimento IS NOT NULL
       AND date(data_vencimento) IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM lancamentos l
          WHERE l.id = contas_apagar.lancamentos_id
            AND UPPER(COALESCE(l.tipo_caixa, '')) = 'SHARE'
       )
  `).bind(diasAntes, id).run()

  if (result.meta.changes === 0) {
    return c.json({ error: 'despesa_share_nao_encontrada_ou_sem_vencimento' }, 404)
  }

  return c.json({ success: true, conta_pagar_id: id, dias_antes: diasAntes })
})

notificacoesRoutes.patch('/:id/agendar-pagamento', requireNotificationAccess, async (c) => {
  const id = c.req.param('id')
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}))
  const dataVencimento = typeof body.data_vencimento === 'string' ? body.data_vencimento.trim() : ''

  if (!dataValida(dataVencimento)) {
    return c.json({ error: 'data_vencimento_invalida' }, 400)
  }

  const result = await c.env.SHARE_DB.prepare(`
    UPDATE contas_apagar
       SET data_vencimento = ?, data_pagamento_agendada = ?, lembrete_30min = NULL,
           lembrete_dias_antes = NULL, atualizado_em = CURRENT_TIMESTAMP
     WHERE id = ?
       AND UPPER(COALESCE(status, '')) = 'EM_ABERTO'
       AND movimentos_id IS NULL
       AND EXISTS (
         SELECT 1 FROM lancamentos l
          WHERE l.id = contas_apagar.lancamentos_id
            AND UPPER(COALESCE(l.tipo_caixa, '')) = 'SHARE'
       )
  `).bind(dataVencimento, dataVencimento, id).run()

  if (result.meta.changes === 0) {
    return c.json({ error: 'despesa_share_nao_encontrada_ou_nao_pendente' }, 404)
  }

  return c.json({ success: true, conta_pagar_id: id, data_vencimento: dataVencimento })
})
