type Campo = { nome: string; url: unknown; numero?: unknown; tipo?: unknown }
type Documento = { id: string; nome: string; url: string; numero: string | null; tipo: string | null; cotistaId: string | null; origemVinculo: 'rateio' | 'lancamento' }
const texto = (valor: unknown) => String(valor ?? '').trim()
function parse(anexosJson: unknown): Record<string, unknown>[] {
  try {
    const dados = JSON.parse(String(anexosJson || '[]'))
    return Array.isArray(dados) ? dados.filter(a => a && typeof a === 'object' && !Array.isArray(a)) : []
  } catch { return [] }
}
const urlDe = (a: Record<string, unknown>) => texto(a.url) || texto(a.arquivo_url)
const titular = (a: Record<string, unknown>) => texto(a.cotista_id ?? a.cotistaId) || null

/** Um anexo herdado do lançamento não é automaticamente de cada cotista do rateio.
 * O titular explícito do JSON prevalece inclusive sobre cópias em colunas legadas.
 */
export function documentosVinculadosCotista(
  row: Record<string, unknown>, campos: Campo[],
): Documento[] {
  const ehRateio = row.origem_rateio === 'rateio_despesas' || row.origem_rateio === 'rateio_hold'
  const participante = texto(row.participante_id)
  const locais = parse(row.anexos_json)
  const pai = parse(row.anexos_json_lancamento)
  const urlsLocais = new Set<string>()
  try {
    const urls = JSON.parse(String(row.urls_documentos_proprios || '[]'))
    if (Array.isArray(urls)) for (const url of urls) if (texto(url)) urlsLocais.add(texto(url))
  } catch { /* dados antigos: não inferir titular por fallback */ }
  const donosPorUrl = new Map<string, Set<string>>()
  for (const a of [...locais, ...pai]) {
    const url = urlDe(a), dono = titular(a)
    if (!url || !dono) continue
    const donos = donosPorUrl.get(url) ?? new Set<string>()
    donos.add(dono); donosPorUrl.set(url, donos)
  }
  const documentos = new Map<string, Documento>()
  const adicionar = (doc: Documento) => {
    if (!doc.url && !doc.numero) return
    const donos = donosPorUrl.get(doc.url)
    // IDs individuais de rateio_despesas são os mesmos cotista_aeronave.id
    // persistidos no JSON. No holding o ID pode ser do sócio, então preserve
    // o titular explícito sem tentar resolver aliases por nome.
    if (row.origem_rateio === 'rateio_despesas' && donos?.size && !donos.has(participante)) return
    if (row.origem_rateio === 'rateio_despesas' && doc.cotistaId && doc.cotistaId !== participante) return
    if (donos?.size === 1) doc.cotistaId = [...donos][0]
    if (donos && donos.size > 1 && !doc.cotistaId && donos.has(participante)) doc.cotistaId = participante
    const chave = doc.url || `${doc.tipo}:${doc.numero}`
    const anterior = documentos.get(chave)
    if (!anterior) { documentos.set(chave, doc); return }
    const principal = anterior.cotistaId || anterior.origemVinculo === 'rateio' ? anterior : doc
    const outro = principal === anterior ? doc : anterior
    documentos.set(chave, { ...principal, id: principal.id || outro.id, numero: principal.numero || outro.numero, tipo: principal.tipo || outro.tipo })
  }
  const doJson = (a: Record<string, unknown>, origemVinculo: Documento['origemVinculo']): Documento => ({
    id: texto(a.id), nome: texto(a.nome ?? a.filename ?? a.nome_arquivo ?? a.tipo) || 'Documento',
    url: urlDe(a), numero: texto(a.numero) || null, tipo: texto(a.tipo) || null,
    cotistaId: titular(a), origemVinculo,
  })
  for (const a of locais) adicionar(doJson(a, ehRateio ? 'rateio' : 'lancamento'))
  for (const a of pai) adicionar(doJson(a, 'lancamento'))
  for (const campo of campos) {
    const url = texto(campo.url)
    adicionar({ id: '', nome: campo.nome, url, numero: texto(campo.numero) || null, tipo: texto(campo.tipo) || null,
      cotistaId: null, origemVinculo: ehRateio && urlsLocais.has(url) ? 'rateio' : 'lancamento' })
  }
  return [...documentos.values()]
}
