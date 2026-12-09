import { Hono } from 'hono'
import { errorResponse } from './errorResponse'
import { executarOperacaoFinanceira } from './FinanceiroOperations'

type Bindings = { SHARE_DB: D1Database }
type Variables = { userId: string | null }

export const financeiroOperationsRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

financeiroOperationsRoutes.post('/operacoes', async c => {
  try {
    const body = await c.req.json<unknown>().catch(() => null)
    const result = await executarOperacaoFinanceira(c.env.SHARE_DB, body, c.get('userId') || null)
    return c.json(result, result.idempotent === true || result.idempotente === true ? 200 : 201)
  } catch (error) {
    return errorResponse(c, error)
  }
})
