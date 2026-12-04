import { listarTodos } from './repositories/d1'

/** Vínculos por identidade, inclusive quando o recebível antigo aponta ao caixa cliente. */
export async function carregarVinculosReembolso(db: D1Database) {
  const tabela = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reembolsos'").first()
  if (!tabela) return []
  const rows = await listarTodos(db, `SELECT r.id, r.lancamento_origem_id, r.lancamento_cliente_id,
      r.conta_receber_id, r.valor_centavos, r.status AS status_reembolso,
      s.status AS status_saida, s.descricao, s.numero_recibo, s.numero_nf, s.numero_doc,
      s.data_emissao, s.aeronave_id, s.data_pagamento, s.forma_pagamento,
      s.comprovante_url, s.observacoes, COALESCE(NULLIF(cb.nome,''), cb.banco) AS banco,
      cr.status AS status_recebivel, cr.data_recebimento, cr.valor_centavos AS valor_recebivel,
      (SELECT e.id FROM lancamentos e WHERE UPPER(e.tipo_caixa)='SHARE'
        AND UPPER(e.fluxo) IN ('ENTRADA','RECEITA') AND UPPER(e.status)<>'CANCELADO'
        AND (e.id=cr.lancamentos_id OR (e.origem_id=r.id AND UPPER(e.origem_tipo) IN ('REEMBOLSO','RECIBO_REEMBOLSO')))
        ORDER BY e.id LIMIT 1) AS entrada_id,
      COALESCE((SELECT SUM(CAST(json_extract(p.value,'$.valor_centavos') AS INTEGER))
        FROM rateio_despesas rd, json_each(rd.baixas_json) p
        WHERE json_extract(p.value,'$.conta_receber_id')=cr.id
          AND json_extract(p.value,'$.status')='CONFIRMADO'),0) AS recebido_parcial
    FROM reembolsos r JOIN lancamentos s ON s.id=r.lancamento_origem_id
    LEFT JOIN contas_areceber cr ON cr.id=r.conta_receber_id
    LEFT JOIN contas_bancarias cb ON cb.id=s.conta_bancaria_id
    WHERE UPPER(s.tipo_caixa)='SHARE'
    ORDER BY r.criado_em DESC, r.id`)
  // Relatórios de viagem usam chaves próprias e não passam pela tabela reembolsos.
  // A chave identifica o relatório; valores/data/aeronave não são usados como vínculo.
  const relatorios = await listarTodos(db, `SELECT 'relatorio:'||s.origem_id AS id,
      MIN(s.id) AS lancamento_origem_id, json_group_array(s.id) AS saida_ids_json,
      c.id AS lancamento_cliente_id, custo.id AS lancamento_custo_id, cr.id AS conta_receber_id,
      SUM(s.valor_centavos) AS valor_saida_centavos,
      COALESCE(cr.valor_centavos,e.valor_centavos,SUM(s.valor_centavos)) AS valor_centavos,
      CASE WHEN MIN(CASE WHEN s.status IN ('PAGO','SAIDA','REEMBOLSADO') THEN 1 ELSE 0 END)=1 THEN 'PAGO' ELSE 'EM_ABERTO' END AS status_saida,
      s.descricao, s.numero_recibo, s.numero_nf, s.numero_doc, s.data_emissao, s.aeronave_id,
      MAX(s.data_pagamento) AS data_pagamento, cr.status AS status_recebivel,
      cr.valor_centavos AS valor_recebivel, cr.data_recebimento, e.id AS entrada_id, 0 AS recebido_parcial
    FROM lancamentos s
    LEFT JOIN lancamentos e ON e.idempotency_key='RELATORIO_DESPESA_VIAGEM:'||s.origem_id||':REEMBOLSO_CLIENTE:LANCAMENTO_SHARE'
      AND e.tipo_caixa='SHARE' AND e.fluxo='ENTRADA' AND e.status<>'CANCELADO'
    LEFT JOIN lancamentos c ON c.idempotency_key='RELATORIO_DESPESA_VIAGEM:'||s.origem_id||':REEMBOLSO_CLIENTE:LANCAMENTO_CLIENTE'
    LEFT JOIN lancamentos custo ON custo.idempotency_key='RELATORIO_DESPESA_VIAGEM:'||s.origem_id||':CUSTO_INTEGRAL'
    LEFT JOIN contas_areceber cr ON cr.idempotency_key='RELATORIO_DESPESA_VIAGEM:'||s.origem_id||':CONTA_RECEBER'
    WHERE s.origem_tipo='RELATORIO_DESPESA_VIAGEM' AND s.tipo_caixa='SHARE' AND s.fluxo='SAIDA'
      AND s.reembolsavel=1 AND s.status<>'CANCELADO'
      AND NOT EXISTS(SELECT 1 FROM reembolsos r WHERE r.lancamento_origem_id=s.id)
    GROUP BY s.origem_id ORDER BY s.origem_id`)
  const semVinculo = await listarTodos(db, `SELECT 'sem-vinculo:'||s.id AS id,
      s.id AS lancamento_origem_id, s.valor_centavos, s.status AS status_saida,
      s.descricao, s.numero_recibo, s.numero_nf, s.numero_doc, s.data_emissao, s.aeronave_id,
      s.data_pagamento, 0 AS recebido_parcial
    FROM lancamentos s WHERE s.tipo_caixa='SHARE' AND s.fluxo='SAIDA'
      AND s.reembolsavel=1 AND s.status<>'CANCELADO'
      AND COALESCE(s.origem_tipo,'')<>'RELATORIO_DESPESA_VIAGEM'
      AND NOT EXISTS(SELECT 1 FROM reembolsos r WHERE r.lancamento_origem_id=s.id)
    ORDER BY s.id`)
  return [...rows, ...relatorios, ...semVinculo].map((r): Record<string, unknown> => {
    const total = Number(r.valor_centavos)
    const cancelado = r.status_recebivel === 'CANCELADO' || r.status_reembolso === 'CANCELADO'
    const recebido = cancelado ? 0 : ['RECEBIDO','PAGO'].includes(String(r.status_recebivel))
      ? Number(r.valor_recebivel) : Number(r.recebido_parcial)
    return { ...r, saida_ids: r.saida_ids_json ? JSON.parse(String(r.saida_ids_json)) : [r.lancamento_origem_id],
      valor_centavos: total, recebido_centavos: recebido,
      saldo_centavos: Math.max(0, total-recebido),
      status: cancelado ? 'CANCELADO' : !r.status_recebivel ? 'SEM_RECEBIVEL'
        : recebido >= total ? 'REEMBOLSADO' : recebido > 0 ? 'PARCIAL' : 'PENDENTE',
      saida_paga: ['PAGO','SAIDA','REEMBOLSADO'].includes(String(r.status_saida)),
    }
  })
}
