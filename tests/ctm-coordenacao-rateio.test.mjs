import test from 'node:test'
import assert from 'node:assert/strict'
import { ratear, prever } from '../src/lib/ctmCoordenacao.ts'
const cotas=['a','b','c'].map(id=>({id,nome:id,cliente_id:id,socio_id:null,status:'ATIVO',percentual_sociedade:33.33}))
test('cota fixa preserva centavos com três cotas de 33,33%',()=>{
  const r=ratear({tipo_rateio:'percentual',total_pecas:100},cotas,[])
  assert.deepEqual(r.linhas.map(l=>l.centavos),[3334,3333,3333])
})
test('uso considera apenas duração atribuída e não distribui voos sem identificação',()=>{
  const o={tipo_rateio:'horas',total_pecas:100,relatorio_voo_de:'2026-10-01',relatorio_voo_ate:'2026-10-31'}
  assert.deepEqual(ratear(o,cotas,[{cliente_id:'a',tempo_voo:1},{cliente_id:'b',tempo_voo:3}]).linhas.map(l=>l.centavos),[2500,7500,0])
  assert.ok(ratear(o,cotas,[{tempo_voo:2}]).aviso)
})
test('rateio por horas retorna detalhamento mensal por cotista usado na porcentagem',()=>{
  const o={tipo_rateio:'horas',total_pecas:100,relatorio_voo_de:'2026-05-16',relatorio_voo_ate:'2026-06-30'}
  const voos=[
    {data_registro:'2026-05-20',cliente_id:'a',tempo_voo:3},
    {data_registro:'2026-06-12',cliente_id:'b',tempo_voo:1},
  ]
  const r=ratear(o,cotas.slice(0,2),voos)
  assert.deepEqual(r.linhas.map(l=>[l.base,l.percentual,l.centavos]),[[180,75,7500],[60,25,2500]])
  assert.deepEqual(r.horas_mensais.map(m=>[m.mes,m.linhas.map(l=>[l.id,l.base]),m.total]),[
    ['2026-05',[['a',180],['b',0]],180],
    ['2026-06',[['a',0],['b',60]],60],
  ])
})
test('escolhe a primeira previsão conhecida e preserva ausência de leitura',()=>{
  const r={item:'Inspeção',ultima_execucao_data:'2026-01-31',intervalo_meses:1,intervalo_horas:25,ultima_execucao_horas:100}
  assert.equal(prever(r,false,120,1,'2026-02-01').data,'2026-02-06')
  assert.equal(prever(r,false,null,null,'2026-02-01').data,'2026-02-28')
})

import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { ctmRoutes } from '../src/routes/ctmRoutes.ts'
import { modulos } from '../src/lib/ctmCoordenacao.ts'

