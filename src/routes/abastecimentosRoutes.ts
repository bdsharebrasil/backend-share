import { Context, Hono } from 'hono'
import { extractSupabaseUserId, requireShareInternal } from '../lib/auth'
import { validateWorkerSchema } from '../lib/schema'
import { getShareBrasilObject, salvarArquivoShareBrasil, shareBrasilBucket, shareBrasilFileName } from '../lib/storage'
import { encontrarAbastecimentoDuplicado } from '../abastecimentos/duplicidade'

type Bindings = {
  SHARE_DB: D1Database
  INTERNAL_TOKEN?: string
  CACHE_KV?: KVNamespace
  RATE_LIMITER?: DurableObjectNamespace
  FILES: R2Bucket
  SHARE_FILES?: R2Bucket
}
type Variables = Record<string, never>
type AppContext = Context<{ Bindings: Bindings; Variables: Variables }>

export const abastecimentosRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

async function garantirTabelaAbastecimentos(c: AppContext) {
  await validateWorkerSchema(c, [{ table: 'abastecimentos', columns: ['id', 'cliente_id', 'socio_id', 'aeronave_id', 'data', 'tipo_combustivel', 'trecho', 'local', 'numero_comanda', 'numero_nf', 'litros', 'valor_unitario', 'valor_total', 'desconto', 'fornecedor_id', 'status', 'observacao', 'criado_por', 'lancamento_diario_id', 'voo_emprestado', 'numero_voo', 'prazo_envio_cliente', 'rateio_entre_cotistas', 'atualizado_em'] }])
}

async function garantirTabelaFornecedoresCombustivel(c: AppContext) {
  await validateWorkerSchema(c, [{ table: 'fornecedores_combustivel', columns: ['id', 'nome_fornecedor', 'codigo_icao', 'preco_jet', 'preco_avgas'] }])
}

async function garantirTabelaRateioAnexos(c: AppContext) {
  await validateWorkerSchema(c, [{ table: 'abastecimento_rateio_anexos', columns: ['id', 'abastecimento_id', 'cotista_tipo', 'cotista_id', 'numero_comanda', 'numero_nf', 'comanda_url', 'nota_url', 'boleto_url'] }])
}

const normalizarCotistaRateio = (item: Record<string, any>) => {
  const cotistaId = texto(item?.cotista_id)
  if (!cotistaId) return null
  const tipoBruto = String(item?.cotista_tipo || '').trim().toLowerCase()
  const cotistaTipo = tipoBruto === 'socio' || tipoBruto === 'sócio' || tipoBruto === 'socios' ? 'socio' : tipoBruto === 'cliente' || tipoBruto === 'clientes' ? 'cliente' : null
  if (!cotistaTipo) return null
  return { cotista_id: cotistaId, cotista_tipo: cotistaTipo, numero_comanda: texto(item?.numero_comanda), numero_nf: texto(item?.numero_nf) }
}

async function normalizarLocalAbastecimento(db: D1Database, valor: unknown): Promise<string | null> {
  const local = String(valor ?? '').trim()
  if (!local) return null
  const aerodromo = await db.prepare('SELECT designativo_icao FROM aerodromo WHERE id = ?1 OR upper(trim(designativo_icao)) = upper(trim(?1)) LIMIT 1').bind(local).first<{ designativo_icao: string }>()
  return aerodromo?.designativo_icao?.trim().toUpperCase() || null
}

const texto = (value: unknown) => String(value ?? '').trim() || null
const numero = (value: unknown) => { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : 0 }
const booleano = (value: unknown) => value === true || value === 1 || ['1', 'true', 'sim', 'yes'].includes(String(value ?? '').toLowerCase())
const normalizarTermoBusca = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const normalizarBuscaSql = (expression: string) => {
  const substitutions = [
    ['á', 'a'], ['à', 'a'], ['â', 'a'], ['ã', 'a'], ['ä', 'a'],
    ['é', 'e'], ['è', 'e'], ['ê', 'e'], ['ë', 'e'],
    ['í', 'i'], ['ì', 'i'], ['î', 'i'], ['ï', 'i'],
    ['ó', 'o'], ['ò', 'o'], ['ô', 'o'], ['õ', 'o'], ['ö', 'o'],
    ['ú', 'u'], ['ù', 'u'], ['û', 'u'], ['ü', 'u'],
    ['ç', 'c'], ['ñ', 'n'], ['ý', 'y'], ['ÿ', 'y'],
    ['Á', 'a'], ['À', 'a'], ['Â', 'a'], ['Ã', 'a'], ['Ä', 'a'],
    ['É', 'e'], ['È', 'e'], ['Ê', 'e'], ['Ë', 'e'],
    ['Í', 'i'], ['Ì', 'i'], ['Î', 'i'], ['Ï', 'i'],
    ['Ó', 'o'], ['Ò', 'o'], ['Ô', 'o'], ['Õ', 'o'], ['Ö', 'o'],
    ['Ú', 'u'], ['Ù', 'u'], ['Û', 'u'], ['Ü', 'u'],
    ['Ç', 'c'], ['Ñ', 'n'], ['Ý', 'y'],
  ] as const
  return substitutions.reduce(
    (sql, [accent, letter]) => `replace(${sql}, '${accent}', '${letter}')`,
    `lower(${expression})`
  )
}

