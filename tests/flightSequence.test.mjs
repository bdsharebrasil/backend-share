import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { nextPortalFlightSequence } from '../src/lib/flightSequence.ts'

const plannedRoutesSource = await readFile(new URL('../src/routes/pernasPlanejadasRoutes.ts', import.meta.url), 'utf8')
const workerSource = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8')

function asD1Database(sqlite) {
  return {
    prepare(sql) {
      let parameters = []
      return {
        bind(...values) {
          parameters = values
          return this
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...parameters) }
        },
        async first() {
          return sqlite.prepare(sql).get(...parameters) ?? null
        },
      }
    },
  }
}

test('reconcilia contador atrasado com reservas raiz de várias aeronaves e aloca números distintos sob concorrência', async () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    sqlite.exec(`
      CREATE TABLE voo_sequencia_cotista (
        cotista_key TEXT PRIMARY KEY,
        ultimo_numero INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE solicitacoes_reserva_voo (
        id TEXT PRIMARY KEY,
        numero_voo TEXT,
        solicitacao_origem_id TEXT,
        aeronave_id TEXT
      );
      INSERT INTO voo_sequencia_cotista VALUES ('cliente:cotista-antigo', 4);
      INSERT INTO solicitacoes_reserva_voo VALUES
        ('raiz-a', 'EBL-0009/26', NULL, 'aeronave-1'),
        ('raiz-b', 'EBL-0104/26', NULL, 'aeronave-2'),
        ('perna-da-mesma-operacao', 'EBL-9999/26', 'raiz-a', 'aeronave-1');
    `)

    const db = asD1Database(sqlite)
    const [primeiro, segundo] = await Promise.all([
      nextPortalFlightSequence(db, 'ebl'),
      nextPortalFlightSequence(db, 'EBL'),
    ])

    assert.deepEqual([primeiro, segundo].sort((a, b) => a - b), [105, 106])
    assert.equal(sqlite.prepare("SELECT ultimo_numero FROM voo_sequencia_cotista WHERE cotista_key = 'codigo:EBL'").get().ultimo_numero, 106)
    assert.equal(sqlite.prepare("SELECT ultimo_numero FROM voo_sequencia_cotista WHERE cotista_key = 'cliente:cotista-antigo'").get().ultimo_numero, 4)
  } finally {
    sqlite.close()
  }
})

test('uma perna agendada na mesma operação herda o número da reserva raiz em vez de consumir outra sequência', () => {
  assert.match(plannedRoutesSource, /\(id, solicitacao_origem_id,[\s\S]*?numero_passageiros, status, piloto_id, copiloto_id, numero_voo, aprovado_por, aprovado_em\)\s*SELECT \?1, id,[\s\S]*?piloto_id, copiloto_id, numero_voo, \?7, CURRENT_TIMESTAMP/)
  assert.match(plannedRoutesSource, /WHERE id = \?8 AND excluida_em IS NULL AND solicitacao_origem_id IS NULL/)
})

test('reservas normais e emprestadas usam a mesma sequência compartilhada por código', () => {
  const inicioNormal = workerSource.indexOf('async function portalFlightSequence')
  const inicioAeronave = workerSource.indexOf('function portalAircraftSuffix', inicioNormal)
  const inicioEmprestado = workerSource.indexOf('async function portalLoanFlightSequence', inicioAeronave)
  const fimEmprestado = workerSource.indexOf("app.get('/api/interno/planos-voo'", inicioEmprestado)
  assert.ok(inicioNormal >= 0 && inicioAeronave > inicioNormal && inicioEmprestado > inicioAeronave && fimEmprestado > inicioEmprestado)

  const normal = workerSource.slice(inicioNormal, inicioAeronave)
  const emprestado = workerSource.slice(inicioEmprestado, fimEmprestado)
  assert.match(normal, /nextPortalFlightSequence\(c\.env\.SHARE_DB, clientCode\)/)
  assert.match(emprestado, /nextPortalFlightSequence\(c\.env\.SHARE_DB, clientCode\)/)
  assert.match(normal, /padStart\(4, '0'\)/)
  assert.match(emprestado, /padStart\(3, '0'\)/)
})
