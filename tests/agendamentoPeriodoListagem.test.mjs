import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { AGENDAMENTO_SOBREPOE_PERIODO_SQL } from '../src/lib/agendamentoPeriodoSql.ts'

const worker = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8')

test('o painel aplica a regra de sobreposição inclusiva entre a viagem e o período solicitado', () => {
  assert.match(worker, /AGENDAMENTO_SOBREPOE_PERIODO_SQL/)
  const banco = new DatabaseSync(':memory:')
  try {
    banco.exec(`
      CREATE TABLE solicitacoes_reserva_voo (
        id TEXT PRIMARY KEY,
        data_agendada TEXT NOT NULL,
        dias_duracao INTEGER,
        excluida_em TEXT
      );
      INSERT INTO solicitacoes_reserva_voo VALUES
        ('cruza-inicio', '2026-06-29', 4, NULL),
        ('anterior', '2026-06-20', 3, NULL),
        ('dentro', '2026-07-03', 2, NULL),
        ('ultimo-dia', '2026-07-07', 1, NULL),
        ('depois', '2026-07-08', 2, NULL),
        ('excluido', '2026-06-30', 5, '2026-06-01 12:00:00'),
        ('duracao-nula', '2026-07-04', NULL, NULL);
    `)
    const encontrados = banco.prepare(`
      SELECT s.id
      FROM solicitacoes_reserva_voo s
      WHERE s.excluida_em IS NULL AND ${AGENDAMENTO_SOBREPOE_PERIODO_SQL}
      ORDER BY s.id
    `).all('2026-07-01', '2026-07-07').map((row) => row.id)

    assert.deepEqual(encontrados, ['cruza-inicio', 'dentro', 'duracao-nula', 'ultimo-dia'])
  } finally {
    banco.close()
  }
})
