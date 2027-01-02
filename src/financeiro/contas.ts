import { selecionarColunaOpcional, type FinanceSchema } from './schemaSql'

type FonteConta = 'lancamentos' | 'movimentos_holding'

const camposContaPagar = [
  'id',
  'lancamentos_id',
  'movimentos_id',
  'cotista_id',
  'colaborador_id',
  'descricao',
  'valor_centavos',
  'data_emissao',
  'data_vencimento',
  'data_pagamento',
  'data_pagamento_agendada',
  'categoria_id',
  'categoria_nome',
  'fornecedor_id',
  'fornecedor_nome',
  'aeronave_id',
  'pago_diretamente',
  'pago_por',
  'status',
  'origem_tipo',
  'origem_id',
  'tipo_documento',
  'documento',
  'numero_doc',
  'numero_nf',
  'numero_recibo',
  'numero_boleto',
  'numero_demonstrativo',
  'url_doc',
  'url_nf',
  'url_recibo',
  'url_boleto',
  'url_demonstrativo',
  'anexos_json',
  'email_enviado_em',
  'comprovante_url',
  'comprovante_pagamento_url',
  'banco_pagamento',
  'conta_bancaria_id',
  'observacoes',
  'criado_por',
  'criado_em',
  'atualizado_em',
] as const

export function projetarCamposContaPagar(schema: FinanceSchema, alias: string): string {
  return camposContaPagar
    .map(campo => selecionarColunaOpcional(schema, 'contas_apagar', alias, [campo], campo))
    .join(', ')
}

const camposFonteConta: Array<[string, readonly string[], readonly string[]]> = [
  ['data_emissao', ['data_emissao', 'data'], ['data_emissao', 'data']],
  ['data_vencimento', ['data_vencimento'], ['data_vencimento']],
  ['data_pagamento', ['data_pagamento'], ['data_pagamento']],
  ['periodicidade', ['periodicidade'], ['periodicidade']],
  ['valor_centavos', ['valor_centavos'], ['valor_centavos']],
  ['categoria_id', ['categoria_share_id', 'categoria_cliente_id', 'categoria_id'], ['categoria_id']],
  ['categoria_nome', ['categoria_nome'], ['categoria_nome']],
  ['grupo_categoria', ['grupo_categoria'], ['grupo_categoria']],
  ['subcategoria_1', ['subcategoria_1'], ['subcategoria_1']],
  ['subcategoria_2', ['subcategoria_2'], ['subcategoria_2']],
  ['subcategoria_3', ['subcategoria_3'], ['subcategoria_3']],
  ['subcategoria_4', ['subcategoria_4'], ['subcategoria_4']],
  ['tipo_rateio', ['tipo_rateio'], ['tipo_rateio']],
  ['fluxo', ['fluxo'], ['fluxo']],
  ['tipo_caixa', ['tipo_caixa'], ['tipo_caixa']],
  ['reembolsavel', ['reembolsavel'], ['reembolsavel']],
  ['reembolso_quitado', ['reembolso_quitado'], ['reembolso_quitado']],
  ['descricao', ['descricao'], ['descricao']],
  ['aeronave_id', ['aeronave_id'], ['aeronave_id']],
  ['holding_id', ['holding_id'], ['holding_id']],
  ['conta_bancaria_id', ['conta_bancaria_id'], ['conta_bancaria_id']],
  ['fornecedor_id', ['fornecedores_favoritos_id', 'fornecedor_id'], ['fornecedor_id']],
  ['fornecedor_nome', ['fornecedor_nome'], ['fornecedor_nome']],
  ['documento', ['documento'], ['documento']],
  ['numero_doc', ['numero_doc', 'documento_numero'], ['numero_doc', 'documento_numero']],
  ['tipo_documento', ['tipo_documento'], ['tipo_documento']],
  ['numero_nf', ['numero_nf'], ['numero_nf']],
  ['numero_recibo', ['numero_recibo'], ['numero_recibo']],
  ['numero_boleto', ['numero_boleto'], ['numero_boleto']],
  ['numero_demonstrativo', ['numero_demonstrativo'], ['numero_demonstrativo']],
  ['url_doc', ['url_doc', 'documento_url'], ['url_doc', 'documento_url']],
  ['url_nf', ['url_nf'], ['url_nf']],
  ['url_recibo', ['url_recibo'], ['url_recibo']],
  ['url_demonstrativo', ['url_demonstrativo'], ['url_demonstrativo']],
  ['url_boleto', ['url_boleto'], ['url_boleto']],
  ['anexos_json', ['anexos_json'], ['anexos_json']],
  ['email_enviado_em', ['email_enviado_em'], ['email_enviado_em']],
  ['comprovante_url', ['comprovante_url'], ['comprovante_url']],
  ['pago_diretamente', ['pago_diretamente'], ['pago_diretamente']],
  ['pago_por', ['pago_por'], ['pago_por']],
  ['registrado_por', ['registrado_por'], ['registrado_por']],
  ['status', ['status'], ['status']],
  ['observacoes', ['observacoes'], ['observacoes']],
  ['origem_tipo', ['origem_tipo'], ['origem_tipo']],
  ['origem_id', ['origem_id'], ['origem_id']],
  ['numero_voo', ['numero_voo'], ['numero_voo']],
]

