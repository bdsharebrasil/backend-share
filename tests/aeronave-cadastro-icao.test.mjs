import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import ts from 'typescript'
import * as cadastro from '../src/lib/cadastroAeronave.ts'

const source = ts.createSourceFile('worker.ts', await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true)
function handler(method, path) {
  let callback
  function visitar(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.getText(source) === 'app' && node.expression.name.text === method &&
      ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === path) {
      callback = node.arguments[1].getText(source)
    }
    ts.forEachChild(node, visitar)
  }
  visitar(source)
  assert.ok(callback, path)
  const script = ts.transpileModule(`const executar = ${callback}`, { compilerOptions: { target: ts.ScriptTarget.ES2021 } }).outputText
  const dependencias = { shareBrasilUser: async () => ({ id: 'admin' }), uuid: randomUUID,
    ...Object.fromEntries(Object.entries(cadastro).filter(([nome]) => /^[A-Za-z][A-Za-z]+$/.test(nome) && nome !== 'default')) }
  return Function(...Object.keys(dependencias), script + '\nreturn executar')(...Object.values(dependencias))
}

const criar = handler('post', '/api/sharebrasil/aeronaves')
const editar = handler('patch', '/api/sharebrasil/aeronaves/:id')
const detalhe = handler('get', '/api/sharebrasil/aeronaves/:id')

async function banco(t) {
  const sql = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
  t.after(() => sql.close())
  sql.exec(`
    CREATE TABLE performance_aeronave (id TEXT PRIMARY KEY, categoria TEXT, modelo TEXT, teto_servico_ft INTEGER,
      nivel_cruzeiro_min_ft INTEGER, nivel_cruzeiro_max_ft INTEGER, aprovado_rvsm INTEGER, velocidade_cruzeiro_kt INTEGER,
      taxa_subida_fpm INTEGER, taxa_descida_fpm INTEGER, criado_em TEXT, atualizado_em TEXT);
    CREATE TABLE aeronave (id TEXT PRIMARY KEY, matricula_registro TEXT UNIQUE, fabricante TEXT, modelo TEXT, numero_serie TEXT,
      nome_proprietario TEXT, status TEXT, performance_aeronave_id TEXT REFERENCES performance_aeronave(id),
      designador_icao TEXT, esteira_turbulencia TEXT, equipamentos_icao TEXT, vigilancia_icao TEXT,
      pbn_icao TEXT, autonomia_padrao_minutos INTEGER, cor_marcas TEXT);
  `)
  for (const nome of ['equipamentos_icao','vencimentos']) {
    sql.exec(await readFile(new URL(`../migrations/20261205_aeronave_${nome}.sql`, import.meta.url), 'utf8'))
  }
  sql.exec(await readFile(new URL('../migrations/20261223_aeronave_operador.sql', import.meta.url), 'utf8'))
  const SHARE_DB = {
    prepare(query) {
      const stmt = sql.prepare(query)
      const executar = (params) => {
        const args = /\?(\d+)/.test(query) ? [Object.fromEntries(params.map((v, i) => [`?${i + 1}`, v]))] : params
        return { first: () => stmt.get(...args) ?? null, all: () => ({ results: stmt.all(...args) }), run: () => stmt.run(...args) }
      }
      return { ...executar([]), bind: (...params) => executar(params) }
    },
    async batch(operacoes) {
      sql.exec('BEGIN')
      try { for (const operacao of operacoes) operacao.run(); sql.exec('COMMIT') }
      catch (error) { sql.exec('ROLLBACK'); throw error }
    },
  }
  return { sql, ctx: (body = {}, id = '') => ({ env: { SHARE_DB }, req: { param: () => id, json: async () => body }, json: (body, status = 200) => ({ body, status }) }) }
}

const base = { matricula_registro: 'pr-exm', fabricante: 'FAB', modelo: 'MODELO', numero_serie: '101', nome_proprietario: 'EMPRESA' }
const registro = (categoria = 'GARMIN') => ({ id: randomUUID(), categoria, descricao: 'Banco de navegação', data_vencimento: '2027-01-30', observacoes: 'Console esquerdo' })

test('cadastro e edição persistem equipamento ICAO, performance e vencimentos da própria aeronave', async t => {
  const { sql, ctx } = await banco(t)
  const garmin = registro()
  const criada = await criar(ctx({
    ...base, operador: ' Share Brasil Aviação ', designador_icao: ' sr20 ', equipamentos_icao: 'sdfg', vigilancia_icao: 'lb1', radio_emergencia_icao: 'vhf elt',
    coletes_salva_vidas_icao: 'l', botes_icao: '1 4 amarelo', equipamento_sobrevivencia_icao: 'm',
    autonomia_padrao_minutos: 250, performance_teto_servico_ft: 16000, performance_nivel_cruzeiro_max_ft: 12000, vencimentos: [garmin],
  }))
  assert.equal(criada.status, 201)
  const id = criada.body.aeronave.id
  const antes = (await detalhe(ctx({}, id))).body.aeronave
  assert.equal(antes.operador, 'SHARE BRASIL AVIAÇÃO')
  assert.equal(antes.designador_icao, 'SR20')
  assert.equal(antes.radio_emergencia_icao, 'VHF ELT')
  assert.equal(antes.coletes_salva_vidas_icao, 'L')
  assert.equal(antes.botes_icao, '1 4 AMARELO')
  assert.equal(antes.equipamento_sobrevivencia_icao, 'M')
  assert.equal(antes.performance_nivel_cruzeiro_max_ft, 12000)
  assert.deepEqual({ ...antes.vencimentos[0] }, garmin)
  const jeppesen = registro('JEPPESEN')
  assert.equal((await editar(ctx({ operador: 'Operador Atualizado', radio_emergencia_icao: '', vencimentos: [jeppesen], vencimentos_revisao: antes.vencimentos_revisao }, id))).status, 200)
  const depois = (await detalhe(ctx({}, id))).body.aeronave
  assert.equal(depois.operador, 'OPERADOR ATUALIZADO')
  assert.equal(depois.radio_emergencia_icao, null)
  assert.equal(depois.botes_icao, '1 4 AMARELO')
  assert.notEqual(depois.vencimentos_revisao, antes.vencimentos_revisao)
  assert.deepEqual(depois.vencimentos.map(item => ({ ...item })), [jeppesen])
  assert.equal((await editar(ctx({ performance_nivel_cruzeiro_max_ft: 18000 }, id))).status, 400)
  assert.equal((await editar(ctx({ botes_icao: 'BOTE CONCORRENTE', vencimentos: [], vencimentos_revisao: antes.vencimentos_revisao }, id))).status, 409)
  assert.equal(sql.prepare('SELECT botes_icao FROM aeronave WHERE id = ?').get(id).botes_icao, '1 4 AMARELO')
  assert.equal(sql.prepare('SELECT count(*) total FROM aeronave_vencimentos').get().total, 1)
})

test('rejeita datas inexistentes e não grava aeronave ou perfil parcialmente', async t => {
  const { sql, ctx } = await banco(t)
  const invalida = await criar(ctx({ ...base, performance_velocidade_cruzeiro_kt: 200,
    vencimentos: [{ ...registro('PAINEL'), data_vencimento: '2027-02-30' }],
  }))
  assert.equal(invalida.status, 400)
  assert.equal(sql.prepare('SELECT count(*) total FROM aeronave').get().total, 0)
  assert.equal(sql.prepare('SELECT count(*) total FROM performance_aeronave').get().total, 0)
})
