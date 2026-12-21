import { listar } from './d1'

export async function enriquecerFornecedores(
  db: D1Database,
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  if (!rows.length) return rows
  const fornecedorIds = [...new Set(rows.map(row => String(row.lancamento_fornecedor_id ?? row.movimento_fornecedor_id ?? row.fornecedor_origem_id ?? row.fornecedor_id ?? row.fornecedores_favoritos_id ?? '').trim()).filter(Boolean))]
  const lancamentoIds = [...new Set(rows.map(row => String(row.lancamentos_id ?? '').trim()).filter(Boolean))]
  const porFornecedor = new Map<string, string>()
  const fornecedorPorLancamento = new Map<string, string>()

  for (let i = 0; i < fornecedorIds.length; i += 80) {
    const parte = fornecedorIds.slice(i, i + 80)
    const placeholders = parte.map(() => '?').join(', ')
    const fontes = [
      { tabela: 'fornecedores_favoritos', nomes: ['apelido', 'nome_completo'] },
      { tabela: 'fornecedores_combustivel', nomes: ['nome_fornecedor', 'nome_cidade'] },
      { tabela: 'agenda_contatos_fornecedores', nomes: ['razao_social', 'empresa', 'nome_contato_responsavel'] },
    ]
    const projeções = (await Promise.all(fontes.map(async ({ tabela, nomes }, prioridade) => {
      const resultado = await db.prepare(`SELECT name FROM pragma_table_info('${tabela}')`).all<{ name: string }>()
      const colunas = new Set((resultado.results || []).map(({ name }) => name))
      const disponiveis = nomes.filter(nome => colunas.has(nome))
      if (!colunas.has('id') || !disponiveis.length) return null
      const expressoesNome = disponiveis.map(nome => `NULLIF(TRIM(${nome}), '')`)
      const expressao = expressoesNome.length > 1
        ? `COALESCE(${expressoesNome.join(', ')})`
        : expressoesNome[0]
      return `SELECT id, ${expressao} AS nome, ${prioridade + 1} AS prioridade FROM ${tabela}`
    }))).filter((projeção): projeção is string => Boolean(projeção))
    if (!projeções.length) continue
    const fornecedores = await listar(db, `SELECT id, nome FROM (
      ${projeções.join(' UNION ALL ')}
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
    const fornecedorId = String(row.lancamento_fornecedor_id ?? row.movimento_fornecedor_id ?? row.fornecedor_origem_id ?? row.fornecedor_id ?? row.fornecedores_favoritos_id ?? '').trim()
    const lancamentoId = String(row.lancamentos_id ?? '').trim()
    const nomeDireto = String(row.lancamento_fornecedor_nome ?? row.movimento_fornecedor_nome ?? row.fornecedor_nome ?? row.fornecedor ?? '').trim()
    const fornecedorNome = nomeDireto || fornecedorPorLancamento.get(lancamentoId) || porFornecedor.get(fornecedorId) || null
    return {
      ...row,
      fornecedor_id: row.lancamento_fornecedor_id ?? row.movimento_fornecedor_id ?? row.fornecedor_origem_id ?? row.fornecedor_id ?? row.fornecedores_favoritos_id ?? null,
      fornecedor_nome: fornecedorNome,
    }
  })
}
