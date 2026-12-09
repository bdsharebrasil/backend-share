import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { listarSaidasFolhaShare } from '../src/financeiro/saidasFolhaShare.ts'

test('espelho mantém folha Share separada, status, centavos, data efetiva e vínculo sem duplicidade', async()=>{
  const sqlite=new DatabaseSync(':memory:')
  try {
    sqlite.exec(`CREATE TABLE pagamentos_folha(id TEXT,empresa_id TEXT,user_id TEXT,rotulo TEXT,tipo_pagamento TEXT,competencia_ano INT,competencia_mes INT,valor_centavos INT,status TEXT,data_prevista TEXT,data_pagamento TEXT,conta_pagamento_id TEXT,holerite_url TEXT,comprovante_url TEXT,criado_em TEXT,atualizado_em TEXT,criado_por TEXT,observacoes TEXT);
      CREATE TABLE user_profiles(id TEXT,nome_exibicao TEXT,nome_completo TEXT);
      CREATE TABLE contas_bancarias(id TEXT,banco TEXT);
      CREATE TABLE pagamentos_folha_comprovantes(id TEXT,pagamento_id TEXT,url TEXT);
      CREATE TABLE lancamentos(id TEXT,origem_tipo TEXT,origem_id TEXT,status TEXT);
      INSERT INTO user_profiles VALUES('u',NULL,'Pessoa teste');
      INSERT INTO contas_bancarias VALUES('b','Banco teste');
      INSERT INTO pagamentos_folha(id,empresa_id,user_id,rotulo,tipo_pagamento,competencia_ano,competencia_mes,valor_centavos,status,data_prevista,data_pagamento,conta_pagamento_id,holerite_url) VALUES
      ('sal','de09adbe-953a-45eb-b5a1-c24656b59b77','u','SALARIO','SALARIO',2026,11,300000,'PAGO','2026-11-30','2026-12-05','b','/salario'),
      ('13','de09adbe-953a-45eb-b5a1-c24656b59b77','u','13_P2','DECIMO_TERCEIRO',2026,12,150000,'PENDENTE','2026-12-18',NULL,NULL,'/decimo'),
      ('outro','outra','u','SALARIO','SALARIO',2026,12,99999,'PAGO','2026-12-01','2026-12-02','b',NULL),
      ('cancelado','de09adbe-953a-45eb-b5a1-c24656b59b77','u','EXTRA','OUTRO',2026,12,100,'CANCELADO','2026-12-01',NULL,NULL,NULL);
      INSERT INTO pagamentos_folha_comprovantes VALUES('c','sal','/comprovante');`)
    const db={prepare(sql){return {bind(...args){return {async all(){return {results:sqlite.prepare(sql).all(...args)}}}}}}}
    const rows=await listarSaidasFolhaShare(db,'2026-12-01','2026-12-31')
    assert.deepEqual(rows.map(r=>[r.id,r.status,r.valor_centavos]),[['folha:13','EM_ABERTO',150000],['folha:sal','PAGO',300000]])
    assert.equal(rows[1].data_emissao,'2026-12-05')
    assert.equal(JSON.parse(rows[1].anexos_json).length,2)
    sqlite.exec("INSERT INTO lancamentos VALUES('l','PAGAMENTO_FOLHA','sal','PAGO')")
    assert.deepEqual((await listarSaidasFolhaShare(db)).map(r=>r.id),['folha:13'])
  }finally{sqlite.close()}
})
