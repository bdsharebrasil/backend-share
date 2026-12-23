const camposIcao = [
  'icao_hex', 'designador_icao', 'esteira_turbulencia', 'equipamentos_icao', 'vigilancia_icao', 'pbn_icao', 'operador',
  'cor_marcas', 'radio_emergencia_icao', 'equipamento_sobrevivencia_icao', 'coletes_salva_vidas_icao', 'botes_icao',
] as const

export class CadastroAeronaveInvalido extends Error {
  constructor(readonly campo: string) {
    super(campo)
  }
}

function texto(valor: unknown, campo: string, limite: number): string | null {
  if (valor == null || valor === '') return null
  if (typeof valor !== 'string' || valor.trim().length > limite) throw new CadastroAeronaveInvalido(campo)
  return valor.trim() || null
}

function inteiro(valor: unknown, campo: string, limite = 100000): number | null {
  if (valor == null || (typeof valor === 'string' && !valor.trim())) return null
  if (typeof valor !== 'number' && typeof valor !== 'string') throw new CadastroAeronaveInvalido(campo)
  const numero = Number(valor)
  if (!Number.isInteger(numero) || numero < 0 || numero > limite) throw new CadastroAeronaveInvalido(campo)
  return numero
}

export function dadosIcaoAeronave(body: Record<string, unknown>): Record<string, string | number | null> {
  const dados: Record<string, string | number | null> = {}
  for (const campo of camposIcao) {
    if (!Object.prototype.hasOwnProperty.call(body, campo)) continue
    const valor = texto(body[campo], campo, 120)?.toUpperCase() ?? null
    if (valor && campo === 'icao_hex' && !/^[0-9A-F]{6}$/.test(valor)) throw new CadastroAeronaveInvalido(campo)
    if (valor && campo === 'designador_icao' && !/^[A-Z0-9]{2,4}$/.test(valor)) throw new CadastroAeronaveInvalido(campo)
    if (valor && campo === 'esteira_turbulencia' && !/^[LMHJ]$/.test(valor)) throw new CadastroAeronaveInvalido(campo)
    dados[campo] = valor
  }
  if (body.autonomia_padrao_minutos !== undefined) {
    dados.autonomia_padrao_minutos = inteiro(body.autonomia_padrao_minutos, 'autonomia_padrao_minutos', 5999)
  }
  return dados
}

const mapaPerformance = {
  categoria: 'performance_categoria',
  modelo: 'performance_modelo',
  teto_servico_ft: 'performance_teto_servico_ft',
  nivel_cruzeiro_min_ft: 'performance_nivel_cruzeiro_min_ft',
  nivel_cruzeiro_max_ft: 'performance_nivel_cruzeiro_max_ft',
  aprovado_rvsm: 'aprovado_rvsm',
  velocidade_cruzeiro_kt: 'performance_velocidade_cruzeiro_kt',
  taxa_subida_fpm: 'performance_taxa_subida_fpm',
  taxa_descida_fpm: 'performance_taxa_descida_fpm',
} as const

type DadosPerformance = Record<string, string | number | null>

export function dadosPerformanceAeronave(body: Record<string, unknown>): DadosPerformance {
  const dados: DadosPerformance = {}
  for (const [chave, campo] of Object.entries(mapaPerformance)) {
    const valor = body[campo] !== undefined ? body[campo] : body[chave === 'modelo' ? 'performance_modelo' : chave]
    if (valor === undefined) continue
    if (chave === 'aprovado_rvsm') dados[chave] = [true, 1, '1', 'true'].includes(valor as string | number | boolean) ? 1 : 0
    else if (chave === 'categoria' || chave === 'modelo') dados[chave] = texto(valor, campo, 120) ?? ''
    else {
      const numero = inteiro(valor, campo)
      dados[chave] = chave.endsWith('_ft') ? numero ?? 0 : numero
    }
  }
  return dados
}

export function validarFaixaCruzeiro(dados: DadosPerformance) {
  const minimo = Number(dados.nivel_cruzeiro_min_ft ?? 0)
  const maximo = Number(dados.nivel_cruzeiro_max_ft ?? 0)
  const teto = Number(dados.teto_servico_ft ?? 0)
  if ((maximo && minimo > maximo) || (teto && Math.max(minimo, maximo) > teto)) {
    throw new CadastroAeronaveInvalido('performance_nivel_cruzeiro_max_ft')
  }
}

