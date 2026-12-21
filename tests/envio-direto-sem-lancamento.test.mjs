import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'

test('PT-JPK: origem de envio direto reconhecida sem lançamento e sem duplicação', async () => {
 const db = new DatabaseSync(':memory:')
 try {
  db.exec(`
   CREATE TABLE lancamentos(id TEXT, aeronave_id TEXT, origem_tipo TEXT, origem_id TEXT);
   CREATE TABLE envio_despesas(id TEXT, lancamento_id TEXT, aeronave_id TEXT, tipo_caixa TEXT, tipo TEXT, movimentos_holding_id TEXT, movimentacao_id TEXT);
   CREATE TABLE rateio_despesas(id TEXT, aeronave_id TEXT, cotista_id TEXT, lancamento_id TEXT, data_emissao TEXT, categoria_nome TEXT, descricao_despesa TEXT, tipo_rateio TEXT, valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, pago_por TEXT, pago_diretamente INTEGER, data_pagamento TEXT, status TEXT);
   CREATE TABLE rateio_hold(id TEXT, aeronave_id TEXT, socio_id TEXT, movimento_id TEXT, origem_tipo TEXT, origem_id TEXT, data_emissao TEXT, categoria_nome TEXT, descricao_despesa TEXT, tipo_rateio TEXT, valor_rateado_centavos INTEGER, valor_pago_real_centavos INTEGER, pago_por TEXT, pago_diretamente INTEGER, data_pagamento TEXT, status TEXT);
   CREATE TABLE movimentos_holding(id TEXT, aeronave_id TEXT, tipo_caixa TEXT);
   CREATE TABLE hold_socios(id TEXT, holding_id TEXT);
   CREATE TABLE cotista_aeronave(id TEXT, socio_id TEXT, aeronave_id TEXT);
   INSERT INTO envio_despesas VALUES ('envio-hangar','ref-hangar','PT-JPK','CLIENTE','cliente',NULL,NULL),('envio-pneu','envio-pneu','PT-JPK','CLIENTE','cliente',NULL,NULL),('envio-outra','ref-hangar','OUTRA','CLIENTE','cliente',NULL,NULL);
   INSERT INTO rateio_despesas VALUES
    ('r1','PT-JPK','santa-rosa','ref-hangar','2026-10-05','HANGARAGEM','Hangaragem','FIXO',350000,350000,'santa-rosa',1,'2026-10-10','PAGO_DIRETAMENTE'),
    ('r2','PT-JPK','santa-rosa','envio-pneu','2026-10-06','MANUTENÇÃO','Pneu','FIXO',561000,0,NULL,0,NULL,'EM_ABERTO');
  `)
  db.exec(await readFile(new URL('../migrations/20261208_balanco_origem_envio_direto.sql',import.meta.url),'utf8'))
  const linhas=db.prepare('SELECT origem_chave,valor_rateado_centavos FROM vw_balanco_rateios ORDER BY id').all()
  assert.deepEqual(linhas.map(x=>x.origem_chave),['ENVIO:envio-hangar','ENVIO:envio-pneu'])
  assert.equal(linhas.reduce((s,x)=>s+x.valor_rateado_centavos,0),911000)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lancamentos').get().n,0)
  db.exec("INSERT INTO envio_despesas VALUES ('duplicado','ref-hangar','PT-JPK','CLIENTE','cliente',NULL,NULL)")
  assert.equal(db.prepare("SELECT origem_chave FROM vw_balanco_rateios WHERE id='CLIENTE:r1'").get().origem_chave,'SEM_VINCULO:AMBIGUO:r1')
 } finally {db.close()}
})

test('conversão de envio cliente não materializa caixa; dashboard preserva origem CLIENTE',async()=>{
 const kernel=await readFile(new URL('../src/financeiro/FinanceiroKernel.ts',import.meta.url),'utf8')
 const conversao=kernel.slice(kernel.indexOf('export async function createClientExpenseRateios('),kernel.indexOf('function holdingAllocationStatements('))
 assert.match(conversao,/clientAllocationStatements/)
 assert.doesNotMatch(conversao,/movimentoDoEnvio\(/)
 const dashboard=await readFile(new URL('../src/financeiro/dashboardCotistaRoutes.ts',import.meta.url),'utf8')
 assert.match(dashboard,/FROM rateio_despesas r\s+LEFT JOIN lancamentos l/)
 assert.match(dashboard,/COALESCE\(l\.valor_centavos, r\.valor_total_centavos\) AS valor_total_centavos, COALESCE\(l\.tipo_caixa, 'CLIENTE'\) AS tipo_caixa/)
})
