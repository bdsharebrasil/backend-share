import test from 'node:test'
import assert from 'node:assert/strict'
import { classificarPrevisao, construirPrevisao } from '../src/financeiro/portalPrevisao.ts'

const linha = (categoria_nome, opcoes = {}) => ({
  id: `id-${categoria_nome}`,
  categoria_nome,
  categoria_id: null,
  categoria_resolvida: undefined,
  subcategoria_1: null,
  subcategoria_2: null,
  subcategoria_3: null,
  subcategoria_4: null,
  periodicidade: null,
  status: 'PAGO',
  data_emissao: '2026-01-03',
  data_vencimento: null,
  descricao_despesa: categoria_nome,
  valor_rateado_centavos: 100,
  valor_total_centavos: 200,
  ...opcoes,
})

test('normaliza acentos, caixa e espaços e usa categoria resolvida quando existe ID', () => {
  assert.equal(classificarPrevisao(linha('  combustíveis  ')).bloco, 'quando_voce_voa')
  assert.equal(classificarPrevisao(linha('Categoria avulsa', { categoria_id: 'cat-1', categoria_resolvida: 'CONTABILIDADE' })).bloco, 'todo_mes')
  assert.equal(classificarPrevisao(linha('COMBUSTÍVEIS', { categoria_id: 'cat-sem-mapa', categoria_resolvida: '' })).bloco, 'eventuais')
  assert.equal(classificarPrevisao(linha('hangaragem', { subcategoria_1: '  hangar   fixo mensal ' })).bloco, 'todo_mes')
})

test('aplica as combinações explícitas de categorias e subcategorias', () => {
  const casos = [
    [linha('ADM E TRIP SHARE BRASIL', { subcategoria_1: 'ADM E PILOTAGEM' }), 'todo_mes'],
    [linha('ADM E TRIP', { subcategoria_1: 'N.F DIÁRIAS DE VOO' }), 'quando_voce_voa'],
    [linha('ADM SHARE BRASIL', { subcategoria_1: 'qualquer subcategoria' }), 'todo_mes'],
    [linha('TRIPULANTES', { subcategoria_1: 'TRIPULAÇÃO SHARE BRASIL' }), 'todo_mes'],
    [linha('TRIPULANTES', { subcategoria_1: 'TRIPULAÇÃO CLIENTE' }), 'todo_mes'],
    [linha('TRIPULANTES', { subcategoria_1: 'C.M.A' }), 'renovacoes'],
    [linha('CONTABILIDADE'), 'todo_mes'],
    [linha('COMBUSTÍVEIS'), 'quando_voce_voa'],
    [linha('TAXAS AEROPORTUÁRIAS E NAVEGAÇÃO AÉREA'), 'quando_voce_voa'],
    [linha('HANGARAREM', { subcategoria_1: 'DIÁRIA HANGAR' }), 'quando_voce_voa'],
    [linha('DESPESAS DE VIAGEM'), 'quando_voce_voa'],
    [linha('HORAS DE VOO', { subcategoria_1: 'FREELANCER' }), 'quando_voce_voa'],
    [linha('DESPESAS AERONAVE', { subcategoria_1: 'COMISSARIA' }), 'quando_voce_voa'],
    [linha('SEGUROS'), 'renovacoes'],
    [linha('ASSINATURAS', { periodicidade: 'MENSAL' }), 'todo_mes'],
    [linha('ASSINATURAS', { periodicidade: 'ANUAL' }), 'renovacoes'],
    [linha('TAXA FISTEL'), 'renovacoes'],
    [linha('MANUTENÇÃO AERONAVE', { periodicidade: 'A CADA 50 H' }), 'quando_voce_voa'],
    [linha('MANUTENÇÃO AERONAVE', { periodicidade: 'A CADA 100 H' }), 'quando_voce_voa'],
    [linha('MANUTENÇÃO AERONAVE', { periodicidade: 'ANUAL' }), 'renovacoes'],
    [linha('MANUTENÇÃO AERONAVE', { periodicidade: 'EVENTUAL' }), 'eventuais'],
  ]
  for (const [despesa, esperado] of casos) assert.equal(classificarPrevisao(despesa).bloco, esperado, despesa.categoria_nome)
})

