import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
test('busca nominal inclui clientes e sócios mesmo sem cotista cadastrado e exige acesso Caixa Share',async()=>{
 const source=await readFile(new URL('../src/financeiroRoutes.ts',import.meta.url),'utf8');
 const trecho=source.split("financeiroRoutes.get('/share/pagadores-entrada'")[1].split("financeiroRoutes.get('/lancamentos/opcoes'")[0];
 assert.match(trecho,/requireCaixaShareAccess\(c\)/);
 const sql=trecho.split('listarTodos(c.env.SHARE_DB, '+String.fromCharCode(96))[1].split(String.fromCharCode(96))[0];
 const db=new DatabaseSync(':memory:');
 try {
 db.exec("CREATE TABLE cliente(id TEXT,razao_social TEXT); CREATE TABLE hold_socios(id TEXT,nome TEXT); INSERT INTO cliente VALUES ('1','Tunna'),('2',''); INSERT INTO hold_socios VALUES ('1','Sócio A');");
 assert.deepEqual(db.prepare(sql).all().map(r=>[r.id,r.nome,r.tipo]),[['socio:1','Sócio A','SOCIO_HOLDING'],['cliente:1','Tunna','CLIENTE']]);
 }finally{db.close()}
});
