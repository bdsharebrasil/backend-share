import { Hono } from 'hono'
import { shareBrasilUser, type Colaborador } from '../lib/auth'
import { temposVooPortal, type CotaVooPortal } from '../financeiro/portalHoras'
import { campoData, campoNumerico, campoSaldoComSinal, encerrado, modulos, opcoesDoModulo, prever, ratear } from '../lib/ctmCoordenacao'
import { CAMPOS_IMPORTACAO, ENTIDADES_IMPORTACAO, normalizarDadosImportacao, validarDataIso, validarEventoComponente, resumoImportacao, linhaImportacao, chaveComponenteImportacao } from '../lib/ctmImportacao'

export const coordenacao=new Hono<{Bindings:{SHARE_DB:D1Database};Variables:{usuario:Colaborador}}>()
const contaInativa = (user: Colaborador) =>
  ['INATIVO', 'INATIVA', 'BLOQUEADO', 'BLOQUEADA', 'DESATIVADO', 'DESATIVADA'].includes(String(user.status).trim().toUpperCase())

const papeisCtm = new Set([
  'ctm', 'controle_tecnico_de_manutencao', 'controle_tecnico_manutencao',
  'operacoes', 'operacao', 'coordenacao_de_operacoes', 'coordenacao_operacional',
  'admin', 'administrador', 'gestor_master', 'gestormaster',
])
const normalizarPapel = (valor: unknown) => String(valor ?? '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().replace(/[\s-]+/g, '_')

export async function podeEditar(db: D1Database, user: Colaborador) {
  if (contaInativa(user)) return false
  if ([user.departamento, user.tipo_user].some(papel => papeisCtm.has(normalizarPapel(papel)))) return true
  const { results } = await db.prepare('SELECT funcao FROM usuarios_funcoes WHERE user_id = ?')
    .bind(user.id).all<{ funcao: string }>()
  return results.some(({ funcao }) => papeisCtm.has(normalizarPapel(funcao)))
}

coordenacao.use('*', async (c, next) => {
  const user = await shareBrasilUser(c)
  if (!user || contaInativa(user)) return c.json({ error: 'Acesso restrito.' }, 403)
  if (c.req.method !== 'GET' && !await podeEditar(c.env.SHARE_DB, user)) {
    return c.json({ error: 'Edição restrita aos perfis de CTM, Operações e gestão autorizada.' }, 403)
  }
  c.set('usuario', user)
  await next()
})
export function ativo(modulo:string,tabela:string) {
  return `NOT EXISTS (SELECT 1 FROM ctm_historico h WHERE h.modulo='${modulo}' AND h.registro_id=${tabela}.id AND h.acao='ARQUIVAR')`
}
const inicio='/aeronaves/:aeronave'
const TABELAS_IMPORTACAO={componentes:'ctm_mapa_componente',limites_micca:'ctm_limites_micca',inspecoes:'ctm_inspecoes',discrepancias:'ctm_discrepancias'} as const
const tabelaImportacao=(e:string)=>Object.prototype.hasOwnProperty.call(TABELAS_IMPORTACAO,e)?TABELAS_IMPORTACAO[e as keyof typeof TABELAS_IMPORTACAO]:null
async function existeAeronave(db:D1Database,id:string){return !!await db.prepare('SELECT id FROM aeronave WHERE id=?').bind(id).first()}
const chaveComponente=chaveComponenteImportacao

coordenacao.get(inicio+'/importacoes',async c=>{
 const db=c.env.SHARE_DB,a=String(c.req.param('aeronave')||''); if(!await existeAeronave(db,a))return c.notFound()
 const r=await db.prepare('SELECT * FROM ctm_importacao_lotes WHERE aeronave_id=? ORDER BY criado_em DESC').bind(a).all()
 return c.json({importacoes:r.results.map((x:any)=>resumoImportacao(x))})
})
coordenacao.post(inicio+'/importacoes/preview',async c=>{
 const db=c.env.SHARE_DB,a=String(c.req.param('aeronave')||''); if(!await existeAeronave(db,a))return c.notFound()
 const b=await c.req.json().catch(()=>null)
 if(!b||typeof b.nome_arquivo!=='string'||!b.nome_arquivo.trim()||b.nome_arquivo.length>255||typeof b.sha256!=='string'||! /^[a-f\d]{64}$/i.test(b.sha256)||!validarDataIso(b.data_referencia)||!Array.isArray(b.linhas)||b.linhas.length>5000)return c.json({error:'Metadados ou linhas inválidos.'},400)
 if(b.estatisticas!=null&&(typeof b.estatisticas!=='object'||Array.isArray(b.estatisticas)||JSON.stringify(b.estatisticas).length>20000))return c.json({error:'Estatísticas inválidas.'},400)
 const lote=crypto.randomUUID(),autor=c.get('usuario').id,linhas=[] as Array<{id:string;entidade:string;chave:string|null;pagina:number|null;fonte:string|null;linha_fonte:string|null;avisos:string;dados:string;erro:string|null;duplicata_de:string|null}>,componentesVistos=new Map<string,string>()
 for(const l of b.linhas){
  if(!l||!ENTIDADES_IMPORTACAO.includes(l.entidade)||l.chave_fonte!=null&&(typeof l.chave_fonte!=='string'||l.chave_fonte.length>255)||l.pagina!=null&&(!Number.isSafeInteger(l.pagina)||l.pagina<1)||l.linha_fonte!=null&&String(l.linha_fonte).length>255||l.avisos_extracao!=null&&(!Array.isArray(l.avisos_extracao)||JSON.stringify(l.avisos_extracao).length>20000)||l.texto_fonte!=null&&(typeof l.texto_fonte!=='string'||l.texto_fonte.length>20000))return c.json({error:'Linha de origem inválida.'},400)
  let dados:string,erro:string|null=null,duplicata_de:string|null=null
  try { const norm=normalizarDadosImportacao(l.entidade,l.dados); if(l.entidade==='componentes'&&norm.status==null)norm.status=null; if(JSON.stringify(norm).length>(l.entidade==='estatistica'?200000:20000))throw new Error('dados excedem limite'); dados=JSON.stringify(norm) } catch(e) { dados=JSON.stringify(l.dados??{});erro=String(e instanceof Error?e.message:'dados inválidos').slice(0,500) }
  const chaveFonte=l.chave_fonte==null?String(linhas.length+1):String(l.chave_fonte)
  if(l.entidade==='componentes'&&!erro){const d=JSON.parse(dados),key=chaveComponente(d);if(key){const [pn,sn,nome]=JSON.parse(key) as [string,string,string],existente=await db.prepare(`SELECT id FROM ctm_mapa_componente WHERE aeronave_id=? AND upper(trim(COALESCE(numero_da_peca,'')))=? AND upper(trim(COALESCE(numero_de_serie,'')))=? AND upper(trim(COALESCE(nome,'')))=? AND ${ativo('componentes','ctm_mapa_componente')} ORDER BY id LIMIT 1`).bind(a,pn,sn,nome).first<{id:string}>(),anterior=componentesVistos.get(key);if(existente){duplicata_de=existente.id;erro=`DUPLICATA: P/N + S/N + descrição já constam em item ativo (${existente.id}); revise antes de aprovar.`}else if(anterior){duplicata_de=`linha:${anterior}`;erro=`DUPLICATA: P/N + S/N + descrição repetidos na própria extração (linha ${anterior}); revise antes de aprovar.`}if(!anterior)componentesVistos.set(key,chaveFonte)}}
  linhas.push({id:crypto.randomUUID(),entidade:l.entidade,chave:chaveFonte,pagina:l.pagina??null,fonte:l.texto_fonte==null?null:String(l.texto_fonte),linha_fonte:l.linha_fonte==null?null:String(l.linha_fonte),avisos:JSON.stringify(l.avisos_extracao??[]),dados,erro,duplicata_de})
 }
 try {
  await db.batch([db.prepare("INSERT INTO ctm_importacao_lotes(id,aeronave_id,nome_arquivo,sha256,data_referencia,estado,estatisticas_json,criado_por) VALUES(?,?,?,?,?,'rascunho',?,?)").bind(lote,a,b.nome_arquivo.trim(),b.sha256.toLowerCase(),b.data_referencia,b.estatisticas==null?null:JSON.stringify(b.estatisticas),autor),...linhas.map(l=>db.prepare('INSERT INTO ctm_importacao_linhas(id,lote_id,entidade,chave_fonte,pagina,linha_fonte,texto_fonte,avisos_extracao_json,dados_json,status,erro,duplicata_de) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').bind(l.id,lote,l.entidade,l.chave,l.pagina,l.linha_fonte,l.fonte,l.avisos,l.dados,'pendente',l.erro,l.duplicata_de))])
 } catch(e){if(/unique|constraint/i.test(String(e)))return c.json({error:'Arquivo já registrado para esta aeronave.'},409);throw e}
 return c.json({id:lote,estado:'rascunho',quantidade_linhas:linhas.length,duplicatas:linhas.filter(l=>l.duplicata_de).map(l=>({linha_id:l.id,candidato_id:l.duplicata_de,chave_fonte:l.chave}))},201)
})
coordenacao.get(inicio+'/importacoes/:id',async c=>{
 const db=c.env.SHARE_DB,a=String(c.req.param('aeronave')||''),id=c.req.param('id'),lote=await db.prepare('SELECT * FROM ctm_importacao_lotes WHERE id=? AND aeronave_id=?').bind(id,a).first()
 if(!lote)return c.notFound(); const linhas=await db.prepare('SELECT * FROM ctm_importacao_linhas WHERE lote_id=? ORDER BY rowid').bind(id).all<any>(); return c.json({...resumoImportacao(lote),linhas:linhas.results.map((x:any)=>linhaImportacao(x))})
})
coordenacao.patch(inicio+'/importacoes/:id/linhas/:linhaId',async c=>{
 const db=c.env.SHARE_DB,a=String(c.req.param('aeronave')||''),lote=await db.prepare('SELECT * FROM ctm_importacao_lotes WHERE id=? AND aeronave_id=?').bind(c.req.param('id'),a).first<any>()
 if(!lote)return c.notFound();if(lote.estado==='aplicado'||lote.estado==='cancelado')return c.json({error:'Lote fechado.'},409)
 const linha=await db.prepare('SELECT * FROM ctm_importacao_linhas WHERE id=? AND lote_id=?').bind(c.req.param('linhaId'),lote.id).first<any>();if(!linha)return c.notFound()
 const b=await c.req.json().catch(()=>null);if(!b||!['pendente','aprovado','rejeitado'].includes(b.status)||b.motivo!=null&&(typeof b.motivo!=='string'||b.motivo.length>5000)||b.status==='rejeitado'&&!(typeof b.motivo==='string'&&b.motivo.trim())||b.confirmar_duplicata!=null&&typeof b.confirmar_duplicata!=='boolean'||b.confirmar_duplicata===true&&b.status!=='aprovado')return c.json({error:b?.status==='rejeitado'?'Informe o motivo da rejeição.':'Status inválido, motivo inválido ou confirmação fora do fluxo.'},400)
 let json=linha.dados_json
 if(b.dados!==undefined){try{json=JSON.stringify(normalizarDadosImportacao(linha.entidade,b.dados));if(json.length>(linha.entidade==='estatistica'?200000:20000))throw new Error('dados excedem limite')}catch(e){return c.json({error:String(e instanceof Error?e.message:'dados inválidos')},400)}}
 let duplicataDe:string|null=linha.duplicata_de??null,erroAtual=b.status==='aprovado'?null:linha.erro,duplicataConfirmada=0
 if(b.status==='aprovado'&&linha.entidade==='componentes'){
  duplicataDe=null
  const chave=chaveComponente(JSON.parse(json))
  if(chave){const [pn,sn,nome]=JSON.parse(chave) as [string,string,string],existente=await db.prepare(`SELECT id FROM ctm_mapa_componente WHERE aeronave_id=? AND upper(trim(COALESCE(numero_da_peca,'')))=? AND upper(trim(COALESCE(numero_de_serie,'')))=? AND upper(trim(COALESCE(nome,'')))=? AND ${ativo('componentes','ctm_mapa_componente')} ORDER BY id LIMIT 1`).bind(a,pn,sn,nome).first<{id:string}>()
   if(existente){duplicataDe=existente.id;erroAtual=`DUPLICATA: P/N + S/N + descrição já constam em item ativo (${existente.id}).`}
   else {const par=await db.prepare("SELECT chave_fonte FROM ctm_importacao_linhas WHERE lote_id=? AND entidade='componentes' AND id<>? AND status<>'rejeitado' AND upper(trim(CAST(json_extract(dados_json,'$.numero_da_peca') AS TEXT)))=? AND upper(trim(CAST(json_extract(dados_json,'$.numero_de_serie') AS TEXT)))=? AND upper(trim(CAST(json_extract(dados_json,'$.nome') AS TEXT)))=? ORDER BY rowid LIMIT 1").bind(lote.id,linha.id,pn,sn,nome).first<{chave_fonte:string}>();if(par){duplicataDe=`linha:${par.chave_fonte}`;erroAtual=`DUPLICATA: P/N + S/N + descrição também aparecem na linha ${par.chave_fonte} desta importação.`}}
  }
  if(duplicataDe){if(b.confirmar_duplicata!==true)return c.json({error:'Duplicidade detectada. Rejeite a linha, corrija P/N/S/N ou confirme explicitamente o vínculo sem alterar o componente existente.'},409);duplicataConfirmada=1}
  else if(b.confirmar_duplicata===true)return c.json({error:'Não há duplicata atual para vincular. Salve a correção e aprove sem confirmação de vínculo.'},409)
 }else if(b.confirmar_duplicata===true)return c.json({error:'Confirmação de duplicidade só se aplica a componentes.'},400)
 try{await db.batch([db.prepare('UPDATE ctm_importacao_linhas SET dados_json=?,status=?,erro=?,duplicata_de=?,duplicata_confirmada=?,motivo=?,atualizado_por=?,atualizado_em=CURRENT_TIMESTAMP WHERE id=? AND lote_id=?').bind(json,b.status,erroAtual,duplicataDe,duplicataConfirmada,String(b.motivo||'').trim(),c.get('usuario').id,linha.id,lote.id),db.prepare("UPDATE ctm_importacao_lotes SET estado='revisao' WHERE id=? AND estado='rascunho'").bind(lote.id)])}catch(e){return c.json({error:'Não foi possível atualizar a linha.'},409)}
 return c.json({id:linha.id,status:b.status,duplicata_de:duplicataDe,duplicata_confirmada:duplicataConfirmada})
})
coordenacao.post(inicio+'/importacoes/:id/aplicar',async c=>{
 const db=c.env.SHARE_DB,a=String(c.req.param('aeronave')||''),id=c.req.param('id'),lote=await db.prepare('SELECT * FROM ctm_importacao_lotes WHERE id=? AND aeronave_id=?').bind(id,a).first<any>()
 if(!lote)return c.notFound();if(lote.estado==='aplicado')return c.json({error:'Lote já aplicado.'},409);if(lote.estado==='cancelado')return c.json({error:'Lote fechado.'},409)
 const pend=await db.prepare("SELECT COUNT(*) n FROM ctm_importacao_linhas WHERE lote_id=? AND status='pendente'").bind(id).first<{n:number}>();if((pend?.n||0)>0)return c.json({error:'Revise explicitamente todas as linhas pendentes antes de aplicar.'},409)
 const q=await db.prepare("SELECT * FROM ctm_importacao_linhas WHERE lote_id=? AND status='aprovado' ORDER BY rowid").bind(id).all<any>(), cmds:D1PreparedStatement[]=[],autor=c.get('usuario').id,componentesAplicados=new Map<string,string>(),componentesFonte=new Map<string,string>(),vinculadas=new Set<string>()
 if(!q.results.length)return c.json({error:'Não há linhas aprovadas para aplicar.'},409)
 for(const l of q.results){
  if(l.entidade==='estatistica')continue
  const table=tabelaImportacao(l.entidade);if(!table)return c.json({error:'Entidade não permitida.'},400)
  let d:Record<string,unknown>;try{d=normalizarDadosImportacao(l.entidade,JSON.parse(l.dados_json));if(l.entidade==='componentes'&&d.status==null)d.status=null}catch(e){return c.json({error:'Linha aprovada contém dados inválidos: '+l.id},400)}
  if(l.entidade==='limites_micca'&&d.componente_id&&!await db.prepare('SELECT id FROM ctm_mapa_componente WHERE id=? AND aeronave_id=?').bind(d.componente_id,a).first())return c.json({error:`Componente vinculado não pertence à aeronave na linha ${l.chave_fonte}.`},400)
  const chave=l.entidade==='componentes'?chaveComponente(d):null
  if(chave){const [pn,sn,nome]=JSON.parse(chave) as [string,string,string],existente=await db.prepare(`SELECT id FROM ctm_mapa_componente WHERE aeronave_id=? AND upper(trim(COALESCE(numero_da_peca,'')))=? AND upper(trim(COALESCE(numero_de_serie,'')))=? AND upper(trim(COALESCE(nome,'')))=? AND ${ativo('componentes','ctm_mapa_componente')} ORDER BY id LIMIT 1`).bind(a,pn,sn,nome).first<{id:string}>();let candidato=existente?.id,referencia=candidato;if(!candidato){candidato=componentesAplicados.get(chave);if(candidato)referencia=`linha:${componentesFonte.get(chave)}`}if(candidato){if(l.duplicata_confirmada!==1||l.duplicata_de!==referencia)return c.json({error:`Duplicidade mudou após a revisão na linha ${l.chave_fonte}; reabra e confirme o vínculo correto.`},409);vinculadas.add(l.id);cmds.push(db.prepare('UPDATE ctm_importacao_linhas SET registro_id=? WHERE id=?').bind(candidato,l.id));continue}}
  const rowid=crypto.randomUUID(),campos=Object.keys(d).filter(k=>(CAMPOS_IMPORTACAO as any)[l.entidade].includes(k))
  const cols=['id','aeronave_id',...campos],vals=[rowid,a,...campos.map(k=>d[k])]
  cols.push('origem_importacao_id','pagina_fonte','linha_fonte','texto_fonte'),vals.push(id,l.pagina,l.linha_fonte,l.texto_fonte);if(l.entidade!=='componentes'){cols.push('avisos_extracao_json');vals.push(l.avisos_extracao_json||'[]')}
  if(chave){componentesAplicados.set(chave,rowid);componentesFonte.set(chave,String(l.chave_fonte))}
  cmds.push(db.prepare(`INSERT INTO ${table}(${cols.join(',')}) VALUES(${cols.map(()=>'?').join(',')})`).bind(...vals))
  cmds.push(db.prepare('UPDATE ctm_importacao_linhas SET registro_id=? WHERE id=?').bind(rowid,l.id))
  if(l.entidade!=='estatistica'){const posterior={...d,origem_importacao_id:id,pagina_fonte:l.pagina,linha_fonte:l.linha_fonte,texto_fonte:l.texto_fonte,avisos_extracao:JSON.parse(l.avisos_extracao_json||'[]')};cmds.push(db.prepare('INSERT INTO ctm_historico(modulo,registro_id,aeronave_id,versao,acao,autor,motivo,posterior) VALUES(?,?,?,1,?,?,?,?)').bind(l.entidade,rowid,a,'IMPORTAR',autor,l.motivo||'Importação CTM',JSON.stringify(posterior)))}
 }
 cmds.push(db.prepare("UPDATE ctm_importacao_lotes SET estado='aplicado',aplicado_por=?,aplicado_em=CURRENT_TIMESTAMP WHERE id=? AND estado IN ('rascunho','revisao')").bind(autor,id))
 try{await db.batch(cmds)}catch(e){if(/unique|constraint/i.test(String(e)))return c.json({error:'Conflito ao aplicar lote; nenhuma alteração foi confirmada.'},409);throw e}
 return c.json({id,estado:'aplicado',linhas_aplicadas:q.results.length,registros_criados:q.results.filter((x:any)=>x.entidade!=='estatistica').length-vinculadas.size,duplicatas_vinculadas:vinculadas.size,snapshots:q.results.filter((x:any)=>x.entidade==='estatistica').length})
})

coordenacao.get(inicio+'/eventos-componentes',async c=>{
 const db=c.env.SHARE_DB,a=String(c.req.param('aeronave')||'');if(!await existeAeronave(db,a))return c.notFound()
 const componente=c.req.query('componente_id');if(componente&&!await db.prepare('SELECT id FROM ctm_mapa_componente WHERE id=? AND aeronave_id=?').bind(componente,a).first())return c.json({error:'Componente não pertence à aeronave.'},400)
 const r=await db.prepare('SELECT e.*,c.nome componente_nome,c.numero_da_peca,c.numero_de_serie FROM ctm_componente_eventos e JOIN ctm_mapa_componente c ON c.id=e.componente_id WHERE e.aeronave_id=? AND (? IS NULL OR e.componente_id=?) ORDER BY e.data_evento DESC,e.criado_em DESC').bind(a,componente??null,componente??null).all();return c.json({eventos:r.results})
})
coordenacao.post(inicio+'/eventos-componentes',async c=>{
 const db=c.env.SHARE_DB,a=String(c.req.param('aeronave')||'');if(!await existeAeronave(db,a))return c.notFound()
 const b=await c.req.json().catch(()=>null);if(!b||typeof b.componente_id!=='string'||!await db.prepare('SELECT id FROM ctm_mapa_componente WHERE id=? AND aeronave_id=?').bind(b.componente_id,a).first())return c.json({error:'Componente não pertence à aeronave.'},400)
 const {componente_id,...eventoBody}=b;let d:Record<string,unknown>;try{d=validarEventoComponente(eventoBody)}catch(e){return c.json({error:String(e instanceof Error?e.message:'evento inválido')},400)}
 const id=crypto.randomUUID(),autor=c.get('usuario').id;const colMap:Record<string,string>={tipo:'tipo_evento',horas:'horas_aeronave',pousos:'pousos_aeronave',ciclos:'ciclos_aeronave'};const keys=Object.keys(d),cols=keys.map(k=>colMap[k]||k)
 const insert=db.prepare(`INSERT INTO ctm_componente_eventos(id,componente_id,aeronave_id,${cols.join(',')},criado_por) VALUES(${Array(cols.length+4).fill('?').join(',')})`).bind(id,componente_id,a,...keys.map(k=>d[k]),autor)
 const historial=db.prepare(`INSERT INTO ctm_historico(modulo,registro_id,aeronave_id,versao,acao,autor,motivo,posterior) SELECT 'componentes',?,?,COALESCE(MAX(versao),0)+1,'EVENTO',?,?,? FROM ctm_historico WHERE modulo='componentes' AND registro_id=?`).bind(componente_id,a,autor,String(d.tipo),JSON.stringify({evento_id:id,...d}),componente_id)
 try{await db.batch([insert,historial])}catch(e){if(/constraint|check/i.test(String(e)))return c.json({error:'Evento incompatível com o histórico do componente.'},409);throw e}
 return c.json({id},201)
})
coordenacao.get('/permissoes', async c => {
  return c.json({ podeEditar: await podeEditar(c.env.SHARE_DB, c.get('usuario')) })
})

coordenacao.get('/reportes',async c=>{
  const aeronave = c.req.query('aeronave_id')?.trim() || null
  const dados=await c.env.SHARE_DB.prepare(`SELECT r.*,a.matricula_registro,
    (SELECT COUNT(*) FROM ctm_historico h WHERE h.modulo='reportes' AND h.registro_id=r.id) AS versao
    FROM ctm_reports_mobile r JOIN aeronave a ON a.id=r.aeronave_id
    WHERE (?1 IS NULL OR r.aeronave_id = ?1)
    ORDER BY (r.status='resolved'),CASE r.severidade WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,r.criado_em DESC`).bind(aeronave).all()
  return c.json({registros:dados.results,podeEditar:await podeEditar(c.env.SHARE_DB, c.get('usuario'))})
})
coordenacao.get(inicio+'/historico/:modulo',async c=>{
  const rows=await c.env.SHARE_DB.prepare(`SELECT h.*,COALESCE(u.nome_completo,h.autor) AS responsavel FROM ctm_historico h LEFT JOIN user_profiles u ON u.id=h.autor
    WHERE modulo=? AND aeronave_id=? ORDER BY h.data DESC,h.versao DESC`).bind(c.req.param('modulo'),String(c.req.param('aeronave')||'')).all()
  return c.json({eventos:rows.results})
})
const caminho=inicio+'/registros/:modulo'
coordenacao.get(caminho,async c=>{
  const modulo=c.req.param('modulo')||'', aeronave=String(c.req.param('aeronave')||'')||''
  if (!Object.prototype.hasOwnProperty.call(modulos,modulo)) return c.notFound()
  const {tabela,campos,obrigatorios}=modulos[modulo]
  const db=c.env.SHARE_DB
  const schema=(await db.prepare(`PRAGMA table_info(${tabela})`).all<{name:string;notnull:number;dflt_value:unknown}>()).results
  const escopo=modulo==='pecas'?'ordem_servico_id IN (SELECT id FROM ctm_ras WHERE aeronave_id=?)':'aeronave_id=?'
  const registros=(await db.prepare(`SELECT t.*,(SELECT COUNT(*) FROM ctm_historico h WHERE h.modulo=? AND h.registro_id=t.id) AS versao FROM ${tabela} t WHERE ${escopo} AND ${ativo(modulo,'t')} ORDER BY id`).bind(modulo,aeronave).all()).results
  const componentesOpcao=modulo==='limites_micca'?(await db.prepare('SELECT id,nome,numero_da_peca,numero_de_serie FROM ctm_mapa_componente WHERE aeronave_id=? ORDER BY nome').bind(aeronave).all<any>()).results.map((r:any)=>({id:r.id,nome:`${r.nome} · P/N ${r.numero_da_peca||'—'} · S/N ${r.numero_de_serie||'—'}`})):[]
  return c.json({campos:campos.filter(k=>schema.some(col=>col.name===k)).map(k=>({nome:k,tipo:campoData(k)?'date':campoNumerico(k)?'number':'text',opcoes:k==='componente_id'?componentesOpcao:opcoesDoModulo(modulo,k),obrigatorio:obrigatorios.includes(k)||schema.some(col=>col.name===k && col.notnull && col.dflt_value==null)})),registros:registros.map(r=>({...r,bloqueado:encerrado(r,modulo)})),podeEditar:await podeEditar(c.env.SHARE_DB, c.get('usuario'))})
})
coordenacao.on(['POST','PATCH','DELETE'],[caminho,caminho+'/:id'],async c=>{
  const modulo=c.req.param('modulo')||'', aeronave=String(c.req.param('aeronave')||'')||'', id=c.req.param('id')
  const novo=c.req.method==='POST', arquivo=c.req.method==='DELETE'
  if (novo===Boolean(id)) return c.notFound()
  const reporte=modulo==='reportes'
  if (reporte ? novo||arquivo : !Object.prototype.hasOwnProperty.call(modulos,modulo)) return c.notFound()
  const tabela=reporte?'ctm_reports_mobile':modulos[modulo].tabela
  const db=c.env.SHARE_DB
  const escopo=modulo==='pecas'?'ordem_servico_id IN (SELECT id FROM ctm_ras WHERE aeronave_id=?)':'aeronave_id=?'
  const antes=id?await db.prepare(`SELECT * FROM ${tabela} WHERE id=? AND ${escopo} AND ${ativo(modulo,tabela)}`).bind(id,aeronave).first():null
  if (id && !antes || !await db.prepare('SELECT id FROM aeronave WHERE id=?').bind(aeronave).first()) return c.notFound()
  const body=await c.req.json().catch(()=>null)
  const motivo=String(body?.motivo||'').trim()
  if (!body || id && (!motivo || motivo.length>5000 || !Number.isSafeInteger(body.versao))) return c.json({error:'Informe o motivo e a versão atual.'},400)
  if (!reporte && antes && encerrado(antes,modulo)) return c.json({error:'Registro encerrado.'},409)
  const registro=id||crypto.randomUUID()
  const atual=await db.prepare('SELECT COUNT(*) AS n FROM ctm_historico WHERE modulo=? AND registro_id=?').bind(modulo,registro).first<{n:number}>()
  if (id && atual?.n!==body.versao) return c.json({error:'Registro alterado. Atualize a página.'},409)
  const valores:Record<string,string|number|null>={}
  if(reporte){
    const transicoes:Record<string,string[]>={open:['in_analysis'],in_analysis:['in_analysis','in_maintenance','resolved'],in_maintenance:['in_analysis','in_maintenance','resolved'],resolved:['in_analysis']}
    if (!transicoes[String(antes?.status)]?.includes(body.status)) return c.json({error:'Mudança de situação inválida.'},409)
    valores.status=body.status; valores.acao_corretiva=motivo
    valores.atualizado_em=new Date().toISOString()
  } else if (!arquivo){
    const config=modulos[modulo]
    const dados=body.dados||{}
    for(const k of config.campos){
      const raw=dados[k]
      if (raw==null || raw==='') {
        if(config.obrigatorios.includes(k)) return c.json({error:'Campo obrigatório: '+k},400)
        if(k in dados) valores[k]=null
        continue
      }
      const valor=String(raw).trim()
      if (!valor || valor.length>5000 || opcoesDoModulo(modulo,k) && !opcoesDoModulo(modulo,k)!.includes(valor) ||
          campoNumerico(k) && (!Number.isFinite(Number(valor)) || Number(valor)<0&&!campoSaldoComSinal(k)) ||
          campoData(k) && (!/^\d{4}-\d{2}-\d{2}$/.test(valor) || !Number.isFinite(Date.parse(valor)) || new Date(valor).toISOString().slice(0,10)!==valor)) return c.json({error:'Valor inválido: '+k},400)
      valores[k]=campoNumerico(k)?Number(valor):valor
    }
    if (modulo==='limites_micca' && valores.componente_id!=null && !await db.prepare('SELECT id FROM ctm_mapa_componente WHERE id=? AND aeronave_id=?').bind(valores.componente_id,aeronave).first()) return c.json({error:'O componente vinculado não pertence à aeronave selecionada.'},400)
    if (modulo==='oas' && (valores.total_pecas!=null || valores.total_mao_obra!=null)) {
      const colunas=await db.prepare('PRAGMA table_info(ctm_ordem_acompanhamento_servico)').all<{name:string}>()
      if(colunas.results.some(c=>c.name==='total_geral')) valores.total_geral=Number(valores.total_pecas||0)+Number(valores.total_mao_obra||0)
    }
    if (modulo==='pecas' && (!Number.isInteger(valores.quantidade) || Number(valores.quantidade)<1)) return c.json({error:'Informe uma quantidade positiva.'},400)
    if (modulo==='pecas' && !await db.prepare(`SELECT id FROM ctm_ras WHERE id=? AND aeronave_id=? AND data_saida IS NULL AND ${ativo('ras','ctm_ras')}`).bind(valores.ordem_servico_id,aeronave).first()) return c.json({error:'Selecione um RAS aberto desta matrícula.'},400)
    if (valores.data_saida && (String(valores.data_saida)<String(valores.data_entrada) || modulo==='oas' && (!valores.os_oficina || !valores.oficina_nome || !valores.observacoes))) return c.json({error:'Confira as datas, a oficina, a OS e a descrição do serviço.'},400)
    if (valores.tipo_rateio==='horas' && (!valores.relatorio_voo_de || !valores.relatorio_voo_ate || valores.relatorio_voo_de>valores.relatorio_voo_ate)) return c.json({error:'Informe o período do rateio por uso.'},400)
    if (modulo==='ras' && valores.oas_numero && !await db.prepare(`SELECT id FROM ctm_ordem_acompanhamento_servico WHERE numero=? AND aeronave_id=? AND ${ativo('oas','ctm_ordem_acompanhamento_servico')}`).bind(valores.oas_numero,aeronave).first()) return c.json({error:'OAS não localizada nesta matrícula.'},400)
    if (valores.data_saida && modulo==='ras' && !valores.descricao) return c.json({error:'Descreva os serviços registrados pela oficina.'},400)
    if (valores.status==='not_applicable' && !valores.aplicabilidade) return c.json({error:'Documente o motivo da não aplicabilidade.'},400)
    if (valores.status==='complied' && (!valores.metodo_de_conformidade||!valores.data_de_conformidade)) return c.json({error:'Informe a referência e a data do cumprimento.'},400)
  }
  if (modulo==='pecas' && antes) {
    const pai=await db.prepare('SELECT * FROM ctm_ras WHERE id=? AND aeronave_id=?').bind(antes.ordem_servico_id,aeronave).first()
    if (!pai || encerrado(pai,'ras')) return c.json({error:'O RAS desta peça está encerrado.'},409)
  }
  if (modulo==='ras' && arquivo && await db.prepare(`SELECT id FROM ctm_pecas_trocadas WHERE ordem_servico_id=? AND ${ativo('pecas','ctm_pecas_trocadas')} LIMIT 1`).bind(registro).first()) return c.json({error:'RAS com peças vinculadas.'},409)
  const cmds:D1PreparedStatement[]=[]
  if(novo){
    valores.id=registro
    if(modulo!=='pecas') valores.aeronave_id=aeronave
    cmds.push(db.prepare(`INSERT INTO ${tabela} (${Object.keys(valores)}) VALUES (${Object.keys(valores).map(()=>'?')})`).bind(...Object.values(valores)))
  } else if (!arquivo) {
    cmds.push(db.prepare(`UPDATE ${tabela} SET ${Object.keys(valores).map(k=>k+'=?')} WHERE id=? AND ${escopo}`).bind(...Object.values(valores),registro,aeronave))
  }
  cmds.push(db.prepare('INSERT INTO ctm_historico(modulo,registro_id,aeronave_id,versao,acao,autor,motivo,anterior,posterior) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(modulo,registro,aeronave,(atual?.n||0)+1,novo?'CRIAR':arquivo?'ARQUIVAR':'EDITAR',c.get('usuario').id,motivo||null,antes?JSON.stringify(antes):null,JSON.stringify({...antes,...valores})))
  try { await db.batch(cmds) } catch(e){
    if (/constraint/i.test(String(e))) return c.json({error:'Conflito de versão ou dados incompatíveis com o cadastro.'},409)
    throw e
  }
  return c.json({id:registro},novo?201:200)
})
coordenacao.get(inicio+'/rateio/:id',async c=>{
  const db=c.env.SHARE_DB, id=String(c.req.param('aeronave')||'')
  const o=await db.prepare(`SELECT * FROM ctm_ordem_acompanhamento_servico WHERE aeronave_id=? AND id=? AND ${ativo('oas','ctm_ordem_acompanhamento_servico')}`).bind(id,c.req.param('id')).first()
  if(!o) return c.notFound()
  const cotas=await db.prepare(`SELECT ca.id,ca.cliente_id,ca.socio_id,ca.status,ca.percentual_sociedade,COALESCE(s.nome,cl.razao_social,ca.id) nome FROM cotista_aeronave ca LEFT JOIN cliente cl ON cl.id=ca.cliente_id LEFT JOIN hold_socios s ON s.id=ca.socio_id WHERE ca.aeronave_id=?`).bind(id).all<CotaVooPortal & {nome:string}>()
  const voos=o.tipo_rateio==='horas'?await db.prepare('SELECT * FROM lancamentos_diario_bordo WHERE aeronave_id=? AND date(data_registro) BETWEEN ? AND ?').bind(id,o.relatorio_voo_de??null,o.relatorio_voo_ate??null).all():{results:[]}
  return c.json(ratear(o,cotas.results,voos.results))
})
coordenacao.get(inicio+'/financeiro',async c=>{
  const r=await c.env.SHARE_DB.prepare(`SELECT v.competencia,v.categoria_nome,v.descricao_despesa,v.valor_rateado_centavos,v.dominio,v.status,COALESCE(s.nome,cl.razao_social,v.participante_id) cotista FROM vw_balanco_rateios v LEFT JOIN cotista_aeronave ca ON ca.id=v.participante_id LEFT JOIN cliente cl ON cl.id=ca.cliente_id LEFT JOIN hold_socios s ON s.id=ca.socio_id WHERE v.aeronave_id=? AND UPPER(COALESCE(v.status,'')) NOT IN ('CANCELADO','CANCELADA','ESTORNO','ESTORNADO') ORDER BY v.competencia DESC`).bind(String(c.req.param('aeronave')||'')).all()
  return c.json({registros:r.results})
})
coordenacao.get(inicio+'/previsoes',async c=>{
  const db=c.env.SHARE_DB, id=String(c.req.param('aeronave')||''), hoje=new Date().toLocaleDateString('sv-SE',{timeZone:'America/Sao_Paulo'})
  const [d,voos,programa,componentes]=await Promise.all([
    db.prepare('SELECT * FROM diario_mes WHERE aeronave_id=? ORDER BY ano DESC,mes DESC LIMIT 1').bind(id).first(),
    db.prepare("SELECT tempo_ac,tempo_cor,tempo_dep,tempo_pou,tempo_voo,tempo_total FROM lancamentos_diario_bordo WHERE aeronave_id=? AND date(data_registro) BETWEEN date(?,'-89 days') AND date(?)").bind(id,hoje,hoje).all(),
    db.prepare(`SELECT * FROM ctm_programa_manutencao WHERE aeronave_id=? AND ${ativo('programa','ctm_programa_manutencao')}`).bind(id).all(),
    db.prepare(`SELECT * FROM ctm_mapa_componente WHERE aeronave_id=? AND ${ativo('componentes','ctm_mapa_componente')}`).bind(id).all()])
  const modoSolicitado=c.req.query('modo')
  const porVoo=modoSolicitado==='tvoo' || (modoSolicitado!=='celula' && d?.modo_celula==='tvoo')
  const leitura=porVoo?d?.celula_atual_tvoo:d?.celula_atual_ttotal
  const horas=leitura==null?null:Number(leitura)
  const tempos=voos.results.map(v=>porVoo?temposVooPortal(v).minutosVoo:temposVooPortal(v).minutosOperacionais)
  const media=d && tempos.length && tempos.every(v=>v!=null)?tempos.reduce<number>((a,b)=>a+Number(b),0)/5400:null
  const itens=[...programa.results.map(r=>prever(r,false,horas,media,hoje)),...componentes.results.map(r=>prever(r,true,horas,media,hoje))]
  return c.json({modo:porVoo?'tvoo':'celula',horas,media,itens:itens.sort((a,b)=>(a.data||'9999').localeCompare(b.data||'9999'))})
})
