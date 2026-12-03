type HorariosDiario = {
  tempo_ac?: string | null
  tempo_cor?: string | null
  tempo_dep?: string | null
  tempo_pou?: string | null
  tempo_total: number | null
  tempo_voo: number | null
}

type MesCelulas = {
  id: string
  aeronave_id: string
  ano: number
  mes: number
  celula_anterior_ttotal: number | null
  celula_anterior_tvoo: number | null
  celula_prox_revisao_ttotal: number | null
  celula_prox_revisao_tvoo: number | null
}

type Leitura = { celula: number; celula_tvoo: number; tempo_total: number; tempo_voo: number }

const arredondar = (horas: number) => Number(horas.toFixed(2))

function duracao(inicio: string | null | undefined, fim: string | null | undefined, valorGravado: number | null): number {
  const relogio = (valor: string | null | undefined) => {
    const hora = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(valor?.trim() || '')
    return hora ? Number(hora[1]) * 3_600 + Number(hora[2]) * 60 + Number(hora[3] || 0) : null
  }
  const a = relogio(inicio)
  const b = relogio(fim)
  if (a === null || b === null) return Number(valorGravado) || 0
  return ((b - a + 86_400) % 86_400) / 3_600
}

async function buscarBaseTvoo(db: D1Database, mes: MesCelulas) {
  if (Number(mes.celula_anterior_tvoo) > 0) {
    return { anterior: Number(mes.celula_anterior_tvoo), temReferencia: true }
  }

  const competencia = mes.ano * 100 + mes.mes
  const referencia = await db.prepare(`
    SELECT ano, mes, celula_anterior_tvoo FROM diario_mes
    WHERE aeronave_id = ?1 AND (ano < ?2 OR (ano = ?2 AND mes < ?3))
      AND celula_anterior_tvoo > 0
    ORDER BY ano DESC, mes DESC, id LIMIT 1
  `).bind(mes.aeronave_id, mes.ano, mes.mes)
    .first<{ ano: number; mes: number; celula_anterior_tvoo: number }>()

  const historico = await db.prepare(`
    SELECT l.tempo_dep, l.tempo_pou, l.tempo_voo
    FROM lancamentos_diario_bordo l JOIN diario_mes d ON d.id = l.diario_mes_id
    WHERE d.aeronave_id = ?1 AND d.ano * 100 + d.mes >= ?2 AND d.ano * 100 + d.mes < ?3
  `).bind(mes.aeronave_id, referencia ? referencia.ano * 100 + referencia.mes : 0, competencia)
    .all<Pick<HorariosDiario, 'tempo_dep' | 'tempo_pou' | 'tempo_voo'>>()
  const anterior = historico.results.reduce((total, voo) => total + duracao(voo.tempo_dep, voo.tempo_pou, voo.tempo_voo), Number(referencia?.celula_anterior_tvoo || 0))
  return { anterior, temReferencia: Boolean(referencia) }
}

export async function calcularCelulasDiario(db: D1Database, diarioMesId: string) {
  const mes = await db.prepare(`
    SELECT id, celula_anterior_ttotal, celula_anterior_tvoo, celula_prox_revisao_ttotal, celula_prox_revisao_tvoo,
           aeronave_id, ano, mes FROM diario_mes WHERE id = ?1
  `).bind(diarioMesId).first<MesCelulas>()
  if (!mes) return null

  const [baseVoo, lancamentos] = await Promise.all([
    buscarBaseTvoo(db, mes),
    db.prepare(`
      SELECT id, tempo_total, tempo_voo, tempo_ac, tempo_cor, tempo_dep, tempo_pou FROM lancamentos_diario_bordo
      WHERE diario_mes_id = ?1 ORDER BY date(data_registro), numero_sequencial, id
    `).bind(diarioMesId).all<HorariosDiario & { id: string }>(),
  ])

  const leituras = new Map<string, Leitura>()
  const baseTotal = Number(mes.celula_anterior_ttotal || 0)
  let horasTotal = 0
  let horasVoo = 0
  for (const voo of lancamentos.results) {
    const tempoTotal = duracao(voo.tempo_ac, voo.tempo_cor, voo.tempo_total)
    const tempoVoo = duracao(voo.tempo_dep, voo.tempo_pou, voo.tempo_voo)
    horasTotal += tempoTotal
    horasVoo += tempoVoo
    leituras.set(voo.id, {
      celula: arredondar(baseTotal + horasTotal),
      celula_tvoo: arredondar(baseVoo.anterior + horasVoo),
      tempo_total: arredondar(tempoTotal),
      tempo_voo: arredondar(tempoVoo),
    })
  }

  const atualTotal = arredondar(baseTotal + horasTotal)
  const atualVoo = arredondar(baseVoo.anterior + horasVoo)
  const limiteTotal = Number(mes.celula_prox_revisao_ttotal || 0)
  const limiteVoo = Number(mes.celula_prox_revisao_tvoo || 0)
  const revisaoTotal = limiteTotal <= 0 && limiteVoo > 0 && baseVoo.temReferencia
    ? arredondar(atualTotal + limiteVoo - atualVoo) : limiteTotal
  const revisaoVoo = limiteVoo <= 0 && limiteTotal > 0 && baseVoo.temReferencia
    ? arredondar(atualVoo + limiteTotal - atualTotal) : limiteVoo

  return {
    leituras,
    anteriorVoo: arredondar(baseVoo.anterior),
    referenciaVoo: baseVoo.temReferencia,
    horasPeriodoTotal: arredondar(horasTotal),
    horasPeriodoVoo: arredondar(horasVoo),
    totais: {
      celula_atual_ttotal: atualTotal,
      celula_prox_revisao_ttotal: revisaoTotal,
      celula_disponivel_ttotal: revisaoTotal > 0 ? arredondar(revisaoTotal - atualTotal) : 0,
      celula_atual_tvoo: atualVoo,
      celula_prox_revisao_tvoo: revisaoVoo,
      celula_disponivel_tvoo: revisaoVoo > 0 && baseVoo.temReferencia ? arredondar(revisaoVoo - atualVoo) : 0,
    },
  }
}

export async function recalcularCelulasDiario(db: D1Database, diarioMesId: string, gravarLancamentos = true) {
  const calculo = await calcularCelulasDiario(db, diarioMesId)
  if (!calculo) return null
  const { totais, leituras } = calculo
  const resumo = db.prepare('UPDATE diario_mes SET celula_atual_ttotal = ?1, celula_prox_revisao_ttotal = ?2, celula_disponivel_ttotal = ?3, celula_atual_tvoo = ?4, celula_prox_revisao_tvoo = ?5, celula_disponivel_tvoo = ?6 WHERE id = ?7').bind(totais.celula_atual_ttotal, totais.celula_prox_revisao_ttotal, totais.celula_disponivel_ttotal,
    totais.celula_atual_tvoo, totais.celula_prox_revisao_tvoo, totais.celula_disponivel_tvoo, diarioMesId)

  if (!gravarLancamentos || leituras.size === 0) {
    await resumo.run()
  } else {
    const linhas = [...leituras].map(([id, leitura]) =>
      db.prepare('UPDATE lancamentos_diario_bordo SET celula = ?, celula_tvoo = ? WHERE id = ?')
        .bind(leitura.celula, leitura.celula_tvoo, id))
    await db.batch([...linhas, resumo])
  }
  return calculo
}
