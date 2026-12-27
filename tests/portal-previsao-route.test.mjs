import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { portalRoutes } from '../src/routes/portalRoutes.ts'

const aeronave = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const aeronaveSemVinculo = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const segredo = 'segredo-de-rota-de-previsao'
const anoAtual = new Date().getFullYear()
// Emissão dois meses atrás: dentro dos últimos 12 meses completos em
// qualquer época do ano (inclusive janeiro, na virada de ano).
const emissaoAtual = (() => {
  const agora = new Date()
  const data = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth() - 2, 10))
  return data.toISOString().slice(0, 10)
})()
// Emissão no ano de referência do Resumo Geral: se o ano atual já tem meses
// fechados com movimento, é parcial (ano atual); em janeiro, é o ano anterior.
const emissaoAnoReferencia = (() => {
  const agora = new Date()
  const mes = agora.getUTCMonth() // 0 = janeiro → ano anterior fechado
  const ano = mes === 0 ? agora.getUTCFullYear() - 1 : agora.getUTCFullYear()
  const mesRef = mes === 0 ? 11 : Math.max(0, mes - 1) // dezembro ou último mês fechado
  return `${ano}-${String(mesRef + 1).padStart(2, '0')}-10`
})()
const vencimentoProximo = (() => {
  const agora = new Date()
  const data = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth() + 6, 28))
  return data.toISOString().slice(0, 10)
})()