export function inserirPerformanceAeronave(db: D1Database, id: string, modelo: string, dados: DadosPerformance) {
  const agora = new Date().toISOString()
  const registro = {
    id, categoria: '', modelo, teto_servico_ft: 0, nivel_cruzeiro_min_ft: 0, nivel_cruzeiro_max_ft: 0,
    aprovado_rvsm: 0, velocidade_cruzeiro_kt: null, taxa_subida_fpm: null, taxa_descida_fpm: null,
    ...dados, criado_em: agora, atualizado_em: agora,
  }
  const colunas = Object.keys(registro)
  return db.prepare(`INSERT INTO performance_aeronave (${colunas.join(',')}) VALUES (${colunas.map(() => '?').join(',')})`).bind(...Object.values(registro))
}

export function camposDaPerformance(dados: DadosPerformance): DadosPerformance {
  return Object.fromEntries(Object.keys(mapaPerformance).filter(campo => dados[campo] !== undefined).map(campo => [campo, dados[campo]]))
}

type Vencimento = { id: string; categoria: string; descricao: string; data_vencimento: string; observacoes: string | null }

export function vencimentosDaAeronave(valor: unknown): Vencimento[] | undefined {
  if (valor === undefined) return undefined
  const campo = 'vencimentos'
  if (!Array.isArray(valor) || valor.length > 50) throw new CadastroAeronaveInvalido(campo)
  const ids = new Set<string>()
  return valor.map(item => {
    if (!item || typeof item !== 'object') throw new CadastroAeronaveInvalido(campo)
    const id = texto(item.id, campo, 36)
    const categoria = texto(item.categoria, campo, 20)
    const descricao = texto(item.descricao, campo, 120)
    const data = texto(item.data_vencimento, campo, 10)
    const d = new Date(`${data}T12:00:00Z`)
    if (!id || !/^[0-9a-f-]{36}$/i.test(id) || ids.has(id) || !categoria || !['PAINEL', 'JEPPESEN', 'GARMIN', 'OUTRO'].includes(categoria)
      || !descricao || !data || !/^\d{4}-\d{2}-\d{2}$/.test(data) || !Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== data) {
      throw new CadastroAeronaveInvalido(campo)
    }
    ids.add(id)
    return { id, categoria, descricao, data_vencimento: data, observacoes: texto(item.observacoes, campo, 500) }
  })
}

export function prepararVencimentos(db: D1Database, aeronaveId: string, vencimentos: Vencimento[]) {
  return [
    db.prepare('DELETE FROM aeronave_vencimentos WHERE aeronave_id = ?').bind(aeronaveId),
    db.prepare(`INSERT INTO aeronave_vencimentos (aeronave_id, id, categoria, descricao, data_vencimento, observacoes)
      SELECT ?1, value->>'id', value->>'categoria', value->>'descricao', value->>'data_vencimento', value->>'observacoes'
      FROM json_each(?2)`).bind(aeronaveId, JSON.stringify(vencimentos)),
  ]
}

const snapshotVencimentos = `SELECT json_group_array(json_object(
  'id', id, 'categoria', categoria, 'descricao', descricao, 'data_vencimento', data_vencimento, 'observacoes', observacoes
)) AS revisao FROM (SELECT * FROM aeronave_vencimentos WHERE aeronave_id = ?1 ORDER BY data_vencimento, descricao, id)`

export function consultarVencimentos(db: D1Database, id: string) {
  return db.prepare(snapshotVencimentos).bind(id).first<{ revisao: string }>()
}

export function conferirVencimentos(db: D1Database, id: string, revisao: unknown) {
  if (typeof revisao !== 'string') throw new CadastroAeronaveInvalido('vencimentos_revisao')
  // A divergência viola a chave obrigatória e desfaz o lote inteiro.
  return db.prepare(`INSERT INTO aeronave_vencimentos (aeronave_id, id, categoria, descricao, data_vencimento)
    SELECT ?1, NULL, 'OUTRO', 'Revisão', '2000-01-01' WHERE (${snapshotVencimentos}) <> ?2`).bind(id, revisao)
}
