---
name: financeiro-baixas
description: Use ao investigar, alterar, testar ou explicar baixas, contas a pagar/receber, reembolsos e classificação dos cards financeiros da Share Brasil.
---

# Financeiro: baixas de pagamento

Use esta skill para preservar o significado de cada fluxo financeiro. Antes de alterar o código, identifique qual registro está sendo baixado e se a operação é uma saída ou um recebimento.

## Regras de negócio

- `lancamentos` e `movimentos_holding` são as fontes dos dados completos da despesa e do movimento. Busque categoria, subcategoria, fornecedor, documento, aeronave e demais metadados no registro principal vinculado.
- `contas_apagar` representa uma obrigação e seu status de baixa; `contas_areceber` representa o valor devido à Share e seus recebimentos. São vínculos e controles financeiros, não substitutos do registro principal completo.
- `rateio_despesas` e `rateio_hold` descrevem a distribuição dos valores. Não trate uma linha de rateio como a despesa completa.
- Resolva o fornecedor no cadastro correspondente (`fornecedores_favoritos`, `fornecedores_combustivel` ou `agenda_contatos_fornecedores`) usando o identificador disponível. Não presuma que todos os fornecedores estejam em uma única tabela.
- Um rateio `EM_ABERTO` sem conta a receber vinculada pode representar pagamento direto do cotista ao fornecedor. Confira a fonte, o tipo de caixa e o pagador antes de classificar.

## Distinguir as duas baixas do reembolso

Uma despesa reembolsável pode gerar dois movimentos de caixa separados:

1. **Saída da Share:** a Share paga ao fornecedor o valor total da despesa. Essa operação baixa a conta a pagar e deve aparecer como **Despesa Share (saída reembolsável)**. Continua sendo uma saída mesmo quando há ou haverá uma conta a receber vinculada.
2. **Recebimento do reembolso:** o cotista/cliente paga sua parte à Share. Essa operação baixa a conta a receber e deve aparecer como **Reembolso Share**. Pode haver vários recebimentos, inclusive mais de um por cotista, cada qual com seu valor rateado.

Uma despesa inicialmente enviada como pagamento direto pode depois passar a ser paga pela Share. Nesse caso, registre a saída da Share e trate a criação/baixa da conta a receber do cliente como outra operação. Não afirme que selecionar a Share como pagadora cria automaticamente o recebível, a menos que a implementação e os testes comprovem isso.

Classifique pela **direção e fonte da baixa atual**, não apenas pela existência de uma conta a receber:

| Operação atual | Fonte e direção | Significado do card |
| --- | --- | --- |
| Cotista paga diretamente ao fornecedor | Despesa do cliente/cotista, `SAIDA`, sem saída da Share | Pagamento direto |
| Share paga ao fornecedor | Despesa Share, `SAIDA`, reembolsável ou do grupo reembolso | Despesa Share (saída reembolsável) |
| Share recebe do cotista/cliente | Entrada da Share, `ENTRADA`, com conta a receber vinculada | Reembolso Share |
| Holding baixa sua própria despesa | Movimento Holding, `SAIDA` | Pagamento da Holding; não confundir com caixa Share ou do cotista |

`tem_conta_areceber` indica um vínculo de reembolso; sozinho, não determina se a operação atual é uma saída ou um recebimento. Em particular, nunca classifique uma `SAIDA` da Share como recebimento só porque existe uma conta a receber.

## Baixa, valores e estados

- A conta a pagar da Share é baixada pelo valor total da despesa. Não divida essa saída entre as partes dos cotistas.
- A conta a receber é baixada separadamente. Preserve cada valor recebido e seus vínculos de rateio/cotista; um recebimento parcial não quita automaticamente os demais cotistas.
- Mantenha distintos os status da conta a pagar, da conta a receber, da despesa e do rateio. Antes de atualizar qualquer status ou `reembolso_quitado`, confirme qual entidade está sendo baixada.
- Preserve idempotência, histórico de auditoria e proteções existentes contra vínculos duplicados ou ambíguos de contas a pagar/receber.
- Valide a conta bancária conforme o titular do caixa: pagamentos/recebimentos da Share usam conta ativa da Share; movimentos Holding usam conta da respectiva Holding.

## Implementação neste repositório

- Lógica de baixa: [FinanceiroKernel.ts](../../../src/financeiro/FinanceiroKernel.ts) (`settleShareExpense`, `settlePayable`, `settleShareRevenue`, `settleReceivable` e baixa de cotista).
- Projeção dos campos da fonte e mapeamento da resposta: [contas.ts](../../../src/financeiro/contas.ts).
- Cards de solicitação de pagamento e consultas de origem: [financeiroRoutes.ts](../../../src/financeiroRoutes.ts), especialmente `/solicitacoes-pagamento`.
- Consultas de contas a pagar/receber: [contasRoutes.ts](../../../src/financeiro/contasRoutes.ts).
- O frontend está no repositório separado `Share-Brasil-Financeiro`. Consulte o classificador compartilhado e os modais de contas a pagar e receber; não replique regras conflitantes em cada tela.

## Procedimento para mudanças

1. Siga a ação da interface até a rota da API e identifique a entidade exata da baixa (`lancamentos`, `movimentos_holding`, `contas_apagar`, `contas_areceber` ou rateio).
2. Leia o registro de origem junto da obrigação/conta a receber vinculada. Use os helpers de colunas opcionais conscientes do schema para instalações antigas.
3. Mantenha as consultas limitadas: D1 aceita no máximo 100 colunas no resultado. Evite `SELECT *` de tabelas largas de obrigações junto às projeções da fonte principal; use uma projeção combinada da fonte adequada e selecione apenas os campos necessários.
4. Atualize o classificador ou mapeamento compartilhado em vez de criar regras específicas por tela.
5. Adicione testes focados para: pagamento direto do cotista sem recebível; `SAIDA` da Share com e sem recebível; recebimento `ENTRADA` da Share; recebimentos separados/parciais por cotista; e baixa Holding, quando aplicável.
6. Rode os testes financeiros focados e o type-check do repositório. Para alterações SQL, verifique que a projeção gerada respeita o limite de colunas do D1 e funciona sem colunas opcionais.
