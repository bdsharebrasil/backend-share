import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Hono } from 'hono'
import { settlePayable, settleReceivable } from '../src/financeiro/FinanceiroKernel.ts'
import { recibosRoutes } from '../src/financeiro/recibosRoutes.ts'

// Colunas do D1 de produção em 30/12/2026, antes da migração. `!` = NOT NULL sem padrão.
const COLUNAS = {
  recibos: 'numero_recibo tipo_recibo! colaborador_id aeronave_id rateado pagador_tipo! pagador_id! nome_pagador documento_pagador endereco_pagador cidade_pagador uf_pagador valor descricao data_emissao data_vencimento forma_pagamento tipo_caixa! categoria_movimentacao_id! grupo_categoria status lancamento_id criado_por criado_em url_recibo recebedor_nome numero_documento_anexo observacoes categoria_nome numero_voo status_anterior escopo_financeiro recebedor_cpf recebedor_endereco recebedor_cidade recebedor_uf categoria_despesa_subcategoria holding_id',
  lancamentos: 'aeronave_id cotista_aeronave_id colaborador_id periodicidade data_emissao data_vencimento data_pagamento data_competencia_demonstrativo descricao fornecedores_favoritos_id fornecedor_nome abastecimentos_id categoria_share_id categoria_cliente_id status categoria_nome grupo_categoria fluxo! tipo_caixa! valor_centavos! numero_nf numero_recibo numero_boleto numero_doc numero_demonstrativo url_demonstrativo url_nf url_recibo url_boleto url_doc conta_bancaria_id pago_por_cotista_id pago_por pago_diretamente reembolsavel reembolso_quitado forma_pagamento comprovante_url observacoes anexos_json criado_por criado_em atualizado_em origem_tipo idempotency_key origem_id email_enviado_em email_enviado_id numero_voo cliente_id subcategoria_1 subcategoria_2 subcategoria_3 subcategoria_4 escopo_financeiro tipo_rateio valor_efetivo_baixa_centavos motivo_divergencia_baixa observacoes_baixa registrado_por',
  rateio_despesas: 'lancamento_id aeronave_id! cotista_id data_emissao data_vencimento data_pagamento data_competencia_demonstrativo categoria_id categoria_nome subcategoria_1 subcategoria_2 subcategoria_3 subcategoria_4 fornecedor_id periodicidade percentual_sociedade percentual_uso valor_total_centavos! valor_rateado_centavos! valor_pago_real_centavos pago_por pago_diretamente status descricao_despesa observacoes criado_em atualizado_em documento_url documento_numero origem_tipo numero_nf numero_recibo numero_boleto numero_demonstrativo url_demonstrativo url_nf url_recibo url_boleto url_doc numero_voo numero_doc email_enviado_em baixas_json registrado_por origem_id responsavel_conta_id tipo_rateio grupo_envio_legado',
  contas_apagar: 'data_vencimento! data_pagamento valor_centavos! categoria_id categoria_nome descricao aeronave_id fornecedor_id cotista_id boleto_url nf_url lancamentos_id banco_recebimento colaborador_id status comprovante_pagamento_url banco_pagamento criado_por criado_em atualizado_em origem_tipo idempotency_key tripulante_id movimentos_id escopo_financeiro data_lancamento lembrete_30min subcategoria_1 lembrete_dias_antes',
  contas_areceber: 'data_vencimento data_recebimento data_pagamento valor_centavos! categoria_id categoria_nome descricao aeronave_id cotista_id lancamentos_id movimentos_id nf_saida_id recibos_saida_id status banco_recebimento comprovante_recebimento_url criado_por criado_em atualizado_em origem_tipo idempotency_key escopo_financeiro origem_id',
  reembolsos: 'lancamento_origem_id! conta_receber_id colaborador_id cotista_id valor_centavos! status recebido_em idempotency_key criado_por criado_em atualizado_em lancamento_cliente_id numero_voo',
  auditoria_financeira: 'entidade! entidade_id! operacao! valor_anterior_centavos valor_novo_centavos usuario_id motivo idempotency_key criado_em',
  cotista_aeronave: 'cliente_id codigo_cliente socio_id aeronave_id! percentual_sociedade!',
  recibo_rateio: 'recibo_id! rateio_id percentual valor cotista_id',
  recibo_reativacoes: 'recibo_id justificativa status_restaurado reativado_por',
  recibo_anexos: 'recibo_id', emails_enviados: 'status referencia_tipo referencia_id',
  movimentos_holding: 'status atualizado_em', rateio_hold: 'status movimento_id origem_id origem_tipo atualizado_em',
  abastecimentos: 'aeronave_id valor_total status', envio_despesas: 'lancamento_id tipo status descricao criado_por solicitacao_compra_id',
  contas_bancarias: 'banco numero_conta tipo_caixa ativo',
  sequencia_numeros_recibos: 'cotista_aeronave_id codigo_cliente ano proximo_numero',
  categoria_movimentacao_cliente: 'nome subcategoria_1 subcategoria_2 subcategoria_3 subcategoria_4',
  categoria_movimentacao_share: 'nome grupo_categoria categoria_cliente_id tipo',
  fornecedores_favoritos: 'nome_completo apelido', fornecedores_combustivel: 'nome_fornecedor',
  agenda_contatos_fornecedores: 'razao_social empresa nome_contato_responsavel',
  user_profiles: 'nome_completo nome_exibicao', roles: 'nome', user_roles: 'user_id role_id role',
}
const migracao = readFileSync(new URL('../migrations/20261230_recibo_cancelamento_e_cobranca_cotista.sql', import.meta.url), 'utf8')

