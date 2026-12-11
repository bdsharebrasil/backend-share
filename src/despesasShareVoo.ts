import { calcularTotaisDespesasTripulante, type DespesaTripulante } from './relatorioDespesaViagemTripulante'

type Voo = { numero_voo?: unknown; aeronave_id?: unknown; cliente_id?: unknown; socio_id?: unknown }
type Linha = Record<string, any>
const prefixo = 'envio-share:'
const texto = (v: unknown) => String(v ?? '').trim()
export const despesaImportadaShare = (item: Linha) => texto(item?.id).startsWith(prefixo)

export function categoriaDespesaShare(categoria: unknown, descricao: unknown): string {
  const t = [categoria, descricao].map(texto).join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  if (/combust|querosene|avgas|abastecimento/.test(t)) return 'Combustível'
  if (/hosped|hotel|pousada|diaria de hotel/.test(t)) return 'Hospedagem'
  if (/aliment|refeicao|restaurante|almoco|jantar/.test(t)) return 'Alimentação'
  if (/transport|uber|taxi|locacao de veiculo|estacionamento/.test(t)) return 'Transporte'
  return 'Outros'
}

/** A solicitação raiz identifica a operação; o número sozinho não identifica um voo. */
export async function consultarDespesasShareVoo(db: D1Database, voo: Voo) {
  if (!texto(voo.numero_voo) || !texto(voo.aeronave_id) || !texto(voo.cliente_id)) return { despesas: [] as Linha[], pendentes: [] as string[] }
  const { results } = await db.prepare(`SELECT e.id, e.descricao, e.valor, e.data_despesa, e.categoria_nome, e.subcategoria_1, e.subcategoria_2, e.subcategoria_3, e.subcategoria_4, e.observacoes, e.fornecedor,
    l.valor_centavos, CASE WHEN l.id IS NOT NULL AND l.tipo_caixa = 'SHARE' AND l.fluxo = 'SAIDA'
      AND UPPER(COALESCE(l.status, '')) <> 'CANCELADO'
      AND (UPPER(COALESCE(l.status, '')) IN ('PAGO','LIQUIDADO','QUITADO')
        OR EXISTS (SELECT 1 FROM contas_apagar cp WHERE cp.lancamentos_id = l.id AND UPPER(COALESCE(cp.status, '')) = 'PAGO'))
      THEN 1 ELSE 0 END AS pago
    FROM envio_despesas e JOIN solicitacoes_reserva_voo s ON s.id = e.solicitacao_relatorio_id
    LEFT JOIN hold_socios hs ON hs.id = s.socio_id
    LEFT JOIN lancamentos l ON l.id = e.lancamento_id
    WHERE s.numero_voo = ? AND s.aeronave_id = ? AND COALESCE(hs.holding_id, s.cliente_id) = ?
      AND COALESCE(NULLIF(TRIM(s.socio_id), ''), '') = ?
      AND s.solicitacao_origem_id IS NULL AND e.tipo = 'reembolso'
      AND UPPER(COALESCE(e.status, '')) <> 'CANCELADO'
    ORDER BY e.data_despesa, e.id`).bind(texto(voo.numero_voo), texto(voo.aeronave_id), texto(voo.cliente_id), texto(voo.socio_id)).all<Linha>()
  const despesas: Linha[] = []
  const pendentes: string[] = []
  for (const e of results || []) {
    const centavos = Math.round(Number(e.valor) * 100)
    if (!Number(e.pago) || !Number.isSafeInteger(centavos) || centavos <= 0 || Number(e.valor_centavos) !== centavos) {
      pendentes.push(texto(e.id))
      continue
    }
    despesas.push({
      id: prefixo + texto(e.id),
      data: texto(e.data_despesa).slice(0, 10),
      categoria: categoriaDespesaShare([e.categoria_nome,e.subcategoria_1,e.subcategoria_2,e.subcategoria_3,e.subcategoria_4].map(texto).join(' '), e.descricao),
      descricao: texto(e.descricao),
      valor: centavos / 100,
      pago_por: 'sharebrasil',
      observacoes: [texto(e.fornecedor), texto(e.observacoes)].filter(Boolean).join(' · '),
    })
  }
  return { despesas, pendentes }
}

/** Substitui apenas itens da origem financeira, mantendo a ordem e os IDs dos itens manuais. */
export function mesclarDespesasShareVoo(atuais: Linha[], importadas: Linha[]): Linha[] {
  const porId = new Map(importadas.map(item => [texto(item.id), item]))
  const mescladas: Linha[] = []
  for (const item of atuais) {
    if (!despesaImportadaShare(item)) { mescladas.push(item); continue }
    const oficial = porId.get(texto(item.id))
    if (oficial) { mescladas.push(oficial); porId.delete(texto(item.id)) }
  }
  return [...mescladas, ...porId.values()]
}

export function totaisDespesasShareVoo(despesas: Linha[]) {
  return calcularTotaisDespesasTripulante(despesas.map(item => {
    const p = texto(item.pago_por ?? item.paid_by).toLowerCase().replace(/[ -]+/g, '_')
    const pago_por: DespesaTripulante['pago_por'] = ['share', 'share_brasil', 'sharebrasil', 'empresa'].includes(p) ? 'sharebrasil'
      : ['cliente','client'].includes(p) ? 'cliente'
      : ['tripulante_2','tripulante2'].includes(p) ? 'tripulante_2' : 'tripulante_1'
    return { id: texto(item.id), categoria: texto(item.categoria), data: texto(item.data), descricao: texto(item.descricao),
      valor: Number(item.valor ?? item.amount) || 0, pago_por }
  }))
}

export async function validarDespesasShareVooProntas(db: D1Database, voo: Voo, atuais: Linha[]) {
  const { despesas, pendentes } = await consultarDespesasShareVoo(db, voo)
  if (pendentes.length) throw new Error('despesas_share_voo_pendentes_de_pagamento')
  const importadas = atuais.filter(despesaImportadaShare)
  const ids = new Set(importadas.map(item => texto(item.id)))
  if (ids.size !== importadas.length || importadas.length !== despesas.length || despesas.some(oficial => {
    const item = importadas.find(d => d.id === oficial.id)
    return !item || Number(item.valor) !== oficial.valor || item.pago_por !== oficial.pago_por || item.data !== oficial.data ||
      item.categoria !== oficial.categoria || item.descricao !== oficial.descricao
  })) throw new Error('despesas_share_voo_atualize_relatorio')
}
