type Row = Record<string, unknown>

const API_PREFIX = '/api/financeiro'

function texto(valor: unknown): string {
  return typeof valor === 'string' ? valor.trim() : ''
}

function caminhoDaUrl(valor: string): string {
  try {
    const url = new URL(valor)
    return decodeURIComponent(url.pathname).replace(/^\/+/, '')
  } catch {
    return valor.replace(/^\/+/, '')
  }
}

function queryKey(key: string): string {
  return encodeURIComponent(key)
}

/**
 * Converte chaves R2 e URLs públicas legadas em uma única URL relativa,
 * sempre protegida pela autenticação do backend.
 * URLs externas que não pertencem ao storage Share são preservadas.
 */
export function normalizarUrlDocumentoFinanceiro(valor: unknown): string | null {
  const original = texto(valor)
  if (!original) return null
  if (/^\/api\//i.test(original)) return original

  const caminho = caminhoDaUrl(original)
  const key = caminho.replace(/^share\//i, 'share/')
  const keySemShare = key.replace(/^share\//i, '')

  const comprovante = /^(financeiro\/(reembolsos|contas-areceber)\/[^/]+\/comprovante\/[A-Za-z0-9._-]+)$/i.exec(keySemShare)
  if (comprovante) {
    const tipo = comprovante[2].toLowerCase() === 'reembolsos' ? 'contas-apagar' : 'contas-areceber'
    const id = comprovante[1].split('/')[2]
    return `${API_PREFIX}/${tipo}/${encodeURIComponent(id)}/comprovante/arquivo?key=${queryKey(keySemShare)}`
  }

  if (/^(?:share\/)?(?:lancamento|recibo_saida|nota_fiscal_saida)\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/i.test(key)) {
    return `${API_PREFIX}/notas-saida/anexos/legacy/arquivo?key=${queryKey(key)}`
  }

  if (/^(?:share\/)?nf-boletos-clients\/.+$/i.test(key)) {
    return `${API_PREFIX}/envios-pagamento/anexos/arquivo?key=${queryKey(key)}`
  }

  const reciboPdf = /^(?:share\/)?recibos\/([^/]+)\/gerado\.pdf$/i.exec(key)
  if (reciboPdf) {
    return `${API_PREFIX}/recibos/${encodeURIComponent(reciboPdf[1])}/pdf/arquivo`
  }

  // Só converte URL absoluta quando o caminho tem formato conhecido do R2.
  // Outros endereços HTTPS continuam sendo documentos externos válidos.
  if (/^https?:\/\//i.test(original)) return original
  return original
}

function normalizarColecao(valor: unknown): unknown {
  let item: unknown = valor
  if (typeof item === 'string') {
    try { item = JSON.parse(item) } catch { return valor }
  }
  if (!Array.isArray(item)) return valor
  return item.map((anexo) => {
    if (!anexo || typeof anexo !== 'object' || Array.isArray(anexo)) return anexo
    const registro = { ...(anexo as Row) }
    const url = normalizarUrlDocumentoFinanceiro(registro.url ?? registro.arquivo_url ?? registro.caminho_arquivo)
    if (!url) return registro
    if ('url' in registro) registro.url = url
    if ('arquivo_url' in registro) registro.arquivo_url = url
    if ('caminho_arquivo' in registro) registro.caminho_arquivo = url
    if (!('url' in registro)) registro.url = url
    return registro
  })
}

/** Normaliza campos documentais e anexos_json de uma linha antes de serializar a API. */
export function normalizarDocumentosDaLinha<T extends Row>(row: T): T {
  const resultado: Row = { ...row }
  for (const campo of [
    'url_doc', 'url_nf', 'url_recibo', 'url_boleto', 'url_demonstrativo',
    'boleto_url', 'nf_url', 'comprovante_url', 'comprovante_pagamento_url',
    'comprovante_recebimento_url', 'comprovante_pagamento', 'comprovante_recebimento',
    'documento_url', 'holerite_url', 'pdf_url', 'relatorio_pdf_url',
  ]) {
    if (campo in resultado) {
      const normalizado = normalizarUrlDocumentoFinanceiro(resultado[campo])
      if (normalizado !== null) resultado[campo] = normalizado
    }
  }
  if ('anexos_json' in resultado && resultado.anexos_json != null) {
    const anexos = normalizarColecao(resultado.anexos_json)
    resultado.anexos_json = typeof resultado.anexos_json === 'string' ? JSON.stringify(anexos) : anexos
  }
  if ('anexos' in resultado && resultado.anexos != null) resultado.anexos = normalizarColecao(resultado.anexos)
  return resultado as T
}

export function normalizarDocumentosFinanceiros<T extends Row>(rows: T[]): T[] {
  return rows.map(normalizarDocumentosDaLinha)
}
