function listaAnexos(valor: unknown): Record<string, any>[] {
  try {
    const lista = Array.isArray(valor) ? valor : JSON.parse(String(valor || '[]'))
    return Array.isArray(lista) ? lista.filter((item) => item && typeof item.id === 'string') : []
  } catch { return [] }
}

// Aplicar somente na saída HTTP. Os fluxos internos precisam dos tokens e
// dos caminhos do R2 para enviar aprovações e processar os documentos.
export function semSegredos<T extends Record<string, any>>(relatorio: T | null, tokenPublico?: string): Record<string, any> | null {
  if (!relatorio) return null
  const { token_aprovacao_tripulante_1, token_aprovacao_tripulante_2, pdf_path, ...resto } = relatorio
  const resposta: Record<string, any> = { ...resto }
  const base = `/api/financeiro/relatorios-despesa-viagem/${encodeURIComponent(relatorio.id)}`
  const basePublica = tokenPublico === undefined ? null : `/api/public/relatorios-despesa-viagem/aprovacao/${encodeURIComponent(tokenPublico)}`
  const anexos = (valor: unknown, tipo: string) => listaAnexos(valor).map(({ id, relatorio_despesa_viagem_id, indice_despesa, nome_arquivo, tipo_arquivo, tamanho_arquivo, criado_em }) => ({
    id, relatorio_despesa_viagem_id, indice_despesa, nome_arquivo, tipo_arquivo, tamanho_arquivo, criado_em,
    url_arquivo: basePublica ? `${basePublica}/comprovantes/${encodeURIComponent(id)}` : `${base}/${tipo}/${encodeURIComponent(id)}/arquivo`,
  }))
  if ('pdf_url' in resposta || pdf_path) resposta.pdf_url = relatorio.pdf_url || pdf_path ? `${basePublica || base}/pdf` : null
  if ('anexos' in resposta) resposta.anexos = anexos(resposta.anexos, 'anexos')
  if (basePublica) {
    delete resposta.anexos_rejeicao
    delete resposta.historico_ajustes
  } else {
    if ('anexos_rejeicao' in resposta) resposta.anexos_rejeicao = anexos(resposta.anexos_rejeicao, 'anexos-rejeicao')
    if (Array.isArray(resposta.historico_ajustes)) {
      resposta.historico_ajustes = resposta.historico_ajustes.map(({ id, tripulante_pos, motivo, criado_em, anexos: arquivos }: Record<string, any>) => ({
        id, tripulante_pos, motivo, criado_em, anexos: anexos(arquivos, 'anexos-rejeicao'),
      }))
    }
  }
  return resposta
}
