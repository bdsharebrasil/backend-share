import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { financeiroRoutes } from '../src/financeiroRoutes.ts'
import { mapConta } from '../src/financeiro/contas.ts'

function banco() {
  const sql=new DatabaseSync(':memory:', {enableDoubleQuotedStringLiterals:true})
  sql.exec(`CREATE TABLE lancamentos(id TEXT PRIMARY KEY,fluxo TEXT,status TEXT,atualizado_em TEXT);
    CREATE TABLE rateio_despesas(id TEXT PRIMARY KEY,lancamento_id TEXT,status TEXT,valor_pago_real_centavos INTEGER,atualizado_em TEXT);
    CREATE TABLE rateio_hold(id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE movimentos_holding(id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE contas_apagar(id TEXT PRIMARY KEY,lancamentos_id TEXT,status TEXT,valor_centavos INTEGER,data_pagamento TEXT,comprovante_pagamento_url TEXT,atualizado_em TEXT);
    CREATE TABLE contas_areceber(id TEXT PRIMARY KEY,lancamentos_id TEXT,status TEXT,valor_centavos INTEGER,data_pagamento TEXT,comprovante_pagamento_url TEXT,atualizado_em TEXT);
    CREATE TABLE user_profiles(id TEXT PRIMARY KEY,status TEXT,tipo_user TEXT,departamento TEXT);
    CREATE TABLE usuarios_funcoes(user_id TEXT,funcao TEXT);
    INSERT INTO user_profiles VALUES ('','ativo','admin','');`)
  const db={prepare(query){let args=[];return {bind(...a){args=a;return this},async first(){return sql.prepare(query).get(...args)||null},async all(){return {results:sql.prepare(query).all(...args)}},async run(){return {meta:sql.prepare(query).run(...args)}}}},
    async batch(stmts){sql.exec('BEGIN');try{for(const stmt of stmts)await stmt.run();sql.exec('COMMIT')}catch(e){sql.exec('ROLLBACK');throw e}}}
  const excluir=id=>financeiroRoutes.request('/lancamentos/'+id,{method:'DELETE'},{SHARE_DB:db})
  return {sql,excluir}
}
test('excluir saída ou entrada cancela os espelhos atomicamente e mantém provas de pagamento',async()=>{
  for(const fluxo of ['SAIDA','ENTRADA']){
    const {sql,excluir}=banco()
    try{
      sql.prepare('INSERT INTO lancamentos VALUES (?,?,?,NULL)').run('alvo',fluxo,'PAGO')
      sql.prepare('INSERT INTO lancamentos VALUES (?,?,?,NULL)').run('outro',fluxo,'EM_ABERTO')
      for(const table of ['contas_apagar','contas_areceber']){
        sql.prepare(`INSERT INTO ${table} VALUES (?,?,?,12345,'2026-12-04','comprovante.pdf',NULL)`).run('c-alvo','alvo','PAGO')
        sql.prepare(`INSERT INTO ${table} VALUES (?,?,?,100,NULL,NULL,NULL)`).run('c-outro','outro','EM_ABERTO')
      }
      if(fluxo==='SAIDA')sql.exec("INSERT INTO rateio_despesas VALUES ('r','alvo','PAGO',12345,NULL)")
      const r=await excluir('alvo');assert.equal(r.status,200,await r.text())
      assert.equal((await excluir('alvo')).status,200)
      for(const table of ['lancamentos','contas_apagar','contas_areceber']){
        const row=sql.prepare(`SELECT * FROM ${table} WHERE id=?`).get(table==='lancamentos'?'alvo':'c-alvo')
        assert.equal(row.status,'CANCELADO')
        assert.equal(sql.prepare(`SELECT status FROM ${table} WHERE id=?`).get(table==='lancamentos'?'outro':'c-outro').status,'EM_ABERTO')
        if(table!=='lancamentos'){assert.equal(row.valor_centavos,12345);assert.equal(row.data_pagamento,'2026-12-04');assert.equal(row.comprovante_pagamento_url,'comprovante.pdf')}
      }
      if(fluxo==='SAIDA')assert.equal(sql.prepare('SELECT status FROM rateio_despesas').get().status,'CANCELADO')
    }finally{sql.close()}
  }
})
test('falha no cancelamento de um espelho reverte também lançamento e rateios',async()=>{
  const {sql,excluir}=banco()
  try{
    sql.exec("INSERT INTO lancamentos VALUES ('alvo','SAIDA','EM_ABERTO',NULL);INSERT INTO rateio_despesas VALUES ('r','alvo','EM_ABERTO',0,NULL);CREATE TRIGGER falhar BEFORE UPDATE ON contas_areceber BEGIN SELECT RAISE(ABORT,'falha simulada');END;INSERT INTO contas_areceber VALUES ('c','alvo','EM_ABERTO',100,NULL,NULL,NULL)")
    assert.equal((await excluir('alvo')).status,500)
    assert.equal(sql.prepare('SELECT status FROM lancamentos').get().status,'EM_ABERTO')
    assert.equal(sql.prepare('SELECT status FROM rateio_despesas').get().status,'EM_ABERTO')
  }finally{sql.close()}
})
test('espelho legado pago respeita cancelamento do lançamento sem alterar datas, valores ou documentos',()=>{
  const conta=mapConta({id:'espelho',status:'PAGO',lancamento_status:'CANCELADO',valor_centavos:12345,data_pagamento:'2026-12-04',url_doc:'comprovante.pdf'})
  assert.equal(conta.status,'CANCELADO');assert.equal(conta.valor,123.45);assert.equal(conta.dataPagamento,'2026-12-04');assert.equal(conta.url_doc,'comprovante.pdf')
  assert.equal(mapConta({status:'PAGO',lancamento_status:'EM_ABERTO'}).status,'PAGO')
})
