type Row = Record<string, unknown>
const entrada = (fluxo: unknown) => ['ENTRADA', 'RECEITA', 'ENTRADA REEMBOLSO'].includes(String(fluxo ?? '').trim().toUpperCase().replace(/_/g, ' '))

/** Prepara a correção sem efetuar gravações; o chamador inclui tudo no batch da edição. */
export async function prepararCorrecaoFluxoShare(db: D1Database, id: string, body: Row): Promise<D1PreparedStatement[]> {
  if (body.fluxo == null) return []
  const fluxo = String(body.fluxo).trim().toUpperCase()
  if (!['ENTRADA', 'RECEITA', 'SAIDA', 'DESPESA'].includes(fluxo)) throw new Error('Fluxo financeiro inválido.')
  const atual = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').bind(id).first<Row>()
  if (!atual) throw new Error('Lançamento não encontrado.')
  body.fluxo = entrada(fluxo) ? 'ENTRADA' : 'SAIDA'
  if (entrada(atual.fluxo) === entrada(fluxo)) return []
  if (String(atual.tipo_caixa).toUpperCase() !== 'SHARE') throw new Error('Corrija o fluxo no caixa de origem deste lançamento.')
  if (Number(atual.reembolsavel) || Number(atual.pago_diretamente) || atual.colaborador_id || ['NF_SAIDA', 'RECIBO_SAIDA', 'RELATORIO_DESPESA_VIAGEM'].includes(String(atual.origem_tipo).toUpperCase())) throw new Error('Este lançamento possui um documento ou reembolso vinculado. Corrija a operação na origem.')
  const novo = { ...atual, ...body }
  const baixado = ['PAGO', 'RECEBIDO', 'REEMBOLSADO'].includes(String(atual.status).toUpperCase())
  if (baixado) body.status = entrada(fluxo) ? 'RECEBIDO' : 'PAGO'
  const origem = entrada(atual.fluxo) ? 'contas_areceber' : 'contas_apagar'
  const destino = entrada(fluxo) ? 'contas_areceber' : 'contas_apagar'
  const antigas = (await db.prepare(`SELECT * FROM ${origem} WHERE lancamentos_id = ? AND status <> 'CANCELADO'`).bind(id).all<Row>()).results ?? []
  const existentes = (await db.prepare(`SELECT * FROM ${destino} WHERE lancamentos_id = ? AND status <> 'CANCELADO'`).bind(id).all<Row>()).results ?? []
  if (antigas.length > 1 || existentes.length > 1 || antigas.some(c => c.movimentos_id || c.cotista_id || c.colaborador_id)) throw new Error('Há obrigações de cotistas ou múltiplas contas vinculadas. Concilie a operação na origem antes de mudar o fluxo.')
  const valores: Row = {
    id: existentes[0]?.id ?? crypto.randomUUID(), lancamentos_id: id,
    descricao: novo.descricao, valor_centavos: novo.valor_centavos,
    data_vencimento: novo.data_vencimento ?? novo.data_emissao,
    categoria_id: body.categoria_share_id ?? body.categoria_id ?? atual.categoria_share_id ?? null,
    categoria_nome: novo.categoria_nome ?? null, aeronave_id: novo.aeronave_id ?? null,
    origem_tipo: entrada(fluxo) ? 'RECEITA' : 'DESPESA',
    status: baixado ? body.status : atual.status,
    ...(entrada(fluxo)
      ? { data_recebimento: novo.data_pagamento ?? null, data_pagamento: novo.data_pagamento ?? null, banco_recebimento: novo.conta_bancaria_id ?? null, comprovante_recebimento_url: novo.comprovante_url ?? null }
      : { data_pagamento: novo.data_pagamento ?? null, banco_pagamento: novo.conta_bancaria_id ?? null, comprovante_pagamento_url: novo.comprovante_url ?? null, fornecedor_id: novo.fornecedores_favoritos_id ?? novo.fornecedor_id ?? null }),
  }
  const schema = (await db.prepare(`PRAGMA table_info(${destino})`).all<{ name: string }>()).results ?? []
  const permitidos = new Set(schema.map(c => c.name))
  const campos = Object.entries(valores).filter(([campo]) => permitidos.has(campo))
  const salvar = existentes.length
    ? db.prepare(`UPDATE ${destino} SET ${campos.filter(([c]) => c !== 'id').map(([c]) => `${c} = ?`).join(', ')} WHERE id = ?`).bind(...campos.filter(([c]) => c !== 'id').map(([, v]) => v), valores.id)
    : db.prepare(`INSERT INTO ${destino} (${campos.map(([c]) => c).join(', ')}) VALUES (${campos.map(() => '?').join(', ')})`).bind(...campos.map(([, v]) => v))
  return [db.prepare(`UPDATE ${origem} SET status = 'CANCELADO', atualizado_em = CURRENT_TIMESTAMP WHERE lancamentos_id = ? AND status <> 'CANCELADO'`).bind(id), salvar]
}
