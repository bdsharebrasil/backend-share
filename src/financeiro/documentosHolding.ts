import { holdingMovementColumn, loadSchema } from './FinanceiroKernel'

type Row = Record<string, unknown>
const texto = (v: unknown) => String(v ?? '').trim()
const referencias = (r: Row) => [r.id, r.origem_id, r.lancamento_id, r.lancamentos_id, r.abastecimentos_id, r.recibo_id, r.envio_despesa_id, r.movimentos_holding_id, r.movimentacao_id].map(texto).filter(Boolean)

export function documentosDasFontes(fontes: Row[]) {
  const documentos: { tipo: string; numero: string | null; url: string | null }[] = []
  const adicionar = (tipo: string, numero: unknown, url: unknown) => {
    const n = texto(numero), u = texto(url)
    if ((n || u) && !documentos.some(d => d.tipo === tipo && d.numero === (n || null) && d.url === (u || null))) documentos.push({ tipo, numero: n || null, url: u || null })
  }
  for (const fonte of fontes) {
    const r = fonte
    try {
      const ab = JSON.parse(texto(r.abastecimento_json) || 'null')
      if (ab && typeof ab === 'object') {
        for (const d of documentosDasFontes([{...ab, abastecimento_json: null}])) adicionar(d.tipo, d.numero, d.url)
      }
    } catch { /* Abastecimento legado sem JSON válido. */ }
    adicionar('NF', r.numero_nf, r.url_nf ?? r.nota_url ?? r.nf_url)
    adicionar('REC', r.numero_recibo, r.url_recibo ?? r.pdf_url)
    adicionar('COMANDA', r.numero_comanda, r.comanda_url)
    adicionar('DOC', r.numero_doc ?? r.documento_numero ?? r.numero_documento_anexo, r.url_doc ?? r.documento_url)
    adicionar('BOLETO', r.numero_boleto, r.url_boleto ?? r.boleto_url)
    adicionar('DEMONSTRATIVO', r.numero_demonstrativo, r.url_demonstrativo)
    let anexos: Row[] = []
    try { const v = JSON.parse(texto(r.anexos_json) || '[]'); if (Array.isArray(v)) anexos = v } catch { /* Campo legado sem JSON válido. */ }
    for (const a of anexos) adicionar(texto(a.tipo || a.nome || 'ANEXO').toUpperCase(), a.numero, a.url ?? a.href)
  }
  return documentos
}

/** Usa vínculos por ID, sem inferir documentos por valor, data ou aeronave. */
export async function enriquecerMovimentosHolding(db: D1Database, movimentos: Row[]): Promise<Row[]> {
  if (!movimentos.length) return movimentos
  const schema = await loadSchema(db)
  const coluna = holdingMovementColumn(schema)
  const ids = movimentos.map(r => texto(r.id))
  const rateios = schema.get('rateio_hold')?.has(coluna)
    ? (await db.prepare(`SELECT * FROM rateio_hold WHERE ${coluna} IN (SELECT value FROM json_each(?)) AND UPPER(COALESCE(status, '')) <> 'CANCELADO'`).bind(JSON.stringify(ids)).all<Row>()).results ?? [] : []
  const fontes = new Map(movimentos.map(m => [texto(m.id), [m, ...rateios.filter(r => texto(r[coluna]) === texto(m.id))]]))
  const tabelas = ['lancamentos', 'recibos', 'envio_despesas', 'abastecimentos']
  if (!schema.has('envio_despesas')) {
    const info = await db.prepare("SELECT name FROM pragma_table_info('envio_despesas')").all<{name:string}>()
    schema.set('envio_despesas', new Set((info.results ?? []).map(c => c.name)))
  }
  // Duas passagens recuperam também o abastecimento apontado pelo lançamento.
  for (let rodada = 0; rodada < 2; rodada++) for (const tabela of tabelas) {
    const colunas = schema.get(tabela)
    if (!colunas?.has('id')) continue
    const chaves = [...new Set([...fontes.values()].flatMap(rows => rows.flatMap(referencias)))]
    const vinculos = ['id', 'origem_id', 'lancamento_id', 'movimentos_holding_id', 'movimentacao_id'].filter(c => colunas.has(c))
    const query = `SELECT * FROM ${tabela} WHERE ${vinculos.map(c => `${c} IN (SELECT value FROM json_each(?1))`).join(' OR ')}`
    const registros = (await db.prepare(query).bind(JSON.stringify(chaves)).all<Row>()).results ?? []
    for (const rows of fontes.values()) {
      const refs = new Set(rows.flatMap(referencias))
      for (const r of registros) if (vinculos.some(c => refs.has(texto(r[c]))) && !rows.some(s => s === r || (s.__fonte === tabela && s.id === r.id))) rows.push({...r, __fonte:tabela})
    }
  }
  return movimentos.map(m => {
    const rows = fontes.get(texto(m.id)) ?? [m]
    const documentos = documentosDasFontes(rows)
    const entrada = ['ENTRADA','RECEITA','APORTE','ESTORNO','REEMBOLSO'].includes(texto(m.fluxo).toUpperCase())
    const origens = new Set<string>()
    if (!entrada) {
      if (Number(m.pago_diretamente) === 1 || Number(m.pago_direto_centavos) > 0) origens.add('SÓCIO')
      if (Number(m.pago_banco_holding_centavos) > 0) origens.add('HOLD')
      for (const r of rateios.filter(r => texto(r[coluna]) === texto(m.id))) {
        let parcelas: Row[] = []
        try { parcelas = JSON.parse(texto(r.baixas_json) || '[]') } catch { /* Legado. */ }
        if (Array.isArray(parcelas)) for (const p of parcelas) if (p.status === 'CONFIRMADO') {
          if (p.tipo_pagador === 'COTISTA') origens.add('SÓCIO')
          if (p.tipo_pagador === 'HOLDING') origens.add('HOLD')
          if (p.tipo_pagador === 'SHARE') origens.add('SHARE')
        }
        if (!parcelas.length && Number(r.pago_diretamente) === 1 && Number(r.valor_pago_real_centavos) > 0) origens.add('SÓCIO')
      }
      if (!origens.size && rows.some(r => r.tipo_recibo === 'recibo_reembolso' || (Number(r.reembolsavel) === 1 && r.tipo_caixa === 'SHARE' && r.fluxo === 'SAIDA'))) origens.add('SHARE')
      if (!origens.size && !m.receita_share_lancamento_id && texto(m.conta_tipo_caixa).toUpperCase() === 'SHARE') origens.add('SHARE')
    }
    return {...m, documentos, origem_pagamento: [...origens].join(' / ') || 'HOLD'}
  })
}