function ambiente({ migrar = true } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  for (const [tabela, colunas] of Object.entries(COLUNAS)) {
    const inteiros = /^(valor|rateado|pago_diretamente|reembols|ativo)/
    sqlite.exec(`CREATE TABLE ${tabela}(id TEXT PRIMARY KEY, ${colunas.split(' ').map((coluna) => {
      const nome = coluna.replace('!', '')
      const padrao = nome === 'baixas_json' || nome === 'anexos_json' ? " DEFAULT '[]'" : ''
      return `${nome} ${inteiros.test(nome) && nome !== 'reembolso' ? 'INTEGER' : 'TEXT'}${coluna.endsWith('!') ? ' NOT NULL' : ''}${padrao}`
    }).join(', ')})`)
  }
  sqlite.exec(`
    CREATE TABLE sequencia_recibos_share(id TEXT, codigo TEXT, ano TEXT, proximo_numero INTEGER, UNIQUE(codigo, ano));
    CREATE TABLE financeiro_baixa_revisoes(chave TEXT PRIMARY KEY, revisao INTEGER NOT NULL);
    CREATE TABLE financeiro_vinculos(id TEXT PRIMARY KEY, origem_tipo TEXT NOT NULL, origem_id TEXT NOT NULL, destino_tipo TEXT NOT NULL,
      destino_id TEXT NOT NULL, tipo_vinculo TEXT NOT NULL, UNIQUE(origem_tipo, origem_id, destino_tipo, destino_id, tipo_vinculo));
    CREATE UNIQUE INDEX u_reembolso ON reembolsos(idempotency_key);
    INSERT INTO cotista_aeronave(id,cliente_id,codigo_cliente,aeronave_id,percentual_sociedade) VALUES
      ('cot-1','cli-1','GAS','aer-1',50),('cot-2','cli-2','OUT','aer-2',100);
    INSERT INTO cotista_aeronave(id,socio_id,aeronave_id,percentual_sociedade) VALUES('cot-h','soc-1','aer-1',50);
    INSERT INTO cotista_aeronave(id,cliente_id,codigo_cliente,aeronave_id,percentual_sociedade) VALUES('cot-3','cli-3','TRES','aer-1',25);
    INSERT INTO abastecimentos(id,aeronave_id,valor_total,status) VALUES('abast-1','aer-1',21972.40,'ATIVO');
    INSERT INTO contas_bancarias(id,banco,tipo_caixa,ativo) VALUES('banco-1','Banco','SHARE',1);
    INSERT INTO categoria_movimentacao_cliente(id,nome) VALUES('cat-cli','COMBUSTÍVEIS');
    INSERT INTO categoria_movimentacao_share(id,nome,grupo_categoria,categoria_cliente_id,tipo) VALUES('cat-share','COMBUSTÍVEL','DESPESAS REEMBOLSÁVEIS','cat-cli','saida');
    -- Recibo de reembolso já programado, sem nenhuma baixa.
    INSERT INTO recibos(id,numero_recibo,tipo_recibo,pagador_tipo,pagador_id,tipo_caixa,categoria_movimentacao_id,valor,status,lancamento_id)
      VALUES('rec-1','REC-GAS104/26','recibo_reembolso','cotista_aeronave','cot-1','cliente','cat-cli',2197240,'EMAIL_ENVIADO','saida-1');
    INSERT INTO lancamentos(id,fluxo,tipo_caixa,valor_centavos,status,origem_tipo,origem_id,abastecimentos_id) VALUES
      ('saida-1','SAIDA','SHARE',2197240,'EM_ABERTO','RECIBO_REEMBOLSO','rec-1','abast-1'),
      ('cliente-1','SAIDA','CLIENTE',2197240,'EM_ABERTO','RECIBO_REEMBOLSO','reemb-1','abast-1'),
      ('entrada-1','ENTRADA','SHARE',2197240,'EM_ABERTO','REEMBOLSO','reemb-1',NULL);
    INSERT INTO contas_apagar(id,data_vencimento,valor_centavos,lancamentos_id,status) VALUES('pagar-1','2026-12-30',2197240,'saida-1','EM_ABERTO');
    INSERT INTO contas_areceber(id,valor_centavos,lancamentos_id,status,origem_id) VALUES('receber-1',2197240,'entrada-1','EM_ABERTO','rec-1');
    INSERT INTO reembolsos(id,lancamento_origem_id,lancamento_cliente_id,conta_receber_id,valor_centavos,status) VALUES('reemb-1','saida-1','cliente-1','receber-1',2197240,'AGUARDANDO_REEMBOLSO');
    INSERT INTO rateio_despesas(id,lancamento_id,aeronave_id,cotista_id,valor_total_centavos,valor_rateado_centavos,status) VALUES('rateio-1','cliente-1','aer-1','cot-1',2197240,2197240,'EM_ABERTO');
    INSERT INTO financeiro_vinculos VALUES('v-1','RECIBO','rec-1','ABASTECIMENTO','abast-1','RECIBO_ABASTECIMENTO');
  `)
  if (migrar) sqlite.exec(migracao)
  const prepare = (sql, valores = []) => ({
    bind: (...args) => prepare(sql, args),
    async first() { return sqlite.prepare(sql).get(...valores) ?? null },
    async all() { return { results: sqlite.prepare(sql).all(...valores) } },
    async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...valores).changes) } } },
  })
  const db = {
    prepare,
    async batch(statements) {
      sqlite.exec('BEGIN')
      try {
        const resultados = []
        for (const statement of statements) resultados.push(await statement.run())
        sqlite.exec('COMMIT')
        return resultados
      } catch (error) { sqlite.exec('ROLLBACK'); throw error }
    },
  }
  const app = new Hono()
  app.use('*', async (c, next) => { c.set('userId', 'user-1'); await next() })
  app.route('/', recibosRoutes)
  const post = (caminho, body = {}) => app.request(caminho, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, { SHARE_DB: db })
  const linhas = (sql, ...valores) => sqlite.prepare(sql).all(...valores).map((linha) => ({ ...linha }))
  return { sqlite, db, post, linhas }
}

