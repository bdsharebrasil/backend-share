import test from 'node:test'
import assert from 'node:assert/strict'
import { aliasResposta, ativo, inboundPronto, remetentesDisponiveis, caixasDeResposta } from '../src/lib/remetentesEmail.ts'
const user={id:'u1',email:'camilla@share-brasil.com',status:'ativo'}
function dbCom(rows){return {prepare(){return {bind(){return {all:async()=>({results:rows})}}}}}}
const caixa={id:'usuario:u1',endereco:user.email,tipo:'INDIVIDUAL',usuario_id:user.id,inbound_ativo:1,permite_externo:1}
test('somente domínio ERP tem alias de resposta',()=>{
 assert.equal(aliasResposta('camilla@share-brasil.com'),'camilla@respostas.share-brasil.com')
 assert.equal(aliasResposta('adm@share-brasil.com'),'adm@respostas.share-brasil.com')
 assert.equal(aliasResposta('financeiro@sharebrasil.com.br'),null)
 assert.equal(aliasResposta('gestao@sharebrasil.com.br'),null)
})
test('Zoho permanece disponível e ERP exige configuração e autorização',async()=>{
 const env={SHARE_DB:dbCom([caixa]),RESEND_API_KEY:'test'}
 const opcoes=await remetentesDisponiveis(env,user)
 assert.equal(opcoes[0].reply_to,'financeiro@sharebrasil.com.br')
 assert.equal(opcoes[1].reply_to,'gestao@sharebrasil.com.br')
 assert.equal(opcoes[2].habilitado,false)
 const ready={...env,RESEND_WEBHOOK_SECRET:'test',CENTRAL_EMAIL_INBOUND_ENABLED:'true'}
 assert.equal(inboundPronto(ready),true)
 assert.equal((await remetentesDisponiveis(ready,user))[2].habilitado,true)
 assert.deepEqual(await remetentesDisponiveis(ready,{...user,status:'inativo'}),[])
 assert.equal(ativo('INATIVO'),false)
})
test('endereços Zoho não são roteados ao ERP',async()=>{
 assert.deepEqual(await caixasDeResposta(dbCom([caixa]),['financeiro@sharebrasil.com.br','gestao@sharebrasil.com.br']),[])
})


test('ADM exige função admin mesmo quando existe vínculo legado', async()=>{
 const {DatabaseSync}=await import('node:sqlite')
 const {guardaCaixaAdm}=await import('../src/lib/remetentesEmail.ts')
 const db=new DatabaseSync(':memory:')
 try{
 db.exec(`CREATE TABLE user_profiles(id TEXT,status TEXT,tipo_user TEXT);
 CREATE TABLE usuarios_funcoes(user_id TEXT,funcao TEXT);
 CREATE TABLE central_email_caixas(id TEXT,endereco TEXT);
 CREATE TABLE central_email_membros(caixa_id TEXT,usuario_id TEXT);
 INSERT INTO user_profiles VALUES ('a','ativo','colaborador'),('b','ativo','colaborador'),('c','inativo','admin');
 INSERT INTO usuarios_funcoes VALUES ('a','admin'),('b','gestor master');
 INSERT INTO central_email_caixas VALUES ('adm','adm@share-brasil.com'),('individual','b@share-brasil.com');
 INSERT INTO central_email_membros VALUES ('adm','a'),('adm','b'),('adm','c'),('individual','b');`)
 const rows=db.prepare(`SELECT c.id,m.usuario_id FROM central_email_caixas c JOIN central_email_membros m ON c.id=m.caixa_id WHERE ${guardaCaixaAdm} ORDER BY c.id,m.usuario_id`).all()
 assert.deepEqual(rows.map(r=>[r.id,r.usuario_id]),[['adm','a'],['individual','b']])
 }finally{db.close()}
})
