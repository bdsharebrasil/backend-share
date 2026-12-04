/** Exclusão lógica: mantém documentos e dados da baixa para o histórico. */
export async function cancelarLancamentoComEspelhos(db: D1Database, id: string) {
  await db.batch([
    db.prepare("UPDATE lancamentos SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP WHERE id = ?").bind(id),
    db.prepare("UPDATE rateio_despesas SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP WHERE lancamento_id = ?").bind(id),
    db.prepare("UPDATE contas_apagar SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP WHERE lancamentos_id = ?").bind(id),
    db.prepare("UPDATE contas_areceber SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP WHERE lancamentos_id = ?").bind(id),
  ])
}
