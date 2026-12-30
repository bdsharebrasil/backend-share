/** Valores em centavos. Custos por competência; pagamentos até a data de corte.
 * Quando há parcelas detalhadas, elas definem valor, data e pagador de cada baixa.
 * O resumo do rateio é usado apenas para registros legados sem detalhamento.
 * Não usa lançamentos de caixa como despesas e não considera zero como ausente.
 */
export type ParticipanteBalanco = { id: string; nome: string; dominio: string }
export type RateioBalanco = {
  id: string; participanteId: string; dominio: string; origemChave: string;
  competencia: string; categoria: string; descricao: string; tipo: string;
  devido: number; pagoReal: number; pagadorId: string | null;
  direto: boolean; dataPagamento: string | null; status: string;
  /** Cotista que está com a conta inteira, mesmo sem baixa. Vazio: cada um paga a sua. */
  responsavelId?: string | null;
}
export type PagamentoBalanco = {
  id: string; rateioId: string; pagadorId: string | null;
  valor: number; data: string; status: string; tipoPagador?: string;
}
export type AjusteBalanco = {
  id: string; origemRateioId: string; destinoRateioId: string; valor: number; motivo: string;
}
function centavos(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Valor deve ser inteiro não negativo em centavos')
  return n
}
const ativos = (s: string) => !['CANCELADO', 'ESTORNO'].includes(s.toUpperCase())
export function calcularBalancoMensal(
  participantes: ParticipanteBalanco[], rateios: RateioBalanco[], pagamentos: PagamentoBalanco[],
  ajustes: AjusteBalanco[], inicio: string, fim: string, meses?: string[],
) {
  const avisos = new Set<string>()
  // Guarda os rateios de cada aviso para a tela apontar o que precisa de conciliação.
  const rateiosPorAviso = new Map<string, Map<string, RateioBalanco>>()
  const avisar = (mensagem: string, relacionados: RateioBalanco[]) => {
    avisos.add(mensagem)
    const registros = rateiosPorAviso.get(mensagem) ?? new Map<string, RateioBalanco>()
    for (const rateio of relacionados) registros.set(rateio.id, rateio)
    rateiosPorAviso.set(mensagem, registros)
  }
  const pagamentosPorRateio = new Map<string, PagamentoBalanco[]>()
  for (const pagamento of pagamentos) {
    const eventos = pagamentosPorRateio.get(pagamento.rateioId) ?? []
    eventos.push(pagamento)
    pagamentosPorRateio.set(pagamento.rateioId, eventos)
  }
  const cad = new Map(participantes.map(p => [p.id, p]))
  const todas = new Map(rateios.filter(r => ativos(r.status)).map(r => [r.id, { ...r, devido: centavos(r.devido) }]))
  for (const a of ajustes) {
    const de = todas.get(a.origemRateioId), para = todas.get(a.destinoRateioId)
    if (!de || !para || de.origemChave.startsWith('SEM_VINCULO:') || de.origemChave !== para.origemChave || de.dominio !== para.dominio || de.competencia !== para.competencia) {
      throw new Error(`Ajuste incompatível: ${a.id}`)
    }
    const valor = centavos(a.valor)
    if (valor > de.devido) throw new Error(`Ajuste supera o devido: ${a.id}`)
    de.devido -= valor; para.devido += valor
  }
  const semCompetencia = [...todas.values()].filter(r => !/^\d{4}-\d{2}-\d{2}$/.test(r.competencia))
  if (semCompetencia.length) avisar('Rateio sem competência válida: não incluído; corrigir antes de fechar.', semCompetencia)
  const linhas = [...todas.values()].filter(r => r.competencia >= inicio && r.competencia <= fim && (!meses || meses.includes(r.competencia.slice(0, 7))))
  const chaves = new Map<string, RateioBalanco>()
  for (const r of linhas) {
    const chave = `${r.origemChave}|${r.participanteId}|${r.competencia}`
    const anterior = chaves.get(chave)
    if (anterior) avisar('Mesma despesa repetida para o cotista: revisar origem, cobrança e espelho de reembolso.', [anterior, r])
    else chaves.set(chave, r)
  }

  const semOrigem = linhas.filter(r => r.origemChave.startsWith('SEM_VINCULO:'))
  if (semOrigem.length) avisar('Rateio sem origem identificada ou com referência ambígua: conferir lançamento/envio/movimento; ajuste entre cotistas bloqueado.', semOrigem)
  const saldos = new Map(participantes.map(p => [p.id, { ...p, devidoCentavos: 0, pagoCentavos: 0, emAbertoCentavos: 0, saldoCentavos: 0 }]))
  const matrizBruta: Record<string, Record<string, number>> = {}
  const grupos = new Map<string, typeof linhas>()
  const credito = (id: string | null, valor: number, dominio: string, rateio: RateioBalanco) => {
    if (!id || cad.get(id)?.dominio !== dominio) {
      if (valor) avisar('Pagamento sem cotista identificável no mesmo grupo: revisar pagador; caixa conjunto não é pagamento pessoal.', [rateio])
      return false
    }
    saldos.get(id)!.pagoCentavos += valor; return true
  }
  const atribuir = (pagador: string, beneficiario: string, valor: number) => {
    if (pagador === beneficiario || !valor) return
    matrizBruta[pagador] ??= {}; matrizBruta[pagador][beneficiario] = (matrizBruta[pagador][beneficiario] || 0) + valor
  }
  for (const r of linhas) {
    if (!saldos.has(r.participanteId)) throw new Error(`Rateio sem cotista: ${r.id}`)
    saldos.get(r.participanteId)!.devidoCentavos += r.devido
    const chave = `${r.dominio}|${r.origemChave}`
    const grupo = grupos.get(chave) || []; grupo.push(r); grupos.set(chave, grupo)
  }
  const despesas: Array<{ chave: string; dominio: string; competencia: string; descricao: string; categoria: string; tipo: string; totalCentavos: number; pagoCentavos: number; pendenteCentavos: number; excessoCentavos: number; rateios: Array<{ id: string; participanteId: string; valorCentavos: number; percentual: number }>; pagamentos: Array<{ pagadorId: string; valorCentavos: number }>; cobertura: Array<{ pagadorId: string; beneficiarioId: string; valorCentavos: number }> }> = []
  for (const grupo of grupos.values()) {
    const pagos = new Map<string, number>()
    const aplicacoes: Array<{ pagadorId: string; rateio: typeof grupo[number]; valor: number; legado: boolean }> = []
    const registrar = (pagador: string | null, valor: number, rateio: typeof grupo[number], legado = false) => {
      if (!credito(pagador, valor, rateio.dominio, rateio)) return
      pagos.set(pagador!, (pagos.get(pagador!) || 0) + valor)
      aplicacoes.push({ pagadorId: pagador!, rateio, valor, legado })
    }
    // Parcelas detalhadas preservam pagamentos mistos (holding e cotista), além
    // de baixas feitas por mais de um cotista. Não atribuir o total consolidado
    // do rateio ao último pagador quando já existe esse detalhamento.
    const custoGrupo = grupo.reduce((s, r) => s + r.devido, 0)
    for (const r of grupo) {
      const eventos = (pagamentosPorRateio.get(r.id) ?? [])
        .filter(p => String(p.status || '').toUpperCase() === 'CONFIRMADO')
      const valorAtual = centavos(r.pagoReal)
      const totalEventos = eventos.reduce((s, p) => s + centavos(p.valor), 0)
      const pagamentosCotista = eventos.filter(p =>
        (p.tipoPagador || (p.pagadorId ? 'COTISTA' : '')).toUpperCase() === 'COTISTA')
      const pagadoresEventos = pagamentosCotista.map(p => p.pagadorId)
      if (pagamentosCotista.some(p => !p.pagadorId)) {
        avisar('Pagamento sem cotista identificável no mesmo grupo: revisar pagador; caixa conjunto não é pagamento pessoal.', [r])
      }
      const parcelasContradizemResumo = eventos.length > 0 && (
        totalEventos !== valorAtual
        || pagamentosCotista.some(p => !p.pagadorId || !r.pagadorId || p.pagadorId !== r.pagadorId)
      )
      if (parcelasContradizemResumo) {
        avisar('Parcelas divergem do pagador ou do valor pago no rateio: conciliar antes de fechar.', [r])
      }
      const eventosNoCorte = eventos.filter(p => Boolean(p.data) && p.data.slice(0, 10) <= fim)
      const totalEventosNoCorte = eventosNoCorte.reduce((s, p) => s + centavos(p.valor), 0)
      const pagadoresNoCorte = eventosNoCorte.map(p => p.pagadorId)
      const umCotistaPagouTudo = totalEventosNoCorte >= custoGrupo && pagadoresNoCorte.length > 0
        && pagadoresNoCorte.every(id => id && id === pagadoresNoCorte[0])
      // O ledger só substitui o resumo vigente quando reconcilia com seu valor
      // e pagador. Divergências geram aviso e mantêm o resumo como referência,
      // impedindo que parcelas antigas alterem o crédito sem conciliação.
      const eventosAtuais = valorAtual > 0 && eventos.length > 0 && totalEventos === valorAtual
        && (!r.pagadorId || pagadoresEventos.every(id => id === r.pagadorId))
      if (eventosAtuais) {
        for (const pagamento of eventos) {
          if ((pagamento.tipoPagador || (pagamento.pagadorId ? 'COTISTA' : '')).toUpperCase() !== 'COTISTA') continue
          if (!pagamento.data) { avisar('Pagamento atual sem data: não incluído no corte.', [r]); continue }
          if (pagamento.data.slice(0, 10) > fim) continue
          // Um único evento que reconcilia com a despesa inteira pode ser a
          // baixa integral legada lançada em um rateio; parcelas menores não.
          registrar(pagamento.pagadorId, centavos(pagamento.valor), r,
            (eventos.length === 1 && valorAtual >= custoGrupo) || umCotistaPagouTudo)
        }
        continue
      }

      // Compatibilidade e autoridade do estado vigente quando o histórico não
      // reconcilia com o total/pagador atual, inclusive quando pagoReal é zero.
      const v = valorAtual
      if (!v || !r.direto) continue
      if (!r.dataPagamento) { avisar('Pagamento atual sem data: não incluído no corte.', [r]); continue }
      if (r.dataPagamento > fim) continue
      // Um desembolso integral legado pode cobrir as outras parcelas da mesma despesa.
      registrar(r.pagadorId, v, r, v >= custoGrupo)
    }
    const totalPago = [...pagos.values()].reduce((s, v) => s + v, 0)
    const totalDevido = grupo.reduce((s, r) => s + r.devido, 0)
    const detalhe = { chave: `${grupo[0].dominio}|${grupo[0].origemChave}`, dominio: grupo[0].dominio, competencia: grupo[0].competencia, descricao: grupo[0].descricao, categoria: grupo[0].categoria, tipo: grupo[0].tipo, totalCentavos: totalDevido, pagoCentavos: totalPago, pendenteCentavos: Math.max(0, totalDevido-totalPago), excessoCentavos: Math.max(0, totalPago-totalDevido), rateios: grupo.map(r => ({ id: r.id, participanteId: r.participanteId, valorCentavos: r.devido, percentual: totalDevido ? r.devido/totalDevido*100 : 0 })), pagamentos: [...pagos].map(([pagadorId, valorCentavos]) => ({ pagadorId, valorCentavos })), cobertura: [] as Array<{ pagadorId: string; beneficiarioId: string; valorCentavos: number }> }
    despesas.push(detalhe)
    // O que ainda não foi baixado conta para quem está com a conta. Fica separado
    // de `pago`: entra no saldo e no acerto, mas não vira pagamento.
    const responsaveis = [...new Set(grupo.map(r => r.responsavelId).filter(Boolean))] as string[]
    const emAberto = totalDevido - totalPago
    if (emAberto > 0 && responsaveis.length === 1 && cad.get(responsaveis[0])?.dominio === grupo[0].dominio) {
      saldos.get(responsaveis[0])!.emAbertoCentavos += emAberto
      aplicacoes.push({ pagadorId: responsaveis[0], rateio: grupo[0], valor: emAberto, legado: true })
    }
    const disponivel = new Map(grupo.map(r => [r.id, r.devido]))
    const coberturas = new Map<string, Map<string, number>>()
    const cobrir = (pagadorId: string, rateio: typeof grupo[number], valor: number) => {
      if (!valor) return
      disponivel.set(rateio.id, disponivel.get(rateio.id)! - valor)
      const beneficiarios = coberturas.get(pagadorId) ?? new Map<string, number>()
      beneficiarios.set(rateio.participanteId, (beneficiarios.get(rateio.participanteId) ?? 0) + valor)
      coberturas.set(pagadorId, beneficiarios)
    }
    // Primeiro preservar TODAS as aplicações identificadas, inclusive de outro
    // pagador, antes de examinar pagamentos integrais atuais ou ajustes de responsabilidade.
    const excedentes = aplicacoes.map(aplicacao => {
      const aplicado = Math.min(aplicacao.valor, disponivel.get(aplicacao.rateio.id)!)
      cobrir(aplicacao.pagadorId, aplicacao.rateio, aplicado)
      return { ...aplicacao, valor: aplicacao.valor - aplicado }
    })
    const transferenciasCobertas = new Map<string, Map<string, number>>()
    for (const aplicacao of excedentes) {
      if (!aplicacao.valor) continue
      if (!totalDevido) { avisar('Pagamento sem custo correspondente.', grupo); continue }
      // Um pagamento parcial só muda de beneficiário mediante ajuste explícito daquele
      // rateio. O destino e o valor transferido vêm do ajuste, nunca das cotas.
      const pesos = grupo.map(r => aplicacao.legado ? disponivel.get(r.id)!
        : Math.min(disponivel.get(r.id)!, Math.max(0,
          ajustes.filter(a => a.origemRateioId === aplicacao.rateio.id && a.destinoRateioId === r.id)
            .reduce((s, a) => s + a.valor, 0)
          - ajustes.filter(a => a.origemRateioId === r.id && a.destinoRateioId === aplicacao.rateio.id)
            .reduce((s, a) => s + a.valor, 0)
          - (transferenciasCobertas.get(aplicacao.rateio.id)?.get(r.id) ?? 0))))
      const saldo = pesos.reduce((s, valor) => s + valor, 0)
      const coberto = Math.min(aplicacao.valor, saldo)
      if (coberto) {
        const partes = distribuirCentavos(coberto, pesos)
        grupo.forEach((r, i) => {
          cobrir(aplicacao.pagadorId, r, partes[i])
          if (!aplicacao.legado && partes[i]) {
            const destinos = transferenciasCobertas.get(aplicacao.rateio.id) ?? new Map<string, number>()
            destinos.set(r.id, (destinos.get(r.id) ?? 0) + partes[i])
            transferenciasCobertas.set(aplicacao.rateio.id, destinos)
          }
        })
      }
      if (!aplicacao.legado && coberto < aplicacao.valor && totalPago <= totalDevido) {
        avisar('Pagamento supera o saldo do rateio indicado: conciliar a aplicação; excedente não atribuído a outro cotista.', grupo)
      }
    }
    for (const [pagadorId, beneficiarios] of coberturas) for (const [beneficiarioId, valorCentavos] of beneficiarios) {
      atribuir(pagadorId, beneficiarioId, valorCentavos)
      detalhe.cobertura.push({ pagadorId, beneficiarioId, valorCentavos })
    }
    if (totalPago > totalDevido) avisar('Pagamento supera o custo: revisar duplicidade ou adiantamento.', grupo)
    if (grupo.some(r => r.origemChave.startsWith('SEM_VINCULO:')) && grupo.some(r => r.pagoReal > r.devido)) {
      avisar('Pagamento integral sem referência válida de origem: vincular todos os rateios à mesma origem antes de compensar.', grupo)
    }
  }
  const resultado = [...saldos.values()].map(s => ({ ...s, saldoCentavos: s.pagoCentavos + s.emAbertoCentavos - s.devidoCentavos }))
  const compensacoes: Array<{ deId: string; paraId: string; valorCentavos: number }> = []
  // Compensação bilateral conserva a relação por despesa, como ANÁL. BAL do Excel.
  const ids = [...cad.keys()].sort()
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const a = ids[i], b = ids[j]
    if (cad.get(a)?.dominio !== 'CLIENTES' || cad.get(b)?.dominio !== 'CLIENTES') continue
    const liquido = (matrizBruta[a]?.[b] || 0) - (matrizBruta[b]?.[a] || 0)
    if (liquido) compensacoes.push({ deId: liquido > 0 ? b : a, paraId: liquido > 0 ? a : b, valorCentavos: Math.abs(liquido) })
  }
  const custoTotalCentavos = resultado.reduce((s, r) => s + r.devidoCentavos, 0)
  const pagoPessoalCentavos = resultado.reduce((s, r) => s + r.pagoCentavos, 0)
  const avisosDetalhados = [...avisos].map(mensagem => {
    const porDespesa = new Map<string, {
      chave: string; descricao: string; categoria: string; competencia: string
      rateios: Array<{ id: string; participante: string; valorCentavos: number }>
    }>()
    for (const r of rateiosPorAviso.get(mensagem)?.values() ?? []) {
      const chave = `${r.dominio}|${r.origemChave}|${r.competencia}`
      const despesa = porDespesa.get(chave) ?? { chave, descricao: r.descricao, categoria: r.categoria, competencia: r.competencia, rateios: [] }
      despesa.rateios.push({ id: r.id, participante: cad.get(r.participanteId)?.nome ?? r.participanteId, valorCentavos: r.devido })
      porDespesa.set(chave, despesa)
    }
    return { mensagem, despesas: [...porDespesa.values()] }
  })
  return {
    inicio, fim, saldos: resultado, linhas, ajustes, matrizBruta, compensacoes, despesas,
    custoTotalCentavos, pagoPessoalCentavos,
    diferencaCustoPagamentoCentavos: custoTotalCentavos - pagoPessoalCentavos,
    avisos: [...avisos], avisosDetalhados, status: 'PRELIMINAR' as const,
  }
}
/** Rateio por cotas, horas ou percentuais: pesos não negativos; soma exata. */
export function distribuirCentavos(total: number, pesos: number[]): number[] {
  centavos(total)
  if (pesos.some(p => !Number.isFinite(p) || p < 0)) throw new Error('Pesos inválidos')
  const soma = pesos.reduce((s, n) => s + n, 0)
  if (!soma) { if (total) throw new Error('Sem base de rateio: informar percentual ou horas'); return pesos.map(() => 0) }
  const valores = pesos.map(p => total * p / soma)
  const partes = valores.map(Math.floor)
  const ordem = valores.map((v, i) => ({ i, resto: v - partes[i] })).sort((a, b) => b.resto - a.resto || a.i - b.i)
  const sobra = total - partes.reduce((s, n) => s + n, 0)
  for (let k = 0; k < sobra; k++) partes[ordem[k].i]++
  return partes
}