function banco({ vencimentos = false } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE aeronave (id TEXT PRIMARY KEY);
    CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, aeronave_id TEXT, cliente_id TEXT, socio_id TEXT, percentual_sociedade REAL, status TEXT);
    CREATE TABLE user_cliente (id TEXT PRIMARY KEY, login TEXT, cotista_id TEXT, nome_exibicao TEXT, url_avatar TEXT, principal_id TEXT, permissoes TEXT);
    CREATE TABLE portal_sessoes_revogadas (token_hash TEXT, expires_at INTEGER);
    CREATE TABLE categoria_movimentacao_cliente (id TEXT PRIMARY KEY, nome TEXT);
    CREATE TABLE rateio_despesas (
      id TEXT PRIMARY KEY, lancamento_id TEXT, aeronave_id TEXT, cotista_id TEXT, data_emissao TEXT, data_vencimento TEXT,
      categoria_id TEXT, categoria_nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      periodicidade TEXT, status TEXT, valor_total_centavos INTEGER, valor_rateado_centavos INTEGER,
      descricao_despesa TEXT, documento_url TEXT, url_recibo TEXT
    );
    CREATE TABLE rateio_hold (
      id TEXT PRIMARY KEY, movimento_id TEXT, aeronave_id TEXT, socio_id TEXT, data_emissao TEXT, data_vencimento TEXT,
      categoria_id TEXT, categoria_nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT,
      periodicidade TEXT, status TEXT, valor_total_centavos INTEGER, valor_rateado_centavos INTEGER,
      descricao_despesa TEXT, documento_url TEXT, url_recibo TEXT
    );
    INSERT INTO aeronave VALUES ('${aeronave}');
    INSERT INTO cotista_aeronave VALUES
      ('cota-cliente', '${aeronave}', 'cliente-a', NULL, 60, 'ativo'),
      ('cota-cliente-outro', '${aeronave}', 'cliente-b', NULL, 40, 'ativo'),
      ('cota-holding', '${aeronave}', NULL, 'socio-a', 60, 'ativo'),
      ('cota-holding-outro', '${aeronave}', NULL, 'socio-b', 40, 'ativo');
    INSERT INTO user_cliente VALUES
      ('user-cliente', 'cliente', 'cota-cliente', 'Cliente', NULL, NULL, NULL),
      ('user-negado', 'negado', 'cota-cliente', 'Sem financeiro', NULL, 'principal', '["aeronave"]'),
      ('user-holding', 'holding', 'cota-holding', 'Sócio', NULL, NULL, NULL);
    INSERT INTO categoria_movimentacao_cliente VALUES
      ('cat-contabilidade', 'CONTABILIDADE'),
      ('cat-assinatura', 'ASSINATURAS');
  `)
  if (vencimentos) {
    sqlite.exec(`CREATE TABLE aeronave_vencimentos (
      aeronave_id TEXT NOT NULL, id TEXT NOT NULL, categoria TEXT NOT NULL,
      descricao TEXT NOT NULL, data_vencimento TEXT NOT NULL, observacoes TEXT
    )`)
  }
  const db = {
    prepare(sql) {
      let values = []
      return {
        bind(...args) { values = args; return this },
        async first() { return sqlite.prepare(sql).get(...values) ?? null },
        async all() { return { results: sqlite.prepare(sql).all(...values) } },
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } } },
      }
    },
  }
  return { sqlite, db }
}

async function token(userId, login) {
  const payload = Buffer.from(JSON.stringify({ id: userId, login, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(segredo), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))).toString('base64url')
  return `${payload}.${signature}`
}
async function chamar(db, userId, login, aeronaveId = aeronave, ano = anoAtual) {
  return portalRoutes.request(
    `/api/portal/financeiro/previsao?aeronave_id=${encodeURIComponent(aeronaveId)}&ano=${ano}`,
    { headers: { Authorization: `Bearer ${await token(userId, login)}` } },
    { SHARE_DB: db, CLIENT_SESSION_SECRET: segredo },
  )
}

test('rota autorizada usa rateio_despesas do cliente e mostra somente sua participação', async () => {
  const { sqlite, db } = banco()
  try {
    sqlite.prepare(`INSERT INTO rateio_despesas
      (id,lancamento_id,aeronave_id,cotista_id,data_emissao,categoria_id,categoria_nome,periodicidade,status,valor_total_centavos,valor_rateado_centavos,descricao_despesa,documento_url)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('despesa-cliente', 'mov-cliente', aeronave, 'cota-cliente', emissaoAtual, 'cat-contabilidade', 'COMBUSTÍVEIS', 'MENSAL', 'PAGO', 10000, 6000, 'Contabilidade mensal', 'https://docs.example/cliente.pdf')
    sqlite.prepare(`INSERT INTO rateio_despesas
      (id,lancamento_id,aeronave_id,cotista_id,data_emissao,categoria_id,categoria_nome,periodicidade,status,valor_total_centavos,valor_rateado_centavos,descricao_despesa)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('despesa-outro-cliente', 'mov-cliente', aeronave, 'cota-cliente-outro', emissaoAtual, 'cat-contabilidade', 'CONTABILIDADE', 'MENSAL', 'PAGO', 10000, 4000, 'Dado privado de outro cotista')

    const response = await chamar(db, 'user-cliente', 'cliente')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    const payload = await response.json()
    assert.equal(payload.aeronave_id, aeronave)
    assert.equal(payload.blocos.todo_mes.total_cotista_centavos, 6000)
    assert.equal(payload.blocos.todo_mes.total_aeronave_centavos, 10000)
    assert.equal(payload.blocos.todo_mes.despesas.length, 1)
    assert.equal(payload.blocos.todo_mes.despesas[0].id, 'despesa-cliente')
    assert.equal(payload.blocos.todo_mes.despesas[0].subcategoria, null)
    assert.deepEqual(payload.blocos.todo_mes.despesas[0].comprovantes, [{ url: 'https://docs.example/cliente.pdf', rotulo: 'Comprovante' }])
    assert.doesNotMatch(JSON.stringify(payload), /despesa-outro-cliente|Dado privado de outro cotista/)
  } finally {
    sqlite.close()
  }
})

test('rota autorizada usa rateio_hold da holding, associa vencimento e agrega o total sem expor outros sócios', async () => {
  const { sqlite, db } = banco({ vencimentos: true })
  try {
    sqlite.prepare(`INSERT INTO rateio_hold
      (id,movimento_id,aeronave_id,socio_id,data_emissao,categoria_id,categoria_nome,periodicidade,status,valor_total_centavos,valor_rateado_centavos,descricao_despesa,url_recibo)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('despesa-holding', 'mov-holding', aeronave, 'socio-a', emissaoAnoReferencia, 'cat-assinatura', 'ASSINATURAS', 'ANUAL', 'PAGO', 20000, 12000, 'Assinatura Garmin anual', 'https://docs.example/holding.pdf')
    sqlite.prepare(`INSERT INTO rateio_hold
      (id,movimento_id,aeronave_id,socio_id,data_emissao,categoria_id,categoria_nome,periodicidade,status,valor_total_centavos,valor_rateado_centavos,descricao_despesa)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('despesa-outro-socio', 'mov-holding', aeronave, 'socio-b', emissaoAnoReferencia, 'cat-assinatura', 'ASSINATURAS', 'ANUAL', 'PAGO', 20000, 8000, 'Dado privado de outro sócio')
    sqlite.prepare('INSERT INTO aeronave_vencimentos VALUES (?,?,?,?,?,?)').run(aeronave, 'venc-garmin', 'GARMIN', 'Assinatura Garmin anual', vencimentoProximo, null)

    const response = await chamar(db, 'user-holding', 'holding')
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.blocos.renovacoes.total_cotista_centavos, 12000)
    assert.equal(payload.blocos.renovacoes.total_aeronave_centavos, 20000)
    assert.equal(payload.blocos.renovacoes.despesas.length, 1)
    assert.equal(payload.blocos.renovacoes.despesas[0].id, 'despesa-holding')
    assert.equal(payload.proximos_vencimentos.length, 1)
    assert.equal(payload.proximos_vencimentos[0].id, 'venc-garmin')
    assert.equal(payload.proximos_vencimentos[0].data_vencimento, vencimentoProximo)
    // Valor estimado: última emissão da cota (12000), somando parcelas.
    assert.equal(payload.proximos_vencimentos[0].valor_cotista_centavos, 12000)
    assert.equal(payload.proximos_vencimentos[0].valor_estimado, true)
    // Resumo Geral da aeronave: total 20000 (12000 + 8000 somados na API),
    // sem expor a linha do outro sócio.
    assert.equal(payload.totais_ano.aeronave_centavos, 20000)
    assert.equal(payload.totais_ano.cotista_centavos, 12000)
    assert.equal(payload.resumo_geral_aeronave.total_centavos, 20000)
    assert.doesNotMatch(JSON.stringify(payload), /despesa-outro-socio|Dado privado de outro sócio/)
  } finally {
    sqlite.close()
  }
})

test('virada de ano: dezembro do ano anterior fechado entra no ano de referência', async () => {
  const { sqlite, db } = banco()
  try {
    // Dezembro do ano anterior: ano fechado quando estamos em janeiro; nos
    // demais meses o ano atual é parcial e dezembro anterior fica fora dos
    // blocos — mas o histórico deve cobrir o ano de referência decidido pela API.
    const dezembroRecente = `${new Date().getUTCFullYear() - 1}-12-10`
    sqlite.prepare(`INSERT INTO rateio_despesas
      (id,lancamento_id,aeronave_id,cotista_id,data_emissao,categoria_id,categoria_nome,periodicidade,status,valor_total_centavos,valor_rateado_centavos,descricao_despesa)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('despesa-dezembro', 'mov-dez', aeronave, 'cota-cliente', dezembroRecente, 'cat-contabilidade', 'CONTABILIDADE', 'MENSAL', 'PAGO', 10000, 6000, 'Contabilidade dezembro')

    const response = await chamar(db, 'user-cliente', 'cliente', aeronave, anoAtual + 1)
    assert.equal(response.status, 200)
    const payload = await response.json()
    const mesAtual = new Date().getUTCMonth() // 0 = janeiro
    if (mesAtual === 0) {
      // Janeiro: ano de referência = ano anterior fechado (12 meses).
      assert.equal(payload.ano_referencia, anoAtual - 1)
      assert.equal(payload.ano_parcial, false)
      assert.equal(payload.historico_mensal.length, 12)
      const linhaDezembro = payload.historico_mensal.find(item => item.mes === dezembroRecente.slice(0, 7))
      assert.ok(linhaDezembro, 'dezembro do ano fechado deve estar no histórico')
      assert.equal(linhaDezembro.valor_cotista_centavos, 6000)
      assert.equal(payload.blocos.todo_mes.total_cotista_centavos, 6000)
      assert.equal(payload.totais_ano.cotista_centavos, 6000)
      assert.equal(payload.totais_ano.aeronave_centavos, 10000)
    } else {
      // Ano atual parcial sem movimento no ano: cai para o ano anterior fechado.
      assert.equal(payload.ano_referencia, anoAtual - 1)
      assert.equal(payload.historico_mensal.length, 12)
      assert.equal(payload.blocos.todo_mes.total_cotista_centavos, 6000)
    }
  } finally {
    sqlite.close()
  }
})

test('rota nega permissão financeira e aeronave sem vínculo', async () => {
  const { sqlite, db } = banco()
  try {
    const semPermissao = await chamar(db, 'user-negado', 'negado')
    assert.equal(semPermissao.status, 403)
    assert.equal((await semPermissao.json()).error, 'portal_feature_forbidden')
    const semVinculo = await chamar(db, 'user-cliente', 'cliente', aeronaveSemVinculo)
    assert.equal(semVinculo.status, 404)
    assert.equal((await semVinculo.json()).error, 'aeronave_nao_vinculada')
  } finally {
    sqlite.close()
  }
})
