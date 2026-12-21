import { listar } from './d1'

export async function enriquecerFornecedores(
  db: D1Database,
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  if (!rows.length) return rows
  const fornecedorIds = [...new Set(rows.map(row => String(row.fornecedor_origem_id ?? row.fornecedor_id ?? row.fornecedores_favoritos_id ?? '').trim()).filter(Boolean))]
  const lancamentoIds = [...new Set(rows.map(row => String(row.lancamentos_id ?? '').trim()).filter(Boolean))]
  const porFornecedor = new Map<string, string>()
  const fornecedorPorLancamento = new Map<string, string>()

  for (let i = 0; i < fornecedorIds.length; i += 80) {
    const parte = fornecedorIds.slice(i, i + 80)
    const placeholders = parte.map(() => '?').join(', ')
    const fornecedores = await listar(db, `SELECT id, nome FROM (
      SELECT id, COALESCE(NULLIF(TRIM(apelido), ''), nome_completo) AS nome, 1 AS prioridade FROM fornecedores_favoritos
      UNION ALL SELECT id, nome_fornecedor AS nome, 2 AS prioridade FROM fornecedores_combustivel
      UNION ALL SELECT id, COALESCE(NULLIF(TRIM(razao_social), ''), NULLIF(TRIM(empresa), ''), nome_contato_responsavel) AS nome, 3 AS prioridade FROM agenda_contatos_fornecedores
    ) WHERE id IN (${placeholders}) AND NULLIF(TRIM(nome), '') IS NOT NULL ORDER BY prioridade`, ...parte)
    fornecedores.forEach(row => { if (row.id && row.nome && !porFornecedor.has(String(row.id))) porFornecedor.set(String(row.id), String(row.nome)) })
  }

  for (let i = 0; i < lancamentoIds.length; i += 80) {
    const parte = lancamentoIds.slice(i, i + 80)
    const placeholders = parte.map(() => '?').join(', ')
    const lancamentos = await listar(db, `SELECT id, fornecedor_nome FROM lancamentos WHERE id IN (${placeholders})`, ...parte)
    lancamentos.forEach(row => { if (row.id && row.fornecedor_nome) fornecedorPorLancamento.set(String(row.id), String(row.fornecedor_nome)) })
  }

  return rows.map(row => {
    const fornecedorId = String(row.fornecedor_origem_id ?? row.fornecedor_id ?? row.fornecedores_favoritos_id ?? '').trim()
    const lancamentoId = String(row.lancamentos_id ?? '').trim()
    const nomeDireto = String(row.fornecedor_nome ?? row.fornecedor ?? row.movimento_fornecedor_nome ?? row.lancamento_fornecedor_nome ?? '').trim()
    const fornecedorNome = nomeDireto || fornecedorPorLancamento.get(lancamentoId) || porFornecedor.get(fornecedorId) || null
    return { ...row, fornecedor_id: row.fornecedor_id ?? row.fornecedor_origem_id ?? row.fornecedores_favoritos_id ?? null, fornecedor_nome: fornecedorNome }
  })
}
