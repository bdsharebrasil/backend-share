import assert from 'node:assert/strict'
import { test } from 'node:test'
import { portalClienteExtrasRoutes } from '../src/routes/portalClienteExtrasRoutes.ts'
import { bancoPortal, chamarPortal } from './fixtures/portal-cotista.mjs'

test('diário filtra os lançamentos por aeronave e período no banco e restringe acesso ao cotista autenticado', async (t) => {
  const { sqlite, env } = bancoPortal(t)
  sqlite.exec(`
    CREATE TABLE lancamentos_diario_bordo (
      id TEXT, aeronave_id TEXT, numero_voo TEXT, data_registro TEXT, aerodromo_partida TEXT, aerodromo_chegada TEXT,
      trecho TEXT, pic_nome TEXT, sic_nome TEXT, tempo_dep TEXT, tempo_pou TEXT, tempo_voo REAL, tempo_total REAL,
      pousos_total INTEGER, distancia_nm REAL, litros_combustivel_abastecido REAL, voo_emprestado INTEGER,
      cliente_id TEXT, socio_id TEXT, cliente_tomador_emprestimo_id TEXT, socio_tomador_emprestimo_id TEXT
    );
    INSERT INTO lancamentos_diario_bordo (id, aeronave_id, data_registro, cliente_id, voo_emprestado, cliente_tomador_emprestimo_id)
    VALUES
      ('compartilhado', 'air-a', '2024-02-29 23:59:00', 'cliente-b', 0, NULL),
      ('outra-data', 'air-a', '2024-03-01', 'cliente-a', 0, NULL),
      ('outra-aeronave', 'air-b', '2024-02-10', 'cliente-a', 0, NULL),
      ('emprestimo', 'air-b', '2024-02-11', 'cliente-b', 1, 'cliente-a'),
      ('emprestimo-fora-do-mes', 'air-b', '2024-03-01', 'cliente-b', 1, 'cliente-a'),
      ('sem-acesso', 'air-c', '2024-02-15', 'cliente-b', 0, NULL);
  `)
  const periodo = '/api/portal/diario-bordo?de=2024-02-01&ate=2024-02-29'
  const consultar = async (aeronaveId) => {
    const response = await chamarPortal(portalClienteExtrasRoutes, env, `${periodo}&aeronave_id=${aeronaveId}`)
    assert.equal(response.status, 200)
    return response.json()
  }
  const primeira = await consultar('air-a')
  assert.equal(primeira.de, '2024-02-01')
  assert.equal(primeira.ate, '2024-02-29')
  assert.deepEqual(primeira.voos.map(({ id, aeronave_id }) => [id, aeronave_id]), [['compartilhado', 'air-a']])
  assert.deepEqual(primeira.voos_emprestimo, [])

  const segunda = await consultar('air-b')
  assert.deepEqual(segunda.voos.map(({ id }) => id), ['emprestimo', 'outra-aeronave'])
  assert.deepEqual(segunda.voos_emprestimo.map(({ id }) => id), ['emprestimo'])
  assert.deepEqual((await consultar('air-c')).voos, [])
})
