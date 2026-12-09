# Operações financeiras

As gravações financeiras passam a ter um contrato de comando comum em `POST /api/financeiro/operacoes`. O backend valida a identidade e a permissão financeira antes de executar a operação. Também verifica as regras de domínio, a idempotência, as referências bancárias e a consistência de centavos.

O formato comum é:

```json
{
  "operacao": "BAIXA",
  "dados": {}
}
```

`operacao` aceita `BAIXA`, `CONCILIACAO`, `RATEIO`, `RECIBO`, `MOVIMENTACAO_HOLDING` e `FECHAMENTO_BALANCO`. As rotas legadas permanecem disponíveis para compatibilidade; operações novas devem usar o contrato comum.

## Baixa

`dados` recebe `alvo`, `entidade_id` e `pagamento`. `alvo` aceita `RATEIO_CLIENTE`, `RATEIO_HOLDING`, `CONTA_PAGAR`, `CONTA_RECEBER`, `DESPESA_SHARE`, `RECEITA_SHARE` ou `MOVIMENTACAO_HOLDING`. O pagamento usa o mesmo objeto validado pelos serviços financeiros existentes, incluindo as parcelas e chaves de idempotência aplicáveis.

```json
{
  "operacao": "BAIXA",
  "dados": {
    "alvo": "CONTA_RECEBER",
    "entidade_id": "<id-da-conta>",
    "pagamento": { "pagamentos": [] }
  }
}
```

Para baixar uma movimentação integral da holding, use `alvo: "MOVIMENTACAO_HOLDING"` e envie em `pagamento` `data_pagamento` e `conta_bancaria_id`, além dos campos opcionais de origem, forma de pagamento e comprovante. As regras de caixa, status, baixas individuais, contas relacionadas e recebimentos vinculados são aplicadas no serviço financeiro central.

## Conciliação

A conciliação de baixa direta recebe o lançamento e os dados de confirmação produzidos pela consulta de conciliação. O servidor confere token, valor, pagador, comprovante, motivo e estado atual antes de gravar a auditoria e corrigir as parcelas.

```json
{
  "operacao": "CONCILIACAO",
  "dados": {
    "entidade_id": "<id-do-lancamento>",
    "confirmacao": { "confirmado": true, "motivo": "<motivo>", "token": "<token>", "valor_pago_centavos": 10000, "pagador_id": "<id-do-pagador>" }
  }
}
```

## Rateio e recibo

`RATEIO` aceita `modo: "NOVA_DESPESA"` com `comando` completo, ou `modo: "ENVIO_CLIENTE"` com `origem_id` e `comando.lancamento_id` iguais. A validação de cotistas, aeronave, percentuais, totais e centavos é feita pelo núcleo financeiro.

`RECIBO` recebe os campos do recibo e `tipo_recibo`, que aceita `recibo_reembolso`, `recibo_colaborador`, `recibo_pagamento` ou `recibo_saida`. O serviço existente confere as relações e os dados do documento antes da emissão.

## Movimentação da holding

`MOVIMENTACAO_HOLDING` recebe os campos de movimento, valores inteiros em centavos e, opcionalmente, `rateios`. O servidor verifica holding, aeronave, sócios ativos, categoria, fornecedor, datas, periodicidade e igualdade exata entre os valores rateados e o total. `idempotency_key` é limitada a 128 caracteres e uma chave reutilizada com dados diferentes retorna conflito.

## Fechamento do balanço

`FECHAMENTO_BALANCO` recebe `aeronave_id` e `competencia` no formato `AAAA-MM`. O servidor calcula o balanço da competência, bloqueia o fechamento quando existem avisos, grava um snapshot JSON com SHA-256 e impede atualização ou exclusão do registro. Repetir o fechamento com a mesma composição retorna o registro existente; uma composição diferente retorna conflito. Reabertura não faz parte deste endpoint.

A migration `20261209_financeiro_operacoes.sql` cria `balanco_fechamentos` e é executada pelo workflow antes do deploy do Worker.
