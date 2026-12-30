import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const worker = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8')
const start = worker.indexOf("app.patch('/api/interno/agendamento/:id'")
const end = worker.indexOf("app.post('/api/interno/solicitacoes/:id/aprovar'", start)
const route = worker.slice(start, end)

test('PATCH de agendamento atualiza somente campos enviados', () => {
  assert.notEqual(start, -1)
  assert.match(route, /const has = \(key: string\) => Object\.prototype\.hasOwnProperty\.call\(body, key\)/)
  assert.match(route, /if \(has\('piloto_id'\)\) set\('piloto_id', pilotoId\)/)
  assert.match(route, /if \(has\('copiloto_id'\)\) set\('copiloto_id', copilotoId\)/)
  assert.match(route, /SET \$\{updates\.join\(', '\)\}\s+WHERE id = \?/)
  assert.doesNotMatch(route, /SET aeronave_id = \?, origem = \?, destino = \?, data_agendada = \?, horario_previsto_agendamento = \?, dias_duracao = \?, numero_passageiros = \?, passageiros_json = \?, piloto_id = \?, copiloto_id = \?, observacoes = \?/)
})

test('edição da tripulação não valida nem regrava nomes/quantidade de passageiros', () => {
  assert.match(route, /if \(has\('passageiros'\)\)/)
  assert.match(route, /if \(has\('numero_passageiros'\)\)/)
  assert.match(route, /validarElegibilidadeComandante\(c,piloto,aeronaveId,dataFim\)/)
  assert.doesNotMatch(route, /validarElegibilidadeComandante\(c,\s*copiloto/)
  assert.match(route, /copilotoId && !copiloto/)
  assert.match(route, /pilotoId === copilotoId/)
})

test('editar a data de agendamento aprovado propaga para jornadas e pernas ainda não iniciadas', () => {
  assert.match(route, /const operacaoId = atual\.solicitacao_origem_id \|\| id/)
  assert.match(route, /const operacaoIniciada = await db\.prepare/)
  assert.match(route, /p\.horario_ac IS NOT NULL OR p\.horario_dep IS NOT NULL/)
  assert.match(route, /agendamento_em_operacao/)
  assert.match(route, /UPDATE jornadas_voo/)
  assert.match(route, /SET data = \?1, aeronave_id = \?2/)
  assert.match(route, /UPDATE pernas_jornada_voo/)
  assert.match(route, /horario_programado = COALESCE/)
  assert.match(route, /WHERE id = \?4/)
})
