import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { carregarVinculosReembolso } from '../src/financeiro/reembolsosConsulta.ts'
import { sqlRepararEntradaReembolso } from '../src/financeiro/repararEntradaReembolso.ts'
import { createExpense, programarReciboReembolso } from '../src/financeiro/FinanceiroKernel.ts'

function banco() {
  const sqlite = new DatabaseSync(':memory:')
  // Mesmo conjunto de colunas do CREATE TABLE real de `lancamentos` no D1
  // (sem FKs/CHECKs restritivos, para o SQLite em memória do teste).
  sqlite.exec(`CREATE TABLE lancamentos(id TEXT PRIMARY KEY NOT NULL,aeronave_id TEXT,cotista_aeronave_id TEXT,
    colaborador_id TEXT,periodicidade TEXT,data_emissao TEXT,data_vencimento TEXT,data_pagamento TEXT,
    data_competencia_demonstrativo TEXT,descricao TEXT,fornecedores_favoritos_id TEXT,fornecedor_nome TEXT,
    abastecimentos_id TEXT,categoria_share_id TEXT,categoria_cliente_id TEXT,status TEXT,categoria_nome TEXT,
    grupo_categoria TEXT,fluxo TEXT NOT NULL,tipo_caixa TEXT NOT NULL,valor_centavos INTEGER NOT NULL,
    numero_nf TEXT,numero_recibo TEXT,numero_boleto TEXT,numero_doc TEXT,numero_demonstrativo TEXT,
    url_demonstrativo TEXT,url_nf TEXT,url_recibo TEXT,url_boleto TEXT,url_doc TEXT,conta_bancaria_id TEXT,
    pago_por_cotista_id TEXT,pago_por TEXT,pago_diretamente INTEGER NOT NULL DEFAULT 0,
    reembolsavel INTEGER NOT NULL DEFAULT 0,reembolso_quitado INTEGER NOT NULL DEFAULT 0,forma_pagamento TEXT,
    comprovante_url TEXT,observacoes TEXT,anexos_json TEXT NOT NULL DEFAULT '[]',criado_por TEXT,
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    origem_tipo TEXT,idempotency_key TEXT,origem_id TEXT,email_enviado_em TEXT,email_enviado_id TEXT,
    numero_voo TEXT,cliente_id TEXT,subcategoria_1 TEXT,subcategoria_2 TEXT,subcategoria_3 TEXT,
    subcategoria_4 TEXT,escopo_financeiro TEXT,tipo_rateio TEXT,valor_efetivo_baixa_centavos INTEGER,
    motivo_divergencia_baixa TEXT,observacoes_baixa TEXT,registrado_por TEXT);
    CREATE TABLE reembolsos(id TEXT PRIMARY KEY,lancamento_origem_id TEXT,lancamento_cliente_id TEXT,conta_receber_id TEXT,
    cotista_id TEXT,valor_centavos INTEGER,status TEXT,criado_em TEXT);
    CREATE TABLE contas_areceber(id TEXT PRIMARY KEY,lancamentos_id TEXT,status TEXT,valor_centavos INTEGER,
    data_recebimento TEXT,data_vencimento TEXT,banco_recebimento TEXT,comprovante_recebimento_url TEXT,atualizado_em TEXT,idempotency_key TEXT);
    CREATE TABLE contas_bancarias(id TEXT PRIMARY KEY,nome TEXT,banco TEXT,tipo_caixa TEXT);
    CREATE TABLE rateio_despesas(id TEXT PRIMARY KEY,baixas_json TEXT);
    CREATE TABLE financeiro_vinculos(id TEXT PRIMARY KEY,origem_tipo TEXT,origem_id TEXT,destino_tipo TEXT,destino_id TEXT,tipo_vinculo TEXT);
    CREATE TABLE auditoria_financeira(id TEXT PRIMARY KEY,entidade TEXT,entidade_id TEXT,operacao TEXT,
    valor_anterior_centavos INTEGER,valor_novo_centavos INTEGER,motivo TEXT,idempotency_key TEXT);
    INSERT INTO contas_bancarias VALUES('b','Banco Share','Banco','SHARE');
    INSERT INTO lancamentos(id,tipo_caixa,fluxo,status,valor_centavos,numero_recibo,data_pagamento,conta_bancaria_id)
    VALUES('saida','SHARE','SAIDA','PAGO',158200,'REC-TESTE001/26','2026-11-01','b'),
    ('cliente','CLIENTE','SAIDA','REEMBOLSADO',158200,'REC-TESTE001/26','2026-11-09','b');
    INSERT INTO reembolsos VALUES('reembolso','saida','cliente','cr','cotista',158200,'REEMBOLSADO','2026-11-01');
    INSERT INTO contas_areceber VALUES('cr','cliente','RECEBIDO',158200,'2026-11-09','2026-11-09','b',NULL,NULL,NULL);`)
  const prepare = sql => {
    let values=[]
    return { bind(...args) {values=args;return this}, async first() {return sqlite.prepare(sql).get(...values) ?? null},
      async all() {return {results:sqlite.prepare(sql).all(...values)}},
      async run() { const r=sqlite.prepare(sql).run(...values);return {meta:{changes:Number(r.changes)}}} }
  }
  const executar = sql => {sqlite.exec('BEGIN');try{sqlite.exec(sql);sqlite.exec('COMMIT')}catch(e){sqlite.exec('ROLLBACK');throw e}}
  return {sqlite, db:{prepare, async batch(stmts) {sqlite.exec('BEGIN');try {const results=[];for(const s of stmts)results.push(await s.run());sqlite.exec('COMMIT');return results}catch(e){sqlite.exec('ROLLBACK');throw e}}}, executar}
}