async function validarAcesso(c: AppContext) {
  return requireShareInternal(c)
}

abastecimentosRoutes.get('/api/interno/abastecimentos/opcoes', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  await garantirTabelaFornecedoresCombustivel(c)
  const db = c.env.SHARE_DB
  const aeronaveId = texto(c.req.query('aeronave_id'))
  const [clientes, socios, aeronaves, fornecedores, aerodromos, diarios, trechosDiario] = await Promise.all([
    db.prepare('SELECT id, razao_social AS nome, codigo_cliente FROM cliente ORDER BY razao_social').all(),
    db.prepare('SELECT id, nome FROM hold_socios ORDER BY nome').all(),
    db.prepare('SELECT id, matricula_registro, fabricante, modelo, status FROM aeronave ORDER BY matricula_registro').all(),
    db.prepare('SELECT id, nome_fornecedor, codigo_icao, nome_cidade, pessoa_contato, telefone, preco_avgas, preco_jet FROM fornecedores_combustivel ORDER BY nome_fornecedor').all(),
    db.prepare('SELECT id, nome, designativo_icao FROM aerodromo ORDER BY designativo_icao').all(),
    db.prepare('SELECT id, aeronave_id, ano, mes, fechado, celula_atual_ttotal, celula_prox_revisao_ttotal FROM diario_mes WHERE (?1 IS NULL OR aeronave_id = ?1) ORDER BY ano DESC, mes DESC').bind(aeronaveId).all(),
    aeronaveId
      ? db.prepare(`SELECT l.id, l.aeronave_id, l.data_registro, l.numero_voo, l.trecho, l.aerodromo_partida, l.aerodromo_chegada,
          l.cliente_id, l.socio_id, l.holding_id, l.voo_emprestado, l.cliente_tomador_emprestimo_id, l.socio_tomador_emprestimo_id,
          c.razao_social AS cliente_nome, s.nome AS socio_nome, h.nome AS holding_nome,
          ct.razao_social AS cliente_tomador_nome, st.nome AS socio_tomador_nome
        FROM lancamentos_diario_bordo l
        LEFT JOIN cliente c ON c.id = l.cliente_id
        LEFT JOIN hold_socios s ON s.id = l.socio_id
        LEFT JOIN holdings h ON h.id = l.holding_id
        LEFT JOIN cliente ct ON ct.id = l.cliente_tomador_emprestimo_id
        LEFT JOIN hold_socios st ON st.id = l.socio_tomador_emprestimo_id
        WHERE l.aeronave_id = ?1
        ORDER BY date(l.data_registro) DESC, l.id DESC`).bind(aeronaveId).all()
      : Promise.resolve({ results: [] }),
  ])
  const ultimoTrecho = aeronaveId
    ? await db.prepare(`SELECT l.id, l.aeronave_id, l.data_registro, l.aerodromo_partida, l.aerodromo_chegada,
        l.cliente_id, l.socio_id, c.razao_social AS cliente_nome, s.nome AS socio_nome
      FROM lancamentos_diario_bordo l
      LEFT JOIN cliente c ON c.id = l.cliente_id
      LEFT JOIN hold_socios s ON s.id = l.socio_id
      WHERE l.aeronave_id = ?1
      ORDER BY date(l.data_registro) DESC, l.id DESC
      LIMIT 1`).bind(aeronaveId).first()
    : null
  return c.json({ clientes: clientes.results, socios: socios.results, aeronaves: aeronaves.results, fornecedores: fornecedores.results, aerodromos: aerodromos.results, diarios: diarios.results, trechos_diario: trechosDiario.results, ultimo_trecho: ultimoTrecho })
})