function expressaoOpcional(
  schema: FinanceSchema,
  tabela: FonteConta,
  alias: 'l' | 'mh',
  alternativas: readonly string[],
): string {
  const disponiveis = alternativas.filter(coluna => schema.get(tabela)?.has(coluna))
  if (!disponiveis.length) return 'NULL'
  if (disponiveis.length === 1) return `${alias}.${disponiveis[0]}`
  return `COALESCE(${disponiveis.map(coluna => `${alias}.${coluna}`).join(', ')})`
}

export function projetarCamposFonteBaixa(
  schema: FinanceSchema,
  aliasLancamento: 'l',
  aliasMovimento: 'mh',
  aliasObrigacao: 'cp' | 'cr',
): string {
  return camposFonteConta.map(([campo, alternativasLancamento, alternativasMovimento]) => {
    const lancamento = expressaoOpcional(schema, 'lancamentos', aliasLancamento, alternativasLancamento)
    const movimento = expressaoOpcional(schema, 'movimentos_holding', aliasMovimento, alternativasMovimento)
    const expressao = campo === 'tipo_caixa'
      ? `CASE WHEN ${aliasObrigacao}.movimentos_id IS NOT NULL THEN 'HOLDING' ELSE ${lancamento} END`
      : `CASE WHEN ${aliasObrigacao}.movimentos_id IS NOT NULL THEN ${movimento} ELSE ${lancamento} END`
    return `${expressao} AS lancamento_${campo}`
  }).join(', ')
}

export function projetarCamposConta(
  schema: FinanceSchema,
  tabela: FonteConta,
  alias: string,
  prefixo: 'lancamento' | 'movimento',
): string {
  return camposFonteConta
    .map(([campo, alternativasLancamento, alternativasMovimento]) => {
      const alternativas = tabela === 'lancamentos' ? alternativasLancamento : alternativasMovimento
      return selecionarColunaOpcional(schema, tabela, alias, alternativas, `${prefixo}_${campo}`)
    })
    .join(', ')
}

export type NaturezaCardFinanceiro = 'PAGAMENTO_DIRETO' | 'RECEBIMENTO_SHARE' | 'DESPESA_SHARE'

const flag = (value: unknown) =>
  value === true || value === 1 || value === '1' || String(value ?? '').toUpperCase() === 'TRUE'

export function classificarNaturezaCardFinanceiro(row: Record<string, unknown>): NaturezaCardFinanceiro | null {
  const tipoCaixa = String(row.lancamento_tipo_caixa ?? row.movimento_tipo_caixa ?? row.tipo_caixa ?? '').toUpperCase()
  const fluxo = String(row.lancamento_fluxo ?? row.movimento_fluxo ?? row.fluxo ?? '').toUpperCase()
  const grupo = String(row.lancamento_grupo_categoria ?? row.movimento_grupo_categoria ?? row.grupo_categoria ?? '').toUpperCase()
  const reembolsavel = flag(row.lancamento_reembolsavel ?? row.movimento_reembolsavel ?? row.reembolsavel)
  const temContaAReceber = flag(row.tem_conta_areceber)

  if (temContaAReceber) return 'RECEBIMENTO_SHARE'
  if (reembolsavel || grupo.includes('REEMBOLS')) return 'DESPESA_SHARE'
  if (['CLIENTE', 'HOLD', 'HOLDING'].includes(tipoCaixa) && ['SAIDA', 'DESPESA'].includes(fluxo)) return 'PAGAMENTO_DIRETO'
  if (tipoCaixa === 'SHARE' && ['SAIDA', 'DESPESA'].includes(fluxo)) return 'DESPESA_SHARE'
  return null
}

const rotuloNatureza: Record<NaturezaCardFinanceiro, string> = {
  PAGAMENTO_DIRETO: 'Pagamento direto',
  RECEBIMENTO_SHARE: 'Reembolso Share',
  DESPESA_SHARE: 'Despesa Share',
}

