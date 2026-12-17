import { Hono, type Context } from 'hono'
import { caixasDeResposta, inboundPronto, aliasResposta, guardaCaixaAdm, ativo } from '../lib/remetentesEmail'
import { authenticatedColaborador, type Colaborador } from '../lib/auth'
import { escapeHtml } from '../lib/format'
import { getShareBrasilObject, shareBrasilBucket, shareBrasilFileName } from '../lib/storage'
import { uuid } from '../lib/strings'

type Bindings = { SHARE_DB: D1Database; SHARE_FILES?: R2Bucket; FILES: R2Bucket; RESEND_API_KEY?: string; RESEND_WEBHOOK_SECRET?: string; EMAIL_FROM?: string; CENTRAL_EMAIL_INBOUND_ENABLED?: string }
type Variables = Record<string, never>

export const centralEmailRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

const jsonArray = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap(jsonArray)
  if (typeof value !== 'string') return value == null ? [] : [String(value)]
  const raw = value.trim()
  if (!raw) return []
  try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed.flatMap(jsonArray) : [raw] } catch { return raw.split(/[;,\s]+/) }
}
const email = (value: unknown) => String(value ?? '').trim().toLowerCase()
const validEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
const uniqueEmails = (value: unknown) => [...new Set(jsonArray(value).map(email).filter(validEmail))]
const htmlSeguro = (value: unknown) => String(value ?? '').replace(/<\s*(script|style|form|iframe|object|embed)[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, '').replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '').replace(/javascript:/gi, '').trim()
const textoSeguro = (value: unknown) => String(value ?? '').trim().slice(0, 200000)
const bloqueado = (user: Colaborador) => ['inativo', 'desativado', 'bloqueado'].includes(String(user.status || '').trim().toLowerCase())

async function membro(db: D1Database, caixaId: string, userId: string, campo: string) {
  const row = await db.prepare(`SELECT m.${campo} AS permitido FROM central_email_membros m JOIN central_email_caixas c ON c.id=m.caixa_id WHERE m.caixa_id = ? AND m.usuario_id = ? AND c.ativo=1 AND ${guardaCaixaAdm}`).bind(caixaId, userId).first<{ permitido: number }>().catch(() => null)
  return Boolean(row?.permitido)
}
async function caixaDoUsuario(db: D1Database, id: string, userId: string) {
  return db.prepare(`SELECT c.*, m.visualizar, m.enviar, m.responder, m.encaminhar, m.arquivar, m.excluir, m.gerenciar_configuracoes, m.gerenciar_membros
    FROM central_email_caixas c JOIN central_email_membros m ON m.caixa_id = c.id AND m.usuario_id = ?
    WHERE c.id = ? AND c.ativo = 1 AND ${guardaCaixaAdm}`).bind(userId, id).first<any>()
}
function destinatariosDoBody(body: Record<string, unknown>) {
  return { para: uniqueEmails(body.para ?? body.destinatarios), cc: uniqueEmails(body.cc), bcc: uniqueEmails(body.bcc) }
}

centralEmailRoutes.get('/api/central-email/caixas', async c => {
  const user = await authenticatedColaborador(c); if (!user || bloqueado(user)) return c.json({ error: 'nao_autorizado' }, 401)
  const rows = await c.env.SHARE_DB.prepare(`SELECT c.id, c.endereco, c.nome, c.tipo, c.ativo, c.permite_externo, c.inbound_ativo, c.reply_to,
    m.visualizar, m.enviar, m.responder, m.encaminhar, m.arquivar, m.excluir, m.gerenciar_configuracoes, m.gerenciar_membros
    FROM central_email_caixas c JOIN central_email_membros m ON m.caixa_id = c.id AND m.usuario_id = ?
    WHERE c.ativo = 1 AND m.visualizar = 1 AND ${guardaCaixaAdm} ORDER BY c.tipo, c.nome`).bind(user.id).all()
  return c.json({ caixas: rows.results || [] })
})