test('recebível confirmado prevalece sobre flag antiga e identifica entrada Share ausente', async () => {
  const {sqlite,db}=banco()
  try {const [r]=await carregarVinculosReembolso(db);assert.equal(r.status,'REEMBOLSADO');assert.equal(r.recebido_centavos,158200);assert.equal(r.entrada_id,null);assert.equal(r.saldo_centavos,0)}finally{sqlite.close()}
})
test('agrupa as saídas do relatório pelos vínculos registrados e sinaliza despesa sem recebível', async () => {
  const {sqlite,db}=banco()
  try {
    sqlite.exec(`INSERT INTO lancamentos(id,tipo_caixa,fluxo,status,valor_centavos,origem_tipo,origem_id,idempotency_key,reembolsavel)
      VALUES('trip1','SHARE','SAIDA','PAGO',30000,'RELATORIO_DESPESA_VIAGEM','rv','RELATORIO_DESPESA_VIAGEM:rv:trip1',1),
      ('trip2','SHARE','SAIDA','PAGO',70000,'RELATORIO_DESPESA_VIAGEM','rv','RELATORIO_DESPESA_VIAGEM:rv:trip2',1),
      ('entrada-rv','SHARE','ENTRADA','EM_ABERTO',100000,'RELATORIO_DESPESA_VIAGEM','rv','RELATORIO_DESPESA_VIAGEM:rv:REEMBOLSO_CLIENTE:LANCAMENTO_SHARE',0),
      ('sem-recebivel','SHARE','SAIDA','PAGO',90000,'DESPESA','outro',NULL,1);
      INSERT INTO contas_areceber(id,lancamentos_id,status,valor_centavos,idempotency_key)
      VALUES('cr-rv','entrada-rv','EM_ABERTO',100000,'RELATORIO_DESPESA_VIAGEM:rv:CONTA_RECEBER');`)
    const rows=await carregarVinculosReembolso(db)
    const rv=rows.find(r=>r.id==='relatorio:rv')
    assert.equal(rv.valor_saida_centavos,100000);assert.equal(rv.entrada_id,'entrada-rv')
    assert.equal(rv.status,'PENDENTE');assert.deepEqual(new Set(rv.saida_ids),new Set(['trip1','trip2']))
    assert.equal(rows.find(r=>r.lancamento_origem_id==='sem-recebivel').status,'SEM_RECEBIVEL')
  }finally{sqlite.close()}
})
test('reparo cria uma entrada vinculada sem outro recebimento e mantém histórico e caixa cliente', async () => {
  const {sqlite,db,executar}=banco()
  try {
    const cliente=sqlite.prepare("SELECT * FROM lancamentos WHERE id='cliente'").get()
    executar(sqlRepararEntradaReembolso('reembolso'));executar(sqlRepararEntradaReembolso('reembolso'))
    const [r]=await carregarVinculosReembolso(db)
    assert.equal(r.entrada_id,'entrada-reembolso:reembolso');assert.equal(r.recebido_centavos,158200)
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM lancamentos WHERE tipo_caixa='SHARE' AND fluxo='ENTRADA'").get().n,1)
    assert.deepEqual(sqlite.prepare("SELECT * FROM lancamentos WHERE id='cliente'").get(),cliente)
    assert.equal(sqlite.prepare("SELECT reembolso_quitado FROM lancamentos WHERE id='saida'").get().reembolso_quitado,1)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM auditoria_financeira').get().n,1)
  }finally{sqlite.close()}
})
test('parcela confirmada parcial não vira quitação; estorno é excluído e reparo recebido é recusado', async () => {
  const {sqlite,db,executar}=banco()
  try {
    sqlite.exec(`UPDATE contas_areceber SET status='EM_ABERTO'; INSERT INTO rateio_despesas VALUES('r',
      '[{"conta_receber_id":"cr","status":"CONFIRMADO","valor_centavos":50000},{"conta_receber_id":"cr","status":"ESTORNADO","valor_centavos":108200}]');`)
    const [r]=await carregarVinculosReembolso(db);assert.equal(r.status,'PARCIAL');assert.equal(r.saldo_centavos,108200)
    assert.throws(()=>executar(sqlRepararEntradaReembolso('reembolso')))
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos').get().n,2)
    sqlite.exec("UPDATE contas_areceber SET status='CANCELADO'")
    assert.equal((await carregarVinculosReembolso(db))[0].status,'CANCELADO')
  }finally{sqlite.close()}
})

