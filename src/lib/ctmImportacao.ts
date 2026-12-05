export const ENTIDADES_IMPORTACAO = ['componentes','limites_micca','inspecoes','discrepancias','estatistica'] as const
export type EntidadeImportacao = typeof ENTIDADES_IMPORTACAO[number]
export const STATUS_LINHA_IMPORTACAO = ['pendente','aprovado','rejeitado'] as const
export const STATUS_INSPECAO = ['pendente','prevista','em_andamento','concluida','cancelada']
export const STATUS_DISCREPANCIA = ['pendente','aberta','em_andamento','resolvida','cancelada']
export const CAMPOS_IMPORTACAO: Record<Exclude<EntidadeImportacao,'estatistica'>, string[]> = {
 componentes:['numero_fonte','nome','status','numero_da_peca','numero_de_serie','localizacao','fabricante','data_instalada','data_de_vencimento','data_leitura','total_horas_de_vida','horas_de_vida_atuais','ciclos_de_vida_totais','ciclos_de_vida_atuais','observacoes','tsn','pousos_tsn','ciclos_tsn','intervalo_horas_tbo_tlv','intervalo_meses_tbo_tlv','intervalo_pousos_tbo_tlv','intervalo_ciclos_tbo_tlv','status','observacoes','horas_instaladas','pousos_instalados','ciclos_instalados','horas_ultimo_servico','pousos_ultimo_servico','ciclos_ultimo_servico','data_ultimo_servico','horas_vencimento','pousos_vencimento','ciclos_vencimento','horas_restantes','dias_disponiveis'],
 limites_micca:['componente_id','numero_fonte','nome','numero_da_peca','numero_de_serie','status','observacoes','tsn','pousos_tsn','ciclos_tsn','intervalo_horas_tbo_tlv','intervalo_meses_tbo_tlv','intervalo_pousos_tbo_tlv','intervalo_ciclos_tbo_tlv','horas_instaladas','pousos_instalados','ciclos_instalados','data_instalada','horas_ultimo_servico','pousos_ultimo_servico','ciclos_ultimo_servico','data_ultimo_servico','horas_vencimento','pousos_vencimento','ciclos_vencimento','data_de_vencimento','horas_restantes','dias_disponiveis'],
 inspecoes:['numero','revisao','tipo','tsn','intervalo_horas','intervalo_meses','intervalo_pousos','intervalo_ciclos','data_entrada_servico','data_saida_servico','horas_atual','data_referencia','horas_inspecao_prevista','data_inspecao_prevista','horas_disponiveis','dias_disponiveis','tempo_servico_horas','local_manutencao','oas_numero','status'],
 discrepancias:['numero','descricao','tsn','data_observacao','prazo_horas','prazo_dias','horas_atual','data_referencia','horas_inspecao_prevista','data_inspecao_prevista','horas_disponiveis','dias_disponiveis','status','local_manutencao','oas_numero','acao_corretiva']
}
const NUMERICOS = new Set(Object.values(CAMPOS_IMPORTACAO).flat().filter(k=>/(?:horas|meses|pousos|ciclos|tsn|tempo_servico|valor_instalacao|disponiveis|disponivel|prazo_dias|validade_dias|contador_horas)/.test(k)))
const SALDOS_COM_SINAL = new Set(['horas_restantes','horas_disponiveis','dias_disponiveis'])
const DATAS = new Set(['data_instalada','data_de_vencimento','data_leitura','ultimo_servico_data','limite_vencimento_data','data_referencia','data_observacao','inspecao_prevista','vencimento_previsto','data_ultimo_servico','data_entrada_servico','data_saida_servico','data_inspecao_prevista'])
export function validarDataIso(v: unknown): boolean { return typeof v==='string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10)===v }
export function normalizarDadosImportacao(entidade: EntidadeImportacao, input: unknown): Record<string,unknown> {
 if (!input || typeof input!=='object' || Array.isArray(input)) throw new Error('dados deve ser um objeto JSON')
 const dados=input as Record<string,unknown>
 if (entidade==='estatistica') { const json=JSON.stringify(dados); if(json.length>200000) throw new Error('snapshot estatístico excede o limite'); return JSON.parse(json) }
 const campos=CAMPOS_IMPORTACAO[entidade], extra=Object.keys(dados).filter(k=>!campos.includes(k))
 if(extra.length) throw new Error('campo não permitido: '+extra[0])
 const out:Record<string,unknown>={}
 for(const [k,v] of Object.entries(dados)) {
  if(v===null||v===''){out[k]=null;continue}
  if(typeof v==='string'&&v.length>5000) throw new Error('valor excede limite: '+k)
  if(NUMERICOS.has(k)) { const n=Number(v); if(!Number.isFinite(n)||n<0&&!SALDOS_COM_SINAL.has(k)) throw new Error('valor numérico inválido: '+k); out[k]=n }
  else if(DATAS.has(k)) { if(!validarDataIso(v)) throw new Error('data inválida: '+k); out[k]=v }
  else if(typeof v!=='string') throw new Error('valor textual inválido: '+k)
  else out[k]=v.trim()
 }
 if(entidade==='componentes') { if(!out.nome) throw new Error('componente requer nome'); if(out.status==null) out.status=null; else if(!['vencido','urgente','atencao','ok'].includes(String(out.status))) throw new Error('status de componente inválido'); if(out.horas_de_vida_atuais==null) out.horas_de_vida_atuais=null; if(out.ciclos_de_vida_atuais==null) out.ciclos_de_vida_atuais=null }
 if(entidade==='limites_micca' && (!out.numero_fonte||!out.nome)) throw new Error('limite MICCA requer número de origem e descrição')
 if(entidade==='limites_micca' && out.status!=null && !['pendente','prevista','em_andamento','concluida','cancelada','nao_aplicavel'].includes(String(out.status))) throw new Error('status do limite MICCA inválido')
 if(entidade==='inspecoes' && (!out.numero || (out.status!=null&&!STATUS_INSPECAO.includes(String(out.status))))) throw new Error('inspeção requer número e status válido')
 if(entidade==='discrepancias' && (!out.numero || !out.descricao || (out.status!=null&&!STATUS_DISCREPANCIA.includes(String(out.status))))) throw new Error('discrepância requer número, descrição e status válido')
 return out
}
export function chaveComponenteImportacao(dados: Record<string,unknown>): string | null {
 const pn=String(dados.numero_da_peca??'').trim().toUpperCase(), sn=String(dados.numero_de_serie??'').trim().toUpperCase(), nome=String(dados.nome??'').trim().toUpperCase()
 return pn&&sn&&nome?JSON.stringify([pn,sn,nome]):null
}
export function validarEventoComponente(input: unknown): Record<string,unknown> {
 if(!input||typeof input!=='object'||Array.isArray(input)) throw new Error('evento inválido')
 const b=input as Record<string,unknown>, allowed=['tipo','data_evento','horas','pousos','ciclos','descricao']
 if(Object.keys(b).some(k=>!allowed.includes(k))) throw new Error('campo de evento não permitido')
 if(typeof b.tipo!=='string'||!['instalacao','remocao','inspecao','revisao','transferencia','ajuste'].includes(b.tipo.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,''))||!validarDataIso(b.data_evento)) throw new Error('tipo e data_evento válidos são obrigatórios')
 const tipoNormalizado=b.tipo.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'')
 const out:Record<string,unknown>={tipo:tipoNormalizado,data_evento:b.data_evento}
 for(const k of ['horas','pousos','ciclos']) if(b[k]!=null&&b[k]!==''){const n=Number(b[k]);if(!Number.isSafeInteger(n)&&k!=='horas'||!Number.isFinite(n)||n<0)throw new Error('contador inválido: '+k);out[k]=n}
 for(const k of ['descricao']) if(b[k]!=null){if(typeof b[k]!=='string'||b[k].length>5000)throw new Error('texto inválido: '+k);out[k]=b[k].trim()}
 return out
}
export function resumoImportacao(lote: Record<string,unknown>) { const {estado,...rest}=lote; return {...rest,status:estado} }
export function linhaImportacao(row: Record<string,unknown>) {
 const {dados_json,avisos_extracao_json,...rest}=row
 let dados:unknown={};let avisos_extracao:unknown=[]
 try { dados=typeof dados_json==='string'?JSON.parse(dados_json):dados_json??{} } catch { dados={} }
 try { avisos_extracao=typeof avisos_extracao_json==='string'?JSON.parse(avisos_extracao_json):avisos_extracao_json??[] } catch { avisos_extracao=[] }
 return {...rest,dados,avisos_extracao}
}
