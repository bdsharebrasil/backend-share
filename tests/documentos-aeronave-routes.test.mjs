import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { ctmRoutes } from '../src/routes/ctmRoutes.ts'

function ambiente(t) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE aeronave (id TEXT PRIMARY KEY, matricula_registro TEXT);
    INSERT INTO aeronave VALUES ('a', 'PT-AAA');
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY, departamento TEXT, tipo_user TEXT, status TEXT);
    INSERT INTO user_profiles VALUES ('u', 'CTM', 'CTM', 'ATIVO');
    CREATE TABLE documentos_aeronave (
      id TEXT PRIMARY KEY, nome TEXT, descricao TEXT, caminho_arquivo TEXT, tipo_arquivo TEXT,
      tamanho_arquivo INTEGER, enviado_por TEXT, aeronave_id TEXT, tipo_documento TEXT,
      data_validade TEXT, dias_alerta INTEGER, criado_em TEXT DEFAULT CURRENT_TIMESTAMP,
      atualizado_em TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE ctm_historico (
      id INTEGER PRIMARY KEY AUTOINCREMENT, modulo TEXT, registro_id TEXT, aeronave_id TEXT,
      versao INTEGER, acao TEXT, autor TEXT, anterior TEXT
    );
  `)
  const prepare = (sql, args = []) => ({
    bind(...values) { return prepare(sql, values) },
    async first() { return sqlite.prepare(sql).get(...args) || null },
    async all() { return { results: sqlite.prepare(sql).all(...args) } },
    async run() { return { meta: sqlite.prepare(sql).run(...args) } },
  })
  const objetos = new Map()
  const env = {
    SHARE_DB: {
      prepare,
      async batch(statements) { for (const statement of statements) await statement.run() },
    },
    SHARE_FILES: {
      async put(key, value, options) { objetos.set(key, { value, options }) },
      async get(key) {
        const object = objetos.get(key)
        if (!object) return null
        return {
          body: object.value,
          httpMetadata: object.options.httpMetadata,
          writeHttpMetadata(headers) { headers.set('Content-Type', object.options.httpMetadata.contentType) },
        }
      },
      async delete(key) { objetos.delete(key) },
    },
    SUPABASE_URL: 'https://auth.example',
    SUPABASE_ANON_KEY: 'test-key',
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'u' }))
  const request = (path, init = {}) => ctmRoutes.request(path, {
    ...init,
    headers: { Authorization: 'Bearer test-token', ...(init.headers || {}) },
  }, env)
  return { request, sqlite, objetos }
}

function formulario(nome) {
  const form = new FormData()
  form.append('arquivo', new File([`${nome}-conteúdo`], `${nome}.pdf`, { type: 'application/pdf' }))
  form.append('nome', nome)
  form.append('tipo_documento', 'manual')
  form.append('data_validade', '2027-01-31')
  return form
}

test('CTM e aeronaves compartilham D1 e salvam anexos sem o prefixo share/', async t => {
  const { request, sqlite, objetos } = ambiente(t)
  const ctm = await request('/api/ctm/aeronaves/a/documentos', {
    method: 'POST', body: formulario('Manual CTM'),
  })
  assert.equal(ctm.status, 201, await ctm.clone().text())
  const ctmDocumento = (await ctm.json()).documento
  assert.match(ctmDocumento.arquivo_url, /^\/api\/ctm\/aeronaves\/a\/documentos\//)

  const aeronaves = await request('/api/sharebrasil/aeronaves/a/documentos', {
    method: 'POST', body: formulario('Manual aeronave'),
  })
  assert.equal(aeronaves.status, 201, await aeronaves.clone().text())
  const aeronaveDocumento = (await aeronaves.json()).documento
  assert.match(aeronaveDocumento.arquivo_url, /^\/api\/sharebrasil\/aeronaves\/a\/documentos\//)

  const registros = sqlite.prepare('SELECT caminho_arquivo, aeronave_id FROM documentos_aeronave ORDER BY nome').all()
  assert.equal(registros.length, 2)
  assert.ok(registros.every(row => row.aeronave_id === 'a'))
  assert.ok(registros.every(row => row.caminho_arquivo.startsWith('documentos-aeronave/a/u/')))
  assert.ok(registros.every(row => !row.caminho_arquivo.startsWith('share/')))
  assert.equal(objetos.size, 2)

  const listagem = await request('/api/sharebrasil/aeronaves/a/documentos')
  assert.equal(listagem.status, 200)
  const documentos = (await listagem.json()).documentos
  assert.equal(documentos.length, 2)
  assert.ok(documentos.every(item => item.arquivo_url.startsWith('/api/sharebrasil/aeronaves/a/documentos/')))

  const editado = await request(`/api/sharebrasil/aeronaves/a/documentos/${encodeURIComponent(aeronaveDocumento.id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nome: 'Manual atualizado' }),
  })
  assert.equal(editado.status, 200, await editado.clone().text())
  assert.equal((await editado.json()).documento.nome, 'Manual atualizado')
})
