import { chaveStorageDeUrl } from '../lib/storage'

export function selecionarAnexosEnvioPagamento(valor: unknown, ids: string[], cotistaId: string): Array<Record<string, unknown>> {
  let anexos: unknown = valor
  if (typeof anexos === 'string') {
    try { anexos = JSON.parse(anexos) } catch { return [] }
  }
  if (!Array.isArray(anexos)) return []
  const idsSelecionados = new Set(ids)
  return anexos.filter((anexo): anexo is Record<string, unknown> =>
    Boolean(anexo && typeof anexo === 'object') &&
    idsSelecionados.has(String((anexo as Record<string, unknown>).id ?? '')) &&
    (!String((anexo as Record<string, unknown>).cotista_id ?? '') || !cotistaId || String((anexo as Record<string, unknown>).cotista_id) === cotistaId),
  )
}

/** Resolve os contratos atuais e legados gravados em envio_despesas.anexos_json. */
export function chaveStorageDoAnexo(anexo: Record<string, unknown>): string {
  const aninhado = [anexo.arquivo, anexo.file, anexo.documento].find((valor) => valor && typeof valor === 'object') as Record<string, unknown> | undefined
  const valores = [
    anexo.storage_key, anexo.storageKey, anexo.key, anexo.url, anexo.arquivo_url,
    anexo.url_arquivo, anexo.caminho_arquivo, anexo.path, anexo.caminho,
    typeof anexo.arquivo === 'string' ? anexo.arquivo : undefined,
    aninhado?.storage_key, aninhado?.storageKey, aninhado?.key, aninhado?.url,
    aninhado?.arquivo_url, aninhado?.url_arquivo, aninhado?.caminho_arquivo,
    aninhado?.path, aninhado?.caminho,
  ]
  let primeiroValor: string | null = null
  for (const valor of valores) {
    if (!valor) continue
    const bruto = String(valor).trim()
    if (!bruto) continue
    let chave = chaveStorageDeUrl(bruto)
    try {
      // Uploads de despesas persistem URLs relativas com ?key=...; URL() sem
      // uma base não as analisa, então extraímos a query usando uma origem local.
      const chaveQuery = new URL(bruto, 'https://share-brasil.invalid').searchParams.get('key')
      if (chaveQuery) chave = chaveStorageDeUrl(chaveQuery)
    } catch { /* mantém a chave resolvida pelo parser de URLs atual */ }
    primeiroValor ??= chave || null
    // Só devolve chaves no namespace autorizado. Continua procurando aliases
    // válidos se um campo legado prioritário contiver uma URL de apresentação.
    if (/^(?:share\/)?nf-boletos-clients\//.test(chave)) return chave
  }
  return primeiroValor ?? ''
}
