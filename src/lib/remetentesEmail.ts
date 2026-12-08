// Selection is server-side: callers never supply arbitrary From or Reply-To.
type Perfil = { id:string; email:string; status?:string|null }
type Env = { SHARE_DB:D1Database; EMAIL_FROM?:string; RESEND_API_KEY?:string; RESEND_WEBHOOK_SECRET?:string; CENTRAL_EMAIL_INBOUND_ENABLED?:string }
type Caixa = {id:string;endereco:string;tipo:string;usuario_id:string|null;permite_externo:number;inbound_ativo:number}
export type RemetenteDisponivel = {id:string;nome:string;endereco:string;from:string;reply_to:string|null;destino:'ZOHO'|'ERP';habilitado:boolean}
// All mailbox queries use the same role check; legacy memberships alone cannot grant ADM access.
export const guardaCaixaAdm = "(lower(c.endereco)<>'adm@share-brasil.com' OR EXISTS (SELECT 1 FROM user_profiles ap WHERE ap.id=m.usuario_id AND lower(trim(ap.status))='ativo' AND (lower(trim(COALESCE(ap.tipo_user,''))) IN ('admin','administrador') OR EXISTS (SELECT 1 FROM usuarios_funcoes af WHERE af.user_id=ap.id AND lower(trim(af.funcao)) IN ('admin','administrador')))))"
export async function podeUsarAdm(db:D1Database,userId:string):Promise<boolean> {
 const row=await db.prepare(`SELECT 1 AS permitido FROM user_profiles ap WHERE ap.id=? AND lower(trim(ap.status))='ativo' AND (lower(trim(COALESCE(ap.tipo_user,''))) IN ('admin','administrador') OR EXISTS(SELECT 1 FROM usuarios_funcoes af WHERE af.user_id=ap.id AND lower(trim(af.funcao)) IN ('admin','administrador')))`).bind(userId).first<{permitido:number}>()
 return row?.permitido===1
}
export const ativo = (status:unknown) => String(status??'').trim().toLowerCase()==='ativo'
export const aliasResposta = (endereco:string):string|null => {
 const m=/^([a-z0-9][a-z0-9._+-]*)@share-brasil\.com$/i.exec(endereco.trim())
 return m ? m[1].toLowerCase()+'@respostas.share-brasil.com' : null
}
export function inboundPronto(env:Env) { return env.CENTRAL_EMAIL_INBOUND_ENABLED==='true' && Boolean(env.RESEND_API_KEY && env.RESEND_WEBHOOK_SECRET) }
export async function remetentesDisponiveis(env:Env,user:Perfil):Promise<RemetenteDisponivel[]> {
 if(!ativo(user.status)) return []
 const caixas=(await env.SHARE_DB.prepare(`SELECT c.id,c.endereco,c.tipo,c.usuario_id,c.permite_externo,c.inbound_ativo
 FROM central_email_caixas c JOIN central_email_membros m ON m.caixa_id=c.id
 WHERE c.ativo=1 AND m.usuario_id=? AND m.enviar=1 AND m.visualizar=1 AND ${guardaCaixaAdm}
 AND ((c.tipo='INDIVIDUAL' AND c.usuario_id=? AND lower(c.endereco)=lower(?))
 OR (c.tipo='COMPARTILHADA' AND lower(c.endereco)='adm@share-brasil.com'))`).bind(user.id,user.id,user.email).all<Caixa>()).results||[]
 const opcoes:RemetenteDisponivel[]=[
 {id:'financeiro',nome:'Financeiro (Zoho)',endereco:'financeiro@sharebrasil.com.br',from:'financeiro@share-brasil.com',reply_to:'financeiro@sharebrasil.com.br',destino:'ZOHO',habilitado:Boolean(env.RESEND_API_KEY)},
 {id:'gestao',nome:'Gestão (Zoho)',endereco:'gestao@sharebrasil.com.br',from:'gestao@share-brasil.com',reply_to:'gestao@sharebrasil.com.br',destino:'ZOHO',habilitado:Boolean(env.RESEND_API_KEY)}
 ]
 for(const c of caixas){
  const alias=aliasResposta(c.endereco)
  if(!alias)continue
  opcoes.push({id:c.id,nome:c.tipo==='INDIVIDUAL'?'Minha conta corporativa':'Administrativo',endereco:c.endereco,from:c.endereco,
   reply_to:alias,destino:'ERP',habilitado:inboundPronto(env)&&c.permite_externo===1&&c.inbound_ativo===1})
 }
 return opcoes
}
// Only explicitly enabled, existing ERP mailboxes can receive an alias.
// Zoho addresses and arbitrary new aliases never create mailboxes.
export async function caixasDeResposta(db:D1Database,targets:string[]):Promise<Caixa[]> {
 const aliases=[...new Set(targets.map(x=>String(x).trim().toLowerCase()).filter(x=>/^[a-z0-9][a-z0-9._+-]*@respostas\.share-brasil\.com$/.test(x)))].slice(0,50)
 if(!aliases.length)return []
 const rows=(await db.prepare(`SELECT c.id,c.endereco,c.tipo,c.usuario_id,c.permite_externo,c.inbound_ativo FROM central_email_caixas c
 LEFT JOIN user_profiles p ON p.id=c.usuario_id
 WHERE c.ativo=1 AND c.inbound_ativo=1 AND
 ((c.tipo='INDIVIDUAL' AND lower(p.status)='ativo' AND lower(p.email)=lower(c.endereco)) OR (c.tipo='COMPARTILHADA' AND lower(c.endereco)='adm@share-brasil.com'))
 AND lower(c.endereco) IN (${aliases.map(()=>'?').join(',')})`).bind(...aliases.map(x=>x.replace('@respostas.share-brasil.com','@share-brasil.com'))).all<Caixa>()).results||[]
 return rows
}
