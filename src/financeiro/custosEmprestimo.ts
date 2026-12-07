import { listarTodos } from './repositories/d1'
import { usuarioPodeDarBaixaDireta } from './financeiroAuth'
import { validSettlementDate } from './FinanceiroKernel'
type Row=Record<string,unknown>
export const ORIGEM_EMPRESTIMO='RECIBO_VOO_EMPRESTIMO'
const erro=(s:string):never=>{throw new Error(s)}
const reciboSql=`SELECT r.*,ca.cliente_id AS tomador_cliente_id,ca.socio_id AS tomador_socio_id
 FROM recibos r LEFT JOIN cotista_aeronave ca ON ca.id=r.pagador_id
 WHERE r.id=? AND r.tipo_recibo='recibo_pagamento' AND r.rateado=0 AND r.pagador_tipo='cotista_aeronave'
 AND r.aeronave_id IS NOT NULL AND ca.aeronave_id<>r.aeronave_id
 AND (ca.cliente_id IS NOT NULL OR ca.socio_id IS NOT NULL)
 AND UPPER(COALESCE(r.status,'')) IN ('EMITIDO','EMAIL_ENVIADO')`
export async function opcoesCustoEmprestimo(db:D1Database,id:string) {
 const r=await db.prepare(reciboSql).bind(id).first<Row>()
 if(!r) return erro('recibo_emprestimo_incompativel')
 const voos=await listarTodos(db,`SELECT id,data_registro,numero_voo,trecho FROM lancamentos_diario_bordo
 WHERE aeronave_id=? AND voo_emprestado=1 AND date(data_registro)<=date(?)
 AND ((? IS NOT NULL AND cliente_tomador_emprestimo_id=?) OR (? IS NOT NULL AND socio_tomador_emprestimo_id=?))
 ORDER BY data_registro DESC,id`,r.aeronave_id,r.data_emissao,r.tomador_cliente_id,r.tomador_cliente_id,r.tomador_socio_id,r.tomador_socio_id)
 return {voos,valor_centavos:r.valor,competencia:r.data_emissao,tomador:r.nome_pagador}
}
export async function registrarCustoEmprestimo(db:D1Database,id:string,body:Row,user:string) {
 const r=await db.prepare(reciboSql).bind(id).first<Row>()
 if(!r) return erro('recibo_emprestimo_incompativel')
 const existente=await db.prepare('SELECT id,status FROM lancamentos WHERE origem_tipo=? AND origem_id=?').bind(ORIGEM_EMPRESTIMO,id).first<Row>()
 if(existente) return {ok:true,id:existente.id,idempotente:true}
 if(r.lancamento_id) return erro('recibo_ja_vinculado')
 const ids=Array.isArray(body.voos_ids)? [...new Set(body.voos_ids.map(String))]:[]
 const opcoes=await opcoesCustoEmprestimo(db,id)
 if(!ids.length||ids.length>100||ids.some(i=>!opcoes.voos.some(v=>v.id===i))) return erro('voo_emprestimo_incompativel')
 // Unique origin via deterministic primary key; the receipt is the original document, not a second cost.
 const chave='emprestimo:'+id
 await db.batch([
 db.prepare(`INSERT INTO lancamentos(id,aeronave_id,cotista_aeronave_id,cliente_id,periodicidade,data_emissao,data_vencimento,descricao,
 fornecedor_nome,categoria_nome,fluxo,tipo_caixa,valor_centavos,status,numero_recibo,numero_doc,url_recibo,pago_diretamente,reembolsavel,
 origem_tipo,origem_id,idempotency_key,escopo_financeiro,tipo_rateio,criado_por)
 SELECT ?,r.aeronave_id,r.pagador_id,ca.cliente_id,'ÚNICO',r.data_emissao,r.data_vencimento,r.descricao,r.recebedor_nome,r.categoria_nome,
 'SAIDA','CLIENTE',r.valor,'EM_ABERTO',r.numero_recibo,r.numero_documento_anexo,r.url_recibo,1,0,?,?,?,'FINANCEIRO','VARIAVEL_POR_VOO',?
 FROM recibos r JOIN cotista_aeronave ca ON ca.id=r.pagador_id
 WHERE r.id=? AND r.lancamento_id IS NULL AND r.status IN ('EMAIL_ENVIADO','EMITIDO') AND r.rateado=0
 AND NOT EXISTS(SELECT 1 FROM recibo_rateio WHERE recibo_id=r.id)
 AND NOT EXISTS(SELECT 1 FROM rateio_hold WHERE origem_tipo='RECIBO' AND origem_id=r.id)
 AND NOT EXISTS(SELECT 1 FROM lancamentos WHERE origem_id=r.id AND status<>'CANCELADO')`).bind(chave,ORIGEM_EMPRESTIMO,id,chave,user,id),
 db.prepare(`INSERT INTO custos_voos_emprestimo(recibo_id,lancamento_id,voos_ids_json,criado_por)
 VALUES (?,(SELECT id FROM lancamentos WHERE id=?),?,?)`).bind(id,chave,JSON.stringify(ids),user),
 db.prepare('UPDATE recibos SET lancamento_id=? WHERE id=? AND lancamento_id IS NULL').bind(chave,id),
 ])
 return {ok:true,id:chave,idempotente:false}
}
export async function baixarCustoEmprestimo(db:D1Database,id:string,body:Row,user:string) {
 if(!await usuarioPodeDarBaixaDireta(db,user)) return erro('baixa_nao_autorizada')
 const r=await db.prepare(`SELECT l.* FROM lancamentos l JOIN custos_voos_emprestimo e ON e.lancamento_id=l.id
 WHERE l.id=? AND l.origem_tipo=? AND l.tipo_caixa='CLIENTE' AND l.fluxo='SAIDA' AND l.reembolsavel=0`).bind(id,ORIGEM_EMPRESTIMO).first<Row>()
 if(!r) return erro('custo_emprestimo_nao_encontrado')
 const data=String(body.data_pagamento||'')
 if(!validSettlementDate(data)||data>new Date().toISOString().slice(0,10)) return erro('data_pagamento_invalida')
 if(Number(body.valor_pago_real_centavos)!==Number(r.valor_centavos)) return erro('baixa_emprestimo_exige_valor_integral')
 if(body.pago_por && body.pago_por!==r.cotista_aeronave_id) return erro('pagador_emprestimo_incompativel')
 if(r.status==='PAGO' && r.data_pagamento===data) return {ok:true,id,idempotente:true}
 if(!['EM_ABERTO','EM_ATRASO'].includes(String(r.status))) return erro('custo_emprestimo_nao_aberto')
 const comprovante=typeof body.comprovante_url==='string'?body.comprovante_url:null
 await db.batch([
 db.prepare(`INSERT INTO auditoria_financeira(id,entidade,entidade_id,operacao,valor_anterior_centavos,valor_novo_centavos,usuario_id,motivo)
 VALUES (CASE WHEN EXISTS(SELECT 1 FROM lancamentos WHERE id=? AND status IN ('EM_ABERTO','EM_ATRASO') AND valor_centavos=?) THEN ? ELSE NULL END,'lancamentos',?,'BAIXA_DIRETA_EMPRESTIMO',0,?,?,?)`).bind(id,r.valor_centavos,crypto.randomUUID(),id,r.valor_centavos,user,'Pagamento direto pelo tomador do empréstimo'),
 db.prepare(`UPDATE lancamentos SET status='PAGO',data_pagamento=?,pago_por=cotista_aeronave_id,pago_por_cotista_id=cotista_aeronave_id,
 comprovante_url=?,atualizado_em=CURRENT_TIMESTAMP WHERE id=?`).bind(data,comprovante,id)
 ])
 return {ok:true,id}
}
export async function listarCustosEmprestimo(db:D1Database,aeronaveId:string,inicio:string|null,fim:string|null) {
 return listarTodos(db,`SELECT l.id,l.data_emissao AS competencia,l.data_vencimento,l.data_pagamento,l.valor_centavos,l.status,l.descricao,l.numero_recibo,
 l.numero_doc,l.url_recibo,r.nome_pagador AS tomador_nome,e.voos_ids_json,
 (SELECT MIN(d.data_registro) FROM lancamentos_diario_bordo d JOIN json_each(e.voos_ids_json) j ON j.value=d.id) AS data_voo_inicio,
 (SELECT MAX(d.data_registro) FROM lancamentos_diario_bordo d JOIN json_each(e.voos_ids_json) j ON j.value=d.id) AS data_voo_fim,
 (SELECT group_concat(d.trecho,' / ') FROM lancamentos_diario_bordo d JOIN json_each(e.voos_ids_json) j ON j.value=d.id) AS trecho
 FROM custos_voos_emprestimo e JOIN lancamentos l ON l.id=e.lancamento_id JOIN recibos r ON r.id=e.recibo_id
 WHERE l.aeronave_id=? AND l.status NOT IN ('CANCELADO','ESTORNO') AND (? IS NULL OR date(l.data_emissao)>=date(?))
 AND (? IS NULL OR date(l.data_emissao)<=date(?)) ORDER BY l.data_emissao,l.id`,aeronaveId,inicio,inicio,fim,fim)
}
