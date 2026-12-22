import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { recibosRoutes } from '../src/financeiro/recibosRoutes.ts';

for (const comCadastro of [true, false]) {
  test(`opções de recibo preservam identidade da holding (dados completos: ${comCadastro})`, async () => {
    const sql = new DatabaseSync(':memory:');
    sql.exec(`CREATE TABLE holdings (id TEXT, nome TEXT, ativo INTEGER ${comCadastro ? ', cnpj TEXT, endereco TEXT, cidade TEXT, uf TEXT, codigo_cliente TEXT' : ''});
      CREATE TABLE user_profiles (id TEXT, nome_completo TEXT, nome_exibicao TEXT, cpf TEXT, tipo_user TEXT);
      INSERT INTO user_profiles VALUES ('financeiro-1', 'Responsável', 'Resp. Financeiro', '123', 'Financeiro Master');
      CREATE TABLE hold_socios (id TEXT, holding_id TEXT);
      CREATE TABLE cotista_aeronave (id TEXT, socio_id TEXT, aeronave_id TEXT);
      INSERT INTO holdings (id, nome, ativo) VALUES ('dga', 'DGA ADMINISTRADORA', 1);
      INSERT INTO hold_socios VALUES ('socio', 'dga');
      INSERT INTO cotista_aeronave VALUES ('cotista', 'socio', 'aviao');`);
    if (comCadastro) sql.exec(`UPDATE holdings SET cnpj = '12.345.678/0001-90', endereco = 'Rua A', cidade = 'Cuiabá', uf = 'MT', codigo_cliente = 'DGA'`);
    const db = { prepare(query) { return { all: async () => ({ results:
      query.includes('pragma_table_info') || query.includes('FROM holdings h JOIN hold_socios') || query.includes('FROM user_profiles')
        ? sql.prepare(query).all() : [] }) }; } };
    try {
      const response = await recibosRoutes.request('/recibos/opcoes', {}, { SHARE_DB: db });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.holdings[0].nome, 'DGA ADMINISTRADORA');
      assert.equal(body.holdings[0].cnpj, comCadastro ? '12.345.678/0001-90' : null);
      assert.equal(body.holdings[0].endereco, comCadastro ? 'Rua A' : null);
      assert.equal(body.holdings[0].cidade, comCadastro ? 'Cuiabá' : null);
      assert.equal(body.holdings[0].uf, comCadastro ? 'MT' : null);
      assert.equal(body.holdings[0].codigo_cliente, comCadastro ? 'DGA' : null);
      assert.equal(body.recebedores.find((item) => item.id === 'perfil:financeiro-1').tipo_user, 'Financeiro Master');
    } finally { sql.close(); }
  });
}
