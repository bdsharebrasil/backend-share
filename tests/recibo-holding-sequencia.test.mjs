import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { emitirReciboPagamento, emitirReciboColaborador, emitirReciboReembolso, programarReciboHolding } from '../src/financeiro/FinanceiroKernel.ts';

function banco() {
 const sqlite = new DatabaseSync(':memory:');
 sqlite.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE aeronave (id TEXT PRIMARY KEY);
  CREATE TABLE holdings (id TEXT PRIMARY KEY, nome TEXT, ativo INTEGER DEFAULT 1, codigo_cliente TEXT);
  CREATE TABLE hold_socios (id TEXT PRIMARY KEY, holding_id TEXT REFERENCES holdings(id));
  CREATE TABLE cotista_aeronave (id TEXT PRIMARY KEY, socio_id TEXT REFERENCES hold_socios(id), aeronave_id TEXT REFERENCES aeronave(id), percentual_sociedade REAL, cliente_id TEXT, codigo_cliente TEXT);
  CREATE TABLE sequencia_numeros_recibos (id TEXT PRIMARY KEY, cotista_aeronave_id TEXT NOT NULL REFERENCES cotista_aeronave(id), codigo_cliente TEXT NOT NULL, ano TEXT NOT NULL, proximo_numero INTEGER NOT NULL DEFAULT 1, UNIQUE(codigo_cliente,ano));
  CREATE TABLE sequencia_recibos_share (id TEXT PRIMARY KEY, codigo TEXT, ano TEXT NOT NULL, proximo_numero INTEGER NOT NULL DEFAULT 1, UNIQUE(codigo,ano));
  CREATE TABLE recibos (id TEXT PRIMARY KEY, numero_recibo TEXT UNIQUE, tipo_recibo TEXT, colaborador_id TEXT, aeronave_id TEXT, rateado INTEGER DEFAULT 0,
   pagador_tipo TEXT, pagador_id TEXT, nome_pagador TEXT, documento_pagador TEXT, endereco_pagador TEXT, cidade_pagador TEXT, uf_pagador TEXT,
   valor INTEGER, descricao TEXT, data_emissao TEXT, data_vencimento TEXT, forma_pagamento TEXT, tipo_caixa TEXT,
   categoria_movimentacao_id TEXT, grupo_categoria TEXT, status TEXT, lancamento_id TEXT, criado_por TEXT,
   recebedor_nome TEXT, recebedor_cpf TEXT, recebedor_endereco TEXT, recebedor_cidade TEXT, recebedor_uf TEXT,
   numero_documento_anexo TEXT, observacoes TEXT, categoria_nome TEXT, numero_voo TEXT,
   holding_id TEXT REFERENCES holdings(id), categoria_despesa_subcategoria TEXT, url_recibo TEXT);
  CREATE TABLE recibo_rateio (id TEXT, recibo_id TEXT, rateio_id TEXT, percentual REAL, valor INTEGER, cotista_id TEXT);
  CREATE TABLE categoria_movimentacao_share (id TEXT, categoria_cliente_id TEXT, nome TEXT, grupo_categoria TEXT);
  CREATE TABLE categoria_movimentacao_cliente (id TEXT, nome TEXT, subcategoria_1 TEXT, subcategoria_2 TEXT, subcategoria_3 TEXT, subcategoria_4 TEXT);
  CREATE TABLE movimentos_holding (id TEXT PRIMARY KEY, holding_id TEXT NOT NULL REFERENCES holdings(id), socio_id TEXT, aeronave_id TEXT, tipo_caixa TEXT,
   fluxo TEXT, valor_centavos INTEGER, status TEXT, numero_recibo TEXT, subcategoria_2 TEXT);
  CREATE TABLE rateio_hold (id TEXT PRIMARY KEY, movimento_id TEXT REFERENCES movimentos_holding(id), aeronave_id TEXT, socio_id TEXT, percentual_uso REAL,
   percentual_sociedade REAL, valor_rateado_centavos INTEGER, origem_tipo TEXT, origem_id TEXT, email_enviado_em TEXT, status TEXT, subcategoria_2 TEXT);
  CREATE TABLE financeiro_vinculos (id TEXT PRIMARY KEY, origem_tipo TEXT, origem_id TEXT, destino_tipo TEXT, destino_id TEXT, tipo_vinculo TEXT);
  INSERT INTO aeronave VALUES ('av');
  INSERT INTO holdings VALUES ('h1','Holding DGA',1,'DGA'),('h2','Outra holding',1,'OUT');
  INSERT INTO hold_socios VALUES ('s1','h1'),('s2','h1'),('s3','h1'),('s4','h2');
  INSERT INTO cotista_aeronave VALUES ('c1','s1','av',70,NULL,'SOC1'),('c2','s2','av',20,NULL,'SOC2'),('c3','s3','av',10,NULL,'SOC3'),('c4','s4','av',100,NULL,'SOC4');
  INSERT INTO categoria_movimentacao_cliente (id,nome,subcategoria_2) VALUES ('cat','Taxas','Tarifa');
 `);
 const prepare = (sql,values=[]) => {
  const bindArgs = () => /\?[1-9]/.test(sql) ? [Object.fromEntries(values.map((value,i)=>[String(i+1),value]))] : values;
  return {bind(...v){return prepare(sql,v)},async all(){return {results:sqlite.prepare(sql).all(...bindArgs())}},
   async first(){return sqlite.prepare(sql).get(...bindArgs())??null},async run(){return sqlite.prepare(sql).run(...bindArgs())},
   executar(){return sqlite.prepare(sql).run(...bindArgs())}};
 };
 const db={prepare,async batch(statements){sqlite.exec('BEGIN');try{const r=statements.map(s=>s.executar());sqlite.exec('COMMIT');return r}catch(e){sqlite.exec('ROLLBACK');throw e}}};
 return {sqlite,db};
}
const comando=(extra={})=>({tipo_recibo:'recibo_pagamento',holding_id:'h1',aeronave_id:'av',pagador_tipo:'cliente',pagador_id:'h1',categoria_movimentacao_id:'cat',valor_centavos:100,descricao:'Taxa aeroportuária',data_emissao:'2026-12-04',nome_pagador:'Holding DGA',documento_pagador:null,endereco_pagador:null,cidade_pagador:null,uf_pagador:null,...extra});

test('número usa código da holding e a programação divide igualmente, preservando a FK técnica da sequência',async()=>{
 const {sqlite,db}=banco();
 try {
  const result=await emitirReciboPagamento(db,comando(),'usuario');
  assert.equal(result.numero_recibo,'REC-DGA001/26');
  const recibo=sqlite.prepare('SELECT * FROM recibos WHERE id=?').get(result.recibo_id);
  assert.equal(recibo.holding_id,'h1');assert.equal(recibo.pagador_id,'h1');assert.equal(recibo.pagador_tipo,'cliente');
  assert.equal(recibo.tipo_caixa,'holding');
  const sequencia=sqlite.prepare('SELECT * FROM sequencia_numeros_recibos').get();
  assert.equal(sequencia.codigo_cliente,'DGA');assert.equal(sequencia.cotista_aeronave_id,'c1');
  sqlite.prepare("UPDATE recibos SET status='EMITIDO' WHERE id=?").run(recibo.id);
  await programarReciboHolding(db,{...recibo,status:'EMITIDO'},'usuario',true);
  const rateios=sqlite.prepare('SELECT * FROM rateio_hold ORDER BY socio_id').all();
  assert.deepEqual(rateios.map(r=>r.socio_id),['s1','s2','s3']);
  assert.deepEqual(rateios.map(r=>r.valor_rateado_centavos),[34,33,33]);
  assert.deepEqual(rateios.map(r=>r.percentual_sociedade),[70,20,10]);
  assert.equal(rateios.reduce((s,r)=>s+r.valor_rateado_centavos,0),100);
  assert.equal(sqlite.prepare('SELECT numero_recibo FROM movimentos_holding').get().numero_recibo,'REC-DGA001/26');
  assert.equal((await programarReciboHolding(db,{...recibo,status:'EMAIL_ENVIADO'},'usuario')).idempotent,true);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM rateio_hold').get().n,3);
 } finally {sqlite.close()}
});

test('código de sócio enviado pelo formulário é ignorado e cada holding/ano mantém sua sequência',async()=>{
 const {sqlite,db}=banco();
 try {
  const first=await emitirReciboPagamento(db,comando({codigo_cliente:'SOC1',cotista_aeronave_id:'c4'}),'usuario');
  const second=await emitirReciboPagamento(db,comando({codigo_cliente:'SOC2',cotista_aeronave_id:'c2',pagador_tipo:'cotista_aeronave',pagador_id:'c2'}),'usuario');
  const another=await emitirReciboPagamento(db,comando({holding_id:'h2',pagador_id:'h2'}),'usuario');
  const nextYear=await emitirReciboPagamento(db,comando({data_emissao:'2027-01-01'}),'usuario');
  assert.deepEqual([first.numero_recibo,second.numero_recibo,another.numero_recibo,nextYear.numero_recibo],['REC-DGA001/26','REC-DGA002/26','REC-OUT001/26','REC-DGA001/27']);
  assert.equal(sqlite.prepare("SELECT cotista_aeronave_id FROM sequencia_numeros_recibos WHERE codigo_cliente='DGA' AND ano='2026'").get().cotista_aeronave_id,'c1');
  const recibo=sqlite.prepare('SELECT pagador_id,pagador_tipo,holding_id FROM recibos WHERE id=?').get(second.recibo_id);
  assert.deepEqual({...recibo},{pagador_id:'h1',pagador_tipo:'cliente',holding_id:'h1'});
 } finally {sqlite.close()}
});

for (const codigo of [null,'','   ','---']) test(`holding sem código válido (${String(codigo)}) não usa código do sócio nem consome sequência`,async()=>{
 const {sqlite,db}=banco();
 try {
  sqlite.prepare('UPDATE holdings SET codigo_cliente=? WHERE id=?').run(codigo,'h1');
  await assert.rejects(emitirReciboPagamento(db,comando({codigo_cliente:'SOC1'}),'usuario'),e=>e.code==='codigo_cliente_holding_obrigatorio');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM recibos').get().n,0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM sequencia_numeros_recibos').get().n,0);
 } finally {sqlite.close()}
});

for (const [tipo,emitir,esperado] of [['recibo_colaborador',emitirReciboColaborador,'SHR-001/26'],['recibo_reembolso',emitirReciboReembolso,'REC-DGA001/26']]) {
 test(`${tipo} usa a sequência correta (${esperado})`,async()=>{
  const {sqlite,db}=banco();
  try {
   const result=await emitir(db,comando({tipo_recibo:tipo}),'usuario');
   assert.equal(result.numero_recibo,esperado);
   const recibo=sqlite.prepare('SELECT holding_id,tipo_caixa FROM recibos WHERE id=?').get(result.recibo_id);
   assert.deepEqual({...recibo},{holding_id:'h1',tipo_caixa:'holding'});
  } finally {sqlite.close()}
 });
}
