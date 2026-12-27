type Row = Record<string, unknown>
const entrada = (fluxo: unknown) => ['ENTRADA', 'APORTE', 'ESTORNO', 'REEMBOLSO'].includes(String(fluxo).toUpperCase())
const dataValida = (valor: unknown) => {
  const texto = String(valor ?? '')
  const data = /^\d{4}-\d{2}-\d{2}$/.test(texto) ? new Date(`${texto}T00:00:00Z`) : null
  return Boolean(data && Number.isFinite(data.getTime()) && data.toISOString().slice(0, 10) === texto)
}
const falhar = (mensagem: string): never => { throw new Error(mensagem) }
const temCampo = (valor: object, campo: PropertyKey) => Object.prototype.hasOwnProperty.call(valor, campo)

/** Edita o movimento e suas obrigações no mesmo batch, inclusive após a baixa. */
export async function editarMovimentoHolding(db: D1Database, id: string, body: Row) {
  const atual = await db.prepare('SELECT * FROM movimentos_holding WHERE id = ?').bind(id).first<Row>()
  if (!atual) return falhar('Movimento da holding não encontrado.')
  const camposPermitidos = ['descricao', 'data_emissao', 'data_vencimento', 'periodicidade', 'observacoes', 'fluxo', 'valor_centavos', 'data_pagamento', 'conta_bancaria_id', 'pago_diretamente', 'forma_pagamento', 'categoria_nome', 'fornecedor_nome', 'numero_doc', 'url_doc', 'numero_nf', 'url_nf', 'numero_recibo', 'url_recibo', 'numero_boleto', 'url_boleto', 'numero_demonstrativo', 'url_demonstrativo', 'comprovante_url']
  const campos = Object.fromEntries(camposPermitidos.filter(campo => temCampo(body, campo)).map(campo => [campo, body[campo] ?? null]))
  if (body.data !== undefined && campos.data_emissao === undefined) campos.data_emissao = body.data
  const novo = { ...atual, ...campos }
  if (!String(novo.descricao ?? '').trim()) return falhar('Informe a descrição do movimento.')
  const fluxo = String(novo.fluxo).trim().toUpperCase()
  if (!['ENTRADA', 'SAIDA', 'APORTE', 'ESTORNO', 'REEMBOLSO'].includes(fluxo)) return falhar('Fluxo da holding inválido.')
  if (temCampo(campos, 'fluxo')) campos.fluxo = fluxo
  const valor = Number(novo.valor_centavos)
  if (!Number.isSafeInteger(valor) || valor <= 0) return falhar('Informe um valor positivo em centavos.')
  if (!dataValida(novo.data_emissao) || (novo.data_vencimento && !dataValida(novo.data_vencimento))) return falhar('Informe datas válidas para o movimento.')
  if (campos.periodicidade && !['ÚNICO', 'EVENTUAL', 'MENSAL', 'BIMESTRAL', 'TRIMESTRAL', 'SEMESTRAL', 'ANUAL', 'A CADA 50 H', 'A CADA 100 H'].includes(String(campos.periodicidade))) return falhar('Periodicidade inválida.')
  const baixado = ['PAGO', 'RECEBIDO'].includes(String(atual.status).toUpperCase())
  const mudouDirecao = entrada(atual.fluxo) !== entrada(fluxo)
  if ((temCampo(campos, 'data_pagamento') || (baixado && mudouDirecao)) && !dataValida(novo.data_pagamento)) return falhar('Informe a data da baixa registrada.')
  const alterouPagamentoDireto = baixado && temCampo(campos, 'pago_diretamente')
  const pagamentoDireto = alterouPagamentoDireto
    ? campos.pago_diretamente === true || Number(campos.pago_diretamente) === 1
    : atual.pago_diretamente === true || Number(atual.pago_diretamente) === 1
  if (alterouPagamentoDireto) {
    if (pagamentoDireto && fluxo !== 'SAIDA') return falhar('O tipo de saída só pode ser alterado em despesas pagas.')
    campos.pago_diretamente = pagamentoDireto ? 1 : 0
    if (pagamentoDireto) campos.conta_bancaria_id = null
  }
  if ((temCampo(campos, 'conta_bancaria_id') || alterouPagamentoDireto || (baixado && mudouDirecao)) && !pagamentoDireto) {
    const conta = await db.prepare('SELECT id, tipo_caixa, holding_id FROM contas_bancarias WHERE id = ?').bind(novo.conta_bancaria_id ?? null).first<Row>()
    const preservaContaShare = baixado && novo.conta_bancaria_id === atual.conta_bancaria_id && String(conta?.tipo_caixa).toUpperCase() === 'SHARE'
    if (!preservaContaShare && (!conta || !['HOLDING', 'HOLD'].includes(String(conta.tipo_caixa).toUpperCase()) || conta.holding_id !== atual.holding_id)) return falhar('Selecione uma conta bancária da própria holding.')
  }
  if (baixado && String(atual.fluxo).toUpperCase() !== fluxo) campos.status = entrada(fluxo) ? 'RECEBIDO' : 'PAGO'
  if (mudouDirecao) {
    const recebivel = await db.prepare('SELECT id FROM contas_areceber WHERE movimentos_id = ? LIMIT 1').bind(id).first()
    if (recebivel) return falhar('Este movimento está vinculado a uma receita da Share. Corrija o fluxo no lançamento da Share, preservando a saída da holding.')
  }
  const rateios = (await db.prepare("SELECT * FROM rateio_hold WHERE movimento_id = ? AND status <> 'CANCELADO' ORDER BY id").bind(id).all<Row>()).results ?? []
  const linhasRateio = Array.isArray(body.rateios) ? body.rateios as Row[] : null
  const tipoRateio = body.tipo_rateio === undefined ? null : String(body.tipo_rateio ?? '').trim().toUpperCase()
  if (tipoRateio && !['FIXO', 'VARIAVEL_POR_VOO', 'VARIAVEL_POR_HORA', 'VARIAVEL_POR_USO', 'VOO_EMPRESTIMO'].includes(tipoRateio)) return falhar('Tipo de rateio inválido.')
  if (linhasRateio) {
    if (baixado || rateios.some(r => Number(r.valor_pago_real_centavos ?? 0) > 0)) return falhar('Não é possível alterar o rateio depois de qualquer pagamento confirmado.')
    if (!rateios.length || linhasRateio.length !== rateios.length) return falhar('A lista de sócios do rateio não corresponde ao lançamento.')
    const porSocio = new Map(rateios.map(r => [String(r.socio_id), r]))
    const ids = new Set<string>()
    let somaValores = 0
    let somaPercentual = 0
    for (const linha of linhasRateio) {
      const socioId = String(linha.socio_id ?? '').trim()
      const percentual = Number(linha.percentual_uso ?? linha.percentual_sociedade ?? linha.percentual)
      const valorLinha = Number(linha.valor_rateado_centavos ?? linha.valor_centavos)
      if (!socioId || ids.has(socioId) || !porSocio.has(socioId) || !Number.isFinite(percentual) || percentual <= 0 || !Number.isSafeInteger(valorLinha) || valorLinha <= 0) return falhar('Dados individuais do rateio inválidos.')
      ids.add(socioId); somaValores += valorLinha; somaPercentual += percentual
    }
    if (ids.size !== porSocio.size || somaValores !== valor || Math.abs(somaPercentual - 100) > 0.01) return falhar('O rateio deve somar o total exato e 100% entre os sócios.')
  }
  const mudouValor = valor !== Number(atual.valor_centavos)
  if (mudouValor && await db.prepare('SELECT id FROM contas_areceber WHERE movimentos_id = ? LIMIT 1').bind(id).first()) return falhar('O valor está vinculado a uma receita da Share. Corrija o documento na origem para manter os dois caixas conciliados.')
  if (mudouValor && rateios.some(r => Number(r.valor_pago_real_centavos) > 0 && Number(r.valor_pago_real_centavos) !== Number(r.valor_rateado_centavos))) return falhar('O rateio possui pagamentos parciais. Concilie os valores individuais antes de alterar o total.')
  const statements: D1PreparedStatement[] = []
  const atualizar = (tabela: string, valores: Row, onde: string, chave: unknown) => {
    if (!Object.keys(valores).length) return
    statements.push(db.prepare(`UPDATE ${tabela} SET ${Object.keys(valores).map(c => `${c} = ?`).join(', ')}, atualizado_em = CURRENT_TIMESTAMP WHERE ${onde} = ?`).bind(...Object.values(valores), chave))
  }
  atualizar('movimentos_holding', campos, 'id', id)
  const soma = rateios.reduce((total, r) => total + Number(r.valor_rateado_centavos), 0)
  if (mudouValor && rateios.length && soma <= 0) return falhar('Rateio sem valores válidos para recalcular.')
  // Distribuição por maiores restos mantém a soma exata dos centavos.
  const parcelas = rateios.map(r => valor * Number(r.valor_rateado_centavos) / (soma || 1))
  const inteiros = parcelas.map(Math.floor)
  const ordem = parcelas.map((n, i) => ({ i, resto: n - inteiros[i] })).sort((a, b) => b.resto - a.resto)
  const restantes = valor - inteiros.reduce((a, b) => a + b, 0)
  if (mudouValor) for (let n = 0; n < restantes && n < ordem.length; n++) inteiros[ordem[n].i]++
  for (const [i, rateio] of rateios.entries()) {
    const dados: Row = {}
    for (const [origem, destino] of [['descricao', 'descricao_despesa'], ['data_emissao', 'data_emissao'], ['data_vencimento', 'data_vencimento'], ['data_pagamento', 'data_pagamento'], ['observacoes', 'observacoes'], ['categoria_nome', 'categoria_nome'], ['fornecedor_nome', 'fornecedor'], ['periodicidade', 'periodicidade'], ['status', 'status']]) if (temCampo(campos, origem)) dados[destino] = campos[origem]
    if (alterouPagamentoDireto) dados.pago_diretamente = pagamentoDireto ? 1 : 0
    if (tipoRateio) dados.tipo_rateio = tipoRateio
    const rateioNovo = linhasRateio?.find(linha => String(linha.socio_id) === String(rateio.socio_id))
    if (rateioNovo) {
      dados.percentual_sociedade = Number(rateioNovo.percentual_uso ?? rateioNovo.percentual_sociedade ?? rateioNovo.percentual)
      dados.percentual_uso = dados.percentual_sociedade
      dados.valor_rateado_centavos = Number(rateioNovo.valor_rateado_centavos ?? rateioNovo.valor_centavos)
      dados.valor_total_centavos = valor
    }
    if (mudouValor && !rateioNovo) {
      dados.valor_total_centavos = valor
      dados.valor_rateado_centavos = inteiros[i]
      if (baixado || Number(rateio.valor_pago_real_centavos) === Number(rateio.valor_rateado_centavos)) dados.valor_pago_real_centavos = inteiros[i]
    }
    atualizar('rateio_hold', dados, 'id', rateio.id)
  }
  const pagar: Row = {}
  for (const [origem, destino] of [['descricao', 'descricao'], ['data_vencimento', 'data_vencimento'], ['valor_centavos', 'valor_centavos'], ['data_pagamento', 'data_pagamento'], ['conta_bancaria_id', 'banco_pagamento'], ['comprovante_url', 'comprovante_pagamento_url'], ['categoria_nome', 'categoria_nome']]) if (temCampo(campos, origem)) pagar[destino] = campos[origem]
  if (alterouPagamentoDireto && pagamentoDireto) pagar.banco_pagamento = null
  atualizar('contas_apagar', pagar, 'movimentos_id', id)
  if (statements.length) await db.batch(statements)
  return db.prepare('SELECT * FROM movimentos_holding WHERE id = ?').bind(id).first<Row>()
}
