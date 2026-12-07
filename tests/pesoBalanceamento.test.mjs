import test from 'node:test'
import assert from 'node:assert/strict'
import {
  calcularPesoBalanceamento,
  erroConfiguracaoPeso,
  parseEnvelope,
  pontoDentroEnvelope,
  quantidadePassageirosFicha,
  validarPassageirosAgendamento,
} from '../src/lib/pesoBalanceamento.ts'

const config = (envelope = [
  { peso_kg: 1000, cg_estacao: 2 },
  { peso_kg: 1500, cg_estacao: 2 },
  { peso_kg: 1500, cg_estacao: 4 },
  { peso_kg: 1000, cg_estacao: 4 },
]) => ({
  id: 'config-afm', validado: 1, peso_vazio_padrao: 1000, braco_cg_padrao: 3,
  peso_maximo_decolagem: 2000, peso_maximo_pouso: 1900, peso_maximo_sem_combustivel: 1500,
  cg_limite_dianteiro: 2, cg_limite_traseiro: 4, mac_comprimento: 1.2, lemac_distancia: 2, capacidade_combustivel_util: 500,
  envelope_pontos_json: JSON.stringify(envelope), data_ultima_pesagem: '2026-10-01',
  numero_relatorio_pesagem: 'PES-001', responsavel_tecnico: 'Responsável técnico',
})
const input = (overrides = {}) => ({
  numero_passageiros: 1,
  itens_carregamento: [{ descricao: 'Ana', categoria: 'passageiro', peso_kg: 100, braco: 4 }],
  fuel_kg: 200, fuel_litros: 250, fuel_braco: 3,
  consumo_estimado_combustivel_kg: 100,
  ...overrides,
})

test('aceita zero explícito e rejeita quantidade ausente ou inválida', () => {
  assert.equal(quantidadePassageirosFicha(0), 0)
  for (const valor of [null, undefined, '', -1, 1.5, 51]) assert.equal(quantidadePassageirosFicha(valor), null)
})

test('agendamento aceita lista vazia ou parcial e preserva apenas nomes preenchidos', () => {
  assert.deepEqual(validarPassageirosAgendamento([], 3), { ok: true, nomes: [] })
  assert.deepEqual(validarPassageirosAgendamento([' Ana ', '', '   '], 3), { ok: true, nomes: ['Ana'] })
  assert.deepEqual(validarPassageirosAgendamento(['Ana', 'Bia'], 1), { ok: false, error: 'passageiros_quantidade_invalida' })
  assert.deepEqual(validarPassageirosAgendamento(['Ana', 2], 2), { ok: false, error: 'passageiros_nome_invalido' })
  assert.deepEqual(validarPassageirosAgendamento([], 1.5), { ok: false, error: 'numero_passageiros_invalido' })
})

test('point-in-polygon avalia (peso kg, estação), incluindo borda', () => {
  const envelope = parseEnvelope(config().envelope_pontos_json)
  assert.ok(envelope)
  assert.equal(pontoDentroEnvelope(1250, 3, envelope), true)
  assert.equal(pontoDentroEnvelope(1000, 3, envelope), true)
  assert.equal(pontoDentroEnvelope(1600, 3, envelope), false)
  assert.equal(pontoDentroEnvelope(1250, 4.1, envelope), false)
})

test('calcula e valida CG e peso na decolagem e no pouso em estação', () => {
  const result = calcularPesoBalanceamento(config(), input())
  assert.equal(result.ok, true)
  assert.equal(result.resultado.peso_decolagem_kg, 1300)
  assert.equal(result.resultado.peso_pouso_kg, 1200)
  assert.equal(result.resultado.cg_decolagem_estacao, 4000 / 1300)
  assert.equal(result.resultado.cg_pouso_estacao, 3700 / 1200)
  assert.equal(result.resultado.envelope_decolagem_ok, true)
  assert.equal(result.resultado.envelope_pouso_ok, true)
  assert.equal(result.resultado.envelope_zero_combustivel_ok, true)
  assert.equal(result.resultado.cg_zero_combustivel_estacao, 3400 / 1100)
})

