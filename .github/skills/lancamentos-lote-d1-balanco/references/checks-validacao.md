# Checks de validação do lote

Adaptar aliases/ids ao lote. Rodar no D1 em produção (somente leitura) após a execução e guardar a saída no relatório.

## 1. Contagens e totais do lote

```sql
SELECT COUNT(*) AS lancamentos_cliente
FROM lancamentos
WHERE aeronave_id = :aeronave_id
  AND COALESCE(idempotency_key,'') LIKE :prefixo_lote || '%'
  AND UPPER(COALESCE(tipo_caixa,'')) = 'CLIENTE'
  AND UPPER(COALESCE(fluxo,'')) = 'SAIDA';

SELECT COUNT(*) AS rateios
FROM rateio_despesas r
JOIN lancamentos l ON l.id = r.lancamento_id
WHERE l.aeronave_id = :aeronave_id
  AND COALESCE(l.idempotency_key,'') LIKE :prefixo_lote || '%'
  AND UPPER(COALESCE(r.status,'')) <> 'CANCELADO';

SELECT strftime('%Y-%m', data_emissao) AS mes,
       categoria_nome,
       COUNT(*) AS despesas,
       SUM(valor_centavos) AS total_centavos
FROM lancamentos
WHERE aeronave_id = :aeronave_id
  AND COALESCE(idempotency_key,'') LIKE :prefixo_lote || '%'
  AND UPPER(COALESCE(tipo_caixa,'')) = 'CLIENTE'
  AND UPPER(COALESCE(fluxo,'')) = 'SAIDA'
GROUP BY 1, 2
ORDER BY 1, 2;
```

Conferir contra a prévia aprovada: total do lote, por mês e por categoria, em centavos.

## 2. Nenhum pai sem rateio e nenhuma soma divergente

```sql
SELECT l.id, l.valor_centavos,
       COALESCE(SUM(r.valor_rateado_centavos),0) AS somado
FROM lancamentos l
LEFT JOIN rateio_despesas r
  ON r.lancamento_id = l.id
 AND UPPER(COALESCE(r.status,'')) <> 'CANCELADO'
WHERE l.aeronave_id = :aeronave_id
  AND COALESCE(l.idempotency_key,'') LIKE :prefixo_lote || '%'
  AND UPPER(COALESCE(l.tipo_caixa,'')) = 'CLIENTE'
  AND UPPER(COALESCE(l.fluxo,'')) = 'SAIDA'
GROUP BY l.id, l.valor_centavos
HAVING somado <> l.valor_centavos;
```

Resultado esperado: nenhuma linha.

## 3. Pagador único concentrado uma só vez

```sql
SELECT lancamento_id,
       COUNT(DISTINCT pago_por) AS pagadores_distintos,
       SUM(valor_pago_real_centavos) AS pago_total,
       MAX(valor_total_centavos) AS total_despesa
FROM rateio_despesas
WHERE lancamento_id IN (
  SELECT id FROM lancamentos
  WHERE aeronave_id = :aeronave_id
    AND COALESCE(idempotency_key,'') LIKE :prefixo_lote || '%'
)
GROUP BY lancamento_id
HAVING pagadores_distintos > 1
    OR (pago_total <> 0 AND pago_total <> total_despesa AND pago_total NOT IN (SELECT valor_rateado_centavos FROM rateio_despesas r2 WHERE r2.lancamento_id = rateio_despesas.lancamento_id AND UPPER(COALESCE(r2.status,'')) <> 'CANCELADO'));
```

Usar como alarme, não como prova final: o critério definitivo é o balanço creditar o pagador uma vez e os percentuais somarem 100. Para pagador único, confirmar manualmente: um único `pago_por`, soma de `valor_pago_real_centavos` = total, e valor real só na linha dele.

## 4. Abastecimentos vinculados e com data da comanda

```sql
SELECT COUNT(*) AS abastecimentos,
       SUM(CASE WHEN l.id IS NOT NULL THEN 1 ELSE 0 END) AS com_lancamento
FROM abastecimentos a
LEFT JOIN lancamentos l
  ON l.abastecimentos_id = a.id
 AND l.origem_tipo = 'ABASTECIMENTO'
 AND l.origem_id = a.id
WHERE a.aeronave_id = :aeronave_id
  AND a.id IN (SELECT origem_id FROM lancamentos WHERE COALESCE(idempotency_key,'') LIKE :prefixo_lote || '%');
```

E conferir item a item no manifesto: data da comanda = data do abastecimento = data do lançamento = data do rateio.

## 5. Duplicidade provável

```sql
SELECT documento_numero, data_emissao, valor_centavos, COUNT(*) AS n
FROM lancamentos
WHERE aeronave_id = :aeronave_id
  AND UPPER(COALESCE(tipo_caixa,'')) = 'CLIENTE'
  AND UPPER(COALESCE(status,'')) <> 'CANCELADO'
  AND NULLIF(TRIM(documento_numero),'') IS NOT NULL
GROUP BY 1,2,3
HAVING n > 1;
```

Revisar cada grupo: pode ser parcela legítima (ex.: boletos distintos com mesmo número em meses diferentes) ou duplicidade real. Não apagar sem confirmar com a Suzy.

## 6. Categoria, fornecedor e tipo de rateio

```sql
SELECT l.id, l.categoria_nome, l.tipo_rateio,
       l.fornecedores_favoritos_id AS fornecedor_pai,
       r.fornecedor_id AS fornecedor_rateio
FROM lancamentos l
JOIN rateio_despesas r ON r.lancamento_id = l.id
WHERE l.aeronave_id = :aeronave_id
  AND COALESCE(l.idempotency_key,'') LIKE :prefixo_lote || '%'
  AND (COALESCE(r.categoria_nome,'') <> COALESCE(l.categoria_nome,'')
       OR UPPER(COALESCE(l.tipo_rateio,'')) IN ('EXTRA','VOO_EMPRESTIMO'));
```

Esperado: nenhuma divergência de categoria; `EXTRA`/`VOO_EMPRESTIMO` só onde há empréstimo de fato.

## 7. Balanço sem avisos novos

Chamar o balanço mensal/dashboard do cotista para o período e conferir:

- `avisos` vazios ou iguais aos já conhecidos antes do lote.
- Saldos por cotista coerentes com a prévia: quem pagou tudo aparece credor na medida das cotas dos outros; quem só deve aparece devedor.
- Matriz de compensação sem valor duplicado (soma das compensações não pode superar o total devido em aberto).
- Nenhuma despesa do lote aparecendo duas vezes (pai + rateios) na tela.

Se o balanço divergir, parar e diagnosticar pela origem (`pago_por`, `valor_pago_real_centavos`, `baixas_json`, `lancamento_id`, `origem_tipo`/`origem_id`) antes de qualquer ajuste.