test('programação gera saída, entrada Share, obrigação cliente e recebível pareados uma única vez', async () => {
  const {sqlite,db}=banco()
  try {
    sqlite.exec(`DELETE FROM reembolsos; DELETE FROM contas_areceber; DELETE FROM lancamentos WHERE id='cliente';
      ALTER TABLE reembolsos ADD COLUMN idempotency_key TEXT;
      CREATE UNIQUE INDEX reembolso_chave ON reembolsos(idempotency_key);
      CREATE TABLE recibos(id TEXT PRIMARY KEY,tipo_recibo TEXT,lancamento_id TEXT,valor INTEGER,descricao TEXT,
        data_emissao TEXT,data_vencimento TEXT,numero_recibo TEXT,url_recibo TEXT,categoria_movimentacao_id TEXT,
        numero_documento_anexo TEXT,numero_voo TEXT,holding_id TEXT,categoria_nome TEXT);
      UPDATE lancamentos SET aeronave_id='av', cotista_aeronave_id='cotista';
      INSERT INTO recibos VALUES('rec','recibo_reembolso','saida',158200,'Despesa','2026-12-01','2026-12-07','REC-TESTE001/26',NULL,NULL,NULL,NULL,NULL,'Despesa');`)
    const colunas = {
      reembolsos: ['criado_por'],
      contas_areceber: ['descricao','categoria_nome','aeronave_id','cotista_id','origem_tipo','origem_id','criado_por'],
      auditoria_financeira: ['usuario_id'],
    }
    for (const [tabela, campos] of Object.entries(colunas)) for (const campo of campos)
      sqlite.exec(`ALTER TABLE ${tabela} ADD COLUMN ${campo} TEXT`)
    // Falha em uma perna não deixa uma entrada solta nem obrigação duplicada.
    sqlite.exec("CREATE TRIGGER falhar_recebivel BEFORE INSERT ON contas_areceber BEGIN SELECT RAISE(ABORT,'falha teste'); END;")
    await assert.rejects(()=>programarReciboReembolso(db,'rec',{},null),/falha teste/)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos').get().n,1)
    sqlite.exec('DROP TRIGGER falhar_recebivel')
    const result=await programarReciboReembolso(db,'rec',{},null)
    await programarReciboReembolso(db,'rec',{},null)
    const cr=sqlite.prepare('SELECT * FROM contas_areceber WHERE id=?').get(result.conta_receber_id)
    const entrada=sqlite.prepare('SELECT * FROM lancamentos WHERE id=?').get(cr.lancamentos_id)
    assert.equal(entrada.tipo_caixa,'SHARE');assert.equal(entrada.fluxo,'ENTRADA');assert.equal(entrada.status,'EM_ABERTO')
    assert.equal(entrada.valor_centavos,158200)
    assert.equal(entrada.escopo_financeiro,'CAIXA_SHARE')
    const clienteLancamento=sqlite.prepare('SELECT * FROM lancamentos WHERE id=?').get(result.lancamento_cliente_id)
    assert.equal(clienteLancamento.escopo_financeiro,'FINANCEIRO');assert.equal(clienteLancamento.tipo_caixa,'CLIENTE')
    assert.notEqual(cr.lancamentos_id,result.lancamento_cliente_id)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos').get().n,3)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM reembolsos').get().n,1)
  }finally{sqlite.close()}
})

