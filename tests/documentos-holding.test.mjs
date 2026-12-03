import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { enriquecerMovimentosHolding } from '../src/financeiro/documentosHolding.ts';

test('holding recupera recibo e documentos do abastecimento por vínculos e separa origem da conta recebedora', async () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE movimentos_holding(id TEXT);
    CREATE TABLE rateio_hold(id TEXT, movimento_id TEXT, origem_tipo TEXT, origem_id TEXT, status TEXT, baixas_json TEXT);
    CREATE TABLE lancamentos(id TEXT, origem_id TEXT, abastecimentos_id TEXT);
    CREATE TABLE recibos(id TEXT, lancamento_id TEXT, numero_recibo TEXT, url_recibo TEXT, tipo_recibo TEXT);
    CREATE TABLE abastecimentos(id TEXT, numero_nf TEXT, nota_url TEXT, numero_comanda TEXT, comanda_url TEXT);
    INSERT INTO rateio_hold VALUES('r1','m1','RECIBO','rec1','PAGO','[{"status":"CONFIRMADO","tipo_pagador":"COTISTA"}]');
    INSERT INTO lancamentos VALUES('l1','m1','ab1');
    INSERT INTO recibos VALUES('rec1','l1','REC-123','/recibo.pdf','recibo_pagamento');
    INSERT INTO abastecimentos VALUES('ab1','NF-100','/nota.pdf','CMD-200','/comanda.pdf');
    INSERT INTO recibos VALUES('outro','l2','NÃO DEVE APARECER','/outro.pdf','recibo_pagamento');
    INSERT INTO recibos VALUES('rec-reembolso',NULL,'REEMBOLSO','/reembolso.pdf','recibo_reembolso');`);
  const prepare = (query, args=[]) => ({bind:(...v)=>prepare(query,v),all:async()=>({results:sql.prepare(query).all(...args)})});
  const rows = await enriquecerMovimentosHolding({prepare}, [
    {id:'m1',fluxo:'SAIDA',pago_diretamente:0,conta_tipo_caixa:'SHARE',receita_share_lancamento_id:'l1'},
    {id:'m2',fluxo:'SAIDA',conta_tipo_caixa:'HOLD'},
    {id:'m3',fluxo:'SAIDA',conta_tipo_caixa:'SHARE'},
    {id:'m4',fluxo:'SAIDA',origem_id:'rec-reembolso',receita_share_lancamento_id:'receita'},
  ]);
  assert.equal(rows[0].origem_pagamento,'SÓCIO');
  for (const numero of ['REC-123','NF-100','CMD-200']) assert.ok(rows[0].documentos.some(d=>d.numero===numero));
  assert.ok(!rows[0].documentos.some(d=>d.numero==='NÃO DEVE APARECER'));
  assert.equal(rows[1].origem_pagamento,'HOLD');
  assert.deepEqual(rows[1].documentos,[]);
  assert.equal(rows[2].origem_pagamento,'SHARE');
  assert.equal(rows[3].origem_pagamento,'SHARE');
  sql.close();
});
