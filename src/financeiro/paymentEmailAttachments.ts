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
  const valor = anexo.storage_key || anexo.storageKey || anexo.key || anexo.url || anexo.arquivo_url
    || anexo.url_arquivo || anexo.caminho_arquivo || anexo.path || anexo.caminho
    || (typeof anexo.arquivo === 'string' ? anexo.arquivo : undefined)
    || aninhado?.storage_key || aninhado?.storageKey || aninhado?.key || aninhado?.url
    || aninhado?.arquivo_url || aninhado?.url_arquivo || aninhado?.caminho_arquivo
    || aninhado?.path || aninhado?.caminho
  return chaveStorageDeUrl(valor)
}
