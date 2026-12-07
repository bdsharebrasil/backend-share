import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ESTADO_SINCRONIZACAO_REEMBOLSO_SQL, executarSincronizacaoReembolso } from '../src/lib/sincronizacaoReembolsoViagem.ts'

test('preserva a aprovação, audita a falha e retoma sem duplicar o lançamento', async () => {
  const sql = new DatabaseSync(':memory:')
  sql.exec(`
    CREATE TABLE relatorio_despesa_viagem (id TEXT PRIMARY KEY, status TEXT, reembolso_caixa_share INTEGER, socio_id TEXT, cliente_id TEXT, holding_id TEXT);
    CREATE TABLE holdings (id TEXT);
    INSERT INTO relatorio_despesa_viagem VALUES ('relatorio', 'aprovado', 1, NULL, NULL, NULL), ('direto', 'aprovado', 0, NULL, NULL, NULL);
    CREATE TABLE contas_apagar (idempotency_key TEXT PRIMARY KEY);
  `)
  sql.exec(readFileSync(new URL('../migrations/20261206_relatorio_viagem_sincronizacao_reembolso.sql', import.meta.url), 'utf8'))
  const d1 = {
    prepare(query) {
      return { bind: (...args) => ({
        first: async () => sql.prepare(query).get(...args),
        run: async () => sql.prepare(query).run(...args),
      }) }
    },
  }
  const estado = () => sql.prepare(`SELECT status, ${ESTADO_SINCRONIZACAO_REEMBOLSO_SQL} FROM relatorio_despesa_viagem r WHERE id = 'relatorio'`).get()
  const erros = []
  const executar = (origem, callback, id = 'relatorio') => executarSincronizacaoReembolso(d1, id, 'usuario', origem, callback, (erro) => erros.push(erro.message))
  assert.equal(estado().reembolso_sync_status, 'pendente')
  const criarConta = () => sql.prepare('INSERT OR IGNORE INTO contas_apagar VALUES (?)').run('RELATORIO:relatorio:CONTA_PAGAR')
  await executar('aprovacao_publica', async () => {
    criarConta()
    throw new Error('interrompido após lançar')
  })
  assert.equal(estado().status, 'aprovado')
  assert.equal(estado().reembolso_sync_status, 'falhou')
  assert.deepEqual(erros, ['interrompido após lançar'])

  let liberar
  let entrou
  const iniciou = new Promise((resolve) => { entrou = resolve })
  const emCurso = executar('financeiro', async () => {
    entrou()
    await new Promise((resolve) => { liberar = resolve })
    criarConta()
  })
  await iniciou
  assert.equal(estado().reembolso_sync_status, 'processando')
  await executar('aprovacao_interna', () => assert.fail('não deve executar em paralelo'))
  liberar()
  await emCurso
  await executar('financeiro', () => assert.fail('não deve repetir após concluir'))
  await executar('financeiro', () => assert.fail('pagamento direto não gera reembolso'), 'direto')

  assert.equal(estado().reembolso_sync_status, 'concluido')
  assert.equal(sql.prepare('SELECT COUNT(*) AS total FROM contas_apagar').get().total, 1)
  assert.deepEqual(sql.prepare('SELECT origem, status, usuario_id FROM relatorio_viagem_sincronizacao_reembolso ORDER BY id')
    .all().map((row) => ({ ...row })), [
    { origem: 'aprovacao_publica', status: 'falhou', usuario_id: 'usuario' },
    { origem: 'financeiro', status: 'concluido', usuario_id: 'usuario' },
  ])
  sql.close()
})
