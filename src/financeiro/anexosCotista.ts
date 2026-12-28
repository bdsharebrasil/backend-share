import { loadSchema, holdingMovementColumn } from './FinanceiroKernel'
import { usuarioPodeEditarLancamento, usuarioPodeEditarLancamentoPago } from './financeiroAuth'

type Row = Record<string, unknown>
type Table = 'lancamentos' | 'rateio_despesas' | 'rateio_hold' | 'movimentos_holding'
type Source = { table: Table; row: Row; columns: Set<string> }
type Change = { url: string; numero: string | null; excluir: boolean; novo_url?: string }
const legacy = [
  ['url_nf', 'numero_nf', 'Nota fiscal'],
  ['url_recibo', 'numero_recibo', 'Recibo'],
  ['url_boleto', 'numero_boleto', 'Boleto'],
  ['url_demonstrativo', 'numero_demonstrativo', 'Demonstrativo'],
  ['url_doc', 'numero_doc', 'Documento'],
  ['documento_url', 'documento_numero', 'Documento'],
] as const
const str = (value: unknown) => String(value ?? '').trim()
const urlOf = (a: Row) => str(a.url) || str(a.arquivo_url)
function jsonDocs(row: Row): Row[] {
  if (!str(row.anexos_json)) return []
  const parsed: unknown = JSON.parse(String(row.anexos_json))
  if (!Array.isArray(parsed) || parsed.some(a => !a || typeof a !== 'object' || Array.isArray(a))) throw new Error('anexos_json_invalido')
  return parsed as Row[]
}

export function listarAnexosEditaveis(sources: Source[]) {
  const docs = new Map<string, { url: string; nome: string; numero: string | null; compartilhado: boolean }>()
  const add = (url: string, nome: string, numero: unknown, compartilhado: boolean) => {
    if (!url) return
    const previous = docs.get(url)
    docs.set(url, {
      url, nome: previous?.nome || nome, numero: previous?.numero || str(numero) || null,
      compartilhado: Boolean(previous?.compartilhado || compartilhado),
    })
  }
  for (const { table, row } of sources) {
    const shared = table === 'lancamentos' || table === 'movimentos_holding'
    for (const a of jsonDocs(row)) add(urlOf(a), str(a.nome ?? a.filename ?? a.nome_arquivo ?? a.tipo) || 'Documento', a.numero, shared)
    for (const [url, number, name] of legacy) add(str(row[url]), name, row[number], shared)
  }
  return [...docs.values()].sort((a, b) => a.url.localeCompare(b.url))
}

/** Só altera referências documentais que correspondem à URL selecionada.
 * Comprovantes de baixa, pagamentos, valores e histórico ficam intocados.
 */
export function camposAnexosEditados(source: Source, changes: Change[]): Row {
  const { row, columns } = source
  const fields: Row = {}
  const byUrl = new Map(changes.map(a => [a.url, a]))
  const current = jsonDocs(row)
  if (columns.has('anexos_json') && current.some(a => byUrl.has(urlOf(a)))) {
    fields.anexos_json = JSON.stringify(current.flatMap(a => {
      const change = byUrl.get(urlOf(a))
      if (!change) return [a]
      if (change.excluir) return []
      const updated: Row = { ...a, numero: change.numero }
      if (change.novo_url) {
        updated.url = change.novo_url
        if ('arquivo_url' in a) updated.arquivo_url = change.novo_url
      }
      return [updated]
    }))
  }
  for (const [url, number] of legacy) {
    const change = byUrl.get(str(row[url]))
    if (!change) continue
    if (columns.has(url) && (change.excluir || change.novo_url)) fields[url] = change.excluir ? null : change.novo_url
    if (columns.has(number)) fields[number] = change.excluir ? null : change.numero
  }
  // Alguns registros antigos repetem o número em um campo genérico sem URL.
  // Só sincronize o alias se o número anterior for inequivocamente daquele arquivo.
  for (const [url, number] of [['url_doc', 'numero_doc'], ['documento_url', 'documento_numero']] as const) {
    if (!columns.has(number) || str(row[url]) || !str(row[number])) continue
    const candidates = new Set<string>()
    for (const a of current) if (str(a.numero) === str(row[number]) && urlOf(a)) candidates.add(urlOf(a))
    for (const [u, n] of legacy) if (str(row[n]) === str(row[number]) && str(row[u])) candidates.add(str(row[u]))
    if (candidates.size !== 1) continue
    const change = byUrl.get([...candidates][0])
    if (change) fields[number] = change.excluir ? null : change.numero
  }
  return fields
}

