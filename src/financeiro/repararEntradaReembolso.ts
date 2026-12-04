/** Reconstitui somente a entrada ausente de um reembolso já recebido e comprovado no recebível.
 * Não registra outro pagamento e não muda rateios, comprovantes ou datas da obrigação.
 */
export function sqlRepararEntradaReembolso(reembolsoId: string) {
  if (!/^[a-zA-Z0-9-]+$/.test(reembolsoId)) throw new Error('Identificador de reembolso inválido')
  const id = `'${reembolsoId}'`
  const entrada = `'entrada-reembolso:${reembolsoId}'`
  return `
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM reembolsos r JOIN lancamentos s ON s.id=r.lancamento_origem_id
    JOIN lancamentos c ON c.id=r.lancamento_cliente_id
    JOIN contas_areceber cr ON cr.id=r.conta_receber_id
    JOIN contas_bancarias cb ON cb.id=cr.banco_recebimento
  WHERE r.id=${id} AND s.tipo_caixa='SHARE' AND s.fluxo='SAIDA' AND s.status='PAGO'
    AND c.tipo_caixa='CLIENTE' AND r.status='REEMBOLSADO' AND cr.status='RECEBIDO'
    AND cr.valor_centavos=r.valor_centavos AND c.valor_centavos=r.valor_centavos
    AND r.valor_centavos=s.valor_centavos AND cr.data_recebimento IS NOT NULL
    AND cb.tipo_caixa='SHARE' AND cr.lancamentos_id IN (c.id, ${entrada})
    AND NOT EXISTS(SELECT 1 FROM lancamentos e WHERE e.origem_id=r.id
      AND e.tipo_caixa='SHARE' AND e.fluxo IN ('ENTRADA','RECEITA') AND e.id<>${entrada})
) THEN 1 ELSE json('Reembolso exige conciliacao manual') END;
INSERT INTO lancamentos (id,aeronave_id,cotista_aeronave_id,descricao,
  categoria_share_id,categoria_nome,grupo_categoria,fluxo,tipo_caixa,valor_centavos,
  status,data_emissao,data_vencimento,data_pagamento,conta_bancaria_id,
  comprovante_url,numero_recibo,url_recibo,origem_tipo,origem_id,idempotency_key,escopo_financeiro,observacoes)
SELECT ${entrada},s.aeronave_id,r.cotista_id,s.descricao,
  s.categoria_share_id,'REEMBOLSOS ENTRADAS','REEMBOLSO','ENTRADA','SHARE',r.valor_centavos,
  'REEMBOLSADO',s.data_emissao,cr.data_vencimento,cr.data_recebimento,cr.banco_recebimento,
  cr.comprovante_recebimento_url,s.numero_recibo,s.url_recibo,'REEMBOLSO',r.id,
  'reparar-entrada-reembolso:'||r.id,'CAIXA_SHARE','Entrada reconstituida do recebivel ja recebido; sem novo pagamento.'
FROM reembolsos r JOIN lancamentos s ON s.id=r.lancamento_origem_id
  JOIN contas_areceber cr ON cr.id=r.conta_receber_id
WHERE r.id=${id} AND NOT EXISTS(SELECT 1 FROM lancamentos WHERE id=${entrada});
UPDATE contas_areceber SET lancamentos_id=${entrada}, atualizado_em=CURRENT_TIMESTAMP
WHERE id=(SELECT conta_receber_id FROM reembolsos WHERE id=${id}) AND lancamentos_id<>${entrada};
UPDATE lancamentos SET reembolso_quitado=1, atualizado_em=CURRENT_TIMESTAMP
WHERE id=(SELECT lancamento_origem_id FROM reembolsos WHERE id=${id}) AND reembolso_quitado=0;
INSERT INTO financeiro_vinculos (id,origem_tipo,origem_id,destino_tipo,destino_id,tipo_vinculo)
SELECT 'reparar-entrada:'||r.id,'LANCAMENTO',r.lancamento_origem_id,'LANCAMENTO',${entrada},'REEMBOLSO_ENTRADA'
FROM reembolsos r WHERE r.id=${id} AND NOT EXISTS(SELECT 1 FROM financeiro_vinculos WHERE id='reparar-entrada:'||r.id);
INSERT INTO auditoria_financeira (id,entidade,entidade_id,operacao,valor_anterior_centavos,valor_novo_centavos,motivo,idempotency_key)
SELECT 'reparar-entrada:'||r.id,'reembolsos',r.id,'REPARO_VINCULO_ENTRADA',r.valor_centavos,r.valor_centavos,
  'Reconstituicao da entrada Share pelo recebivel confirmado; preservados pagamento, data e banco originais.',
  'reparar-entrada-reembolso:'||r.id
FROM reembolsos r WHERE r.id=${id} AND NOT EXISTS(SELECT 1 FROM auditoria_financeira WHERE id='reparar-entrada:'||r.id);
`
}