const reciboColaborador = (extra = {}) => ({
  tipo_recibo: 'recibo_colaborador', pagador_tipo: 'empresa', pagador_id: 'empresa', colaborador_id: 'colab-1',
  aeronave_id: 'aer-1', grupo_categoria: 'DESPESAS REEMBOLSÁVEIS', categoria_movimentacao_id: 'cat-cli',
  categoria_nome: 'COMBUSTÍVEIS', valor_centavos: 2197240, descricao: 'Abastecimento em Jundiaí',
  data_emissao: '2026-12-30', data_vencimento: '2026-12-31', recebedor_nome: 'Colaborador',
  nome_pagador: 'SHARE', documento_pagador: null, endereco_pagador: null, cidade_pagador: null, uf_pagador: null, ...extra,
})

async function emitirEProgramar({ sqlite, post }, extra) {
  const emissao = await post('/recibos', reciboColaborador(extra))
  const corpo = await emissao.json()
  assert.equal(emissao.status, 201, JSON.stringify(corpo))
  sqlite.prepare("UPDATE recibos SET status = 'EMITIDO' WHERE id = ?").run(corpo.recibo_id)
  const programacao = await post(`/recibos/${corpo.recibo_id}/programar-contas-apagar`, {
    categoria_id: 'cat-cli', data_vencimento: '2026-12-31', aeronave_id: 'aer-1', linhas: [],
  })
  const programado = await programacao.json()
  assert.ok(programacao.ok, JSON.stringify(programado))
  return { reciboId: corpo.recibo_id, contaId: programado.conta_pagar_id }
}
const pagamento = { data_pagamento: '2027-01-05', conta_bancaria_id: 'banco-1' }