abastecimentosRoutes.get('/api/interno/abastecimentos', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  const db = c.env.SHARE_DB
  const inicio = texto(c.req.query('inicio'))
  const fim = texto(c.req.query('fim'))
  const aeronaveId = texto(c.req.query('aeronave_id'))
  const fornecedorId = texto(c.req.query('fornecedor_id'))
  const status = texto(c.req.query('status'))
  const busca = texto(c.req.query('busca'))
  const termosBusca = busca?.split(/\s+/).map(normalizarTermoBusca).filter(Boolean) ?? []
  const conditions = ['1 = 1']
  const binds: unknown[] = []
  const add = (condition: string, value: unknown) => { conditions.push(condition); binds.push(value) }
  if (inicio) add('date(a.data) >= date(?)', inicio)
  if (fim) add('date(a.data) <= date(?)', fim)
  if (aeronaveId) add('a.aeronave_id = ?', aeronaveId)
  if (fornecedorId) add('a.fornecedor_id = ?', fornecedorId)
  if (status) add('lower(a.status) = lower(?)', status)
  const camposBusca = [
    "COALESCE(a.id, '')", "COALESCE(a.data, '')", "COALESCE(a.tipo_combustivel, '')",
    "COALESCE(a.trecho, '')", "COALESCE(a.local, '')",
    "('comanda ' || COALESCE(a.numero_comanda, ''))",
    "('nota fiscal ' || COALESCE(a.numero_nf, ''))",
    "('nf ' || COALESCE(a.numero_nf, ''))",
    "('voo ' || COALESCE(a.numero_voo, ''))",
    "('matricula ' || COALESCE(ar.matricula_registro, ''))",
    "COALESCE(CAST(a.litros AS TEXT), '')",
    "COALESCE(CAST(a.valor_unitario AS TEXT), '')",
    "COALESCE(CAST(a.valor_total AS TEXT), '')",
    "COALESCE(CAST(a.desconto AS TEXT), '')",
    "COALESCE(a.status, '')", "COALESCE(a.observacao, '')",
    "COALESCE(a.prazo_envio_cliente, '')", "COALESCE(a.lancamento_diario_id, '')",
    "COALESCE(a.cliente_id, '')", "COALESCE(a.socio_id, '')",
    "COALESCE(a.aeronave_id, '')", "COALESCE(a.fornecedor_id, '')",
    "COALESCE(ar.fabricante, '')", "COALESCE(ar.modelo, '')",
    "COALESCE(f.nome_fornecedor, '')", "COALESCE(f.nome_cidade, '')",
    "COALESCE(f.codigo_icao, '')", "COALESCE(cl.razao_social, '')",
    "COALESCE(cl.codigo_cliente, '')", "COALESCE(hs.nome, '')",
    "COALESCE((SELECT COALESCE(ad.nome, '') || ' ' || COALESCE(ad.designativo_icao, '') FROM aerodromo ad WHERE ad.id = a.local OR upper(trim(ad.designativo_icao)) = upper(trim(a.local)) LIMIT 1), '')",
  ]
  const buscaSql = normalizarBuscaSql(camposBusca.join(" || ' ' || "))
  for (const termo of termosBusca) {
    conditions.push(`${buscaSql} LIKE ?`)
    binds.push(`%${termo}%`)
  }
  const query = `SELECT a.*, ar.matricula_registro, ar.fabricante, ar.modelo,
      f.nome_fornecedor AS fornecedor_nome, f.nome_fornecedor AS fornecedor_apelido,
      cl.razao_social AS cliente_nome, hs.nome AS socio_nome,
      CASE WHEN EXISTS (
        SELECT 1 FROM envio_despesas_origem eo
        JOIN envio_despesas e ON e.id = eo.envio_id
        WHERE eo.origem_tipo = 'ABASTECIMENTO' AND eo.origem_id = a.id
          AND UPPER(COALESCE(e.status, '')) = 'CONVERTIDO'
          AND (e.lancamento_id IS NOT NULL OR e.movimentacao_id IS NOT NULL)
          AND (
            EXISTS (SELECT 1 FROM rateio_despesas rd
              WHERE rd.lancamento_id = COALESCE(e.lancamento_id, e.id)
                AND UPPER(COALESCE(rd.status, '')) <> 'CANCELADO')
            OR EXISTS (SELECT 1 FROM rateio_hold rh
              WHERE (rh.movimento_id = COALESCE(e.movimentos_holding_id, e.movimentacao_id, e.id) OR rh.origem_id = e.id)
                AND UPPER(COALESCE(rh.status, '')) <> 'CANCELADO')
          )
      ) THEN 1 ELSE 0 END AS pagamento_rateado,
      COALESCE((SELECT ad.nome FROM aerodromo ad WHERE ad.id = a.local OR upper(trim(ad.designativo_icao)) = upper(trim(a.local)) LIMIT 1), a.local) AS aerodromo_nome,
      COALESCE((SELECT ad.designativo_icao FROM aerodromo ad WHERE ad.id = a.local OR upper(trim(ad.designativo_icao)) = upper(trim(a.local)) LIMIT 1), a.local) AS aerodromo_icao
    FROM abastecimentos a
    LEFT JOIN aeronave ar ON ar.id = a.aeronave_id
    LEFT JOIN fornecedores_combustivel f ON f.id = a.fornecedor_id
    LEFT JOIN cliente cl ON cl.id = a.cliente_id
    LEFT JOIN hold_socios hs ON hs.id = a.socio_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY date(a.data) DESC, a.id DESC`
  const result = await db.prepare(query).bind(...binds).all()
  const idsAbastecimentos = (result.results || []).map((row: any) => row.id).filter(Boolean)
  const rateioPorAbastecimento = new Map<string, any[]>()
  if (idsAbastecimentos.length && idsAbastecimentos.length <= 500) {
    try {
      await garantirTabelaRateioAnexos(c)
      const placeholders = idsAbastecimentos.map(() => '?').join(', ')
      const anexosRateio = await db.prepare(`SELECT id, abastecimento_id, cotista_tipo, cotista_id, numero_comanda, numero_nf, comanda_url, nota_url, boleto_url FROM abastecimento_rateio_anexos WHERE abastecimento_id IN (${placeholders}) ORDER BY criado_em ASC, id ASC`).bind(...idsAbastecimentos).all()
      for (const anexo of (anexosRateio.results || []) as any[]) {
        const lista = rateioPorAbastecimento.get(anexo.abastecimento_id) || []
        lista.push(anexo)
        rateioPorAbastecimento.set(anexo.abastecimento_id, lista)
      }
    } catch {
      // Tabela de rateio ainda não migrada: listagem segue sem anexos_rateio (compatibilidade).
    }
  }
  const abastecimentos = (result.results || []).map((row: any) => ({ ...row, anexos_rateio: rateioPorAbastecimento.get(row.id) || [] }))
  const duplicacoes = await db.prepare(`
    WITH grupos AS (
      SELECT substr(a.data, 1, 7) AS mes, a.cliente_id, a.socio_id,
        COALESCE(NULLIF(TRIM(a.numero_nf), ''), '') AS numero_nf,
        COALESCE(NULLIF(TRIM(a.numero_comanda), ''), '') AS numero_comanda,
        a.litros, a.valor_total, COUNT(*) AS quantidade
      FROM abastecimentos a
      GROUP BY mes, a.cliente_id, a.socio_id, numero_nf, numero_comanda, a.litros, a.valor_total
      HAVING COUNT(*) > 1
    )
    SELECT mes, SUM(quantidade) AS registros_duplicados,
      SUM(quantidade - 1) AS excedentes_duplicados, COUNT(*) AS grupos_duplicados
    FROM grupos GROUP BY mes ORDER BY mes DESC
  `).all()
  return c.json({ abastecimentos, resumo_mensal: duplicacoes.results || [] })
})

