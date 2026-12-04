export type RubricaHolerite = { codigo: string | null; descricao: string; referencia: string | null; vencimentosCentavos: number | null; descontosCentavos: number | null }
export type HoleriteLido = {
  nomeColaborador: string; cpf: string | null; matricula: string | null; empresaNome: string | null; cnpj: string | null;
  ano: number; mes: number; tipoPagamento: 'SALARIO' | 'FERIAS' | 'DECIMO_TERCEIRO' | 'RESCISAO' | 'ADIANTAMENTO' | 'OUTRO';
  parcelaDecimoTerceiro: 'PRIMEIRA' | 'SEGUNDA' | null;
  totalVencimentosCentavos: number | null; totalDescontosCentavos: number | null; totalLiquidoCentavos: number;
  salarioBaseCentavos: number | null; baseInssCentavos: number | null; baseFgtsCentavos: number | null;
  fgtsCentavos: number | null; baseIrrfCentavos: number | null;
  rubricas: RubricaHolerite[]; camposAdicionais: { rotulo: string; valor: string }[]; avisos: string[];
  rotuloPagamento: string | null;
}

const texto = (v: unknown, max = 200): string | null => {
  if (v == null || v === '') return null
  if (typeof v !== 'string' || v.length > max) throw new Error('campo_holerite_invalido')
  return v.trim() || null
}
const centavos = (v: unknown): number | null => {
  if (v == null) return null
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error('valor_holerite_invalido')
  return v
}

/** A leitura não decide se o salário já foi pago. Ausências permanecem nulas. */
export function validarHolerite(input: unknown): HoleriteLido {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('holerite_invalido')
  const r = input as Record<string, unknown>
  if (r.multiplosColaboradores === true) throw new Error('envie_um_holerite_por_colaborador')
  const nome = texto(r.nomeColaborador)
  if (!nome || !Number.isInteger(r.ano) || Number(r.ano) < 2000 || Number(r.ano) > 9999 || !Number.isInteger(r.mes) || Number(r.mes) < 1 || Number(r.mes) > 12)
    throw new Error('colaborador_ou_competencia_nao_identificados')
  const liquido = centavos(r.totalLiquidoCentavos)
  if (liquido === null) throw new Error('liquido_nao_identificado')
  const vencimentos = centavos(r.totalVencimentosCentavos), descontos = centavos(r.totalDescontosCentavos)
  if (vencimentos !== null && descontos !== null && vencimentos - descontos !== liquido) throw new Error('totais_holerite_nao_conferem')
  const tipos = ['SALARIO','FERIAS','DECIMO_TERCEIRO','RESCISAO','ADIANTAMENTO','OUTRO'] as const
  if (!tipos.includes(r.tipoPagamento as typeof tipos[number])) throw new Error('tipo_holerite_nao_identificado')
  if (!Array.isArray(r.rubricas) || r.rubricas.length > 150 || !Array.isArray(r.camposAdicionais) || r.camposAdicionais.length > 50) throw new Error('rubricas_holerite_invalidas')
  const rubricas = r.rubricas.map((raw: Record<string, unknown>) => {
    if (!raw || typeof raw !== 'object') throw new Error('rubrica_holerite_invalida')
    const descricao = texto(raw.descricao)
    if (!descricao) throw new Error('rubrica_holerite_invalida')
    return { codigo: texto(raw.codigo, 40), descricao, referencia: texto(raw.referencia, 80), vencimentosCentavos: centavos(raw.vencimentosCentavos), descontosCentavos: centavos(raw.descontosCentavos) }
  })
  if (rubricas.length && rubricas.every(r=>r.vencimentosCentavos !== null || r.descontosCentavos !== null)) {
    const somaVencimentos = rubricas.reduce((s,r)=>s+(r.vencimentosCentavos ?? 0),0)
    const somaDescontos = rubricas.reduce((s,r)=>s+(r.descontosCentavos ?? 0),0)
    if ((vencimentos !== null && somaVencimentos !== vencimentos) || (descontos !== null && somaDescontos !== descontos)) throw new Error('rubricas_holerite_nao_conferem')
  }
  const rotulos = ['SALARIO','FERIAS','13_P1','13_P2','BENEFICIO','HORAS_VOO','EXTRA','RESCISAO','ADIANTAMENTO']
  if (r.rotuloPagamento != null && !rotulos.includes(String(r.rotuloPagamento))) throw new Error('destino_holerite_invalido')
  return { nomeColaborador: nome, cpf: texto(r.cpf, 20), matricula: texto(r.matricula, 80), empresaNome: texto(r.empresaNome), cnpj: texto(r.cnpj, 24),
    ano: Number(r.ano), mes: Number(r.mes), tipoPagamento: r.tipoPagamento as typeof tipos[number],
    parcelaDecimoTerceiro: r.parcelaDecimoTerceiro === 'PRIMEIRA' || r.parcelaDecimoTerceiro === 'SEGUNDA' ? r.parcelaDecimoTerceiro : null,
    totalVencimentosCentavos: vencimentos, totalDescontosCentavos: descontos, totalLiquidoCentavos: liquido,
    salarioBaseCentavos: centavos(r.salarioBaseCentavos), baseInssCentavos: centavos(r.baseInssCentavos), baseFgtsCentavos: centavos(r.baseFgtsCentavos), fgtsCentavos: centavos(r.fgtsCentavos), baseIrrfCentavos: centavos(r.baseIrrfCentavos),
    rotuloPagamento: r.rotuloPagamento == null ? null : String(r.rotuloPagamento),
    rubricas, camposAdicionais: r.camposAdicionais.map((raw: Record<string, unknown>) => {
      const rotulo = texto(raw?.rotulo, 100), valor = texto(raw?.valor, 400)
      if (!rotulo || !valor) throw new Error('campo_holerite_invalido')
      return { rotulo, valor }
    }), avisos: Array.isArray(r.avisos) ? r.avisos.slice(0,20).map(a => texto(a,300)).filter((a): a is string => Boolean(a)) : [],
  }
}

export function nomeHoleriteCorresponde(nome: string, nomes: string[]) {
  const normalizar = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9 ]/g,' ').split(/\s+/).filter(p => p && !['DA','DAS','DE','DO','DOS','E'].includes(p)).join(' ')
  const valor = normalizar(nome)
  return nomes.some(n => {
    const cadastrado = normalizar(n)
    if (cadastrado.split(' ').length < 2) return false
    // Duas vias do mesmo recibo podem repetir o nome na transcrição.
    return valor === cadastrado || valor === `${cadastrado} ${cadastrado}`
  })
}

export type IdentidadeHolerite = { nomeColaborador: string; cpf: string | null }

export function identidadeHoleriteCorresponde(leitura: IdentidadeHolerite, colaborador: { nome_completo: string; nome_exibicao: string | null; cpf: string | null }) {
  const normalizarCpf = (valor: string | null) => (valor || '').replace(/\D/g, '')
  const cpfLido = normalizarCpf(leitura.cpf), cpfCadastro = normalizarCpf(colaborador.cpf)
  // Um CPF divergente nunca é compensado por semelhança de nome.
  if (cpfLido && cpfCadastro) {
    if (cpfLido.length !== 11 || cpfCadastro.length !== 11 || /^(\d)\1{10}$/.test(cpfLido)) return false
    return cpfLido === cpfCadastro
  }
  return nomeHoleriteCorresponde(leitura.nomeColaborador, [colaborador.nome_completo, colaborador.nome_exibicao || ''])
}
