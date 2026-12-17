import { Hono } from 'hono'
import { requireCaixaShareAccess } from '../access'

type Bindings = { SHARE_DB: D1Database }
type Variables = { userId: string | null }

export const notificacoesRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

// Rota para notificação de nova despesa a pagar para a Share
// Apenas admin e financeiro_master veem esta notificação
notificacoesRoutes.get('/', requireCaixaShareAccess, async (c) => {
  const db = c.env.SHARE_DB

  // Buscar despesas a pagar que ainda não foram baixadas
  const despesas = await db.prepare(`
    SELECT cp.id, cp.valor_centavos, cp.data_vencimento, cp.descricao,
           cp.categoria_nome, l.descricao AS lancamento_descricao,
           a.matricula_registro AS aeronave,
           COALESCE(cl.razao_social, hs.nome, ca.codigo_cliente) AS socio_nome
    FROM contas_apagar cp
    LEFT JOIN lancamentos l ON l.id = cp.lancamentos_id
    LEFT JOIN aeronave a ON a.id = cp.aeronave_id
    LEFT JOIN cotista_aeronave ca ON ca.id = cp.cotista_aeronave_id
    LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
    WHERE cp.status = 'EM_ABERTO'
      AND cp.movimentos_id IS NULL
      AND UPPER(COALESCE(l.tipo_caixa, '')) = 'SHARE'
    ORDER BY cp.data_vencimento ASC
  `).all<Record<string, unknown>>()

  return c.json({ despesas: despesas.results })
})

// Rota para marcar despesa como paga (baixa)
notificacoesRoutes.post('/:id/baixa', requireCaixaShareAccess, async (c) => {
  const id = c.req.param('id')
  const db = c.env.SHARE_DB

  await db.prepare(
    'UPDATE contas_apagar SET status = \'PAGO\', atualizado_em = CURRENT_TIMESTAMP WHERE id = ?'
  ).bind(id)

  return c.json({ success: true })
})

// Rota para adiar notificação 30 minutos
notificacoesRoutes.post('/:id/lembrar', requireCaixaShareAccess, async (c) => {
  const id = c.req.param('id')
  const db = c.env.SHARE_DB
  const agora = new Date().toISOString()

  // Marca para ser lembrado em 30 minutos
  await db.prepare(
    'UPDATE contas_apagar SET status = \'EM_ABERTO\', lembrete_30min = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?'
  ).bind(agora, id)

  return c.json({ success: true, lembrete_agendado: true })
})