centralEmailRoutes.get('/api/central-email/mensagens', async c => {
  const user = await authenticatedColaborador(c); if (!user || bloqueado(user)) return c.json({ error: 'nao_autorizado' }, 401)
  const caixaId = String(c.req.query('caixa_id') || '').trim(); const pasta = String(c.req.query('pasta') || 'inbox'); const busca = String(c.req.query('q') || '').trim()
  const caixas = caixaId ? [await caixaDoUsuario(c.env.SHARE_DB, caixaId, user.id)] : (await c.env.SHARE_DB.prepare(`SELECT c.* FROM central_email_caixas c JOIN central_email_membros m ON m.caixa_id=c.id AND m.usuario_id=? AND m.visualizar=1 WHERE c.ativo=1 AND ${guardaCaixaAdm}`).bind(user.id).all()).results
  const ids = (caixas || []).filter((x: any) => x && (caixaId ? x.visualizar === 1 : true)).map((x: any) => String(x.id)); if (!ids.length) return c.json({ mensagens: [] })
  const placeholders = ids.map((_, i) => `?${i + 1}`).join(','); const params: unknown[] = [...ids, user.id]
  const where = pasta === 'enviadas' ? `m.autor_usuario_id = ?${ids.length + 1}` : pasta === 'lixeira' ? `l.excluida=1` : pasta === 'arquivadas' ? `l.arquivada=1 AND l.excluida=0` : `l.excluida=0 AND l.arquivada=0 AND (m.autor_usuario_id <> ?${ids.length + 1} OR m.autor_usuario_id IS NULL)`
  const search = busca ? ` AND (lower(COALESCE(m.assunto,'')) LIKE ?${ids.length + 2} OR lower(COALESCE(m.texto,'')) LIKE ?${ids.length + 2} OR lower(m.remetente) LIKE ?${ids.length + 2})` : ''
  if (busca) params.push(`%${busca.toLowerCase()}%`)
  const rows = await c.env.SHARE_DB.prepare(`SELECT m.id,m.thread_id,m.caixa_id,m.autor_usuario_id,m.remetente,m.assunto,m.texto,m.origem,m.status,m.criado_em,m.enviado_em,
    l.lida,l.favorita,l.arquivada,l.excluida,l.ciente_em,t.references_header
    FROM central_email_messages m JOIN central_email_threads t ON t.id=m.thread_id LEFT JOIN central_email_leituras l ON l.mensagem_id=m.id AND l.usuario_id=?${ids.length + 1}
    WHERE m.caixa_id IN (${placeholders}) AND ${where}${search} ORDER BY datetime(m.criado_em) DESC LIMIT 200`).bind(...params).all()
  return c.json({ mensagens: rows.results || [] })
})

centralEmailRoutes.patch('/api/central-email/mensagens/:id/estado', async c => {
  const user = await authenticatedColaborador(c); if (!user || bloqueado(user)) return c.json({ error: 'nao_autorizado' }, 401)
  const id = c.req.param('id'); const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>)); const msg = await c.env.SHARE_DB.prepare('SELECT id, caixa_id FROM central_email_messages WHERE id=?').bind(id).first<any>()
  if (!msg || !(await membro(c.env.SHARE_DB, msg.caixa_id, user.id, 'visualizar'))) return c.json({ error: 'mensagem_nao_encontrada' }, 404)
  const fields = ['lida','favorita','arquivada','excluida']; const sets = fields.filter(f => body[f] !== undefined).map(f => `${f}=excluded.${f}`); if (!sets.length) return c.json({ error: 'nenhuma_atualizacao' }, 400)
  await c.env.SHARE_DB.prepare(`INSERT INTO central_email_leituras (mensagem_id,usuario_id,${fields.join(',')}) VALUES (?, ?, ${fields.map(f => body[f] ? 1 : 0).join(',')}) ON CONFLICT(mensagem_id,usuario_id) DO UPDATE SET ${sets.join(',')}, atualizado_em=CURRENT_TIMESTAMP`).bind(id, user.id).run()
  return c.json({ ok: true })
})

