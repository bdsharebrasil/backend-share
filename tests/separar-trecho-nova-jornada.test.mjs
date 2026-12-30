import test from 'node:test'
import assert from 'node:assert/strict'
import { planejamentoFixture } from './fixtures/planejamentoVooDb.mjs'

const J1 = 'defa1cf1-6043-4aa9-8245-9f6cf7def701'
const P1 = '00b98947-8c1e-4077-b44f-d444fb39e962'
const rota = `/api/interno/jornadas/${J1}/pernas/trecho-2/nova-jornada`

// Dois trechos na jornada 1 de 26/12: o segundo é, na verdade, de 30/12.
async function setup(t, { diaTrecho2 = '2026-12-26', confirmado = 0, fechado = 0 } = {}) {
  const original = globalThis.fetch
  globalThis.fetch = async () => Response.json({ id: 'gestor-teste' })
  t.after(() => { globalThis.fetch = original })
  const f = await planejamentoFixture()
  t.after(() => f.sqlite.close())
  f.sqlite.exec(`
    ALTER TABLE jornadas_voo ADD COLUMN nivel_alerta TEXT;
    DROP TABLE lancamentos_diario_bordo;
    CREATE TABLE cliente (id TEXT PRIMARY KEY); CREATE TABLE holdings (id TEXT PRIMARY KEY); CREATE TABLE hold_socios (id TEXT PRIMARY KEY);
    CREATE TABLE diario_mes (id TEXT PRIMARY KEY, aeronave_id TEXT, ano INTEGER, mes INTEGER, fechado INTEGER DEFAULT 0,
      celula_anterior_ttotal REAL DEFAULT 0, celula_atual_ttotal REAL DEFAULT 0, celula_prox_revisao_ttotal REAL DEFAULT 0,
      celula_disponivel_ttotal REAL DEFAULT 0, horimetro_inicio REAL DEFAULT 0, horimetro_final REAL DEFAULT 0, horimetro_ativo REAL DEFAULT 0,
      aerodromo_base TEXT, tarifa_diaria REAL, consumo_combustivel TEXT, tem_tarifa_diaria INTEGER, celula_atual_tvoo REAL DEFAULT 0,
      celula_disponivel_tvoo REAL DEFAULT 0, celula_anterior_tvoo REAL DEFAULT 0, celula_prox_revisao_tvoo REAL DEFAULT 0, modo_celula TEXT);
    CREATE TABLE lancamentos_diario_bordo (id TEXT PRIMARY KEY, diario_mes_id TEXT, numero_sequencial INTEGER, aeronave_id TEXT,
      numero_voo TEXT, jornada_id TEXT, cliente_id TEXT, holding_id TEXT, socio_id TEXT, data_registro TEXT, aerodromo_partida TEXT,
      aerodromo_chegada TEXT, trecho TEXT, pic_canac TEXT, pic_nome TEXT, sic_canac TEXT, sic_nome TEXT, tripulacao_checkin_hora TEXT,
      tempo_ac TEXT, tempo_dep TEXT, tempo_pou TEXT, tempo_cor TEXT, tempo_voo REAL, tempo_total REAL, tempo_ifr REAL DEFAULT 0,
      horas_diurnas REAL, horas_noturnas REAL, pousos_total INTEGER, passageiros INTEGER, natureza_voo TEXT, consumo_combustivel_voo REAL,
      consumo_combustivel_total REAL, confirmado INTEGER DEFAULT 0, assinado_pic TEXT, data_assinatura TEXT, criado_por TEXT, celula REAL, celula_tvoo REAL);
    INSERT INTO aeronave VALUES ('a1', 100);
    INSERT INTO diario_mes (id, aeronave_id, ano, mes, fechado) VALUES ('dez', 'a1', 2026, 12, ${fechado});
    INSERT INTO lancamentos_diario_bordo (id, diario_mes_id, numero_sequencial, aeronave_id, jornada_id, data_registro, tempo_voo, confirmado)
      VALUES ('trecho-2', 'dez', 2, 'a1', '${J1}', '${diaTrecho2}', 0.72, ${confirmado});
    UPDATE jornadas_voo SET data = '2026-12-26', aeronave_id = 'a1', status = 'em_solo', minutos_jornada = NULL,
      horario_apresentacao = '2026-12-26T12:40:00.000Z', horario_acionamento = '2026-12-26T13:10:00.000Z';
    INSERT INTO jornadas_voo (id, solicitacao_id, aeronave_id, data, horario_apresentacao, horario_acionamento, tripulante_id, funcao_tripulante,
      jornada_principal_id, status, minutos_pos_corte, numero_jornada)
      VALUES ('j1-sic', 'solicitacao-teste', 'a1', '2026-12-26', '2026-12-26T12:40:00.000Z', '2026-12-26T13:10:00.000Z', 'p2', 'SIC', '${J1}', 'em_solo', 30, 1);
    UPDATE pernas_jornada_voo SET origem = 'SIAQ', destino = 'SW1V', horario_ac = '2026-12-26T13:10:00.000Z', horario_dep = '2026-12-26T13:17:00.000Z',
      horario_pouso = '2026-12-26T13:58:00.000Z', horario_corte = '2026-12-26T14:02:00.000Z', status = 'cortado' WHERE id = '${P1}';
    INSERT INTO solicitacoes_reserva_voo (id, status, solicitacao_origem_id, data_agendada, horario_previsto_agendamento, aeronave_id)
      VALUES ('trecho-2', 'em_solo', 'solicitacao-teste', '${diaTrecho2}', '${diaTrecho2}T12:30:00.000Z', 'a1');
    INSERT INTO pernas_jornada_voo (id, jornada_id, numero, origem, destino, horario_ac, horario_dep, horario_pouso, horario_corte, passageiros, status, lancamento_diario_id)
      VALUES ('trecho-2', '${J1}', 2, 'SW1V', 'SIAQ', '${diaTrecho2}T12:25:00.000Z', '${diaTrecho2}T12:32:00.000Z', '${diaTrecho2}T13:15:00.000Z',
        '${diaTrecho2}T13:20:00.000Z', 1, 'cortado', 'trecho-2');
  `)
  const um = (sql, ...v) => f.sqlite.prepare(sql).get(...v)
  return { ...f, um }
}
const semMudanca = um => {
  assert.equal(um('SELECT COUNT(*) n FROM jornadas_voo').n, 2)
  assert.equal(um("SELECT jornada_id FROM pernas_jornada_voo WHERE id = 'trecho-2'").jornada_id, J1)
  assert.equal(um('SELECT status FROM jornadas_voo WHERE id = ?', J1).status, 'em_solo')
}

