import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { pagamentosFolhaRoutes } from '../src/financeiro/pagamentosFolhaRoutes.ts'
import { validarHolerite, nomeHoleriteCorresponde, identidadeHoleriteCorresponde } from '../src/financeiro/holerite.ts'
import { extrairHolerite } from '../src/financeiro/holeriteOcr.ts'
import { validarRegistroPagamentoFolha } from '../src/financeiro/pagamentosFolha.ts'
import { readFileSync } from 'node:fs'

const leitura = () => ({ nomeColaborador:'ANA MARIA SILVA',cpf:null,matricula:'123',empresaNome:'Empresa teste',cnpj:null,
  ano:2026,mes:12,tipoPagamento:'SALARIO',parcelaDecimoTerceiro:null,totalVencimentosCentavos:500000,
  totalDescontosCentavos:50000,totalLiquidoCentavos:450000,salarioBaseCentavos:500000,
  baseInssCentavos:500000,baseFgtsCentavos:500000,fgtsCentavos:40000,baseIrrfCentavos:null,
  rubricas:[{codigo:'1',descricao:'Salário',referencia:'30 dias',vencimentosCentavos:500000,descontosCentavos:null},
    {codigo:'2',descricao:'Desconto',referencia:null,vencimentosCentavos:null,descontosCentavos:50000}],
  camposAdicionais:[{rotulo:'Cargo',valor:'Administrativo'}],avisos:[],rotuloPagamento:'SALARIO' })
const respostaGemini = dados => Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(dados)}]}}]})
const anexo='/api/financeiro/pagamentos-folha/anexos?key=financeiro/pagamentos-folha/de09adbe-953a-45eb-b5a1-c24656b59b77/2026/12/emp/holerite/abc.pdf'
const payload=(extra={})=>({user_id:'emp',ano:2026,mes:12,data_pagamento:null,conta_pagamento_id:null,
  observacoes:null,holerite_url:anexo,holerite_dados:leitura(),comprovante_url:null,
  itens:[{rotulo:'SALARIO',tipo_pagamento:'SALARIO',valor_centavos:450000}],idempotency_key:'folha-teste',...extra})

