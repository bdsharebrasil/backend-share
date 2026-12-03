import { DatabaseSync } from 'node:sqlite'

const segredo = 'segredo-teste-apenas-local'

export function bancoPortal(t) {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  const prepare = (sql, args = []) => ({
    bind: (...values) => prepare(sql, values),
    first: async () => sqlite.prepare(sql).get(...parametros(sql, args)) || null,
    all: async () => ({ results: sqlite.prepare(sql).all(...parametros(sql, args)) }),
  })
  const parametros = (sql, args) => {
    const chaves = new Set([...sql.matchAll(/\?(\d+)/g)].map(match => match[1]))
    return chaves.size ? [Object.fromEntries([...chaves].map(chave => [`?${chave}`, args[Number(chave) - 1]]))] : args
  }
  sqlite.exec(`
    CREATE TABLE user_cliente (id TEXT, login TEXT, cotista_id TEXT, nome_exibicao TEXT, url_avatar TEXT, principal_id TEXT, permissoes TEXT);
    CREATE TABLE portal_sessoes_revogadas (token_hash TEXT, expires_at INTEGER);
    CREATE TABLE cotista_aeronave (id TEXT, aeronave_id TEXT, cliente_id TEXT, socio_id TEXT, status TEXT);
    CREATE TABLE aeronave (id TEXT, matricula_registro TEXT, modelo TEXT);
    CREATE TABLE cliente (id TEXT, razao_social TEXT);
    CREATE TABLE hold_socios (id TEXT, nome TEXT);
    INSERT INTO aeronave VALUES ('air-a', 'PT-AAA', 'A'), ('air-b', 'PT-BBB', 'B'), ('air-c', 'PT-CCC', 'C');
    INSERT INTO cliente VALUES ('cliente-a', 'Cliente A'), ('cliente-b', 'Cliente B');
    INSERT INTO hold_socios VALUES ('socio-a', 'Sócio A'), ('socio-b', 'Sócio B');
    INSERT INTO cotista_aeronave VALUES
      ('ca', 'air-a', 'cliente-a', NULL, 'ativo'),
      ('cb', 'air-b', 'cliente-a', NULL, 'ativo'),
      ('cc', 'air-c', 'cliente-b', NULL, 'ativo'),
      ('ha', 'air-a', NULL, 'socio-a', 'ativo'),
      ('ha-historico', 'air-a', NULL, 'socio-a', 'inativo'),
      ('hc', 'air-c', NULL, 'socio-b', 'ativo');
    INSERT INTO user_cliente VALUES
      ('cliente', 'cliente-login', 'ca', NULL, NULL, NULL, NULL),
      ('socio', 'socio-login', 'ha', NULL, NULL, NULL, NULL),
      ('delegado', 'delegado-login', 'ca', NULL, NULL, 'cliente', '["agendamento"]');
  `)
  return { sqlite, env: { CLIENT_SESSION_SECRET: segredo, SHARE_DB: { prepare } } }
}

export async function chamarPortal(routes, env, path, id = 'cliente') {
  const payload = Buffer.from(JSON.stringify({
    id, login: `${id}-login`, exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString('base64url')
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(segredo), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))).toString('base64url')
  return routes.request(path, { headers: { Authorization: `Bearer ${payload}.${signature}` } }, env)
}
