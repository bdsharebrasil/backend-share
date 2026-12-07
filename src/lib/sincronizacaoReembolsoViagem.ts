type Origem = 'aprovacao_interna' | 'aprovacao_publica' | 'financeiro'
export type EstadoSincronizacaoReembolso = 'pendente' | 'processando' | 'falhou' | 'concluido'

const tentativaAtiva = "status = 'processando' AND iniciado_em > datetime('now', '-15 minutes')"

export const REEMBOLSO_HOLDING_SQL = "(NULLIF(trim(r.socio_id), '') IS NOT NULL OR EXISTS (SELECT 1 FROM holdings WHERE id = r.cliente_id))"

// As consultas que usam esta expressão atribuem o alias r ao relatório.
export const ESTADO_SINCRONIZACAO_REEMBOLSO_SQL = `
  CASE WHEN (COALESCE(r.reembolso_caixa_share, 1) <> 0 OR ${REEMBOLSO_HOLDING_SQL}) AND r.status IN ('aprovado', 'enviado_cliente')
    THEN COALESCE((
      SELECT CASE WHEN status = 'processando' AND NOT (${tentativaAtiva}) THEN 'pendente' ELSE status END
      FROM relatorio_viagem_sincronizacao_reembolso
      WHERE relatorio_id = r.id ORDER BY id DESC LIMIT 1
    ), CASE WHEN r.status = 'aprovado' THEN 'pendente' END)
  END AS reembolso_sync_status`

export async function executarSincronizacaoReembolso(
  db: D1Database,
  relatorioId: string,
  usuarioId: string | null,
  origem: Origem,
  sincronizar: () => Promise<void>,
  registrarErro: (erro: unknown) => void,
): Promise<void> {
  // A condição e a reserva da tentativa são uma única escrita no D1.
  const tentativa = await db.prepare(`
    INSERT INTO relatorio_viagem_sincronizacao_reembolso (relatorio_id, usuario_id, origem, status)
    SELECT r.id, ?, ?, 'processando' FROM relatorio_despesa_viagem r
    WHERE r.id = ? AND r.status = 'aprovado' AND (COALESCE(r.reembolso_caixa_share, 1) <> 0 OR ${REEMBOLSO_HOLDING_SQL})
      AND NOT EXISTS (
        SELECT 1 FROM relatorio_viagem_sincronizacao_reembolso
        WHERE relatorio_id = r.id AND (status = 'concluido' OR (${tentativaAtiva}))
      )
    RETURNING id
  `).bind(usuarioId, origem, relatorioId).first<{ id: number }>()
  if (!tentativa) return

  let status: 'concluido' | 'falhou' = 'concluido'
  try {
    await sincronizar()
  } catch (erro) {
    status = 'falhou'
    registrarErro(erro)
  }
  await db.prepare(`
    UPDATE relatorio_viagem_sincronizacao_reembolso
    SET status = ?, finalizado_em = CURRENT_TIMESTAMP WHERE id = ?
  `).bind(status, tentativa.id).run()
}
