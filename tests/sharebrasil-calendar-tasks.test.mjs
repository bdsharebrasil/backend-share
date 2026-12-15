import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8')

function trecho(antes, depois) {
  const inicio = worker.indexOf(antes)
  assert.notEqual(inicio, -1, `não encontrou início: ${antes}`)
  const fim = worker.indexOf(depois, inicio)
  assert.notEqual(fim, -1, `não encontrou fim: ${depois}`)
  return worker.slice(inicio, fim)
}

test('permissão de tarefas reconhece admin e gestor master em usuarios_funcoes', () => {
  assert.match(worker, /async function isShareTaskManager[\s\S]*?FROM usuarios_funcoes WHERE user_id = \?1[\s\S]*?'admin'[\s\S]*?'gestor_master'/)
  assert.match(worker, /if \(!user \|\| !await isShareTaskManager\(c, user\)\).*permissao_necessaria/)
  assert.match(worker, /\(assigned\.length \|\| body\.publico\)[\s\S]*?isShareTaskManager\(c, user\)/)
  assert.match(worker, /body\.atribuido_para !== undefined[\s\S]*?isShareTaskManager\(c, user\)/)
})

test('lembrete e tarefa usam o mesmo ID existente para resolver notificações', () => {
  const criar = trecho("app.post('/api/sharebrasil/calendario'", "app.put('/api/sharebrasil/calendario/:id'")
  assert.match(criar, /const calendarId = uuid\(\); const taskId = calendarId/)
  assert.match(criar, /INSERT INTO lembretes_calendario \(id, usuario_id, titulo, descricao, data, hora, visibilidade, cor_categoria_id\)/)
  assert.match(criar, /Novo evento no calendário: \$\{body\.titulo\.trim\(\)\} — \$\{dataHoraLembrete\(body\.data, body\.hora \|\| null\)\}/)
  assert.match(worker, /LEFT JOIN lembretes_calendario l ON l\.id = t\.id AND t\.origem = 'CALENDARIO'/)
  assert.match(worker, /l\.data AS lembrete_calendario_data, l\.hora AS lembrete_calendario_hora/)
})

test('edição e exclusão do lembrete verificam sempre o usuario_id do criador', () => {
  const editar = trecho("app.put('/api/sharebrasil/calendario/:id'", "app.delete('/api/sharebrasil/calendario/:id'")
  const excluir = trecho("app.delete('/api/sharebrasil/calendario/:id'", '// ─── Hotéis Share Brasil')
  assert.match(editar, /SELECT id, usuario_id[\s\S]*?WHERE id = \?1 AND usuario_id = \?2/)
  assert.match(editar, /UPDATE lembretes_calendario SET titulo = \?1[\s\S]*?WHERE id = \?7 AND usuario_id = \?8/)
  assert.match(editar, /UPDATE tarefas SET titulo = \?1, descricao = \?2, prazo = \?3, publico = \?4/)
  assert.match(editar, /UPDATE tarefas_notificacoes SET mensagem = \?1, atualizado_em = CURRENT_TIMESTAMP WHERE id_da_tarefa = \?2/)
  assert.match(excluir, /SELECT id FROM lembretes_calendario WHERE id = \?1 AND usuario_id = \?2/)
  assert.match(excluir, /DELETE FROM tarefas_notificacoes WHERE id_da_tarefa = \?1/)
  assert.match(excluir, /DELETE FROM lembretes_calendario WHERE id = \?1 AND usuario_id = \?2/)
  assert.match(excluir, /DELETE FROM tarefas WHERE id = \?1 AND origem = 'CALENDARIO'/)
})