function banco() {
  const sqlite=new DatabaseSync(':memory:')
  sqlite.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE empresa(id TEXT PRIMARY KEY); INSERT INTO empresa VALUES('de09adbe-953a-45eb-b5a1-c24656b59b77');
    CREATE TABLE user_profiles(id TEXT PRIMARY KEY,nome_completo TEXT,nome_exibicao TEXT,status TEXT,tipo_user TEXT);
    INSERT INTO user_profiles VALUES('admin','Gestor Teste',NULL,'ATIVO','admin'),('rh','Pessoa RH',NULL,'ATIVO','rh'),('emp','Ana Maria Silva',NULL,'ATIVO','colaborador');
    CREATE TABLE usuarios_funcoes(user_id TEXT,funcao TEXT);
    CREATE TABLE contratos_trabalho(user_id TEXT,empresa_id TEXT,status TEXT);
    CREATE TABLE usuarios_empresas(usuario_id TEXT,empresa_id TEXT,status TEXT);
    INSERT INTO usuarios_empresas VALUES('admin','de09adbe-953a-45eb-b5a1-c24656b59b77','ATIVO'),('rh','de09adbe-953a-45eb-b5a1-c24656b59b77','ATIVO'),('emp','de09adbe-953a-45eb-b5a1-c24656b59b77','ATIVO');
    CREATE TABLE contas_bancarias(id TEXT PRIMARY KEY,ativo INTEGER,tipo_caixa TEXT);
    INSERT INTO contas_bancarias VALUES('banco',1,'SHARE'),('holding',1,'HOLDING');
    CREATE TABLE pagamentos_folha(id TEXT PRIMARY KEY,empresa_id TEXT REFERENCES empresa(id),folha_id TEXT,user_id TEXT REFERENCES user_profiles(id),
      tipo_pagamento TEXT,rotulo TEXT,competencia_ano INTEGER,competencia_mes INTEGER,valor_centavos INTEGER,data_prevista TEXT,
      data_pagamento TEXT,status TEXT,comprovante_url TEXT,holerite_url TEXT,conta_pagamento_id TEXT REFERENCES contas_bancarias(id),observacoes TEXT,
      idempotency_key TEXT,criado_por TEXT REFERENCES user_profiles(id),aprovado_por TEXT REFERENCES user_profiles(id),aprovado_em TEXT,
      atualizado_em TEXT, UNIQUE(empresa_id,user_id,competencia_ano,competencia_mes,rotulo));
    CREATE TABLE lancamentos_financeiros_rh(id TEXT PRIMARY KEY,empresa_id TEXT REFERENCES empresa(id),origem_tipo TEXT,origem_id TEXT,tipo TEXT,
      descricao TEXT,valor_centavos INTEGER,data_vencimento TEXT,data_pagamento TEXT,status TEXT,conta_pagamento_id TEXT REFERENCES contas_bancarias(id),
      criado_por TEXT REFERENCES user_profiles(id),aprovado_por TEXT REFERENCES user_profiles(id),aprovado_em TEXT,idempotency_key TEXT,atualizado_em TEXT,
      UNIQUE(origem_tipo,origem_id));
    CREATE TABLE decimo_terceiro(id TEXT PRIMARY KEY,empresa_id TEXT,user_id TEXT,ano INTEGER,parcela TEXT,meses_trabalhados INTEGER,
      salario_base_centavos INTEGER,media_variaveis_centavos INTEGER,valor_bruto_centavos INTEGER,inss_centavos INTEGER,irrf_centavos INTEGER,
      valor_liquido_centavos INTEGER,data_pagamento TEXT,status TEXT,aprovado_por TEXT,aprovado_em TEXT,atualizado_em TEXT,
      UNIQUE(empresa_id,user_id,ano,parcela));`)
  sqlite.exec('ALTER TABLE user_profiles ADD COLUMN cpf TEXT')
  sqlite.exec(readFileSync(new URL('../migrations/20261204_holerite_dados_folha.sql',import.meta.url),'utf8'))
  sqlite.exec(readFileSync(new URL('../migrations/20261207_pagamentos_folha_comprovantes.sql',import.meta.url),'utf8'))
  const db={prepare(sql){let args=[];return {bind(...a){args=a;return this},async first(){return sqlite.prepare(sql).get(...args)||null},
    async all(){return {results:sqlite.prepare(sql).all(...args)}},async run(){return {meta:sqlite.prepare(sql).run(...args)}}}},
    async batch(statements){sqlite.exec('BEGIN');try{const result=[];for(const s of statements)result.push(await s.run());sqlite.exec('COMMIT');return result}catch(e){sqlite.exec('ROLLBACK');throw e}}}
  const app=new Hono().use('*',async(c,next)=>{c.set('userId',c.req.header('x-actor')||'admin');await next()}).route('/',pagamentosFolhaRoutes)
  const env={SHARE_DB:db,GEMINI_API_KEY:'chave-sintetica',CACHE_KV:{},RATE_LIMITER:{idFromName:x=>x,get:()=>({fetch:async()=>Response.json({allowed:true})})}}
  const post=(body,actor='admin')=>app.request('/pagamentos-folha',{method:'POST',headers:{authorization:'Bearer teste','content-type':'application/json','x-actor':actor},body:JSON.stringify(body)},env)
  return {sqlite,app,env,post}
}

test('leitura conserva rubricas/bases sem somar FGTS aos descontos; divergências são recusadas',()=>{
  const dados=validarHolerite(leitura());assert.equal(dados.fgtsCentavos,40000);assert.equal(dados.rubricas.length,2)
  assert.equal(dados.totalLiquidoCentavos,450000)
  assert.throws(()=>validarHolerite({...leitura(),totalLiquidoCentavos:490000}),/nao_conferem/)
  assert.throws(()=>validarHolerite({...leitura(),multiplosColaboradores:true}),/um_holerite/)
  assert.equal(nomeHoleriteCorresponde('ANA MARIA SILVA',['Ana Maria Silva']),true)
  assert.equal(nomeHoleriteCorresponde('ANA MARIA',['Ana Maria Silva']),false)
})
test('leitura de PDF/imagem usa o conteúdo correto e rejeita resposta truncada',async()=>{
  for(const mime of ['application/pdf','image/png']){
    const dados=await extrairHolerite(new TextEncoder().encode('documento fictício').buffer,mime,'chave',async(url,options)=>{
      assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent')
      assert.equal(options.headers['x-goog-api-key'],'chave')
      const body=JSON.parse(options.body);assert.equal(body.contents[0].parts[0].inlineData.mimeType,mime)
      assert.equal(new TextDecoder().decode(Uint8Array.from(atob(body.contents[0].parts[0].inlineData.data),c=>c.charCodeAt(0))),'documento fictício')
      assert.equal(body.generationConfig.responseFormat.text.mimeType,'APPLICATION_JSON')
      return respostaGemini(leitura())
    });assert.equal(dados.nomeColaborador,'ANA MARIA SILVA')
  }
  await assert.rejects(()=>extrairHolerite(new ArrayBuffer(1),'application/pdf','chave',async()=>Response.json({candidates:[{finishReason:'MAX_TOKENS'}]})),/incompleta/)
})
test('anexar holerite não dá baixa: registro padrão fica pendente e preserva dados completos',async()=>{
  const {sqlite,post}=banco();try{
    const result=await post(payload());assert.equal(result.status,200,await result.text())
    const p=sqlite.prepare('SELECT * FROM pagamentos_folha').get(), l=sqlite.prepare('SELECT * FROM lancamentos_financeiros_rh').get()
    assert.equal(p.status,'PENDENTE');assert.equal(p.data_pagamento,null);assert.equal(l.status,'AGUARDANDO_APROVACAO')
    const dados=JSON.parse(p.holerite_dados_json);assert.equal(dados.rubricas.length,2);assert.equal(dados.camposAdicionais[0].valor,'Administrativo')
    assert.equal(p.valor_centavos,450000)
  }finally{sqlite.close()}
})
test('pendente pode virar pago atomicamente e repetição não duplica nem altera pagamento quitado',async()=>{
  const {sqlite,post}=banco();try{
    assert.equal((await post(payload())).status,200)
    const pago=payload({status_pagamento:'PAGO',data_prevista:'2026-12-03',data_pagamento:'2026-12-04',conta_pagamento_id:'banco',idempotency_key:'baixa'})
    const result=await post(pago);assert.equal(result.status,200,await result.text())
    assert.equal((await post(pago)).status,200)
    for(const tabela of ['pagamentos_folha','lancamentos_financeiros_rh']){
      const row=sqlite.prepare(`SELECT * FROM ${tabela}`).get();assert.equal(row.status,'PAGO');assert.equal(row.data_pagamento,'2026-12-04');assert.equal(row.aprovado_por,'admin')
      assert.equal(sqlite.prepare(`SELECT COUNT(*) n FROM ${tabela}`).get().n,1)
    }
    assert.equal(sqlite.prepare('SELECT data_prevista FROM pagamentos_folha').get().data_prevista,'2026-12-03')
    assert.equal((await post(payload({idempotency_key:'alterar-depois'}))).status,409)
  }finally{sqlite.close()}
})
test('já pago ao importar exige conta/data, respeita permissão e não transfere dados de outro empregado',async()=>{
  const {sqlite,post}=banco();try{
    assert.equal((await post(payload({status_pagamento:'PAGO'}))).status,400)
    const pago=payload({status_pagamento:'PAGO',data_pagamento:'2026-12-04',conta_pagamento_id:'banco'})
    assert.equal((await post(pago,'rh')).status,403)
    assert.equal((await post({...pago,holerite_dados:{...leitura(),nomeColaborador:'OUTRA PESSOA'}})).status,409)
    assert.equal((await post({...pago,conta_pagamento_id:'holding'})).status,400)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,0)
    assert.equal((await post(pago)).status,200)
  }finally{sqlite.close()}
})
test('RH prepara pendente e Financeiro autorizado dá baixa preservando autoria original',async()=>{
  const {sqlite,post}=banco();try{
    assert.equal((await post(payload(),'rh')).status,200)
    assert.equal((await post(payload({status_pagamento:'PAGO',data_pagamento:'2026-12-04',conta_pagamento_id:'banco',idempotency_key:'baixa-financeiro'}))).status,200)
    for(const tabela of ['pagamentos_folha','lancamentos_financeiros_rh']){
      const row=sqlite.prepare(`SELECT criado_por,aprovado_por,status FROM ${tabela}`).get()
      assert.equal(row.criado_por,'rh');assert.equal(row.aprovado_por,'admin');assert.equal(row.status,'PAGO')
    }
  }finally{sqlite.close()}
})
test('dados de leitura precisam coincidir com competência, destino e líquido registrado',()=>{
  assert.equal(validarRegistroPagamentoFolha(payload({mes:11})).erro,'holerite_competencia_incompativel')
  assert.equal(validarRegistroPagamentoFolha(payload({itens:[{rotulo:'SALARIO',tipo_pagamento:'SALARIO',valor_centavos:500000}]})).erro,'liquido_ou_destino_divergente_do_holerite')
  assert.equal(validarRegistroPagamentoFolha(payload({comprovantes:[{rotulo:'FERIAS',url:anexo.replace('/holerite/','/comprovante/')}]})).erro,'comprovante_sem_pagamento')
})
test('múltiplos comprovantes ficam vinculados às rubricas corretas e são substituídos sem duplicação',async()=>{
  const {sqlite,post}=banco();try{
    const comprovantes=[
      {rotulo:'HORAS_VOO',url:anexo.replace('holerite/abc.pdf','comprovante/voo.pdf')},
      {rotulo:'13_P2',url:anexo.replace('holerite/abc.pdf','comprovante/decimo.pdf')},
      {rotulo:'FERIAS',url:anexo.replace('holerite/abc.pdf','comprovante/ferias.pdf')},
      {rotulo:'FERIAS',url:anexo.replace('holerite/abc.pdf','comprovante/ferias-extra.pdf')},
    ]
    const itens=[
      {rotulo:'HORAS_VOO',tipo_pagamento:'OUTRO',valor_centavos:10000},
      {rotulo:'13_P2',tipo_pagamento:'DECIMO_TERCEIRO',valor_centavos:20000},
      {rotulo:'FERIAS',tipo_pagamento:'FERIAS',valor_centavos:30000},
    ]
    const primeira=await post(payload({holerite_url:null,holerite_dados:null,itens,comprovante_url:comprovantes[0].url,comprovantes}))
    assert.equal(primeira.status,200,await primeira.text())
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha_comprovantes').get().n,4)
    assert.deepEqual(sqlite.prepare(`SELECT p.rotulo, COUNT(c.id) AS total FROM pagamentos_folha p
      LEFT JOIN pagamentos_folha_comprovantes c ON c.pagamento_id=p.id GROUP BY p.rotulo ORDER BY p.rotulo`).all().map(row=>({rotulo:row.rotulo,total:row.total})),[
      {rotulo:'13_P2',total:1},{rotulo:'FERIAS',total:2},{rotulo:'HORAS_VOO',total:1},
    ])
    const alterada=comprovantes.filter(item=>item.rotulo!=='FERIAS').concat({rotulo:'FERIAS',url:anexo.replace('holerite/abc.pdf','comprovante/ferias-nova.pdf')})
    const segunda=await post(payload({holerite_url:null,holerite_dados:null,itens,comprovante_url:alterada[0].url,comprovantes:alterada,idempotency_key:'nova-chave'}))
    assert.equal(segunda.status,200,await segunda.text())
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha_comprovantes').get().n,3)
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM pagamentos_folha_comprovantes WHERE url LIKE '%ferias-nova.pdf'").get().n,1)
  }finally{sqlite.close()}
})
test('13º quitado atualiza a parcela e bloqueia mudança posterior; novos rótulos seguem os tipos corretos',async()=>{
  const {sqlite,post}=banco();try{
    const dados={...leitura(),tipoPagamento:'DECIMO_TERCEIRO',parcelaDecimoTerceiro:'SEGUNDA',rotuloPagamento:'13_P2'}
    const body=payload({holerite_dados:dados,itens:[{rotulo:'13_P2',tipo_pagamento:'DECIMO_TERCEIRO',valor_centavos:450000}],status_pagamento:'PAGO',data_pagamento:'2026-12-04',conta_pagamento_id:'banco'})
    const result=await post(body);assert.equal(result.status,200,await result.text())
    const row=sqlite.prepare('SELECT * FROM decimo_terceiro').get();assert.equal(row.status,'PAGO');assert.equal(row.parcela,'SEGUNDA');assert.equal(row.aprovado_por,'admin')
    assert.equal((await post({...body,status_pagamento:'PENDENTE'})).status,409)
    for(const tipo of ['RESCISAO','ADIANTAMENTO']) assert.ok('valor' in validarRegistroPagamentoFolha(payload({holerite_dados:null,holerite_url:null,itens:[{rotulo:tipo,tipo_pagamento:tipo,valor_centavos:100}]})))
  }finally{sqlite.close()}
})
test('OCR autenticado valida identidade e formato sem criar pagamento nem enviar a terceiros não configurados',async()=>{
  const {sqlite,app,env}=banco();const original=globalThis.fetch;let chamadas=0
  try{
    globalThis.fetch=async()=>{chamadas++;return respostaGemini(leitura())}
    const executar=(nome,mime,actor='admin')=>{const form=new FormData();form.append('arquivo',new Blob([nome],{type:mime}),'holerite.pdf');form.append('user_id','emp');return app.request('/pagamentos-folha/ler-holerite',{method:'POST',headers:{authorization:'Bearer teste','x-actor':actor},body:form},env)}
    assert.equal((await executar('%PDF-1.7\nconteudo sintetico','application/pdf')).status,200)
    assert.equal(chamadas,1);assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,0)
    assert.equal((await executar('nao e PDF','application/pdf')).status,415)
    assert.equal((await executar('%PDF-1.7','application/pdf','emp')).status,403)
    assert.equal(chamadas,1)
  }finally{globalThis.fetch=original;sqlite.close()}
})
test('falha no lançamento RH reverte também o pagamento e o holerite',async()=>{
  const {sqlite,post}=banco();try{
    sqlite.exec("CREATE TRIGGER falhar BEFORE INSERT ON lancamentos_financeiros_rh BEGIN SELECT RAISE(ABORT,'falha teste'); END;")
    assert.equal((await post(payload())).status,503)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,0)
  }finally{sqlite.close()}
})
test('uma baixa concorrente impede edição parcial ou inclusão de novos itens após a quitação',async()=>{
  const {sqlite,post,env}=banco();try{
    assert.equal((await post(payload())).status,200)
    const batch=env.SHARE_DB.batch.bind(env.SHARE_DB)
    env.SHARE_DB.batch=async stmts=>{
      sqlite.exec("UPDATE pagamentos_folha SET status='PAGO';UPDATE lancamentos_financeiros_rh SET status='PAGO'")
      return batch(stmts)
    }
    const editar=payload({itens:[...payload().itens,{rotulo:'EXTRA',tipo_pagamento:'OUTRO',valor_centavos:10000}]})
    assert.equal((await post(editar)).status,409)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,1)
    assert.equal(sqlite.prepare('SELECT status FROM pagamentos_folha').get().status,'PAGO')
  }finally{sqlite.close()}
})

test('duas empresas sem vínculos: usa Share automaticamente para ler, anexar e registrar sem inventar vínculo', async () => {
  const {sqlite,app,env,post}=banco(); const original=globalThis.fetch
  try {
    sqlite.exec("INSERT INTO empresa VALUES('outra'); DELETE FROM usuarios_empresas;")
    const headers={authorization:'Bearer teste'}
    const listagem=await app.request('/pagamentos-folha?ano=2026&mes=12',{headers},env)
    const opcoes=await listagem.json()
    assert.equal(opcoes.empresas.length,1); assert.equal(opcoes.empresa_id,'de09adbe-953a-45eb-b5a1-c24656b59b77'); assert.equal(opcoes.pagamentos.length,0)
    globalThis.fetch=async()=>respostaGemini(leitura())
    const form=new FormData();form.append('arquivo',new Blob(['%PDF-1.7\nsintetico'],{type:'application/pdf'}),'holerite.pdf');form.append('user_id','emp')
    const ocr=await app.request('/pagamentos-folha/ler-holerite',{method:'POST',headers,body:form},env)
    assert.equal(ocr.status,200,await ocr.text())
    const objetos=new Map();env.SHARE_FILES={put:async(key,bytes,options)=>objetos.set(key,{body:bytes,...options}),get:async key=>objetos.get(key)}
    form.append('tipo','holerite');form.append('ano','2026');form.append('mes','12')
    const upload=await app.request('/pagamentos-folha/anexos',{method:'POST',headers,body:form},env)
    assert.equal(upload.status,201); const {url}=await upload.json()
    assert.match(decodeURIComponent(url),/de09adbe-953a-45eb-b5a1-c24656b59b77\/2026\/12\/emp\/holerite/)
    assert.equal((await app.request(url.replace('/api/financeiro',''),{headers},env)).status,200)
    const registro=await post(payload({holerite_url:url}))
    assert.equal(registro.status,200,await registro.text())
    assert.equal(sqlite.prepare('SELECT empresa_id,status FROM pagamentos_folha').get().empresa_id,'de09adbe-953a-45eb-b5a1-c24656b59b77')
    assert.equal(sqlite.prepare('SELECT status FROM pagamentos_folha').get().status,'PENDENTE')
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM usuarios_empresas').get().n,0)
  } finally {globalThis.fetch=original;sqlite.close()}
})
test('seleção não contorna empresa do colaborador nem escopo do gestor', async () => {
  const {sqlite,app,env,post}=banco()
  try {
    sqlite.exec("INSERT INTO empresa VALUES('outra')")
    assert.equal((await app.request('/pagamentos-folha?ano=2026&mes=12&empresa_id=outra',{headers:{authorization:'Bearer teste'}},env)).status,403)
    assert.equal((await post(payload({empresa_id:'outra'}))).status,404)
    sqlite.exec("DELETE FROM usuarios_empresas WHERE usuario_id='admin'")
    assert.equal((await post(payload({empresa_id:'outra'}))).status,404)
    assert.equal((await post(payload({empresa_id:'inexistente'}))).status,404)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,0)
  }finally{sqlite.close()}
})
test('leitura e registro recusam CNPJ diferente da empresa selecionada', async () => {
  const {sqlite,app,env,post}=banco();const original=globalThis.fetch
  try {
    sqlite.exec("ALTER TABLE empresa ADD COLUMN cnpj TEXT; UPDATE empresa SET cnpj='12.345.678/0001-90'")
    const dados={...leitura(),cnpj:'98.765.432/0001-10'}
    globalThis.fetch=async()=>respostaGemini(dados)
    const form=new FormData();form.append('arquivo',new Blob(['%PDF-1.7'],{type:'application/pdf'}),'holerite.pdf');form.append('user_id','emp')
    const r=await app.request('/pagamentos-folha/ler-holerite',{method:'POST',headers:{authorization:'Bearer teste'},body:form},env)
    assert.equal(r.status,409);assert.equal((await r.json()).error,'holerite_de_outra_empresa')
    assert.equal((await post(payload({empresa_id:'de09adbe-953a-45eb-b5a1-c24656b59b77',holerite_dados:dados}))).status,409)
    assert.equal((await post(payload({empresa_id:'de09adbe-953a-45eb-b5a1-c24656b59b77',holerite_dados:{...dados,cnpj:'12345678000190'}}))).status,200)
  }finally{globalThis.fetch=original;sqlite.close()}
})
test('listar e excluir competência usam Share automaticamente e preservam registros históricos da outra empresa', async () => {
  const {sqlite,app,env,post}=banco()
  try {
    sqlite.exec("INSERT INTO empresa VALUES('outra'); DELETE FROM usuarios_empresas")
    assert.equal((await post(payload({empresa_id:'de09adbe-953a-45eb-b5a1-c24656b59b77'}))).status,200)
    assert.equal((await post(payload({empresa_id:'outra',holerite_url:anexo.replace('/de09adbe-953a-45eb-b5a1-c24656b59b77/','/outra/')}))).status,404)
    sqlite.exec("INSERT INTO pagamentos_folha (id,empresa_id,user_id,status,competencia_ano,competencia_mes,rotulo) VALUES ('historico-outra','outra','emp','PENDENTE',2026,12,'SALARIO')")
    const headers={authorization:'Bearer teste'}
    const r=await app.request('/pagamentos-folha?ano=2026&mes=12',{headers},env)
    const dados=await r.json();assert.equal(dados.pagamentos.length,1);assert.equal(dados.pagamentos[0].empresa_id,'de09adbe-953a-45eb-b5a1-c24656b59b77')
    const excluir=await app.request('/pagamentos-folha?user_id=emp&ano=2026&mes=12',{method:'DELETE',headers},env)
    assert.equal(excluir.status,200)
    assert.equal(sqlite.prepare('SELECT empresa_id FROM pagamentos_folha').get().empresa_id,'outra')
  }finally{sqlite.close()}
})

test('Gemini recusa bloqueio, resposta vazia, JSON inválido e falha HTTP sem aceitar resultado parcial', async () => {
  const bytes=new TextEncoder().encode('%PDF-1.7').buffer
  for(const result of [
    {promptFeedback:{blockReason:'SAFETY'}},
    {candidates:[{finishReason:'MAX_TOKENS',content:{parts:[{text:JSON.stringify(leitura())}]}}]},
    {candidates:[{finishReason:'STOP',content:{parts:[{text:'raciocínio',thought:true}]}}]},
    {candidates:[{finishReason:'STOP',content:{parts:[{text:'JSON inválido'}]}}]},
  ]) await assert.rejects(()=>extrairHolerite(bytes,'application/pdf','teste',async()=>Response.json(result)))
  for(const status of [401,429,503]) await assert.rejects(()=>extrairHolerite(bytes,'application/pdf','teste',async()=>new Response('',{status})),/indisponivel/)
})
test('leitura exige GEMINI_API_KEY e não usa ANTHROPIC_API_KEY como alternativa', async () => {
  const {sqlite,app,env}=banco()
  try{
    delete env.GEMINI_API_KEY;env.ANTHROPIC_API_KEY='chave-que-nao-deve-ser-usada'
    const r=await app.request('/pagamentos-folha/ler-holerite',{method:'POST',headers:{authorization:'Bearer teste'}},env)
    assert.equal(r.status,503);assert.equal((await r.json()).error,'leitura_holerite_indisponivel')
  }finally{sqlite.close()}
})
test('gestor ou colaborador vinculado somente a outra empresa não opera a folha Share', async () => {
  const {sqlite,app,env,post}=banco()
  try{
    sqlite.exec("INSERT INTO empresa VALUES('outra'); UPDATE usuarios_empresas SET empresa_id='outra' WHERE usuario_id='admin'")
    assert.equal((await app.request('/pagamentos-folha?ano=2026&mes=12',{headers:{authorization:'Bearer teste'}},env)).status,403)
    assert.equal((await post(payload())).status,404)
    sqlite.exec("DELETE FROM usuarios_empresas WHERE usuario_id='admin'; UPDATE usuarios_empresas SET empresa_id='outra' WHERE usuario_id='emp'")
    assert.equal((await post(payload())).status,404)
  }finally{sqlite.close()}
})

test('identidade aceita duas vias ou CPF coincidente, mas rejeita nome parcial e CPF divergente',()=>{
  const perfil={nome_completo:'Ana Maria da Silva',nome_exibicao:'Ana',cpf:'123.456.789-09'}
  assert.equal(identidadeHoleriteCorresponde({nomeColaborador:'ANA MARIA DA SILVA ANA MARIA DA SILVA',cpf:null},perfil),true)
  assert.equal(identidadeHoleriteCorresponde({nomeColaborador:'ANA MARIA',cpf:null},perfil),false)
  assert.equal(identidadeHoleriteCorresponde({nomeColaborador:'Ana',cpf:null},perfil),false)
  assert.equal(identidadeHoleriteCorresponde({nomeColaborador:'Nome com erro na leitura',cpf:'12345678909'},perfil),true)
  assert.equal(identidadeHoleriteCorresponde({nomeColaborador:'ANA MARIA DA SILVA',cpf:'111.444.777-35'},perfil),false)
  assert.equal(identidadeHoleriteCorresponde({nomeColaborador:'ANA MARIA DA SILVA',cpf:'00000000000'},perfil),false)
})
test('divergência na primeira leitura dispara identificação independente sem informar nome esperado à IA',async()=>{
  const {sqlite,app,env}=banco();const original=globalThis.fetch;let chamadas=0
  try{
    const bytes='%PDF-1.7\nholerite sintetico em duas vias'
    globalThis.fetch=async(_url,options)=>{
      chamadas++;const body=JSON.parse(options.body)
      assert.equal(atob(body.contents[0].parts[0].inlineData.data),bytes)
      if(chamadas===1) return respostaGemini({...leitura(),nomeColaborador:'EMPRESA TESTE'})
      assert.equal(JSON.stringify(body).includes('ANA MARIA SILVA'),false)
      return respostaGemini({nomeColaborador:'ANA MARIA SILVA',cpf:null,multiplosColaboradores:false})
    }
    const form=new FormData();form.append('arquivo',new Blob([bytes],{type:'application/pdf'}),'duas-vias.pdf');form.append('user_id','emp')
    const r=await app.request('/pagamentos-folha/ler-holerite',{method:'POST',headers:{authorization:'Bearer teste'},body:form},env)
    assert.equal(r.status,200,await r.clone().text());const dados=(await r.json()).leitura
    assert.equal(dados.nomeColaborador,'ANA MARIA SILVA');assert.equal(dados.totalLiquidoCentavos,450000)
    assert.equal(chamadas,2);assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,0)
  }finally{globalThis.fetch=original;sqlite.close()}
})
test('releitura não libera outro empregado nem documento com pessoas diferentes',async()=>{
  const {sqlite,app,env}=banco();const original=globalThis.fetch
  try{
    for(const multiplo of [false,true]){
      let chamadas=0
      globalThis.fetch=async()=>{
        chamadas++
        return respostaGemini(chamadas===1 ? {...leitura(),nomeColaborador:'OUTRA PESSOA'} : {nomeColaborador:'OUTRA PESSOA',cpf:null,multiplosColaboradores:multiplo})
      }
      const form=new FormData();form.append('arquivo',new Blob(['%PDF-1.7'],{type:'application/pdf'}),'teste.pdf');form.append('user_id','emp')
      const r=await app.request('/pagamentos-folha/ler-holerite',{method:'POST',headers:{authorization:'Bearer teste'},body:form},env)
      assert.equal(r.status,multiplo ? 422 : 409);assert.equal(chamadas,2)
    }
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,0)
  }finally{globalThis.fetch=original;sqlite.close()}
})
test('registro preserva a validação de CPF mesmo com nome completo idêntico',async()=>{
  const {sqlite,post}=banco()
  try{
    sqlite.exec("UPDATE user_profiles SET cpf='123.456.789-09' WHERE id='emp'")
    const r=await post(payload({holerite_dados:{...leitura(),cpf:'11144477735'}}))
    assert.equal(r.status,409);assert.equal((await r.json()).error,'holerite_de_outro_colaborador')
    assert.equal((await post(payload({holerite_dados:{...leitura(),cpf:'12345678909'}}))).status,200)
  }finally{sqlite.close()}
})

test('consulta recupera competência salva com holerite e informa meses disponíveis sem misturar empresas',async()=>{
  const {sqlite,app,env,post}=banco()
  try{
    assert.equal((await post(payload())).status,200)
    assert.equal((await post(payload({mes:11,idempotency_key:'folha-novembro',holerite_dados:{...leitura(),mes:11},holerite_url:anexo.replace('/2026/12/','/2026/11/')}))).status,200)
    sqlite.exec("INSERT INTO empresa VALUES ('outra');INSERT INTO pagamentos_folha (id,empresa_id,user_id,status,competencia_ano,competencia_mes) VALUES ('fora','outra','emp','PENDENTE',2027,1)")
    for(const mes of [11,12]){
      const r=await app.request(`/pagamentos-folha?ano=2026&mes=${mes}`,{headers:{authorization:'Bearer teste'}},env)
      assert.equal(r.status,200);const dados=await r.json()
      assert.deepEqual(dados.competencias.map(c=>[c.ano,c.mes,c.total,c.holerites]),[[2026,12,1,1],[2026,11,1,1]])
      assert.equal(dados.pagamentos.length,1);assert.equal(dados.pagamentos[0].competencia_mes,mes)
      assert.equal(dados.pagamentos[0].status,'PENDENTE');assert.ok(dados.pagamentos[0].holerite_url)
      assert.equal(JSON.parse(dados.pagamentos[0].holerite_dados_json).totalLiquidoCentavos,450000)
    }
  }finally{sqlite.close()}
})

const leituraRotulo = (rotulo, tipoPagamento) => ({...leitura(),tipoPagamento,rotuloPagamento:rotulo,
  parcelaDecimoTerceiro:rotulo==='13_P1'?'PRIMEIRA':null})
const itensComHolerites = () => [
  {rotulo:'SALARIO',tipo_pagamento:'SALARIO',valor_centavos:450000,holerite:{url:anexo.replace('abc.pdf','salario.pdf'),dados:leituraRotulo('SALARIO','SALARIO')}},
  {rotulo:'13_P1',tipo_pagamento:'DECIMO_TERCEIRO',valor_centavos:450000,holerite:{url:anexo.replace('abc.pdf','decimo.pdf'),dados:leituraRotulo('13_P1','DECIMO_TERCEIRO')}},
]

test('holerites por item ficam só no pagamento correspondente e preservam chave única e um lançamento por item',async()=>{
  const {sqlite,post}=banco();try{
    const body=payload({holerite_url:null,holerite_dados:null,itens:itensComHolerites()})
    const primeira=await post(body);assert.equal(primeira.status,200,await primeira.text())
    const antes=sqlite.prepare('SELECT id,rotulo,holerite_url,holerite_dados_json FROM pagamentos_folha ORDER BY rotulo').all()
    assert.deepEqual(antes.map(p=>p.rotulo),['13_P1','SALARIO'])
    assert.equal(antes[0].holerite_url,itensComHolerites()[1].holerite.url)
    assert.equal(JSON.parse(antes[0].holerite_dados_json).rotuloPagamento,'13_P1')
    assert.equal(antes[1].holerite_url,itensComHolerites()[0].holerite.url)
    assert.equal(JSON.parse(antes[1].holerite_dados_json).rotuloPagamento,'SALARIO')
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,2)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos_financeiros_rh').get().n,2)
    const repetida=await post(body);assert.equal(repetida.status,200,await repetida.text())
    assert.equal(JSON.stringify(sqlite.prepare('SELECT id,rotulo FROM pagamentos_folha ORDER BY rotulo').all()),JSON.stringify(antes.map(({id,rotulo})=>({id,rotulo}))))
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,2)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos_financeiros_rh').get().n,2)
  }finally{sqlite.close()}
})

test('holerite próprio rejeita URL e dados inválidos',async()=>{
  const {sqlite,post}=banco();try{
    const item=itensComHolerites()[0]
    const urlInvalida=await post(payload({holerite_url:null,holerite_dados:null,itens:[{...item,holerite:{...item.holerite,url:'https://example.invalid/holerite.pdf'}}]}))
    assert.equal(urlInvalida.status,400);assert.equal((await urlInvalida.json()).error,'url_de_anexo_invalida')
    const dadosInvalidos=await post(payload({holerite_url:null,holerite_dados:null,itens:[{...item,holerite:{...item.holerite,dados:{...item.holerite.dados,totalLiquidoCentavos:-1}}}]}))
    assert.equal(dadosInvalidos.status,400)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,0)
  }finally{sqlite.close()}
})

test('clientes antigos mantêm holerite top-level em todos os itens como no fluxo legado',async()=>{
  const {sqlite,post}=banco();try{
    const itens=[{rotulo:'SALARIO',tipo_pagamento:'SALARIO',valor_centavos:450000},
      {rotulo:'13_P1',tipo_pagamento:'DECIMO_TERCEIRO',valor_centavos:450000}]
    const result=await post(payload({itens}))
    assert.equal(result.status,200,await result.text())
    const pagamentos=sqlite.prepare('SELECT rotulo,holerite_url,holerite_dados_json FROM pagamentos_folha ORDER BY rotulo').all()
    assert.equal(pagamentos.length,2)
    for(const pagamento of pagamentos){assert.equal(pagamento.holerite_url,anexo);assert.deepEqual(JSON.parse(pagamento.holerite_dados_json),leitura())}
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos_financeiros_rh').get().n,2)
  }finally{sqlite.close()}
})

test('replay pago compara holerite efetivo por item, mantendo replay legado válido',async()=>{
  const {sqlite,post}=banco();try{
    const body=payload({holerite_url:null,holerite_dados:null,itens:itensComHolerites(),status_pagamento:'PAGO',
      data_pagamento:'2026-12-04',conta_pagamento_id:'banco'})
    assert.equal((await post(body)).status,200)
    const replay=await post(body);assert.equal(replay.status,200);assert.equal((await replay.json()).idempotent,true)
    const alterado=structuredClone(body);alterado.itens[1].holerite.dados.avisos=['dado atualizado']
    assert.equal((await post(alterado)).status,409)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,2)
  }finally{sqlite.close()}
  const antigo=banco();try{
    const itens=[{rotulo:'SALARIO',tipo_pagamento:'SALARIO',valor_centavos:450000},
      {rotulo:'13_P1',tipo_pagamento:'DECIMO_TERCEIRO',valor_centavos:450000}]
    const legado=payload({itens,status_pagamento:'PAGO',data_pagamento:'2026-12-04',conta_pagamento_id:'banco'})
    assert.equal((await antigo.post(legado)).status,200)
    const replayLegado=await antigo.post(legado);assert.equal(replayLegado.status,200);assert.equal((await replayLegado.json()).idempotent,true)
    assert.equal(antigo.sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha').get().n,2)
  }finally{antigo.sqlite.close()}
})


test('pagamento individual permite décimo terceiro após salário pago, preservando anexos e baixa', async()=>{
  const {sqlite,app,env,post}=banco()
  try {
    const salario=payload({status_pagamento:'PAGO',data_pagamento:'2026-12-04',conta_pagamento_id:'banco'})
    assert.equal((await post(salario)).status,200)
    const original=sqlite.prepare("SELECT * FROM pagamentos_folha WHERE rotulo='SALARIO'").get()
    const decimo=payload({holerite_url:anexo.replace('abc.pdf','decimo.pdf'),holerite_dados:{...leitura(),tipoPagamento:'DECIMO_TERCEIRO',parcelaDecimoTerceiro:'SEGUNDA',rotuloPagamento:'13_P2'},itens:[{rotulo:'13_P2',tipo_pagamento:'DECIMO_TERCEIRO',valor_centavos:450000}],idempotency_key:'decimo-segunda'})
    const enviar=(body,rotulo)=>app.request('/pagamentos-folha?rotulo='+rotulo,{method:'POST',headers:{authorization:'Bearer teste','content-type':'application/json'},body:JSON.stringify(body)},env)
    const res=await enviar(decimo,'13_P2');assert.equal(res.status,200,await res.text())
    assert.deepEqual(sqlite.prepare("SELECT * FROM pagamentos_folha WHERE rotulo='SALARIO'").get(),original)
    assert.equal(sqlite.prepare("SELECT status FROM pagamentos_folha WHERE rotulo='13_P2'").get().status,'PENDENTE')
    assert.equal((await enviar(decimo,'SALARIO')).status,400)
    const excluir=await app.request('/pagamentos-folha?user_id=emp&ano=2026&mes=12&rotulo=13_P2',{method:'DELETE',headers:{authorization:'Bearer teste'}},env)
    assert.equal(excluir.status,200,await excluir.text())
    assert.deepEqual(sqlite.prepare("SELECT * FROM pagamentos_folha WHERE rotulo='SALARIO'").get(),original)
  }finally{sqlite.close()}
})

test('baixa de salário já cadastrado preserva holerite mesmo quando cadastro de identidade mudou; documento novo continua validado', async()=>{
  const {sqlite,app,env,post}=banco()
  try {
    assert.equal((await post(payload())).status,200)
    const antes=sqlite.prepare('SELECT * FROM pagamentos_folha').get()
    // Simula registro que foi aceito anteriormente, mas cuja identificação não
    // passa mais pela regra atual (nome cadastral mudou).
    sqlite.exec("UPDATE user_profiles SET nome_completo='ANA MARIA SOUZA' WHERE id='emp'")
    const pagar=payload({status_pagamento:'PAGO',data_pagamento:'2026-12-09',conta_pagamento_id:'banco',idempotency_key:'baixa-existente'})
    const enviar=body=>app.request('/pagamentos-folha?rotulo=SALARIO',{method:'POST',headers:{authorization:'Bearer teste','content-type':'application/json'},body:JSON.stringify(body)},env)
    assert.equal((await enviar({...pagar,holerite_url:anexo.replace('abc.pdf','novo.pdf')})).status,409)
    assert.equal((await enviar({...pagar,holerite_dados:{...leitura(),matricula:'outra'}})).status,409)
    assert.equal(sqlite.prepare('SELECT status FROM pagamentos_folha').get().status,'PENDENTE')
    const res=await enviar(pagar);assert.equal(res.status,200,await res.text())
    const depois=sqlite.prepare('SELECT * FROM pagamentos_folha').get()
    assert.equal(depois.id,antes.id)
    assert.equal(depois.holerite_url,antes.holerite_url)
    assert.equal(depois.holerite_dados_json,antes.holerite_dados_json)
    assert.equal(depois.valor_centavos,antes.valor_centavos)
    assert.equal(depois.status,'PAGO')
    assert.equal(sqlite.prepare('SELECT status FROM lancamentos_financeiros_rh').get().status,'PAGO')
    assert.equal((await enviar(pagar)).status,200)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos_financeiros_rh').get().n,1)
  }finally{sqlite.close()}
})

test('correção explícita de folha paga mantém ID, autoria, holerite e saída única; audita e rejeita concorrência',async()=>{
  const {sqlite,app,env,post}=banco()
  try {
    sqlite.exec('CREATE TABLE lancamentos(id TEXT, origem_tipo TEXT, origem_id TEXT, status TEXT)')
    sqlite.exec(readFileSync(new URL('../migrations/20261209_pagamentos_folha_correcoes.sql',import.meta.url),'utf8'))
    assert.equal((await post(payload({status_pagamento:'PAGO',data_pagamento:'2026-12-04',conta_pagamento_id:'banco'}))).status,200)
    const antes=sqlite.prepare('SELECT * FROM pagamentos_folha').get()
    const corrigir=payload({status_pagamento:'PAGO',data_pagamento:'2026-12-08',conta_pagamento_id:'banco',idempotency_key:'corrigir',pagamento_id:antes.id,versao_pagamento:antes.idempotency_key,motivo_correcao:'Data e valor efetivos',itens:[{rotulo:'SALARIO',tipo_pagamento:'SALARIO',valor_centavos:440000}]})
    const enviar=(body,actor='admin')=>app.request('/pagamentos-folha?rotulo=SALARIO&corrigir_pago=1',{method:'POST',headers:{authorization:'Bearer teste','content-type':'application/json','x-actor':actor},body:JSON.stringify(body)},env)
    assert.equal((await enviar(corrigir,'rh')).status,403)
    assert.equal((await enviar({...corrigir,motivo_correcao:''})).status,400)
    const res=await enviar(corrigir);assert.equal(res.status,200,await res.text())
    const depois=sqlite.prepare('SELECT * FROM pagamentos_folha').get()
    assert.equal(depois.id,antes.id);assert.equal(depois.status,'PAGO')
    assert.equal(depois.holerite_dados_json,antes.holerite_dados_json)
    assert.equal(depois.aprovado_em,antes.aprovado_em)
    assert.equal(depois.valor_centavos,440000)
    const rh=sqlite.prepare('SELECT * FROM lancamentos_financeiros_rh').get()
    assert.equal(rh.valor_centavos,440000);assert.equal(rh.data_pagamento,'2026-12-08')
    assert.equal((await enviar(corrigir)).status,200)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM pagamentos_folha_correcoes').get().n,1)
    assert.equal((await enviar({...corrigir,idempotency_key:'outra',data_pagamento:'2026-12-09'})).status,409)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM lancamentos_financeiros_rh').get().n,1)
  }finally{sqlite.close()}
})
