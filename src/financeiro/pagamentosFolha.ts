import { validarHolerite, type HoleriteLido } from './holerite'
export type TipoPagamentoFolha = 'SALARIO' | 'FERIAS' | 'DECIMO_TERCEIRO' | 'RESCISAO' | 'ADIANTAMENTO' | 'OUTRO'
export type RotuloPagamentoFolha = 'SALARIO' | 'FERIAS' | '13_P1' | '13_P2' | 'BENEFICIO' | 'HORAS_VOO' | 'EXTRA' | 'RESCISAO' | 'ADIANTAMENTO'

export type ItemPagamentoFolha = {
  rotulo: RotuloPagamentoFolha
  tipo_pagamento: TipoPagamentoFolha
  valor_centavos: number
  holerite?: HoleritePagamentoFolha
}

export type HoleritePagamentoFolha = { url: string | null; dados: HoleriteLido | null }

export type ComprovantePagamentoFolha = { rotulo: RotuloPagamentoFolha; url: string }

export type RegistrarPagamentoFolha = {
  user_id: string
  empresa_id: string | null
  ano: number
  mes: number
  data_pagamento: string | null
  data_prevista: string | null
  conta_pagamento_id: string | null
  observacoes: string | null
  comprovante_url: string | null
  comprovantes: ComprovantePagamentoFolha[] | null
  holerite_url: string | null
  itens: ItemPagamentoFolha[]
  idempotency_key: string
  status_pagamento: 'PENDENTE' | 'PAGO'
  holerite_dados: HoleriteLido | null
}

const TIPO_POR_ROTULO: Record<RotuloPagamentoFolha, TipoPagamentoFolha> = {
  SALARIO: 'SALARIO',
  FERIAS: 'FERIAS',
  '13_P1': 'DECIMO_TERCEIRO',
  '13_P2': 'DECIMO_TERCEIRO',
  BENEFICIO: 'OUTRO',
  HORAS_VOO: 'OUTRO',
  EXTRA: 'OUTRO',
  RESCISAO: 'RESCISAO',
  ADIANTAMENTO: 'ADIANTAMENTO',
}

const ROTULOS = Object.keys(TIPO_POR_ROTULO) as RotuloPagamentoFolha[]
const textoOpcional = (valor: unknown, max: number): string | null => {
  if (valor === null || valor === undefined || valor === '') return null
  if (typeof valor !== 'string' || valor.length > max) throw new Error('campo_texto_invalido')
  return valor.trim() || null
}

function dataISOValida(valor: unknown): valor is string {
  if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false
  const data = new Date(`${valor}T00:00:00.000Z`)
  return Number.isFinite(data.getTime()) && data.toISOString().slice(0, 10) === valor
}

