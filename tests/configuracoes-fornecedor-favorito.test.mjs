import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Hono } from 'hono';
import { configuracoesRoutes } from '../src/financeiro/configuracoesRoutes.ts';

function bancoComEsquemaDeProducao() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE fornecedores_favoritos (
      id TEXT PRIMARY KEY NOT NULL,
      nome_completo TEXT NOT NULL,
      endereco TEXT NULL,
      cidade TEXT NULL,
      uf TEXT NULL,
      codigo_icao TEXT NULL,
      pessoa_contato TEXT NULL,
      preco_avgas REAL NULL DEFAULT 0,
      preco_jet REAL NULL DEFAULT 0,
      telefone TEXT NULL,
      documento TEXT NULL,
      apelido TEXT NULL,
      conta_pagamento TEXT NULL
    );
  `);

  const prepare = (sql, values = []) => ({
    bind(...bound) { return prepare(sql, bound); },
    async first() { return sqlite.prepare(sql).get(...values) ?? null; },
    async run() { return sqlite.prepare(sql).run(...values); },
  });

  return { sqlite, SHARE_DB: { prepare } };
}

test('cria fornecedor favorito sem depender de categoria_fornecedor, ausente no esquema D1', async (t) => {
  const db = bancoComEsquemaDeProducao();
  t.after(() => db.sqlite.close());

  const app = new Hono().route('/api/financeiro', configuracoesRoutes);
  const response = await app.request('/api/financeiro/configuracoes/fornecedores', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      nome_completo: 'Fornecedor de teste',
      apelido: 'Teste',
      categoria_fornecedor: 'servicos',
    }),
  }, db);

  assert.equal(response.status, 201);
  const payload = await response.json();
  assert.equal(payload.item.nome_completo, 'Fornecedor de teste');
  assert.equal(payload.item.apelido, 'Teste');
  assert.equal(payload.item.categoria_fornecedor, undefined);
});
