import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('consulta de jornada conserva a equipe de cada grupo histórico e da jornada atual', () => {
  const arquivo = readFileSync(new URL('../src/routes/jornadasRoutes.ts', import.meta.url), 'utf8')
  const rota = arquivo.split("jornadasRoutes.get('/api/interno/agendamento/:id/jornada'")[1].split("jornadasRoutes.get('/api/interno/jornadas/:id/limites'")[0]
  assert.match(rota, /LEFT JOIN tripulacao_freelancer/)
  assert.match(rota, /tripulante_nome: j\.tripulante_nome/)
  assert.match(rota, /equipe_registrada: equipeRegistrada\(grupo\.registros\)/)
  assert.match(rota, /equipe_registrada: equipeRegistrada\(doVoo\)/)
})