test('sem a migração o cancelamento reproduz o erro 500 e não altera nada', async () => {
  const { post, linhas } = ambiente({ migrar: false })
  assert.equal((await post('/recibos/rec-1/cancelar')).status, 500)
  assert.deepEqual(linhas('SELECT status FROM recibos'), [{ status: 'EMAIL_ENVIADO' }])
})

test('cancela o recibo de reembolso com todos os registros ligados e reativa como estava', async () => {
  const { post, linhas } = ambiente()
  assert.equal((await post('/recibos/rec-1/cancelar')).status, 200)
  for (const tabela of ['recibos', 'lancamentos', 'contas_apagar', 'contas_areceber', 'reembolsos', 'rateio_despesas']) {
    assert.deepEqual(linhas(`SELECT DISTINCT status FROM ${tabela}`), [{ status: 'CANCELADO' }], tabela)
  }
  assert.equal((await post('/recibos/rec-1/reativar', { justificativa: 'cancelado por engano' })).status, 200)
  assert.deepEqual(linhas('SELECT DISTINCT status FROM lancamentos'), [{ status: 'EM_ABERTO' }])
  assert.deepEqual(linhas('SELECT status FROM reembolsos'), [{ status: 'AGUARDANDO_REEMBOLSO' }])
})

test('o abastecimento só fica livre depois do cancelamento e bloqueia a reativação se for reutilizado', async () => {
  const contexto = ambiente()
  const vinculado = { cobranca_cotista_id: 'cot-1', abastecimentos_id: 'abast-1' }
  const antes = await contexto.post('/recibos', reciboColaborador(vinculado))
  assert.equal(antes.status, 409)
  assert.equal((await antes.json()).code, 'abastecimento_ja_vinculado')

  await contexto.post('/recibos/rec-1/cancelar')
  assert.equal((await contexto.post('/recibos', reciboColaborador(vinculado))).status, 201)
  const reativacao = await contexto.post('/recibos/rec-1/reativar', { justificativa: 'cancelado por engano' })
  assert.equal(reativacao.status, 409)
  assert.equal((await reativacao.json()).code, 'abastecimento_em_outro_recibo')
})

test('cobra o cotista só depois de pagar o colaborador, sem outra conta a pagar', async () => {
  const contexto = ambiente()
  const { db, linhas, post } = contexto
  await post('/recibos/rec-1/cancelar')
  const { reciboId, contaId } = await emitirEProgramar(contexto, { cobranca_cotista_id: 'cot-1', abastecimentos_id: 'abast-1' })

  assert.deepEqual(linhas("SELECT colaborador_id, valor_centavos FROM contas_apagar WHERE status <> 'CANCELADO'"), [{ colaborador_id: 'colab-1', valor_centavos: 2197240 }])
  assert.equal(linhas("SELECT id FROM contas_areceber WHERE status <> 'CANCELADO'").length, 0)
  assert.equal(linhas("SELECT id FROM rateio_despesas WHERE status <> 'CANCELADO'").length, 0)

  await settlePayable(db, contaId, pagamento, 'user-1')
  assert.deepEqual(linhas("SELECT cotista_id, valor_centavos, status, data_vencimento, origem_id FROM contas_areceber WHERE status <> 'CANCELADO'"),
    [{ cotista_id: 'cot-1', valor_centavos: 2197240, status: 'EM_ABERTO', data_vencimento: '2027-01-05', origem_id: reciboId }])
  assert.deepEqual(linhas("SELECT tipo_caixa, fluxo, status, reembolsavel, abastecimentos_id FROM lancamentos WHERE status <> 'CANCELADO' ORDER BY tipo_caixa, fluxo"), [
    { tipo_caixa: 'CLIENTE', fluxo: 'SAIDA', status: 'EM_ABERTO', reembolsavel: 0, abastecimentos_id: 'abast-1' },
    { tipo_caixa: 'SHARE', fluxo: 'ENTRADA', status: 'EM_ABERTO', reembolsavel: null, abastecimentos_id: null },
    { tipo_caixa: 'SHARE', fluxo: 'SAIDA', status: 'PAGO', reembolsavel: 1, abastecimentos_id: 'abast-1' },
  ])
  assert.deepEqual(linhas("SELECT cotista_id, percentual_uso, valor_rateado_centavos, status FROM rateio_despesas WHERE status <> 'CANCELADO'"),
    [{ cotista_id: 'cot-1', percentual_uso: '100.0', valor_rateado_centavos: 2197240, status: 'EM_ABERTO' }])
  assert.deepEqual(linhas("SELECT status, colaborador_id FROM reembolsos WHERE status <> 'CANCELADO'"), [{ status: 'AGUARDANDO_REEMBOLSO', colaborador_id: 'colab-1' }])

  await settlePayable(db, contaId, pagamento, 'user-1')
  assert.equal(linhas("SELECT id FROM contas_areceber WHERE status <> 'CANCELADO'").length, 1)
  assert.equal(linhas("SELECT id FROM contas_apagar WHERE status <> 'CANCELADO'").length, 1)
  assert.equal((await post(`/recibos/${reciboId}/cancelar`)).status, 409)
})

