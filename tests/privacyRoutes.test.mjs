import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { privacyRoutes } from '../src/routes/privacyRoutes.ts'

const baseUrl = 'https://api.sharebrasil.com'

test('política de privacidade responde HTTP 200 sem login', async () => {
  const response = await privacyRoutes.fetch(new Request(`${baseUrl}/privacidade`))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') || '', /text\/html/i)
  assert.match(await response.text(), /<html lang="pt-BR">/)
})

test('política pública lista apps e dados operacionais, financeiros e de acesso', async () => {
  const response = await privacyRoutes.fetch(new Request(`${baseUrl}/privacidade`))
  const html = await response.text()
  for (const content of [
    'Trip Share',
    'Gestão',
    'Portal do Cliente / Cotistas',
    'demais módulos Share Brasil',
    'login',
    'Voos e escalas',
    'Abastecimento, despesas e comprovantes',
    'Informações financeiras de clientes e cotistas',
    'LGPD',
    'contato@share-brasil.com',
  ]) assert.ok(html.includes(content), `conteúdo ausente: ${content}`)
})

test('rota alternativa também entrega a política sem autenticação e o Worker a monta', async () => {
  const response = await privacyRoutes.fetch(new Request(`${baseUrl}/politica-de-privacidade`))
  assert.equal(response.status, 200)
  const worker = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8')
  assert.match(worker, /import \{ privacyRoutes \} from '\.\/routes\/privacyRoutes'/)
  assert.match(worker, /app\.route\('\/', privacyRoutes\)/)
})
