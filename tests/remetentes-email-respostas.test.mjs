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
