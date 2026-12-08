import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { carregarDadosBalancoMensal, balancoMensalRoutes } from '../src/financeiro/balancoMensalRoutes.ts'

test('F1 integrado: estado atual → view real → loader → HTTP conserva rateio B e pagador A', async () => {
 const sqlite = new DatabaseSync(':memory:')
 try {
  // Tabelas de origem mínimas; a view e os ajustes vêm das migrações reais.
  sqlite.exec(`
   CREATE TABLE aeronave (id TEXT PRIMARY KEY);
   CREATE TABLE cliente (id TEXT PRIMARY KEY, razao_social TEXT);
   CREATE TABLE hold_socios (id TEXT PRIMARY KEY, nome TEXT, holding_id TEXT);
   CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, aeronave_id TEXT, socio_id TEXT, cliente_id TEXT, codigo_cliente TEXT);
   CREATE TABLE lancamentos (id TEXT PRIMARY KEY);
   CREATE TABLE envio_despesas (id TEXT PRIMARY KEY);
   CREATE TABLE financeiro_vinculos (origem_id TEXT, origem_tipo TEXT, destino_tipo TEXT, tipo_vinculo TEXT);
   CREATE TABLE movimentos_holding (id TEXT PRIMARY KEY, aeronave_id TEXT, tipo_caixa TEXT, escopo_financeiro TEXT);
   CREATE TABLE rateio_despesas (id TEXT PRIMARY KEY, aeronave_id TEXT, cotista_id TEXT, lancamento_id TEXT,
    data_emissao TEXT, data_competencia_demonstrativo TEXT, categoria_nome TEXT, descricao_despesa TEXT, tipo_rateio TEXT,
    valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, pago_por TEXT, pago_diretamente INTEGER,
    data_pagamento TEXT, status TEXT, baixas_json TEXT NOT NULL DEFAULT '[]');
   CREATE TABLE rateio_hold (id TEXT PRIMARY KEY, aeronave_id TEXT, socio_id TEXT, movimento_id TEXT, origem_tipo TEXT, origem_id TEXT,
    data_emissao TEXT, data_competencia_demonstrativo TEXT, categoria_nome TEXT, descricao_despesa TEXT, tipo_rateio TEXT,
    valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, pago_por TEXT, pago_diretamente INTEGER,
    data_pagamento TEXT, status TEXT, baixas_json TEXT NOT NULL DEFAULT '[]');
   INSERT INTO aeronave VALUES ('av');
   INSERT INTO cliente VALUES ('cliente-a','A'),('cliente-b','B');
   INSERT INTO cotista_aeronave VALUES ('cotista-a','av',NULL,'cliente-a','A'),('cotista-b','av',NULL,'cliente-b','B');
   INSERT INTO lancamentos VALUES ('despesa');
   INSERT INTO rateio_despesas (id,aeronave_id,cotista_id,lancamento_id,data_emissao,categoria_nome,descricao_despesa,tipo_rateio,
    valor_rateado_centavos,valor_pago_real_centavos,pago_diretamente,status)
   VALUES ('r-a','av','cotista-a','despesa','2026-12-01','Hangaragem','Hangaragem','FIXO',60000,0,1,'EM_ABERTO'),
          ('r-b','av','cotista-b','despesa','2026-12-01','Hangaragem','Hangaragem','FIXO',40000,0,1,'EM_ABERTO');
  `)
  for (const nome of ['20261006_balanco.sql','20261120_balanco_competencia_emissao.sql']) {
   sqlite.exec(await readFile(new URL(`../migrations/${nome}`,import.meta.url),'utf8'))
  }
  sqlite.prepare('UPDATE rateio_despesas SET baixas_json=? WHERE id=?').run(JSON.stringify([{
   id:'pagamento-b',tipo_pagador:'COTISTA',pagador_cotista_id:'cliente-a',valor_centavos:40000,
   data_pagamento:'2026-12-04',status:'CONFIRMADO',idempotency_key:'baixa-b',
  }]),'r-b')
  const prepare = (sql, params=[]) => ({
   bind(...values) { return prepare(sql,values) },
   async all() { return { results:sqlite.prepare(sql).all(...params) } },
  })
  const db = { prepare }
  const fontes = await carregarDadosBalancoMensal(db,'av','2026-12-31')
  assert.equal(fontes.pagamentos.length,1)
  assert.equal(fontes.pagamentos[0].rateioId,'CLIENTE:r-b')
  assert.equal(fontes.pagamentos[0].pagadorId,'cotista-a')
  // Histórico sozinho não comprova pagamento atual.
  assert.equal(fontes.rateios.find(r=>r.id==='CLIENTE:r-b').pagoReal,0)
  const somenteHistorico = await balancoMensalRoutes.request('/cotista/balanco-mensal?aeronave_id=av&competencia=2026-12',{}, { SHARE_DB:db })
  assert.equal(somenteHistorico.status,200)
  assert.equal((await somenteHistorico.json()).pagoPessoalCentavos,0)
  sqlite.prepare("UPDATE rateio_despesas SET valor_pago_real_centavos=40000, pago_por='cotista-a', data_pagamento='2026-12-04', status='PAGO_DIRETAMENTE' WHERE id='r-b'").run()
  const resposta = await balancoMensalRoutes.request('/cotista/balanco-mensal?aeronave_id=av&competencia=2026-12',{}, { SHARE_DB:db })
  assert.equal(resposta.status,200)
  const balanco = await resposta.json()
  assert.equal(balanco.custoTotalCentavos,100000)
  assert.equal(balanco.pagoPessoalCentavos,40000)
  assert.deepEqual(balanco.compensacoes,[{deId:'cotista-b',paraId:'cotista-a',valorCentavos:40000}])
  assert.deepEqual(balanco.despesas[0].cobertura,[{pagadorId:'cotista-a',beneficiarioId:'cotista-b',valorCentavos:40000}])
 } finally { sqlite.close() }
})
