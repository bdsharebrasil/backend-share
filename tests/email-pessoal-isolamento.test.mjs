import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'

test('escopo pessoal não inclui histórico ADM, Financeiro ou de outro colaborador',async()=>{
 const source=await readFile(new URL('../src/routes/centralEmailRoutes.ts',import.meta.url),'utf8')
 const marcador='export const escopoMensagemPessoal = '+String.fromCharCode(96)
 const escopo=source.split(marcador)[1].split(String.fromCharCode(96))[0]
 const db=new DatabaseSync(':memory:')
 try{
 db.exec("CREATE TABLE central_email_messages(id TEXT,caixa_id TEXT,origem TEXT); CREATE TABLE central_email_destinatarios(mensagem_id TEXT,usuario_id TEXT,endereco TEXT,status TEXT); INSERT INTO central_email_messages VALUES ('a','minha','INBOUND'),('b','adm','EXTERNA_ENVIADA'),('c','financeiro','INTERNA'),('d','outra','INBOUND'),('e','outra','INTERNA'),('f','outra','INTERNA'),('g','outra','EXTERNA_ENVIADA'),('h','adm','INBOUND'); INSERT INTO central_email_destinatarios VALUES ('c','u','u@share-brasil.com','ENTREGUE'),('e','x','x@share-brasil.com','ENTREGUE'),('f','u','u@share-brasil.com','PENDENTE'),('g','u','u@share-brasil.com','ENTREGUE'),('h','u','u@share-brasil.com','ENTREGUE');")
 const sql='SELECT m.id FROM central_email_messages m WHERE '+escopo+' ORDER BY m.id'
 const rows=db.prepare(sql).all('minha','u','u@share-brasil.com')
 assert.deepEqual(rows.map(r=>r.id),['a','c','g'])
 }finally{db.close()}
 assert.match(source,/c\.tipo='INDIVIDUAL' AND c\.ativo=1 AND c\.usuario_id=\? AND lower\(c\.endereco\)=lower\(\?\)/)
 assert.match(source,/pessoal \? await caixaPessoal\(c\.env\.SHARE_DB,user\)/)
 assert.match(source,/CASE WHEN m\.autor_usuario_id=\?2 AND m\.caixa_id=\?1 THEN m\.bcc_json ELSE '\[\]' END/)
 assert.match(source,/centralEmailRoutes\.post\('\/api\/email-pessoal\/mensagens', c=>enviarCentral\(c,true\)\)/)
})
