import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import { consolidarHorasTripulantesAgenda } from '../src/lib/horasTripulantesAgenda.ts'

const fonte = await readFile(new URL('../src/routes/diarioBordoRoutes.ts', import.meta.url), 'utf8')
const inicio = fonte.indexOf("diarioBordoRoutes.get('/api/interno/diario-bordo/horas-voadas'")
const fim = fonte.indexOf("\ndiarioBordoRoutes.get(", inicio + 1)
const rota = fonte.slice(inicio, fim === -1 ? undefined : fim)

test('endpoint de horas exige autenticação e retorna somente aeronaves ativas', () => {
  assert.ok(inicio > -1)
  assert.match(rota, /requireShareInternal\(c\)/)
  assert.match(rota, /FROM aeronave[\s\S]*?lower\(trim\(COALESCE\(status, ''\)\)\) IN \('ativa', 'ativo', 'active'\)/)
  assert.doesNotMatch(rota, /estimativa|fallback proporcional|75 minutos/i)
})

test('novembro não inclui horas de outubro, aeronave inativa ou lançamento em diário de mês divergente', () => {
  const trecho = rota.match(/db\.prepare\(`(SELECT l\.aeronave_id,[\s\S]*?)`\)\.bind\(ano, ano - 1\)/)
  assert.ok(trecho, 'usa consulta de agregação com ano e diário do mês')
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE aeronave (id TEXT PRIMARY KEY, matricula_registro TEXT, fabricante TEXT, modelo TEXT, status TEXT);
      CREATE TABLE diario_mes (id TEXT PRIMARY KEY, aeronave_id TEXT, ano INTEGER, mes INTEGER);
      CREATE TABLE lancamentos_diario_bordo (id TEXT PRIMARY KEY, aeronave_id TEXT, diario_mes_id TEXT, data_registro TEXT, tempo_voo REAL);
      INSERT INTO aeronave VALUES
        ('lrm','PR-LRM','PIPER','PA-46','ATIVA'),
        ('abc','PR-ABC','CIRRUS','SR20','ativa'),
        ('ina','PR-INA','PIPER','PA-34','INATIVA'),
        ('sem','PR-SEM','PIPER','PA-46','ATIVA');
      INSERT INTO diario_mes VALUES
        ('lrm10','lrm',2026,10), ('abc11','abc',2026,11),
        ('ina11','ina',2026,11), ('abc10','abc',2026,10);
      INSERT INTO lancamentos_diario_bordo VALUES
        ('outubro-lrm','lrm','lrm10','2026-10-15',12.42),
        ('novembro-abc','abc','abc11','2026-11-15',1.17),
        ('novembro-inativo','ina','ina11','2026-11-15',5.00),
        ('mes-divergente','abc','abc10','2026-11-16',10.00),
        ('sem-horas','abc','abc11','2026-11-17',0);
    `)
    const dados = db.prepare(trecho[1]).all(2026, 2025)
    const novembro = dados.filter(item => item.data.startsWith('2026-11'))
    assert.deepEqual(novembro.map(item => item.aeronave_id), ['abc'])
    assert.equal(novembro[0].minutos, 70)
    assert.equal(novembro[0].trechos, 1)
    assert.equal(dados.find(item => item.aeronave_id === 'lrm')?.data, '2026-10-15')
    assert.ok(!dados.some(item => item.aeronave_id === 'ina'))
    assert.ok(!dados.some(item => item.data === '2026-11-16'))
    const ativas = db.prepare("SELECT id FROM aeronave WHERE lower(trim(COALESCE(status, ''))) IN ('ativa', 'ativo', 'active')").all()
    assert.deepEqual(ativas.map(item => item.id), ['lrm', 'abc', 'sem'])
  } finally {
    db.close()
  }
})

test('horas por tripulante deduplicam a mesma atribuição PIC/SIC e respeitam as janelas', () => {
  const consulta = fonte.split("diarioBordoRoutes.get('/api/interno/diario-bordo/horas-tripulantes'")[1]?.match(/prepare\(`([\s\S]*?)`\)/)?.[1]
  assert.ok(consulta)
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE lancamentos_diario_bordo
        (id TEXT, data_registro TEXT, tempo_voo REAL, pic_canac TEXT, pic_nome TEXT, sic_canac TEXT, sic_nome TEXT);
      INSERT INTO lancamentos_diario_bordo VALUES
        ('hoje', '2026-12-03', 2, '17db5e98-cdfd-4907-835b-97980c25312c', 'tripulante A', '00123-456', 'Tripulante A'),
        ('mes', '2026-11-10', 1, '17DB5E98-CDFD-4907-835B-97980C25312C', 'Tripulante A', 'f198a441-7762-4df5-9fa4-368679340d14', 'Tripulante B'),
        ('ano', '2026-01-02', 3, '123456', 'Tripulante A', NULL, NULL),
        ('anterior', '2025-12-02', 8, '123456', 'Tripulante A', NULL, NULL),
        ('futuro', '2026-12-04', 9, '123456', 'Tripulante A', NULL, NULL);
    `)
    const linhas = db.prepare(consulta.replace("date('now', '-3 hours')", "date('2026-12-03')")).all()
    const consolidados = consolidarHorasTripulantesAgenda(linhas, [
      { id: '17db5e98-cdfd-4907-835b-97980c25312c', canac: '123456', nome: 'Tripulante A' },
      { id: 'f198a441-7762-4df5-9fa4-368679340d14', canac: '234567', nome: 'Tripulante B' },
    ])
    assert.equal(consolidados.length, 2)
    const [a, b] = consolidados
    assert.deepEqual([a.minutos_7d, a.minutos_28d, a.minutos_ano], [120, 180, 360])
    assert.deepEqual([b.minutos_7d, b.minutos_28d, b.minutos_ano], [0, 60, 60])
  } finally {
    db.close()
  }
})

