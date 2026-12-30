import { documentosVinculadosCotista } from './documentosCotista'
import { listarCustosEmprestimo } from './custosEmprestimo'
import { carregarVinculosReembolso } from './reembolsosConsulta'
import { carregarDadosBalancoMensal } from './balancoMensalRoutes'
import { carregarBalancoOperacional } from './balancoOperacional'
import { Hono, type Context } from 'hono'
import {
  condicaoPagamentoDiretoHolding,
  holdingMovementColumn,
  loadSchema,
} from './FinanceiroKernel'
import { parcelasDoRateio } from './baixasRateio'
import { usuarioPodeDarBaixaDireta } from './financeiroAuth'
import { buildLancamentoSemRateioPredicate, calcularCompensacaoBalanco, consolidarRateiosLancamentos, resumirHoldings } from './cotistaDashboard'
import { calcularBalancoMensal } from './balancoMensal'
import { calcularAcertoCotistas, lerMesesAcerto } from './acertoCotistas'
import { calcularMediasCotista, calcularMediasCotistaPorMes, type VooMediasCotista } from './mediasCotista'
import { montarRelatorioGeral, type CustoBruto, type VooMes } from './relatorioGeralCotista'
import { errorResponse } from './errorResponse'
import { listar, listarTodos } from './repositories/d1'
import { selecionarColunaOpcional } from './schemaSql'
import { statusLancamentoFinanceiro } from './statuses'

// Compatibilidade para consumidores legados; a implementação vive no módulo compartilhado.
export { buildLancamentoSemRateioPredicate } from './cotistaDashboard'

type Bindings = { SHARE_DB: D1Database }
type Variables = { userId: string | null }

export const dashboardCotistaRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>()