test('recibo só da Share continua sem gerar cobrança', async () => {
  const contexto = ambiente()
  await contexto.post('/recibos/rec-1/cancelar')
  const { contaId } = await emitirEProgramar(contexto)
  await settlePayable(contexto.db, contaId, pagamento, 'user-1')
  assert.equal(contexto.linhas("SELECT id FROM contas_areceber WHERE status <> 'CANCELADO'").length, 0)
  assert.equal(contexto.linhas("SELECT id FROM reembolsos WHERE status <> 'CANCELADO'").length, 0)
})

test('recusa cotista de outra aeronave, sócio de holding e despesa da empresa', async () => {
  const { post } = ambiente()
  const codigo = async (extra) => (await (await post('/recibos', reciboColaborador(extra))).json()).code
  assert.equal(await codigo({ cobranca_cotista_id: 'cot-2' }), 'cotista_aeronave_incompativel')
  assert.equal(await codigo({ cobranca_cotista_id: 'cot-h' }), 'cobranca_holding_indisponivel')
  assert.equal(await codigo({ cobranca_cotista_id: 'cot-1', grupo_categoria: 'DESPESAS EMPRESA' }), 'cobranca_exige_despesa_aeronave')
})

const divisao = { cobranca_rateio: [{ cotista_id: 'cot-1', percentual: 66.667 }, { cotista_id: 'cot-3', percentual: 33.333 }] }