centralEmailRoutes.post('/api/central-email/mensagens/:id/ciencia', async c => {
  const user = await authenticatedColaborador(c); if (!user || bloqueado(user)) return c.json({ error: 'nao_autorizado' }, 401)
  const id = c.req.param('id'); const msg = await c.env.SHARE_DB.prepare('SELECT id,caixa_id FROM central_email_messages WHERE id=?').bind(id).first<any>()
  if (!msg || !(await membro(c.env.SHARE_DB, msg.caixa_id, user.id, 'visualizar'))) return c.json({ error: 'mensagem_nao_encontrada' }, 404)
  await c.env.SHARE_DB.prepare(`INSERT INTO central_email_leituras (mensagem_id,usuario_id,lida,ciente_em) VALUES (?, ?, 1, CURRENT_TIMESTAMP) ON CONFLICT(mensagem_id,usuario_id) DO UPDATE SET lida=1,ciente_em=CURRENT_TIMESTAMP,atualizado_em=CURRENT_TIMESTAMP`).bind(id, user.id).run()
  return c.json({ ok: true, ciente_em: new Date().toISOString() })
})


// The individual mailbox is resolved from authenticated profile, never from request data.
async function caixaPessoal(db:D1Database,user:Colaborador) {
  if(!ativo(user.status) || !aliasResposta(user.email)) return null
  return db.prepare(`SELECT c.id,c.endereco,c.nome,c.tipo,c.usuario_id,c.inbound_ativo,c.permite_externo,m.visualizar,m.enviar,m.responder,m.encaminhar,m.arquivar,m.excluir
    FROM central_email_caixas c JOIN central_email_membros m ON m.caixa_id=c.id AND m.usuario_id=c.usuario_id
    WHERE c.tipo='INDIVIDUAL' AND c.ativo=1 AND c.usuario_id=? AND lower(c.endereco)=lower(?) AND m.visualizar=1
    AND lower(c.endereco)<>'adm@share-brasil.com'`).bind(user.id,user.email).first<{id:string;endereco:string;nome:string;tipo:string;usuario_id:string;inbound_ativo:number;permite_externo:number;visualizar:number;enviar:number;responder:number;encaminhar:number;arquivar:number;excluir:number}>()
}
// A message from another mailbox is visible only if explicitly delivered internally to this person.
// Shared mailbox membership (including administrator) does not grant access to its history here.
export const escopoMensagemPessoal = `(m.caixa_id=?1 OR (m.origem IN ('INTERNA','EXTERNA_ENVIADA') AND EXISTS (
 SELECT 1 FROM central_email_destinatarios d WHERE d.mensagem_id=m.id AND d.usuario_id=?2 AND lower(d.endereco)=lower(?3) AND d.status='ENTREGUE'
)))`
type EmailContext=Context<{Bindings:Bindings;Variables:Variables}>
centralEmailRoutes.get('/api/email-pessoal/caixa',async c=>{
 const user=await authenticatedColaborador(c)
 if(!user || !ativo(user.status))return c.json({error:'nao_autorizado'},401)
 const caixa=await caixaPessoal(c.env.SHARE_DB,user)
 if(!caixa)return c.json({caixa:null,externo_pronto:false})
 return c.json({caixa,externo_pronto:inboundPronto(c.env)&&caixa.permite_externo===1&&caixa.inbound_ativo===1&&caixa.enviar===1})
})
centralEmailRoutes.get('/api/email-pessoal/mensagens',async c=>{
 const user=await authenticatedColaborador(c)
 if(!user||!ativo(user.status))return c.json({error:'nao_autorizado'},401)
 const caixa=await caixaPessoal(c.env.SHARE_DB,user)
 if(!caixa)return c.json({error:'caixa_individual_indisponivel'},403)
 const pasta=c.req.query('pasta')||'inbox', q=String(c.req.query('q')||'').trim().slice(0,200)
 const recebida="(m.autor_usuario_id IS NULL OR m.autor_usuario_id<>?2 OR (m.origem='INTERNA' AND EXISTS(SELECT 1 FROM central_email_destinatarios ds WHERE ds.mensagem_id=m.id AND ds.usuario_id=?2 AND lower(ds.endereco)=lower(?3) AND ds.status='ENTREGUE')))"
 const pastas:Record<string,string>={
  inbox:`COALESCE(l.excluida,0)=0 AND COALESCE(l.arquivada,0)=0 AND ${recebida}`,
  enviadas:"COALESCE(l.excluida,0)=0 AND m.caixa_id=?1 AND m.autor_usuario_id=?2",
  favoritas:"COALESCE(l.excluida,0)=0 AND COALESCE(l.favorita,0)=1",
  arquivadas:"COALESCE(l.excluida,0)=0 AND COALESCE(l.arquivada,0)=1",
  lixeira:"COALESCE(l.excluida,0)=1"
 }
 const filtro=pastas[pasta]
 if(!filtro || !Object.prototype.hasOwnProperty.call(pastas,pasta))return c.json({error:'pasta_invalida'},400)
 const offset=Math.max(0,Math.min(100000,Math.floor(Number(c.req.query('offset'))||0)))
 const busca="(?4='' OR instr(lower(COALESCE(m.assunto,'')),lower(?4))>0 OR instr(lower(COALESCE(m.texto,'')),lower(?4))>0 OR instr(lower(m.remetente),lower(?4))>0 OR instr(lower(m.para_json),lower(?4))>0)"
 const r=await c.env.SHARE_DB.prepare(`SELECT m.id,m.caixa_id,m.thread_id,m.remetente,m.assunto,m.texto,m.origem,m.status,m.criado_em,m.enviado_em,
 m.para_json,m.cc_json,CASE WHEN m.autor_usuario_id=?2 AND m.caixa_id=?1 THEN m.bcc_json ELSE '[]' END AS bcc_json,
 COALESCE(l.lida,0) lida,COALESCE(l.favorita,0) favorita,COALESCE(l.arquivada,0) arquivada,COALESCE(l.excluida,0) excluida,
 CASE WHEN m.autor_usuario_id=?2 AND m.caixa_id=?1 THEN 1 ELSE 0 END AS enviada_por_mim
 FROM central_email_messages m LEFT JOIN central_email_leituras l ON l.mensagem_id=m.id AND l.usuario_id=?2
 WHERE ${escopoMensagemPessoal} AND m.status<>'RASCUNHO' AND ${filtro} AND ${busca}
 ORDER BY datetime(COALESCE(m.enviado_em,m.criado_em)) DESC,m.id DESC LIMIT 51 OFFSET ?5`).bind(caixa.id,user.id,caixa.endereco,q,offset).all()
 const mensagens=r.results||[]
 const total=await c.env.SHARE_DB.prepare(`SELECT COUNT(*) AS n FROM central_email_messages m LEFT JOIN central_email_leituras l ON l.mensagem_id=m.id AND l.usuario_id=?2
 WHERE ${escopoMensagemPessoal} AND m.status<>'RASCUNHO' AND COALESCE(l.excluida,0)=0 AND COALESCE(l.arquivada,0)=0 AND COALESCE(l.lida,0)=0 AND ${recebida}`).bind(caixa.id,user.id,caixa.endereco).first<{n:number}>()
 return c.json({mensagens:mensagens.slice(0,50),tem_mais:mensagens.length>50,nao_lidas:total?.n||0})
})
centralEmailRoutes.patch('/api/email-pessoal/mensagens/:id/estado',async c=>{
 const user=await authenticatedColaborador(c)
 if(!user||!ativo(user.status))return c.json({error:'nao_autorizado'},401)
 const caixa=await caixaPessoal(c.env.SHARE_DB,user)
 if(!caixa)return c.json({error:'caixa_individual_indisponivel'},403)
 const id=c.req.param('id')
 const msg=await c.env.SHARE_DB.prepare(`SELECT m.id FROM central_email_messages m WHERE ${escopoMensagemPessoal} AND m.id=?4`).bind(caixa.id,user.id,caixa.endereco,id).first()
 if(!msg)return c.json({error:'mensagem_nao_encontrada'},404)
 const body=await c.req.json<Record<string,unknown>>().catch(()=>({} as Record<string,unknown>))
 const campos=['lida','favorita','arquivada','excluida'].filter(k=>typeof body[k]==='boolean'||body[k]===0||body[k]===1)
 if(!campos.length)return c.json({error:'nenhuma_atualizacao'},400)
 if((campos.includes('arquivada')&&!caixa.arquivar)||(campos.includes('excluida')&&!caixa.excluir))return c.json({error:'nao_autorizado'},403)
 await c.env.SHARE_DB.prepare(`INSERT INTO central_email_leituras(mensagem_id,usuario_id,${campos.join(',')}) VALUES(?,?,${campos.map(()=>'?').join(',')})
 ON CONFLICT(mensagem_id,usuario_id) DO UPDATE SET ${campos.map(k=>k+'=excluded.'+k).join(',')},atualizado_em=CURRENT_TIMESTAMP`).bind(id,user.id,...campos.map(k=>body[k]?1:0)).run()
 return c.json({ok:true})
})

