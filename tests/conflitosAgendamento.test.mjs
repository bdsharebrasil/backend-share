import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { CONFLITO_RESERVA_SQL, parametrosReserva } from '../src/lib/conflitosAgendamento.ts'
import { remarcarHorarioAgendamento } from '../src/lib/schedule.ts'

const data = '2026-12-03'
const reserva = { operacaoId: 'nova', aeronaveId: 'NOVA', pilotoId: 'PIC2', copilotoId: null, data, dias: 1, horario: data + 'T12:00:00Z' }

test('reserva a aeronave por dia e cruza funções de piloto e copiloto pelo intervalo da escala', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE solicitacoes_reserva_voo (id TEXT, numero_voo TEXT, solicitacao_origem_id TEXT, aeronave_id TEXT,
      piloto_id TEXT, copiloto_id TEXT, status TEXT, data_agendada TEXT, dias_duracao INTEGER, horario_previsto_agendamento TEXT, excluida_em TEXT);
      CREATE TABLE jornadas_voo (id TEXT, solicitacao_id TEXT, tripulante_id TEXT, jornada_principal_id TEXT, horario_corte TEXT, status TEXT);
      CREATE TABLE pernas_jornada_voo (id TEXT, jornada_id TEXT, horario_corte TEXT);
      INSERT INTO solicitacoes_reserva_voo VALUES ('outra','001',NULL,'PT-UMA','PIC1','SIC1','aprovada','2026-12-03',1,'2026-12-03T12:00:00Z',NULL);
      INSERT INTO solicitacoes_reserva_voo VALUES ('nova',NULL,NULL,'PT-UMA','PIC2',NULL,'pendente','2026-12-03',1,NULL,NULL)`)
    const conflito = (dados) => db.prepare(CONFLITO_RESERVA_SQL).get(...parametrosReserva({ ...reserva, ...dados }))?.id
    assert.equal(conflito({ aeronaveId: 'PT-UMA', horario: data + 'T22:00:00Z' }), 'outra')
    assert.equal(conflito({ pilotoId: 'SIC1' }), 'outra')
    assert.equal(conflito({ copilotoId: 'PIC1', horario: data + 'T16:00:00Z' }), undefined)
    assert.equal(conflito({ copilotoId: 'PIC1', horario: null }), 'outra')
    assert.equal(conflito({ operacaoId: 'outra', aeronaveId: 'PT-UMA', pilotoId: 'SIC1' }), undefined)

    const aprovar = db.prepare(`UPDATE solicitacoes_reserva_voo SET status = 'aprovada'
      WHERE id = ? AND NOT EXISTS (${CONFLITO_RESERVA_SQL})`)
    assert.equal(aprovar.run('nova', ...parametrosReserva({ ...reserva, aeronaveId: 'PT-UMA' })).changes, 0)
    db.exec("UPDATE solicitacoes_reserva_voo SET status = 'cancelada' WHERE id = 'outra'")
    assert.equal(aprovar.run('nova', ...parametrosReserva({ ...reserva, aeronaveId: 'PT-UMA' })).changes, 1)
  } finally { db.close() }
})

test('tripulante de operação aberta fica liberado 45 minutos após o COR real, mesmo em reserva de vários dias', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE solicitacoes_reserva_voo (id TEXT, numero_voo TEXT, solicitacao_origem_id TEXT, aeronave_id TEXT,
      piloto_id TEXT, copiloto_id TEXT, status TEXT, data_agendada TEXT, dias_duracao INTEGER, horario_previsto_agendamento TEXT, excluida_em TEXT);
      CREATE TABLE jornadas_voo (id TEXT, solicitacao_id TEXT, tripulante_id TEXT, jornada_principal_id TEXT, horario_corte TEXT, status TEXT);
      CREATE TABLE pernas_jornada_voo (id TEXT, jornada_id TEXT, horario_corte TEXT);
      INSERT INTO solicitacoes_reserva_voo VALUES ('operacao','V-100',NULL,'PT-100','PIC1',NULL,'em_solo','2026-12-03',5,'2026-12-03T12:00:00Z',NULL);
      INSERT INTO jornadas_voo VALUES ('j1','operacao','PIC1',NULL,'2026-12-03T13:00:00Z','encerrada');`)
    const conflito = (horario) => db.prepare(CONFLITO_RESERVA_SQL)
      .get(...parametrosReserva({ ...reserva, pilotoId: 'PIC1', horario }))?.id

    assert.equal(conflito('2026-12-03T14:44:00Z'), 'operacao', 'antes dos 45 min, inclui 60 min de apresentação no conflito')
    assert.equal(conflito('2026-12-03T14:45:00Z'), undefined, 'no instante de liberação (COR + 45 min), a tripulação fica disponível')
  } finally { db.close() }
})

test('jornada aberta posterior impede aplicar a liberação de um COR anterior', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE solicitacoes_reserva_voo (id TEXT, numero_voo TEXT, solicitacao_origem_id TEXT, aeronave_id TEXT,
      piloto_id TEXT, copiloto_id TEXT, status TEXT, data_agendada TEXT, dias_duracao INTEGER, horario_previsto_agendamento TEXT, excluida_em TEXT);
      CREATE TABLE jornadas_voo (id TEXT, solicitacao_id TEXT, tripulante_id TEXT, jornada_principal_id TEXT, horario_corte TEXT, status TEXT);
      CREATE TABLE pernas_jornada_voo (id TEXT, jornada_id TEXT, horario_corte TEXT);
      INSERT INTO solicitacoes_reserva_voo VALUES ('operacao','V-100',NULL,'PT-100','PIC1',NULL,'em_solo','2026-12-03',5,'2026-12-03T12:00:00Z',NULL);
      INSERT INTO jornadas_voo VALUES
        ('j1','operacao','PIC1',NULL,'2026-12-03T13:00:00Z','encerrada'),
        ('j2','operacao','PIC1',NULL,NULL,'em_solo');`)
    const conflito = db.prepare(CONFLITO_RESERVA_SQL)
      .get(...parametrosReserva({ ...reserva, pilotoId: 'PIC1', horario: '2026-12-03T18:00:00Z' }))?.id
    assert.equal(conflito, 'operacao')
  } finally { db.close() }
})

test('remarca a data mantendo a hora prevista e a virada do dia em UTC', () => {
  assert.equal(remarcarHorarioAgendamento('2026-12-02', '2026-12-03', '2026-12-03T01:15:00Z'), '2026-12-04T01:15:00.000Z')
  assert.equal(remarcarHorarioAgendamento('2026-12-02', '2026-13-03', '21:15'), null)
})
