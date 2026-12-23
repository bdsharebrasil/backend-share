import assert from 'node:assert/strict'
import test from 'node:test'
import { timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { carregarVoosRastreio, rastreioRoutes } from '../src/routes/rastreioRoutes.ts'

function criarBanco() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE solicitacoes_reserva_voo (
      id TEXT, numero_voo TEXT, status TEXT, excluida_em TEXT, status_antes_exclusao TEXT,
      solicitacao_origem_id TEXT, aeronave_id TEXT, origem TEXT, destino TEXT, data_agendada TEXT,
      horario_previsto_agendamento TEXT, dias_duracao INTEGER, socio_id TEXT, cliente_id TEXT,
      piloto_id TEXT, copiloto_id TEXT, criado_em TEXT
    );
    CREATE TABLE aeronave (id TEXT, matricula_registro TEXT, modelo TEXT, status TEXT);
    CREATE TABLE hold_socios (id TEXT, nome TEXT);
    CREATE TABLE cliente (id TEXT, razao_social TEXT);
    CREATE TABLE tripulacao (id TEXT, nome_completo TEXT);
    CREATE TABLE tripulacao_freelancer (id TEXT, nome_completo TEXT);
    INSERT INTO aeronave VALUES ('a-ptwsr', 'PT-WSR', 'SENECA V - PA-34-220T', 'ativa');
  `)
  const db = {
    prepare(sql) {
      const criar = (args = []) => ({
        bind: (...params) => criar(params),
        all: async () => ({ results: sqlite.prepare(sql).all(...args), success: true }),
        first: async () => sqlite.prepare(sql).get(...args) || null,
        run: async () => ({ results: [], success: true, meta: sqlite.prepare(sql).run(...args) }),
      })
      return criar()
    },
    async batch(statements) { return Promise.all(statements.map(statement => statement.all())) },
  }
  return { db, sqlite }
}

test('a aeronave PT-WSR aparece com posição ADS-B mesmo com solicitação pendente', async () => {
  const { db, sqlite } = criarBanco()
  sqlite.exec("INSERT INTO solicitacoes_reserva_voo (id, status, aeronave_id, data_agendada, dias_duracao) VALUES ('pedido-pendente', 'pendente', 'a-ptwsr', date('now'), 1)")
  const fetchAnterior = globalThis.fetch
  const igualdadeAnterior = crypto.subtle.timingSafeEqual
  crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b))
  globalThis.fetch = async url => String(url).includes('/v2/reg/')
    ? Response.json({ ac: [{ hex: 'E4A733', flight: 'PTWSR ', lat: -15.58, lon: -56.09, alt_baro: 8500, gs: 145, track: 90, seen_pos: 3 }] })
    : Response.json({ ac: [] })
  const env = {
    SHARE_DB: db,
    INTERNAL_TOKEN: 'teste-rastreio',
    ADSB_PROVIDER: 'adsb_lol',
    RATE_LIMITER: { idFromName: () => 'rastreio', get: () => ({ fetch: async () => Response.json({ allowed: true }) }) },
  }
  try {
    const [voo] = await carregarVoosRastreio(env)
    assert.equal(voo.id, 'adsb:a-ptwsr')
    assert.equal(voo.sem_agendamento, true)
    assert.equal(voo.aeronave_id, 'a-ptwsr')
    assert.equal(voo.matricula_registro, 'PT-WSR')
    assert.equal(voo.modelo, 'SENECA V - PA-34-220T')
    assert.equal(voo.rastreio.hex, 'E4A733')
    assert.equal(voo.rastreio_status, 'ao_vivo')
    assert.deepEqual(voo.pernas, [])

    const resposta = await rastreioRoutes.request('/api/interno/voos-em-operacao', {
      headers: { 'x-internal-token': 'teste-rastreio' },
    }, env)
    assert.equal(resposta.status, 200)
    const painel = await resposta.json()
    assert.equal(painel.voos.length, 1)
    assert.equal(painel.voos[0].matricula_registro, 'PT-WSR')
    assert.equal(painel.voos[0].sem_agendamento, true)
  } finally {
    globalThis.fetch = fetchAnterior
    crypto.subtle.timingSafeEqual = igualdadeAnterior
    sqlite.close()
  }
})

test('aeronave com agendamento aprovado e sinal atrasado no voo aparece pelo radar da frota', async () => {
  const { db, sqlite } = criarBanco()
  sqlite.exec("INSERT INTO aeronave VALUES ('a-ptalt', 'PT-ALT', 'SENECA V - PA-34-220T', 'ativa')")
  sqlite.exec("INSERT INTO solicitacoes_reserva_voo (id, status, aeronave_id, data_agendada, dias_duracao, criado_em) VALUES ('aprovada-hoje', 'aprovada', 'a-ptalt', date('now'), 1, datetime('now'))")
  const fetchAnterior = globalThis.fetch
  const igualdadeAnterior = crypto.subtle.timingSafeEqual
  crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b))
  globalThis.fetch = async url => String(url).includes('/v2/reg/')
    ? Response.json({ ac: [{ hex: 'E4A735', flight: 'PTALT ', lat: -15.58, lon: -56.09, alt_baro: 8500, gs: 145, track: 90, seen_pos: 45 }] })
    : Response.json({ ac: [] })
  const env = {
    SHARE_DB: db,
    INTERNAL_TOKEN: 'teste-rastreio',
    ADSB_PROVIDER: 'adsb_lol',
    RATE_LIMITER: { idFromName: () => 'rastreio', get: () => ({ fetch: async () => Response.json({ allowed: true }) }) },
  }
  try {
    const voos = await carregarVoosRastreio(env)
    const semAgendamento = voos.filter(voo => voo.sem_agendamento && voo.matricula_registro === 'PT-ALT')
    assert.equal(semAgendamento.length, 1, 'a aeronave com sinal atrasado aparece mesmo com agendamento aprovado hoje')
    assert.equal(semAgendamento[0].rastreio_status, 'atrasado')
    assert.ok(semAgendamento[0].rastreio.visto_ha_s >= 31 && semAgendamento[0].rastreio.visto_ha_s <= 120, `idade do sinal: ${semAgendamento[0].rastreio.visto_ha_s}`)
    const resposta = await rastreioRoutes.request('/api/interno/voos-em-operacao', {
      headers: { 'x-internal-token': 'teste-rastreio' },
    }, env)
    assert.equal(resposta.status, 200)
    const painel = await resposta.json()
    assert.ok(painel.voos.some(voo => voo.sem_agendamento && voo.matricula_registro === 'PT-ALT'), 'o painel inclui a aeronave sem agendamento')
  } finally {
    globalThis.fetch = fetchAnterior
    crypto.subtle.timingSafeEqual = igualdadeAnterior
    sqlite.close()
  }
})
