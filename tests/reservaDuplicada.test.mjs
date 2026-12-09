import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { RESERVA_DUPLICADA_SQL } from '../src/lib/reservaDuplicada.ts'

function banco() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE solicitacoes_reserva_voo (
    id TEXT PRIMARY KEY, solicitacao_origem_id TEXT, cliente_id TEXT, socio_id TEXT,
    aeronave_id TEXT, data_agendada TEXT, dias_duracao INTEGER, status TEXT,
    numero_voo TEXT, excluida_em TEXT
  )`)
  const inserir = (id, raiz, cliente, socio, aeronave, data, dias, status, excluida = null) =>
    db.prepare('INSERT INTO solicitacoes_reserva_voo VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, raiz, cliente, socio, aeronave, data, dias, status, 'TST-001', excluida)
  const buscar = (id = 'nova', aeronave = 'A', cliente = 'C', socio = null, data = '2026-12-09', dias = 1) =>
    db.prepare(RESERVA_DUPLICADA_SQL).get(id, aeronave, cliente, socio, data, dias)
  return { db, inserir, buscar }
}

test('pendente, aprovada, em voo e encerrada impedem outra reserva no mesmo dia', () => {
  for (const status of ['pendente', 'aprovada', 'em_voo', 'encerrada']) {
    const { db, inserir, buscar } = banco()
    inserir('raiz', null, 'C', null, 'A', '2026-12-09', 1, status)
    assert.equal(buscar()?.id, 'raiz')
    assert.equal(buscar('raiz'), undefined)
    assert.equal(buscar('nova','B'), undefined)
    assert.equal(buscar('nova','A','D'), undefined)
    db.close()
  }
})

test('cancelada, reprovada ou excluída não impede nova reserva', () => {
  const { db, inserir, buscar } = banco()
  for (const status of ['cancelada','reprovada','excluida']) inserir(status,null,'C',null,'A','2026-12-09',1,status)
  inserir('soft-delete',null,'C',null,'A','2026-12-09',1,'pendente','2026-12-09')
  assert.equal(buscar(), undefined)
  db.close()
})

test('interseção de dias e perna em data posterior apontam para operação raiz', () => {
  const { db, inserir, buscar } = banco()
  inserir('raiz',null,'C',null,'A','2026-12-08',2,'aprovada')
  inserir('perna','raiz','C',null,'A','2026-12-11',1,'aprovada')
  assert.equal(buscar()?.id,'raiz')
  assert.equal(buscar('nova','A','C',null,'2026-12-10'),undefined)
  assert.equal(buscar('nova','A','C',null,'2026-12-11')?.id,'raiz')
  assert.equal(buscar('raiz','A','C',null,'2026-12-11'),undefined)
  db.close()
})

test('sócio é identificado igualmente no portal e no interno, sem confundir outros sócios', () => {
  const { db, inserir, buscar } = banco()
  inserir('raiz',null,'C','S1','A','2026-12-09',1,'pendente')
  assert.equal(buscar('nova','A',null,'S1')?.id,'raiz')
  assert.equal(buscar('nova','A','C','S2'),undefined)
  assert.equal(buscar(),undefined)
  db.close()
})

test('INSERT condicional impede segunda criação mesmo sem consulta prévia', () => {
  const { db } = banco()
  const sql = `INSERT INTO solicitacoes_reserva_voo (id,cliente_id,aeronave_id,data_agendada,dias_duracao,status)
    SELECT ?, 'C','A','2026-12-09',1,'pendente' WHERE NOT EXISTS (${RESERVA_DUPLICADA_SQL})`
  const inserir = id => db.prepare(sql).run(id,id,'A','C',null,'2026-12-09',1).changes
  assert.equal(inserir('primeira'),1)
  assert.equal(inserir('segunda'),0)
  db.close()
})

test('criação interna, portal, aprovação e edição aplicam guarda SQL sem modificar rota de pernas', () => {
  const worker = readFileSync(new URL('../src/worker.ts',import.meta.url),'utf8')
  const portal = readFileSync(new URL('../src/routes/portalRoutes.ts',import.meta.url),'utf8')
  const pernas = readFileSync(new URL('../src/routes/pernasPlanejadasRoutes.ts',import.meta.url),'utf8')
  assert.equal((worker.match(/NOT EXISTS \(\$\{RESERVA_DUPLICADA_SQL\}\)/g)||[]).length,3)
  assert.match(portal,/NOT EXISTS \(\$\{RESERVA_DUPLICADA_SQL\}\)/)
  assert.doesNotMatch(pernas,/RESERVA_DUPLICADA_SQL/)
})