test('encerra a jornada de 26/12 e abre a do dia 30/12 com o segundo trecho', async t => {
  const { um, request } = await setup(t)
  const r = await request('POST', rota, { data: '2026-12-30' })
  const body = await r.json()
  assert.equal(r.status, 201, JSON.stringify(body))
  assert.equal(body.numero_jornada, 2)
  assert.equal(body.diario_bordo.status, 'rascunho', JSON.stringify(body.diario_bordo))

  for (const id of [J1, 'j1-sic']) {
    const antiga = um('SELECT * FROM jornadas_voo WHERE id = ?', id)
    assert.equal(antiga.status, 'encerrada')
    assert.equal(antiga.data, '2026-12-26')
    assert.equal(antiga.horario_corte, '2026-12-26T14:02:00.000Z')
    assert.equal(antiga.minutos_jornada, 112) // 12:40 a 14:02, mais 30 min
  }
  const nova = um('SELECT * FROM jornadas_voo WHERE id = ?', body.jornada_id)
  assert.equal(nova.data, '2026-12-30')
  assert.equal(nova.status, 'em_solo')
  assert.equal(nova.horario_apresentacao, '2026-12-30T11:55:00.000Z')
  assert.equal(nova.tripulante_id, 'p1')
  const sic = um('SELECT * FROM jornadas_voo WHERE jornada_principal_id = ?', body.jornada_id)
  assert.equal(sic.tripulante_id, 'p2')

  const trecho = um("SELECT * FROM pernas_jornada_voo WHERE id = 'trecho-2'")
  assert.equal(trecho.jornada_id, body.jornada_id)
  assert.equal(trecho.numero, 1)
  assert.equal(trecho.horario_dep, '2026-12-30T12:32:00.000Z')
  assert.equal(trecho.horario_corte, '2026-12-30T13:20:00.000Z')
  const agenda = um("SELECT * FROM solicitacoes_reserva_voo WHERE id = 'trecho-2'")
  assert.equal(agenda.data_agendada, '2026-12-30')
  assert.equal(agenda.horario_previsto_agendamento, '2026-12-30T12:30:00.000Z')
  assert.equal(agenda.status, 'em_solo')
  const diario = um("SELECT * FROM lancamentos_diario_bordo WHERE id = 'trecho-2'")
  assert.equal(diario.data_registro, '2026-12-30')
  assert.equal(diario.jornada_id, body.jornada_id)
  assert.equal(diario.tempo_voo, 0.72) // horas voadas não mudam

  // A nova jornada encerra pelo caminho normal.
  const fim = await request('PATCH', `/api/interno/jornadas/${body.jornada_id}`, { status: 'encerrada', horario_pouso: trecho.horario_pouso, horario_corte: trecho.horario_corte })
  assert.equal(fim.status, 200, await fim.clone().text())
  assert.equal(um("SELECT status FROM solicitacoes_reserva_voo WHERE id = 'trecho-2'").status, 'concluida')
  assert.equal(um("SELECT COUNT(*) n FROM jornadas_voo WHERE status <> 'encerrada'").n, 0)
})