export function mapConta(row: Record<string, unknown>): Record<string, unknown> {
  const documento = row.lancamento_documento ?? row.movimento_documento ?? row.lancamento_numero_doc ?? row.movimento_numero_doc ?? row.lancamento_numero_demonstrativo ?? row.movimento_numero_demonstrativo ?? row.lancamento_numero_nf ?? row.movimento_numero_nf ?? row.lancamento_numero_recibo ?? row.movimento_numero_recibo ?? row.documento ?? row.numero_doc ?? row.numero_demonstrativo ?? row.numero_nf ?? row.numero_recibo ?? null
  const documentoUrl = row.relatorio_pdf_url ?? row.lancamento_url_demonstrativo ?? row.movimento_url_demonstrativo ?? row.url_demonstrativo ?? row.lancamento_url_nf ?? row.movimento_url_nf ?? row.url_nf ?? row.lancamento_url_recibo ?? row.movimento_url_recibo ?? row.url_recibo ?? row.lancamento_url_boleto ?? row.movimento_url_boleto ?? row.url_boleto ?? row.lancamento_url_doc ?? row.movimento_url_doc ?? row.url_doc ?? row.lancamento_boleto_url ?? row.lancamento_nf_url ?? row.boleto_url ?? row.nf_url ?? null
  const subcategorias = [1, 2, 3, 4].map(numero => row[`lancamento_subcategoria_${numero}`] ?? row[`movimento_subcategoria_${numero}`] ?? row[`subcategoria_${numero}`]).filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
  const naturezasValidas: readonly NaturezaCardFinanceiro[] = ['PAGAMENTO_DIRETO', 'RECEBIMENTO_SHARE', 'DESPESA_SHARE']
  const naturezaInformada = String(row.naturezaBaixa ?? row.natureza ?? '')
  const naturezaBaixa = naturezasValidas.find(natureza => natureza === naturezaInformada)
    ?? classificarNaturezaCardFinanceiro(row)
  const valorCentavos = row.lancamento_valor_centavos ?? row.movimento_valor_centavos ?? row.valor_centavos
  return {
    id: row.id,
    dataEmissao: row.lancamento_data_emissao ?? row.data_emissao ?? row.data ?? null,
    dataVencimento: row.lancamento_data_vencimento ?? row.movimento_data_vencimento ?? row.data_vencimento,
    periodicidade: row.lancamento_periodicidade ?? row.movimento_periodicidade ?? row.periodicidade ?? null,
    valorEfetivoBaixaCentavos: row.lancamento_valor_efetivo_baixa_centavos ?? null,
    motivoDivergenciaBaixa: row.lancamento_motivo_divergencia_baixa ?? null,
    observacoesBaixa: row.lancamento_observacoes_baixa ?? null,
    observacoes: row.lancamento_observacoes ?? row.observacoes ?? null,
    valor: valorCentavos == null ? Number(row.valor ?? 0) : Number(valorCentavos) / 100,
    valorCentavos: valorCentavos == null ? null : Number(valorCentavos),
    categoriaId: row.lancamento_categoria_id ?? row.movimento_categoria_id ?? row.categoria_id ?? null,
    categoriaNome: row.lancamento_categoria_nome ?? row.movimento_categoria_nome ?? row.categoria_nome ?? null,
    grupoCategoria: row.lancamento_grupo_categoria ?? row.movimento_grupo_categoria ?? row.grupo_categoria ?? null,
    subcategorias,
    tipoRateio: row.lancamento_tipo_rateio ?? row.movimento_tipo_rateio ?? row.tipo_rateio ?? null,
    fluxo: row.lancamento_fluxo ?? row.movimento_fluxo ?? row.fluxo ?? null,
    reembolsavel: flag(row.lancamento_reembolsavel ?? row.movimento_reembolsavel ?? row.reembolsavel),
    reembolsoQuitado: flag(row.lancamento_reembolso_quitado ?? row.movimento_reembolso_quitado ?? row.reembolso_quitado),
    descricao: row.lancamento_descricao ?? row.movimento_descricao ?? row.descricao ?? null,
    criadoPor: row.criado_por ?? null,
    aeronaveId: row.lancamento_aeronave_id ?? row.movimento_aeronave_id ?? row.aeronave_id ?? null,
    aeronaveMatricula: row.aeronave_matricula ?? null,
    fornecedorId: row.lancamento_fornecedor_id ?? row.movimento_fornecedor_id ?? row.fornecedor_id ?? row.fornecedor_origem_id ?? row.fornecedores_favoritos_id ?? null,
    fornecedor: row.lancamento_fornecedor_nome ?? row.movimento_fornecedor_nome ?? row.fornecedor_nome ?? row.fornecedor ?? null,
    numeroVoo: row.lancamento_numero_voo ?? row.movimento_numero_voo ?? row.numero_voo ?? null,
    pagoDiretamente: flag(row.lancamento_pago_diretamente ?? row.movimento_pago_diretamente ?? row.pago_diretamente),
    registradoPor: row.lancamento_registrado_por ?? row.movimento_registrado_por ?? row.registrado_por ?? null,
    cotistaId: row.cotista_id ?? null,
    cotistaNome: row.cotista_nome ?? null,
    colaboradorId: row.colaborador_id ?? null,
    colaboradorNome: row.colaborador_nome ?? null,
    holdingNome: row.holding_nome ?? null,
    tipoCaixa: row.lancamento_tipo_caixa ?? row.movimento_tipo_caixa ?? row.tipo_caixa ?? (row.movimentos_id ? 'HOLDING' : row.cotista_id ? 'CLIENTE' : 'SHARE'),
    temContaAReceber: flag(row.tem_conta_areceber),
    naturezaBaixa,
    rotuloNaturezaBaixa: naturezaBaixa ? rotuloNatureza[naturezaBaixa] : null,
    holdingId: row.lancamento_holding_id ?? row.movimento_holding_id ?? row.holding_id ?? null,
    movimentoHoldingId: row.movimentos_id ?? null,
    boletoUrl: row.lancamento_url_boleto ?? row.movimento_url_boleto ?? row.lancamento_boleto_url ?? row.url_boleto ?? row.boleto_url ?? null,
    nfUrl: row.lancamento_url_nf ?? row.movimento_url_nf ?? row.lancamento_nf_url ?? row.url_nf ?? row.nf_url ?? null,
    nfSaidaId: row.nf_saida_id ?? null,
    dataPagamento: row.lancamento_data_pagamento ?? row.movimento_data_pagamento ?? row.data_pagamento ?? row.data_recebimento ?? null,
    pagoPor: row.lancamento_pago_por ?? row.movimento_pago_por ?? row.pago_por ?? null,
    bancoPagamento: row.banco_pagamento ?? row.banco_recebimento ?? null,
    comprovantePagamentoUrl: row.lancamento_comprovante_url ?? row.movimento_comprovante_url ?? row.comprovante_pagamento_url ?? row.comprovante_recebimento_url ?? null,
    documento,
    tipoDocumento: row.lancamento_tipo_documento ?? row.tipo_documento ?? null,
    numeroDoc: row.lancamento_numero_doc ?? row.movimento_numero_doc ?? row.numero_doc ?? null,
    numeroNf: row.lancamento_numero_nf ?? row.movimento_numero_nf ?? row.numero_nf ?? null,
    numeroRecibo: row.lancamento_numero_recibo ?? row.movimento_numero_recibo ?? row.numero_recibo ?? null,
    numeroBoleto: row.lancamento_numero_boleto ?? row.movimento_numero_boleto ?? row.numero_boleto ?? null,
    numeroDemonstrativo: row.lancamento_numero_demonstrativo ?? row.movimento_numero_demonstrativo ?? row.numero_demonstrativo ?? null,
    contaBancariaId: row.lancamento_conta_bancaria_id ?? row.movimento_conta_bancaria_id ?? row.conta_bancaria_id ?? null,
    email_enviado_em: row.lancamento_email_enviado_em ?? row.movimento_email_enviado_em ?? row.email_enviado_em ?? null,
    documentoUrl,
    anexos_json: row.lancamento_anexos_json ?? row.movimento_anexos_json ?? row.anexos_json ?? null,
    url_demonstrativo: row.lancamento_url_demonstrativo ?? row.movimento_url_demonstrativo ?? row.url_demonstrativo ?? null,
    url_nf: row.lancamento_url_nf ?? row.movimento_url_nf ?? row.url_nf ?? null,
    url_recibo: row.lancamento_url_recibo ?? row.movimento_url_recibo ?? row.url_recibo ?? null,
    url_boleto: row.lancamento_url_boleto ?? row.movimento_url_boleto ?? row.url_boleto ?? null,
    url_doc: row.lancamento_url_doc ?? row.movimento_url_doc ?? row.url_doc ?? null,
    lancamentoId: row.lancamento_id ?? row.lancamentos_id ?? row.lancamento_receita_id ?? null,
    origemTipo: row.lancamento_origem_tipo ?? row.movimento_origem_tipo ?? row.origem_tipo ?? null,
    origemId: row.lancamento_origem_id ?? row.movimento_origem_id ?? row.origem_id ?? null,
    status: String(row.lancamento_status ?? row.movimento_status ?? '').trim().toUpperCase() === 'CANCELADO' ? 'CANCELADO' : row.status,
    solicitanteNome: row.solicitante_nome ?? null,
    criadoEm: row.criado_em,
    atualizadoEm: row.atualizado_em,
  }
}
