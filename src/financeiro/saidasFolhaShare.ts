import { listarTodos } from './repositories/d1'
import { EMPRESA_FOLHA_SHARE } from './pagamentosFolhaRoutes'

/** Espelho financeiro da folha: uma linha por pagamento, sem copiar valores para outra tabela.
 * IDs com prefixo impedem que operações genéricas de lançamento alterem a folha.
 * Registros já vinculados explicitamente em lancamentos não são duplicados.
 */
export async function listarSaidasFolhaShare(db: D1Database, inicio?: string, fim?: string) {
  const data = "COALESCE(CASE WHEN p.status = 'PAGO' THEN p.data_pagamento END, p.data_prevista, printf('%04d-%02d-01', p.competencia_ano, p.competencia_mes))"
  const filtros = [
    "p.empresa_id = ?",
    "p.status IN ('PENDENTE','AGUARDANDO_APROVACAO','APROVADO','AGENDADO','PAGO')",
    "p.valor_centavos > 0",
    "NOT EXISTS (SELECT 1 FROM lancamentos l WHERE upper(l.origem_tipo) = 'PAGAMENTO_FOLHA' AND l.origem_id = p.id AND upper(COALESCE(l.status,'')) <> 'CANCELADO')",
  ]
  const params: unknown[] = [EMPRESA_FOLHA_SHARE]
  if (inicio) { filtros.push(`date(${data}) >= date(?)`); params.push(inicio) }
  if (fim) { filtros.push(`date(${data}) <= date(?)`); params.push(fim) }
  const rows = await listarTodos(db, `SELECT p.id AS pagamento_id, p.user_id AS colaborador_id,
    COALESCE(NULLIF(TRIM(u.nome_exibicao), ''), NULLIF(TRIM(u.nome_completo), ''), 'Colaborador') AS colaborador_nome,
    p.rotulo, p.tipo_pagamento, p.competencia_ano, p.competencia_mes, p.valor_centavos,
    p.status, p.data_prevista, p.data_pagamento, p.conta_pagamento_id AS conta_bancaria_id,
    cb.banco AS banco_pagamento_nome, p.holerite_url, p.comprovante_url,
    p.criado_em, p.atualizado_em, p.criado_por, p.observacoes, ${data} AS data_emissao,
    (SELECT json_group_array(json_object('id', c.id, 'url', c.url, 'nome', 'Comprovante', 'tipo', 'comprovante'))
      FROM pagamentos_folha_comprovantes c WHERE c.pagamento_id=p.id) AS comprovantes
    FROM pagamentos_folha p LEFT JOIN user_profiles u ON u.id=p.user_id
    LEFT JOIN contas_bancarias cb ON cb.id=p.conta_pagamento_id
    WHERE ${filtros.join(' AND ')} ORDER BY date(${data}) DESC, p.id`, ...params)
  const categorias: Record<string,string> = { SALARIO:'Salário', FERIAS:'Férias', '13_P1':'13º salário — 1ª parcela', '13_P2':'13º salário — 2ª parcela', BENEFICIO:'Benefício', HORAS_VOO:'Horas de voo', EXTRA:'Extra', RESCISAO:'Rescisão', ADIANTAMENTO:'Adiantamento' }
  return rows.map(row => {
    const categoria = categorias[String(row.rotulo)] ?? (row.tipo_pagamento === 'DECIMO_TERCEIRO' ? '13º salário' : 'Folha de pagamento')
    const anexos: Array<Record<string,unknown>> = JSON.parse(String(row.comprovantes || '[]'))
    if (row.holerite_url) anexos.push({ id: 'holerite:' + row.pagamento_id, nome: 'Holerite', url: row.holerite_url, tipo: 'doc' })
    if (row.comprovante_url && !anexos.some(a => a.url === row.comprovante_url)) anexos.push({ id: 'comprovante:' + row.pagamento_id, nome: 'Comprovante', url: row.comprovante_url, tipo: 'comprovante' })
    return {
      id: 'folha:' + row.pagamento_id, origem_tipo: 'PAGAMENTO_FOLHA', origem_id: row.pagamento_id,
      tipo_caixa: 'SHARE', escopo_financeiro: 'CAIXA_SHARE', fluxo: 'SAIDA',
      categoria_nome: categoria, grupo_categoria: 'FOLHA',
      descricao: categoria + ' — ' + row.colaborador_nome + ' (' + String(row.competencia_mes).padStart(2,'0') + '/' + row.competencia_ano + ')',
      colaborador_id: row.colaborador_id, colaborador_nome: row.colaborador_nome,
      valor_centavos: row.valor_centavos, status: row.status === 'PAGO' ? 'PAGO' : 'EM_ABERTO',
      data_emissao: row.data_emissao, data_vencimento: row.data_prevista ?? row.data_emissao,
      data_pagamento: row.status === 'PAGO' ? row.data_pagamento : null,
      conta_bancaria_id: row.conta_bancaria_id, banco_pagamento_nome: row.banco_pagamento_nome,
      criado_em: row.criado_em, atualizado_em: row.atualizado_em, criado_por: row.criado_por,
      observacoes: row.observacoes, reembolsavel: 0, pago_diretamente: 0,
      anexos_json: JSON.stringify(anexos), url_doc: row.holerite_url, comprovante_url: row.comprovante_url,
    }
  })
}
