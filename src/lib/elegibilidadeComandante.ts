// RBAC 61.33: tolerância de habilitação não se estende ao CMA.
export type Credencial = {tipo_habilitacao:string;data_validade:string|null;validade_cma:string|null}
export type PendenciaComandante = { error:string; detail:string; tripulante_id:string; tripulante_nome:string; documento:string; data_validade:string|null; limite_tolerancia:string|null; dias_vencido:number|null }
export type AvaliacaoComandante = { bloqueio:PendenciaComandante|null; alertas:PendenciaComandante[] }
const DIA=86400000
function diaISO(valor:string|null|undefined):string|null {
  const d=String(valor||'').trim().slice(0,10)
  if(!/^\d{4}-\d{2}-\d{2}$/.test(d))return null
  const t=Date.parse(d+'T00:00:00Z')
  return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===d?d:null
}
const dataBR=(d:string)=>d.split('-').reverse().join('/')
const adicionar=(d:string,n:number)=>new Date(Date.parse(d+'T00:00:00Z')+n*DIA).toISOString().slice(0,10)
const maisRecente=(ds:(string|null)[])=>ds.map(diaISO).filter((d):d is string=>d!==null).sort().pop()||null
export function avaliarCredenciaisComandante(piloto:{id:string;nome_completo:string|null},habilitacoes:Credencial[],numeroMotores:number,dataFim:string):AvaliacaoComandante {
  const referencia=diaISO(dataFim)
  if(!referencia)throw new Error('periodo_invalido')
  const nome=piloto.nome_completo||'Comandante selecionado'
  const pendencia=(error:string,detail:string,documento:string,validade:string|null,limite:string|null=null,dias:number|null=null):PendenciaComandante=>({error,detail,tripulante_id:piloto.id,tripulante_nome:nome,documento,data_validade:validade,limite_tolerancia:limite,dias_vencido:dias})
  const cma=maisRecente(habilitacoes.map(h=>h.validade_cma))
  if(!cma||cma<referencia)return {alertas:[],bloqueio:pendencia('cma_vencido_ou_nao_cadastrado',cma?`O CMA do comandante ${nome} venceu em ${dataBR(cma)} ou estará vencido no período do voo. Atualize o CMA ou selecione outro comandante.`:`O comandante ${nome} não possui CMA com validade cadastrada. Atualize o cadastro ou selecione outro comandante.`,'CMA',cma)}
  if(numeroMotores<2)return {bloqueio:null,alertas:[]}
  // Preserva o requisito MLTE já existente no agendamento; não é certificação completa de tipo/IFR.
  const mlte=maisRecente(habilitacoes.filter(h=>/(^|[^A-Z])MLTE([^A-Z]|$)/i.test(h.tipo_habilitacao||'')).map(h=>h.data_validade))
  if(!mlte)return {alertas:[],bloqueio:pendencia('habilitacao_mlte_necessaria',`O comandante ${nome} não possui habilitação MLTE com validade cadastrada. Atualize a habilitação ou selecione outro comandante.`,'MLTE',null)}
  if(mlte>=referencia)return {bloqueio:null,alertas:[]}
  const dias=Math.round((Date.parse(referencia+'T00:00:00Z')-Date.parse(mlte+'T00:00:00Z'))/DIA)
  const limite=adicionar(mlte,30)
  // A norma autoriza expressamente menos de 30 dias; no 30º dia exigir conferência/revalidação.
  if(dias>=30)return {alertas:[],bloqueio:pendencia('habilitacao_mlte_vencida',`A habilitação MLTE do comandante ${nome} venceu em ${dataBR(mlte)}. Em ${dataBR(referencia)}, terá ${dias} dias de vencimento; a tolerância não está confirmada para esse período. Atualize a habilitação ou selecione outro comandante.`,'MLTE',mlte,limite,dias)}
  return {bloqueio:null,alertas:[pendencia('habilitacao_em_tolerancia',`A habilitação MLTE do comandante ${nome} vence/venceu em ${dataBR(mlte)}. No último dia previsto do voo, estará vencida há ${dias} dia(s), com ${30-dias} dia(s) até o limite de ${dataBR(limite)}. Providencie a renovação antes do limite.`,'MLTE',mlte,limite,dias)]}
}