abastecimentosRoutes.post('/api/interno/abastecimentos', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, any>
  const db = c.env.SHARE_DB
  const local = await normalizarLocalAbastecimento(db, body.local)
  const litros = numero(body.litros)
  const valorUnitario = numero(body.valor_unitario)
  if (!body.aeronave_id || !body.data || !local || litros <= 0 || valorUnitario < 0) return c.json({ error: 'abastecimento_incompleto' }, 400)
  const id = crypto.randomUUID()
  const desconto = numero(body.desconto)
  const valorTotal = Math.max(0, numero(body.valor_total) || litros * valorUnitario - desconto)
  const duplicata = await encontrarAbastecimentoDuplicado(db, { cliente_id: body.cliente_id, socio_id: body.socio_id, data: body.data, numero_nf: body.numero_nf, numero_comanda: body.numero_comanda, litros, valor_total: valorTotal })
  if (duplicata) return c.json({ error: 'abastecimento_duplicado', code: 'abastecimento_duplicado', duplicata_id: duplicata.id }, 409)
  try {
    await db.prepare(`INSERT INTO abastecimentos (id, cliente_id, socio_id, aeronave_id, data, tipo_combustivel, trecho, local, numero_comanda, numero_nf, litros, valor_unitario, valor_total, desconto, fornecedor_id, status, observacao, criado_por, lancamento_diario_id, voo_emprestado, numero_voo, prazo_envio_cliente, rateio_entre_cotistas) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, texto(body.cliente_id), texto(body.socio_id), body.aeronave_id, body.data, texto(body.tipo_combustivel), texto(body.trecho), local, texto(body.numero_comanda), texto(body.numero_nf), litros, valorUnitario, valorTotal, desconto, texto(body.fornecedor_id), texto(body.status) || 'pendente', texto(body.observacao), extractSupabaseUserId(c), texto(body.lancamento_diario_id), booleano(body.voo_emprestado) ? 1 : 0, texto(body.numero_voo), texto(body.prazo_envio_cliente), booleano(body.rateio_entre_cotistas) ? 1 : 0).run()
  } catch (error) {
    if (String((error as Error)?.message || '').includes('ABASTECIMENTO_DUPLICADO')) {
      const atual = await encontrarAbastecimentoDuplicado(db, { cliente_id: body.cliente_id, socio_id: body.socio_id, data: body.data, numero_nf: body.numero_nf, numero_comanda: body.numero_comanda, litros, valor_total: valorTotal })
      return c.json({ error: 'abastecimento_duplicado', code: 'abastecimento_duplicado', duplicata_id: atual?.id || null }, 409)
    }
    throw error
  }
  return c.json({ id, success: true }, 201)
})

const camposAbastecimento = ['cliente_id', 'socio_id', 'aeronave_id', 'data', 'tipo_combustivel', 'trecho', 'local', 'numero_comanda', 'numero_nf', 'litros', 'valor_unitario', 'valor_total', 'desconto', 'fornecedor_id', 'status', 'observacao', 'lancamento_diario_id', 'voo_emprestado', 'numero_voo', 'prazo_envio_cliente', 'rateio_entre_cotistas'] as const

abastecimentosRoutes.patch('/api/interno/abastecimentos/:id', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  const id = c.req.param('id')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, any>
  const updates: Array<[string, unknown]> = []
  for (const campo of camposAbastecimento) if (body[campo] !== undefined) updates.push([campo, campo === 'local' ? await normalizarLocalAbastecimento(c.env.SHARE_DB, body[campo]) : campo === 'voo_emprestado' || campo === 'rateio_entre_cotistas' ? (booleano(body[campo]) ? 1 : 0) : campo === 'litros' || campo === 'valor_unitario' || campo === 'valor_total' || campo === 'desconto' ? numero(body[campo]) : body[campo]])
  if (!updates.length) return c.json({ error: 'nenhum_campo_informado' }, 400)
  const result = await c.env.SHARE_DB.prepare(`UPDATE abastecimentos SET ${updates.map(([campo]) => `${campo} = ?`).join(', ')}, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?`).bind(...updates.map(([, valor]) => valor), id).run()
  if (!result.meta.changes) return c.json({ error: 'abastecimento_nao_encontrado' }, 404)
  return c.json({ id, success: true })
})

abastecimentosRoutes.delete('/api/interno/abastecimentos/:id', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  const id = c.req.param('id')
  const result = await c.env.SHARE_DB.prepare('DELETE FROM abastecimentos WHERE id = ?').bind(id).run()
  if (!result.meta.changes) return c.json({ error: 'abastecimento_nao_encontrado' }, 404)
  return c.json({ success: true })
})

abastecimentosRoutes.post('/api/interno/abastecimentos/fornecedores', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaFornecedoresCombustivel(c)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, any>
  if (!texto(body.nome_fornecedor)) return c.json({ error: 'fornecedor_nome_obrigatorio' }, 400)
  const id = crypto.randomUUID()
  await c.env.SHARE_DB.prepare('INSERT INTO fornecedores_combustivel (id, nome_cidade, codigo_icao, nome_fornecedor, pessoa_contato, telefone, preco_avgas, preco_jet) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, texto(body.nome_cidade), texto(body.codigo_icao)?.toUpperCase(), texto(body.nome_fornecedor), texto(body.pessoa_contato), texto(body.telefone), body.preco_avgas == null ? null : numero(body.preco_avgas), body.preco_jet == null ? null : numero(body.preco_jet)).run()
  return c.json({ id, success: true }, 201)
})

abastecimentosRoutes.patch('/api/interno/abastecimentos/fornecedores/:id', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaFornecedoresCombustivel(c)
  const body = (await c.req.json().catch(() => ({}))) as Record<string, any>
  const fields = ['nome_cidade', 'codigo_icao', 'nome_fornecedor', 'pessoa_contato', 'telefone', 'preco_avgas', 'preco_jet'] as const
  const updates = fields.filter((field) => body[field] !== undefined).map((field) => `${field} = ?`)
  const values = fields.filter((field) => body[field] !== undefined).map((field) => field.startsWith('preco_') ? (body[field] == null ? null : numero(body[field])) : field === 'codigo_icao' ? texto(body[field])?.toUpperCase() : texto(body[field]))
  if (!updates.length) return c.json({ error: 'nenhum_campo_informado' }, 400)
  const result = await c.env.SHARE_DB.prepare(`UPDATE fornecedores_combustivel SET ${updates.join(', ')} WHERE id = ?`).bind(...values, c.req.param('id')).run()
  if (!result.meta.changes) return c.json({ error: 'fornecedor_nao_encontrado' }, 404)
  return c.json({ id: c.req.param('id'), success: true })
})

abastecimentosRoutes.delete('/api/interno/abastecimentos/fornecedores/:id', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaFornecedoresCombustivel(c)
  const result = await c.env.SHARE_DB.prepare('DELETE FROM fornecedores_combustivel WHERE id = ?').bind(c.req.param('id')).run()
  if (!result.meta.changes) return c.json({ error: 'fornecedor_nao_encontrado' }, 404)
  return c.json({ success: true })
})

const tiposArquivo = { comanda: 'comanda_url', nota: 'nota_url', boleto: 'boleto_url', comprovante: 'comprovante_url' } as const

abastecimentosRoutes.post('/api/interno/abastecimentos/:id/arquivo', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  const id = c.req.param('id')
  const form = await c.req.parseBody()
  const tipo = String(form.tipo || '') as keyof typeof tiposArquivo
  const arquivo = form.arquivo instanceof File ? form.arquivo : null
  if (!tiposArquivo[tipo] || !arquivo || arquivo.size <= 0) return c.json({ error: 'arquivo_invalido' }, 400)
  const existente = await c.env.SHARE_DB.prepare('SELECT id FROM abastecimentos WHERE id = ?').bind(id).first()
  if (!existente) return c.json({ error: 'abastecimento_nao_encontrado' }, 404)
  const caminho = await salvarArquivoShareBrasil(c, extractSupabaseUserId(c) || 'abastecimento', arquivo, `abastecimentos/${id}`)
  await c.env.SHARE_DB.prepare(`UPDATE abastecimentos SET ${tiposArquivo[tipo]} = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?`).bind(caminho, id).run()
  return c.json({ success: true, caminho_arquivo: caminho })
})

abastecimentosRoutes.get('/api/interno/abastecimentos/:id/arquivo/:tipo', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  const tipo = c.req.param('tipo') as keyof typeof tiposArquivo
  if (!tiposArquivo[tipo]) return c.json({ error: 'tipo_arquivo_invalido' }, 400)
  const row = await c.env.SHARE_DB.prepare(`SELECT ${tiposArquivo[tipo]} AS caminho FROM abastecimentos WHERE id = ?`).bind(c.req.param('id')).first<{ caminho: string | null }>()
  if (!row?.caminho) return c.notFound()
  const object = await getShareBrasilObject(shareBrasilBucket(c), row.caminho)
  if (!object) return c.notFound()
  return new Response(object.body, { headers: { 'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream', 'Content-Disposition': `inline; filename="${shareBrasilFileName(`${tipo}-${c.req.param('id')}`)}"`, 'Cache-Control': 'private, max-age=3600' } })
})

abastecimentosRoutes.get('/api/interno/abastecimentos/precos', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  await garantirTabelaFornecedoresCombustivel(c)
  const icao = String(c.req.query('icao') || '').trim().toUpperCase()
  const tipo = String(c.req.query('tipo_combustivel') || '').trim().toUpperCase()
  if (!/^[A-Z]{4}$/.test(icao)) return c.json({ error: 'icao_invalido' }, 400)
  const colunaPreco = /JET|JETA|JET_A1|JET-A1/.test(tipo) ? 'preco_jet' : 'preco_avgas'
  const db = c.env.SHARE_DB
  const [fornecedores, historico] = await Promise.all([
    db.prepare(`SELECT id, nome_fornecedor AS fornecedor, codigo_icao, ${colunaPreco} AS valor_unitario, 'fornecedor_cadastrado' AS origem FROM fornecedores_combustivel WHERE upper(COALESCE(codigo_icao, '')) = ?1 AND COALESCE(${colunaPreco}, 0) > 0 ORDER BY valor_unitario`).bind(icao).all(),
    db.prepare(`SELECT a.id, a.data, a.tipo_combustivel, a.local, a.valor_unitario, a.litros, f.nome_fornecedor AS fornecedor, 'abastecimento_historico' AS origem FROM abastecimentos a LEFT JOIN fornecedores_combustivel f ON f.id = a.fornecedor_id WHERE (upper(COALESCE(a.local, '')) = ?1 OR upper(COALESCE(a.trecho, '')) LIKE ?2) AND (?3 = '' OR upper(COALESCE(a.tipo_combustivel, '')) LIKE ?4) AND COALESCE(a.valor_unitario, 0) > 0 ORDER BY date(a.data) DESC, a.criado_em DESC LIMIT 20`).bind(icao, `%${icao}%`, tipo, `%${tipo}%`).all(),
  ])
  return c.json({ icao, tipo_combustivel: tipo || null, fornecedores: fornecedores.results, historico: historico.results, source: 'controle_abastecimento' })
})

/* ----------------------------------------------------------------------------
 * Rateio entre cotistas: um conjunto de anexos (Nº comanda, Nº NF, comanda,
 * nota fiscal e boleto) por cotista participante. A despesa é a mesma
 * (linha em `abastecimentos` com rateio_entre_cotistas = 1); cada cotista
 * pode ter documentos diferentes. O titular segue nas colunas *_url da
 * tabela `abastecimentos`.
 * ------------------------------------------------------------------------- */
const tiposArquivoRateio = { comanda: 'comanda_url', nota: 'nota_url', boleto: 'boleto_url' } as const

async function lerCotistaRateio(c: AppContext, abastecimentoId: string, cotistaTipo: string, cotistaId: string) {
  return c.env.SHARE_DB.prepare('SELECT * FROM abastecimento_rateio_anexos WHERE abastecimento_id = ? AND cotista_tipo = ? AND cotista_id = ? LIMIT 1').bind(abastecimentoId, cotistaTipo, cotistaId).first<Record<string, any>>()
}

abastecimentosRoutes.put('/api/interno/abastecimentos/:id/rateio-cotistas', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  await garantirTabelaRateioAnexos(c)
  const id = c.req.param('id')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, any>
  const db = c.env.SHARE_DB
  const abastecimento = await db.prepare('SELECT id, rateio_entre_cotistas FROM abastecimentos WHERE id = ?').bind(id).first<{ id: string; rateio_entre_cotistas: number }>()
  if (!abastecimento) return c.json({ error: 'abastecimento_nao_encontrado' }, 404)
  const itensBrutos = Array.isArray(body.cotistas) ? body.cotistas : []
  const cotistas = itensBrutos.map((item: any) => normalizarCotistaRateio(item || {})).filter(Boolean) as Array<{ cotista_id: string; cotista_tipo: string; numero_comanda: string | null; numero_nf: string | null }>
  const chaves = new Set<string>()
  for (const cotista of cotistas) {
    const chave = `${cotista.cotista_tipo}:${cotista.cotista_id}`
    if (chaves.has(chave)) return c.json({ error: 'cotista_rateio_duplicado' }, 400)
    chaves.add(chave)
  }
  const salvos: any[] = []
  for (const cotista of cotistas) {
    const existente = await lerCotistaRateio(c, id, cotista.cotista_tipo, cotista.cotista_id)
    if (existente) {
      await db.prepare('UPDATE abastecimento_rateio_anexos SET numero_comanda = ?, numero_nf = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?').bind(cotista.numero_comanda, cotista.numero_nf, existente.id).run()
      salvos.push({ ...existente, numero_comanda: cotista.numero_comanda, numero_nf: cotista.numero_nf })
    } else {
      const novoId = crypto.randomUUID()
      await db.prepare('INSERT INTO abastecimento_rateio_anexos (id, abastecimento_id, cotista_tipo, cotista_id, numero_comanda, numero_nf) VALUES (?, ?, ?, ?, ?, ?)').bind(novoId, id, cotista.cotista_tipo, cotista.cotista_id, cotista.numero_comanda, cotista.numero_nf).run()
      salvos.push({ id: novoId, abastecimento_id: id, cotista_tipo: cotista.cotista_tipo, cotista_id: cotista.cotista_id, numero_comanda: cotista.numero_comanda, numero_nf: cotista.numero_nf, comanda_url: null, nota_url: null, boleto_url: null })
    }
  }
  return c.json({ success: true, cotistas: salvos })
})

abastecimentosRoutes.delete('/api/interno/abastecimentos/:id/rateio-cotistas/:cotistaId', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  await garantirTabelaRateioAnexos(c)
  const db = c.env.SHARE_DB
  const cotistaTipo = String(c.req.query('cotista_tipo') || '').trim().toLowerCase() === 'socio' ? 'socio' : 'cliente'
  const result = await db.prepare('DELETE FROM abastecimento_rateio_anexos WHERE abastecimento_id = ? AND cotista_tipo = ? AND cotista_id = ?').bind(c.req.param('id'), cotistaTipo, c.req.param('cotistaId')).run()
  if (!result.meta.changes) return c.json({ error: 'cotista_rateio_nao_encontrado' }, 404)
  return c.json({ success: true })
})

abastecimentosRoutes.post('/api/interno/abastecimentos/:id/rateio-cotistas/:cotistaId/arquivo', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  await garantirTabelaRateioAnexos(c)
  const id = c.req.param('id')
  const cotistaId = c.req.param('cotistaId')
  const db = c.env.SHARE_DB
  const form = await c.req.parseBody()
  const tipo = String(form.tipo || '') as keyof typeof tiposArquivoRateio
  const cotistaTipo = String(form.cotista_tipo || c.req.query('cotista_tipo') || '').trim().toLowerCase() === 'socio' ? 'socio' : 'cliente'
  const arquivo = form.arquivo instanceof File ? form.arquivo : null
  if (!tiposArquivoRateio[tipo] || !arquivo || arquivo.size <= 0) return c.json({ error: 'arquivo_invalido' }, 400)
  const abastecimento = await db.prepare('SELECT id FROM abastecimentos WHERE id = ?').bind(id).first()
  if (!abastecimento) return c.json({ error: 'abastecimento_nao_encontrado' }, 404)
  let registro = await lerCotistaRateio(c, id, cotistaTipo, cotistaId)
  if (!registro) {
    const novoId = crypto.randomUUID()
    await db.prepare('INSERT INTO abastecimento_rateio_anexos (id, abastecimento_id, cotista_tipo, cotista_id) VALUES (?, ?, ?, ?)').bind(novoId, id, cotistaTipo, cotistaId).run()
    registro = await lerCotistaRateio(c, id, cotistaTipo, cotistaId)
  }
  if (!registro) return c.json({ error: 'cotista_rateio_nao_encontrado' }, 404)
  const caminho = await salvarArquivoShareBrasil(c, extractSupabaseUserId(c) || 'abastecimento', arquivo, `abastecimentos/${id}/rateio/${cotistaId}`)
  await db.prepare(`UPDATE abastecimento_rateio_anexos SET ${tiposArquivoRateio[tipo]} = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?`).bind(caminho, registro.id).run()
  return c.json({ success: true, caminho_arquivo: caminho })
})

abastecimentosRoutes.get('/api/interno/abastecimentos/:id/rateio-cotistas/:cotistaId/arquivo/:tipo', async c => {
  if (!(await validarAcesso(c))) return c.json({ error: 'internal_auth_required' }, 401)
  await garantirTabelaAbastecimentos(c)
  await garantirTabelaRateioAnexos(c)
  const tipo = c.req.param('tipo') as keyof typeof tiposArquivoRateio
  if (!tiposArquivoRateio[tipo]) return c.json({ error: 'tipo_arquivo_invalido' }, 400)
  const cotistaTipo = String(c.req.query('cotista_tipo') || '').trim().toLowerCase() === 'socio' ? 'socio' : 'cliente'
  const registro = await lerCotistaRateio(c, c.req.param('id'), cotistaTipo, c.req.param('cotistaId'))
  const caminho = registro?.[tiposArquivoRateio[tipo]] as string | null | undefined
  if (!caminho) return c.notFound()
  const object = await getShareBrasilObject(shareBrasilBucket(c), caminho)
  if (!object) return c.notFound()
  return new Response(object.body, { headers: { 'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream', 'Content-Disposition': `inline; filename="${shareBrasilFileName(`${tipo}-${c.req.param('cotistaId')}`)}"`, 'Cache-Control': 'private, max-age=3600' } })
})

export { normalizarLocalAbastecimento, garantirTabelaAbastecimentos, garantirTabelaFornecedoresCombustivel }