test('rejeita separadamente ponto de decolagem ou pouso fora do envelope', () => {
  const envelopeSomentePouso = [
    { peso_kg: 1150, cg_estacao: 2 }, { peso_kg: 1250, cg_estacao: 2 },
    { peso_kg: 1250, cg_estacao: 4 }, { peso_kg: 1150, cg_estacao: 4 },
  ]
  const falhaDecolagem = calcularPesoBalanceamento(config(envelopeSomentePouso), input())
  assert.equal(falhaDecolagem.ok, false)
  assert.equal(falhaDecolagem.error, 'ficha_fora_dos_limites')

  const envelopeSomenteDecolagem = [
    { peso_kg: 1250, cg_estacao: 2 }, { peso_kg: 1400, cg_estacao: 2 },
    { peso_kg: 1400, cg_estacao: 4 }, { peso_kg: 1250, cg_estacao: 4 },
  ]
  const falhaPouso = calcularPesoBalanceamento(config(envelopeSomenteDecolagem), input())
  assert.equal(falhaPouso.ok, false)
  assert.equal(falhaPouso.error, 'ficha_fora_dos_limites')
})

test('bloqueia configuração validada sem envelope geométrico', () => {
  const incompleta = config([])
  assert.equal(erroConfiguracaoPeso(incompleta), 'envelope_peso_nao_configurado')
  assert.equal(parseEnvelope('[]'), null)
})

test('aceita volume de combustível omitido, mas exige categoria de passageiro correspondente', () => {
  assert.equal(calcularPesoBalanceamento(config(), input({ fuel_litros: null })).ok, true)
  const semCategoria = calcularPesoBalanceamento(config(), input({ itens_carregamento: [{ descricao: 'Ana', peso_kg: 100, braco: 4 }] }))
  assert.equal(semCategoria.ok, false)
  assert.equal(semCategoria.error, 'carga_passageiros_incompleta')
})

test('rejeita CG zero combustível fora do envelope mesmo se decolagem e pouso caírem dentro', () => {
  const envelopeSemZfw = [
    { peso_kg: 1150, cg_estacao: 2 }, { peso_kg: 1400, cg_estacao: 2 },
    { peso_kg: 1400, cg_estacao: 4 }, { peso_kg: 1150, cg_estacao: 4 },
  ]
  const result = calcularPesoBalanceamento(config(envelopeSemZfw), input())
  assert.equal(result.ok, false)
  assert.equal(result.error, 'ficha_fora_dos_limites')
})

test('rejeita combustível acima da capacidade técnica cadastrada', () => {
  const result = calcularPesoBalanceamento(config(), input({ fuel_kg: 501 }))
  assert.equal(result.ok, false)
  assert.equal(result.error, 'dados_peso_combustivel_invalidos')
})

test('bloqueia configuração validada sem MAC, LEMAC e limites CG coerentes', () => {
  const incompleta = config()
  delete incompleta.mac_comprimento
  assert.equal(erroConfiguracaoPeso(incompleta), 'limites_cg_nao_configurados')
})

test('inclui o peso quando os nomes estão ausentes ou são parciais', () => {
  const dados = input()
  const resultado = calcularPesoBalanceamento(config(), input({
    numero_passageiros: 2,
    itens_carregamento: [...dados.itens_carregamento, { categoria: 'passageiro', peso_kg: 70, braco: 4 }],
  }))
  assert.equal(resultado.ok, true)
  assert.equal(resultado.itens[1].descricao, 'Passageiro 2')
  assert.equal(resultado.resultado.peso_sem_combustivel_kg, Number(config().peso_vazio_padrao) + 170)
  assert.equal(calcularPesoBalanceamento(config(), input({ numero_passageiros: 2 })).error, 'carga_passageiros_incompleta')
})
