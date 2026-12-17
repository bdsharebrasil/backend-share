import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import ts from 'typescript'
import { Hono } from 'hono'
import { ESTADO_SINCRONIZACAO_REEMBOLSO_SQL, REEMBOLSO_HOLDING_SQL } from '../src/lib/sincronizacaoReembolsoViagem.ts'
import { semSegredos } from '../src/relatorioDespesaViagemResposta.ts'
import { autorizarRequisicaoFinanceira, usuarioPodeGerenciarFinanceiro, ESCOPO_LEITURA_RELATORIO_SQL } from '../src/financeiro/financeiroAuth.ts'
import { authenticatedColaborador, getAuthenticatedUserId } from '../src/lib/auth.ts'
import { validateWorkerSchema } from '../src/lib/schema.ts'
import { getShareBrasilObject, shareBrasilBucket, shareBrasilFileName, salvarArquivoShareBrasil } from '../src/lib/storage.ts'
import { CONCORRENCIA_RELATORIO_SQL, valoresConcorrenciaRelatorio } from '../src/financeiro/relatorioRascunho.ts'
import { despesaImportadaShare, validarDespesasShareVooProntas } from '../src/despesasShareVoo.ts'

// Executa os handlers do Worker e o middleware financeiro reais. SQLite substitui
// D1; somente a validação externa da sessão, notificações e R2 são simulados.
const source = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('worker.ts', source, ts.ScriptTarget.ES2022, true)
function carregar(codigo, deps) {
  const js = ts.transpileModule(`(${codigo})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return Function(...Object.keys(deps), `return ${js}`)(...Object.values(deps))
}
function funcao(nome, deps) {
  const item = ast.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === nome)
  assert.ok(item, nome)
  return carregar(item.getText(ast), deps)
}
function rota(metodo, caminho, deps) {
  const item = ast.statements.find(s => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)
    && s.expression.expression.getText(ast) === `app.${metodo}` && s.expression.arguments[0]?.text === caminho)
  assert.ok(item, caminho)
  return carregar(item.expression.arguments[1].getText(ast), deps)
}
const base = '/api/financeiro/relatorios-despesa-viagem'
const publico = '/api/public/relatorios-despesa-viagem/aprovacao'
function ambiente(t) {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  sql.exec(`
    CREATE TABLE user_profiles(id TEXT PRIMARY KEY, status TEXT, tipo_user TEXT, departamento TEXT);
    INSERT INTO user_profiles VALUES ('piloto1','ativo','tripulante',NULL), ('piloto2','ativo','tripulante',NULL),
      ('criador','ativo','colaborador',NULL), ('outro','ativo','colaborador',NULL), ('financeiro','ativo','financeiro',NULL);
    CREATE TABLE usuarios_funcoes(user_id TEXT, funcao TEXT);
    CREATE TABLE tripulacao(id TEXT PRIMARY KEY, user_id TEXT, nome_completo TEXT);
    INSERT INTO tripulacao VALUES ('t1','piloto1','Comandante'), ('t2','piloto2','Copiloto');
    CREATE TABLE tripulacao_freelancer(id TEXT, nome_completo TEXT);
    CREATE TABLE aeronave(id TEXT PRIMARY KEY, matricula_registro TEXT);
    INSERT INTO aeronave VALUES ('a1','PR-LRM');
    CREATE TABLE cliente(id TEXT, razao_social TEXT, codigo_cliente TEXT);
    CREATE TABLE holdings(id TEXT, nome TEXT);
    CREATE TABLE hold_socios(id TEXT, nome TEXT, holding_id TEXT);
    CREATE TABLE cotista_aeronave(id TEXT, aeronave_id TEXT, socio_id TEXT, cliente_id TEXT, codigo_cliente TEXT);
    CREATE TABLE relatorio_despesa_viagem(id TEXT PRIMARY KEY, numero_relatorio TEXT, status TEXT, despesas TEXT,
      token_aprovacao_tripulante_1 TEXT, token_aprovacao_tripulante_2 TEXT, pdf_path TEXT, pdf_url TEXT, anexos_rejeicao TEXT,
      tripulacao_id TEXT, tripulante_id_2 TEXT, criado_por TEXT, aeronave_id TEXT, cliente_id TEXT, socio_id TEXT, holding_id TEXT,
      nome_tripulante TEXT, nome_tripulante_2 TEXT, data_inicio TEXT, criado_em TEXT, atualizado_em TEXT,
      origem_criacao TEXT, reembolso_caixa_share INTEGER, status_aprovacao_tripulante TEXT, status_aprovacao_tripulante_2 TEXT,
      enviado_para_tripulante_em TEXT, enviado_para_tripulante_2_em TEXT, aprovado_tripulante_em TEXT,
      aprovado_tripulante_1_em TEXT, aprovado_tripulante_2_em TEXT, motivo_reprovacao_tripulante_1 TEXT, motivo_reprovacao_tripulante_2 TEXT);
    CREATE TABLE relatorio_despesa_viagem_anexos(id TEXT, relatorio_despesa_viagem_id TEXT, indice_despesa INTEGER,
      nome_arquivo TEXT, caminho_arquivo TEXT, url_arquivo TEXT, tipo_arquivo TEXT, tamanho_arquivo INTEGER, criado_em TEXT);
    CREATE TABLE relatorio_despesa_viagem_historico_ajustes(id TEXT, relatorio_despesa_viagem_id TEXT, tripulante_pos INTEGER, motivo TEXT, anexos TEXT, criado_em TEXT);
    CREATE TABLE sequencia_relatorios_despesa_viagem(codigo_cotista TEXT, aeronave_id TEXT, ano TEXT, ultimo_numero INTEGER);
    CREATE TABLE contas_apagar(id TEXT, origem_tipo TEXT, idempotency_key TEXT, valor_centavos INTEGER, status TEXT, data_pagamento TEXT);
  `)
  sql.exec(readFileSync(new URL('../migrations/20261206_relatorio_viagem_sincronizacao_reembolso.sql', import.meta.url), 'utf8'))
  const report = {
    id: 'r1', numero_relatorio: 'REL-001/26', status: 'aguardando_aprovacao',
    despesas: JSON.stringify([{ id: 'despesa-1', valor: 100, pago_por: 'tripulante_1' }, { id: 'despesa-2', valor: 50, pago_por: 'tripulante_2' }]),
    token_aprovacao_tripulante_1: 'segredo-piloto-1', token_aprovacao_tripulante_2: 'segredo-piloto-2',
    pdf_path: 'r2-interno/relatorio.pdf', pdf_url: 'https://storage.test/r2-interno/relatorio.pdf',
    anexos_rejeicao: JSON.stringify([{ id: 'rejeicao1', caminho_arquivo: 'r2-interno/rejeicao.png', nome_arquivo: 'rejeicao.png' }]),
    tripulacao_id: 't1', tripulante_id_2: 't2', criado_por: 'criador', aeronave_id: 'a1',
    data_inicio: '2026-11-30', criado_em: '2026-11-30', atualizado_em: '2026-11-30', reembolso_caixa_share: 1,
    status_aprovacao_tripulante: 'pendente', status_aprovacao_tripulante_2: 'pendente',
  }
  const inserir = row => sql.prepare(`INSERT INTO relatorio_despesa_viagem (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row))
  inserir(report)
  inserir({ ...report, id: 'alheio', criado_por: 'outro', tripulacao_id: null, tripulante_id_2: null,
    token_aprovacao_tripulante_1: 'token-alheio', token_aprovacao_tripulante_2: null })
  sql.prepare('INSERT INTO relatorio_despesa_viagem_anexos VALUES (?,?,?,?,?,?,?,?,?)')
    .run('anexo1', 'r1', 0, 'nota.pdf', 'r2-interno/nota.pdf', 'https://storage.test/r2-interno/nota.pdf', 'application/pdf', 10, '2026-11-30')
  let consultasR2 = 0
  let falhaDeleteR2 = false
  let depoisPutR2 = null
  const preparar = (query, args = []) => ({
    bind: (...v) => preparar(query, v),
    first: async () => sql.prepare(query).get(...args) || null,
    all: async () => ({ results: sql.prepare(query).all(...args) }),
    run: async () => ({ meta: { changes: Number(sql.prepare(query).run(...args).changes) } }),
  })
  const env = {
    SHARE_DB: { prepare: preparar, batch: async (statements) => Promise.all(statements.map((statement) => statement.run())) }, SUPABASE_URL: 'https://supabase.test', SUPABASE_ANON_KEY: 'teste',
    SHARE_FILES: {
      get: async () => { consultasR2++; return { body: 'arquivo' } },
      put: async () => { if (depoisPutR2) await depoisPutR2() },
      delete: async () => { if (falhaDeleteR2) throw new Error('R2 indisponível') },
    },
  }
  const deps = { semSegredos, ESTADO_SINCRONIZACAO_REEMBOLSO_SQL, REEMBOLSO_HOLDING_SQL, authenticatedColaborador, getAuthenticatedUserId, validateWorkerSchema,
    usuarioPodeGerenciarFinanceiro, ESCOPO_LEITURA_RELATORIO_SQL, getShareBrasilObject, shareBrasilBucket, shareBrasilFileName, despesaImportadaShare, validarDespesasShareVooProntas,
    CONCORRENCIA_RELATORIO_SQL, valoresConcorrenciaRelatorio, notifyReportDecision: async () => {},
    log: { error: console.error, warn: console.warn } }
  for (const nome of ['despesasRelatorioViagem', 'statusRelatorioViagem', 'buscarPosicaoTripulanteRelatorio', 'garantirTabelaRelatorioDespesaViagem',
    'buscarRelatorioViagemComNomes', 'pagadorDespesaRelatorio', 'despesaTripulanteRelatorio',
    'requerAprovacaoTripulanteRelatorio', 'parseRejectionAttachments', 'rejectionAttachments', 'parseAdjustmentAttachments']) {
    deps[nome] = funcao(nome, deps)
  }
  deps.podeAlterarRelatorioViagem = funcao('podeAlterarRelatorioViagem', deps)
  deps.resolverIndiceDespesaRelatorioViagem = funcao('resolverIndiceDespesaRelatorioViagem', deps)
  deps.reindexarAnexosDespesasTripulante = funcao('reindexarAnexosDespesasTripulante', { ...deps, log: deps.log })
  deps.salvarArquivoShareBrasil = salvarArquivoShareBrasil
  deps.uuid = () => crypto.randomUUID()
  const app = new Hono()
  app.use('/api/financeiro/*', async (c, next) => {
    const acesso = await autorizarRequisicaoFinanceira(c, c.req.path, c.req.method)
    if (!acesso.autorizado) return c.json({ error: 'nao_autorizado' }, acesso.status)
    return next()
  })
  for (const [metodo, path] of [
    ['get', `${base}/minhas`], ['get', base], ['get', `${base}/:id`], ['get', `${base}/:id/pdf`],
    ['get', `${base}/:id/anexos/:anexoId/arquivo`], ['get', `${base}/:id/anexos-tripulante/:anexoId/arquivo`],
    ['get', `${base}/:id/anexos-rejeicao/:anexoId/arquivo`], ['get', `${publico}/:token`],
    ['get', `${publico}/:token/pdf`], ['get', `${publico}/:token/comprovantes/:anexoId`],
    ['post', `${publico}/:token`], ['post', `${base}/:id/enviar-aprovacao`],
    ['post', `${base}/:id/anexos-tripulante`], ['delete', `${base}/:id/anexos-tripulante/:anexoId`],
    ['post', `${base}/:id/anexos`], ['delete', `${base}/:id/anexos/:anexoId`],
  ]) app[metodo](path, rota(metodo, path, deps))
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async (_url, opts) => Response.json({ id: opts.headers.Authorization.replace('Bearer ', '') })
  return {
    sql, report, deps, env, consultasR2: () => consultasR2,
    setFalhaDeleteR2: (valor) => { falhaDeleteR2 = valor },
    setDepoisPutR2: (callback) => { depoisPutR2 = callback },
    requestRaw: (path, user, init) => app.request(path, { ...init, headers: { ...(init?.headers || {}), ...(user ? { authorization: `Bearer ${user}` } : {}) } }, env),
    request: (path, user, body) => app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(user ? { authorization: `Bearer ${user}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, env),
  }
}
function semVazamentos(body) {
  const texto = JSON.stringify(body)
  assert.doesNotMatch(texto, /token_aprovacao_tripulante_[12]|pdf_path|caminho_arquivo|r2-interno/)
}

test('GET público não revela tokens nem caminhos; PDF e comprovantes continuam acessíveis com o token recebido', async t => {
  const a = ambiente(t)
  for (const [pos, token] of [[1, 'segredo-piloto-1'], [2, 'segredo-piloto-2']]) {
    const response = await a.request(`${publico}/${token}`)
    assert.equal(response.status, 200, await response.clone().text())
    const body = await response.json()
    semVazamentos(body)
    assert.equal(body.tripulante_pos, pos)
    assert.ok(!('anexos_rejeicao' in body.relatorio))
    assert.doesNotMatch(JSON.stringify(body), pos === 1 ? /segredo-piloto-2/ : /segredo-piloto-1/)
    assert.equal((await a.request(body.relatorio.pdf_url)).status, 200)
    assert.equal((await a.request(body.relatorio.anexos[0].url_arquivo)).status, 200)
  }
  assert.equal((await a.request(`${publico}/invalido`)).status, 404)
  assert.equal((await a.request(`${publico}/invalido/pdf`)).status, 404)
  assert.equal((await a.request(`${publico}/invalido/comprovantes/anexo1`)).status, 404)
})

test('POST público aprova somente o titular do token e a resposta não revela a credencial do outro tripulante', async t => {
  const a = ambiente(t)
  const response = await a.request(`${publico}/segredo-piloto-1`, null, { aprovado: true })
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json()
  semVazamentos(body)
  assert.doesNotMatch(JSON.stringify(body), /segredo-piloto-2/)
  const row = a.sql.prepare("SELECT * FROM relatorio_despesa_viagem WHERE id='r1'").get()
  assert.equal(row.status_aprovacao_tripulante, 'aprovado')
  assert.equal(row.status_aprovacao_tripulante_2, 'pendente')
  assert.equal(row.token_aprovacao_tripulante_2, 'segredo-piloto-2')
})

test('detalhe, PDF e os três tipos de anexo rejeitam usuário sem vínculo antes de acessar R2', async t => {
  const a = ambiente(t)
  for (const suffix of ['', '/pdf', '/anexos/anexo1/arquivo', '/anexos-tripulante/anexo1/arquivo', '/anexos-rejeicao/rejeicao1/arquivo']) {
    assert.equal((await a.request(`${base}/r1${suffix}`, 'outro')).status, 403, suffix)
    assert.equal((await a.request(`${base}/r1${suffix}`)).status, 401, suffix)
    assert.equal((await a.request(`${base}/inexistente${suffix}`, 'outro')).status, 403, suffix)
  }
  assert.equal(a.consultasR2(), 0)
})

test('criador, ambos os tripulantes e financeiro podem consultar detalhe, PDF e anexos', async t => {
  const a = ambiente(t)
  for (const user of ['criador', 'piloto1', 'piloto2', 'financeiro']) {
    const detalhe = await a.request(`${base}/r1`, user)
    assert.equal(detalhe.status, 200, await detalhe.clone().text())
    const body = await detalhe.json()
    semVazamentos(body)
    assert.equal(body.relatorio.despesas.length, 2)
    for (const suffix of ['/pdf', '/anexos/anexo1/arquivo', '/anexos-tripulante/anexo1/arquivo', '/anexos-rejeicao/rejeicao1/arquivo']) {
      assert.equal((await a.request(`${base}/r1${suffix}`, user)).status, 200, `${user} ${suffix}`)
    }
    assert.equal((await a.request(`${base}/r1/anexos/arquivo-alheio/arquivo`, user)).status, 404)
  }
})

test('listagem respeita vínculo; financeiro mantém acesso geral; /minhas remove segredos e mantém os comprovantes', async t => {
  const a = ambiente(t)
  for (const [user, esperados] of [['piloto1', ['r1']], ['piloto2', ['r1']], ['criador', ['r1']], ['outro', ['alheio']], ['financeiro', ['alheio', 'r1']]]) {
    const response = await a.request(base, user)
    assert.equal(response.status, 200, await response.clone().text())
    const body = await response.json()
    semVazamentos(body)
    assert.deepEqual(body.relatorios.map(r => r.id).sort(), esperados)
  }
  const response = await a.request(`${base}/minhas`, 'piloto1')
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json()
  semVazamentos(body)
  assert.deepEqual(body.relatorios.map(r => r.id), ['r1'])
  assert.equal((await a.request(body.relatorios[0].anexos[0].url_arquivo, 'piloto1')).status, 200)
})

test('envio interno reutiliza o token existente e fornece apenas o link selecionado ao financeiro', async t => {
  const a = ambiente(t)
  const response = await a.request(`${base}/r1/enviar-aprovacao`, 'financeiro', { tripulante_pos: 2 })
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json()
  semVazamentos(body.relatorio)
  assert.equal(body.token, 'segredo-piloto-2')
  assert.ok(body.link.endsWith('#segredo-piloto-2'))
  assert.match(body.link, /^https:\/\/gestao\.sharebrasil\.app\/aprovar-relatorio\?/)
  assert.equal(body.mensagem, `Olá tripulante, segue a sua despesa de viagem para aprovação\n\n${body.link}`)
  assert.doesNotMatch(JSON.stringify(body), /segredo-piloto-1/)
  assert.equal((await a.request(`${base}/r1/enviar-aprovacao`, 'piloto1', { tripulante_pos: 2 })).status, 403)
})

test('serialização não altera os dados internos e normaliza anexos e histórico privados', () => {
  const original = { id: 'r1', token_aprovacao_tripulante_1: 't1', token_aprovacao_tripulante_2: 't2', pdf_path: 'r2-interno/pdf',
    anexos_rejeicao: 'JSON inválido', historico_ajustes: [{ id: 'h1', motivo: 'ajustar', anexos: [{ id: 'a1', caminho_arquivo: 'r2-interno/anexo' }] }] }
  const snapshot = structuredClone(original)
  const resposta = semSegredos(original)
  semVazamentos(resposta)
  assert.deepEqual(original, snapshot)
  assert.deepEqual(resposta.anexos_rejeicao, [])
  assert.equal(resposta.historico_ajustes[0].anexos[0].url_arquivo, `${base}/r1/anexos-rejeicao/a1/arquivo`)
  assert.equal(semSegredos(null), null)
})

test('upload do tripulante resolve pelo ID e rejeita a gravação se as despesas forem reordenadas durante o upload', async t => {
  const a = ambiente(t)
  a.sql.prepare("UPDATE relatorio_despesa_viagem SET status='rascunho' WHERE id='r1'").run()
  a.setDepoisPutR2(() => a.sql.prepare("UPDATE relatorio_despesa_viagem SET despesas=? WHERE id='r1'")
    .run(JSON.stringify([{ id: 'despesa-2', valor: 50, pago_por: 'tripulante_2' }, { id: 'despesa-1', valor: 100, pago_por: 'tripulante_1' }])))
  const form = new FormData()
  form.append('arquivo', new File(['nota'], 'nota.pdf', { type: 'application/pdf' }))
  form.append('despesa_id', 'despesa-1')
  form.append('indice_despesa', '0')
  const response = await a.requestRaw(`${base}/r1/anexos-tripulante`, 'piloto1', { method: 'POST', body: form })
  assert.equal(response.status, 409, await response.clone().text())
  assert.equal(a.sql.prepare("SELECT COUNT(*) n FROM relatorio_despesa_viagem_anexos WHERE relatorio_despesa_viagem_id='r1'").get().n, 1)
})

test('tripulante e financeiro não podem excluir comprovante após aprovação', async t => {
  const a = ambiente(t)
  a.sql.prepare("UPDATE relatorio_despesa_viagem SET status='aprovado' WHERE id='r1'").run()
  for (const [user, path] of [
    ['piloto1', `${base}/r1/anexos-tripulante/anexo1`],
    ['financeiro', `${base}/r1/anexos/anexo1`],
  ]) {
    const response = await a.requestRaw(path, user, { method: 'DELETE' })
    assert.equal(response.status, 409, `${user}: ${await response.clone().text()}`)
  }
  assert.equal(a.sql.prepare("SELECT COUNT(*) n FROM relatorio_despesa_viagem_anexos WHERE id='anexo1'").get().n, 1)
})

test('falha no R2 após reindexação não restaura no D1 o comprovante de uma despesa removida', async t => {
  const a = ambiente(t)
  a.setFalhaDeleteR2(true)
  await a.deps.reindexarAnexosDespesasTripulante({ env: a.env }, 'r1', [
    { id: 'despesa-1' }, { id: 'despesa-2' },
  ], [{ id: 'despesa-2' }])
  assert.equal(a.sql.prepare("SELECT COUNT(*) n FROM relatorio_despesa_viagem_anexos WHERE id='anexo1'").get().n, 0)
})