export function validarRegistroPagamentoFolha(input: unknown, corrigindoPago = false): { valor: RegistrarPagamentoFolha } | { erro: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { erro: 'payload_invalido' }
  const body = input as Record<string, unknown>
  const userId = typeof body.user_id === 'string' ? body.user_id.trim() : ''
  const ano = Number(body.ano)
  const mes = Number(body.mes)
  const key = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : ''
  if (!userId || userId.length > 128) return { erro: 'user_id_invalido' }
  if (!Number.isInteger(ano) || ano < 2000 || ano > 9999) return { erro: 'ano_invalido' }
  if (!Number.isInteger(mes) || mes < 1 || mes > 12) return { erro: 'mes_invalido' }
  if (!key || key.length > 200) return { erro: 'idempotency_key_invalida' }
  if (body.status_pagamento !== undefined && !['PENDENTE','PAGO'].includes(String(body.status_pagamento))) return { erro: 'status_pagamento_invalido' }
  if (body.data_pagamento !== null && body.data_pagamento !== undefined && body.data_pagamento !== '' && !dataISOValida(body.data_pagamento)) return { erro: 'data_pagamento_invalida' }
  if (body.data_prevista != null && body.data_prevista !== '' && !dataISOValida(body.data_prevista)) return { erro: 'data_prevista_invalida' }
  if (!Array.isArray(body.itens) || body.itens.length < 1 || body.itens.length > ROTULOS.length) return { erro: 'itens_invalidos' }

  const rotulos = new Set<string>()
  const itens: ItemPagamentoFolha[] = []
  for (const rawItem of body.itens) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return { erro: 'item_pagamento_invalido' }
    const item = rawItem as Record<string, unknown>
    const rotulo = item.rotulo
    if (typeof rotulo !== 'string' || !ROTULOS.includes(rotulo as RotuloPagamentoFolha)) return { erro: 'rotulo_pagamento_invalido' }
    if (rotulos.has(rotulo)) return { erro: 'rotulo_pagamento_duplicado' }
    rotulos.add(rotulo)
    if (item.tipo_pagamento !== TIPO_POR_ROTULO[rotulo as RotuloPagamentoFolha]) return { erro: 'tipo_pagamento_incompativel_com_rotulo' }
    const valor = item.valor_centavos
    if (typeof valor !== 'number' || !Number.isSafeInteger(valor) || valor < 0) return { erro: 'valor_centavos_invalido' }
    let holerite: HoleritePagamentoFolha | undefined
    if (Object.prototype.hasOwnProperty.call(item, 'holerite')) {
      if (!item.holerite || typeof item.holerite !== 'object' || Array.isArray(item.holerite)) return { erro: 'holerite_item_invalido' }
      const documento = item.holerite as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(documento, 'url') || !Object.prototype.hasOwnProperty.call(documento, 'dados')) return { erro: 'holerite_item_invalido' }
      let url: string | null
      let dados: HoleriteLido | null
      try {
        if (documento.url != null && typeof documento.url !== 'string') return { erro: 'holerite_item_invalido' }
        url = textoOpcional(documento.url, 2048)
        dados = documento.dados == null ? null : validarHolerite(documento.dados)
      }
      catch { return { erro: 'campo_texto_invalido' } }
      if (dados && (!url || dados.ano !== ano || dados.mes !== mes)) return { erro: 'holerite_competencia_incompativel' }
      if (dados && (dados.rotuloPagamento !== rotulo || (!corrigindoPago && dados.totalLiquidoCentavos !== valor))) return { erro: 'liquido_ou_destino_divergente_do_holerite' }
      holerite = { url, dados }
    }
    itens.push({ rotulo: rotulo as RotuloPagamentoFolha, tipo_pagamento: TIPO_POR_ROTULO[rotulo as RotuloPagamentoFolha], valor_centavos: valor, ...(holerite ? { holerite } : {}) })
  }

  try {
    const contaId = textoOpcional(body.conta_pagamento_id, 128)
    const observacoes = textoOpcional(body.observacoes, 2000)
    const comprovanteUrl = textoOpcional(body.comprovante_url, 2048)
    const holeriteUrl = textoOpcional(body.holerite_url, 2048)
    let comprovantes: ComprovantePagamentoFolha[] | null = null
    if (Object.prototype.hasOwnProperty.call(body, 'comprovantes')) {
      if (!Array.isArray(body.comprovantes) || body.comprovantes.length > 50) return { erro: 'comprovantes_invalidos' }
      comprovantes = []
      const unicos = new Set<string>()
      for (const raw of body.comprovantes) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { erro: 'comprovante_invalido' }
        const item = raw as Record<string, unknown>
        if (typeof item.rotulo !== 'string' || !ROTULOS.includes(item.rotulo as RotuloPagamentoFolha)) return { erro: 'rotulo_comprovante_invalido' }
        const url = textoOpcional(item.url, 2048)
        if (!url || !itens.some(pagamento => pagamento.rotulo === item.rotulo)) return { erro: 'comprovante_sem_pagamento' }
        const chave = `${item.rotulo}:${url}`
        if (unicos.has(chave)) return { erro: 'comprovante_duplicado' }
        unicos.add(chave)
        comprovantes.push({ rotulo: item.rotulo as RotuloPagamentoFolha, url })
      }
    }
    const status = body.status_pagamento === 'PAGO' ? 'PAGO' : 'PENDENTE'
    if (status === 'PAGO' && (!body.data_pagamento || !contaId)) return { erro: 'data_e_conta_obrigatorias_para_pagamento' }
    const holerite = body.holerite_dados == null ? null : validarHolerite(body.holerite_dados)
    if (holerite && (!holeriteUrl || holerite.ano !== ano || holerite.mes !== mes)) return { erro: 'holerite_competencia_incompativel' }
    if (holerite && !itens.some(item=>item.rotulo===holerite.rotuloPagamento && (corrigindoPago || item.valor_centavos===holerite.totalLiquidoCentavos))) return { erro: 'liquido_ou_destino_divergente_do_holerite' }
    return {
      valor: {
        user_id: userId,
        empresa_id: textoOpcional(body.empresa_id, 128),
        ano,
        mes,
        data_pagamento: body.data_pagamento ? String(body.data_pagamento) : null,
        data_prevista: body.data_prevista ? String(body.data_prevista) : null,
        conta_pagamento_id: contaId,
        observacoes,
        comprovante_url: comprovanteUrl,
        comprovantes,
        holerite_url: holeriteUrl,
        itens,
        idempotency_key: key,
        status_pagamento: status,
        holerite_dados: holerite,
      },
    }
  } catch {
    return { erro: 'campo_texto_invalido' }
  }
}

export function parcelaDecimoTerceiro(rotulo: RotuloPagamentoFolha): 'PRIMEIRA' | 'SEGUNDA' | null {
  if (rotulo === '13_P1') return 'PRIMEIRA'
  if (rotulo === '13_P2') return 'SEGUNDA'
  return null
}

export async function idDeterministicoPagamentoFolha(chave: string): Promise<string> {
  const bytes = new TextEncoder().encode(chave)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return hex.slice(0, 32)
}
