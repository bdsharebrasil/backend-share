import {test} from 'node:test'
import assert from 'node:assert/strict'
import {avaliarCredenciaisComandante} from '../src/lib/elegibilidadeComandante.ts'
const piloto={id:'p',nome_completo:'Comandante teste'}
const cred=(mlte='2026-11-30',cma='2027-01-31')=>[{tipo_habilitacao:'CMA',data_validade:null,validade_cma:cma},{tipo_habilitacao:'MLTE',data_validade:mlte,validade_cma:null}]
test('vigência inclusive no dia de validade',()=>assert.deepEqual(avaliarCredenciaisComandante(piloto,cred(),2,'2026-11-30'),{bloqueio:null,alertas:[]}))
test('prazo de tolerância permite 1 a 29 dias e alerta com data limite',()=>{
 for(const data of ['2026-12-01','2026-12-29']){
 const r=avaliarCredenciaisComandante(piloto,cred(),2,data)
 assert.equal(r.bloqueio,null);assert.equal(r.alertas.length,1);assert.equal(r.alertas[0].limite_tolerancia,'2026-12-30');assert.equal(r.alertas[0].tripulante_nome,piloto.nome_completo)
 }
})
test('30º dia exige conferência; 31º bloqueia',()=>{
 for(const data of ['2026-12-30','2026-12-31']){
 const r=avaliarCredenciaisComandante(piloto,cred(),2,data)
 assert.equal(r.bloqueio.error,'habilitacao_mlte_vencida');assert.equal(r.alertas.length,0)
 }
})
test('CMA vencido não tem carência; CMA e MLTE sem data não são considerados vigentes',()=>{
 assert.equal(avaliarCredenciaisComandante(piloto,cred('2027-01-31','2026-12-07'),2,'2026-12-08').bloqueio.error,'cma_vencido_ou_nao_cadastrado')
 assert.equal(avaliarCredenciaisComandante(piloto,cred('2027-01-31',null),2,'2026-12-08').bloqueio.error,'cma_vencido_ou_nao_cadastrado')
 assert.equal(avaliarCredenciaisComandante(piloto,cred(null),2,'2026-12-08').bloqueio.error,'habilitacao_mlte_necessaria')
})
test('renovação válida prevalece sobre registro histórico expirado',()=>{
 assert.deepEqual(avaliarCredenciaisComandante(piloto,[...cred('2025-01-31','2025-01-31'),...cred('2027-01-31')],2,'2026-12-31'),{bloqueio:null,alertas:[]})
})
test('não exige MLTE em monomotor e mantém CMA',()=>{
 assert.deepEqual(avaliarCredenciaisComandante(piloto,cred(null),1,'2026-12-31'),{bloqueio:null,alertas:[]})
})
