import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {DatabaseSync} from 'node:sqlite'
test('balanço resolve número da NF do pai quando rateio não possui documento',async()=>{
 const source=await readFile(new URL('../src/financeiro/dashboardCotistaRoutes.ts',import.meta.url),'utf8')
 const select=source.match(/COALESCE\(NULLIF\(TRIM\(l\.numero_nf\), ''\), NULLIF\(TRIM\(r\.numero_nf\), ''\)\) AS numero_nf/)?.[0]
 assert.ok(select)
 const db=new DatabaseSync(':memory:')
 try{
 db.exec("CREATE TABLE r(numero_nf TEXT); CREATE TABLE l(numero_nf TEXT); INSERT INTO r VALUES(NULL); INSERT INTO l VALUES('3795')")
 assert.equal(db.prepare('SELECT '+select+' FROM r CROSS JOIN l').get().numero_nf,'3795')
 db.exec("UPDATE r SET numero_nf='123'")
 assert.equal(db.prepare('SELECT '+select+' FROM r CROSS JOIN l').get().numero_nf,'3795')
 }finally{db.close()}
})