test('rateia entre cotistas: uma conta a pagar e uma conta a receber por cotista', async () => {
  const contexto = ambiente()
  const { db, linhas, post } = contexto
  await post('/recibos/rec-1/cancelar')
  const { reciboId, contaId } = await emitirEProgramar(contexto, { ...divisao, abastecimentos_id: 'abast-1' })
  assert.equal(linhas("SELECT id FROM contas_areceber WHERE status <> 'CANCELADO'").length, 0)
  assert.deepEqual(linhas('SELECT cotista_id, valor, rateio_id FROM recibo_rateio ORDER BY cotista_id'), [
    { cotista_id: 'cot-1', valor: 1464834, rateio_id: null }, { cotista_id: 'cot-3', valor: 732406, rateio_id: null },
  ])

  await settlePayable(db, contaId, pagamento, 'user-1')
  await settlePayable(db, contaId, pagamento, 'user-1')
  assert.equal(linhas("SELECT id FROM contas_apagar WHERE status <> 'CANCELADO'").length, 1)
  const contas = linhas("SELECT id, cotista_id, valor_centavos, status FROM contas_areceber WHERE status <> 'CANCELADO' ORDER BY cotista_id")
  assert.deepEqual(contas.map(({ id: _id, ...conta }) => conta), [
    { cotista_id: 'cot-1', valor_centavos: 1464834, status: 'EM_ABERTO' },
    { cotista_id: 'cot-3', valor_centavos: 732406, status: 'EM_ABERTO' },
  ])
  assert.deepEqual(linhas("SELECT cotista_id, percentual_uso, valor_total_centavos, valor_rateado_centavos FROM rateio_despesas WHERE status <> 'CANCELADO' ORDER BY cotista_id"), [
    { cotista_id: 'cot-1', percentual_uso: '66.667', valor_total_centavos: 2197240, valor_rateado_centavos: 1464834 },
    { cotista_id: 'cot-3', percentual_uso: '33.333', valor_total_centavos: 2197240, valor_rateado_centavos: 732406 },
  ])
  assert.deepEqual(linhas("SELECT tipo_caixa, fluxo, COUNT(*) AS n, SUM(valor_centavos) AS total FROM lancamentos WHERE status <> 'CANCELADO' GROUP BY 1, 2 ORDER BY 1, 2"), [
    { tipo_caixa: 'CLIENTE', fluxo: 'SAIDA', n: 2, total: 2197240 },
    { tipo_caixa: 'SHARE', fluxo: 'ENTRADA', n: 2, total: 2197240 },
    { tipo_caixa: 'SHARE', fluxo: 'SAIDA', n: 1, total: 2197240 },
  ])

  // Cada cotista paga a sua parte; a saída só fica quitada com as duas.
  const receber = (conta) => settleReceivable(db, conta.id, { pagamentos: [{
    idempotency_key: `pg-${conta.id}`, tipo_pagador: 'COTISTA', pagador_cotista_id: conta.cotista_id,
    valor_centavos: conta.valor_centavos, data_pagamento: '2027-01-10', conta_bancaria_id: 'banco-1',
  }] }, 'user-1')
  const quitado = () => linhas("SELECT reembolso_quitado FROM lancamentos WHERE status = 'PAGO' AND tipo_caixa = 'SHARE'")[0].reembolso_quitado
  await receber(contas[0])
  assert.equal(quitado(), 0)
  assert.deepEqual(linhas("SELECT cotista_id, status FROM contas_areceber WHERE status <> 'CANCELADO' ORDER BY cotista_id"), [
    { cotista_id: 'cot-1', status: 'RECEBIDO' }, { cotista_id: 'cot-3', status: 'EM_ABERTO' },
  ])
  assert.deepEqual(linhas("SELECT cotista_id, valor_pago_real_centavos FROM rateio_despesas WHERE status <> 'CANCELADO' ORDER BY cotista_id"), [
    { cotista_id: 'cot-1', valor_pago_real_centavos: 1464834 }, { cotista_id: 'cot-3', valor_pago_real_centavos: 0 },
  ])
  await receber(contas[1])
  assert.equal(quitado(), 1)
  assert.equal((await post(`/recibos/${reciboId}/cancelar`)).status, 409)
})

test('cancelar e reativar antes do pagamento mantém a divisão entre cotistas', async () => {
  const contexto = ambiente()
  const { db, linhas, post } = contexto
  const { reciboId, contaId } = await emitirEProgramar(contexto, divisao)
  assert.equal((await post(`/recibos/${reciboId}/cancelar`)).status, 200)
  await assert.rejects(settlePayable(db, contaId, pagamento, 'user-1'))
  assert.equal((await post(`/recibos/${reciboId}/reativar`, { justificativa: 'cancelado por engano' })).status, 200)
  await settlePayable(db, contaId, pagamento, 'user-1')
  assert.equal(linhas("SELECT id FROM contas_areceber WHERE origem_id = ?", reciboId).length, 2)
})

test('recusa divisão que não soma 100%, repetida, com cotista inválido ou junto de cotista único', async () => {
  const { post, linhas } = ambiente()
  const codigo = async (rateio, extra = {}) => (await (await post('/recibos', reciboColaborador({ cobranca_rateio: rateio, ...extra }))).json()).code
  const linha = (cotista_id, percentual) => ({ cotista_id, percentual })
  assert.equal(await codigo([linha('cot-1', 60), linha('cot-3', 30)]), 'cobranca_rateio_invalido')
  assert.equal(await codigo([linha('cot-1', 66.66), linha('cot-3', 33.33)]), undefined)
  assert.equal(await codigo([linha('cot-1', 50), linha('cot-1', 50)]), 'cobranca_rateio_invalido')
  assert.equal(await codigo([linha('cot-1', 100), linha('cot-3', 0)]), 'cobranca_rateio_invalido')
  assert.equal(await codigo([linha('cot-1', 'x'), linha('cot-3', 50)]), 'cobranca_rateio_invalido')
  assert.equal(await codigo([linha('cot-1', 50), linha('cot-2', 50)]), 'cotista_aeronave_incompativel')
  assert.equal(await codigo([linha('cot-1', 50), linha('cot-h', 50)]), 'cobranca_holding_indisponivel')
  assert.equal(await codigo(divisao.cobranca_rateio, { cobranca_cotista_id: 'cot-1' }), 'cobranca_rateio_invalido')
  assert.equal(linhas('SELECT id FROM recibos').length, 2)
})