/** Simulação de uma NOVA despesa integralmente paga. Não grava nem troca responsabilidades. */
export function simularProximaDespesa(
  balanco: ReturnType<typeof calcularBalancoMensal>, valor: number,
  pesos: Array<{ id: string; peso: number }>,
) {
  centavos(valor)
  const clientes = balanco.saldos.filter(s => s.dominio === 'CLIENTES')
  const ids = new Set(clientes.map(s => s.id))
  if (new Set(pesos.map(p => p.id)).size !== pesos.length || pesos.some(p => !ids.has(p.id))) throw new Error('Participantes inválidos')
  if (balanco.avisos.length) throw new Error('Concilie os avisos antes de simular')
  const partes = distribuirCentavos(valor, pesos.map(p => p.peso))
  const devido = new Map(pesos.map((p,i) => [p.id, partes[i]]))
  const custoAtual = balanco.compensacoes.reduce((s,c) => s+c.valorCentavos,0)
  const cenarios = clientes.map(pagador => {
    const compensacoes: Array<{deId:string;paraId:string;valorCentavos:number}> = []
    for (let i=0;i<clientes.length;i++) for(let j=i+1;j<clientes.length;j++) {
      const a=clientes[i].id,b=clientes[j].id
      const liquido=(balanco.matrizBruta[a]?.[b]||0)-(balanco.matrizBruta[b]?.[a]||0)
        +(pagador.id===a?(devido.get(b)||0):0)-(pagador.id===b?(devido.get(a)||0):0)
      if(liquido) compensacoes.push({deId:liquido>0?b:a,paraId:liquido>0?a:b,valorCentavos:Math.abs(liquido)})
    }
    const totalAcertoCentavos=compensacoes.reduce((s,c)=>s+c.valorCentavos,0)
    return {pagadorId:pagador.id,nome:pagador.nome,totalAcertoCentavos,reducaoCentavos:custoAtual-totalAcertoCentavos,compensacoes,
      saldos:clientes.map(s=>({...s,devidoCentavos:s.devidoCentavos+(devido.get(s.id)||0),pagoCentavos:s.pagoCentavos+(s.id===pagador.id?valor:0),saldoCentavos:s.saldoCentavos+(s.id===pagador.id?valor:0)-(devido.get(s.id)||0)}))}
  }).sort((a,b)=>a.totalAcertoCentavos-b.totalAcertoCentavos||a.nome.localeCompare(b.nome))
  return {custoAtualCentavos:custoAtual,rateios:pesos.map((p,i)=>({id:p.id,valorCentavos:partes[i]})),cenarios}
}