async function fontes(db: D1Database, id: string): Promise<Source[]> {
  const schema = await loadSchema(db)
  const read = async (table: Table, where: string, value: string) => {
    const columns = schema.get(table)
    if (!columns) return []
    const { results } = await db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY id`).bind(value).all<Row>()
    return (results ?? []).map(row => ({ table, row, columns }))
  }
  // Despesa legada agrupada (sem lançamento-pai): fontes são as linhas do grupo.
  if (id.startsWith('grupo-legado:') && schema.get('rateio_despesas')?.has('grupo_envio_legado')) {
    const grupo = id.slice('grupo-legado:'.length)
    const children = await read('rateio_despesas', `grupo_envio_legado = ? AND UPPER(COALESCE(status,'')) <> 'CANCELADO'`, grupo)
    if (children.length) {
      if (children.some(s => str(s.row.status).toUpperCase() === 'CANCELADO')) throw new Error('lancamento_nao_editavel')
      return children
    }
  }
  for (const [table, parent, column] of [
    ['rateio_despesas', 'lancamentos', 'lancamento_id'],
    ['rateio_hold', 'movimentos_holding', holdingMovementColumn(schema)],
  ] as const) {
    const selected = await read(table, 'id = ?', id)
    const parentId = str(selected[0]?.row[column]) || id
    const children = schema.get(table)?.has(column) ? await read(table, `${column} = ? AND UPPER(COALESCE(status,'')) <> 'CANCELADO'`, parentId) : []
    if (selected.length || children.length) {
      if (selected.some(s => str(s.row.status).toUpperCase() === 'CANCELADO')) throw new Error('lancamento_nao_editavel')
      return [...await read(parent, 'id = ?', parentId), ...(children.length ? children : selected)]
    }
  }
  for (const table of ['lancamentos', 'movimentos_holding'] as const) {
    const found = await read(table, 'id = ?', id)
    if (found.length) return found
  }
  return []
}

const paid = new Set(['PAGO', 'PAGA', 'PAGO_DIRETAMENTE', 'RECEBIDO', 'RECEBIDA', 'REEMBOLSADO', 'LIQUIDADO', 'CONFIRMADO'])
const open = new Set(['EM_ABERTO', 'EM_ATRASO', 'ABERTO', 'EM ABERTO'])
type Contexto = { error: string; status: 403 | 404 | 409 } | { sources: Source[]; anexos: ReturnType<typeof listarAnexosEditaveis>; versao: string }
export async function contextoAnexosCotista(db: D1Database, id: string, userId: string): Promise<Contexto> {
  if (!userId || !await usuarioPodeEditarLancamento(db, userId)) return { error: 'edicao_lancamento_nao_permitida', status: 403 as const }
  const sources = await fontes(db, id)
  if (!sources.length) return { error: 'lancamento_nao_encontrado', status: 404 as const }
  if (sources.some(s => !open.has(str(s.row.status).toUpperCase()) && !paid.has(str(s.row.status).toUpperCase()))) return { error: 'lancamento_nao_editavel', status: 409 as const }
  if (sources.some(s => paid.has(str(s.row.status).toUpperCase()) || Number(s.row.valor_pago_real_centavos || 0) > 0)
    && !await usuarioPodeEditarLancamentoPago(db, userId)) return { error: 'lancamento_baixado_edicao_restrita_gestor', status: 403 as const }
  const anexos = listarAnexosEditaveis(sources)
  return { sources, anexos, versao: JSON.stringify(anexos) }
}

export async function salvarAnexosCotista(db: D1Database, sources: Source[], anexos: ReturnType<typeof listarAnexosEditaveis>, body: Row) {
  if (!Array.isArray(body.alteracoes) || !Array.isArray(body.novos)) throw new Error('alteracoes_anexos_invalidas')
  const validUrl = (v: string) => /^(https?:\/\/|\/api\/)/i.test(v) && v.length <= 4096
  const changes: Change[] = body.alteracoes.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('alteracao_anexo_invalida')
    const a = raw as Row
    const url = str(a.url)
    const novo_url = str(a.novo_url)
    if (!anexos.some(doc => doc.url === url) || (novo_url && !validUrl(novo_url))) throw new Error('anexo_nao_encontrado_ou_invalido')
    if (novo_url && anexos.some(doc => doc.url === novo_url && doc.url !== url)) throw new Error('arquivo_ja_vinculado')
    if (a.numero != null && typeof a.numero !== 'string') throw new Error('numero_documento_invalido')
    return { url, numero: str(a.numero) || null, excluir: a.excluir === true, ...(novo_url ? { novo_url } : {}) }
  })
  if (new Set(changes.map(a => a.url)).size !== changes.length) throw new Error('alteracao_anexo_duplicada')
  const novos = body.novos.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('anexo_invalido')
    const a = raw as Row
    const url = str(a.url), nome = str(a.nome)
    if (!validUrl(url) || !nome) throw new Error('nome_e_url_obrigatorios')
    return { id: crypto.randomUUID(), url, nome, tipo: str(a.tipo) || 'documento', numero: str(a.numero) || null }
  })
  const target = sources.find(s => s.columns.has('anexos_json'))
  if (novos.length && !target) throw new Error('anexos_schema_indisponivel')
  const statements: D1PreparedStatement[] = []
  for (const source of sources) {
    const fields = camposAnexosEditados(source, changes)
    if (source === target && novos.length) {
      const existing = jsonDocs({ anexos_json: fields.anexos_json ?? source.row.anexos_json })
      const known = new Set(existing.map(urlOf))
      fields.anexos_json = JSON.stringify([...existing, ...novos.filter(a => !known.has(a.url))])
    }
    const entries = Object.entries(fields)
    if (entries.length) statements.push(db.prepare(`UPDATE ${source.table} SET ${entries.map(([k]) => k + ' = ?').join(', ')}${source.columns.has('atualizado_em') ? ', atualizado_em = CURRENT_TIMESTAMP' : ''} WHERE id = ?`).bind(...entries.map(([,v]) => v), source.row.id))
  }
  if (statements.length) await db.batch(statements)
}
