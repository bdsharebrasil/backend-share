# Modelos de lançamento em lote (D1)

Sempre conferir o schema real antes de gerar o SQL (`PRAGMA table_info(...)` ou o schema já carregado pelo kernel). Os nomes abaixo são os usados pelo backend atual; colunas opcionais variam por instalação.

## 1. Despesa direta do cliente (maioria dos itens)

1. `lancamentos`: 1 linha SAIDA, `tipo_caixa='CLIENTE'`, `grupo_categoria='CAIXA CLIENTE'` quando aplicável, `escopo_financeiro='FINANCEIRO'`, categoria cliente + subcategorias, `fornecedores_favoritos_id`, datas reais, `valor_centavos` = total, `tipo_rateio` correto, `origem_tipo`/`origem_id`/`idempotency_key` do lote.
2. `rateio_despesas`: 1 linha por cotista com `lancamento_id` = pai, `cotista_id` = `cotista_aeronave.id`, mesma categoria/subcategorias/fornecedor do pai, `percentual_sociedade`, `percentual_uso`, `valor_total_centavos` = total do pai, `valor_rateado_centavos` = cota (maior resto), `data_emissao` real.

## 2. Pagador único (um cotista paga a despesa inteira)

Em **todas** as linhas do rateio:

- `pago_por` = cotista_aeronave.id do pagador
- `pago_diretamente = 1`
- `status = 'PAGO_DIRETAMENTE'`
- `valor_pago_real_centavos` = total do pai **somente** na linha do pagador; `0` nas demais
- `baixas_json`: parcela real no pagador (valor total, `tipo_pagador='COTISTA'`, `pagador_cotista_id` = pagador, `status='CONFIRMADO'`, idempotency `DIRETO-COTISTA:...`) e parcela `valor_centavos=0` `CONFIRMADO` nas demais cotas, com observação de cota liquidada pela baixa única

Sem isso, o balanço credita errado ou não credita os demais. Não usar `responsavel_conta_id` como substituto de pagamento: ele só marca quem está com a conta em aberto.

## 3. Cada cotista pagou sua parte

Sem pagador único no pai. Cada rateio com seu `pago_por`/`pago_diretamente`/`valor_pago_real_centavos` = própria cota quando houver comprovante individual. Percentuais seguem a base do item (uso, voo, horas ou sociedade).

## 4. Par ADM Share Brasil / reembolso

Ordem obrigatória em `lancamentos`, antes do rateio:

1. SAIDA/SHARE da despesa (categoria Share correspondente, `reembolsavel=1`, escopo de caixa Share, origem de recibo/reembolso conforme o padrão do kernel).
2. ENTRADA/SHARE de reembolso/receita (categoria de ressarcimento/reembolso, grupo correspondente).
3. SAIDA/CLIENTE (categoria cliente) — é sobre esta que nascem os `rateio_despesas`.

Copiar campos de um exemplo real já lançado do mesmo tipo; não inventar combinação de grupo/escopo/origem. Validar depois que o dashboard não mostra o pai junto com os rateios e que o Share não duplica no balanço do cotista.

## 5. Abastecimento

1. `abastecimentos`: data real da comanda, aeronave, fornecedor de combustível, local/ICAO, número da comanda, litros e valor unitário quando legíveis (`NULL` quando não legíveis), `valor_total_centavos`/valor total conferindo com a planilha, status do padrão atual.
2. `lancamentos` SAIDA/CLIENTE com `abastecimentos_id` = `abastecimentos.id`, `origem_tipo='ABASTECIMENTO'`, `origem_id` = `abastecimentos.id`, categoria COMBUSTIVEIS, fornecedor correto.
3. Rateios conforme o conceito: abastecimento normal segue o tipo correto do item; **só** voo de empréstimo usa o fluxo de empréstimo (tomador 100%), nunca rateio entre cotistas originais.

Comanda é a fonte da data: se planilha e comanda divergem, usar a comanda nos três lugares.

## 6. Voo de empréstimo (EXTRA = VOO_EMPRESTIMO)

Usar somente quando houver uso/tomador/cedente registrados. A despesa de voo (combustível, taxas) é 100% de quem voou; não ratear entre os cotistas da aeronave. Ao importar lote comum, se a planilha trouxer “EXTRA” sem empréstimo, corrigir para o tipo real (`FIXO` ou variável) preservando percentuais/valores e registrar a correção no relatório.

## 7. Fornecedores

Buscar antes de criar, nesta ordem: nome/apelido, CNPJ/CPF, documento. Tabelas:

- `fornecedores_combustivel`: postos/combustível.
- `fornecedores_favoritos`: favorecidos gerais mais usados no Financeiro Cotista.
- `agenda_contatos_fornecedores`: contatos/fornecedores da agenda (ex.: DECEA, INFRAERO, pessoas físicas).

Mesma pessoa com nomes diferentes (apelido, razão social, nome de guerra) é **um** cadastro: reusar o existente. Só criar novo com autorização da Suzy (“pode criar o que não achar”) e registrar id + tabela no manifesto. Atenção a duplicados conhecidos por cidade/ICAO: reusar o id já usado nos lançamentos da aeronave.

## 8. Categorias e subcategorias

- Gravar `categoria_id` + `categoria_nome` + `subcategoria_1..4` iguais no pai e nos rateios.
- Confirmar em qual posição entra a subcategoria (não chutar `_1`): consultar o cadastro de subcategorias da categoria.
- Exemplos reais: ASSINATURAS/`STARLINK` em `subcategoria_4`; HANGARAREM/`HANGAR FIXO MENSAL` e `SERVIÇOS DE RAMPA / DIARIA HANGAR`; TRIPULANTES/`TRIPULAÇÃO CLIENTE` para tripulação paga direto pelo cliente (não ADM E TRIP SHARE).
- Exibição: hangaragem mostra só a subcategoria; assinaturas mostra `ASSINATURAS/<subcategoria>` (campo `categoriaExibicao` do backend).