test('data já corrigida no trecho: a jornada não encerrava por passar de 24 h e a separação resolve', async t => {
  const { um, request } = await setup(t, { diaTrecho2: '2026-12-30', confirmado: 1 })
  const travada = await request('PATCH', `/api/interno/jornadas/${J1}`, { status: 'encerrada', horario_pouso: '2026-12-30T13:15:00Z', horario_corte: '2026-12-30T13:20:00Z' })
  assert.equal(travada.status, 409)
  assert.equal((await travada.json()).error, 'jornada_impossivel')
  const r = await request('POST', rota, { data: '2026-12-30' })
  assert.equal(r.status, 201, await r.clone().text())
  assert.equal(um('SELECT status FROM jornadas_voo WHERE id = ?', J1).status, 'encerrada')
  assert.equal(um("SELECT confirmado FROM lancamentos_diario_bordo WHERE id = 'trecho-2'").confirmado, 1)
})

test('recusas não alteram nada', async t => {
  const casos = [
    [{}, { data: '2026-12-26' }, 409, 'nova_jornada_antes_do_corte'],
    [{}, { data: '2026-02-31' }, 400, 'data_invalida'],
    [{}, {}, 400, 'data_invalida'],
    [{}, { data: '2027-01-02' }, 409, 'diario_outra_competencia'],
    [{ confirmado: 1 }, { data: '2026-12-30' }, 409, 'diario_ja_assinado'],
    [{ fechado: 1 }, { data: '2026-12-30' }, 409, 'diario_mes_fechado'],
  ]
  for (const [opcoes, body, status, erro] of casos) {
    await t.test(erro, async t2 => {
      const { um, request } = await setup(t2, opcoes)
      const r = await request('POST', rota, body)
      assert.equal(r.status, status)
      assert.equal((await r.json()).error, erro)
      semMudanca(um)
    })
  }
})

test('primeiro trecho não separa e repetir o pedido não cria outra jornada', async t => {
  const { um, request } = await setup(t)
  assert.equal((await request('POST', rota.replace('trecho-2', P1), { data: '2026-12-30' })).status, 409)
  semMudanca(um)
  assert.equal((await request('POST', rota, { data: '2026-12-30' })).status, 201)
  assert.equal((await request('POST', rota, { data: '2026-12-30' })).status, 404)
  assert.equal(um('SELECT COUNT(*) n FROM jornadas_voo').n, 4)
})

test('falha no meio da gravação desfaz tudo', async t => {
  const { sqlite, um, request } = await setup(t)
  sqlite.exec("CREATE TRIGGER falhar BEFORE UPDATE OF status ON jornadas_voo WHEN NEW.status = 'encerrada' BEGIN SELECT RAISE(ABORT, 'falha simulada'); END")
  assert.equal((await request('POST', rota, { data: '2026-12-30' })).status, 500)
  semMudanca(um)
  assert.equal(um("SELECT data_agendada FROM solicitacoes_reserva_voo WHERE id = 'trecho-2'").data_agendada, '2026-12-26')
})

test('editar o dia do trecho também atualiza o agendamento vinculado', async t => {
  const { um, request } = await setup(t)
  const r = await request('PATCH', `/api/interno/jornadas/${J1}/pernas/trecho-2`, { horario_ac: '2026-12-30T12:25:00Z',
    horario_dep: '2026-12-30T12:32:00Z', horario_pouso: '2026-12-30T13:15:00Z', horario_corte: '2026-12-30T13:20:00Z' })
  assert.equal(r.status, 200, await r.clone().text())
  assert.equal(um("SELECT data_agendada FROM solicitacoes_reserva_voo WHERE id = 'trecho-2'").data_agendada, '2026-12-30')
})