test('UUIDs com o mesmo CANAC são consolidados, enquanto homônimos de códigos distintos permanecem separados', () => {
  const trecho = (referencia, nome) => ({
    pic_canac: referencia, pic_nome: nome, sic_canac: null, sic_nome: null,
    minutos_7d: 30, minutos_28d: 30, minutos_ano: 30,
  })
  const interno = 'f060acb1-aff8-4f08-95c0-a1c5f7a03e20'
  const freelancer = 'eea934c7-d5a6-4f00-b42e-68ed27bd394f'
  const homonimo = '39ab73ef-5d28-4648-8419-076569d27148'
  const linhas = [trecho(interno, 'José Pereira'), trecho(freelancer, 'José Pereira'), trecho(homonimo, 'José Pereira')]
  const cadastro = [
    { id: interno, canac: '0100', nome: 'José Pereira' },
    { id: freelancer, canac: '100', nome: 'José Pereira' },
    { id: homonimo, canac: '200', nome: 'José Pereira' },
  ]
  const totais = consolidarHorasTripulantesAgenda(linhas, cadastro)
  assert.deepEqual(totais.map(t => [t.canac, t.minutos_ano]), [['100', 60], ['200', 30]])
})

test('inspeções usam itens de 100h ativos do CTM e a última leitura aplicável da célula', () => {
  const consulta = fonte.split("diarioBordoRoutes.get('/api/interno/diario-bordo/inspecoes-100h'")[1]?.match(/prepare\(`([\s\S]*?)`\)/)?.[1]
  assert.ok(consulta)
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE aeronave (id TEXT, status TEXT);
      CREATE TABLE ctm_programa_manutencao (id TEXT, aeronave_id TEXT, item TEXT, intervalo_horas REAL, ultima_execucao_horas REAL);
      CREATE TABLE ctm_historico (modulo TEXT, registro_id TEXT, acao TEXT);
      CREATE TABLE diario_mes (id TEXT, aeronave_id TEXT, ano INTEGER, mes INTEGER, modo_celula TEXT, celula_atual_tvoo REAL, celula_atual_ttotal REAL);
      INSERT INTO aeronave VALUES ('a', 'ATIVA'), ('b', 'INATIVA');
      INSERT INTO diario_mes VALUES
        ('1', 'a', 2026, 11, 'tvoo', 567, 720),
        ('2', 'a', 2027, 1, 'tvoo', 710, 850);
      INSERT INTO ctm_programa_manutencao VALUES
        ('1', 'a', 'Inspeção 100h', 100, 500),
        ('2', 'a', 'Outra inspeção', 50, 505),
        ('3', 'a', 'Inspeção arquivada', 100, 400),
        ('4', 'b', 'Inspeção de avião inativo', 100, 500);
      INSERT INTO ctm_historico VALUES ('programa', '3', 'ARQUIVAR');
    `)
    const linhas = db.prepare(consulta.replace("strftime('%Y-%m', 'now', '-3 hours')", "'2026-12'")).all()
    assert.deepEqual(linhas.map(l => [l.item, l.leitura, l.ultima_execucao_horas + l.intervalo_horas - l.leitura]), [['Inspeção 100h', 567, 33]])
  } finally {
    db.close()
  }
})