async function consultarBalanco(c: Context<{ Bindings: Bindings; Variables: Variables }>) {
  try {
    const db = c.env.SHARE_DB
    const schema = await loadSchema(db)
    const userId = c.get('userId')
    const podeDarBaixa = Boolean(userId && await usuarioPodeDarBaixaDireta(db, userId))
    const holdingColumn = holdingMovementColumn(schema)
    const inicio = c.req.query('inicio')
    const fim = c.req.query('fim')
    const aeronaveId = c.req.query('aeronave_id')
    const cotistaId = c.req.query('cotista_id')
    const cotistaAeronaveId = cotistaId
    let cotistaClienteId = cotistaId
    let cotistaSocioId: string | undefined
    if (cotistaId) {
      const cotista = await db.prepare('SELECT cliente_id, socio_id FROM cotista_aeronave WHERE id = ?').bind(cotistaId).first<{ cliente_id: string | null; socio_id: string | null }>()
      if (cotista?.socio_id) {
        cotistaSocioId = cotista.socio_id
        cotistaClienteId = undefined
      } else if (cotista?.cliente_id) {
        cotistaClienteId = cotista.cliente_id
      } else if (!cotista) {
        const socio = await db.prepare('SELECT id FROM hold_socios WHERE id = ?').bind(cotistaId).first<{ id: string }>()
        if (socio) {
          cotistaSocioId = socio.id
          cotistaClienteId = undefined
        }
      }
    }
    const filtrosCliente: string[] = []
    const filtrosHolding: string[] = []
    const filtrosLancamentos: string[] = ["UPPER(COALESCE(l.status, '')) <> 'CANCELADO'"]
    const paramsCliente: unknown[] = []
    const paramsHolding: unknown[] = []
    const paramsLancamentos: unknown[] = []
    const filtrosMovimento: string[] = ["mh.tipo_caixa = 'HOLD'", "UPPER(COALESCE(mh.fluxo, '')) IN ('SAIDA', 'ENTRADA', 'APORTE', 'REEMBOLSO', 'ESTORNO')", "UPPER(COALESCE(mh.status, '')) <> 'CANCELADO'"]
    const paramsMovimento: unknown[] = []
    const grupoLancamentoExpr = schema.get('lancamentos')?.has('grupo_categoria') ? 'l.grupo_categoria' : "''"
    const grupoHoldingExpr = schema.get('movimentos_holding')?.has('grupo_categoria') ? 'mh.grupo_categoria' : "''"
    const colunaOpcional = (tabela: string, alias: string, coluna: string) =>
      schema.get(tabela)?.has(coluna) ? `${alias}.${coluna}` : 'NULL'
    const gruposCaixaShareOnly = "'DESPESAS REEMBOLSÁVEIS', 'DESPESAS REEMBOLSAVEIS', 'REEMBOLSOS ENTRADAS', 'DESPESAS EMPRESA', 'DESPESAS PARTICULARES'"
    if (schema.get('lancamentos')?.has('escopo_financeiro')) filtrosLancamentos.push("COALESCE(l.escopo_financeiro, 'FINANCEIRO') = 'FINANCEIRO'")
    if (schema.get('movimentos_holding')?.has('escopo_financeiro')) filtrosMovimento.push("COALESCE(mh.escopo_financeiro, 'FINANCEIRO') = 'FINANCEIRO'")
    filtrosLancamentos.push("UPPER(COALESCE(l.tipo_caixa, '')) <> 'SHARE'")
    filtrosCliente.push("UPPER(COALESCE(l.tipo_caixa, 'CLIENTE')) <> 'SHARE'")
    filtrosLancamentos.push(`UPPER(COALESCE(${grupoLancamentoExpr}, '')) NOT IN (${gruposCaixaShareOnly})`)
    filtrosCliente.push(`UPPER(COALESCE(${grupoLancamentoExpr}, '')) NOT IN (${gruposCaixaShareOnly})`)
    if (fim) { filtrosCliente.push('date(r.data_emissao) <= date(?)'); paramsCliente.push(fim); filtrosHolding.push('date(r.data_emissao) <= date(?)'); paramsHolding.push(fim); filtrosLancamentos.push('date(l.data_emissao) <= date(?)'); paramsLancamentos.push(fim) }
    if (aeronaveId) { filtrosCliente.push('r.aeronave_id = ?'); paramsCliente.push(aeronaveId); filtrosHolding.push('r.aeronave_id = ?'); paramsHolding.push(aeronaveId); filtrosLancamentos.push('l.aeronave_id = ?'); paramsLancamentos.push(aeronaveId) }
    // rateio_despesas.cotista_id referencia cotista_aeronave.id, não cliente.id.
    // O cliente_id é usado apenas para resolver o nome do participante no JOIN.
    if (cotistaAeronaveId && !cotistaSocioId) { filtrosCliente.push('r.cotista_id = ?'); paramsCliente.push(cotistaAeronaveId) }
    if (cotistaAeronaveId) { filtrosLancamentos.push('l.cotista_aeronave_id = ?'); paramsLancamentos.push(cotistaAeronaveId) }
    if (cotistaId && cotistaSocioId) filtrosCliente.push('1 = 0')
    if (cotistaId && !cotistaSocioId) { filtrosHolding.push('1 = 0'); filtrosMovimento.push('1 = 0') }
    if (cotistaSocioId) { filtrosHolding.push('r.socio_id = ?'); paramsHolding.push(cotistaSocioId); filtrosMovimento.push('mh.socio_id = ?'); paramsMovimento.push(cotistaSocioId) }
    if (fim) { filtrosMovimento.push('date(mh.data_emissao) <= date(?)'); paramsMovimento.push(fim) }
    if (aeronaveId) { filtrosMovimento.push('mh.aeronave_id = ?'); paramsMovimento.push(aeronaveId) }
    // Um lançamento só aparece sozinho quando NENHUM rateio o representa. O reembolso pode criar
    // um par origem/espelho; os vínculos e colunas de origem são usados quando existem no schema.
    const lancamentoSemRateio = buildLancamentoSemRateioPredicate(schema)
    if (schema.get('abastecimentos')?.has('rateio_entre_cotistas')) {
      filtrosCliente.push(`NOT (r.percentual_uso = 100 AND r.valor_rateado_centavos = r.valor_total_centavos AND EXISTS (
        SELECT 1 FROM lancamentos la
        JOIN abastecimentos ab ON ab.id = la.abastecimentos_id
        JOIN cotista_aeronave titular ON titular.aeronave_id = ab.aeronave_id
          AND ((ab.cliente_id IS NOT NULL AND titular.cliente_id = ab.cliente_id)
            OR (ab.socio_id IS NOT NULL AND titular.socio_id = ab.socio_id))
        WHERE la.id = r.lancamento_id AND ab.rateio_entre_cotistas = 1 AND titular.id = r.cotista_id
      ))`)
      filtrosLancamentos.push(`NOT EXISTS (SELECT 1 FROM abastecimentos ab WHERE ab.id = l.abastecimentos_id AND ab.rateio_entre_cotistas = 1)`)
    }
    if (schema.get('abastecimentos')?.has('voo_emprestado')) {
      filtrosLancamentos.push(`NOT EXISTS (SELECT 1 FROM abastecimentos ab
        WHERE ab.id = l.abastecimentos_id AND ab.voo_emprestado = 1)`)
      filtrosCliente.push(`NOT EXISTS (SELECT 1 FROM lancamentos la
        JOIN abastecimentos ab ON ab.id = la.abastecimentos_id
        WHERE la.id = r.lancamento_id AND ab.voo_emprestado = 1)`)
    }
    const movimentoHoldingSemRateio = `NOT EXISTS (SELECT 1 FROM rateio_hold rh WHERE rh.${holdingColumn} = mh.id AND UPPER(COALESCE(rh.status, '')) <> 'CANCELADO')`
    const rateioEmAberto = `COALESCE(r.valor_pago_real_centavos, 0) < r.valor_rateado_centavos
      AND UPPER(COALESCE(r.status, '')) NOT IN ('PAGO', 'PAGO_DIRETAMENTE', 'REEMBOLSADO', 'RECEBIDO', 'CONFIRMADO', 'LIQUIDADO', 'CANCELADO', 'ESTORNO')`
    const baixaDiretaCliente = podeDarBaixa && schema.get('rateio_despesas')?.has('registrado_por')
      ? `(${rateioEmAberto} AND (
          (UPPER(l.tipo_caixa) = 'CLIENTE' AND UPPER(l.fluxo) IN ('SAIDA', 'DESPESA')
            AND UPPER(COALESCE(l.status, '')) NOT IN ('CANCELADO', 'ESTORNO') AND COALESCE(l.reembolsavel, 0) = 0
            AND UPPER(COALESCE(${grupoLancamentoExpr}, '')) = 'CAIXA CLIENTE'
            AND UPPER(COALESCE(l.origem_tipo, '')) NOT IN ('RECIBO_SAIDA', 'NF_SAIDA', 'RECIBO_REEMBOLSO', 'REEMBOLSO')
            AND NOT EXISTS (SELECT 1 FROM contas_areceber cr LEFT JOIN reembolsos re ON re.conta_receber_id = cr.id
              WHERE COALESCE(cr.status, '') <> 'CANCELADO' AND (cr.lancamentos_id IN (l.id, l.origem_id)
                OR re.lancamento_cliente_id = l.id OR cr.recibos_saida_id = l.origem_id OR cr.nf_saida_id = l.origem_id)))
          OR (l.id IS NULL AND NOT EXISTS (SELECT 1 FROM contas_areceber cr LEFT JOIN reembolsos re ON re.conta_receber_id = cr.id
            WHERE COALESCE(cr.status, '') <> 'CANCELADO'
              AND (cr.lancamentos_id = r.lancamento_id OR cr.origem_id = r.lancamento_id OR re.lancamento_cliente_id = r.lancamento_id)))))`
      : '0'
    const baixaDiretaLancamento = podeDarBaixa
      ? `(UPPER(COALESCE(l.tipo_caixa, '')) = 'CLIENTE'
          AND UPPER(COALESCE(l.fluxo, '')) IN ('SAIDA', 'DESPESA')
          AND UPPER(COALESCE(l.status, '')) NOT IN ('PAGO', 'PAGO_DIRETAMENTE', 'REEMBOLSADO', 'RECEBIDO', 'CONFIRMADO', 'LIQUIDADO', 'CANCELADO', 'ESTORNO')
          AND COALESCE(l.reembolsavel, 0) = 0
          AND UPPER(COALESCE(NULLIF(${grupoLancamentoExpr}, ''), 'CAIXA CLIENTE')) = 'CAIXA CLIENTE')`
      : '0'
    const baixaDiretaHolding = podeDarBaixa && schema.get('rateio_hold')?.has('registrado_por')
      ? `(${rateioEmAberto} AND mh.aeronave_id = r.aeronave_id AND ${condicaoPagamentoDiretoHolding('mh')})`
      : '0'
    const rows = await listarTodos(db, `
      SELECT r.id, r.aeronave_id, r.cotista_id AS participante_id, COALESCE(l.data_emissao, r.data_emissao) AS data,
             COALESCE(NULLIF(TRIM(l.descricao), ''), r.descricao_despesa) AS descricao,
             COALESCE(
               NULLIF(TRIM(l.numero_nf), ''), NULLIF(TRIM(l.numero_recibo), ''),
               NULLIF(TRIM(l.numero_demonstrativo), ''), NULLIF(TRIM(l.numero_doc), ''),
               NULLIF(TRIM(r.numero_nf), ''), NULLIF(TRIM(r.numero_recibo), ''),
               NULLIF(TRIM(r.numero_demonstrativo), ''), NULLIF(TRIM(r.numero_doc), ''),
               NULLIF(TRIM(r.documento_numero), '')
             ) AS numero_doc,
             COALESCE(NULLIF(TRIM(l.numero_nf), ''), NULLIF(TRIM(r.numero_nf), '')) AS numero_nf,
             COALESCE(NULLIF(TRIM(l.numero_recibo), ''), NULLIF(TRIM(r.numero_recibo), '')) AS numero_recibo,
             COALESCE(NULLIF(TRIM(l.numero_demonstrativo), ''), NULLIF(TRIM(r.numero_demonstrativo), '')) AS numero_demonstrativo,
             COALESCE(NULLIF(l.url_doc, ''), NULLIF(${colunaOpcional('lancamentos', 'l', 'documento_url')}, ''), NULLIF(r.url_doc, ''), NULLIF(${colunaOpcional('rateio_despesas', 'r', 'documento_url')}, '')) AS url_doc,
             COALESCE(NULLIF(l.url_demonstrativo, ''), r.url_demonstrativo) AS url_demonstrativo,
             COALESCE(NULLIF(l.url_nf, ''), r.url_nf) AS url_nf,
             COALESCE(NULLIF(l.url_recibo, ''), r.url_recibo) AS url_recibo,
             COALESCE(NULLIF(l.url_boleto, ''), r.url_boleto) AS url_boleto,
             ${selecionarColunaOpcional(schema, 'rateio_despesas', 'r', ['anexos_json'], 'anexos_json')},
             ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['anexos_json'], 'anexos_json_lancamento')},
             COALESCE(l.subcategoria_1, r.subcategoria_1) AS subcategoria_1,
             COALESCE(l.subcategoria_2, r.subcategoria_2) AS subcategoria_2,
             COALESCE(l.subcategoria_3, r.subcategoria_3) AS subcategoria_3,
             COALESCE(l.subcategoria_4, r.subcategoria_4) AS subcategoria_4,
             COALESCE(l.fornecedores_favoritos_id, r.fornecedor_id) AS fornecedor_id,
             NULLIF(TRIM(l.fornecedor_nome), '') AS fornecedor_nome,
             COALESCE(NULLIF(l.categoria_nome, ''), r.categoria_nome) AS categoria_nome,
             COALESCE(NULLIF(${grupoLancamentoExpr}, ''), '') AS grupo_categoria,
             COALESCE(l.tipo_rateio, r.tipo_rateio) AS tipo_rateio,
             COALESCE(l.periodicidade, r.periodicidade) AS periodicidade,
             COALESCE(l.data_vencimento, r.data_vencimento) AS data_vencimento, r.data_pagamento,
             'SAIDA' AS fluxo, r.valor_rateado_centavos AS valor_centavos,
             r.valor_rateado_centavos AS valor_rateado_centavos, r.valor_pago_real_centavos, r.percentual_sociedade, r.percentual_uso, r.pago_por,
             r.pago_diretamente, ${selecionarColunaOpcional(schema, 'rateio_despesas', 'r', ['registrado_por'], 'registrado_por')}, COALESCE(l.reembolsavel, 0) AS reembolsavel, COALESCE(l.reembolso_quitado, 0) AS reembolso_quitado, r.status, r.observacoes,
             COALESCE(l.email_enviado_em, r.email_enviado_em) AS email_enviado_em, 'rateio_despesas' AS origem_rateio, NULL AS local,
             COALESCE(cl.razao_social, hs.nome, ca.codigo_cliente, r.cotista_id) AS participante_nome,
             r.lancamento_id AS lancamento_id, ${baixaDiretaCliente} AS baixa_direta,
             ${selecionarColunaOpcional(schema, 'rateio_despesas', 'r', ['grupo_envio_legado'], 'grupo_envio_legado')},
             COALESCE(l.valor_centavos, r.valor_total_centavos) AS valor_total_centavos, COALESCE(l.tipo_caixa, 'CLIENTE') AS tipo_caixa,
             json_array(r.url_doc, r.documento_url, r.url_nf, r.url_recibo, r.url_boleto, r.url_demonstrativo) AS urls_documentos_proprios,
             hs.holding_id AS holding_id
        FROM rateio_despesas r
        LEFT JOIN lancamentos l ON l.id = r.lancamento_id
        LEFT JOIN cotista_aeronave ca ON ca.id = r.cotista_id
        LEFT JOIN cliente cl ON cl.id = ca.cliente_id
        LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
        WHERE ${[...filtrosCliente, "UPPER(COALESCE(r.status, '')) <> 'CANCELADO'"].join(' AND ')}
      UNION ALL
      SELECT r.id, r.aeronave_id, r.socio_id AS participante_id, COALESCE(mh.data_emissao, r.data_emissao) AS data,
             COALESCE(NULLIF(TRIM(mh.descricao), ''), r.descricao_despesa) AS descricao,
             COALESCE(NULLIF(TRIM(mh.numero_nf), ''), NULLIF(TRIM(mh.numero_recibo), ''), NULLIF(TRIM(mh.numero_demonstrativo), ''), NULLIF(TRIM(mh.numero_doc), ''),
               NULLIF(TRIM(${colunaOpcional('rateio_hold', 'r', 'numero_nf')}), ''),
               NULLIF(TRIM(${colunaOpcional('rateio_hold', 'r', 'numero_recibo')}), ''),
               NULLIF(TRIM(${colunaOpcional('rateio_hold', 'r', 'numero_demonstrativo')}), ''),
               NULLIF(TRIM(${colunaOpcional('rateio_hold', 'r', 'numero_doc')}), ''),
               NULLIF(TRIM(${colunaOpcional('rateio_hold', 'r', 'documento_numero')}), '')) AS numero_doc,
             COALESCE(mh.numero_nf, ${colunaOpcional('rateio_hold', 'r', 'numero_nf')}) AS numero_nf,
             COALESCE(mh.numero_recibo, ${colunaOpcional('rateio_hold', 'r', 'numero_recibo')}) AS numero_recibo,
             COALESCE(mh.numero_demonstrativo, ${colunaOpcional('rateio_hold', 'r', 'numero_demonstrativo')}) AS numero_demonstrativo,
             COALESCE(NULLIF(mh.url_doc, ''), NULLIF(${colunaOpcional('movimentos_holding', 'mh', 'documento_url')}, ''),
               NULLIF(${colunaOpcional('rateio_hold', 'r', 'url_doc')}, ''),
               NULLIF(${colunaOpcional('rateio_hold', 'r', 'documento_url')}, '')) AS url_doc,
             COALESCE(NULLIF(mh.url_demonstrativo, ''), ${colunaOpcional('rateio_hold', 'r', 'url_demonstrativo')}) AS url_demonstrativo,
             COALESCE(NULLIF(mh.url_nf, ''), ${colunaOpcional('rateio_hold', 'r', 'url_nf')}) AS url_nf,
             COALESCE(NULLIF(mh.url_recibo, ''), ${colunaOpcional('rateio_hold', 'r', 'url_recibo')}) AS url_recibo,
             COALESCE(NULLIF(mh.url_boleto, ''), ${colunaOpcional('rateio_hold', 'r', 'url_boleto')}) AS url_boleto,
             ${selecionarColunaOpcional(schema, 'rateio_hold', 'r', ['anexos_json'], 'anexos_json')},
             ${selecionarColunaOpcional(schema, 'movimentos_holding', 'mh', ['anexos_json'], 'anexos_json_lancamento')},
             COALESCE(mh.subcategoria_1, ${colunaOpcional('rateio_hold', 'r', 'subcategoria_1')}) AS subcategoria_1,
             COALESCE(mh.subcategoria_2, ${colunaOpcional('rateio_hold', 'r', 'subcategoria_2')}) AS subcategoria_2,
             COALESCE(mh.subcategoria_3, ${colunaOpcional('rateio_hold', 'r', 'subcategoria_3')}) AS subcategoria_3,
             COALESCE(mh.subcategoria_4, ${colunaOpcional('rateio_hold', 'r', 'subcategoria_4')}) AS subcategoria_4,
             COALESCE(mh.fornecedor_id, r.fornecedor_id) AS fornecedor_id,
             COALESCE(NULLIF(TRIM(mh.fornecedor_nome), ''), NULLIF(TRIM(${colunaOpcional('rateio_hold', 'r', 'fornecedor')}), '')) AS fornecedor_nome,
             COALESCE(NULLIF(mh.categoria_nome, ''), r.categoria_nome) AS categoria_nome,
             COALESCE(NULLIF(${grupoHoldingExpr}, ''), 'CAIXA HOLDING') AS grupo_categoria,
             COALESCE(mh.tipo_rateio, r.tipo_rateio) AS tipo_rateio,
             COALESCE(mh.periodicidade, r.periodicidade) AS periodicidade,
             COALESCE(mh.data_vencimento, r.data_vencimento) AS data_vencimento,
             r.data_pagamento, 'SAIDA' AS fluxo, r.valor_rateado_centavos AS valor_centavos,
             r.valor_rateado_centavos AS valor_rateado_centavos, r.valor_pago_real_centavos, r.percentual_sociedade, r.percentual_uso, r.pago_por,
             r.pago_diretamente, ${selecionarColunaOpcional(schema, 'rateio_hold', 'r', ['registrado_por'], 'registrado_por')}, 0 AS reembolsavel, 0 AS reembolso_quitado, r.status, r.observacoes,
             COALESCE(mh.email_enviado_em, r.email_enviado_em) AS email_enviado_em, 'rateio_hold' AS origem_rateio, NULL AS local,
             COALESCE(hs.nome, r.socio_id) AS participante_nome,
             r.${holdingColumn} AS lancamento_id, ${baixaDiretaHolding} AS baixa_direta, NULL AS grupo_envio_legado, COALESCE(mh.valor_centavos,r.valor_total_centavos) AS valor_total_centavos, 'HOLD' AS tipo_caixa,
             json_array(${['url_doc','documento_url','url_nf','url_recibo','url_boleto','url_demonstrativo'].map(col => schema.get('rateio_hold')?.has(col) ? 'r.' + col : 'NULL').join(', ')}) AS urls_documentos_proprios,
             COALESCE(mh.holding_id, hs.holding_id) AS holding_id
        FROM rateio_hold r
        LEFT JOIN movimentos_holding mh ON mh.id = r.${holdingColumn}
        LEFT JOIN hold_socios hs ON hs.id = r.socio_id
        WHERE ${[...filtrosHolding, "UPPER(COALESCE(r.status, '')) <> 'CANCELADO'"].join(' AND ')}
      UNION ALL
      SELECT l.id, l.aeronave_id, l.cotista_aeronave_id AS participante_id, l.data_emissao AS data, l.descricao AS descricao,
             COALESCE(l.numero_nf, l.numero_recibo, l.numero_demonstrativo, l.numero_doc) AS numero_doc,
             l.numero_nf, l.numero_recibo, l.numero_demonstrativo, l.url_doc, l.url_demonstrativo, l.url_nf, l.url_recibo, l.url_boleto,
             ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['anexos_json'], 'anexos_json')}, NULL AS anexos_json_lancamento,
             l.subcategoria_1, l.subcategoria_2, l.subcategoria_3, l.subcategoria_4,
             l.fornecedores_favoritos_id AS fornecedor_id, l.fornecedor_nome AS fornecedor_nome, l.categoria_nome, l.grupo_categoria, l.tipo_rateio, l.periodicidade,
             l.data_vencimento, l.data_pagamento, l.fluxo, l.valor_centavos, l.valor_centavos AS valor_rateado_centavos,
             CASE WHEN l.origem_tipo='RECIBO_VOO_EMPRESTIMO' AND l.status='PAGO' THEN l.valor_centavos ELSE 0 END AS valor_pago_real_centavos, NULL AS percentual_sociedade, NULL AS percentual_uso, l.pago_por,
             l.pago_diretamente, ${selecionarColunaOpcional(schema, 'lancamentos', 'l', ['registrado_por'], 'registrado_por')}, l.reembolsavel, l.reembolso_quitado,
             l.status, l.observacoes,
             l.email_enviado_em, 'lancamentos' AS origem_rateio, NULL AS local,
             COALESCE(cl.razao_social, (SELECT nome FROM hold_socios WHERE id=ca.socio_id), ca.codigo_cliente, l.cotista_aeronave_id) AS participante_nome,
             NULL AS lancamento_id, ${baixaDiretaLancamento} AS baixa_direta, NULL AS grupo_envio_legado, l.valor_centavos AS valor_total_centavos, l.tipo_caixa AS tipo_caixa, NULL AS urls_documentos_proprios,
             hs.holding_id AS holding_id
        FROM lancamentos l
        LEFT JOIN cotista_aeronave ca ON ca.id = l.cotista_aeronave_id
        LEFT JOIN cliente cl ON cl.id = ca.cliente_id
        LEFT JOIN hold_socios hs ON hs.id = ca.socio_id
       WHERE ${[...filtrosLancamentos, lancamentoSemRateio].join(' AND ')}
      UNION ALL
      SELECT mh.id, mh.aeronave_id, mh.socio_id AS participante_id, mh.data_emissao AS data, mh.descricao AS descricao,
             COALESCE(mh.numero_nf, mh.numero_recibo, mh.numero_demonstrativo, mh.numero_doc) AS numero_doc,
             mh.numero_nf, mh.numero_recibo, mh.numero_demonstrativo, mh.url_doc, mh.url_demonstrativo, mh.url_nf, mh.url_recibo, mh.url_boleto,
             ${selecionarColunaOpcional(schema, 'movimentos_holding', 'mh', ['anexos_json'], 'anexos_json')}, NULL AS anexos_json_lancamento,
             mh.subcategoria_1, mh.subcategoria_2, mh.subcategoria_3, mh.subcategoria_4,
             mh.fornecedor_id, mh.fornecedor_nome AS fornecedor_nome, mh.categoria_nome, mh.grupo_categoria, mh.tipo_rateio, mh.periodicidade, mh.data_vencimento, mh.data_pagamento,
             CASE WHEN UPPER(mh.fluxo) IN ('ENTRADA', 'APORTE', 'ESTORNO') THEN 'ENTRADA' ELSE 'SAIDA' END AS fluxo,
             mh.valor_centavos, mh.valor_centavos AS valor_rateado_centavos, 0 AS valor_pago_real_centavos,
             NULL AS percentual_sociedade, NULL AS percentual_uso, NULL AS pago_por,
             mh.pago_diretamente, ${selecionarColunaOpcional(schema, 'movimentos_holding', 'mh', ['registrado_por'], 'registrado_por')}, 0 AS reembolsavel,
             0 AS reembolso_quitado, mh.status, mh.observacoes, mh.email_enviado_em, 'movimentos_holding' AS origem_rateio,
             NULL AS local, COALESCE(hs.nome, mh.socio_id) AS participante_nome,
             NULL AS lancamento_id, 0 AS baixa_direta, NULL AS grupo_envio_legado, mh.valor_centavos AS valor_total_centavos, mh.tipo_caixa AS tipo_caixa, NULL AS urls_documentos_proprios,
             mh.holding_id AS holding_id
        FROM movimentos_holding mh
        LEFT JOIN hold_socios hs ON hs.id = mh.socio_id
       WHERE ${[...filtrosMovimento, movimentoHoldingSemRateio].join(' AND ')}
      ORDER BY 4 ASC, 1 ASC
    `, ...paramsCliente, ...paramsHolding, ...paramsLancamentos, ...paramsMovimento)
    const dentroDoPeriodo = (row: Record<string, unknown>) => {
      const data = String(row.data ?? '').slice(0, 10)
      if (inicio && (!data || data < inicio)) return false
      if (fim && (!data || data > fim)) return false
      return true
    }
    const comprovantesPorLancamento = new Map<string, string>()
    const idsLancamentosDocumentos = [...new Set(rows.map(row => String(row.lancamento_id ?? (row.origem_rateio === 'lancamentos' ? row.id : '')).trim()).filter(Boolean))]
    if (idsLancamentosDocumentos.length && schema.get('lancamentos')?.has('comprovante_url')) {
      const comprovantes = await listar(db, `SELECT id, comprovante_url FROM lancamentos WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(idsLancamentosDocumentos))
      for (const item of comprovantes) if (item.comprovante_url) comprovantesPorLancamento.set(String(item.id), String(item.comprovante_url))
    }
    const pagamentosPorRateio = new Map<string, Record<string, unknown>[]>()
    await Promise.all((['rateio_despesas', 'rateio_hold'] as const).map(async tabela => {
      const ids = rows.filter(row => row.origem_rateio === tabela).map(row => String(row.id))
      if (!ids.length || !schema.get(tabela)?.has('baixas_json')) return
      const parcelas = await listarTodos(db, `SELECT p.id, p.rateio_id, p.tipo_pagador, p.pagador_cotista_id, p.pagador_holding_id,
          p.valor_centavos, p.data_pagamento, p.forma_pagamento, p.comprovante_url, p.observacoes,
          COALESCE(NULLIF(cb.nome, ''), cb.banco) AS banco
        FROM ${parcelasDoRateio(tabela)} p LEFT JOIN contas_bancarias cb ON cb.id = p.conta_bancaria_id
        WHERE p.status = 'CONFIRMADO' AND p.rateio_id IN (SELECT value FROM json_each(?))
        ORDER BY p.data_pagamento, p.id`, JSON.stringify(ids))
      for (const parcela of parcelas) {
        const chave = `${tabela}:${parcela.rateio_id}`
        const pagamentos = pagamentosPorRateio.get(chave) ?? []
        pagamentos.push(parcela)
        pagamentosPorRateio.set(chave, pagamentos)
      }
    }))
    const rowsComDocumentos = rows.map((row) => {
      const camposDocumento = [
        { nome: 'Documento', url: row.url_doc, numero: row.numero_doc, tipo: 'documento' },
        { nome: 'Nota fiscal', url: row.url_nf, numero: row.numero_nf, tipo: 'nota_fiscal' },
        { nome: 'Recibo', url: row.url_recibo, numero: row.numero_recibo, tipo: 'recibo' },
        { nome: 'Demonstrativo', url: row.url_demonstrativo, numero: row.numero_demonstrativo, tipo: 'demonstrativo' },
        { nome: 'Boleto', url: row.url_boleto, tipo: 'boleto' },
        { nome: 'Comprovante', url: comprovantesPorLancamento.get(String(row.lancamento_id ?? row.id)), tipo: 'comprovante' },
        ...(pagamentosPorRateio.get(`${row.origem_rateio}:${row.id}`) ?? [])
          .map(p => ({ nome: 'Comprovante', url: p.comprovante_url, tipo: 'comprovante' })),
      ]
      return { ...row, documentos_vinculados: documentosVinculadosCotista(row, camposDocumento) }
    })
    const rowsParaExibicao = consolidarRateiosLancamentos(rowsComDocumentos.filter(dentroDoPeriodo))
    const aeronaveIds = [...new Set(rowsParaExibicao.map(row => String(row.aeronave_id ?? '').trim()).filter(Boolean))]
    const aeronavesPorId = new Map<string, string>()
    if (aeronaveIds.length) {
      const aeronaves = await listar(db, `SELECT id, matricula_registro FROM aeronave WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(aeronaveIds))
      aeronaves.forEach(row => { if (row.id && row.matricula_registro) aeronavesPorId.set(String(row.id), String(row.matricula_registro)) })
    }
    const fornecedorIds = [...new Set(rowsParaExibicao.map(row => String(row.fornecedor_id ?? '').trim()).filter(Boolean))]
    const fornecedoresPorId = new Map<string, string>()
    if (fornecedorIds.length) {
      const fornecedores = await listar(db, `SELECT id, nome FROM (
        SELECT id, COALESCE(NULLIF(TRIM(apelido), ''), nome_completo) AS nome, 1 AS prioridade FROM fornecedores_favoritos
        UNION ALL SELECT id, nome_fornecedor AS nome, 2 AS prioridade FROM fornecedores_combustivel
        UNION ALL SELECT id, COALESCE(NULLIF(TRIM(razao_social), ''), NULLIF(TRIM(empresa), ''), nome_contato_responsavel) AS nome, 3 AS prioridade FROM agenda_contatos_fornecedores
      ) WHERE id IN (SELECT value FROM json_each(?)) AND NULLIF(TRIM(nome), '') IS NOT NULL ORDER BY prioridade`, JSON.stringify(fornecedorIds))
      fornecedores.forEach(row => { if (row.id && row.nome && !fornecedoresPorId.has(String(row.id))) fornecedoresPorId.set(String(row.id), String(row.nome)) })
    }
    const [movimentosHolding, sociosHolding, rateiosHolding] = aeronaveId
      ? await Promise.all([
        listarTodos(db, `SELECT mh.id, mh.holding_id, mh.socio_id, mh.aeronave_id, mh.data_emissao AS data,
            mh.data_pagamento, mh.descricao, mh.categoria_nome, mh.grupo_categoria, mh.fluxo,
            mh.valor_centavos, mh.status, mh.pago_diretamente, mh.conta_bancaria_id,
            mh.fornecedor_id, COALESCE(NULLIF(TRIM(mh.fornecedor_nome), ''), NULLIF(TRIM(ff.apelido), ''), ff.nome_completo) AS fornecedor_nome,
            COALESCE(NULLIF(cb.nome, ''), NULLIF(cb.banco, ''), mh.conta_bancaria_id) AS conta_bancaria,
            h.nome AS holding_nome, hs.nome AS socio_nome
          FROM movimentos_holding mh
          LEFT JOIN holdings h ON h.id = mh.holding_id
          LEFT JOIN hold_socios hs ON hs.id = mh.socio_id
          LEFT JOIN contas_bancarias cb ON cb.id = mh.conta_bancaria_id
          LEFT JOIN fornecedores_favoritos ff ON ff.id = mh.fornecedor_id
          WHERE ${filtrosMovimento.join(' AND ')}
          ORDER BY date(mh.data_emissao) DESC, mh.criado_em DESC, mh.id DESC`, ...paramsMovimento),
        cotistaId && !cotistaSocioId ? Promise.resolve([]) : listar(db, `SELECT DISTINCT h.id AS holding_id, h.nome AS holding_nome,
            COALESCE(NULLIF(h.conta_bancaria, ''), (SELECT COALESCE(NULLIF(cb.nome, ''), cb.banco)
              FROM contas_bancarias cb WHERE cb.holding_id = h.id AND cb.ativo = 1 ORDER BY cb.id LIMIT 1)) AS conta_bancaria,
            hs.id AS socio_id, hs.nome AS socio_nome, COALESCE(ca.percentual_sociedade, 0) AS percentual
          FROM cotista_aeronave ca
          INNER JOIN hold_socios hs ON hs.id = ca.socio_id
          INNER JOIN holdings h ON h.id = hs.holding_id
          WHERE ca.aeronave_id = ? ${cotistaSocioId ? 'AND ca.socio_id = ?' : ''}
          ORDER BY h.nome, hs.nome`, ...(cotistaSocioId ? [aeronaveId, cotistaSocioId] : [aeronaveId])),
        listarTodos(db, `SELECT r.${holdingColumn} AS movimento_id, r.socio_id, r.status, r.pago_diretamente,
            r.valor_rateado_centavos, r.valor_pago_real_centavos
          FROM rateio_hold r WHERE ${[...filtrosHolding, "UPPER(COALESCE(r.status, '')) <> 'CANCELADO'"].join(' AND ')}
          ORDER BY date(r.data_emissao) DESC, r.id DESC`, ...paramsHolding),
      ])
      : [[], [], []]
    const holdings = resumirHoldings(
      sociosHolding.map(row => ({ holdingId: String(row.holding_id), holdingName: String(row.holding_nome), bankAccount: row.conta_bancaria ? String(row.conta_bancaria) : null, socioId: String(row.socio_id), socioName: String(row.socio_nome), percentage: Number(row.percentual || 0) })),
      movimentosHolding.map(row => ({ id: String(row.id), holding_id: row.holding_id ? String(row.holding_id) : null, socio_id: row.socio_id ? String(row.socio_id) : null, fluxo: row.fluxo ? String(row.fluxo) : null, status: row.status ? String(row.status) : null, valor_centavos: row.valor_centavos as number | string | null, pago_diretamente: row.pago_diretamente as number | boolean | null })),
      rateiosHolding.map(row => ({ movimento_id: row.movimento_id ? String(row.movimento_id) : null, socio_id: String(row.socio_id), status: row.status ? String(row.status) : null, pago_diretamente: row.pago_diretamente as number | boolean | null, valor_rateado_centavos: row.valor_rateado_centavos as number | string | null, valor_pago_real_centavos: row.valor_pago_real_centavos as number | string | null })),
    )
    const idsPagadores = [...new Set([
      ...rows.map(row => row.pago_por),
      ...[...pagamentosPorRateio.values()].flatMap(parcelas => parcelas.flatMap(p => [p.pagador_cotista_id, p.pagador_holding_id])),
    ].map(value => String(value ?? '').trim()).filter(Boolean))]
    const nomesPagadores = new Map<string, string>()
    if (idsPagadores.length) {
      const pagadores = await listar(db, `
        SELECT ca.id, COALESCE(NULLIF(cl.razao_social, ''), NULLIF(hs.nome, ''), ca.codigo_cliente) AS nome
        FROM cotista_aeronave ca LEFT JOIN cliente cl ON cl.id = ca.cliente_id
        LEFT JOIN hold_socios hs ON hs.id = ca.socio_id WHERE ca.id IN (SELECT value FROM json_each(?1))
        UNION ALL SELECT id, razao_social AS nome FROM cliente WHERE id IN (SELECT value FROM json_each(?1))
        UNION ALL SELECT id, nome FROM hold_socios WHERE id IN (SELECT value FROM json_each(?1))
        UNION ALL SELECT id, nome FROM holdings WHERE id IN (SELECT value FROM json_each(?1))
      `, JSON.stringify(idsPagadores))
      for (const pagador of pagadores) if (pagador.nome) nomesPagadores.set(String(pagador.id), String(pagador.nome))
    }
    const nomePagador = (value: unknown) => {
      const nome = String(value ?? '').trim()
      if (!nome) return null
      return nomesPagadores.get(nome) ?? (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(nome) ? 'Pagador não identificado' : nome)
    }
    const reembolsosShare = new Map<string, Record<string, unknown>[]>()
    const vinculosReembolso = schema.get('reembolsos')?.has('lancamento_cliente_id') ? await carregarVinculosReembolso(db) : []
    for (const row of rowsParaExibicao) {
      const ids = new Set([row.id, row.lancamento_id,
        ...(Array.isArray(row.rateio_linhas) ? row.rateio_linhas.map((r: Record<string, unknown>) => r.id) : []),
      ].filter(Boolean).map(String))
      const vinculos = vinculosReembolso.filter(r => ids.has(String(r.lancamento_cliente_id)) || ids.has(String(r.lancamento_custo_id)))
      if (vinculos.length) reembolsosShare.set(String(row.id), vinculos)
    }
    const historicoDoLancamento = (row: Record<string, unknown>) => {
      const rateios = (row.rateio_linhas as Record<string, unknown>[] | undefined) ?? [{
        ...row, cotista_nome: row.participante_nome,
      }]
      return rateios.flatMap(rateio => {
        const parcelas = pagamentosPorRateio.get(`${row.origem_rateio}:${rateio.id}`) ?? []
        const cotista = rateio.cotista_nome ?? null
        if (parcelas.length) return parcelas.map(p => ({
          id: String(p.id), cotista, pagador: p.tipo_pagador === 'SHARE' ? 'SHARE BRASIL' :
            nomePagador(p.pagador_cotista_id ?? p.pagador_holding_id) ?? 'Pagador não identificado',
          valorCentavos: Number(p.valor_centavos), data: p.data_pagamento, forma: p.forma_pagamento,
          comprovante: p.comprovante_url, banco: p.banco, observacoes: p.observacoes,
        }))
        const valor = Number(rateio.valor_pago_real_centavos || 0)
        if (!valor) return []
        return [{
          id: String(rateio.id), cotista, pagador: nomePagador(rateio.pago_por) ?? 'Pagador não identificado',
          valorCentavos: valor, data: rateio.data_pagamento, forma: null, comprovante: null, banco: null, observacoes: null,
        }]
      })
    }
    const subcategoriasExibicao = (item: Record<string, unknown>) =>
      [item.subcategoria_1, item.subcategoria_2, item.subcategoria_3, item.subcategoria_4]
        .map(value => String(value ?? '').trim()).filter(Boolean)
    const normalizarCategoriaComparacao = (valor: unknown) =>
      String(valor ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase().replace(/\s+/g, ' ')
    const categoriaExibicao = (categoriaNome: unknown, subcategorias: string[]) => {
      const categoria = String(categoriaNome ?? '').trim() || 'SEM CATEGORIA'
      const comparacao = normalizarCategoriaComparacao(categoria)
      const subcategoria = subcategorias.find(Boolean)?.trim()
      if (!subcategoria) return categoria
      if (comparacao === 'ASSINATURAS' || comparacao === 'ASSINATURA') return `ASSINATURAS/${subcategoria}`
      if (comparacao.includes('HANGAR')) return subcategoria
      return categoria
    }
    const lancamentos = rowsParaExibicao.map(row => ({ vooEmprestimo: String(row.id).startsWith('emprestimo:'), id: row.id, lancamentoId: row.lancamento_id ? String(row.lancamento_id) : null, holdingId: row.holding_id ? String(row.holding_id) : null, registradoPor: row.registrado_por ?? null,
      grupoEnvioLegado: row.grupo_envio_legado ? String(row.grupo_envio_legado) : null,
      pagamentos: historicoDoLancamento(row),
      reembolsosShare: reembolsosShare.get(String(row.id)) ?? [], reembolsoShare: reembolsosShare.get(String(row.id))?.[0] ?? null, aeronaveId: row.aeronave_id ?? null, aeronaveNome: aeronavesPorId.get(String(row.aeronave_id ?? '')) ?? null, participanteId: row.participante_id ?? null, participanteNome: row.participante_nome ?? null, data: row.data, descricao: String(row.id).startsWith('emprestimo:') ? `VOO EMPRÉSTIMO — ${String(row.participante_nome ?? 'Tomador')} · ${String(row.descricao ?? '')}` : row.descricao, documento: row.numero_doc ?? null, numeroNf: row.numero_nf ?? null, numeroRecibo: row.numero_recibo ?? null, numeroDemonstrativo: row.numero_demonstrativo ?? null, numeroDoc: row.numero_doc ?? null, fornecedor: row.fornecedor_nome ?? fornecedoresPorId.get(String(row.fornecedor_id ?? "")) ?? row.fornecedor_id ?? null, categoria: row.categoria_nome ?? 'SEM CATEGORIA', categoriaExibicao: categoriaExibicao(row.categoria_nome, subcategoriasExibicao(row)), grupoCategoria: row.grupo_categoria ?? '', tipo: row.origem_rateio ?? null, tipoRateio: row.tipo_rateio ?? null, baixaDireta: Boolean(row.baixa_direta), periodicidade: row.periodicidade ?? null, prazo: row.data_vencimento ?? null, dataPagamento: row.data_pagamento ?? null, fluxo: String(row.fluxo ?? 'SAIDA').toUpperCase(), valorCentavos: Number(row.valor_centavos ?? row.valor_rateado_centavos ?? 0), valorTotalCentavos: Number(row.valor_total_centavos ?? row.valor_centavos ?? 0), valorRateadoCentavos: Number(row.valor_rateado_centavos ?? row.valor_centavos ?? 0), valorPagoRealCentavos: Number(row.valor_pago_real_centavos ?? 0), percentualSociedade: row.percentual_sociedade == null ? null : Number(row.percentual_sociedade), percentualUso: row.percentual_uso == null ? null : Number(row.percentual_uso), pagoPor: String(row.id).startsWith('emprestimo:') && String(row.status)==='PAGO' ? String(row.participante_nome ?? '') : nomePagador(row.pago_por) ?? '', subcategorias: subcategoriasExibicao(row), documentos: row.documentos_vinculados ?? [], caixa: row.tipo_caixa ?? 'CLIENTE', pagoDiretamente: Boolean(row.pago_diretamente), reembolsavel: Boolean(row.reembolsavel), reembolsoQuitado: Boolean(row.reembolso_quitado), status: row.origem_rateio === 'lancamentos' ? statusLancamentoFinanceiro(row.status, row.data_vencimento) : row.status ?? 'EM_ABERTO', observacoes: row.observacoes ?? null, urlDoc: row.url_doc ?? null, urlDemonstrativo: row.url_demonstrativo ?? null, urlNf: row.url_nf ?? null, urlRecibo: row.url_recibo ?? null, urlBoleto: row.url_boleto ?? null, emailEnviadoEm: row.email_enviado_em ?? null, local: row.local ?? null, rateios: Array.isArray(row.rateio_linhas) ? row.rateio_linhas.map((rateio: Record<string, unknown>) => ({ id: String(rateio.id ?? ''), registradoPor: rateio.registrado_por ?? null, cotistaId: rateio.cotista_id ? String(rateio.cotista_id) : null, cotista: String(rateio.cotista_nome ?? rateio.cotista_id ?? 'Cotista não informado'), percentual: Number(rateio.percentual_exibicao ?? rateio.percentual_uso ?? rateio.percentual_sociedade ?? 0), percentualUso: rateio.percentual_uso == null ? null : Number(rateio.percentual_uso), percentualSociedade: rateio.percentual_sociedade == null ? null : Number(rateio.percentual_sociedade), valorCentavos: Number(rateio.valor_rateado_centavos ?? 0), valorPagoRealCentavos: Number(rateio.valor_pago_real_centavos ?? 0), pagoPor: nomePagador(rateio.pago_por), dataVencimento: rateio.data_vencimento ?? null, dataPagamento: rateio.data_pagamento ?? null, subcategorias: subcategoriasExibicao(rateio), periodicidade: rateio.periodicidade ?? null, tipoRateio: rateio.tipo_rateio ?? null, documentos: rateio.documentos_vinculados ?? [], pagoDiretamente: Boolean(rateio.pago_diretamente), status: String(rateio.status ?? 'EM_ABERTO') })) : [] }))
    const extratoHolding = movimentosHolding.filter(dentroDoPeriodo).map(row => ({ id: String(row.id), holdingId: row.holding_id ? String(row.holding_id) : null, holdingNome: row.holding_nome ? String(row.holding_nome) : null, socioId: row.socio_id ? String(row.socio_id) : null, socioNome: row.socio_nome ? String(row.socio_nome) : null, aeronaveId: row.aeronave_id ? String(row.aeronave_id) : null, data: row.data ? String(row.data) : '', dataPagamento: row.data_pagamento ? String(row.data_pagamento) : null, descricao: String(row.descricao ?? ''), categoria: row.categoria_nome ? String(row.categoria_nome) : null, fornecedor: row.fornecedor_nome ? String(row.fornecedor_nome) : null, fornecedorId: row.fornecedor_id ? String(row.fornecedor_id) : null, fluxo: String(row.fluxo ?? '').toUpperCase(), valorCentavos: Number(row.valor_centavos || 0), status: String(row.status ?? 'EM_ABERTO').toUpperCase(), contaBancaria: row.conta_bancaria ? String(row.conta_bancaria) : null, diretamentePago: Boolean(row.pago_diretamente) }))
    const entradas = lancamentos.filter(row => row.fluxo === 'ENTRADA').reduce((total, row) => total + row.valorCentavos / 100, 0)
    const saidas = lancamentos.filter(row => row.fluxo === 'SAIDA').reduce((total, row) => total + row.valorCentavos / 100, 0)
    const porMes = new Map<string, { mes: string; entradas: number; saidas: number; custoRateado: number; lancamentos: number; saldo: number; mediaPorLancamento: number }>()
    const porCategoria = new Map<string, { valor: number; quantidade: number; grupo: string }>()
    rowsParaExibicao.forEach(row => {
      const mes = String(row.data ?? '').slice(0, 7)
      if (mes) { const atual = porMes.get(mes) ?? { mes, entradas: 0, saidas: 0, custoRateado: 0, lancamentos: 0, saldo: 0, mediaPorLancamento: 0 }; const valor = Number(row.valor_centavos || 0) / 100; if (String(row.fluxo).toUpperCase() === 'ENTRADA') atual.entradas += valor; else { atual.saidas += valor; if (!String(row.id).startsWith('emprestimo:')) atual.custoRateado += Number(row.valor_rateado_centavos || row.valor_centavos || 0) / 100; } atual.lancamentos += 1; atual.saldo = atual.entradas - atual.saidas; atual.mediaPorLancamento = atual.lancamentos ? atual.saidas / atual.lancamentos : 0; porMes.set(mes, atual) }
      if (String(row.fluxo).toUpperCase() !== 'SAIDA') return; const categoria = String(row.categoria_nome ?? 'SEM CATEGORIA'); const atual = porCategoria.get(categoria) ?? { valor: 0, quantidade: 0, grupo: String(row.grupo_categoria ?? '') }; atual.valor += Number(row.valor_centavos || 0) / 100; atual.quantidade += 1; porCategoria.set(categoria, atual)
    })
    const participantesPermitidos = aeronaveId
      ? new Set((await listar(db, 'SELECT id, socio_id FROM cotista_aeronave WHERE aeronave_id = ?', aeronaveId)).flatMap(row => [String(row.id), row.socio_id ? String(row.socio_id) : null].filter(Boolean) as string[]))
      : undefined
    const precisaBalancoDetalhado = Boolean(aeronaveId && !cotistaId)
    let compensacao = precisaBalancoDetalhado
      ? null
      : calcularCompensacaoBalanco(rows.filter(row=>!String(row.id).startsWith('emprestimo:')), participantesPermitidos)
    const filtrosVoos: string[] = ['l.aeronave_id = ?']
    const paramsVoos: unknown[] = [aeronaveId]
    if (inicio) { filtrosVoos.push('date(l.data_registro) >= date(?)'); paramsVoos.push(inicio) }
    if (fim) { filtrosVoos.push('date(l.data_registro) <= date(?)'); paramsVoos.push(fim) }
    if (cotistaClienteId) { filtrosVoos.push('l.cliente_id = ?'); paramsVoos.push(cotistaClienteId) }
    if (cotistaSocioId) { filtrosVoos.push('l.socio_id = ?'); paramsVoos.push(cotistaSocioId) }
    const voosMedias = aeronaveId
      ? await listar(db, `SELECT l.data_registro, l.tempo_total, l.pousos_total FROM lancamentos_diario_bordo l WHERE ${filtrosVoos.join(' AND ')}`, ...paramsVoos)
      : []
    const medias = calcularMediasCotista(voosMedias as VooMediasCotista[], Math.round(saidas * 100))
    const custosPorMes = new Map<string, number>()
    for (const row of rowsParaExibicao) {
      if (String(row.fluxo ?? 'SAIDA').toUpperCase() !== 'SAIDA') continue
      const mes = String(row.data ?? '').slice(0, 7)
      if (!/^\d{4}-\d{2}$/.test(mes)) continue
      custosPorMes.set(mes, (custosPorMes.get(mes) ?? 0) + Number(row.valor_centavos || row.valor_rateado_centavos || 0))
    }
    const mediasMensais = calcularMediasCotistaPorMes(voosMedias as VooMediasCotista[], custosPorMes)
    // O fechamento gerencial exige o conjunto da aeronave; não amplia consultas individuais.
    const balancoOperacional = aeronaveId && !cotistaId
      ? await carregarBalancoOperacional(db, schema, aeronaveId, inicio, fim)
      : null
    // A falha da extensão não derruba as abas existentes. Nunca amplia consulta individual.
    let balancoFontes = null
    let acertoCotistas: ReturnType<typeof calcularAcertoCotistas> = null
    let balancoDetalhadoErro: string | null = null
    let balancoAvisos: string[] | null = null
    if (aeronaveId && !cotistaId) {
      try {
        const dataCorte = fim || new Date().toISOString().slice(0, 10)
        const dados = await carregarDadosBalancoMensal(db, aeronaveId, dataCorte)
        const balanco = calcularBalancoMensal(
          dados.participantes, dados.rateios, dados.pagamentos, dados.ajustes, '2000-01-01', dataCorte,
        )
        const clientes = balanco.saldos.filter(saldo => saldo.dominio === 'CLIENTES')
        const idsClientes = clientes.map(saldo => saldo.id)
        const matrizCompensacao = Object.fromEntries(idsClientes.map(credor => [
          credor, Object.fromEntries(idsClientes.map(devedor => [devedor, 0])),
        ]))
        for (const acerto of balanco.compensacoes) {
          matrizCompensacao[acerto.paraId][acerto.deId] += acerto.valorCentavos
        }
        compensacao = {
          saldos: clientes.map(saldo => ({
            cotista: saldo.nome,
            cotistaId: saldo.id,
            totalPagoCentavos: saldo.pagoCentavos,
            totalDevidoCentavos: saldo.devidoCentavos,
            saldoCentavos: saldo.saldoCentavos,
          })),
          matrizCompensacao,
        }
        balancoAvisos = balanco.avisos
        acertoCotistas = calcularAcertoCotistas(dados, lerMesesAcerto(c.req.query('meses')))
        balancoFontes = { versao: 1, aeronaveId, participantes: dados.participantes, rateios: dados.rateios, pagamentos: dados.pagamentos, ajustes: dados.ajustes }
      } catch (e) {
        console.error('Falha ao carregar balanço detalhado', e)
        compensacao = null
        balancoDetalhadoErro = 'Não foi possível carregar rateios e pagamentos. Verifique a migração 20261006_balanco.sql e os vínculos dos dados.'
      }
    }
    const filtrosEmprestimos: string[] = ['a.aeronave_id = ?', 'a.voo_emprestado = 1']
    const paramsEmprestimos: unknown[] = [aeronaveId]
    if (inicio) { filtrosEmprestimos.push('date(a.data) >= date(?)'); paramsEmprestimos.push(inicio) }
    if (fim) { filtrosEmprestimos.push('date(a.data) <= date(?)'); paramsEmprestimos.push(fim) }
    const emprestimosAeronave = aeronaveId && !cotistaId && schema.get('abastecimentos')?.has('voo_emprestado')
        ? await listar(db, `SELECT a.id, a.numero_voo, a.data, a.trecho, a.local, a.litros, a.valor_total,
          a.status AS status_abastecimento, a.numero_comanda, a.numero_nf, a.aeronave_id,
          d.cliente_id AS emprestador_cliente_id, d.socio_id AS emprestador_socio_id,
          d.cliente_tomador_emprestimo_id AS tomador_cliente_id,
          d.socio_tomador_emprestimo_id AS tomador_socio_id,
          COALESCE(NULLIF(TRIM(tomador_cliente.razao_social), ''), NULLIF(TRIM(tomador_socio.nome), '')) AS tomador_nome,
          COALESCE(NULLIF(TRIM(emprestador_cliente.razao_social), ''), NULLIF(TRIM(emprestador_socio.nome), '')) AS emprestador_nome,
          l.id AS lancamento_id, l.status AS status_lancamento, re.status AS status_reembolso,
          ar.matricula_registro, ar.fabricante, ar.modelo,
          COALESCE(ad.designativo_icao, a.local) AS local_icao
        FROM abastecimentos a
        LEFT JOIN lancamentos l ON l.abastecimentos_id = a.id
          AND l.tipo_caixa = 'CLIENTE'
          AND UPPER(COALESCE(l.status, '')) <> 'CANCELADO'
          -- Um abastecimento rateado tem um lançamento por cotista; a linha não se repete.
          AND l.id = (SELECT MIN(lc.id) FROM lancamentos lc WHERE lc.abastecimentos_id = a.id
            AND lc.tipo_caixa = 'CLIENTE' AND UPPER(COALESCE(lc.status, '')) <> 'CANCELADO')
        LEFT JOIN reembolsos re ON re.lancamento_cliente_id = l.id
        LEFT JOIN lancamentos_diario_bordo d ON d.id = a.lancamento_diario_id
        LEFT JOIN cliente tomador_cliente ON tomador_cliente.id = d.cliente_tomador_emprestimo_id
        LEFT JOIN hold_socios tomador_socio ON tomador_socio.id = d.socio_tomador_emprestimo_id
        LEFT JOIN cliente emprestador_cliente ON emprestador_cliente.id = d.cliente_id
        LEFT JOIN hold_socios emprestador_socio ON emprestador_socio.id = d.socio_id
        LEFT JOIN aeronave ar ON ar.id = a.aeronave_id
        LEFT JOIN aerodromo ad ON ad.id = a.local OR upper(trim(ad.designativo_icao)) = upper(trim(a.local))
        WHERE ${filtrosEmprestimos.join(' AND ')}
        ORDER BY date(a.data) DESC, a.id DESC`, ...paramsEmprestimos)
      : []
    const custosEmprestimo = aeronaveId && !cotistaId && schema.has('custos_voos_emprestimo')
      ? await listarCustosEmprestimo(db,aeronaveId,inicio || null,fim || null)
      : []
    return c.json({ custos_voos_emprestimo: custosEmprestimo, acerto_cotistas: acertoCotistas, balanco_fontes: balancoFontes, balanco_detalhado_erro: balancoDetalhadoErro, balanco_avisos: balancoAvisos, balanco_operacional: balancoOperacional, emprestimos_aeronave: emprestimosAeronave, balanco_escopo: cotistaId ? 'cotista' : aeronaveId ? 'aeronave' : 'geral', lancamentos, ...(compensacao ?? {}), holdings, movimentos_holding: extratoHolding, medias, medias_mensais: mediasMensais, resumo: { entradas, saidas, saldo: entradas - saidas, custo_rateado: [...porMes.values()].reduce((total, item) => total + item.custoRateado, 0), pendentes: lancamentos.filter(row => ['EM_ABERTO', 'EM_ATRASO'].includes(String(row.status).toUpperCase())).length, media_mensal: porMes.size ? saidas / porMes.size : 0, media_lancamento: lancamentos.length ? saidas / lancamentos.length : 0 }, fechamento_mensal: [...porMes.values()].sort((a, b) => a.mes.localeCompare(b.mes)), ranking_gastos: [...porCategoria.entries()].map(([categoria, value]) => ({ categoria, ...value })).sort((a, b) => b.valor - a.valor), ranking_cotistas: [] })
  } catch (error) { return errorResponse(c, error) }
}

dashboardCotistaRoutes.get('/cotista/dashboard', consultarBalanco)
dashboardCotistaRoutes.get('/balanco', consultarBalanco)

dashboardCotistaRoutes.get('/cotista/relatorio-geral', async (c) => {
  try {
    const db = c.env.SHARE_DB
    const aeronaveId = String(c.req.query('aeronave_id') || '').trim()
    const ano = Number(c.req.query('ano') || new Date().getFullYear())
    if (!aeronaveId || !Number.isInteger(ano) || ano < 2000 || ano > 2100) return c.json({ error: 'aeronave_id_e_ano_validos_obrigatorios' }, 400)

    const schema = await loadSchema(db)
    const holdingColumn = holdingMovementColumn(schema)
    const inicio = `${ano}-01-01`
    const fim = `${ano}-12-31`
    const periodo = (col: string) => `date(${col}) >= date(?) AND date(${col}) <= date(?)`
    const naoCancelado = (col: string) => `UPPER(COALESCE(${col}, '')) <> 'CANCELADO'`
    const lancamentoSemRateio = buildLancamentoSemRateioPredicate(schema)

    const [rateios, lancamentos, rateiosHolding, movimentosHolding, voos, cotistas] = await Promise.all([
      listar(db, `SELECT MIN(r.data_emissao) AS data, MIN(r.categoria_nome) AS categoria, MIN(r.tipo_rateio) AS tipo_rateio, MIN(r.periodicidade) AS periodicidade,
          MIN(r.descricao_despesa) AS descricao, SUM(r.valor_rateado_centavos) AS rateado, MAX(r.valor_total_centavos) AS total
        FROM rateio_despesas r
       WHERE r.aeronave_id = ? AND ${naoCancelado('r.status')} AND ${periodo('r.data_emissao')}
       GROUP BY COALESCE(r.lancamento_id, r.id)`, aeronaveId, inicio, fim),
      listar(db, `SELECT l.data_emissao AS data, l.categoria_nome AS categoria, l.grupo_categoria AS grupo, l.periodicidade, l.descricao, l.valor_centavos
        FROM lancamentos l
       WHERE l.aeronave_id = ? AND UPPER(COALESCE(l.fluxo, '')) = 'SAIDA' AND ${naoCancelado('l.status')} AND ${periodo('l.data_emissao')}
         AND ${lancamentoSemRateio}${schema.get('abastecimentos')?.has('voo_emprestado') && schema.get('lancamentos')?.has('abastecimentos_id') ? " AND NOT EXISTS (SELECT 1 FROM abastecimentos ab WHERE ab.id = l.abastecimentos_id AND ab.voo_emprestado = 1)" : ''}`, aeronaveId, inicio, fim),
      listar(db, `SELECT MIN(r.data_emissao) AS data, MIN(r.categoria_nome) AS categoria, MIN(r.tipo_rateio) AS tipo_rateio, MIN(r.periodicidade) AS periodicidade,
          MIN(r.descricao_despesa) AS descricao, SUM(r.valor_rateado_centavos) AS rateado
        FROM rateio_hold r
       WHERE r.aeronave_id = ? AND ${naoCancelado('r.status')} AND ${periodo('r.data_emissao')}
       GROUP BY COALESCE(r.${holdingColumn}, r.id)`, aeronaveId, inicio, fim),
      listar(db, `SELECT mh.data_emissao AS data, mh.categoria_nome AS categoria, mh.grupo_categoria AS grupo, mh.periodicidade, mh.descricao, mh.valor_centavos
        FROM movimentos_holding mh
       WHERE mh.aeronave_id = ? AND mh.tipo_caixa = 'HOLD' AND UPPER(COALESCE(mh.fluxo, '')) = 'SAIDA' AND ${naoCancelado('mh.status')} AND ${periodo('mh.data_emissao')}
         AND NOT EXISTS (SELECT 1 FROM rateio_hold rh WHERE rh.${holdingColumn} = mh.id AND ${naoCancelado('rh.status')})`, aeronaveId, inicio, fim),
      listar(db, `SELECT substr(l.data_registro, 1, 7) AS mes, COALESCE(SUM(l.tempo_voo), 0) AS h_voo, COALESCE(SUM(l.tempo_total), 0) AS h_ttl,
          COALESCE(SUM(l.pousos_total), 0) AS pousos, COALESCE(SUM(l.distancia_nm), 0) AS distancia_nm,
          COALESCE(SUM(l.litros_combustivel_abastecido), 0) AS litros, COUNT(DISTINCT date(l.data_registro)) AS dias_voo
        FROM lancamentos_diario_bordo l
       WHERE l.aeronave_id = ? AND ${periodo('l.data_registro')}
       GROUP BY substr(l.data_registro, 1, 7)`, aeronaveId, inicio, fim),
      db.prepare('SELECT COUNT(*) AS n FROM cotista_aeronave WHERE aeronave_id = ?').bind(aeronaveId).first<{ n: number }>(),
    ])

    const custos: CustoBruto[] = [
      ...rateios.map((r) => ({ ...r, valor_centavos: Number(r.rateado) }) as CustoBruto),
      ...lancamentos as unknown as CustoBruto[],
      ...rateiosHolding.map((r) => ({ ...r, valor_centavos: Number(r.rateado) }) as CustoBruto),
      ...movimentosHolding as unknown as CustoBruto[],
    ]
    return c.json(montarRelatorioGeral(custos, voos as unknown as VooMes[], ano, Number(cotistas?.n ?? 0)))
  } catch (error) { return errorResponse(c, error) }
})

dashboardCotistaRoutes.get('/cotista/voos-emprestimos', async (c) => {
  try {
    const cotistaId = String(c.req.query('cotista_id') || '').trim()
    const tipo = String(c.req.query('tipo') || 'cliente').trim().toLowerCase()
    const aeronaveExcluida = String(c.req.query('excluir_aeronave_id') || '').trim()
    const inicio = String(c.req.query('inicio') || '').trim()
    const fim = String(c.req.query('fim') || '').trim()
    if (!cotistaId || !['cliente', 'socio'].includes(tipo)) return c.json({ voos_emprestimos: [] })
    const filtros = [`a.voo_emprestado = 1`, `a.${tipo === 'socio' ? 'socio_id' : 'cliente_id'} = ?`]
    const params: unknown[] = [cotistaId]
    if (aeronaveExcluida) { filtros.push('a.aeronave_id <> ?'); params.push(aeronaveExcluida) }
    if (inicio) { filtros.push('date(a.data) >= date(?)'); params.push(inicio) }
    if (fim) { filtros.push('date(a.data) <= date(?)'); params.push(fim) }
    const rows = await listar(c.env.SHARE_DB, `SELECT a.id, a.numero_voo, a.data, a.trecho, a.local, a.litros, a.valor_total, a.status, a.numero_comanda, a.numero_nf, a.aeronave_id, ar.matricula_registro, ar.fabricante, ar.modelo, COALESCE(ad.designativo_icao, a.local) AS local_icao FROM abastecimentos a LEFT JOIN aeronave ar ON ar.id = a.aeronave_id LEFT JOIN aerodromo ad ON ad.id = a.local OR upper(trim(ad.designativo_icao)) = upper(trim(a.local)) WHERE ${filtros.join(' AND ')} ORDER BY date(a.data) DESC, a.id DESC`, ...params)
    return c.json({ voos_emprestimos: rows })
  } catch (error) { return errorResponse(c, error) }
})