function ambiente(t) {
  const sqlite=new DatabaseSync(':memory:')
  sqlite.exec("CREATE TABLE aeronave(id TEXT PRIMARY KEY,matricula_registro TEXT); INSERT INTO aeronave VALUES ('a','PT-AAA'),('b','PT-BBB'); CREATE TABLE user_profiles(id TEXT PRIMARY KEY,departamento TEXT,nome_completo TEXT,status TEXT); INSERT INTO user_profiles VALUES ('u','CTM','Coordenação','ATIVO')")
  for(const arq of ['20261124_ctm_coordenacao.sql','20261119_ctm_reports_mobile.sql'])sqlite.exec(readFileSync(new URL('../migrations/'+arq,import.meta.url),'utf8'))
  const prepare=(sql,args=[])=>({bind(...v){return prepare(sql,v)},async first(){return sqlite.prepare(sql).get(...args)||null},async all(){return {results:sqlite.prepare(sql).all(...args)}},async run(){return {meta:sqlite.prepare(sql).run(...args)}}})
  const env={SHARE_DB:{prepare,async batch(stmts){sqlite.exec('BEGIN');try{for(const stmt of stmts)await stmt.run();sqlite.exec('COMMIT')}catch(e){sqlite.exec('ROLLBACK');throw e}}},SUPABASE_URL:'https://auth.example',SUPABASE_ANON_KEY:'teste'}
  t.mock.method(globalThis,'fetch',async()=>Response.json({id:'u'}))
  const req=(path,method='GET',body)=>ctmRoutes.request('/api/ctm/coordenacao'+path,{method,headers:{Authorization:'Bearer teste','Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)},env)
  return {sqlite,req,env}
}
test('aviso do Trip Share mantém autoria, histórico e versão por matrícula',async t=>{
  const {req,sqlite}=ambiente(t)
  sqlite.exec("INSERT INTO ctm_reports_mobile(id,aeronave_id,data_relatorio,descricao,criado_por,criado_por_nome) VALUES ('r','a','2026-11-20','Ruído','u','Piloto')")
  const path='/aeronaves/a/registros/reportes/r'
  for (const [versao,status] of ['in_analysis','in_maintenance','resolved','in_analysis'].entries()) {
    const resp=await req(path,'PATCH',{status,versao,motivo:'Avaliação registrada'})
    assert.equal(resp.status,200,await resp.text())
  }
  assert.equal((await req(path,'PATCH',{status:'resolved',versao:0,motivo:'Versão antiga'})).status,409)
  assert.equal((await req(path.replace('/a/','/b/'),'PATCH',{status:'resolved',versao:4,motivo:'Matrícula incorreta'})).status,404)
  const lista=await (await req('/reportes')).json()
  assert.equal(lista.registros[0].criado_por_nome,'Piloto')
  assert.equal(lista.registros[0].status,'in_analysis')
  assert.equal((await (await req('/aeronaves/a/historico/reportes')).json()).eventos.length,4)
})
test('cadastros criam, atualizam e arquivam com controle de versão',async t=>{
  const {req,sqlite}=ambiente(t)
  for(const [mod,c] of Object.entries(modulos)) sqlite.exec('CREATE TABLE '+c.tabela+'(id TEXT PRIMARY KEY,'+(mod==='pecas'?'':'aeronave_id TEXT,')+c.campos.map(k=>'"'+k+'" TEXT').join(',')+')')
  sqlite.exec("INSERT INTO ctm_ras(id,aeronave_id) VALUES ('ras','a')")
  for(const [mod,c] of Object.entries(modulos)) {
    const op={tipo_manutencao:'PREVENTIVA',tipo_rateio:'percentual',tipo:'AD',status:'pending',categoria:'PREVENTIVA_PROGRAMADA',tipo_controle:'horas',ordem_servico_id:'ras',quantidade:1}
    const dados=Object.fromEntries(c.obrigatorios.map(k=>[k,op[k]??(k.startsWith('data_')?'2026-11-01':'Cadastro')]))
    const path='/aeronaves/a/registros/'+mod
    const criado=await req(path,'POST',{dados})
    assert.equal(criado.status,201,mod+': '+await criado.clone().text())
    const {id}=await criado.json()
    assert.equal((await req(path+'/'+id,'PATCH',{dados,versao:1,motivo:'Conferência'})).status,200)
    assert.equal((await req(path+'/'+id,'DELETE',{versao:1,motivo:'Duplicado'})).status,409)
    assert.equal((await req(path+'/'+id,'DELETE',{versao:2,motivo:'Duplicado'})).status,200)
    assert.equal((await (await req(path)).json()).registros.some(r=>r.id===id),false)
  }
})

test('edição do CTM considera funções atribuídas e mantém perfil comum em consulta', async t => {
  const { req, sqlite } = ambiente(t)
  sqlite.exec(`
    CREATE TABLE usuarios_funcoes (user_id TEXT, funcao TEXT);
    UPDATE user_profiles SET departamento = 'Administrativo';
    INSERT INTO usuarios_funcoes VALUES ('u', 'Operações');
    CREATE TABLE ctm_analise_oleo (id TEXT PRIMARY KEY, aeronave_id TEXT, data_analise TEXT);
  `)
  const permissoes = '/permissoes'
  const analise = '/aeronaves/a/registros/oleo'
  const dados = { dados: { data_analise: '2026-11-24' } }
  assert.equal((await (await req(permissoes)).json()).podeEditar, true)
  assert.equal((await req(analise, 'POST', dados)).status, 201)
  sqlite.exec("UPDATE usuarios_funcoes SET funcao = 'Piloto'")
  assert.equal((await (await req(permissoes)).json()).podeEditar, false)
  assert.equal((await req(analise, 'POST', dados)).status, 403)
  sqlite.exec("UPDATE usuarios_funcoes SET funcao = 'Gestor Master'; UPDATE user_profiles SET status = 'Bloqueada'")
  assert.equal((await req(permissoes)).status, 403)
})

test('reportes são consultados somente para a matrícula solicitada', async t => {
  const { req, sqlite } = ambiente(t)
  sqlite.exec(`INSERT INTO ctm_reports_mobile(id,aeronave_id,data_relatorio,descricao,criado_por,criado_por_nome)
    VALUES ('r1','a','2026-11-24','Primeiro','u','Piloto'), ('r2','b','2026-11-24','Segundo','u','Piloto')`)
  const resposta = await (await req('/reportes?aeronave_id=b')).json()
  assert.deepEqual(resposta.registros.map(registro => registro.id), ['r2'])
})

test('dashboard preserva as seções quando não existe tabela de carregamentos legada', async t => {
  const { sqlite, env } = ambiente(t)
  sqlite.exec(`ALTER TABLE aeronave ADD COLUMN status TEXT DEFAULT 'ativa';
    ALTER TABLE aeronave ADD COLUMN fabricante TEXT;
    ALTER TABLE aeronave ADD COLUMN modelo TEXT;
    ALTER TABLE aeronave ADD COLUMN performance_aeronave_id TEXT;
    ALTER TABLE aeronave ADD COLUMN url_imagem TEXT;
    CREATE TABLE performance_aeronave (
      id TEXT PRIMARY KEY, categoria TEXT, modelo TEXT, teto_servico_ft INTEGER,
      nivel_cruzeiro_min_ft INTEGER, nivel_cruzeiro_max_ft INTEGER, aprovado_rvsm INTEGER,
      velocidade_cruzeiro_kt INTEGER, taxa_subida_fpm INTEGER, taxa_descida_fpm INTEGER, atualizado_em TEXT
    );
    CREATE TABLE modelo_aeronave_visual (
      id TEXT PRIMARY KEY, fabricante TEXT, modelo TEXT, imagem_lateral_url TEXT,
      imagem_frontal_url TEXT, imagem_topo_url TEXT, glb_url TEXT, hotspots_json TEXT, criado_em TEXT
    );
    UPDATE aeronave SET fabricante = 'Piper Aircraft', modelo = 'PA-34-220T', url_imagem = 'https://example.test/aeronave.jpg';
    INSERT INTO performance_aeronave VALUES ('p','piston','PA-34-220T',25000,8000,16000,0,150,900,500,'2026-12-01');
    UPDATE aeronave SET performance_aeronave_id = 'p' WHERE id = 'a';
    INSERT INTO modelo_aeronave_visual VALUES ('visual',' PIPER AIRCRAFT ',' pa-34-220t ','https://example.test/modelo.png',NULL,NULL,NULL,'[]','2026-12-01');`)
  for (const modulo of ['programa', 'diretrizes', 'componentes', 'oas', 'orcamentos', 'ras']) {
    if (modulo === 'oas') sqlite.exec('CREATE TABLE ' + modulos[modulo].tabela + '(id TEXT PRIMARY KEY, aeronave_id TEXT, numero TEXT, data_entrada TEXT)')
    else sqlite.exec('CREATE TABLE ' + modulos[modulo].tabela + '(id TEXT PRIMARY KEY, aeronave_id TEXT)')
  }
  sqlite.exec(readFileSync(new URL('../migrations/20261203_ctm_importacao_planilha.sql', import.meta.url), 'utf8'))
  const resposta = await ctmRoutes.request('/api/ctm/dashboard?aeronave_id=a', {
    headers: { Authorization: 'Bearer teste' },
  }, env)
  assert.equal(resposta.status, 200)
  const { data } = await resposta.json()
  assert.deepEqual(data.falhas, [])
  assert.equal(data.aeronave.id, 'a')
  assert.equal(data.aeronave.performance_velocidade_cruzeiro_kt, 150)
  assert.equal(data.aeronave.modelo_imagem_lateral_url, 'https://example.test/modelo.png')
  assert.equal(data.aeronave.url_imagem, 'https://example.test/aeronave.jpg')
  assert.equal(data.aeronaves.find(registro => registro.id === 'b').modelo_visual_id, 'visual')
  assert.equal(data.aeronaves.find(registro => registro.id === 'b').performance_velocidade_cruzeiro_kt, 150)
  assert.deepEqual(data.carregamentos, [])
})