test('nova despesa Share reembolsável gera entrada automaticamente sem duplicar custo e rateio', async () => {
  const {sqlite,db}=banco()
  try {
    sqlite.exec(`DELETE FROM lancamentos; DELETE FROM reembolsos; DELETE FROM contas_areceber;
      CREATE TABLE aeronave(id TEXT PRIMARY KEY);
      CREATE TABLE cliente(id TEXT PRIMARY KEY,razao_social TEXT);
      CREATE TABLE hold_socios(id TEXT PRIMARY KEY,holding_id TEXT,nome TEXT);
      CREATE TABLE holdings(id TEXT PRIMARY KEY,nome TEXT);
      CREATE TABLE cotista_aeronave(id TEXT PRIMARY KEY,cliente_id TEXT,socio_id TEXT,aeronave_id TEXT,percentual_sociedade REAL,status TEXT,codigo_cliente TEXT);
      INSERT INTO aeronave VALUES('av'); INSERT INTO cliente VALUES('cl','Cliente');
      INSERT INTO cotista_aeronave VALUES('cotista','cl',NULL,'av',100,'ATIVO','TESTE');
      CREATE TABLE categoria_movimentacao_cliente(id TEXT PRIMARY KEY,nome TEXT);
      INSERT INTO categoria_movimentacao_cliente VALUES('cat-cliente','Manutenção');
      CREATE TABLE categoria_movimentacao_share(id TEXT PRIMARY KEY,nome TEXT,grupo_categoria TEXT,categoria_cliente_id TEXT);
      INSERT INTO categoria_movimentacao_share VALUES('cat-share','Manutenção','REEMBOLSO','cat-cliente');
      CREATE TABLE contas_apagar(id TEXT PRIMARY KEY,lancamentos_id TEXT,data_vencimento TEXT,valor_centavos INTEGER,
        categoria_id TEXT,categoria_nome TEXT,colaborador_id TEXT,descricao TEXT,aeronave_id TEXT,fornecedor_id TEXT,
        cotista_id TEXT,criado_por TEXT,origem_tipo TEXT,idempotency_key TEXT,status TEXT);`)
    const colunas = {
      reembolsos: ['colaborador_id','idempotency_key','criado_por'],
      contas_areceber: ['descricao','categoria_nome','aeronave_id','cotista_id','origem_tipo','criado_por'],
      rateio_despesas: ['lancamento_id','cotista_id','aeronave_id','data_emissao','data_vencimento','periodicidade','categoria_id','categoria_nome',
        'subcategoria_1','subcategoria_2','subcategoria_3','subcategoria_4','tipo_rateio','percentual_sociedade','percentual_uso',
        'valor_total_centavos','valor_rateado_centavos','valor_pago_real_centavos','pago_por','pago_diretamente','status','descricao_despesa',
        'numero_nf','url_nf','numero_recibo','url_recibo','numero_doc','url_doc','numero_demonstrativo','url_demonstrativo',
        'numero_boleto','url_boleto','origem_tipo','origem_id','fornecedor_id','observacoes','criado_por'],
      auditoria_financeira: ['usuario_id'],
    }
    for (const [tabela,campos] of Object.entries(colunas)) for(const campo of campos) sqlite.exec(`ALTER TABLE ${tabela} ADD COLUMN ${campo} TEXT`)
    const body={tipo_caixa:'SHARE',descricao:'Despesa reembolsável',valor_centavos:100000,data_emissao:'2026-12-01',
      data_vencimento:'2026-12-07',aeronave_id:'av',cotista_aeronave_id:'cotista',categoria_id:'cat-share',
      categoria_cliente_id:'cat-cliente',reembolsavel:true,idempotency_key:'nova-despesa'}
    const criada=await createExpense(db,body,null,{internal:true})
    await createExpense(db,body,null,{internal:true})
    const cr=sqlite.prepare('SELECT * FROM contas_areceber').get()
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM reembolsos').get().n,1)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM rateio_despesas').get().n,1)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos').get().n,3)
    assert.equal(sqlite.prepare('SELECT fluxo FROM lancamentos WHERE id=?').get(cr.lancamentos_id).fluxo,'ENTRADA')
    assert.equal(sqlite.prepare('SELECT lancamento_origem_id FROM reembolsos').get().lancamento_origem_id,criada.id)
    const reembolsoRow=sqlite.prepare('SELECT * FROM reembolsos').get()
    assert.equal(sqlite.prepare('SELECT escopo_financeiro FROM lancamentos WHERE id=?').get(reembolsoRow.lancamento_cliente_id).escopo_financeiro,'FINANCEIRO')
    assert.equal(sqlite.prepare('SELECT escopo_financeiro FROM lancamentos WHERE id=?').get(cr.lancamentos_id).escopo_financeiro,'CAIXA_SHARE')
  }finally{sqlite.close()}
})