async function enviarCentral(c:EmailContext,pessoal=false) {
  const user = await authenticatedColaborador(c); if (!user || bloqueado(user)) return c.json({ error: 'nao_autorizado' }, 401)
  const multipart = c.req.header('content-type')?.includes('multipart/form-data'); const body: Record<string, any> = multipart ? await c.req.parseBody({ all: true }) as any : await c.req.json().catch(() => ({}))
  const caixa = pessoal ? await caixaPessoal(c.env.SHARE_DB,user) : await caixaDoUsuario(c.env.SHARE_DB,String(body.caixa_id||'').trim(),user.id)
  if (!caixa || !caixa.enviar) return c.json({ error: 'caixa_sem_permissao_de_envio' }, 403)
  if(pessoal && multipart) return c.json({error:'anexos_pessoais_ainda_indisponiveis'},400)
  // Headers and thread membership for a reply must be resolved server-side.
  if(pessoal){
    delete body.thread_id; delete body.in_reply_to; delete body.references; delete body.html
    if(body.responder_id){
      if(!caixa.responder)return c.json({error:'nao_autorizado'},403)
      const anterior=await c.env.SHARE_DB.prepare(`SELECT m.message_id,m.references_header FROM central_email_messages m WHERE ${escopoMensagemPessoal} AND m.id=?4`).bind(caixa.id,user.id,caixa.endereco,String(body.responder_id)).first<{message_id:string|null;references_header:string|null}>()
      if(!anterior)return c.json({error:'mensagem_nao_encontrada'},404)
      if(anterior.message_id && /^<[^<>\r\n]+>$/.test(anterior.message_id)){
        body.in_reply_to=anterior.message_id
        body.references=[String(anterior.references_header||'').replace(/[\r\n]/g,' '),anterior.message_id].filter(Boolean).join(' ').slice(-10000)
      }
    }
  }
  const { para, cc, bcc } = destinatariosDoBody(body); const assunto = String(body.assunto || '').trim(); const texto = textoSeguro(body.texto ?? body.mensagem); const html = htmlSeguro(body.html || `<p>${escapeHtml(texto).replace(/\n/g, '<br>')}</p>`)
  if (!para.length || !assunto || !texto) return c.json({ error: 'destinatario_assunto_e_mensagem_obrigatorios' }, 400)
  const all = [...para, ...cc, ...bcc]; if(all.length>50)return c.json({error:'limite_destinatarios'},400)
  const perfis = await c.env.SHARE_DB.prepare(`SELECT id,email FROM user_profiles WHERE lower(email) IN (${all.map((_,i)=>`?${i+1}`).join(',')}) AND lower(COALESCE(status,'')) NOT IN ('inativo','desativado','bloqueado')`).bind(...all).all<any>(); const internal = new Set((perfis.results || []).map((p: any) => email(p.email))); const externos = all.filter(x => !internal.has(x));
  if (externos.length && (!inboundPronto(c.env) || !caixa.inbound_ativo || !aliasResposta(caixa.endereco) || (caixa.tipo === 'INDIVIDUAL' ? caixa.usuario_id !== user.id || email(caixa.endereco) !== email(user.email) : email(caixa.endereco) !== 'adm@share-brasil.com'))) return c.json({ error: 'caixa_externa_indisponivel' }, 403)
  if (externos.length && !caixa.permite_externo) return c.json({ error: 'caixa_nao_autorizada_para_externo' }, 403)
  if (externos.length && !para.some(x=>!internal.has(x))) return c.json({error:'destinatario_externo_principal_obrigatorio'},400)
  const threadId = String(body.thread_id || '').trim() || uuid(); const msgId = uuid(); const provedorId = uuid(); const origem = externos.length ? 'EXTERNA_ENVIADA' : 'INTERNA'; const status = externos.length ? 'PROCESSANDO' : 'ENVIADA';
  const refs = String(body.references || '').trim(); const inReplyTo = String(body.in_reply_to || '').trim() || null
  const statements: D1PreparedStatement[] = [c.env.SHARE_DB.prepare(`INSERT INTO central_email_threads (id,caixa_id,assunto,message_id,in_reply_to,references_header) VALUES (?,?,?,?,?,?)`).bind(threadId, caixa.id, assunto, provedorId, inReplyTo, refs || null), c.env.SHARE_DB.prepare(`INSERT INTO central_email_messages (id,thread_id,caixa_id,autor_usuario_id,provedor_email_id,message_id,in_reply_to,references_header,remetente,para_json,cc_json,bcc_json,assunto,texto,html_sanitizado,origem,status,enviado_em) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(msgId, threadId, caixa.id, user.id, provedorId, provedorId, inReplyTo, refs || null, caixa.endereco, JSON.stringify(para), JSON.stringify(cc), JSON.stringify(bcc), assunto, texto, html, origem, status, externos.length ? null : new Date().toISOString()), c.env.SHARE_DB.prepare(`INSERT INTO central_email_leituras (mensagem_id,usuario_id,lida) VALUES (?, ?, 1)`).bind(msgId, user.id)]
  for (const target of [...para.map(x => ['PARA',x]), ...cc.map(x => ['CC',x]), ...bcc.map(x => ['CCO',x])] as string[][]) { const profile = (perfis.results || []).find((p: any) => email(p.email) === target[1]); statements.push(c.env.SHARE_DB.prepare('INSERT INTO central_email_destinatarios (id,mensagem_id,endereco,tipo,usuario_id,status) VALUES (?,?,?,?,?,?)').bind(uuid(), msgId, target[1], target[0], profile?.id || null, internal.has(target[1]) ? 'ENTREGUE' : 'PENDENTE')) }
  await c.env.SHARE_DB.batch(statements)
  if (internal.size) for (const profile of (perfis.results || [])) { if (![...internal].includes(email(profile.email))) continue; await c.env.SHARE_DB.prepare(`INSERT OR IGNORE INTO central_email_leituras (mensagem_id,usuario_id,lida) VALUES (?, ?, 0)`).bind(msgId, profile.id).run() }
  if (externos.length) {
    if (!c.env.RESEND_API_KEY) return c.json({ error: 'resend_nao_configurado', id: msgId }, 503)
    const response = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${c.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': `central:${msgId}` }, body: JSON.stringify({ from: caixa.endereco, to: para.filter(x => !internal.has(x)), cc: cc.filter(x => !internal.has(x)), bcc: bcc.filter(x => !internal.has(x)), reply_to: aliasResposta(caixa.endereco), subject: assunto, html, text: texto, headers: { ...(inReplyTo ? { 'In-Reply-To': inReplyTo } : {}), ...(refs ? { References: refs } : {}) } }) })
    const data = await response.json() as Record<string, any>; if (!response.ok) { await c.env.SHARE_DB.prepare('UPDATE central_email_messages SET status=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=?').bind('FALHOU', msgId).run(); return c.json({ error: 'falha_ao_enviar_email', detalhe: data, id: msgId }, 502) }
    await c.env.SHARE_DB.prepare('UPDATE central_email_messages SET status=?, provedor_email_id=?, enviado_em=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=?').bind('ENVIADA', data.id || provedorId, new Date().toISOString(), msgId).run()
  }
  return c.json({ success: true, id: msgId, thread_id: threadId, origem }, 201)
}
centralEmailRoutes.post('/api/central-email/mensagens', c=>enviarCentral(c))
centralEmailRoutes.post('/api/email-pessoal/mensagens', c=>enviarCentral(c,true))

centralEmailRoutes.post('/api/webhooks/resend', async c => {
  const raw = await c.req.text(); const secret = c.env.RESEND_WEBHOOK_SECRET; const id = c.req.header('svix-id') || ''; const timestamp = c.req.header('svix-timestamp') || ''; const signature = c.req.header('svix-signature') || ''
  if (!secret) return c.json({ error: 'webhook_nao_configurado' }, 503)
  const epoch = Number(timestamp); if (!id || !Number.isFinite(epoch) || Math.abs(Date.now()/1000 - epoch) > 300) return c.json({ error: 'webhook_replay_rejeitado' }, 400)
  try {
    const secretBytes=Uint8Array.from(atob(secret.replace(/^whsec_/,'')),ch=>ch.charCodeAt(0))
    const key=await crypto.subtle.importKey('raw',secretBytes,{name:'HMAC',hash:'SHA-256'},false,['verify'])
    const signed=new TextEncoder().encode(`${id}.${timestamp}.${raw}`)
    let verified=false
    for(const candidate of signature.split(' ')){
      if(!candidate.startsWith('v1,'))continue
      try{if(await crypto.subtle.verify('HMAC',key,Uint8Array.from(atob(candidate.slice(3)),ch=>ch.charCodeAt(0)),signed)){verified=true;break}}catch{/* malformed signature */}
    }
    if(!verified)return c.json({error:'assinatura_invalida'},400)
  }catch{return c.json({error:'assinatura_invalida'},400)}

  let payload: any
  try { payload=JSON.parse(raw) } catch { return c.json({error:'evento_invalido'},400) }
  const eventId=id, db=c.env.SHARE_DB
  if (!payload?.data?.email_id || typeof payload.type!=='string') return c.json({error:'evento_invalido'},400)
  await db.prepare('INSERT OR IGNORE INTO central_email_eventos_provedor (id,tipo,provedor_email_id,payload_json) VALUES (?,?,?,?)').bind(eventId,payload.type,payload.data.email_id,raw).run()
  const evento=await db.prepare('SELECT processado FROM central_email_eventos_provedor WHERE id=?').bind(eventId).first<{processado:number}>()
  if(evento?.processado===1)return c.json({ok:true,idempotente:true})
  const concluir=()=>db.prepare('UPDATE central_email_eventos_provedor SET processado=1,processado_em=CURRENT_TIMESTAMP WHERE id=?').bind(eventId)
  const statusPorEvento:Record<string,string>={'email.sent':'ENVIADA','email.delivered':'ENTREGUE','email.delivery_delayed':'ATRASADA','email.failed':'FALHOU','email.bounced':'REJEITADA','email.complained':'RECLAMADA'}
  if(payload.type!=='email.received'){
    const status=statusPorEvento[payload.type]
    if(status)await db.batch([db.prepare(`UPDATE central_email_messages SET status=?,atualizado_em=CURRENT_TIMESTAMP WHERE provedor_email_id=? AND status NOT IN ('RECLAMADA','REJEITADA') AND (status<>'ENTREGUE' OR ? IN ('REJEITADA','RECLAMADA'))`).bind(status,payload.data.email_id,status),concluir()])
    else await concluir().run()
    return c.json({ok:true})
  }
  if(!inboundPronto(c.env))return c.json({error:'recebimento_indisponivel'},503)
  // Incoming content is data only. No auto-response, HTML execution or business action.
  const targets=uniqueEmails([payload.data.to,payload.data.received_for,payload.data.cc,payload.data.bcc])
  const caixas=await caixasDeResposta(db,targets)
  if(caixas.length!==1){
    await db.prepare('UPDATE central_email_eventos_provedor SET erro=?,processado=1,processado_em=CURRENT_TIMESTAMP WHERE id=?').bind(caixas.length?'multiplas_caixas_requerem_conferencia':'endereco_nao_autorizado',eventId).run()
    return c.json({ok:true,quarentena:true})
  }
  const caixa=caixas[0]
  const received=await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(payload.data.email_id)}`,{headers:{Authorization:`Bearer ${c.env.RESEND_API_KEY}`}})
  if(!received.ok)return c.json({error:'conteudo_indisponivel'},503)
  const content:any=await received.json()
  // Attachments remain in the provider until the authorized R2 ingestion is implemented.
  if((Array.isArray(payload.data.attachments)&&payload.data.attachments.length)||(Array.isArray(content.attachments)&&content.attachments.length)){
    await db.prepare('UPDATE central_email_eventos_provedor SET erro=? WHERE id=?').bind('anexos_pendentes_de_importacao',eventId).run()
  }
  const header=(name:string)=>Object.entries(content.headers||{}).find(([k])=>k.toLowerCase()===name)?.[1]
  const reply=String(header('in-reply-to')||'').slice(0,1000)
  const refs=String(header('references')||'').slice(0,10000)
  const existing=await db.prepare('SELECT id FROM central_email_messages WHERE provedor_email_id=?').bind(payload.data.email_id).first()
  if(existing){await concluir().run();return c.json({ok:true,idempotente:true})}
  const candidates=[...new Set([reply,...refs.split(/\s+/)].filter(Boolean))].slice(0,30)
  const thread=candidates.length?await db.prepare(`SELECT thread_id AS id FROM central_email_messages WHERE caixa_id=? AND message_id IN (${candidates.map(()=>'?').join(',')}) ORDER BY criado_em DESC LIMIT 1`).bind(caixa.id,...candidates).first<{id:string}>():null
  const threadId=thread?.id||uuid(), msgId=uuid()
  const statements:D1PreparedStatement[]=[]
  if(!thread)statements.push(db.prepare('INSERT INTO central_email_threads (id,caixa_id,assunto,message_id,in_reply_to,references_header) VALUES (?,?,?,?,?,?)').bind(threadId,caixa.id,payload.data.subject||null,payload.data.message_id||null,reply||null,refs||null))
  const texto=textoSeguro(content.text||String(content.html||'').replace(/<[^>]*>/g,' '))
  statements.push(db.prepare(`INSERT INTO central_email_messages (id,thread_id,caixa_id,provedor_email_id,message_id,in_reply_to,references_header,remetente,para_json,cc_json,bcc_json,assunto,texto,html_sanitizado,origem,status,enviado_em) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(msgId,threadId,caixa.id,payload.data.email_id,payload.data.message_id||null,reply||null,refs||null,String(payload.data.from||''),JSON.stringify([caixa.endereco]),'[]','[]',payload.data.subject||null,texto,null,'INBOUND','RECEBIDA',payload.data.created_at||new Date().toISOString()))
  statements.push(db.prepare(`INSERT OR IGNORE INTO central_email_leituras (mensagem_id,usuario_id,lida) SELECT ?,m.usuario_id,0 FROM central_email_membros m JOIN central_email_caixas c ON c.id=m.caixa_id WHERE m.caixa_id=? AND m.visualizar=1 AND ${guardaCaixaAdm}`).bind(msgId,caixa.id),concluir())
  await db.batch(statements)
  return c.json({ok:true,id:msgId})

})

centralEmailRoutes.get('/api/central-email/anexos/:id', async c => { const user = await authenticatedColaborador(c); if (!user) return c.json({ error: 'nao_autorizado' }, 401); const row = await c.env.SHARE_DB.prepare(`SELECT a.*,m.caixa_id FROM central_email_anexos a JOIN central_email_messages m ON m.id=a.mensagem_id WHERE a.id=?`).bind(c.req.param('id')).first<any>(); if (!row || !(await membro(c.env.SHARE_DB,row.caixa_id,user.id,'visualizar'))) return c.notFound(); const object = await getShareBrasilObject(shareBrasilBucket(c), row.r2_key); if (!object) return c.notFound(); return new Response(object.body,{headers:{'Content-Type':row.mime_type || 'application/octet-stream','Content-Disposition':`inline; filename="${shareBrasilFileName(row.nome_arquivo)}"`,'Cache-Control':'private, max-age=300'}}) })
