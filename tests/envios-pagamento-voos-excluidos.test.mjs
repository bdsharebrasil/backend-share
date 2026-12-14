import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'

const fonte = readFileSync(new URL('../src/financeiro/enviosPagamentoRoutes.ts', import.meta.url), 'utf8')
const sql = fonte.match(/read\(`(WITH voos_validos AS \([\s\S]*?ORDER BY date\(s.data_agendada\) DESC, s.numero_voo)`\)/)?.[1]

test('seletor ignora excluídos e pernas inválidas, mantém encerrados e identifica operação raiz', () => {
  assert.ok(sql)
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE solicitacoes_reserva_voo (
    id TEXT PRIMARY KEY, solicitacao_origem_id TEXT, numero_voo TEXT,
    aeronave_id TEXT, cliente_id TEXT, socio_id TEXT, data_agendada TEXT,
    origem TEXT, destino TEXT, status TEXT, excluida_em TEXT
  );
  CREATE TABLE relatorio_despesa_viagem (
    numero_voo TEXT, aeronave_id TEXT, cliente_id TEXT, socio_id TEXT, status TEXT
  )`)
  const inserir = (id, raiz, numero, data, status, excluida = null, titular = 'C') =>
    db.prepare('INSERT INTO solicitacoes_reserva_voo VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)')
      .run(id, raiz, numero, 'A', titular, data, 'SBGR', 'SBRJ', status, excluida)
  inserir('excluida', null, 'EX-001', '2026-12-01', 'excluida')
  inserir('filha', 'excluida', 'EX-001', '2026-12-09', 'aprovada')
  inserir('soft', null, 'EX-002', '2026-12-02', 'aprovada', '2026-12-03')
  inserir('cancelada', null, 'CAN-001', '2026-12-02', 'cancelada')
  inserir('reprovada', null, 'REP-001', '2026-12-02', 'reprovada')
  inserir('raiz', null, 'OK-001', '2026-12-01', 'encerrada')
  inserir('perna-valida', 'raiz', 'OK-001', '2026-12-02', 'concluida', null, 'OUTRO')
  inserir('perna-excluida', 'raiz', 'OK-001', '2026-12-09', 'aprovada', '2026-12-09')
  inserir('outra-raiz-excluida', null, 'OK-001', '2026-12-10', 'excluida')
  inserir('raiz-ativa', null, 'OK-002', '2026-12-03', 'aprovada')
  inserir('sem-numero', null, null, '2026-12-10', 'pendente')
  const rows = db.prepare(sql).all()
  assert.deepEqual(rows.map(r => r.numero_voo), ['OK-002','OK-001'])
  assert.equal(rows[1].ultima_data, '2026-12-02')
  assert.equal(rows[1].solicitacao_relatorio_id, 'raiz')
  assert.equal(rows[1].cliente_id, 'C')
  db.close()
})

test('vínculo financeiro novo rejeita operação excluída', () => {
  const agente = readFileSync(new URL('../src/financeiro/paymentAgents.ts', import.meta.url), 'utf8')
  assert.match(agente, /s\.solicitacao_origem_id IS NULL\s+AND s\.excluida_em IS NULL AND lower/)
})