test('aplica regras gerais, subcategorias ambíguas e revisão de hangaragem', () => {
  assert.equal(classificarPrevisao(linha('TRIPULANTES')).bloco, 'todo_mes')
  assert.equal(classificarPrevisao(linha('OUTRA', { periodicidade: 'MENSAL' })).bloco, 'todo_mes')
  assert.equal(classificarPrevisao(linha('OUTRA', { periodicidade: 'TRIMESTRAL' })).bloco, 'renovacoes')
  assert.equal(classificarPrevisao(linha('OUTRA', { periodicidade: 'SEMESTRAL' })).bloco, 'renovacoes')
  assert.equal(classificarPrevisao(linha('OUTRA', { periodicidade: 'ANUAL' })).bloco, 'renovacoes')
  assert.equal(classificarPrevisao(linha('OUTRA', { periodicidade: 'BIMESTRAL' })).bloco, 'eventuais')
  const hangar = classificarPrevisao(linha('HANGARAGEM'))
  assert.equal(hangar.bloco, 'eventuais')
  assert.match(hangar.revisar, /Hangaragem/)
  const duas = classificarPrevisao(linha('HANGARAGEM', { subcategoria_1: 'HANGAR FIXO MENSAL', subcategoria_2: 'DIÁRIA HANGAR' }))
  assert.equal(duas.bloco, 'eventuais')
  assert.match(duas.revisar, /Mais de uma/)
  const tripulanteAmbiguo = classificarPrevisao(linha('TRIPULANTES', { subcategoria_1: 'TRIPULAÇÃO CLIENTE', subcategoria_2: 'OUTRA' }))
  assert.equal(tripulanteAmbiguo.bloco, 'todo_mes')
  assert.match(tripulanteAmbiguo.revisar, /Mais de uma/)
})

test('não classifica entradas/estornos e cada despesa elegível entra em um único bloco', () => {
  for (const nome of ['Entrada bancária', 'Estornos', 'Qualquer categoria']) {
    const registro = nome === 'Qualquer categoria'
      ? linha(nome, { status: 'ESTORNO' })
      : linha(nome)
    assert.equal(classificarPrevisao(registro).bloco, null)
  }
  const despesas = [
    linha('COMBUSTÍVEIS', { id: 'combustivel' }),
    linha('CONTABILIDADE', { id: 'contabilidade' }),
    linha('OUTRA', { id: 'eventual' }),
    linha('SEGUROS', { id: 'seguro' }),
    linha('ENTRADA BANCÁRIA', { id: 'entrada' }),
  ]
  const previsao = construirPrevisao({ aeronaveId: 'air', ano: 2026, despesas, atual: '2026-02' })
  const listadas = Object.values(previsao.blocos).flatMap(bloco => bloco.despesas)
  assert.equal(listadas.length, 4)
  assert.equal(new Set(listadas.map(item => item.id)).size, 4)
  assert.equal(previsao.historico_mensal[0].valor_cotista_centavos, 400)
})

test('limita os cartões ao ano selecionado e calcula médias e totais com os meses completos observados', () => {
  const despesas = [
    linha('CONTABILIDADE', { id: 'mensal-mar', data_emissao: '2026-03-04', valor_rateado_centavos: 1000, valor_total_centavos: 4000 }),
    linha('CONTABILIDADE', { id: 'mensal-mai', data_emissao: '2026-05-04', valor_rateado_centavos: 2000, valor_total_centavos: 5000 }),
    linha('CONTABILIDADE', { id: 'mensal-ano-anterior', data_emissao: '2025-12-04', valor_rateado_centavos: 9000, valor_total_centavos: 9000 }),
    linha('SEGUROS', { id: 'seguro-1', movimento_id: 'mov-1', descricao_despesa: 'Seguro Cessna', data_emissao: '2025-07-01', periodicidade: 'ANUAL', valor_rateado_centavos: 12000, valor_total_centavos: 60000 }),
    linha('SEGUROS', { id: 'seguro-2', movimento_id: 'mov-2', descricao_despesa: 'Seguro Cessna', data_emissao: '2026-04-01', periodicidade: 'ANUAL', valor_rateado_centavos: 13000, valor_total_centavos: 65000 }),
    linha('COMBUSTÍVEIS', { id: 'combustivel', data_emissao: '2026-04-10', valor_rateado_centavos: 500, valor_total_centavos: 2000 }),
  ]
  const previsao = construirPrevisao({
    aeronaveId: 'air', ano: 2026, despesas, horasCotista: 4, atual: '2026-06-15',
    vencimentos: [{ id: 'v-seguro', categoria: 'OUTRO', descricao: 'Seguro Cessna', data_vencimento: '2026-08-20' }],
  })
  assert.equal(previsao.blocos.todo_mes.total_cotista_centavos, 3000)
  assert.equal(previsao.blocos.todo_mes.despesas.length, 2)
  assert.equal(previsao.blocos.renovacoes.total_cotista_centavos, 13000)
  assert.equal(previsao.componentes.media_todo_mes_centavos, 4000)
  assert.equal(previsao.componentes.renovacoes_anuais_centavos, 25000)
  assert.equal(previsao.reserva_mensal_sugerida_centavos, 6083)
  assert.equal(previsao.componentes.custo_hora_centavos, 125)
  assert.equal(previsao.historico_mensal.find(item => item.mes === '2026-03').valor_cotista_centavos, 1000)
  assert.equal(previsao.historico_mensal.find(item => item.mes === '2026-04').valor_cotista_centavos, 13500)
  assert.equal(previsao.proximos_vencimentos.length, 1)
  assert.equal(previsao.proximos_vencimentos[0].data_vencimento, '2026-08-20')
  assert.equal(previsao.proximos_vencimentos[0].valor_cotista_centavos, null)
  assert.equal(previsao.blocos.renovacoes.despesas[0].data_vencimento, '2026-08-20')
})

test('sem cadastro de vencimento estima a próxima data pelo último lançamento e periodicidade', () => {
  const previsao = construirPrevisao({
    aeronaveId: 'air', ano: 2026, atual: '2026-06-15',
    despesas: [linha('SEGUROS', { id: 'seguro', descricao_despesa: 'Seguro anual', periodicidade: 'ANUAL', data_emissao: '2025-07-01', valor_rateado_centavos: 12000 })],
  })
  assert.equal(previsao.proximos_vencimentos.length, 1)
  assert.equal(previsao.proximos_vencimentos[0].data_vencimento, '2026-07-01')
  assert.equal(previsao.proximos_vencimentos[0].valor_cotista_centavos, null)
})

test('vencimentos exibidos respeitam a janela dos próximos 12 meses e nulabilidade sem base', () => {
  const previsao = construirPrevisao({
    aeronaveId: 'air', ano: 2026, atual: '2026-06-15', despesas: [],
    vencimentos: [
      { id: 'futuro', categoria: 'PAINEL', descricao: 'Inspeção', data_vencimento: '2027-06-15' },
      { id: 'fora', categoria: 'OUTRO', descricao: 'Fora da janela', data_vencimento: '2027-06-16' },
      { id: 'passado', categoria: 'GARMIN', descricao: 'Antigo', data_vencimento: '2026-06-14' },
    ],
  })
  assert.deepEqual(previsao.proximos_vencimentos.map(item => item.id), ['futuro'])
  assert.equal(previsao.reserva_mensal_sugerida_centavos, null)
  assert.equal(previsao.componentes.media_todo_mes_centavos, null)
  assert.equal(previsao.componentes.renovacoes_anuais_centavos, null)
})
